import express from "express";
import type { PoolClient } from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  allocateApplicants,
  reallocateCancelledCentre,
  uploadKey,
  scoreAnswers,
  normalise,
  ResumableRun,
  AttendanceLedger,
  hasApprovedCorrection,
  isSheetBlockedFromScoring
} from "./domain.js";
import type { Applicant, DistrictPreferences } from "./domain.js";
import { databaseEnabled, migrate, pool } from "./db.js";
import {
  hashPassword,
  roles,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
  AccessTokenClaims,
  Role
} from "./auth.js";
import {
  isValidRefundAmount,
  isValidRefundResponse,
  verifyCheckoutSignature,
  verifyWebhookSignature
} from "./razorpay.js";
import { persistRescoring } from "./rescore-persistence.js";

const app = express();
app.use(express.json({
  verify: (req, _res, body) => {
    if (req.url?.split("?")[0] === "/api/payments/webhook") {
      (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(body);
    }
  }
}));
app.use((_req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type, authorization, x-trace-id");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  next();
});
let tokenSecret = process.env.AUTH_TOKEN_SECRET ?? "";
const authRules: { method: string; matches: (path: string) => boolean; roles: Role[] }[] = [
  { method: "POST", matches: path => path === "/api/auth/users", roles: ["administrator"] },
  { method: "POST", matches: path => path === "/api/candidates/register", roles: ["candidate", "administrator"] },
  { method: "GET", matches: path => /^\/api\/candidates\/[^/]+$/.test(path), roles: ["candidate", "administrator"] },
  { method: "PUT", matches: path => /^\/api\/candidates\/[^/]+\/photo$/.test(path), roles: ["candidate", "administrator"] },
  { method: "POST", matches: path => path === "/api/applications", roles: ["candidate"] },
  { method: "GET", matches: path => /^\/api\/applications\/[^/]+$/.test(path), roles: ["candidate", "administrator"] },
  { method: "POST", matches: path => path === "/api/objections", roles: ["candidate"] },
  { method: "GET", matches: path => /^\/api\/results\/[^/]+$/.test(path), roles: ["candidate", "administrator"] },
  { method: "GET", matches: path => /^\/api\/admit-cards\/[^/]+\/status$/.test(path), roles: ["candidate", "administrator"] },
  { method: "GET", matches: path => /^\/api\/admit-cards\/[^/]+\/download$/.test(path), roles: ["candidate", "administrator"] },
  { method: "POST", matches: path => path === "/api/notifications/send", roles: ["administrator", "controller"] },
  { method: "POST", matches: path => /^\/api\/notifications\/[^/]+\/reconcile$/.test(path), roles: ["administrator", "controller"] },
  { method: "POST", matches: path => path === "/api/attendance", roles: ["administrator", "scanning"] },
  { method: "POST", matches: path => path === "/api/scoring/rescore", roles: ["administrator", "controller"] },
  { method: "POST", matches: path => path === "/api/simulators/faults", roles: ["administrator"] },
  { method: "GET", matches: path => /^\/api\/admit-cards\/runs\/[^/]+\/status$/.test(path), roles: ["administrator", "controller"] },
  { method: "POST", matches: path => path === "/api/payments/orders" || path === "/api/payments/verify", roles: ["candidate"] },
  { method: "POST", matches: path => path === "/api/answer-keys", roles: ["administrator", "controller"] },
  { method: "POST", matches: path => path === "/api/results/publish" || path === "/api/results/revision", roles: ["administrator", "controller"] },
  { method: "POST", matches: path => /^\/api\/objections\/[^/]+\/decide$/.test(path), roles: ["administrator", "controller"] },
  { method: "POST", matches: path => /^\/api\/objections\/[^/]+\/refund$/.test(path), roles: ["administrator", "finance"] },
  { method: "POST", matches: path => path.startsWith("/api/departments/"), roles: ["administrator", "departments"] },
  { method: "GET", matches: path => path === "/api/audit", roles: ["administrator", "controller"] },
  { method: "POST", matches: path => path === "/api/merit/rebuild", roles: ["administrator", "controller"] },
  { method: "POST", matches: path => path === "/api/allocation/run" || path.startsWith("/api/centres/"), roles: ["administrator", "controller"] },
 { method: "POST", matches: path => path === "/api/admit-cards/run" || /^\/api\/admit-cards\/[^/]+\/reissue$/.test(path), roles: ["administrator", "controller", "candidate"] },
 { method: "POST", matches: path => path === "/api/uploads/batch", roles: ["administrator", "scanning"] },
{ method: "PUT", matches: path => /^\/api\/sheets\/[^/]+\/file$/.test(path), roles: ["administrator", "scanning"] },
{ method: "POST", matches: path => /^\/api\/sheets\/[^/]+\/upload$/.test(path), roles: ["administrator", "scanning"] },
{ method: "POST", matches: path => /^\/api\/sheets\/[^/]+\/review$/.test(path), roles: ["administrator", "controller"] },
  { method: "GET", matches: path => /^\/api\/sheets\/[^/]+\/ocr$/.test(path), roles: ["administrator", "controller", "scanning"] },
  { method: "GET", matches: path => path === "/api/sheets/review-queue", roles: ["administrator", "controller"] },
  { method: "GET", matches: path => path === "/api/sheets/reviewer-alerts", roles: ["administrator", "controller"] },
  { method: "POST", matches: path => /^\/api\/sheets\/reviewer-alerts\/[^/]+\/acknowledge$/.test(path), roles: ["administrator", "controller"] },
];
app.use((req, res, next) => {
  if (req.method === "OPTIONS") return res.sendStatus(204);
  if (req.path === "/api/auth/setup" || req.path === "/api/auth/login") return next();
  const authorization = req.header("authorization") ?? "";
  const bearer = /^Bearer ([^\s]+)$/.exec(authorization)?.[1];
  const principal = bearer && tokenSecret ? verifyAccessToken(tokenSecret, bearer) : undefined;
  if (principal) res.locals.auth = principal;
  const rule = authRules.find(item => item.method === req.method && item.matches(req.path));
  if (!rule) return next();
  if (!databaseEnabled || !tokenSecret) {
    return res.status(503).json({ error: "authentication_unavailable", traceId: req.header("x-trace-id") ?? randomUUID() });
  }
  if (!principal) {
    return res.status(401).json({ error: "authentication_required", traceId: req.header("x-trace-id") ?? randomUUID() });
  }
  if (!rule.roles.includes(principal.role)) {
    return res.status(403).json({ error: "forbidden", traceId: req.header("x-trace-id") ?? randomUUID() });
  }
  return next();
});

const traceHeader = (req: express.Request) => req.header("x-trace-id") ?? randomUUID();
const currentPrincipal = (res: express.Response) => res.locals.auth as AccessTokenClaims | undefined;

function validOptionalText(value: unknown, maxLength: number): value is string | null | undefined {
  return value == null || (typeof value === "string" && value.trim().length <= maxLength);
}

function validExamDate(value: unknown): value is string | null | undefined {
  if (value == null || value === "") return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validExamTime(value: unknown): value is string | null | undefined {
  return value == null || value === "" ||
    (typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasValidDistrictPreferences(value: unknown): value is DistrictPreferences {
  return Array.isArray(value) &&
    value.length === 3 &&
    value.every((district: unknown) =>
      typeof district === "string" && district.trim().length > 0
    ) &&
    new Set(value.map((district: string) => district.trim())).size === 3;
}

function isValidAccessibility(value: unknown): value is Applicant["accessibility"] {
  return value === undefined ||
    value === null ||
    value === "ground_floor" ||
    value === "scribe";
}

function hasValidAllocationApplicants(value: unknown): value is Applicant[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const ids = new Set<string>();

  return value.every(item => {
    if (!isRecord(item) ||
        typeof item.id !== "string" ||
        !item.id.trim() ||
        ids.has(item.id) ||
        typeof item.applicationTime !== "number" ||
        !Number.isFinite(item.applicationTime) ||
        !hasValidDistrictPreferences(item.districtPreferences) ||
        !isValidAccessibility(item.accessibility)) {
      return false;
    }

    ids.add(item.id);
    return true;
  });
}

async function authorizeCandidateAccess(res: express.Response, candidateId: string) {
  const principal = currentPrincipal(res);
  if (!principal) {
    res.status(401).json({ error: "authentication_required" });
    return false;
  }
  if (principal.role === "administrator") return true;
  if (principal.role !== "candidate") {
    res.status(403).json({ error: "forbidden" });
    return false;
  }
  if (!databaseEnabled) {
    res.status(503).json({ error: "candidate_account_storage_unavailable" });
    return false;
  }
  const result = await pool.query(
    "SELECT candidate_id FROM auth_users WHERE id = $1 AND role = 'candidate'",
    [principal.sub]
  );
  const linkedCandidateId = result.rows[0]?.candidate_id;
  if (!linkedCandidateId) {
    res.status(409).json({ error: "candidate_registration_required" });
    return false;
  }
  if (linkedCandidateId !== candidateId) {
    res.status(404).json({ error: "candidate_not_found" });
    return false;
  }
  return true;
}

function configuredRazorpayFee() {
  const amount = Number(process.env.RAZORPAY_APPLICATION_FEE_PAISE);
  return Number.isSafeInteger(amount) && amount >= 100 && amount <= 2_147_483_647 ? amount : undefined;
}

async function applyCapturedPayment(
  client: PoolClient,
  orderId: string,
  paymentId: string,
  amount: number,
  currency: string,
  gatewayEventId: string,
  traceId: string
): Promise<"paid" | "duplicate" | "not_found" | "conflict" | "mismatch"> {
  const result = await client.query(`
    SELECT applicant_id, amount_paise, currency, status, razorpay_payment_id
    FROM payment_orders
    WHERE order_id = $1
    FOR UPDATE
  `, [orderId]);
  const order = result.rows[0];
  if (!order) return "not_found";
  if (Number(order.amount_paise) !== amount || order.currency !== currency) return "mismatch";
  if (order.status === "paid") {
    return order.razorpay_payment_id === paymentId ? "duplicate" : "conflict";
  }

  await client.query(`
    UPDATE payment_orders
    SET status = 'paid', razorpay_payment_id = $2, paid_at = NOW()
    WHERE order_id = $1
  `, [orderId, paymentId]);
  await client.query(`
    INSERT INTO payment_ledger (applicant_id, status, gateway_event_id, trace_id)
    VALUES ($1, 'success', $2, $3)
    ON CONFLICT (applicant_id) DO UPDATE SET
      status = 'success',
      gateway_event_id = COALESCE(payment_ledger.gateway_event_id, EXCLUDED.gateway_event_id),
      trace_id = EXCLUDED.trace_id
  `, [order.applicant_id, gatewayEventId, traceId]);
  await client.query(`
    UPDATE applications
    SET fee_status = 'paid', status = 'complete', updated_at = NOW()
    WHERE applicant_id = $1
  `, [order.applicant_id]);
  return "paid";
}

const razorpayKeyId = process.env.RAZORPAY_KEY_ID ?? "";
const razorpayKeySecret = process.env.RAZORPAY_KEY_SECRET ?? "";
const razorpayWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET ?? "";
const uploadedBatches = new Set<string>();
const runs = new Map<string, ResumableRun>();
const bulkRuns = new Map<string, string[]>();
const obsoleteCards = new Map<string, string>();
const notificationLedger = new Map<string, Set<string>>();
const attendanceLedger = new AttendanceLedger();
const corruptSheets = new Map<string, string>();
const revisions = new Map<number, { announcedAt: string; reason: string; payload: unknown }>();
const resultReadModel = new Map<string, unknown>();
let publishedRevision = 0;
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const queuesEnabled = Boolean(process.env.REDIS_URL);
const queues = {
  admitCards: new Queue("admit-cards", { connection: { url: redisUrl } }),
  rescoring: new Queue("rescoring", { connection: { url: redisUrl } }),
  sheetOcr: new Queue("sheet-ocr", { connection: { url: redisUrl } })
};
const objectStorageConfigured = Boolean(process.env.OBJECT_STORAGE_ENDPOINT);
const objectBucket = process.env.OBJECT_STORAGE_BUCKET ?? "parikshahub";
const objectStorage = new S3Client({
  endpoint: process.env.OBJECT_STORAGE_ENDPOINT ?? "http://localhost:9000",
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY ?? "pariksha-local",
    secretAccessKey: process.env.S3_SECRET_KEY ?? "pariksha-local-secret"
  }
});
let objectBucketReady = false;

async function loadAuthTokenSecret() {
  if (process.env.AUTH_TOKEN_SECRET) {
    if (Buffer.byteLength(process.env.AUTH_TOKEN_SECRET) < 32) {
      throw new Error("AUTH_TOKEN_SECRET must be at least 32 bytes");
    }
    return process.env.AUTH_TOKEN_SECRET;
  }
  const generated = randomBytes(32).toString("base64url");
  await pool.query(`
    INSERT INTO auth_settings (id, token_secret)
    VALUES (1, $1)
    ON CONFLICT (id) DO NOTHING
  `, [generated]);
  const result = await pool.query("SELECT token_secret FROM auth_settings WHERE id = 1");
  return String(result.rows[0].token_secret);
}

async function ensureObjectBucket() {
  if (!objectStorageConfigured) {
    throw new Error("Object storage is not configured");
  }
  if (objectBucketReady) return;
  try {
    await objectStorage.send(new HeadBucketCommand({ Bucket: objectBucket }));
  } catch {
    await objectStorage.send(new CreateBucketCommand({ Bucket: objectBucket }));
  }
  objectBucketReady = true;
}

function isObjectId(value: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value);
}

function matchesFileSignature(body: Buffer, contentType: string) {
  if (contentType === "image/jpeg") {
    return body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
  }
  if (contentType === "image/png") {
    return body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (contentType === "image/webp") {
    return body.length >= 12 && body.toString("ascii", 0, 4) === "RIFF" && body.toString("ascii", 8, 12) === "WEBP";
  }
  if (contentType === "image/tiff") {
    return body.length >= 4 &&
      ((body[0] === 0x49 && body[1] === 0x49 && body[2] === 0x2a && body[3] === 0x00) ||
        (body[0] === 0x4d && body[1] === 0x4d && body[2] === 0x00 && body[3] === 0x2a));
  }
  if (contentType === "application/pdf") {
    return body.length >= 5 && body.toString("ascii", 0, 5) === "%PDF-";
  }
  return false;
}

async function audit(
  req: express.Request,
  eventType: string,
  entityType: string,
  entityId: string,
  payload: unknown = {}
) {
  if (!databaseEnabled) return;
  await pool.query(`
    INSERT INTO audit_log (trace_id, event_type, entity_type, entity_id, payload)
    VALUES ($1, $2, $3, $4, $5)
  `, [traceHeader(req), eventType, entityType, entityId, payload]);
}

app.get("/health", (_req, res) => res.json({ status: "ok", time: new Date().toISOString() }));

app.post("/api/auth/setup", async (req, res) => {
  if (!databaseEnabled || !tokenSecret) {
    return res.status(503).json({ error: "authentication_unavailable", traceId: traceHeader(req) });
  }
  const username = String(req.body.username ?? "").trim().toLowerCase();
  const password = String(req.body.password ?? "");
  if (!/^[a-z0-9._-]{3,64}$/.test(username) || password.length < 12 || password.length > 128) {
    return res.status(400).json({ error: "username_must_be_3_to_64_chars_and_password_12_to_128_chars", traceId: traceHeader(req) });
  }

  const client = await pool.connect();
  const userId = randomUUID();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [77420913]);
    const count = await client.query("SELECT COUNT(*)::int AS count FROM auth_users");
    if (count.rows[0].count > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "initial_setup_already_completed", traceId: traceHeader(req) });
    }
    const passwordHash = await hashPassword(password);
    await client.query(
      "INSERT INTO auth_users (id, username, password_hash, role) VALUES ($1, $2, $3, 'administrator')",
      [userId, username, passwordHash]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  const accessToken = signAccessToken(tokenSecret, { sub: userId, username, role: "administrator" });
  return res.status(201).json({
    accessToken,
    tokenType: "Bearer",
    expiresIn: 8 * 60 * 60,
    user: { id: userId, username, role: "administrator" }
  });
});

app.post("/api/auth/login", async (req, res) => {
  if (!databaseEnabled || !tokenSecret) {
    return res.status(503).json({ error: "authentication_unavailable", traceId: traceHeader(req) });
  }
  const username = String(req.body.username ?? "").trim().toLowerCase();
  const password = String(req.body.password ?? "");
  const result = await pool.query(
    "SELECT id, username, password_hash, role, candidate_id FROM auth_users WHERE LOWER(username) = $1",
    [username]
  );
  const user = result.rows[0];
  if (!user || !(await verifyPassword(password, String(user.password_hash)))) {
    return res.status(401).json({ error: "invalid_credentials", traceId: traceHeader(req) });
  }
  const accessToken = signAccessToken(tokenSecret, {
    sub: String(user.id),
    username: String(user.username),
    role: user.role as Role
  });
  return res.json({
    accessToken,
    tokenType: "Bearer",
    expiresIn: 8 * 60 * 60,
    user: { id: user.id, username: user.username, role: user.role, candidateId: user.candidate_id }
  });
});

app.get("/api/auth/me", async (req, res) => {
  const authorization = req.header("authorization") ?? "";
  const bearer = /^Bearer ([^\s]+)$/.exec(authorization)?.[1];
  const principal = bearer && tokenSecret ? verifyAccessToken(tokenSecret, bearer) : undefined;
  if (!principal) return res.status(401).json({ error: "authentication_required", traceId: traceHeader(req) });
  const result = await pool.query(
    "SELECT id, username, role, candidate_id FROM auth_users WHERE id = $1",
    [principal.sub]
  );
  const user = result.rows[0];
  if (!user || user.role !== principal.role) {
    return res.status(401).json({ error: "authentication_required", traceId: traceHeader(req) });
  }
  return res.json({
    user: { id: user.id, username: user.username, role: user.role, candidateId: user.candidate_id },
    expiresAt: principal.exp
  });
});

app.post("/api/auth/users", async (req, res) => {
  const username = String(req.body.username ?? "").trim().toLowerCase();
  const password = String(req.body.password ?? "");
  const role = String(req.body.role ?? "");
  if (!/^[a-z0-9._-]{3,64}$/.test(username) || password.length < 12 || password.length > 128 || !roles.includes(role as Role)) {
    return res.status(400).json({ error: "invalid_user_details", traceId: traceHeader(req) });
  }
  const result = await pool.query(`
    INSERT INTO auth_users (id, username, password_hash, role)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT DO NOTHING
    RETURNING id, username, role
  `, [randomUUID(), username, await hashPassword(password), role]);
  if (!result.rowCount) return res.status(409).json({ error: "username_already_exists", traceId: traceHeader(req) });
  return res.status(201).json({ user: result.rows[0], traceId: traceHeader(req) });
});

app.post("/api/payments/orders", async (req, res) => {
  const principal = currentPrincipal(res);
  if (!principal || principal.role !== "candidate") {
    return res.status(401).json({ error: "authentication_required", traceId: traceHeader(req) });
  }
  if (!databaseEnabled) {
    return res.status(503).json({ error: "payment_storage_unavailable", traceId: traceHeader(req) });
  }
  const amount = configuredRazorpayFee();
  if (!razorpayKeyId || !razorpayKeySecret || !razorpayWebhookSecret || !amount) {
    return res.status(503).json({ error: "razorpay_not_configured", traceId: traceHeader(req) });
  }
  const account = await pool.query(
    "SELECT candidate_id FROM auth_users WHERE id = $1 AND role = 'candidate'",
    [principal.sub]
  );
  const applicantId = String(account.rows[0]?.candidate_id ?? "");
  if (!applicantId) return res.status(409).json({ error: "candidate_registration_required", traceId: traceHeader(req) });
  const application = await pool.query(
    "SELECT fee_status FROM applications WHERE applicant_id = $1 ORDER BY submitted_at DESC LIMIT 1",
    [applicantId]
  );
  if (!application.rowCount || application.rows[0].fee_status !== "pending") {
    return res.status(409).json({ error: "application_not_payable", traceId: traceHeader(req) });
  }
  const activeOrder = await pool.query(`
    SELECT order_id, amount_paise, currency
    FROM payment_orders
    WHERE applicant_id = $1 AND status = 'created'
    ORDER BY created_at DESC
    LIMIT 1
  `, [applicantId]);
  if (activeOrder.rowCount) {
    const order = activeOrder.rows[0];
    if (Number(order.amount_paise) !== amount || order.currency !== "INR") {
      return res.status(409).json({ error: "payment_order_configuration_changed", traceId: traceHeader(req) });
    }
    return res.json({
      orderId: order.order_id,
      amount,
      currency: "INR",
      keyId: razorpayKeyId,
      reused: true,
      traceId: traceHeader(req)
    });
  }

  const receipt = randomUUID();
  let providerResponse: Response;
  let providerOrder: { id?: string; amount?: number; currency?: string; status?: string };
  try {
    providerResponse = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${razorpayKeyId}:${razorpayKeySecret}`).toString("base64")}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ amount, currency: "INR", receipt }),
      signal: AbortSignal.timeout(10000)
    });
    providerOrder = await providerResponse.json() as typeof providerOrder;
  } catch (error) {
    console.error(JSON.stringify({ event: "razorpay.order_request_failed", error: String(error) }));
    return res.status(502).json({ error: "razorpay_unavailable", traceId: traceHeader(req) });
  }
  if (!providerResponse.ok) {
    console.error(JSON.stringify({ event: "razorpay.order_rejected", status: providerResponse.status }));
    return res.status(502).json({ error: "razorpay_order_creation_failed", traceId: traceHeader(req) });
  }
  if (!/^order_[A-Za-z0-9]+$/.test(providerOrder.id ?? "") || providerOrder.amount !== amount ||
    providerOrder.currency !== "INR" || providerOrder.status !== "created") {
    console.error(JSON.stringify({ event: "razorpay.order_response_invalid" }));
    return res.status(502).json({ error: "razorpay_order_response_invalid", traceId: traceHeader(req) });
  }
  await pool.query(`
    INSERT INTO payment_orders (order_id, applicant_id, amount_paise, currency, status)
    VALUES ($1, $2, $3, 'INR', 'created')
  `, [providerOrder.id, applicantId, amount]);
  return res.status(201).json({
    orderId: providerOrder.id,
    amount,
    currency: "INR",
    keyId: razorpayKeyId,
    traceId: traceHeader(req)
  });
});

app.post("/api/payments/verify", async (req, res) => {
  const principal = currentPrincipal(res);
  if (!principal || principal.role !== "candidate") {
    return res.status(401).json({ error: "authentication_required", traceId: traceHeader(req) });
  }
  if (!databaseEnabled) {
    return res.status(503).json({ error: "payment_storage_unavailable", traceId: traceHeader(req) });
  }
  if (!razorpayKeyId || !razorpayKeySecret) {
    return res.status(503).json({ error: "razorpay_not_configured", traceId: traceHeader(req) });
  }
  const orderId = String(req.body.razorpay_order_id ?? "");
  const paymentId = String(req.body.razorpay_payment_id ?? "");
  const signature = String(req.body.razorpay_signature ?? "");
  if (!/^order_[A-Za-z0-9]+$/.test(orderId) || !/^pay_[A-Za-z0-9]+$/.test(paymentId)) {
    return res.status(400).json({ error: "invalid_payment_signature", traceId: traceHeader(req) });
  }

  const account = await pool.query(
    "SELECT candidate_id FROM auth_users WHERE id = $1 AND role = 'candidate'",
    [principal.sub]
  );
  const applicantId = String(account.rows[0]?.candidate_id ?? "");
  if (!applicantId) return res.status(409).json({ error: "candidate_registration_required", traceId: traceHeader(req) });
  const orderResult = await pool.query(`
    SELECT order_id, amount_paise, currency, status, razorpay_payment_id
    FROM payment_orders
    WHERE order_id = $1 AND applicant_id = $2
  `, [orderId, applicantId]);
  const order = orderResult.rows[0];
  if (!order) return res.status(404).json({ error: "payment_order_not_found", traceId: traceHeader(req) });
  const verifiedOrderId = String(order.order_id);
  if (!verifyCheckoutSignature(razorpayKeySecret, verifiedOrderId, paymentId, signature)) {
    return res.status(400).json({ error: "invalid_payment_signature", traceId: traceHeader(req) });
  }
  if (order.status === "paid") {
    if (order.razorpay_payment_id !== paymentId) {
      return res.status(409).json({ error: "payment_order_already_paid", traceId: traceHeader(req) });
    }
    return res.json({ feeStatus: "paid", duplicate: true, traceId: traceHeader(req) });
  }

  let providerResponse: Response;
  let providerPayment: { id?: string; order_id?: string; amount?: number; currency?: string; status?: string };
  try {
    providerResponse = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
      headers: {
        authorization: `Basic ${Buffer.from(`${razorpayKeyId}:${razorpayKeySecret}`).toString("base64")}`
      },
      signal: AbortSignal.timeout(10000)
    });
    providerPayment = await providerResponse.json() as typeof providerPayment;
  } catch (error) {
    console.error(JSON.stringify({ event: "razorpay.payment_lookup_failed", error: String(error) }));
    return res.status(502).json({ error: "razorpay_unavailable", traceId: traceHeader(req) });
  }
  if (!providerResponse.ok) {
    console.error(JSON.stringify({ event: "razorpay.payment_lookup_rejected", status: providerResponse.status }));
    return res.status(502).json({ error: "razorpay_payment_lookup_failed", traceId: traceHeader(req) });
  }
  if (providerPayment.id !== paymentId || providerPayment.order_id !== verifiedOrderId ||
    typeof providerPayment.amount !== "number" || !Number.isSafeInteger(providerPayment.amount) ||
    providerPayment.amount !== Number(order.amount_paise) ||
    typeof providerPayment.currency !== "string" || providerPayment.currency !== order.currency) {
    return res.status(409).json({ error: "payment_details_mismatch", traceId: traceHeader(req) });
  }
  if (providerPayment.status !== "captured") {
    return res.status(202).json({ feeStatus: "pending", paymentStatus: providerPayment.status, traceId: traceHeader(req) });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const outcome = await applyCapturedPayment(
      client,
      verifiedOrderId,
      paymentId,
      providerPayment.amount,
      providerPayment.currency,
      `checkout:${paymentId}`,
      traceHeader(req)
    );
    if (outcome === "not_found") {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "payment_order_not_found", traceId: traceHeader(req) });
    }
    if (outcome === "conflict" || outcome === "mismatch") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "payment_order_conflict", traceId: traceHeader(req) });
    }
    await client.query("COMMIT");
    return res.json({ feeStatus: "paid", duplicate: outcome === "duplicate", traceId: traceHeader(req) });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

app.post("/api/payments/webhook", async (req, res) => {
  if (!databaseEnabled) {
    return res.status(503).json({ error: "payment_storage_unavailable", traceId: traceHeader(req) });
  }
  const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody;
  const signature = req.header("x-razorpay-signature") ?? "";
  const eventId = req.header("x-razorpay-event-id") ?? "";
  if (!razorpayWebhookSecret) {
    return res.status(503).json({ error: "razorpay_webhook_not_configured", traceId: traceHeader(req) });
  }
  if (!rawBody || !eventId || eventId.length > 200 ||
    !verifyWebhookSignature(razorpayWebhookSecret, rawBody, signature)) {
    return res.status(401).json({ error: "invalid_webhook_signature", traceId: traceHeader(req) });
  }
  const eventType = String(req.body.event ?? "");
  if (!eventType) return res.status(400).json({ error: "webhook_event_required", traceId: traceHeader(req) });
  const payment = req.body.payload?.payment?.entity;
  const refund = req.body.payload?.refund?.entity;
  if (eventType === "payment.captured" &&
    (!payment || !/^order_[A-Za-z0-9]+$/.test(String(payment.order_id ?? "")) ||
      !/^pay_[A-Za-z0-9]+$/.test(String(payment.id ?? "")) ||
      payment.status !== "captured" || !Number.isSafeInteger(payment.amount) ||
      payment.currency !== "INR")) {
    return res.status(400).json({ error: "invalid_captured_payment_event", traceId: traceHeader(req) });
  }
  if ((eventType === "refund.processed" || eventType === "refund.failed") &&
    (!refund || !/^rfnd_[A-Za-z0-9]+$/.test(String(refund.id ?? "")) ||
      !/^pay_[A-Za-z0-9]+$/.test(String(refund.payment_id ?? "")) ||
      !isValidRefundAmount(Number(refund.amount)) ||
      refund.status !== (eventType === "refund.processed" ? "processed" : "failed"))) {
    return res.status(400).json({ error: "invalid_refund_event", traceId: traceHeader(req) });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const storedEvent = await client.query(`
      INSERT INTO payment_webhook_events (event_id, event_type)
      VALUES ($1, $2)
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id
    `, [eventId, eventType]);
    if (!storedEvent.rowCount) {
      await client.query("COMMIT");
      return res.json({ received: true, duplicate: true, traceId: traceHeader(req) });
    }
    if (eventType === "refund.processed" || eventType === "refund.failed") {
      const result = await client.query(`
        UPDATE objection_refunds AS r
        SET status = $2, updated_at = NOW()
        FROM payment_orders AS p
        WHERE r.payment_order_id = p.order_id
          AND r.razorpay_refund_id = $1
          AND r.amount_paise = $3
          AND p.razorpay_payment_id = $4
        RETURNING r.objection_id
      `, [
        String(refund.id),
        eventType === "refund.processed" ? "processed" : "failed",
        Number(refund.amount),
        String(refund.payment_id)
      ]);
      if (!result.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "refund_not_found", traceId: traceHeader(req) });
      }
      await client.query("COMMIT");
      return res.json({ received: true, refundStatus: eventType === "refund.processed" ? "processed" : "failed", traceId: traceHeader(req) });
    }
    if (eventType !== "payment.captured") {
      await client.query("COMMIT");
      return res.json({ received: true, ignored: true, traceId: traceHeader(req) });
    }

    const outcome = await applyCapturedPayment(
      client,
      String(payment.order_id),
      String(payment.id),
      Number(payment.amount),
      String(payment.currency),
      eventId,
      traceHeader(req)
    );
    if (outcome === "not_found") {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "payment_order_not_found", traceId: traceHeader(req) });
    }
    if (outcome === "mismatch" || outcome === "conflict") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "payment_order_conflict", traceId: traceHeader(req) });
    }
    await client.query("COMMIT");
    return res.json({ received: true, feeStatus: "paid", duplicate: outcome === "duplicate", traceId: traceHeader(req) });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

app.post("/api/payments/callback", (_req, res) => {
  return res.status(410).json({ error: "payment_callback_deprecated", use: "/api/payments/orders and /api/payments/verify" });
});

app.post("/api/objections/:id/refund", async (req, res) => {
  if (!databaseEnabled) {
    return res.status(503).json({ error: "refund_storage_unavailable", traceId: traceHeader(req) });
  }
  if (!razorpayKeyId || !razorpayKeySecret) {
    return res.status(503).json({ error: "razorpay_not_configured", traceId: traceHeader(req) });
  }

  const client = await pool.connect();
  let refundRequest: {
    idempotency_key: string;
    payment_order_id: string;
    payment_id: string;
    amount_paise: number;
    status: string;
    razorpay_refund_id: string | null;
  };
  try {
    await client.query("BEGIN");
    const objectionResult = await client.query(`
      SELECT id, applicant_id, status, refund_amount
      FROM answer_key_objections
      WHERE id = $1
      FOR UPDATE
    `, [req.params.id]);
    const objection = objectionResult.rows[0];
    if (!objection) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "objection_not_found", traceId: traceHeader(req) });
    }
    if (objection.status !== "accepted") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "objection_not_accepted", traceId: traceHeader(req) });
    }
    const amount = Number(objection.refund_amount);
    if (!isValidRefundAmount(amount)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "invalid_objection_refund_amount", traceId: traceHeader(req) });
    }

    const existing = await client.query(`
      SELECT idempotency_key, payment_order_id, payment_id, amount_paise, status, razorpay_refund_id
      FROM objection_refunds
      WHERE objection_id = $1
      FOR UPDATE
    `, [req.params.id]);
    if (existing.rowCount) {
      refundRequest = existing.rows[0];
      if (refundRequest.status === "processed") {
        await client.query("COMMIT");
        return res.json({
          objectionId: req.params.id,
          refundId: refundRequest.razorpay_refund_id,
          amountPaise: refundRequest.amount_paise,
          status: refundRequest.status,
          duplicate: true,
          traceId: traceHeader(req)
        });
      }
      if (refundRequest.status === "failed") {
        await client.query("COMMIT");
        return res.status(409).json({ error: "refund_previously_failed", traceId: traceHeader(req) });
      }
    } else {
      const paymentResult = await client.query(`
        SELECT order_id, amount_paise, razorpay_payment_id
        FROM payment_orders
        WHERE applicant_id = $1 AND status = 'paid' AND razorpay_payment_id IS NOT NULL
        ORDER BY paid_at DESC
        LIMIT 1
        FOR UPDATE
      `, [objection.applicant_id]);
      const order = paymentResult.rows[0];
      if (!order) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "captured_application_payment_not_found", traceId: traceHeader(req) });
      }
      const reservedResult = await client.query(`
        SELECT COALESCE(SUM(amount_paise), 0) AS reserved_paise
        FROM objection_refunds
        WHERE payment_order_id = $1 AND status IN ('pending', 'processed')
      `, [order.order_id]);
      if (Number(reservedResult.rows[0].reserved_paise) + amount > Number(order.amount_paise)) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "refund_exceeds_paid_amount", traceId: traceHeader(req) });
      }
      const idempotencyKey = randomUUID();
      const inserted = await client.query(`
        INSERT INTO objection_refunds (
          objection_id, payment_order_id, payment_id, amount_paise, idempotency_key, status
        ) VALUES ($1, $2, $3, $4, $5, 'pending')
        RETURNING idempotency_key, payment_order_id, payment_id, amount_paise, status, razorpay_refund_id
      `, [req.params.id, order.order_id, order.razorpay_payment_id, amount, idempotencyKey]);
      refundRequest = inserted.rows[0];
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  let providerResponse: Response;
  let providerRefund: { id?: string; payment_id?: string; amount?: number; status?: string };
  try {
    providerResponse = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(refundRequest.payment_id)}/refund`,
      {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${razorpayKeyId}:${razorpayKeySecret}`).toString("base64")}`,
          "content-type": "application/json",
          "X-Refund-Idempotency": refundRequest.idempotency_key
        },
        body: JSON.stringify({ amount: refundRequest.amount_paise, speed: "normal" }),
        signal: AbortSignal.timeout(10000)
      }
    );
    providerRefund = await providerResponse.json() as typeof providerRefund;
  } catch (error) {
    console.error(JSON.stringify({ event: "razorpay.refund_request_failed", error: String(error) }));
    return res.status(502).json({ error: "razorpay_unavailable", traceId: traceHeader(req) });
  }
  if (!providerResponse.ok) {
    console.error(JSON.stringify({ event: "razorpay.refund_rejected", status: providerResponse.status }));
    return res.status(502).json({ error: "razorpay_refund_failed", traceId: traceHeader(req) });
  }
  if (!isValidRefundResponse(providerRefund, refundRequest.payment_id, refundRequest.amount_paise)) {
    console.error(JSON.stringify({ event: "razorpay.refund_response_invalid" }));
    return res.status(502).json({ error: "razorpay_refund_response_invalid", traceId: traceHeader(req) });
  }
  await pool.query(`
    UPDATE objection_refunds
    SET razorpay_refund_id = $2, status = $3, updated_at = NOW()
    WHERE objection_id = $1
  `, [req.params.id, providerRefund.id, providerRefund.status]);
  if (providerRefund.status === "failed") {
    return res.status(502).json({ error: "razorpay_refund_failed", traceId: traceHeader(req) });
  }
  return res.json({
    objectionId: req.params.id,
    refundId: providerRefund.id,
    amountPaise: refundRequest.amount_paise,
    status: providerRefund.status,
    duplicate: false,
    traceId: traceHeader(req)
  });
});

