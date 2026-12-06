
import { Queue, Worker } from "bullmq";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { databaseEnabled, pool } from "./db.js";
import { createDrizzleClient } from "./drizzle.js";
import { sheetScores } from "./db-schema.js";
import { ocrImageExtension } from "./ocr.js";
import { createAdmitCard } from "./admit-card.js";
import type { CandidateCardData } from "./admit-card.js";

const connection = { url: process.env.REDIS_URL ?? "redis://localhost:6379" };
const admitCardDlq = new Queue("admit-cards-dlq", { connection });
const rescoringDlq = new Queue("rescoring-dlq", { connection });
const sheetOcrDlq = new Queue("sheet-ocr-dlq", { connection });
const execFile = promisify(execFileCallback);

const objectStorage = new S3Client({
  endpoint: process.env.OBJECT_STORAGE_ENDPOINT ?? "http://localhost:9000",
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY ?? "pariksha-local",
    secretAccessKey: process.env.S3_SECRET_KEY ?? "pariksha-local-secret"
  }
});

const objectBucket = process.env.OBJECT_STORAGE_BUCKET ?? "parikshahub";

async function moveToDlq(
  dlq: Queue,
  job: { id?: string; name: string; data: unknown },
  error: Error
) {
  await dlq.add("dead-letter", {
    sourceQueueJobId: job.id,
    sourceQueueJobName: job.name,
    data: job.data,
    error: error.message
  });
}

type AdmitCardJob = {
  runId: string;
  candidateId: string;
  traceId?: string;
  simulateCrashAfterCommit?: boolean;
};

type RescoringMark = {
  sheetId: string;
  candidateId: string;
  raw: number;
  normalised: number;
  keyVersion: number;
};

type RescoringJobData = {
  traceId?: string;
  keyVersion: number;
  normalisationVersion: number;
  marks: RescoringMark[];
  simulateCrashAfterCommit?: boolean;
  simulateDelayMs?: number;
};

type CandidateCardRow = Omit<CandidateCardData, "photo" | "verification_url"> & {
  photo_key: string | null;
};

