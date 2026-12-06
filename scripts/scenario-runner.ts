
import { Queue } from "bullmq";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import sharp from "sharp";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hashPassword } from "../apps/api/src/auth.js";

const execFileAsync = promisify(execFile);

const baseUrl = process.env.BASE_URL ?? "http://localhost:4000";
const scenario = process.argv[2] ?? "1";
let scenarioAdminToken: string | undefined;

async function post(path: string, body: unknown) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-trace-id": `scenario-${scenario}`
  };

  if ([
    "/api/allocation/run",
    "/api/uploads/batch",
    "/api/sheets/",
    "/api/centres/",
    "/api/admit-cards/",
    "/api/candidates/register",
    "/api/objections/",
    "/api/results/publish",
    "/api/results/revision",
    "/api/merit/rebuild",
    "/api/notifications/send",
    "/api/attendance",
    "/api/scoring/rescore",
    "/api/simulators/faults"
  ].some(prefix => path.startsWith(prefix))) {
    headers.authorization = `Bearer ${await getAdminToken()}`;
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error(`${path} returned ${response.status}`);
  }

  return response.json();
}

async function get(path: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: {
      authorization: `Bearer ${await getAdminToken()}`
    }
  });

  if (!response.ok) {
    throw new Error(`${path} returned ${response.status}`);
  }

  return response.json();
}

async function getAdminToken() {
  if (process.env.ADMIN_ACCESS_TOKEN) {
    return process.env.ADMIN_ACCESS_TOKEN;
  }

  if (scenarioAdminToken) {
    return scenarioAdminToken;
  }

  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;

  if (!username || !password) {
    throw new Error(
      "Set ADMIN_USERNAME and ADMIN_PASSWORD (or ADMIN_ACCESS_TOKEN) for administrator scenarios."
    );
  }

  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({ username, password })
  });

  if (!response.ok) {
    throw new Error(`Administrator login failed with ${response.status}`);
  }

  const result = await response.json() as { accessToken: string };
  scenarioAdminToken = result.accessToken;

  return scenarioAdminToken;
}