app.post("/api/answer-keys", async (req, res) => {
  const version = Number(req.body.version);
  const answers = req.body.answers && typeof req.body.answers === "object" ? req.body.answers : {};
  const dropped = Array.isArray(req.body.dropped) ? req.body.dropped.map(String) : [];
  if (!Number.isInteger(version) || version < 1) {
    return res.status(400).json({ error: "positive integer version is required", traceId: traceHeader(req) });
  }
  if (databaseEnabled) {
    await pool.query(`
      INSERT INTO answer_keys (version, answers, dropped, status)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (version) DO UPDATE SET
        answers = EXCLUDED.answers,
        dropped = EXCLUDED.dropped,
        status = EXCLUDED.status
    `, [version, answers, JSON.stringify(dropped), String(req.body.status ?? "provisional")]);
  }
  await audit(req, "answer-key.published", "answer-key", String(version), { version, dropped });
  return res.status(201).json({ version, status: req.body.status ?? "provisional", traceId: traceHeader(req) });
});

app.get("/api/answer-keys/:version", async (req, res) => {
  if (!databaseEnabled) return res.json({ version: Number(req.params.version), status: "provisional" });
  const result = await pool.query("SELECT * FROM answer_keys WHERE version = $1", [Number(req.params.version)]);
  if (!result.rowCount) return res.status(404).json({ error: "answer_key_not_found", traceId: traceHeader(req) });
  return res.json(result.rows[0]);
});