const admitCardWorker = new Worker<AdmitCardJob>(
  "admit-cards",
  async job => {
    if (job.name !== "generate-admit-card") {
      throw new Error(`Unsupported job: ${job.name}`);
    }

    if (!databaseEnabled) {
      throw new Error("Database is required for admit-card generation");
    }

    const { runId, candidateId, traceId } = job.data;

    // Skip work already committed by an earlier delivery.
    const existing = await pool.query(
      `SELECT status, verification_token
       FROM admit_card_generations
       WHERE run_id = $1 AND candidate_id = $2`,
      [runId, candidateId]
    );

    if (!existing.rowCount) {
      throw new Error("Admit-card generation record not found");
    }

    if (existing.rows[0].status === "completed") {
      console.log(JSON.stringify({
        event: "admit-card.duplicate-delivery",
        candidateId,
        runId,
        traceId
      }));
      return;
    }
    if (!existing.rows[0].verification_token) {
      throw new Error("Admit-card verification token is missing");
    }

    const candidateResult = await pool.query<CandidateCardRow>(`
      SELECT
        a.id,
        (
          SELECT application.id
          FROM applications application
          WHERE application.applicant_id = a.id
          ORDER BY application.submitted_at DESC, application.id
          LIMIT 1
        ) AS application_number,
        a.name,
        a.date_of_birth,
        a.photo_key,
        al.centre_id,
        al.centre_name,
        al.centre_address,
        al.centre_city,
        al.centre_state,
        al.centre_postal_code,
        al.exam_date,
        al.shift_id,
        al.shift_name,
        al.reporting_time::text AS reporting_time,
        al.exam_start_time::text AS exam_start_time,
        al.exam_end_time::text AS exam_end_time,
        al.allocation_version
      FROM applicants a
      LEFT JOIN allocations al ON al.applicant_id = a.id
      WHERE a.id = $1
    `, [candidateId]);

    if (!candidateResult.rowCount) {
      throw new Error("Candidate not found");
    }

    const candidate = candidateResult.rows[0];

const requiredAllocationFields = [
  "centre_id",
  "exam_date",
  "shift_id",
  "reporting_time",
  "exam_start_time",
  "exam_end_time"
] as const;

const missingAllocationFields = requiredAllocationFields.filter(
  field => !candidate[field]
);

if (missingAllocationFields.length > 0) {
  throw new Error(
    `Candidate ${candidateId} has no complete exam allocation. Missing: ${missingAllocationFields.join(", ")}`
  );
}

let photo: Buffer | null = null;
    if (candidate.photo_key) {
      const storedPhoto = await objectStorage.send(new GetObjectCommand({
        Bucket: objectBucket,
        Key: candidate.photo_key
      }));
      if (!storedPhoto.Body) {
        throw new Error("Candidate photo object is empty");
      }
      photo = await sharp(Buffer.from(await storedPhoto.Body.transformToByteArray()))
        .rotate()
        .png()
        .toBuffer();
    }

    const verificationUrl = new URL(
      `/api/admit-cards/verify/${existing.rows[0].verification_token}`,
      process.env.PUBLIC_API_URL ?? "http://localhost:4000"
    ).toString();
    const pdfBytes = await createAdmitCard({
      ...candidate,
      photo,
      verification_url: verificationUrl
    });

    // A retry writes to the same key, avoiding duplicate card objects.
    const objectKey = `admit-cards/${candidateId}/${runId}.pdf`;

    await objectStorage.send(new PutObjectCommand({
      Bucket: objectBucket,
      Key: objectKey,
      Body: pdfBytes,
      ContentType: "application/pdf",
      Metadata: {
        candidateId,
        runId
      }
    }));

    // Persist completion only after the PDF has been uploaded.
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // Serialize card-version updates for this candidate.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1))",
        [candidateId]
      );

      const current = await client.query(
        `SELECT status
         FROM admit_card_generations
         WHERE run_id = $1 AND candidate_id = $2
         FOR UPDATE`,
        [runId, candidateId]
      );

      if (!current.rowCount) {
        throw new Error("Admit-card generation record disappeared");
      }

      if (current.rows[0].status !== "completed") {
        const versionResult = await client.query(
          `SELECT COALESCE(MAX(card_version), 0) + 1 AS next_version
           FROM admit_card_generations
           WHERE candidate_id = $1 AND status = 'completed'`,
          [candidateId]
        );

        const cardVersion = Number(versionResult.rows[0].next_version);

        await client.query(
          `UPDATE admit_card_generations
           SET invalidated_at = NOW(), updated_at = NOW()
           WHERE candidate_id = $1
             AND status = 'completed'
             AND invalidated_at IS NULL`,
          [candidateId]
        );

        await client.query(`
          UPDATE admit_card_generations
          SET status = 'completed',
              object_key = $3,
              card_version = $4,
              completed_at = NOW(),
              updated_at = NOW(),
              invalidated_at = NULL
          WHERE run_id = $1 AND candidate_id = $2
        `, [runId, candidateId, objectKey, cardVersion]);
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    console.log(JSON.stringify({
      event: "admit-card.generated",
      candidateId,
      runId,
      objectKey,
      traceId
    }));

    if (job.data.simulateCrashAfterCommit && job.attemptsMade === 0) {
      throw new Error("Simulated worker crash after admit-card persistence");
    }
  },
  { connection, concurrency: 5 }
);

admitCardWorker.on("failed", async (job, error) => {
  if (job && job.attemptsMade >= Number(job.opts.attempts ?? 10)) {
    if (databaseEnabled) {
      await pool.query(`
        UPDATE admit_card_generations
        SET status = 'failed', updated_at = NOW()
        WHERE run_id = $1
          AND candidate_id = $2
          AND status <> 'completed'
      `, [job.data.runId, job.data.candidateId]);
    }

    await moveToDlq(admitCardDlq, job, error);
  }
});

