# Operations

## Scaling

- API replicas: scale horizontally behind an HTTP load balancer.
- Admit-card workers: scale for the 9-lakh release; priority 1 work preempts normal bulk work.
- Rescoring workers: scale separately from admit-card work.
- PostgreSQL: primary/replica; publication writes are serialised through one transaction.
- Redis: queue and cache memory; persistence and a Redis quorum are required in production. The local Compose Redis has no data volume or AOF, so recreating it can discard pending jobs; do not use this setup as a durable production broker.
- MinIO/S3: independent capacity for sheet and PDF storage.

## Result day

Publish only from the immutable result read model. The load test warms and measures cache/endpoint throughput. Scoring services may be stopped after publication and result lookups continue.

## Admit-card release

Administrators, controllers, and the linked candidate can generate from the site or submit a stable `runId` and candidate batch to `POST /api/admit-cards/run`. PostgreSQL records each `(run_id, candidate_id)` and a random verification token before enqueueing; `GET /api/admit-cards/runs/{runId}/status` reports completed, pending, and failed candidates. Retrying a failed run requeues unfinished candidates, and duplicate worker delivery is safe. The worker includes the application number, photo (converted to PNG when needed), and a QR code in the PDF, then stores it; candidates can download their active card from the site. `GET /api/admit-cards/verify/{token}` checks that the scanned generation is still active, without returning personal details. A successful replacement invalidates the previous generation; failed or pending reissues leave it valid. `POST /api/admit-cards/{candidateId}/reissue` queues a fresh run at priority 1. Set `PUBLIC_API_URL` to the externally reachable API origin so QR links work outside the local machine.

Supply `shiftDetails` (exam date, shift name, reporting time, start and end times) and centre `name`, `address`, `city`, `state`, and `postalCode` values when calling `POST /api/allocation/run`. These fields are snapshotted on the allocation and included in the PDF. Legacy allocations without details display “Not provided”. A missing photo is visibly marked and must be uploaded to satisfy the photo requirement.

## Correctness

Payment and refund changes use unique constraints/idempotency keys. Allocation uses transactional capacity reservations and deterministic sorting. Sheet identity is stable by sheet ID; rescoring is keyed by sheet ID, answer-key version and normalisation version.

For rescoring, the transaction and writes remain implemented with the existing `pg` PoolClient. Only the verification SELECT is typed through Drizzle, using `FOR UPDATE`; migrations and all other raw SQL remain unchanged.

## Monitoring

Alert on queue depth, oldest job age, Redis lag, API 5xx, database locks, object-storage failures, duplicate callbacks, refund count mismatches, publication completeness and notification delivery rate.

## Rough monthly cost

For a small production target: PostgreSQL $100-300, Redis $30-100, compute $200-500, object storage $100-300, SMS/WhatsApp as usage-dependent. This is a planning estimate, not a vendor quote.

## Verified local load measurements

These measurements are local Docker/host observations, not production capacity claims.

| Test | Dataset | Concurrency | Requests | Success | Failures / retries | Throughput | Average | p95 | p99 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Admit-card downloads (Scenario 6) | 40 synthetic cards | 20 | 116 HTTP attempts | 40 valid PDFs | 76 retry attempts after initial 404 responses | 79.59 HTTP attempts/s | 47.22 ms | 146.23 ms | 206.46 ms |
| Result lookups | 200 candidate paths | 20 | 200 | 200 | 0 failures, 0 timeouts | 276.13 req/s | 61.87 ms | 448.17 ms | 632.96 ms |
| Allocation | 100 synthetic applicants | 10 | 100 | 100 HTTP responses | 0 failures, 0 timeouts | 195.62 req/s | 45.76 ms | 288.35 ms | 382.24 ms |

For Scenario 6, 116 is the total number of HTTP attempts: 40 initial requests plus 76 retry attempts after initial 404 responses. The 40 valid PDFs are eventual successful downloads; 79.59 requests/s measures HTTP attempts, not successful-PDF throughput. Latency statistics are per-attempt. The result and allocation load tests made one request per sample, with no retry loop. CPU and memory usage were not instrumented. Hardware, Docker Desktop resource limits and shared-host activity can materially change these numbers.

Scenario 8's latest recorded output reports 3,100 processed, 3,000 unreadable/manual-review sheets, 100 readable sheets, 0 missing, 0 duplicates, and `failed: 3000`. The runner defines `failed` as the count of rows whose OCR status is `failed`; it represents OCR processing failures, not missing uploads. The worker routes exhausted OCR failures to manual review at the sheet-status level. However, the runner currently calculates `processed` as the sum of manual-review, failed, and completed OCR statuses, so those reported counters are inconsistent. Do not treat this run as confirmed passing until the discrepancy is reconciled or the scenario is rerun.

These are local measurements only. No production-scale validation was performed; CPU and memory were not measured. No live Razorpay provider validation or public deployment was performed. Offline attendance remains incomplete, and no real SMS provider is integrated.