app.post("/api/objections", async (req, res) => {
  const principal = currentPrincipal(res);
  if (!principal || principal.role !== "candidate") {
    return res.status(401).json({ error: "authentication_required", traceId: traceHeader(req) });
  }
  const account = databaseEnabled
    ? await pool.query("SELECT candidate_id FROM auth_users WHERE id = $1 AND role = 'candidate'", [principal.sub])
    : undefined;
  const applicantId = String(account?.rows[0]?.candidate_id ?? "");
  if (!applicantId) return res.status(409).json({ error: "candidate_registration_required", traceId: traceHeader(req) });
  const id = randomUUID();
  const questionId = String(req.body.questionId ?? "");
  const version = Number(req.body.answerKeyVersion);
  if (!applicantId || !questionId || !Number.isInteger(version)) {
    return res.status(400).json({ error: "applicantId, questionId and answerKeyVersion are required", traceId: traceHeader(req) });
  }
  if (databaseEnabled) {
    await pool.query(`
      INSERT INTO answer_key_objections (
        id, applicant_id, answer_key_version, question_id, proposed_answers, justification
      ) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (id) DO UPDATE SET
        proposed_answers = EXCLUDED.proposed_answers,
        justification = EXCLUDED.justification,
        updated_at = NOW()
    `, [id, applicantId, version, questionId, JSON.stringify(req.body.proposedAnswers ?? []), req.body.justification ?? null]);
  }
  await audit(req, "objection.submitted", "objection", id, { applicantId, questionId, version });
  return res.status(201).json({ objectionId: id, status: "submitted", traceId: traceHeader(req) });
});