// Rescoring worker: persist, verify, and recover safely after a crash.
const rescoringWorker = new Worker<RescoringJobData>(
  "rescoring",
  async job => {
    if (job.name !== "rescore-complete") {
      throw new Error(`Unsupported job: ${job.name}`);
    }

    if (!databaseEnabled) {
      throw new Error("Database is required for rescoring");
    }

    const {
      traceId,
      keyVersion,
      normalisationVersion,
      marks,
      simulateDelayMs
    } = job.data;

    if (!Array.isArray(marks) || marks.length === 0) {
      throw new Error("Rescoring job contains no marks");
    }

    // Validate the job before writing anything.
    for (const mark of marks) {
      if (
        !mark.sheetId ||
        !mark.candidateId ||
        !Number.isFinite(mark.raw) ||
        !Number.isFinite(mark.normalised) ||
        !Number.isInteger(mark.keyVersion)
      ) {
        throw new Error("Invalid mark in rescoring job");
      }

      if (mark.keyVersion !== keyVersion) {
        throw new Error("Rescoring job contains inconsistent key versions");
      }
    }

    if (
      typeof simulateDelayMs === "number" &&
      simulateDelayMs > 0
    ) {
      await new Promise(resolve =>
        setTimeout(resolve, Math.min(simulateDelayMs, 30_000))
      );
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // Persist all marks in one transaction.
      for (const mark of marks) {
        await client.query(
          `INSERT INTO sheet_scores (
             sheet_id,
             candidate_id,
             raw_mark,
             normalised_mark,
             answer_key_version,
             normalisation_version,
             object_key,
             trace_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (sheet_id) DO UPDATE SET
             candidate_id = EXCLUDED.candidate_id,
             raw_mark = EXCLUDED.raw_mark,
             normalised_mark = EXCLUDED.normalised_mark,
             answer_key_version = EXCLUDED.answer_key_version,
             normalisation_version = EXCLUDED.normalisation_version,
             object_key = EXCLUDED.object_key,
             trace_id = EXCLUDED.trace_id`,
          [
            mark.sheetId,
            mark.candidateId,
            mark.raw,
            mark.normalised,
            mark.keyVersion,
            normalisationVersion,
            `sheets/${mark.sheetId}`,
            traceId ?? null
          ]
        );
      }

      // Verify every row before committing.
      const drizzle = createDrizzleClient(client);
      for (const mark of marks) {
        const persisted = await drizzle
          .select({
            candidateId: sheetScores.candidateId,
            rawMark: sheetScores.rawMark,
            normalisedMark: sheetScores.normalisedMark,
            answerKeyVersion: sheetScores.answerKeyVersion,
            normalisationVersion: sheetScores.normalisationVersion
          })
          .from(sheetScores)
          .where(eq(sheetScores.sheetId, mark.sheetId))
          .for("update");

        if (persisted.length !== 1) {
          throw new Error(`Missing persisted score for ${mark.sheetId}`);
        }

        const row = persisted[0];

        const matches =
          row.candidateId === mark.candidateId &&
          Math.abs(Number(row.rawMark) - mark.raw) < 1e-9 &&
          Math.abs(Number(row.normalisedMark) - mark.normalised) < 1e-9 &&
          row.answerKeyVersion === mark.keyVersion &&
          row.normalisationVersion === normalisationVersion;

        if (!matches) {
          throw new Error(
            `Persisted score verification failed for ${mark.sheetId}`
          );
        }
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    // Simulate a worker crash after the database transaction commits.
    // On retry, the same upserts are safe and the records are verified again.
    if (job.data.simulateCrashAfterCommit && job.attemptsMade === 0) {
      throw new Error(
        "Simulated rescoring worker crash after database commit"
      );
    }

    console.log(JSON.stringify({
      event: "scoring.rescoring-complete",
      traceId,
      keyVersion,
      normalisationVersion,
      count: marks.length,
      attempt: job.attemptsMade
    }));
  },
  { connection, concurrency: 3 }
);

rescoringWorker.on("failed", async (job, error) => {
  if (job && job.attemptsMade >= Number(job.opts.attempts ?? 20)) {
    await moveToDlq(rescoringDlq, job, error);
  }
});

const sheetOcrWorker = new Worker<{
  sheetId: string;
  objectKey: string;
  contentType: string;
}>(
  "sheet-ocr",
  async job => {
    if (job.name !== "extract-text") {
      throw new Error(`Unsupported job: ${job.name}`);
    }

    const { sheetId, objectKey, contentType } = job.data;
    const extension = ocrImageExtension(contentType);


    if (!extension) {
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        await client.query(`
          UPDATE answer_sheets
          SET ocr_status = 'manual_review',
              ocr_error = 'unsupported_ocr_media_type',
              status = 'manual_review',
              updated_at = NOW()
          WHERE sheet_id = $1
        `, [sheetId]);

        await client.query(`
          INSERT INTO reviewer_alerts (id, sheet_id, reason)
          VALUES ($1, $2, $3)
          ON CONFLICT (sheet_id) DO NOTHING
        `, [`REVIEW-${sheetId}`, sheetId, "unsupported_ocr_media_type"]);

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      return;
    }

    await pool.query(`
      UPDATE answer_sheets
      SET ocr_status = 'processing',
          ocr_error = NULL,
          updated_at = NOW()
      WHERE sheet_id = $1
    `, [sheetId]);

    const storedObject = await objectStorage.send(new GetObjectCommand({
      Bucket: objectBucket,
      Key: objectKey
    }));

    if (!storedObject.Body) {
      throw new Error("Stored answer sheet has no body");
    }

    const image = Buffer.from(
      await storedObject.Body.transformToByteArray()
    );

    if (image.length > 50 * 1024 * 1024) {
      throw new Error("Answer sheet exceeds the OCR size limit");
    }

    const directory = await mkdtemp(join(tmpdir(), "parikshahub-ocr-"));

    try {
      const inputPath = join(directory, `scan.${extension}`);
      await writeFile(inputPath, image);

      const result = await execFile(
        "tesseract",
        [inputPath, "stdout", "-l", "eng"],
        {
          encoding: "utf8",
          timeout: 60000,
          maxBuffer: 1024 * 1024,
          windowsHide: true
        }
      );


      const text = result.stdout.trim();
      const readableCharacters = text.replace(/\s/g, "").length;
      const needsReview = readableCharacters < 20;
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        await client.query(`
          UPDATE answer_sheets
          SET ocr_status = $2,
              ocr_text = $3,
              ocr_error = $4,
              status = $5,
              updated_at = NOW()
          WHERE sheet_id = $1
        `, [
          sheetId,
          needsReview ? "manual_review" : "completed",
          text,
          needsReview ? "insufficient_ocr_text" : null,
          needsReview ? "manual_review" : "received"
        ]);

        if (needsReview) {
          await client.query(`
            INSERT INTO reviewer_alerts (id, sheet_id, reason)
            VALUES ($1, $2, $3)
            ON CONFLICT (sheet_id) DO NOTHING
          `, [`REVIEW-${sheetId}`, sheetId, "insufficient_ocr_text"]);
        }

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
            } finally {
        client.release();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  { connection, concurrency: 2 }
);

sheetOcrWorker.on("failed", async (job, error) => {
  if (job && job.attemptsMade >= Number(job.opts.attempts ?? 1)) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      await client.query(`
        UPDATE answer_sheets
        SET ocr_status = 'failed',
            ocr_error = 'ocr_processing_failed',
            status = 'manual_review',
            updated_at = NOW()
        WHERE sheet_id = $1
      `, [job.data.sheetId]);

      await client.query(`
        INSERT INTO reviewer_alerts (id, sheet_id, reason)
        VALUES ($1, $2, $3)
        ON CONFLICT (sheet_id) DO NOTHING
      `, [
        `REVIEW-${job.data.sheetId}`,
        job.data.sheetId,
        "ocr_processing_failed"
      ]);

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    await moveToDlq(sheetOcrDlq, job, error);
  }
});


console.log("ParikshaHub workers started");
