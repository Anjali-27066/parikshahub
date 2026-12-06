# ParikshaHub Solution

## Requirements derived

- Applicants, payments, allocations, sheets, answer keys, results, admit cards and departments are separate domains.
- A fee or obligation is represented by an immutable event plus an idempotency key.
- Each applicant submits three distinct district preferences. Allocation processes preference rank first, then application time and applicant ID, with centre ID as the final tie-break. Accessibility capacity is reserved and never exceeded.
- Final publication is blocked until the final key scoring process has no incomplete sheets.
- Publication and correction are immutable revisions; revisions use monotonically increasing numbers and reasons.
- Object images and PDFs are stored outside relational tables.

## Conflicts and decisions

- Result release and near-real-time revision both require low-risk read availability, so result lookups are cached/read-model shaped.
- Offline attendance is not implemented in this minimum submission; ambiguous late attendance must default to "not scored" until reconciled.
- Scoring may continue past machine-reviewable sheets, but publication waits for every final key result. This minimum implementation exposes that distinction in the workflow.
- A 9-lakh SMS retry is broker-owned in the target design; this minimum build provides the notification queue boundary but not a vendor-specific reconciler.

## Architecture

```text
React/Vite
    |
Express API ---- PostgreSQL
    |              |
Redis/BullMQ       + migrations
    |
Admit-card worker | Rescoring worker
    |
S3-compatible RustFS object storage
```

Redis/BullMQ was chosen over adding RabbitMQ because queue retries, priorities and multiple worker replicas are available locally with the required Redis cache. The tradeoff is Redis as both cache and broker.

## Key decision records

1. **PostgreSQL is the system of record.** Migrations make replay and rebuilding explicit.
2. **Gradual Drizzle integration:** Drizzle is installed and typed schemas/helper are used for the rescoring score verification query. The existing transaction, `pg` writes and migration runner remain unchanged; the rest of the database layer continues to use parameterized `pg` queries. Prisma is not used.
3. **No public endpoint reads another service database.** Workers communicate only by documented jobs/events.
4. **Determinism is an explicit sort contract.** District preferences are ordered; remaining ties use application time and applicant ID.
5. **Read models are rebuildable.** Result and QR endpoints have cache headers and remain isolated behind HTTP.
6. **Time and faults are injectable.** The API accepts trace IDs and simulator configuration; scenario scripts repeat against seeded inputs.

## Scenario status

| Scenario | Status |
|---|---|
| 1 duplicate payment capture | Passed locally: runner sends two signed capture events with different event IDs and checks the persisted payment ledger |
| 2 deterministic allocation | Passed |
| 6 heavy admit-card downloads | Local run: 40 valid PDFs from 116 total HTTP attempts, including 76 retry attempts after initial 404 responses; 79.59 HTTP attempts/s, 47.22 ms average attempt latency, p95 146.23 ms, p99 206.46 ms. Attempts/s is request throughput, not successful-PDF throughput. |
| 8 unreadable answer sheets | Latest recorded output: 3,100 processed, 3,000 unreadable/manual-review sheets, 100 readable sheets, 0 missing, 0 duplicates, and `failed: 3000`. The runner's `failed` counter counts rows with `ocr_status = 'failed'` (OCR processing failures); those failures are routed to manual review at the sheet-status level, not counted as missing or duplicate uploads. The reported counters do not reconcile with the runner's current `processed` calculation, which sums manual-review, failed, and completed OCR statuses; treat Scenario 8 as not confirmed passing until the output is reconciled or rerun. |
| 4 admit-card worker retry | Passed locally: persisted state, stable job IDs, and simulated post-commit failure/retry; verifies no missing or duplicate records |
| 7 duplicate uploads | Passed |
| 10 revised-key rescoring | Passed |
| 3 cancellation reallocation | Passed |
| 5 urgent admit-card regeneration | Passed locally: replacement advances the card version and invalidates the previous generation. The scenario checks old and current verification-token status through the API; it does not scan or decode a QR code from the PDF. |
| 9 authorization gates | Partial: unauthenticated refund, notification reconciliation, and reviewer-alert acknowledgement are checked; a real provider refund is not exercised |
| 11 crashed rescoring | Passed locally with an actual Compose worker stop/start: BullMQ recovered the active job, reached completed state after 2 attempts, persisted one current score, retained key/normalisation version, and recorded two history entries (insert plus retry upsert).
| 12 result read model | Partial: API lookup is exercised, but the scenario does not test concurrent lookups |
| 13 notification reconciliation | Partial: duplicate suppression is checked; vendor failure and fallback are not exercised |
| 14 revision publication | Passed |
| 15 attendance ordering and deduplication | Partial: API ledger ordering and deduplication are checked; offline synchronization is unimplemented |
| 16 corrupt image | Partial: tests a synthetic corrupt-sheet flag, not malformed uploaded image bytes |
| 17 event versioning | Partial: checks API payload compatibility, not a versioned broker event contract |
| 18 merit rebuild | Partial: sorts request-provided candidates; it does not reconstruct merit from persisted scoring history |
| 19 object-store photo upload and signature validation | Passed |
| OCR text extraction | Passed for a synthetic image through the queue and worker; answer-bubble interpretation awaits real sheet samples |

The assignment defines 18 scenarios; scenario 19 is an additional object-store smoke check.

Razorpay checkout and refund provider calls have not been validated against the live provider. No public deployment was performed. Offline attendance remains incomplete, and there is no real SMS provider integration.

Scenario 4 simulates the critical failure window (database commit succeeded, queue acknowledgement did not) by making the worker job fail once after persistence; it does not terminate a worker process. PDF field mapping and file generation are covered by `tests/admit-card.test.ts`; a live object-store download still requires the full local stack.

## Implemented completion pass

- Candidate registration, applications, fee waiver, and application status APIs.
- Candidate photo and scanned answer-sheet uploads to the S3-compatible object store.
- Versioned answer-key publication and objection submission/decision APIs.
- Persistent sheet metadata and rescored marks.
- Merit-list rebuild persistence.
- Notification reconciliation and department-delivery workflows.
- Scrypt password hashing, signed expiring bearer tokens, one-time administrator setup, and role authorization for privileged API actions.
- Automatic PostgreSQL migrations and persisted operational data.
- Live health, workflow smoke, scenario, unit, build, and load validation.
- Docker Compose startup verified with RustFS as the local S3-compatible store.
- API restart verified without losing PostgreSQL-backed candidate/application state.
- Admit-card and rescoring jobs verified through the Redis/BullMQ worker.
- Admit-card PDFs now include application number, candidate photo when available, and generation-specific QR verification; reissue queues a new priority-1 run.

## Database-backed paths

- PostgreSQL migrations run automatically at API startup when `DATABASE_URL` is set.
- Payment callbacks, uploaded batches, attendance events, answer-sheet metadata, publication revisions and result read models are persisted.
- Migration state is tracked in `schema_migrations`, so each SQL migration is applied once.
- API startup fails explicitly if migration or database setup cannot complete.
- Docker packaging includes migration files for the API container.

## AI use

AI tools were used to scaffold, implement and test the repository. Domain invariants and generated code were checked against the brief using focused unit tests and scenario commands.