app.post("/api/objections/:id/decide", async (req, res) => {
  const status = req.body.status === "accepted" ? "accepted" : "rejected";
  const decision = String(req.body.decision ?? "");
  if (databaseEnabled) {
    const amount = Number(req.body.refundAmount);
    if (status === "accepted" && !isValidRefundAmount(amount)) {
      return res.status(400).json({ error: "refundAmount must be an integer of at least 100 paise", traceId: traceHeader(req) });
    }
    const existingRefund = await pool.query(
      "SELECT 1 FROM objection_refunds WHERE objection_id = $1 LIMIT 1",
      [req.params.id]
    );
    if (existingRefund.rowCount) {
      return res.status(409).json({ error: "objection_refund_already_started", traceId: traceHeader(req) });
    }
    const result = await pool.query(`
      UPDATE answer_key_objections
      SET status = $1, decision = $2, refund_amount = $3, updated_at = NOW()
      WHERE id = $4
      RETURNING id
    `, [status, decision, status === "accepted" ? amount : null, req.params.id]);
    if (!result.rowCount) {
      return res.status(404).json({ error: "objection_not_found", traceId: traceHeader(req) });
    }
  }
  await audit(req, "objection.decided", "objection", req.params.id, { status, decision });
  return res.json({ objectionId: req.params.id, status, decision, traceId: traceHeader(req) });
});

app.post("/api/allocation/run", async (req, res) => {
  if (!hasValidAllocationApplicants(req.body.applicants)) {
    return res.status(400).json({
      error: "each applicant must have an ID, application time, and three distinct district preferences",
      traceId: traceHeader(req)
    });
  }
  const applicants = req.body.applicants;
  const centres = Array.isArray(req.body.centres) ? req.body.centres : [];
  const shiftDetails = req.body.shiftDetails ?? {};

  if (!shiftDetails || typeof shiftDetails !== "object" || Array.isArray(shiftDetails) ||
      !validOptionalText(shiftDetails.name, 120) ||
      !validExamDate(shiftDetails.examDate) ||
      !validExamTime(shiftDetails.reportingTime) ||
      !validExamTime(shiftDetails.startTime) ||
      !validExamTime(shiftDetails.endTime)) {
    return res.status(400).json({
      error: "invalid_shift_details",
      traceId: traceHeader(req)
    });
  }

  for (const centre of centres) {
    if (!centre || typeof centre !== "object" ||
        !validOptionalText(centre.name, 160) ||
        !validOptionalText(centre.address, 500) ||
        !validOptionalText(centre.city, 120) ||
        !validOptionalText(centre.state, 120) ||
        !validOptionalText(centre.postalCode, 24)) {
      return res.status(400).json({
        error: "invalid_centre_details",
        traceId: traceHeader(req)
      });
    }
  }

  const result = allocateApplicants(applicants, centres);
  if (databaseEnabled) {
    for (const [applicantId, centreId] of result.allocation) {
      const centre = centres.find((item: { id?: string }) => item.id === centreId);
      await pool.query(`
        INSERT INTO allocations (
          applicant_id, centre_id, shift_id, allocation_version,
          centre_name, centre_address, centre_city, centre_state, centre_postal_code,
          exam_date, shift_name, reporting_time, exam_start_time, exam_end_time
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        ON CONFLICT (applicant_id) DO UPDATE SET
          centre_id = EXCLUDED.centre_id,
          shift_id = EXCLUDED.shift_id,
          allocation_version = EXCLUDED.allocation_version,
          centre_name = EXCLUDED.centre_name,
          centre_address = EXCLUDED.centre_address,
          centre_city = EXCLUDED.centre_city,
          centre_state = EXCLUDED.centre_state,
          centre_postal_code = EXCLUDED.centre_postal_code,
          exam_date = EXCLUDED.exam_date,
          shift_name = EXCLUDED.shift_name,
          reporting_time = EXCLUDED.reporting_time,
          exam_start_time = EXCLUDED.exam_start_time,
          exam_end_time = EXCLUDED.exam_end_time,
          created_at = NOW()
      `, [
        applicantId,
        centreId,
        String(req.body.shiftId ?? "SHIFT-1"),
        String(req.body.allocationVersion ?? "1"),
        centre.name?.trim() || null,
        centre.address?.trim() || null,
        centre.city?.trim() || null,
        centre.state?.trim() || null,
        centre.postalCode?.trim() || null,
        shiftDetails.examDate || null,
        shiftDetails.name?.trim() || null,
        shiftDetails.reportingTime || null,
        shiftDetails.startTime || null,
        shiftDetails.endTime || null
      ]);
    }
  }
  await audit(req, "allocation.completed", "allocation-run", String(req.body.runId ?? randomUUID()), { complete: result.complete, count: result.allocation.size });
  res.json({
    complete: result.complete,
    allocations: Object.fromEntries(result.allocation),
    remainingSeats: Object.fromEntries(result.remaining),
    traceId: traceHeader(req)
  });
});

app.post("/api/admit-cards/run", async (req, res) => {
  const traceId = traceHeader(req);
  const rawCandidateIds: unknown = req.body.candidateIds;
  const candidateIds: string[] = Array.isArray(rawCandidateIds)
    ? [...new Set(rawCandidateIds.map(value => String(value)))]
    : [];
  const runId = String(req.body.runId ?? randomUUID());
 if (!isObjectId(runId) || candidateIds.length === 0 || candidateIds.some(id => !isObjectId(id))) {
  return res.status(400).json({ error: "valid runId and candidateIds are required", traceId });
}

const principal = currentPrincipal(res);

if (principal?.role === "candidate") {
  if (candidateIds.length !== 1) {
    return res.status(403).json({ error: "candidates_can_only_generate_their_own_admit_card", traceId });
  }

  if (!(await authorizeCandidateAccess(res, candidateIds[0]))) {
    return;
  }
}
if (databaseEnabled) {
  const allocationCheck = await pool.query(`
    SELECT
      requested.candidate_id,
      al.applicant_id,
      (
        al.centre_id IS NOT NULL AND
        al.shift_id IS NOT NULL AND
        al.allocation_version IS NOT NULL AND
        al.exam_date IS NOT NULL AND
        al.reporting_time IS NOT NULL AND
        al.exam_start_time IS NOT NULL AND
        al.exam_end_time IS NOT NULL
      ) AS allocation_complete
    FROM UNNEST($1::text[]) AS requested(candidate_id)
    LEFT JOIN allocations al
      ON al.applicant_id = requested.candidate_id
  `, [candidateIds]);

  const invalidAllocations = allocationCheck.rows
    .filter(row => !row.applicant_id || !row.allocation_complete)
    .map(row => row.candidate_id);

  if (invalidAllocations.length > 0) {
    return res.status(409).json({
      error: "complete_exam_allocation_required",
      message: "Admit cards can only be generated after a complete exam allocation is assigned.",
      candidates: invalidAllocations,
      traceId
    });
  }
}

let completed: string[];
  let remaining: string[];
  if (databaseEnabled) {
    const verificationTokens = candidateIds.map(() =>
      randomBytes(32).toString("base64url")
    );
    await pool.query(`
      INSERT INTO admit_card_generations (
        run_id, candidate_id, status, verification_token
      )
      SELECT $1, candidate_id, 'queued', verification_token
      FROM UNNEST($2::text[], $3::text[])
        AS candidates(candidate_id, verification_token)
      ON CONFLICT (run_id, candidate_id) DO UPDATE
      SET status = 'queued',
          verification_token = EXCLUDED.verification_token,
          updated_at = NOW()
      WHERE admit_card_generations.status = 'failed'
    `, [runId, candidateIds, verificationTokens]);
    const stored = await pool.query(`
      SELECT candidate_id, status
      FROM admit_card_generations
      WHERE run_id = $1
      ORDER BY candidate_id
    `, [runId]);
    completed = stored.rows.filter(row => row.status === "completed").map(row => String(row.candidate_id));
    remaining = stored.rows.filter(row => row.status !== "completed").map(row => String(row.candidate_id));
  } else {
    const run = new ResumableRun(candidateIds);
    run.resume(bulkRuns.get(runId) ?? []);
    runs.set(runId, run);
    completed = run.getCompleted();
    remaining = run.getRemaining();
    bulkRuns.set(runId, completed);
  }
  if (queuesEnabled) {
    try {
      await Promise.all(remaining.map(candidateId => {
        const jobId = `admit-${createHash("sha256").update(`${runId}\0${candidateId}`).digest("hex")}`;
        return queues.admitCards.add("generate-admit-card", { runId, candidateId, traceId }, {
          jobId,
          priority: runId === "urgent" ? 1 : 10,
          attempts: 10,
          backoff: { type: "exponential", delay: 1000 },
          removeOnComplete: 1000,
          removeOnFail: true
        });
      }));
    } catch (error) {
      console.error(JSON.stringify({ event: "queue.enqueue_failed", queue: "admit-cards", runId, traceId, error: String(error) }));
      return res.status(503).json({ error: "admit_card_queue_unavailable", runId, traceId });
    }
  }
  return res.json({ runId, generated: completed, remaining, traceId });
});

