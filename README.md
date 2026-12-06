# ParikshaHub

Minimum, runnable implementation of the Saptagiri State Recruitment Board examination platform.

## Fresh setup

Docker is required for the full stack. Reviewer on a machine without Docker can still run unit and scenario logic after `npm install`.

```bash
npm install
docker compose up --build
```

For local overrides, copy `.env.example` to `.env`. Its webhook secret is for local scenario testing only; replace it and the demo storage credentials before any deployment.

Open:

- Candidate and role demo: http://localhost:8080
- API: http://localhost:4000
- API health: http://localhost:4000/health
- S3-compatible object-store console: http://localhost:9001

The local object-store service uses RustFS. Compose binds its S3 and console ports to localhost only. For local development, the default access key and secret are `pariksha-local` and `pariksha-local-secret`; set `S3_ACCESS_KEY` and `S3_SECRET_KEY` before starting Compose to override them.
Compose also binds the web, API, PostgreSQL, and Redis host ports to loopback; the default credentials and configuration are for local testing, not deployment.

Candidate photos can be uploaded as JPEG, PNG, or WebP (up to 5 MB); scanned sheets support JPEG, PNG, TIFF, WebP, or PDF (up to 50 MB). Uploaded objects are stored in the `parikshahub` bucket, and their keys are recorded in PostgreSQL.

On first use, open the app and create the initial administrator account. This setup endpoint is disabled after the first account is created. Passwords must be at least 12 characters. Sign in with that account, then use the administrator console to create controller, finance, department, scanning, or candidate accounts. Candidate users sign in with their own account and create a profile; the API assigns and links its candidate ID. Candidate profile, application, objection, result, and admit-card requests are scoped to that linked ID. Other privileged API actions require signed bearer tokens.

Administrators and controllers can enter a candidate ID and choose **Generate Admit Card** in the site. The UI uses a stable run ID per candidate so repeating the action resumes the same run. Candidate users can download the completed PDF from their console. To populate the examination date, shift name and times, and centre name and postal address on the card, include `shiftDetails` and the centre's `name`, `address`, `city`, `state`, and `postalCode` fields in `POST /api/allocation/run`. The values are stored with each allocation and copied into the generated card. Existing allocations without these details show an explicit “Not provided” value.

Generated cards include the application number, candidate photo when uploaded, and a QR code linked to the public generation-status check. Set `PUBLIC_API_URL` to the externally reachable API origin before deployment; its local default is `http://localhost:4000`. A reissue creates a new urgent run and leaves the previous card valid until the replacement finishes. A missing photo is visibly marked on the card and must be uploaded to meet the photo requirement.

Candidate application fees use Razorpay Standard Checkout. Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, and `RAZORPAY_APPLICATION_FEE_PAISE` in the ignored local `.env` file. Use test-mode Razorpay credentials first; the fee is an integer in paise and must be at least 100. For example, `10000` means ₹100 (set the actual fee required by the assignment). Rebuild the API with `docker compose up -d --build api web` after changing these values.

Configure Razorpay webhooks for `payment.captured`, `refund.processed`, and `refund.failed` at `/api/payments/webhook` using the same webhook secret, and enable automatic payment capture in the Razorpay Dashboard. Razorpay must be able to reach this endpoint over the network; localhost is not externally reachable. Checkout signatures are verified by the API, and payment details are fetched from Razorpay before the application is marked paid. The old unsigned `/api/payments/callback` endpoint now returns `410 Gone`. The API is documented in `docs/openapi.yaml`.

Accepted objections can be refunded by an administrator or finance user through `POST /api/objections/{id}/refund`. The accepted decision must include an integer `refundAmount` in paise (minimum 100); the amount must not exceed the remaining captured application-fee balance. Refund requests and idempotency keys are persisted, so retrying after a network failure does not create a second refund. Configure Razorpay test credentials before exercising this provider flow.

The API/worker Docker image includes Tesseract with English language data. Uploaded JPEG, PNG, TIFF, and WebP scans are queued for text extraction; the resulting OCR text is available through `GET /api/sheets/{sheetId}/ocr` to administrator, controller, and scanning roles. OCR results remain in manual review and are never scored automatically. PDFs and answer-bubble interpretation remain manual until the actual blank template, a filled sample, and the bubble/question layout are supplied and validated.

Database access is undergoing gradual Drizzle integration. Drizzle supplies typed schemas and the rescoring verification query while reusing the existing `pg` PoolClient. Existing parameterized writes and migration runner remain raw `pg`; the entire database layer has not been migrated.

## Tests

```bash
npm test
npm run scenario -- 1
npm run scenario -- 2
npm run scenario -- 4
npm run scenario -- 7
npm run scenario -- 10
npm run scenario -- 3
npm run scenario -- 5
npm run scenario -- 9
npm run scenario -- 12
npm run scenario -- 13
npm run scenario -- 14
npm run scenario -- 15
npm run scenario -- 16
npm run scenario -- 17
npm run scenario -- 18
npm run scenario -- 19
npm run load
```

Run the scenario scripts after starting the full stack. Scenario 1 creates a temporary local applicant/payment order and sends two signed captures with different event IDs, then cleans up its test rows. If you override the webhook secret in `.env`, set the same `RAZORPAY_WEBHOOK_SECRET` in the shell running the scenario. Scenario 4 creates and removes a temporary controller account, generates a persisted admit-card batch, injects a post-commit worker failure, and verifies the queue retry completes without duplicate or missing candidate records. These scripts require the local PostgreSQL and Redis services. Other administrator scenarios require credentials from the initial setup:

```powershell
$env:ADMIN_USERNAME = "your-admin-username"
$env:ADMIN_PASSWORD = "your-admin-password"
npm run scenario -- 12
```

Scenario 19 also requires the S3-compatible object store. Set `BASE_URL`, `DATABASE_URL`, `REDIS_URL`, `REQUESTS`, or `CONCURRENCY` to override defaults.
Scenario 9 checks unauthenticated refund, notification-reconciliation, and reviewer-alert-acknowledgement requests; it does not initiate a real refund. Real Razorpay refund testing requires test credentials in `.env`, a captured payment, an accepted objection with `refundAmount` in paise, and a reachable configured webhook.

The repository includes dedicated local branches for scenarios 6 and 8 and an actual-worker-restart option for scenario 11:

```powershell
npm run scenario -- 6
npm run scenario -- 8
$env:ACTUAL_WORKER_RESTART = "1"
npm run scenario -- 11
Remove-Item Env:ACTUAL_WORKER_RESTART
```

Scenario 6 uses synthetic candidates and generated PDFs; its report distinguishes total HTTP attempts, first-attempt failures, retry attempts, timeouts, final valid PDFs, attempt throughput, and successful-PDF throughput. Latency includes response-body reads. Scenario 8 submits 3,000 synthetic unreadable sheets and 100 readable control sheets by the normal sheet-upload API. Scenario 11 restarts the Compose `workers` service; BullMQ must then resume the interrupted rescoring job and persist only one current score per sheet.

Scaled-down load tests report total requests, success/failure counts, throughput, average latency, p95 and p99 latency:

```powershell
$env:LOAD_MODE="results"; $env:REQUESTS="200"; $env:CONCURRENCY="20"; npm run load
$env:LOAD_MODE="allocation"; $env:REQUESTS="100"; $env:CONCURRENCY="10"; npm run load
```

For a local build and unit-test verification:

```bash
npm run verify
```

## Workers

Scale a BullMQ worker independently:

```bash
docker compose up --scale workers=3
```

Stop or restart `api`, `workers`, `postgres`, `redis`, or `minio` independently with `docker compose stop/start`.