async function main() {
  if (scenario === "1") {
    const secret =
      process.env.RAZORPAY_WEBHOOK_SECRET ??
      "pariksha-local-webhook-secret";

    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });

    const suffix = Date.now().toString();
    const applicantId = `SCENARIO-1-${suffix}`;
    const orderId = `order_SC1${suffix}`;
    const paymentId = `pay_SC1${suffix}`;
    const eventIds = [`SC1${suffix}A`, `SC1${suffix}B`];

    try {
      await database.query(`
        INSERT INTO applicants (id, application_time, district_preferences)
        VALUES ($1, NOW(), '[]'::jsonb)
      `, [applicantId]);

      await database.query(`
        INSERT INTO applications (id, applicant_id, district_preferences)
        VALUES ($1, $2, '[]'::jsonb)
      `, [`application-${suffix}`, applicantId]);

      await database.query(`
        INSERT INTO payment_orders (order_id, applicant_id, amount_paise, currency, status)
        VALUES ($1, $2, 100, 'INR', 'created')
      `, [orderId, applicantId]);

      const eventBody = {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: 100,
              currency: "INR",
              status: "captured"
            }
          }
        }
      };

      const rawBody = JSON.stringify(eventBody);

      const deliver = async (eventId: string) =>
        fetch(`${baseUrl}/api/payments/webhook`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-razorpay-event-id": eventId,
            "x-razorpay-signature": createHmac("sha256", secret)
              .update(rawBody)
              .digest("hex"),
            "x-trace-id": `scenario-${scenario}`
          },
          body: rawBody
        });

      const first = await deliver(eventIds[0]);
      const firstResult = await first.json() as {
        duplicate?: boolean;
        feeStatus?: string;
      };

      const duplicate = await deliver(eventIds[1]);
      const duplicateResult = await duplicate.json() as {
        duplicate?: boolean;
        feeStatus?: string;
      };

      const persisted = await database.query(`
        SELECT p.status AS payment_status, l.status AS ledger_status, a.fee_status
        FROM payment_orders p
        JOIN payment_ledger l ON l.applicant_id = p.applicant_id
        JOIN applications a ON a.applicant_id = p.applicant_id
        WHERE p.order_id = $1
      `, [orderId]);

      const passed =
        first.ok &&
        duplicate.ok &&
        firstResult.duplicate === false &&
        duplicateResult.duplicate === true &&
        persisted.rowCount === 1 &&
        persisted.rows[0].payment_status === "paid" &&
        persisted.rows[0].ledger_status === "success" &&
        persisted.rows[0].fee_status === "paid";

      console.log(JSON.stringify({
        scenario,
        passed,
        firstStatus: first.status,
        duplicateStatus: duplicate.status
      }));

      if (!passed) process.exitCode = 1;
    } finally {
      await database.query(
        "DELETE FROM payment_webhook_events WHERE event_id = ANY($1::text[])",
        [eventIds]
      );
      await database.query(
        "DELETE FROM payment_ledger WHERE applicant_id = $1",
        [applicantId]
      );
      await database.query(
        "DELETE FROM payment_orders WHERE order_id = $1",
        [orderId]
      );
      await database.query(
        "DELETE FROM applications WHERE applicant_id = $1",
        [applicantId]
      );
      await database.query(
        "DELETE FROM applicants WHERE id = $1",
        [applicantId]
      );
      await database.end();
    }
  } else if (scenario === "4") {
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });

    const runId = `scenario-4-${Date.now()}`;
    const candidateIds = Array.from(
      { length: 4 },
      (_, index) => `${runId}-C${index + 1}`
    );

    const testUserId = randomUUID();
    const testUsername = `scenario4-${Date.now()}`;
    const testPassword = randomBytes(32).toString("base64url");
    const replayJobId = `scenario-4-replay-${Date.now()}`;
    const replayRunId = `${runId}-replay`;

    const queue = new Queue("admit-cards", {
      connection: {
        url: process.env.REDIS_URL ?? "redis://localhost:6379"
      }
    });

    try {
      // Create valid applicant and allocation fixtures.
      for (const [index, candidateId] of candidateIds.entries()) {
        await database.query(`
          INSERT INTO applicants (
            id,
            application_time,
            district_preferences,
            name,
            date_of_birth,
            status
          )
          VALUES ($1, NOW(), '[]'::jsonb, $2, $3, 'registered')
        `, [
          candidateId,
          `Scenario 4 Candidate ${index + 1}`,
          "2002-01-01"
        ]);

        await database.query(`
          INSERT INTO allocations (
            applicant_id,
            centre_id,
            shift_id,
            allocation_version,
            exam_date,
            reporting_time,
            exam_start_time,
            exam_end_time
          )
          VALUES (
            $1,
            'SCENARIO-4-CENTRE',
            'SHIFT-1',
            '1',
            '2026-12-20',
            '08:00',
            '09:00',
            '12:00'
          )
        `, [candidateId]);
      }

      await database.query(
        "INSERT INTO auth_users (id, username, password_hash, role) VALUES ($1, $2, $3, 'controller')",
        [testUserId, testUsername, await hashPassword(testPassword)]
      );

      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify({
          username: testUsername,
          password: testPassword
        })
      });

      if (!login.ok) {
        throw new Error(
          `Scenario controller login failed with ${login.status}`
        );
      }

      scenarioAdminToken =
        (await login.json() as { accessToken: string }).accessToken;

      // First: generate the initial four-card batch.
      await post("/api/admit-cards/run", {
        runId,
        candidateIds
      });

      const statusPath = `/api/admit-cards/runs/${runId}/status`;

      let status: {
        completed: string[];
        remaining: string[];
        failed: string[];
        complete: boolean;
      };

      const deadline = Date.now() + 60_000;

      do {
        status = await get(statusPath) as typeof status;

        if (status.complete) break;

        await new Promise(resolve => setTimeout(resolve, 250));
      } while (Date.now() < deadline);

      if (!status.complete || status.failed.length) {
        throw new Error("Initial admit-card batch did not complete.");
      }

      // Second: resuming a completed batch must not create extra work.
      const resumed = await post(
        "/api/admit-cards/run",
        { runId, candidateIds }
      ) as {
        generated: string[];
        remaining: string[];
      };

      if (
        resumed.remaining.length ||
        new Set(resumed.generated).size !== candidateIds.length
      ) {
        throw new Error(
          "Resuming a completed admit-card batch changed its candidate set."
        );
      }

      // Third: use a fresh run to test crash-after-commit recovery.
      await database.query(`
        INSERT INTO admit_card_generations (
          run_id, candidate_id, status, verification_token
        )
        VALUES ($1, $2, 'queued', $3)
      `, [
        replayRunId,
        candidateIds[0],
        randomBytes(32).toString("base64url")
      ]);

      await queue.add("generate-admit-card", {
        runId: replayRunId,
        candidateId: candidateIds[0],
        traceId: `scenario-${scenario}`,
        simulateCrashAfterCommit: true
      }, {
        jobId: replayJobId,
        attempts: 2,
        backoff: {
          type: "fixed",
          delay: 100
        },
        removeOnComplete: 1000,
        removeOnFail: false
      });

      let replayState = "unknown";
      const replayDeadline = Date.now() + 30_000;

      do {
        const replay = await queue.getJob(replayJobId);
        replayState = replay ? await replay.getState() : "missing";

        if (replayState === "completed" || replayState === "failed") {
          break;
        }

        await new Promise(resolve => setTimeout(resolve, 250));
      } while (Date.now() < replayDeadline);

      const replayStatus = await get(
        `/api/admit-cards/runs/${replayRunId}/status`
      ) as typeof status;

      const completedReplay = await queue.getJob(replayJobId);
      const replayAttempts = completedReplay?.attemptsMade ?? 0;

      const passed =
        replayState === "completed" &&
        replayAttempts === 2 &&
        replayStatus.completed.includes(candidateIds[0]) &&
        replayStatus.remaining.length === 0 &&
        replayStatus.failed.length === 0;

      console.log(JSON.stringify({
        scenario,
        passed,
        runId,
        generated: status.completed.length,
        replayState,
        replayAttempts
      }));

      if (!passed) process.exitCode = 1;
    } finally {
      scenarioAdminToken = undefined;

      try {
        // Remove BullMQ jobs.
        for (const candidateId of candidateIds) {
          const id = `admit-${createHash("sha256")
            .update(`${runId}\0${candidateId}`)
            .digest("hex")}`;

          const job = await queue.getJob(id);

          if (job) await job.remove();
        }

        const replay = await queue.getJob(replayJobId);

        if (replay) await replay.remove();
      } finally {
        try {
          // Remove both generations.
          await database.query(
            "DELETE FROM admit_card_generations WHERE run_id = ANY($1::text[])",
            [[runId, replayRunId]]
          );

          // Remove test allocations and applicants.
          await database.query(
            "DELETE FROM allocations WHERE applicant_id = ANY($1::text[])",
            [candidateIds]
          );

          await database.query(
            "DELETE FROM applicants WHERE id = ANY($1::text[])",
            [candidateIds]
          );
        } finally {
          try {
            await database.query(
              "DELETE FROM auth_users WHERE id = $1",
              [testUserId]
            );
          } finally {
            await Promise.all([
              queue.close(),
              database.end()
            ]);
          }
        }
      }
    }
  } else if (scenario === "2") {
    const suffix = Date.now().toString();
    const applicants = Array.from({ length: 900 }, (_, i) => ({
      id: `SCENARIO-2-${suffix}-C${i}`,
      applicationTime: i,
      districtPreferences: ["D1", "D2", "D3"],
      accessibility:
        i % 100 === 0 ? "ground_floor" : undefined
    }));


    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    try {
    const result = await post("/api/allocation/run", {
      applicants,
      centres: [{
        id: `SCENARIO-2-${suffix}-CENTRE`,
        district: "D1",
        seats: 900,
        groundFloorSeats: 100,
        name: "Scenario Test Examination Centre",
        address: "Test Road",
        city: "Hyderabad",
        state: "Telangana",
        postalCode: "500001"
      }],
      shiftId: "SHIFT-1",
      shiftDetails: {
        name: "Morning Shift",
        examDate: "2026-12-20",
        reportingTime: "08:00",
        startTime: "09:00",
        endTime: "12:00"
      }
    });

    console.log(JSON.stringify({
      scenario,
      passed:
        result.complete === true &&
        Object.keys(result.allocations ?? {}).length === applicants.length
    }));
    if (
      result.complete !== true ||
      Object.keys(result.allocations ?? {}).length !== applicants.length
    ) process.exitCode = 1;
    } finally {
      await database.query(
        "DELETE FROM allocations WHERE applicant_id = ANY($1::text[])",
        [applicants.map(applicant => applicant.id)]
      );
      await database.end();
    }
  } else if (scenario === "6") {
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    const queue = new Queue("admit-cards", {
      connection: { url: process.env.REDIS_URL ?? "redis://localhost:6379" }
    });
    const suffix = Date.now().toString();
    const runId = `scenario-6-${suffix}`;
    const cardCount = Math.max(1, Number(process.env.SCENARIO6_CARDS ?? 40));
    const concurrentRequests = Math.max(1, Number(process.env.SCENARIO6_CONCURRENCY ?? 20));
    const candidateIds = Array.from(
      { length: cardCount },
      (_, index) => `SCENARIO-6-${suffix}-C${index + 1}`
    );
    const testUserId = randomUUID();
    const testUsername = `scenario6-${suffix}`;
    const testPassword = randomBytes(32).toString("base64url");

    const percentile = (values: number[], percentileValue: number) => {
      if (!values.length) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.ceil(percentileValue * sorted.length) - 1)];
    };

    try {
      if (!process.env.ADMIN_ACCESS_TOKEN) {
        await database.query(
          "INSERT INTO auth_users (id, username, password_hash, role) VALUES ($1, $2, $3, 'administrator')",
          [testUserId, testUsername, await hashPassword(testPassword)]
        );
        const login = await fetch(`${baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: testUsername, password: testPassword })
        });
        if (!login.ok) throw new Error(`Scenario 6 login failed with ${login.status}`);
        scenarioAdminToken = (await login.json() as { accessToken: string }).accessToken;
      }
      for (const [index, candidateId] of candidateIds.entries()) {
        await database.query(`
          INSERT INTO applicants (
            id, application_time, district_preferences, name, date_of_birth, status
          )
          VALUES ($1, NOW(), '[]'::jsonb, $2, '2000-01-01', 'registered')
        `, [candidateId, `Scenario 6 Candidate ${index + 1}`]);
        await database.query(`
          INSERT INTO allocations (
            applicant_id, centre_id, shift_id, allocation_version,
            centre_name, centre_address, centre_city, centre_state, centre_postal_code,
            exam_date, shift_name, reporting_time, exam_start_time, exam_end_time
          )
          VALUES (
            $1, 'SCENARIO-6-CENTRE', 'SHIFT-1', '1',
            'Scenario 6 Centre', 'Synthetic Road', 'Hyderabad', 'Telangana', '500001',
            '2026-12-20', 'Morning Shift', '08:00', '09:00', '12:00'
          )
        `, [candidateId]);
      }

      await post("/api/admit-cards/run", { runId, candidateIds });

      const latencies: number[] = [];
      let successful = 0;
      let failed = 0;
      let initialFailures = 0;
      let retries = 0;
      let timeouts = 0;
      const successfulCandidates = new Set<string>();
      const failureStatuses = new Map<number, number>();
      let next = 0;
      const started = performance.now();

      const downloadWorker = async () => {
        while (next < candidateIds.length) {
          const candidateId = candidateIds[next++];
          let candidateAttempts = 0;
          const deadline = Date.now() + 120_000;
          do {
            const requestStarted = performance.now();
            let response: Response;
            let pdf: Buffer;
            try {
              response = await fetch(
                `${baseUrl}/api/admit-cards/${candidateId}/download`,
                {
                  headers: { authorization: `Bearer ${await getAdminToken()}` },
                  signal: AbortSignal.timeout(10_000)
                }
              );
              pdf = Buffer.from(await response.arrayBuffer());
            } catch (error) {
              if (!(error instanceof Error) || error.name !== "TimeoutError") {
                throw error;
              }
              latencies.push(performance.now() - requestStarted);
              if (candidateAttempts === 0) initialFailures++;
              else retries++;
              candidateAttempts++;
              failed++;
              timeouts++;
              await new Promise(resolve => setTimeout(resolve, 250));
              continue;
            }
            const isSuccessfulPdf =
              response.ok && pdf.subarray(0, 5).toString() === "%PDF-";
            latencies.push(performance.now() - requestStarted);
            if (candidateAttempts === 0 && !isSuccessfulPdf) initialFailures++;
            else if (candidateAttempts > 0) retries++;
            candidateAttempts++;
            if (isSuccessfulPdf) {
              successful++;
              successfulCandidates.add(candidateId);
              break;
            } else {
              failed++;
              const status = response.ok ? -1 : response.status;
              failureStatuses.set(status, (failureStatuses.get(status) ?? 0) + 1);
            }
            await new Promise(resolve => setTimeout(resolve, 250));
          } while (Date.now() < deadline);
        }
      };

      await Promise.all(
        Array.from({ length: concurrentRequests }, () => downloadWorker())
      );
      const elapsedSeconds = (performance.now() - started) / 1000;

      const statusDeadline = Date.now() + 120_000;
      let status: { complete: boolean; failed: string[]; completed: string[] };
      do {
        status = await get(`/api/admit-cards/runs/${runId}/status`) as typeof status;
        if (status.complete) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      } while (Date.now() < statusDeadline);

      const passed =
        status.complete &&
        status.failed.length === 0 &&
        status.completed.length === candidateIds.length &&
        successfulCandidates.size === candidateIds.length;

      const average = latencies.length
        ? latencies.reduce((sum, value) => sum + value, 0) / latencies.length
        : 0;

      console.log(JSON.stringify({
        scenario,
        passed,
        datasetSize: candidateIds.length,
        concurrency: concurrentRequests,
        totalHttpAttempts: latencies.length,
        initialFailures,
        retries,
        successfulPdfDownloads: successful,
        failedHttpAttempts: failed,
        timedOutAttempts: timeouts,
        elapsedSeconds: Number(elapsedSeconds.toFixed(3)),
        attemptsPerSecond: Number((latencies.length / elapsedSeconds).toFixed(2)),
        successfulPdfDownloadsPerSecond: Number((successful / elapsedSeconds).toFixed(2)),
        averageLatencyMs: Number(average.toFixed(2)),
        p95LatencyMs: Number(percentile(latencies, 0.95).toFixed(2)),
        p99LatencyMs: Number(percentile(latencies, 0.99).toFixed(2)),
        failureStatuses: Object.fromEntries(failureStatuses),
        generationComplete: status.complete
      }));
      if (!passed) process.exitCode = 1;
    } finally {
      for (const candidateId of candidateIds) {
        const jobId = `admit-${createHash("sha256")
          .update(`${runId}\0${candidateId}`)
          .digest("hex")}`;
        const job = await queue.getJob(jobId);
        if (job) await job.remove();
      }
      await database.query(
        "DELETE FROM admit_card_generations WHERE run_id = $1",
        [runId]
      );
      await database.query(
        "DELETE FROM allocations WHERE applicant_id = ANY($1::text[])",
        [candidateIds]
      );
      await database.query(
        "DELETE FROM applicants WHERE id = ANY($1::text[])",
        [candidateIds]
      );
      await database.query(
        "DELETE FROM auth_users WHERE id = $1",
        [testUserId]
      );
      scenarioAdminToken = undefined;
      await Promise.all([queue.close(), database.end()]);
    }
  } else if (scenario === "7") {
    const batchId = `SCENARIO-7-${Date.now()}`;
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    try {
      await post("/api/uploads/batch", { batchId });
      const duplicate = await post("/api/uploads/batch", { batchId });

      console.log(JSON.stringify({
        scenario,
        passed: duplicate.accepted === false
      }));
      if (duplicate.accepted !== false) process.exitCode = 1;
    } finally {
      await database.query(
        "DELETE FROM uploaded_batches WHERE batch_id = $1",
        [batchId]
      );
      await database.end();
    }

  } else if (scenario === "10") {
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    const suffix = Date.now().toString();
    const candidateId = `SCENARIO-10-C1-${suffix}`;
    const sheetId = `scenario-10-sheet-${suffix}`;
    try {
      await database.query(`
        INSERT INTO answer_sheets (
          sheet_id, candidate_id, object_key, corrupt, status, ocr_status, ocr_text
        )
        VALUES ($1, $2, $3, FALSE, 'approved', 'completed', 'Q1=2,Q2=4,Q3=3')
        ON CONFLICT (sheet_id) DO UPDATE SET
          status = 'approved',
          ocr_status = 'completed',
          corrupt = FALSE,
          ocr_text = EXCLUDED.ocr_text
      `, [sheetId, candidateId, `sheets/${sheetId}`]);
      await database.query(`
        INSERT INTO answer_sheet_reviews (
          sheet_id, reviewer_id, decision, corrected_text
        )
        VALUES ($1, 'SCENARIO-10', 'approved', 'Human-approved synthetic OCR text')
        ON CONFLICT (sheet_id) DO UPDATE SET
          decision = 'approved',
          corrected_text = EXCLUDED.corrected_text
      `, [sheetId]);

      const result = await post("/api/scoring/rescore", {
      key: {
        version: 2,
        answers: { Q1: [1, 2], Q2: [3] },
        dropped: ["Q3"]
      },
      overallMean: 75,
      overallSd: 15,
      sheetIds: { [candidateId]: sheetId },
      sheets: [{
        candidateId,
        answers: { Q1: 2, Q2: 4, Q3: -1 },
        shiftMean: 70,
        shiftSd: 10
      }]
      });

      console.log(JSON.stringify({
        scenario,
        passed: result.keyVersion === 2
      }));
      if (result.keyVersion !== 2) process.exitCode = 1;
    } finally {
      await database.query(
        "DELETE FROM sheet_score_history WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(
        "DELETE FROM sheet_scores WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(
        "DELETE FROM answer_sheet_reviews WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(
        "DELETE FROM answer_sheets WHERE sheet_id = $1",
        [sheetId]
      );
      await database.end();
    }
  } else if (scenario === "11") {
    const suffix = Date.now().toString();
    const sheetId = `scenario-11-sheet-${suffix}`;
    const candidateId = `scenario-11-candidate-${suffix}`;
    const jobId = `scenario-11-${suffix}`;
    let actualWorkerRestart = false;
    let actualRestartError: string | null = null;

    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });

    const queue = new Queue("rescoring", {
      connection: {
        url: process.env.REDIS_URL ?? "redis://localhost:6379"
      }
    });

    try {
      await database.query(
        "DELETE FROM sheet_scores WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(`
        INSERT INTO answer_sheets (
          sheet_id, candidate_id, batch_id, object_key, corrupt, status, trace_id
        )
        VALUES ($1, $2, 'SCENARIO-11', $3, FALSE, 'received', $4)
        ON CONFLICT (sheet_id) DO UPDATE SET candidate_id = EXCLUDED.candidate_id
      `, [sheetId, candidateId, `sheets/${sheetId}`, `scenario-11-${suffix}`]);

      const job = await queue.add(
        "rescore-complete",
        {
          traceId: `scenario-11-${suffix}`,
          keyVersion: 11,
          normalisationVersion: 1,
          marks: [{
            sheetId,
            candidateId,
            raw: 4,
            normalised: 80,
            keyVersion: 11
          }],
          simulateDelayMs: 3000,
          simulateCrashAfterCommit: true
        },
        {
          jobId,
          attempts: 2,
          backoff: { type: "fixed", delay: 250 },
          removeOnComplete: false,
          removeOnFail: false
        }
      );

      if (process.env.ACTUAL_WORKER_RESTART === "1") {
        actualWorkerRestart = true;
        try {
          await execFileAsync("docker", ["compose", "stop", "workers"], { cwd: process.cwd() });
          await new Promise(resolve => setTimeout(resolve, 1500));
          await execFileAsync("docker", ["compose", "start", "workers"], { cwd: process.cwd() });
        } catch (error) {
          actualWorkerRestart = false;
          actualRestartError = String(error);
        }
      }

      let jobState = "waiting";
      const deadline = Date.now() + 90000;

      do {
        jobState = await job.getState();

        if (jobState === "completed" || jobState === "failed") {
          break;
        }

        await new Promise(resolve => setTimeout(resolve, 250));
      } while (Date.now() < deadline);

      const finalJob = await queue.getJob(jobId);
const attemptsMade = finalJob?.attemptsMade ?? -1;

      const stored = await database.query(
        `SELECT sheet_id, candidate_id, raw_mark,
                normalised_mark, answer_key_version
         FROM sheet_scores
         WHERE sheet_id = $1`,
        [sheetId]
      );

      const row = stored.rows[0];

      const history = await database.query(`
        SELECT
          COUNT(*)::int AS revisions,
          COUNT(DISTINCT (answer_key_version, normalisation_version))::int AS versions
        FROM sheet_score_history
        WHERE sheet_id = $1
      `, [sheetId]);

      const passed =
        jobState === "completed" &&
        attemptsMade === 2 &&
        Boolean(row) &&
        row.candidate_id === candidateId &&
        Number(row.raw_mark) === 4 &&
        Number(row.normalised_mark) === 80 &&
        Number(row.answer_key_version) === 11 &&
        Number(history.rows[0].versions) === 1 &&
        Number(history.rows[0].revisions) >= 1;

      console.log(JSON.stringify({
        scenario,
        passed,
        jobState,
        attemptsMade,
        scorePersisted: Boolean(row),
        historyRevisions: Number(history.rows[0].revisions),
        keyAndNormalisationVersions: Number(history.rows[0].versions),
        actualWorkerRestart,
        actualRestartError,
        failedReason: finalJob?.failedReason ?? null
      }));

      if (!passed) process.exitCode = 1;
    } finally {
      const job = await queue.getJob(jobId);
      if (job) await job.remove();

      await database.query(
        "DELETE FROM sheet_score_history WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(
        "DELETE FROM sheet_scores WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(
        "DELETE FROM answer_sheets WHERE sheet_id = $1",
        [sheetId]
      );

      await queue.close();
      await database.end();
    }
  } else if (scenario === "3") {

    const applicants = [
      {
        id: "A1",
        applicationTime: 1,
        districtPreferences: ["D1", "D2", "D3"]
      },
      {
        id: "A2",
        applicationTime: 2,
        districtPreferences: ["D1", "D2", "D3"]
      }
    ];

    const result = await post("/api/centres/C1/cancel", {
      applicants,
      centres: [
        { id: "C1", district: "D1", seats: 1 },
        { id: "C2", district: "D1", seats: 2 }
      ]
    });

    const passed =
      result.complete === true &&
      result.allocations?.A1 === "C2" &&
      result.allocations?.A2 === "C2" &&
      Array.isArray(result.movedCandidates) &&
      result.movedCandidates.includes("A1") &&
      !result.movedCandidates.includes("A2");

    console.log(JSON.stringify({
      scenario,
      passed,
      allocations: result.allocations,
      movedCandidates: result.movedCandidates
    }));

    if (!passed) process.exitCode = 1;
  } else if (scenario === "5") {
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    const queue = new Queue("admit-cards", {
      connection: {
        url: process.env.REDIS_URL ?? "redis://localhost:6379"
      }
    });
    const objectStorage = new S3Client({
      endpoint: process.env.OBJECT_STORAGE_ENDPOINT ?? "http://localhost:9000",
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? "pariksha-local",
        secretAccessKey: process.env.S3_SECRET_KEY ?? "pariksha-local-secret"
      }
    });
    const candidateId = `scenario-5-${Date.now()}`;
    const initialRunId = `scenario-5-initial-${Date.now()}`;
    let reissueRunId: string | undefined;
    const photoKey = `candidates/${candidateId}/photo.png`;
    let photoUploaded = false;

    try {
      await database.query(`
        INSERT INTO applicants (
          id, application_time, district_preferences, name, date_of_birth, status
        )
        VALUES ($1, NOW(), '[]'::jsonb, 'Scenario 5 Candidate', '2000-01-01', 'registered')
      `, [candidateId]);
      const photo = await sharp({
        create: {
          width: 16,
          height: 16,
          channels: 3,
          background: { r: 30, g: 90, b: 160 }
        }
      }).png().toBuffer();
      await objectStorage.send(new PutObjectCommand({
        Bucket: process.env.OBJECT_STORAGE_BUCKET ?? "parikshahub",
        Key: photoKey,
        Body: photo,
        ContentType: "image/png"
      }));
      photoUploaded = true;
      await database.query(
        "UPDATE applicants SET photo_key = $1 WHERE id = $2",
        [photoKey, candidateId]
      );
      await database.query(`
        INSERT INTO applications (id, applicant_id, district_preferences, status, fee_status)
        VALUES ($1, $2, '[]'::jsonb, 'submitted', 'waived')
      `, [`APP-${candidateId}`, candidateId]);
      await database.query(`
        INSERT INTO allocations (
          applicant_id, centre_id, shift_id, allocation_version,
          exam_date, reporting_time, exam_start_time, exam_end_time
        )
        VALUES (
          $1, 'SCENARIO-5-CENTRE', 'SHIFT-1', '1',
          '2026-12-20', '08:00', '09:00', '12:00'
        )
      `, [candidateId]);

      await post("/api/admit-cards/run", {
        runId: initialRunId,
        candidateIds: [candidateId]
      });

      const waitForRun = async (runId: string) => {
        const deadline = Date.now() + 60_000;
        let status: { complete: boolean; failed: string[] };
        do {
          status = await get(`/api/admit-cards/runs/${runId}/status`) as {
            complete: boolean;
            failed: string[];
          };
          if (status.complete || status.failed.length) return status;
          await new Promise(resolve => setTimeout(resolve, 250));
        } while (Date.now() < deadline);
        throw new Error(`Admit-card run ${runId} timed out`);
      };

      const initialStatus = await waitForRun(initialRunId);
      if (!initialStatus.complete || initialStatus.failed.length) {
        throw new Error("Initial card generation failed");
      }

      const original = await database.query(`
        SELECT verification_token, card_version
        FROM admit_card_generations
        WHERE run_id = $1 AND candidate_id = $2
      `, [initialRunId, candidateId]);
      const originalToken = String(original.rows[0].verification_token);
      const originalVerification = await fetch(
        `${baseUrl}/api/admit-cards/verify/${originalToken}`
      ).then(response => response.json()) as { valid: boolean; status: string };

      const reissue = await post(`/api/admit-cards/${candidateId}/reissue`, {}) as {
        runId: string;
        priority: string;
      };
      reissueRunId = reissue.runId;
      const reissueStatus = await waitForRun(reissueRunId);

      const supersededVerification = await fetch(
        `${baseUrl}/api/admit-cards/verify/${originalToken}`
      ).then(response => response.json()) as { valid: boolean; status: string };
      const active = await database.query(`
        SELECT verification_token, card_version, object_key
        FROM admit_card_generations
        WHERE candidate_id = $1 AND status = 'completed' AND invalidated_at IS NULL
        ORDER BY card_version DESC
        LIMIT 1
      `, [candidateId]);
      const currentVerification = await fetch(
        `${baseUrl}/api/admit-cards/verify/${active.rows[0].verification_token}`
      ).then(response => response.json()) as { valid: boolean; status: string };
      const storedCard = await objectStorage.send(new GetObjectCommand({
        Bucket: process.env.OBJECT_STORAGE_BUCKET ?? "parikshahub",
        Key: active.rows[0].object_key
      }));
      if (!storedCard.Body) throw new Error("Generated admit card object is empty");
      const pdf = Buffer.from(await storedCard.Body.transformToByteArray());
      const embeddedImageCount = pdf.toString("latin1").match(/\/Subtype \/Image/g)?.length ?? 0;

      const passed =
        reissue.priority === "urgent" &&
        reissueStatus.complete &&
        reissueStatus.failed.length === 0 &&
        originalVerification.valid &&
        !supersededVerification.valid &&
        supersededVerification.status === "superseded" &&
        currentVerification.valid &&
        pdf.subarray(0, 5).toString() === "%PDF-" &&
        embeddedImageCount >= 2 &&
        Number(active.rows[0].card_version) > Number(original.rows[0].card_version);

      console.log(JSON.stringify({
        scenario,
        passed,
        reissueRunId,
        originalCardInvalidated: !supersededVerification.valid,
        currentCardVersion: Number(active.rows[0].card_version),
        embeddedImageCount
      }));
      if (!passed) process.exitCode = 1;
    } finally {
      try {
        const runIds = reissueRunId
          ? [initialRunId, reissueRunId]
          : [initialRunId];
        for (const runId of runIds) {
          const jobId = `admit-${createHash("sha256")
            .update(`${runId}\0${candidateId}`)
            .digest("hex")}`;
          const job = await queue.getJob(jobId);
          if (job) await job.remove();
          await objectStorage.send(new DeleteObjectCommand({
            Bucket: process.env.OBJECT_STORAGE_BUCKET ?? "parikshahub",
            Key: `admit-cards/${candidateId}/${runId}.pdf`
          }));
        }
        await database.query(
          "DELETE FROM admit_card_generations WHERE candidate_id = $1",
          [candidateId]
        );
        await database.query(
          "DELETE FROM applications WHERE applicant_id = $1",
          [candidateId]
        );
        await database.query(
          "DELETE FROM allocations WHERE applicant_id = $1",
          [candidateId]
        );
        await database.query("DELETE FROM applicants WHERE id = $1", [candidateId]);
        if (photoUploaded) {
          await objectStorage.send(new DeleteObjectCommand({
            Bucket: process.env.OBJECT_STORAGE_BUCKET ?? "parikshahub",
            Key: photoKey
          }));
        }
      } finally {
        objectStorage.destroy();
        await Promise.all([queue.close(), database.end()]);
      }
    }
  } else if (scenario === "8") {
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    const suffix = Date.now().toString();
    const fixturePrefix = `SCENARIO-8-${suffix}`;
    const unreadableCount = Math.max(1, Number(process.env.SCENARIO8_UNREADABLE ?? 3000));
    const readableCount = Math.max(1, Number(process.env.SCENARIO8_READABLE ?? 100));
    const unreadableIds = Array.from(
      { length: unreadableCount },
      (_, index) => `SCENARIO-8-${suffix}-U${index + 1}`
    );
    const readableIds = Array.from(
      { length: readableCount },
      (_, index) => `SCENARIO-8-${suffix}-R${index + 1}`
    );
    const testUserId = randomUUID();
    const testUsername = `scenario8-${suffix}`;
    const testPassword = randomBytes(32).toString("base64url");
    const objectStorage = new S3Client({
      endpoint: process.env.OBJECT_STORAGE_ENDPOINT ?? "http://localhost:9000",
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? "pariksha-local",
        secretAccessKey: process.env.S3_SECRET_KEY ?? "pariksha-local-secret"
      }
    });
    let ocrDrained = false;

    try {
      if (!process.env.ADMIN_ACCESS_TOKEN) {
        await database.query(
          "INSERT INTO auth_users (id, username, password_hash, role) VALUES ($1, $2, $3, 'administrator')",
          [testUserId, testUsername, await hashPassword(testPassword)]
        );
        const login = await fetch(`${baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: testUsername, password: testPassword })
        });
        if (!login.ok) throw new Error(`Scenario 8 login failed with ${login.status}`);
        scenarioAdminToken = (await login.json() as { accessToken: string }).accessToken;
      }
      const batchRegistration = await post("/api/uploads/batch", {
        batchId: fixturePrefix,
        hubId: `SCENARIO-8-HUB-${suffix}`,
        objectKey: `scenario-batches/${fixturePrefix}`
      }) as { accepted: boolean };
      if (!batchRegistration.accepted) {
        throw new Error("Scenario 8 synthetic batch registration was not accepted");
      }

      const unreadableImage = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 3,
          background: { r: 255, g: 255, b: 255 }
        }
      }).png().toBuffer();
      const readableImage = await sharp(Buffer.from(
        '<svg width="1200" height="280" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/><text x="30" y="90" font-family="Arial" font-size="54" fill="black">SYNTHETIC ANSWER SHEET</text><text x="30" y="180" font-family="Arial" font-size="48" fill="black">QUESTION ONE ANSWER OPTION A</text><text x="30" y="245" font-family="Arial" font-size="40" fill="black">QUESTION TWO ANSWER OPTION C</text></svg>'
      )).png().toBuffer();

      const uploadFile = async (sheetId: string, image: Buffer) => {
        const response = await fetch(`${baseUrl}/api/sheets/${sheetId}/file`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${await getAdminToken()}`,
            "content-type": "image/png",
            "x-candidate-id": `SYNTHETIC-${sheetId}`,
            "x-batch-id": fixturePrefix
          },
          body: Uint8Array.from(image)
        });
        if (!response.ok) {
          throw new Error(`Synthetic sheet upload returned ${response.status}`);
        }
      };

      const uploads = [
        ...unreadableIds.map(sheetId => ({ sheetId, image: unreadableImage })),
        ...readableIds.map(sheetId => ({ sheetId, image: readableImage }))
      ];
      let nextUpload = 0;
      const uploadWorker = async () => {
        while (true) {
          const index = nextUpload++;
          if (index >= uploads.length) return;
          const item = uploads[index];
          await uploadFile(item.sheetId, item.image);
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(30, uploads.length) },
          () => uploadWorker()
        )
      );

      const deadline = Date.now() + Number(process.env.SCENARIO8_TIMEOUT_MS ?? 600000);
      let summary;
      do {
        summary = await database.query(`
        SELECT
          COUNT(*)::int AS total,
          (COUNT(*) - COUNT(DISTINCT sheet_id))::int AS duplicates,
          COUNT(*) FILTER (WHERE batch_id = $2)::int AS batch_total,
          COUNT(*) FILTER (WHERE ocr_status = 'manual_review')::int AS manual_review,
          COUNT(*) FILTER (WHERE ocr_status = 'failed')::int AS failed,
          COUNT(*) FILTER (WHERE ocr_status = 'completed')::int AS completed,
          COUNT(*) FILTER (
            WHERE ocr_status IN ('pending', 'queued', 'processing')
          )::int AS pending,
          COUNT(*) FILTER (
            WHERE sheet_id = ANY($1::text[])
              AND ocr_status = 'completed'
              AND LENGTH(COALESCE(ocr_text, '')) >= 20
          )::int AS readable
        FROM answer_sheets
        WHERE sheet_id = ANY($1::text[])
      `, [[...unreadableIds, ...readableIds], fixturePrefix]);
        const terminal = Number(summary.rows[0].pending) === 0;
        if (terminal && Number(summary.rows[0].total) === uploads.length) {
          ocrDrained = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      } while (Date.now() < deadline);

      const allIds = [...unreadableIds, ...readableIds];

      const alertCount = await database.query(`
        SELECT COUNT(*)::int AS count
        FROM reviewer_alerts
        WHERE sheet_id = ANY($1::text[]) AND reason = 'insufficient_ocr_text'
      `, [unreadableIds]);

      const scoreCount = await database.query(`
        SELECT COUNT(*)::int AS count
        FROM sheet_scores
        WHERE sheet_id = ANY($1::text[])
      `, [unreadableIds]);

      const row = summary.rows[0];
      const processed = Number(row.manual_review) +
        Number(row.failed) +
        Number(row.completed);
      const manualReview = Number(row.manual_review);
      const failed = Number(row.failed);
      const missing = uploads.length - Number(row.total);
      const passed =
        processed === uploads.length &&
        Number(row.batch_total) === uploads.length &&
        manualReview === unreadableCount &&
        Number(row.completed) === readableCount &&
        Number(row.readable) === readableCount &&
        Number(alertCount.rows[0].count) === unreadableCount &&
        Number(scoreCount.rows[0].count) === 0 &&
        missing === 0;

      console.log(JSON.stringify({
        scenario,
        passed,
        fixturePrefix,
        processed,
        unreadableCount,
        manualReview,
        readableCount,
        readableCompleted: Number(row.readable),
        failed,
        missing,
        duplicateCount: Number(row.duplicates),
        unreadableScoreCount: Number(scoreCount.rows[0].count)
      }));
      if (!passed) process.exitCode = 1;
    } finally {
      const allIds = [...unreadableIds, ...readableIds];
      if (ocrDrained) {
        for (const sheetId of allIds) {
          await objectStorage.send(new DeleteObjectCommand({
            Bucket: process.env.OBJECT_STORAGE_BUCKET ?? "parikshahub",
            Key: `sheets/${sheetId}/original`
          }));
        }
        await database.query(
          "DELETE FROM reviewer_alerts WHERE sheet_id = ANY($1::text[])",
          [allIds]
        );
        await database.query(
          "DELETE FROM answer_sheet_reviews WHERE sheet_id = ANY($1::text[])",
          [allIds]
        );
        await database.query(
          "DELETE FROM sheet_score_history WHERE sheet_id = ANY($1::text[])",
          [allIds]
        );
        await database.query(
          "DELETE FROM sheet_scores WHERE sheet_id = ANY($1::text[])",
          [allIds]
        );
        await database.query(
          "DELETE FROM answer_sheets WHERE sheet_id = ANY($1::text[])",
          [allIds]
        );
        await database.query(
          "DELETE FROM uploaded_batches WHERE batch_id = $1",
          [fixturePrefix]
        );
      } else {
        console.error(JSON.stringify({
          event: "scenario.synthetic_cleanup_deferred",
          scenario,
          reason: "OCR jobs are not all terminal"
        }));
      }
      await database.query(
        "DELETE FROM auth_users WHERE id = $1",
        [testUserId]
      );
      scenarioAdminToken = undefined;
      objectStorage.destroy();
      await database.end();
    }
  } else if (scenario === "9") {
    const [refundResponse, reconcileResponse, acknowledgeResponse] = await Promise.all([
      fetch(
        `${baseUrl}/api/objections/unknown/refund`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json"
          },
          body: JSON.stringify({})
        }
      ),
      fetch(`${baseUrl}/api/notifications/unknown/reconcile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deliveryStatus: "delivered" })
      }),
      fetch(`${baseUrl}/api/sheets/reviewer-alerts/unknown/acknowledge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({})
      })
    ]);

    const passed =
      refundResponse.status === 401 &&
      reconcileResponse.status === 401 &&
      acknowledgeResponse.status === 401;

    console.log(JSON.stringify({
      scenario,
      passed,
      unauthenticatedStatuses: [
        refundResponse.status,
        reconcileResponse.status,
        acknowledgeResponse.status
      ]
    }));

    if (!passed) process.exitCode = 1;
  } else if (scenario === "12") {
    const candidateId = `SCENARIO-12-${Date.now()}`;
    const publication = await post("/api/results/publish", {
      ready: true,
      announcedAt: new Date().toISOString(),
      results: {
        [candidateId]: { revision: 1 }
      }
    });

    const lookup = await fetch(`${baseUrl}/api/results/${candidateId}`, {
      headers: {
        authorization: `Bearer ${await getAdminToken()}`
      }
    }).then(r => r.json());

    console.log(JSON.stringify({
      scenario,
      passed: publication.published && lookup.published
    }));
  } else if (scenario === "13") {
    const candidateId = `C13-${Date.now()}`;

    const first = await post("/api/notifications/send", {
      candidateId,
      channel: "sms"
    });

    const duplicate = await post("/api/notifications/send", {
      candidateId,
      channel: "sms"
    });

    console.log(JSON.stringify({
      scenario,
      passed:
        first.sent === true &&
        duplicate.duplicate === true
    }));
  } else if (scenario === "14") {
    const candidateId = `SCENARIO-14-${Date.now()}`;
    await post("/api/results/publish", {
      ready: true,
      announcedAt: new Date().toISOString(),
      results: {
        [candidateId]: { revision: 1 }
      }
    });

    const revision = await post("/api/results/revision", {
      reason: "normalisation corrected",
      results: {
        [candidateId]: { revision: 2 }
      }
    });

    console.log(JSON.stringify({
      scenario,
      passed: revision.revision >= 2
    }));
  } else if (scenario === "15") {
    const suffix = Date.now().toString();
    const candidateId = `SCENARIO-15-${suffix}`;
    const sheetId = `SCENARIO-15-SHEET-${suffix}`;
    const eventId = `SCENARIO-15-EVENT-${suffix}`;
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    try {
      await post("/api/attendance", {
        candidateId,
        status: "absent",
        receivedAt: Date.now(),
        eventId
      });

      const sheet = await post(`/api/sheets/${sheetId}/upload`, {
        candidateId,
        batchId: `SCENARIO-15-BATCH-${suffix}`
      });

      console.log(JSON.stringify({
        scenario,
        passed:
          sheet.flaggedAbsent === true &&
          sheet.scoreable === false
      }));
      if (sheet.flaggedAbsent !== true || sheet.scoreable !== false) {
        process.exitCode = 1;
      }
    } finally {
      await database.query(
        "DELETE FROM reviewer_alerts WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(
        "DELETE FROM answer_sheets WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(
        "DELETE FROM attendance_events WHERE event_id = $1",
        [eventId]
      );
      await database.end();
    }
  } else if (scenario === "16") {
    const suffix = Date.now().toString();
    const sheetId = `SCENARIO-16-SHEET-${suffix}`;
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    try {
      const corrupt = await post(`/api/sheets/${sheetId}/upload`, {
        candidateId: `SCENARIO-16-CANDIDATE-${suffix}`,
        batchId: `SCENARIO-16-BATCH-${suffix}`,
        corrupt: true
      });

      console.log(JSON.stringify({
        scenario,
        passed:
          corrupt.corrupt === true &&
          corrupt.scoreable === false
      }));
      if (corrupt.corrupt !== true || corrupt.scoreable !== false) {
        process.exitCode = 1;
      }
    } finally {
      await database.query(
        "DELETE FROM reviewer_alerts WHERE sheet_id = $1",
        [sheetId]
      );
      await database.query(
        "DELETE FROM answer_sheets WHERE sheet_id = $1",
        [sheetId]
      );
      await database.end();
    }
  } else if (scenario === "17") {
    const oldEvent = await post("/api/events/accept", {
      schemaVersion: 1,
      candidateId: "C1"
    });

    const newEvent = await post("/api/events/accept", {
      schemaVersion: 2,
      payload: {
        candidateId: "C1",
        extra: true
      }
    });

    console.log(JSON.stringify({
      scenario,
      passed: oldEvent.accepted && newEvent.accepted
    }));
  } else if (scenario === "18") {
    const suffix = Date.now().toString();
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    const exists = await database.query(
      "SELECT 1 FROM merit_lists WHERE revision = $1 LIMIT 1",
      [Math.floor(Date.now() / 1000)]
    );
    const revision = Math.floor(Date.now() / 1000) + (exists.rowCount ? 1 : 0);
    try {
      const firstCandidate = `SCENARIO-18-C1-${suffix}`;
      const secondCandidate = `SCENARIO-18-C2-${suffix}`;
      const result = await post("/api/merit/rebuild", {
        revision,
        candidates: [
          {
            candidateId: firstCandidate,
            normalisedMark: 80,
            wrongAnswers: 2,
            dateOfBirth: "2001-01-01"
          },
          {
            candidateId: secondCandidate,
            normalisedMark: 80,
            wrongAnswers: 1,
            dateOfBirth: "2000-01-01"
          }
        ]
      });

      const passed = result.meritList[0].candidateId === secondCandidate;
      console.log(JSON.stringify({ scenario, passed }));
      if (!passed) process.exitCode = 1;
    } finally {
      await database.query("DELETE FROM merit_lists WHERE revision = $1", [revision]);
      await database.end();
    }
  } else if (scenario === "19") {
    const candidateId = `SCENARIO-19-${Date.now()}`;

    await post("/api/candidates/register", {
      id: candidateId,
      name: "Storage Scenario",
      dateOfBirth: "2000-01-01"
    });

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lpgAAAAASUVORK5CYII=",
      "base64"
    );

    const authorization =
      `Bearer ${await getAdminToken()}`;

    const upload = await fetch(
      `${baseUrl}/api/candidates/${candidateId}/photo`,
      {
        method: "PUT",
        headers: {
          "content-type": "image/png",
          "x-trace-id": `scenario-${scenario}`,
          authorization
        },
        body: png
      }
    );

    const uploaded = await upload.json();

    const candidate = await fetch(
      `${baseUrl}/api/candidates/${candidateId}`,
      {
        headers: { authorization }
      }
    ).then(response => response.json());

    const invalid = await fetch(
      `${baseUrl}/api/candidates/${candidateId}/photo`,
      {
        method: "PUT",
        headers: {
          "content-type": "image/png",
          authorization
        },
        body: Buffer.from([1, 2, 3, 4])
      }
    );

    console.log(JSON.stringify({
      scenario,
      passed:
        upload.ok &&
        uploaded.objectKey === candidate.photo_key &&
        invalid.status === 415
    }));
  } else {
    throw new Error(`Unknown scenario ${scenario}`);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