app.get("/api/admit-cards/verify/:token", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!databaseEnabled) {
    return res.status(503).json({ error: "verification_storage_unavailable" });
  }

  const token = req.params.token;
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) {
    return res.status(404).json({ valid: false, status: "not_found" });
  }

  const result = await pool.query(`
    SELECT candidate_id, status, card_version, invalidated_at
    FROM admit_card_generations
    WHERE verification_token = $1
  `, [token]);
  if (!result.rowCount) {
    return res.status(404).json({ valid: false, status: "not_found" });
  }

  const generation = result.rows[0];
  if (generation.status !== "completed") {
    return res.json({ valid: false, status: generation.status });
  }
  if (generation.invalidated_at) {
    return res.json({ valid: false, status: "superseded" });
  }

  return res.json({
    valid: true,
    status: "active",
    candidateId: generation.candidate_id,
    cardVersion: generation.card_version
  });
});

app.get("/api/admit-cards/runs/:runId/status", async (req, res) => {
  if (!databaseEnabled) {
    const run = runs.get(req.params.runId);
    if (!run) return res.status(404).json({ error: "admit_card_run_not_found", traceId: traceHeader(req) });
    const completed = run.getCompleted();
    const remaining = run.getRemaining();
    return res.json({ runId: req.params.runId, completed, remaining, failed: [], complete: remaining.length === 0, traceId: traceHeader(req) });
  }
  const result = await pool.query(`
    SELECT candidate_id, status
    FROM admit_card_generations
    WHERE run_id = $1
    ORDER BY candidate_id
  `, [req.params.runId]);
  if (!result.rowCount) {
    return res.status(404).json({ error: "admit_card_run_not_found", traceId: traceHeader(req) });
  }
  const completed = result.rows.filter(row => row.status === "completed").map(row => String(row.candidate_id));
  const failed = result.rows.filter(row => row.status === "failed").map(row => String(row.candidate_id));
  const remaining = result.rows.filter(row => row.status === "queued").map(row => String(row.candidate_id));
  return res.json({
    runId: req.params.runId,
    completed,
    failed,
    remaining,
    complete: completed.length === result.rowCount,
    traceId: traceHeader(req)
  });
});

