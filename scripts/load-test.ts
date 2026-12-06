import pg from "pg";
import { randomUUID } from "node:crypto";

const baseUrl = process.env.BASE_URL ?? "http://localhost:4000";
const mode = process.env.LOAD_MODE ?? "results";
const requests = Math.max(1, Number(process.env.REQUESTS ?? 1000));
const concurrency = Math.max(1, Number(process.env.CONCURRENCY ?? 50));
const requestTimeoutMs = Math.max(1000, Number(process.env.REQUEST_TIMEOUT_MS ?? 30000));

let adminToken: string | undefined;

async function getAdminToken() {
  if (process.env.ADMIN_ACCESS_TOKEN) return process.env.ADMIN_ACCESS_TOKEN;
  if (adminToken) return adminToken;
  if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD) {
    throw new Error("Set ADMIN_USERNAME and ADMIN_PASSWORD or ADMIN_ACCESS_TOKEN");
  }
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: process.env.ADMIN_USERNAME,
      password: process.env.ADMIN_PASSWORD
    })
  });
  if (!response.ok) throw new Error(`Admin login failed with ${response.status}`);
  adminToken = (await response.json() as { accessToken: string }).accessToken;
  return adminToken;
}

function percentile(values: number[], p: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

async function runRequests(send: () => Promise<Response>) {
  const latencies: number[] = [];
  let successful = 0;
  let failed = 0;
  let timeouts = 0;
  let next = 0;
  const started = performance.now();

  const worker = async () => {
    while (next < requests) {
      next++;
      const requestStarted = performance.now();
      try {
        const response = await send();
        await response.arrayBuffer();
        latencies.push(performance.now() - requestStarted);
        if (response.ok) successful++;
        else failed++;
      } catch (error) {
        latencies.push(performance.now() - requestStarted);
        failed++;
        if (
          typeof error === "object" &&
          error !== null &&
          "name" in error &&
          error.name === "TimeoutError"
        ) {
          timeouts++;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
  const elapsedSeconds = (performance.now() - started) / 1000;
  const average = latencies.length
    ? latencies.reduce((sum, value) => sum + value, 0) / latencies.length
    : 0;

  console.log(JSON.stringify({
    mode,
    datasetSize: requests,
    concurrency,
    totalRequests: requests,
    successfulRequests: successful,
    failedRequests: failed,
    timedOutRequests: timeouts,
    elapsedSeconds: Number(elapsedSeconds.toFixed(3)),
    throughput: Number((requests / elapsedSeconds).toFixed(2)),
    averageLatencyMs: Number(average.toFixed(2)),
    p95LatencyMs: Number(percentile(latencies, 0.95).toFixed(2)),
    p99LatencyMs: Number(percentile(latencies, 0.99).toFixed(2))
  }));
}

async function main() {
  if (mode === "results") {
    let resultIndex = 0;
    await runRequests(async () =>
      fetch(`${baseUrl}/api/results/CAND-${resultIndex++ % requests}`, {
        headers: { authorization: `Bearer ${await getAdminToken()}` },
        signal: AbortSignal.timeout(requestTimeoutMs)
      })
    );
  } else if (mode === "allocation") {
    const suffix = randomUUID();
    const database = new pg.Pool({
      connectionString:
        process.env.DATABASE_URL ??
        "postgres://pariksha:pariksha@localhost:5432/parikshahub"
    });
    try {
      const applicantIds = Array.from(
        { length: requests },
        (_, index) => `LOAD-ALLOC-${suffix}-${index + 1}`
      );
      try {
        for (const [index, applicantId] of applicantIds.entries()) {
          await database.query(
            "INSERT INTO applicants (id, application_time, district_preferences) VALUES ($1, NOW() + ($2 * INTERVAL '1 millisecond'), '[]'::jsonb)",
            [applicantId, index]
          );
        }
        let allocationIndex = 0;
        await runRequests(async () => {
          const index = allocationIndex++;
          const response = await fetch(`${baseUrl}/api/allocation/run`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${await getAdminToken()}`
            },
            body: JSON.stringify({
              applicants: [{
                id: applicantIds[index],
                applicationTime: index,
                districtPreferences: ["D1", "D2", "D3"]
              }],
              centres: [{
                id: `LOAD-CENTRE-${suffix}`,
                district: "D1",
                seats: requests,
                groundFloorSeats: requests
              }],
              shiftId: "LOAD-SHIFT"
            }),
            signal: AbortSignal.timeout(requestTimeoutMs)
          });
          if (!response.ok) return response;
          const result = await response.json() as { complete?: boolean };
          return new Response(null, { status: result.complete ? 200 : 500 });
        });
      } finally {
        await database.query(
          "DELETE FROM allocations WHERE applicant_id = ANY($1::text[])",
          [applicantIds]
        );
        await database.query(
          "DELETE FROM applicants WHERE id = ANY($1::text[])",
          [applicantIds]
        );
      }
    } finally {
      await database.end();
    }
  } else {
    throw new Error(`Unknown LOAD_MODE ${mode}; use results or allocation`);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