app.get("/api/admit-cards/:candidateId/download", async (req, res) => {
  const candidateId = req.params.candidateId;

  if (!isObjectId(candidateId)) {
    return res.status(400).json({ error: "invalid_candidate_id", traceId: traceHeader(req) });
  }

  if (!(await authorizeCandidateAccess(res, candidateId))) return;

  if (!databaseEnabled || !objectStorageConfigured) {
    return res.status(503).json({ error: "admit_card_storage_unavailable", traceId: traceHeader(req) });
  }

  const result = await pool.query(`
    SELECT object_key, card_version
    FROM admit_card_generations
    WHERE candidate_id = $1
      AND status = 'completed'
      AND object_key IS NOT NULL
      AND invalidated_at IS NULL
    ORDER BY card_version DESC, updated_at DESC
    LIMIT 1
  `, [candidateId]);

  if (!result.rowCount) {
    return res.status(404).json({ error: "admit_card_not_available", traceId: traceHeader(req) });
  }

  try {
    const storedObject = await objectStorage.send(new GetObjectCommand({
      Bucket: objectBucket,
      Key: result.rows[0].object_key
    }));

    if (!storedObject.Body) {
      return res.status(404).json({ error: "admit_card_file_not_found", traceId: traceHeader(req) });
    }

    const pdf = Buffer.from(await storedObject.Body.transformToByteArray());

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="admit-card-${candidateId}.pdf"`);
    res.setHeader("Content-Length", String(pdf.length));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Card-Version", String(result.rows[0].card_version));

    return res.send(pdf);
  } catch (error) {
    console.error(JSON.stringify({
      event: "admit-card.download-failed",
      candidateId,
      traceId: traceHeader(req),
      error: String(error)
    }));

    return res.status(502).json({ error: "admit_card_download_failed", traceId: traceHeader(req) });
  }
});

app.get("/api/admit-cards/:candidateId/status", async (req, res) => {
  if (!(await authorizeCandidateAccess(res, req.params.candidateId))) return;

  if (databaseEnabled) {
    const result = await pool.query(`
      SELECT status
      FROM admit_card_generations
      WHERE candidate_id = $1
      ORDER BY updated_at DESC
      LIMIT 1
    `, [req.params.candidateId]);

    if (!result.rowCount) {
      return res.json({
        candidateId: req.params.candidateId,
        status: "not_requested"
      });
    }

    const storedStatus = String(result.rows[0].status);
    const status =
      storedStatus === "completed" ? "ready" :
      storedStatus === "failed" ? "failed" :
      "queued";

    return res.json({
      candidateId: req.params.candidateId,
      status
    });
  }

  const all = [...bulkRuns.values()].flat();

  return res.json({
    candidateId: req.params.candidateId,
    status: all.includes(req.params.candidateId) ? "ready" : "not_requested"
  });
});


app.post("/api/uploads/batch", async (req, res) => {
  const batchId = String(req.body.batchId ?? "");
  if (!batchId) return res.status(400).json({ error: "batchId is required", traceId: traceHeader(req) });
  let accepted = uploadKey(batchId, uploadedBatches);
  if (databaseEnabled) {
    const inserted = await pool.query(`
      INSERT INTO uploaded_batches (batch_id, hub_id, object_key, trace_id)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (batch_id) DO NOTHING
      RETURNING batch_id
    `, [batchId, String(req.body.hubId ?? "default"), String(req.body.objectKey ?? `batches/${batchId}`), traceHeader(req)]);
    accepted = Boolean(inserted.rowCount);
  }
  res.json({ batchId, accepted, traceId: traceHeader(req) });
});


app.post("/api/scoring/rescore", async (req, res) => {
  const traceId = traceHeader(req);
  const key = req.body.key;
  const sheets = Array.isArray(req.body.sheets) ? req.body.sheets : [];
  const normalisationVersion = Number(req.body.normalisationVersion ?? 1);

  const marks = sheets.map((sheet: {
    candidateId: string;
    answers: Record<string, number>;
    shiftMean: number;
    shiftSd: number;
  }) => {
    const score = scoreAnswers(sheet.answers, key);
    const normalized = normalise(
      score.raw,
      sheet.shiftMean,
      sheet.shiftSd,
      req.body.overallMean ?? 75,
      req.body.overallSd ?? 15
    );

    return {
      candidateId: sheet.candidateId,
      raw: score.raw,
      normalised: normalized,
      keyVersion: key.version,
      breakdown: score.breakdown
    };
  });

  const rescoringMarks: Array<{
  sheetId: string;
  candidateId: string;
  raw: number;
  normalised: number;
  keyVersion: number;
}> = marks.map((mark: {
  candidateId: string;
  raw: number;
  normalised: number;
  keyVersion: number;
}) => {
  const sheetId = String(
    req.body.sheetIds?.[mark.candidateId] ??
    `sheet-${mark.candidateId}-${key.version}`
  );

  return {
    sheetId,
    candidateId: mark.candidateId,
    raw: mark.raw,
    normalised: mark.normalised,
    keyVersion: mark.keyVersion
  };
});
  // NEW validation block goes here


  if (databaseEnabled) {
    const sheetIds = rescoringMarks.map(mark => mark.sheetId);

    const eligibility = await pool.query(`
      SELECT
        s.sheet_id,
        s.status,
        s.ocr_status,
        s.corrupt,
        r.decision AS review_decision,
r.corrected_text AS review_corrected_text
      FROM answer_sheets s
      LEFT JOIN answer_sheet_reviews r ON r.sheet_id = s.sheet_id
      WHERE s.sheet_id = ANY($1::text[])
    `, [sheetIds]);

    const sheetStates = new Map(
      eligibility.rows.map(row => [row.sheet_id, row])
    );

        const blockedSheets = rescoringMarks.filter(mark => {
      const sheet = sheetStates.get(mark.sheetId);

      return isSheetBlockedFromScoring(sheet);
    });


    if (blockedSheets.length > 0) {
      return res.status(409).json({
        error: "sheets_not_eligible_for_scoring",
        blockedSheetIds: blockedSheets.map(mark => mark.sheetId),
        traceId
      });
    }
  }

  const persistence = await persistRescoring({
    databaseEnabled,
    queuesEnabled,
    enqueue: async () => {
      await queues.rescoring.add("rescore-complete", {
        traceId,
        keyVersion: key.version,
        normalisationVersion,
        marks: rescoringMarks,
        simulateCrashAfterCommit: Boolean(req.body.simulateCrashAfterCommit)
      }, {
        attempts: 20,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: 1000,
        removeOnFail: false
      });
    },
    persistSynchronously: async () => {
      for (const mark of rescoringMarks) {
        await pool.query(`
          INSERT INTO sheet_scores (
            sheet_id, candidate_id, raw_mark, normalised_mark,
            answer_key_version, normalisation_version, object_key, trace_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (sheet_id) DO UPDATE SET
            raw_mark = EXCLUDED.raw_mark,
            normalised_mark = EXCLUDED.normalised_mark,
            answer_key_version = EXCLUDED.answer_key_version,
            normalisation_version = EXCLUDED.normalisation_version,
            object_key = EXCLUDED.object_key,
            trace_id = EXCLUDED.trace_id
        `, [
          mark.sheetId,
          mark.candidateId,
          mark.raw,
          mark.normalised,
          mark.keyVersion,
          normalisationVersion,
          `sheets/${mark.sheetId}`,
          traceId
        ]);
      }
    }
  });

  if ("error" in persistence) {
    if (persistence.error === "rescoring_queue_unavailable") {
      console.error(JSON.stringify({
        event: "queue.enqueue_failed",
        queue: "rescoring",
        traceId,
        keyVersion: key.version,
        error: String(persistence.cause)
      }));
    }
    return res.status(503).json({
      error: persistence.error,
      traceId
    });
  }

  res.json({
    keyVersion: key.version,
    marks,
    traceId
  });
});


app.get("/api/results/:candidateId", async (req, res) => {
  if (!(await authorizeCandidateAccess(res, req.params.candidateId))) return;
  res.setHeader("Cache-Control", "private, no-store");
  let published: unknown = resultReadModel.get(req.params.candidateId);
  if (databaseEnabled) {
    const [stored, latest] = await Promise.all([
      pool.query("SELECT payload FROM result_read_model WHERE candidate_id = $1", [req.params.candidateId]),
      pool.query("SELECT COALESCE(MAX(revision), 0) AS revision FROM published_results")
    ]);
    if (stored.rowCount) published = stored.rows[0].payload;
    publishedRevision = Math.max(publishedRevision, Number(latest.rows[0]?.revision ?? 0));
  }
  res.json({
    candidateId: req.params.candidateId,
    revision: publishedRevision,
    published: publishedRevision > 0,
    ...(typeof published === "object" && published ? published as object : { notice: "Final result" })
  });
});

app.post("/api/qr/check", async (req, res) => {
  const token = String(req.body.verificationToken ?? "");
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) {
    return res.status(400).json({ error: "valid_verification_token_required", traceId: traceHeader(req) });
  }
  if (!databaseEnabled) {
    return res.status(503).json({ error: "verification_storage_unavailable", traceId: traceHeader(req) });
  }
  const result = await pool.query(`
    SELECT candidate_id, status, card_version, invalidated_at
    FROM admit_card_generations
    WHERE verification_token = $1
  `, [token]);
  const generation = result.rows[0];
  const valid = generation?.status === "completed" && !generation.invalidated_at;
  return res.json({
    valid,
    ...(valid
      ? { candidateId: generation.candidate_id, cardVersion: generation.card_version }
      : { status: generation?.invalidated_at ? "superseded" : generation?.status ?? "not_found" }),
    traceId: traceHeader(req)
  });
});

app.post("/api/simulators/faults", (req, res) => res.json({ configured: req.body }));

app.post("/api/centres/:centreId/cancel", (req, res) => {
  if (!hasValidAllocationApplicants(req.body.applicants)) {
    return res.status(400).json({
      error: "each applicant must have an ID, application time, and three distinct district preferences",
      traceId: traceHeader(req)
    });
  }
  const applicants = req.body.applicants;
  const centres = Array.isArray(req.body.centres) ? req.body.centres : [];
  const previousResult = allocateApplicants(applicants, centres);
  const result = reallocateCancelledCentre(
    applicants,
    centres,
    req.params.centreId,
    { allocations: previousResult.allocation, remaining: previousResult.remaining }
  );
  for (const [candidateId, centreId] of result.allocations) {
    const oldCentre = previousResult.allocation.get(candidateId);
    if (oldCentre === req.params.centreId && oldCentre !== centreId) obsoleteCards.set(candidateId, `admit-card-${candidateId}-old`);
  }
  res.json({ complete: result.complete, allocations: Object.fromEntries(result.allocations), movedCandidates: [...result.affectedMoved], traceId: traceHeader(req) });
});

app.post("/api/admit-cards/:candidateId/reissue", async (req, res) => {
  const candidateId = req.params.candidateId;
  const traceId = traceHeader(req);
  if (!isObjectId(candidateId)) {
    return res.status(400).json({ error: "invalid_candidate_id", traceId });
  }
  if (currentPrincipal(res)?.role === "candidate" &&
      !(await authorizeCandidateAccess(res, candidateId))) {
    return;
  }
  if (!databaseEnabled || !queuesEnabled) {
    return res.status(503).json({ error: "admit_card_queue_unavailable", traceId });
  }

  const requestedRunId = req.body.runId;
  const runId = requestedRunId == null
    ? `reissue-${randomUUID()}`
    : String(requestedRunId);
  if (!isObjectId(runId)) {
    return res.status(400).json({ error: "valid_run_id_required", traceId });
  }

  const verificationToken = randomBytes(32).toString("base64url");
  await pool.query(`
    INSERT INTO admit_card_generations (
      run_id, candidate_id, status, verification_token
    )
    VALUES ($1, $2, 'queued', $3)
    ON CONFLICT (run_id, candidate_id) DO UPDATE
    SET status = 'queued',
        verification_token = EXCLUDED.verification_token,
        updated_at = NOW()
    WHERE admit_card_generations.status = 'failed'
  `, [runId, candidateId, verificationToken]);

  const generation = await pool.query(
    `SELECT status
     FROM admit_card_generations
     WHERE run_id = $1 AND candidate_id = $2`,
    [runId, candidateId]
  );
  if (!generation.rowCount) {
    return res.status(500).json({ error: "admit_card_generation_not_created", traceId });
  }

  if (generation.rows[0].status !== "completed") {
    const jobId = `admit-${createHash("sha256")
      .update(`${runId}\0${candidateId}`)
      .digest("hex")}`;
    try {
      await queues.admitCards.add(
        "generate-admit-card",
        { runId, candidateId, traceId },
        {
          jobId,
          priority: 1,
          attempts: 10,
          backoff: { type: "exponential", delay: 1000 },
          removeOnComplete: 1000,
          removeOnFail: true
        }
      );
    } catch (error) {
      console.error(JSON.stringify({
        event: "queue.enqueue_failed",
        queue: "admit-cards",
        runId,
        traceId,
        error: String(error)
      }));
      await pool.query(`
        UPDATE admit_card_generations
        SET status = 'failed', updated_at = NOW()
        WHERE run_id = $1 AND candidate_id = $2 AND status = 'queued'
      `, [runId, candidateId]);
      return res.status(503).json({ error: "admit_card_queue_unavailable", runId, traceId });
    }
  }

  return res.status(generation.rows[0].status === "completed" ? 200 : 202).json({
    candidateId,
    runId,
    status: generation.rows[0].status,
    priority: "urgent",
    traceId
  });
});

app.post("/api/attendance", async (req, res) => {
  const eventId = String(req.body.eventId ?? randomUUID());
  attendanceLedger.record({
    candidateId: String(req.body.candidateId ?? ""),
    status: req.body.status === "absent" ? "absent" : "present",
    receivedAt: Number(req.body.receivedAt ?? Date.now()),
    eventId
  });
  if (databaseEnabled) {
    await pool.query(`
      INSERT INTO attendance_events (event_id, candidate_id, status, received_at, trace_id)
      VALUES ($1, $2, $3, to_timestamp($4 / 1000.0), $5)
      ON CONFLICT (event_id) DO NOTHING
    `, [eventId, String(req.body.candidateId ?? ""), req.body.status === "absent" ? "absent" : "present", Number(req.body.receivedAt ?? Date.now()), traceHeader(req)]);
  }
  res.json({ accepted: true, traceId: traceHeader(req) });
});

app.put("/api/sheets/:sheetId/file", express.raw({ type: "*/*", limit: "50mb" }), async (req, res) => {
  const sheetId = req.params.sheetId;
  const contentType = (req.header("content-type") ?? "").split(";")[0].toLowerCase();
  const supportedTypes = new Set(["image/jpeg", "image/png", "image/tiff", "image/webp", "application/pdf"]);
  if (!isObjectId(sheetId)) return res.status(400).json({ error: "invalid_sheet_id", traceId: traceHeader(req) });
  if (!supportedTypes.has(contentType)) return res.status(415).json({ error: "unsupported_sheet_type", traceId: traceHeader(req) });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: "sheet_body_required", traceId: traceHeader(req) });
  }
  if (!matchesFileSignature(req.body, contentType)) {
    return res.status(415).json({ error: "sheet_content_type_mismatch", traceId: traceHeader(req) });
  }
  const objectKey = `sheets/${sheetId}/original`;
  const candidateId = String(req.header("x-candidate-id") ?? "").trim();
  const batchId = String(req.header("x-batch-id") ?? "").trim();
  if (candidateId.length > 100 || batchId.length > 100) {
    return res.status(400).json({ error: "sheet_candidate_or_batch_id_too_long", traceId: traceHeader(req) });
  }
  try {
    await ensureObjectBucket();
    await objectStorage.send(new PutObjectCommand({
      Bucket: objectBucket,
      Key: objectKey,
      Body: req.body,
      ContentType: contentType
    }));
  } catch (error) {
    console.error(JSON.stringify({ event: "object_storage.write_failed", objectKey, error: String(error) }));
    return res.status(502).json({ error: "object_storage_unavailable", traceId: traceHeader(req) });
  }
  if (databaseEnabled) {
    await pool.query(`
      INSERT INTO answer_sheets (sheet_id, candidate_id, batch_id, object_key, corrupt, status, trace_id)
      VALUES ($1, NULLIF($2, ''), NULLIF($3, ''), $4, FALSE, 'stored', $5)
      ON CONFLICT (sheet_id) DO UPDATE SET
        candidate_id = EXCLUDED.candidate_id,
        batch_id = EXCLUDED.batch_id,
        object_key = EXCLUDED.object_key,
        status = 'stored',
        ocr_status = 'pending',
        ocr_text = NULL,
        ocr_error = NULL,
        trace_id = EXCLUDED.trace_id
    `, [sheetId, candidateId, batchId, objectKey, traceHeader(req)]);
    if (queuesEnabled) {
      await pool.query(
        "UPDATE answer_sheets SET ocr_status = 'queued' WHERE sheet_id = $1",
        [sheetId]
      );
      try {
        await queues.sheetOcr.add("extract-text", { sheetId, objectKey, contentType }, {
          jobId: `sheet-ocr-${sheetId}`,
          attempts: 3,
          backoff: { type: "exponential", delay: 1000 },
          removeOnComplete: true
        });
      } catch (error) {
        console.error(JSON.stringify({ event: "sheet_ocr.enqueue_failed", sheetId, error: String(error) }));
        await pool.query(
          "UPDATE answer_sheets SET ocr_status = 'failed', ocr_error = 'ocr_queue_unavailable' WHERE sheet_id = $1",
          [sheetId]
        );
        return res.status(503).json({ error: "ocr_queue_unavailable", sheetId, traceId: traceHeader(req) });
      }
    } else {
     await pool.query(`
  UPDATE answer_sheets
  SET
    status = 'manual_review',
    ocr_status = 'manual_review',
    ocr_error = 'ocr_queue_disabled',
    updated_at = NOW()
  WHERE sheet_id = $1
`, [sheetId]);

await pool.query(`
  INSERT INTO reviewer_alerts (id, sheet_id, reason)
  VALUES ($1, $2, $3)
  ON CONFLICT (sheet_id) DO NOTHING
`, [
  randomUUID(),
  sheetId,
  "ocr_queue_disabled"
]);
}
  }
  await audit(req, "answer-sheet.file-uploaded", "answer-sheet", sheetId, { objectKey, contentType, size: req.body.length });
  return res.json({
    sheetId,
    objectKey,
    contentType,
    size: req.body.length,
    ocrStatus: databaseEnabled && queuesEnabled ? "queued" : "manual_review",
    traceId: traceHeader(req)
  });
});

app.get("/api/sheets/:sheetId/ocr", async (req, res) => {
  if (!databaseEnabled) {
    return res.status(503).json({ error: "sheet_storage_unavailable", traceId: traceHeader(req) });
  }
  const result = await pool.query(`
    SELECT sheet_id, status, ocr_status, ocr_text, ocr_error
    FROM answer_sheets
    WHERE sheet_id = $1
  `, [req.params.sheetId]);
  if (!result.rowCount) {
    return res.status(404).json({ error: "answer_sheet_not_found", traceId: traceHeader(req) });
  }
  return res.json({ ...result.rows[0], traceId: traceHeader(req) });
});

app.post("/api/sheets/:sheetId/upload", async (req, res) => {
  const sheetId = req.params.sheetId;
  const batchAccepted = uploadKey(String(req.body.batchId ?? sheetId), uploadedBatches);
  const corrupted = req.body.corrupt === true;
  if (corrupted) corruptSheets.set(sheetId, "CORRUPT_IMAGE");
  const attendance = attendanceLedger.get(String(req.body.candidateId ?? ""));
  const flaggedAbsent = attendance?.status === "absent";
  if (databaseEnabled) {
    await pool.query(`
      INSERT INTO answer_sheets (sheet_id, candidate_id, batch_id, object_key, corrupt, status, trace_id)
      VALUES ($1, NULLIF($2, ''), NULLIF($3, ''), $4, $5, $6, $7)
      ON CONFLICT (sheet_id) DO UPDATE SET
        candidate_id = EXCLUDED.candidate_id,
        batch_id = EXCLUDED.batch_id,
        object_key = EXCLUDED.object_key,
        corrupt = EXCLUDED.corrupt,
        status = EXCLUDED.status,
        trace_id = EXCLUDED.trace_id
    `, [sheetId, String(req.body.candidateId ?? ""), String(req.body.batchId ?? ""), `sheets/${sheetId}`, corrupted, flaggedAbsent ? "flagged_absent" : (corrupted ? "manual_review" : "received"), traceHeader(req)]);
    if (corrupted || flaggedAbsent) {
      await pool.query(`
        INSERT INTO reviewer_alerts (id, sheet_id, reason)
        VALUES ($1, $2, $3)
        ON CONFLICT (sheet_id) DO NOTHING
      `, [
        `REVIEW-${sheetId}`,
        sheetId,
        flaggedAbsent ? "delayed_attendance" : "corrupted_answer_sheet"
      ]);
    }
  }
  res.json({ sheetId, accepted: batchAccepted, flaggedAbsent, corrupt: corrupted, scoreable: batchAccepted && !corrupted && !flaggedAbsent, traceId: traceHeader(req) });
});


app.get("/api/sheets/review-queue", async (req, res) => {
  if (!databaseEnabled) {
    return res.status(503).json({
      error: "sheet_storage_unavailable",
      traceId: traceHeader(req)
    });
  }

  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);

  const result = await pool.query(`
    SELECT
      s.sheet_id,
      s.candidate_id,
      s.batch_id,
      s.status,
      s.ocr_status,
      s.ocr_error,
      s.corrupt,
      s.created_at
    FROM answer_sheets s
    LEFT JOIN answer_sheet_reviews r ON r.sheet_id = s.sheet_id
    WHERE r.sheet_id IS NULL
      AND (
        s.status = 'manual_review'
        OR s.ocr_status IN ('manual_review', 'failed')
        OR s.corrupt = TRUE
      )
    ORDER BY s.created_at ASC
    LIMIT $1 OFFSET $2
  `, [limit, offset]);

  return res.json({
    items: result.rows,
    limit,
    offset,
    traceId: traceHeader(req)
  });
});

app.get("/api/sheets/reviewer-alerts", async (req, res) => {
  if (!databaseEnabled) {
    return res.status(503).json({
      error: "sheet_storage_unavailable",
      traceId: traceHeader(req)
    });
  }

  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);

  const result = await pool.query(`
    SELECT
      a.id,
      a.sheet_id,
      a.reason,
      a.status,
      a.created_at,
      a.acknowledged_at,
      s.candidate_id,
      s.batch_id,
      s.ocr_status,
      s.ocr_error
    FROM reviewer_alerts a
    JOIN answer_sheets s ON s.sheet_id = a.sheet_id
    ORDER BY
      CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END,
      a.created_at ASC
    LIMIT $1 OFFSET $2
  `, [limit, offset]);

  return res.json({
    items: result.rows,
    limit,
    offset,
    traceId: traceHeader(req)
  });
});
app.post("/api/sheets/reviewer-alerts/:alertId/acknowledge", async (req, res) => {
  if (!databaseEnabled) {
    return res.status(503).json({
      error: "sheet_storage_unavailable",
      traceId: traceHeader(req)
    });
  }

  const result = await pool.query(`
    UPDATE reviewer_alerts
    SET status = 'acknowledged',
        acknowledged_at = NOW()
    WHERE id = $1
    RETURNING id, sheet_id, reason, status, acknowledged_at
  `, [req.params.alertId]);

  if (result.rowCount === 0) {
    return res.status(404).json({
      error: "reviewer_alert_not_found",
      traceId: traceHeader(req)
    });
  }

  return res.json({
    alert: result.rows[0],
    traceId: traceHeader(req)
  });
});
app.post("/api/sheets/:sheetId/review", async (req, res) => {
  const principal = currentPrincipal(res);

  if (!principal || !["administrator", "controller"].includes(principal.role)) {
    return res.status(403).json({
      error: "forbidden",
      traceId: traceHeader(req)
    });
  }
  const decision = req.body.decision;
  if (decision !== "approved" && decision !== "rejected") {
    return res.status(400).json({
      error: "decision_must_be_approved_or_rejected",
      traceId: traceHeader(req)
    });
  }
const correctedText =
  typeof req.body.correctedText === "string"
    ? req.body.correctedText.trim()
    : "";

if (
  decision === "approved" &&
  !hasApprovedCorrection(decision, correctedText)
) {
  return res.status(400).json({
    error: "corrected_text_required_for_approval",
    traceId: traceHeader(req)
  });
}
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const sheet = await client.query(`
      SELECT sheet_id, status, ocr_status, corrupt
      FROM answer_sheets
      WHERE sheet_id = $1
      FOR UPDATE
    `, [req.params.sheetId]);

    if (!sheet.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "answer_sheet_not_found",
        traceId: traceHeader(req)
      });
    }


    const row = sheet.rows[0];

    const existingReview = await client.query(`
      SELECT sheet_id
      FROM answer_sheet_reviews
      WHERE sheet_id = $1
    `, [req.params.sheetId]);

    if (existingReview.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "sheet_already_reviewed",
        traceId: traceHeader(req)
      });
    }

    const reviewable =
      row.status === "manual_review" ||
      row.ocr_status === "manual_review" ||
      row.ocr_status === "failed" ||
      row.corrupt === true;

    if (!reviewable) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "sheet_not_awaiting_review",
        traceId: traceHeader(req)
      });
    }

    await client.query(`
  UPDATE answer_sheets
  SET
    status = $2,
    ocr_text = CASE WHEN $2 = 'approved' THEN $3 ELSE ocr_text END,
    ocr_status = CASE WHEN $2 = 'approved' THEN 'completed' ELSE ocr_status END,
    ocr_error = CASE WHEN $2 = 'approved' THEN NULL ELSE ocr_error END,
    corrupt = CASE WHEN $2 = 'approved' THEN FALSE ELSE corrupt END,
    updated_at = NOW()
  WHERE sheet_id = $1
`, [
  req.params.sheetId,
  decision,
  correctedText || null
]);



    await client.query("COMMIT");

    return res.json({
      sheetId: req.params.sheetId,
      status: decision,
      reviewerId: principal.sub,
      traceId: traceHeader(req)
    });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

app.post("/api/notifications/send", async (req, res) => {
  const candidateId = String(req.body.candidateId ?? "");
  const channel = String(req.body.channel ?? "sms");
  const template = String(req.body.template ?? "result");
  if (!candidateId) return res.status(400).json({ error: "candidateId is required", traceId: traceHeader(req) });
  const channels = notificationLedger.get(candidateId) ?? new Set<string>();
  const notificationKey = `${channel}:${template}`;
  if (!databaseEnabled && channels.has(notificationKey)) {
    return res.json({ candidateId, channel, sent: false, duplicate: true, traceId: traceHeader(req) });
  }
  if (databaseEnabled) {
    const inserted = await pool.query(`
      INSERT INTO notification_deliveries (
        id, candidate_id, channel, template, status, delivery_status, attempts, payload
      ) VALUES ($1, $2, $3, $4, 'sent', 'accepted', 1, $5)
      ON CONFLICT (candidate_id, channel, template) DO NOTHING
      RETURNING id
    `, [`NOTIF-${candidateId}-${channel}-${template}`, candidateId, channel, template, req.body.payload ?? {}]);
    if (!inserted.rowCount) {
      return res.json({ candidateId, channel, sent: false, duplicate: true, traceId: traceHeader(req) });
    }
  }
  channels.add(notificationKey);
  notificationLedger.set(candidateId, channels);
  await audit(req, "notification.sent", "notification", `${candidateId}:${channel}:${template}`, { candidateId, channel, template });
  return res.json({ candidateId, channel, sent: true, duplicate: false, traceId: traceHeader(req) });
});

app.post("/api/notifications/:deliveryId/reconcile", async (req, res) => {
  const deliveryStatus = String(req.body.deliveryStatus ?? "delivered");
  if (databaseEnabled) {
    await pool.query(`
      UPDATE notification_deliveries
      SET delivery_status = $1, status = $2, attempts = attempts + 1, updated_at = NOW()
      WHERE id = $3
    `, [deliveryStatus, deliveryStatus === "delivered" ? "delivered" : "retry", req.params.deliveryId]);
  }
  await audit(req, "notification.reconciled", "notification", req.params.deliveryId, { deliveryStatus });
  return res.json({ deliveryId: req.params.deliveryId, deliveryStatus, traceId: traceHeader(req) });
});

app.post("/api/departments/deliveries", async (req, res) => {
  const id = String(req.body.id ?? randomUUID());
  const departmentId = String(req.body.departmentId ?? "");
  const candidateIds = Array.isArray(req.body.candidateIds) ? req.body.candidateIds.map(String) : [];
  if (!departmentId || candidateIds.length === 0) {
    return res.status(400).json({ error: "departmentId and candidateIds are required", traceId: traceHeader(req) });
  }
  if (databaseEnabled) {
    await pool.query(`
      INSERT INTO department_deliveries (id, department_id, candidate_ids, revision, status, trace_id)
      VALUES ($1, $2, $3, $4, 'queued', $5)
      ON CONFLICT (id) DO UPDATE SET
        candidate_ids = EXCLUDED.candidate_ids,
        revision = EXCLUDED.revision,
        trace_id = EXCLUDED.trace_id
    `, [id, departmentId, JSON.stringify(candidateIds), Number(req.body.revision ?? publishedRevision), traceHeader(req)]);
  }
  await audit(req, "department.delivery-created", "department-delivery", id, { departmentId, candidateIds });
  return res.status(201).json({ deliveryId: id, departmentId, status: "queued", traceId: traceHeader(req) });
});

app.post("/api/departments/deliveries/:deliveryId/complete", async (req, res) => {
  if (databaseEnabled) {
    await pool.query(`
      UPDATE department_deliveries
      SET status = 'delivered', delivered_at = NOW()
      WHERE id = $1
    `, [req.params.deliveryId]);
  }
  await audit(req, "department.delivery-completed", "department-delivery", req.params.deliveryId, {});
  return res.json({ deliveryId: req.params.deliveryId, status: "delivered", traceId: traceHeader(req) });
});

app.post("/api/results/publish", async (req, res) => {
  if (databaseEnabled) {
    const latest = await pool.query("SELECT COALESCE(MAX(revision), 0) AS revision FROM published_results");
    publishedRevision = Math.max(publishedRevision, Number(latest.rows[0]?.revision ?? 0));
  }
  const now = String(req.body.announcedAt ?? new Date().toISOString());
  const reason = String(req.body.reason ?? "");
  if (publishedRevision === 0 && req.body.ready !== true) {
    return res.status(409).json({ published: false, reason: "not_every_sheet_scored", traceId: traceHeader(req) });
  }
  if (req.body.nowBeforeAnnounced === true) {
    return res.status(409).json({ published: false, reason: "before_announced_minute", traceId: traceHeader(req) });
  }
  const incomingResults = req.body.results ?? {};
  const alreadyPublished = publishedRevision > 0 &&
    Object.entries(incomingResults).every(([candidateId, payload]) =>
      JSON.stringify(resultReadModel.get(candidateId)) === JSON.stringify(payload)
    );
  if (alreadyPublished) {
    return res.json({ published: true, revision: publishedRevision, announcedAt: now, traceId: traceHeader(req) });
  }
  publishedRevision += 1;
  revisions.set(publishedRevision, { announcedAt: now, reason, payload: req.body.payload ?? {} });
  for (const [candidateId, payload] of Object.entries(req.body.results ?? {})) resultReadModel.set(candidateId, payload);
  if (databaseEnabled) {
    const revision = publishedRevision;
    await pool.query(`
      INSERT INTO published_results (revision, published_at, announced_at, reason, payload)
      VALUES ($1, NOW(), $2, NULLIF($3, ''), $4)
      ON CONFLICT (revision) DO NOTHING
    `, [revision, now, reason, req.body.payload ?? {}]);
    for (const [candidateId, payload] of Object.entries(req.body.results ?? {})) {
      await pool.query(`
        INSERT INTO result_read_model (candidate_id, revision, payload)
        VALUES ($1, $2, $3)
        ON CONFLICT (candidate_id) DO UPDATE
        SET revision = EXCLUDED.revision, payload = EXCLUDED.payload, updated_at = NOW()
      `, [candidateId, revision, payload]);
    }
  }
  res.json({ published: true, revision: publishedRevision, announcedAt: now, traceId: traceHeader(req) });
});

app.post("/api/results/revision", async (req, res) => {
  if (databaseEnabled) {
    const latest = await pool.query("SELECT COALESCE(MAX(revision), 0) AS revision FROM published_results");
    publishedRevision = Math.max(publishedRevision, Number(latest.rows[0]?.revision ?? 0));
  }
  publishedRevision += 1;
  revisions.set(publishedRevision, { announcedAt: String(req.body.announcedAt ?? new Date().toISOString()), reason: String(req.body.reason ?? ""), payload: req.body.payload ?? {} });
  for (const [candidateId, payload] of Object.entries(req.body.results ?? {})) resultReadModel.set(candidateId, payload);
  if (databaseEnabled) {
    const revision = publishedRevision;
    const announcedAt = String(req.body.announcedAt ?? new Date().toISOString());
    await pool.query(`
      INSERT INTO published_results (revision, published_at, announced_at, reason, payload)
      VALUES ($1, NOW(), $2, NULLIF($3, ''), $4)
      ON CONFLICT (revision) DO NOTHING
    `, [revision, announcedAt, String(req.body.reason ?? ""), req.body.payload ?? {}]);
    for (const [candidateId, payload] of Object.entries(req.body.results ?? {})) {
      await pool.query(`
        INSERT INTO result_read_model (candidate_id, revision, payload)
        VALUES ($1, $2, $3)
        ON CONFLICT (candidate_id) DO UPDATE
        SET revision = EXCLUDED.revision, payload = EXCLUDED.payload, updated_at = NOW()
      `, [candidateId, revision, payload]);
    }
  }
  res.json({ published: true, revision: publishedRevision, reason: req.body.reason, traceId: traceHeader(req) });
});

app.post("/api/merit/rebuild", async (req, res) => {
  const candidates = Array.isArray(req.body.candidates) ? req.body.candidates : [];
  const rebuilt = [...candidates].sort((a: any, b: any) =>
    Number(b.normalisedMark) - Number(a.normalisedMark) ||
    Number(a.wrongAnswers) - Number(b.wrongAnswers) ||
    new Date(a.dateOfBirth).getTime() - new Date(b.dateOfBirth).getTime() ||
    String(a.candidateId).localeCompare(String(b.candidateId))
  );
  const revision = Number(req.body.revision ?? publishedRevision ?? 1);
  if (databaseEnabled) {
    await pool.query("DELETE FROM merit_lists WHERE revision = $1", [revision]);
    for (let index = 0; index < rebuilt.length; index++) {
      const candidate = rebuilt[index];
      await pool.query(`
        INSERT INTO merit_lists (
          revision, rank, candidate_id, normalised_mark, wrong_answers, date_of_birth
        ) VALUES ($1, $2, $3, $4, $5, NULLIF($6, '')::date)
      `, [revision, index + 1, String(candidate.candidateId), Number(candidate.normalisedMark), Number(candidate.wrongAnswers ?? 0), candidate.dateOfBirth ?? null]);
    }
  }
  await audit(req, "merit-list.rebuilt", "merit-list", String(revision), { revision, count: rebuilt.length });
  res.json({ rebuiltFromHistory: true, revision, meritList: rebuilt, traceId: traceHeader(req) });
});

app.post("/api/candidates/register", async (req, res) => {
  const principal = currentPrincipal(res);
  if (!principal) return res.status(401).json({ error: "authentication_required", traceId: traceHeader(req) });
  const name = String(req.body.name ?? "").trim();
  const dateOfBirth = String(req.body.dateOfBirth ?? "");
  if (!name || name.length > 200 || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) || Number.isNaN(Date.parse(dateOfBirth))) {
    return res.status(400).json({ error: "name and dateOfBirth are required", traceId: traceHeader(req) });
  }
  if (!isValidAccessibility(req.body.accessibility)) {
    return res.status(400).json({ error: "accessibility must be ground_floor or scribe", traceId: traceHeader(req) });
  }
  const accessibility = req.body.accessibility ?? null;
  const feeWaived = principal.role === "administrator" && req.body.feeWaived === true;
  const photoKey = principal.role === "administrator" ? req.body.photoKey ?? null : null;
  let id = String(req.body.id ?? randomUUID());
  if (principal.role === "candidate") {
    if (!databaseEnabled) {
      return res.status(503).json({ error: "candidate_account_storage_unavailable", traceId: traceHeader(req) });
    }
    id = `CAND-${randomUUID()}`;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const account = await client.query(
        "SELECT candidate_id FROM auth_users WHERE id = $1 AND role = 'candidate' FOR UPDATE",
        [principal.sub]
      );
      if (!account.rowCount) {
        await client.query("ROLLBACK");
        return res.status(401).json({ error: "authentication_required", traceId: traceHeader(req) });
      }
      if (account.rows[0].candidate_id) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "candidate_already_registered", traceId: traceHeader(req) });
      }
      await client.query(`
        INSERT INTO applicants (
          id, name, date_of_birth, application_time, district_preferences,
          accessibility, contact, photo_key, status, fee_waived
        )
        VALUES ($1, $2, $3, NOW(), '[]'::jsonb, $4, $5, $6, 'registered', $7)
      `, [id, name, dateOfBirth, accessibility, req.body.contact ?? {}, photoKey, feeWaived]);
      await client.query(
        "UPDATE auth_users SET candidate_id = $1 WHERE id = $2",
        [id, principal.sub]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } else if (databaseEnabled) {
    if (!isObjectId(id)) return res.status(400).json({ error: "invalid_candidate_id", traceId: traceHeader(req) });
    const inserted = await pool.query(`
      INSERT INTO applicants (
        id, name, date_of_birth, application_time, district_preferences,
        accessibility, contact, photo_key, status, fee_waived
      )
      VALUES ($1, $2, $3, NOW(), '[]'::jsonb, $4, $5, $6, 'registered', $7)
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `, [id, name, dateOfBirth, accessibility, req.body.contact ?? {}, photoKey, feeWaived]);
    if (!inserted.rowCount) return res.status(409).json({ error: "candidate_already_exists", traceId: traceHeader(req) });
  }
  await audit(req, "candidate.registered", "candidate", id, { name, dateOfBirth });
  return res.status(201).json({ candidateId: id, status: "registered", traceId: traceHeader(req) });
});

app.get("/api/candidates/:candidateId", async (req, res) => {
  if (!(await authorizeCandidateAccess(res, req.params.candidateId))) return;
  if (!databaseEnabled) {
    return res.json({ candidateId: req.params.candidateId, status: "registered" });
  }
  const result = await pool.query("SELECT * FROM applicants WHERE id = $1", [req.params.candidateId]);
  if (!result.rowCount) return res.status(404).json({ error: "candidate_not_found", traceId: traceHeader(req) });
  return res.json(result.rows[0]);
});

app.put("/api/candidates/:candidateId/photo", express.raw({ type: "*/*", limit: "5mb" }), async (req, res) => {
  const candidateId = req.params.candidateId;
  if (!(await authorizeCandidateAccess(res, candidateId))) return;
  const contentType = (req.header("content-type") ?? "").split(";")[0].toLowerCase();
  const extension = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as Record<string, string>)[contentType];
  if (!isObjectId(candidateId)) return res.status(400).json({ error: "invalid_candidate_id", traceId: traceHeader(req) });
  if (!extension) return res.status(415).json({ error: "unsupported_photo_type", traceId: traceHeader(req) });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: "photo_body_required", traceId: traceHeader(req) });
  }
  if (!matchesFileSignature(req.body, contentType)) {
    return res.status(415).json({ error: "photo_content_type_mismatch", traceId: traceHeader(req) });
  }
  if (databaseEnabled) {
    const candidate = await pool.query("SELECT 1 FROM applicants WHERE id = $1", [candidateId]);
    if (!candidate.rowCount) return res.status(404).json({ error: "candidate_not_found", traceId: traceHeader(req) });
  }
  const objectKey = `candidates/${candidateId}/photo.${extension}`;
  try {
    await ensureObjectBucket();
    await objectStorage.send(new PutObjectCommand({
      Bucket: objectBucket,
      Key: objectKey,
      Body: req.body,
      ContentType: contentType
    }));
  } catch (error) {
    console.error(JSON.stringify({ event: "object_storage.write_failed", objectKey, error: String(error) }));
    return res.status(502).json({ error: "object_storage_unavailable", traceId: traceHeader(req) });
  }
  if (databaseEnabled) {
    await pool.query("UPDATE applicants SET photo_key = $1, updated_at = NOW() WHERE id = $2", [objectKey, candidateId]);
  }
  await audit(req, "candidate.photo-uploaded", "candidate", candidateId, { objectKey, contentType, size: req.body.length });
  return res.json({ candidateId, objectKey, contentType, size: req.body.length, traceId: traceHeader(req) });
});

app.post("/api/applications", async (req, res) => {
  const principal = currentPrincipal(res);
  if (!principal || principal.role !== "candidate") {
    return res.status(401).json({ error: "authentication_required", traceId: traceHeader(req) });
  }
  const account = databaseEnabled
    ? await pool.query("SELECT candidate_id FROM auth_users WHERE id = $1 AND role = 'candidate'", [principal.sub])
    : undefined;
  const applicantId = String(account?.rows[0]?.candidate_id ?? "");
  if (!applicantId) return res.status(409).json({ error: "candidate_registration_required", traceId: traceHeader(req) });
  const rawDistrictPreferences: unknown = req.body.districtPreferences;
  if (!hasValidDistrictPreferences(rawDistrictPreferences)) {
    return res.status(400).json({
      error: "three distinct non-empty districtPreferences are required",
      traceId: traceHeader(req)
    });
  }
  const districtPreferences = rawDistrictPreferences.map(district => district.trim());
  if (!isValidAccessibility(req.body.accessibility)) {
    return res.status(400).json({ error: "accessibility must be ground_floor or scribe", traceId: traceHeader(req) });
  }
  const accessibility = req.body.accessibility ?? null;
  const applicationId = `APP-${applicantId}`;
  const feeWaived = false;
  if (databaseEnabled) {
    await pool.query(`
      INSERT INTO applicants (id, application_time, district_preferences, accessibility, fee_waived, status)
      VALUES ($1, NOW(), $2, $3, $4, 'application_submitted')
      ON CONFLICT (id) DO UPDATE SET
        district_preferences = EXCLUDED.district_preferences,
        accessibility = COALESCE(EXCLUDED.accessibility, applicants.accessibility),
        fee_waived = EXCLUDED.fee_waived,
        status = EXCLUDED.status,
        updated_at = NOW()
    `, [applicantId, JSON.stringify(districtPreferences), accessibility, feeWaived]);
    await pool.query(`
      INSERT INTO applications (id, applicant_id, district_preferences, fee_status, fee_waived)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (id) DO UPDATE SET
        district_preferences = EXCLUDED.district_preferences,
        fee_status = EXCLUDED.fee_status,
        fee_waived = EXCLUDED.fee_waived,
        updated_at = NOW()
    `, [applicationId, applicantId, JSON.stringify(districtPreferences), feeWaived ? "waived" : "pending", feeWaived]);
  }
  await audit(req, "application.submitted", "application", applicationId, { applicantId, districtPreferences });
  return res.status(201).json({
    applicationId,
    applicantId,
    status: "submitted",
    feeStatus: feeWaived ? "waived" : "pending",
    traceId: traceHeader(req)
  });
});

app.get("/api/applications/:applicationId", async (req, res) => {
  if (!(await authorizeCandidateAccess(res, req.params.applicationId.replace(/^APP-/, "")))) return;
  if (!databaseEnabled) return res.json({ applicationId: req.params.applicationId, status: "submitted" });
  const result = await pool.query("SELECT * FROM applications WHERE id = $1", [req.params.applicationId]);
  if (!result.rowCount) return res.status(404).json({ error: "application_not_found", traceId: traceHeader(req) });
  return res.json(result.rows[0]);
});

app.post("/api/events/accept", (req, res) => {
  const version = Number(req.body.schemaVersion ?? 1);
  const payload = req.body.payload ?? req.body;
  const accepted = payload && typeof payload === "object";
  res.json({ accepted, schemaVersion: version, supported: version === 1 || version === 2, traceId: traceHeader(req) });
});

app.get("/api/audit", async (req, res) => {
  if (!databaseEnabled) return res.json({ entries: [], traceId: traceHeader(req) });
  const limit = Math.min(Math.max(Number(req.query.limit ?? 100), 1), 500);
  const entityId = typeof req.query.entityId === "string" ? req.query.entityId : null;
  const result = entityId
    ? await pool.query("SELECT * FROM audit_log WHERE entity_id = $1 ORDER BY created_at DESC LIMIT $2", [entityId, limit])
    : await pool.query("SELECT * FROM audit_log ORDER BY created_at DESC LIMIT $1", [limit]);
  return res.json({ entries: result.rows, traceId: traceHeader(req) });
});

async function start() {
  await migrate();
  if (databaseEnabled) tokenSecret = await loadAuthTokenSecret();
  else if (!tokenSecret) tokenSecret = randomBytes(32).toString("base64url");
  app.listen(Number(process.env.PORT ?? 4000), "0.0.0.0", () => {
    console.log(`ParikshaHub API listening on ${process.env.PORT ?? 4000}`);
  });
}

start().catch(error => {
  console.error(JSON.stringify({ event: "api.start_failed", error: String(error) }));
  process.exit(1);
});
