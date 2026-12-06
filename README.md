# ParikshaHub

A runnable implementation of the Saptagiri State Recruitment Board examination platform, built around a React frontend, TypeScript API, PostgreSQL, Redis, BullMQ workers, and S3-compatible object storage.

## 1. Project overview

ParikshaHub supports examination workflows across candidate registration, application payments, admit-card generation, answer-sheet uploads, OCR processing, scoring, result publication, objections, and refunds.

### Technology stack

| Component | Technology |
|---|---|
| Frontend | React, TypeScript, Vite |
| Backend | Node.js, Express, TypeScript |
| Database | PostgreSQL |
| Queue and broker | Redis, BullMQ |
| Object storage | RustFS (S3-compatible) |
| OCR | Tesseract |
| Database access | `pg`, Drizzle ORM |
| Payments | Razorpay Standard Checkout |
| Testing | Vitest and scenario runner |
| Deployment environment | Docker Compose |

### Architecture

The platform separates API request handling from asynchronous background processing.

- The API handles authentication, candidate workflows, payments, admit-card requests, uploads, scoring requests, and result access.
- PostgreSQL stores application data and workflow state.
- Redis and BullMQ provide asynchronous job processing.
- Separate workers process admit-card generation, OCR extraction, and rescoring workflows.
- RustFS stores uploaded documents and generated files.
- The frontend communicates with the API through HTTP endpoints.

## 2. Repository structure

```text
parikshahub/
├── apps/
│   ├── api/
│   │   └── src/
│   └── web/
│       └── src/
├── docs/
│   ├── events.md
│   ├── openapi.yaml
│   ├── operations.md
│   ├── solution.md
│   └── walkthrough.md
├── migrations/
├── scripts/
│   ├── load-test.ts
│   └── scenario-runner.ts
├── tests/
├── Dockerfile.api
├── Dockerfile.web
├── docker-compose.yml
├── nginx.conf
├── package.json
└── README.md
```

## 3. Fresh setup

### Prerequisites

- Node.js and npm
- Docker Desktop or Docker Engine
- Docker Compose

### Install dependencies

```powershell
npm install
```

### Start the full platform

```powershell
docker compose up --build
```

Docker Compose starts the frontend, API, PostgreSQL, Redis, RustFS object storage, and background workers.

### Local application endpoints

| Service | URL |
|---|---|
| Candidate and administrator application | http://localhost:8080 |
| API | http://localhost:4000 |
| API health check | http://localhost:4000/health |
| Object-store console | http://localhost:9001 |

Compose binds host ports to loopback for local development.

### Environment configuration

For local overrides, copy `.env.example` to `.env`.

The default webhook secret and demo storage credentials are intended only for local scenario testing. Replace them before any deployment.

The local object-store defaults are:

```text
S3_ACCESS_KEY=pariksha-local
S3_SECRET_KEY=pariksha-local-secret
```

Set `S3_ACCESS_KEY` and `S3_SECRET_KEY` in the environment before starting Compose to override them.

Do not commit `.env` or production credentials.

## 4. Application workflows

### Authentication and accounts

On first use, open the application and create the initial administrator account.

The initial setup endpoint is disabled after the first administrator account is created.

Passwords must contain at least 12 characters.

The administrator can create controller, finance, department, scanning, and candidate accounts. Candidate users sign in with their own accounts and create profiles. The API assigns and links the candidate ID.

Candidate profile, application, objection, result, and admit-card requests are scoped to the linked candidate ID. Other privileged API actions require signed bearer tokens.

### Candidate applications and payments

Candidate application fees use Razorpay Standard Checkout.

Configure the following values in the ignored local `.env` file:

```text
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
RAZORPAY_APPLICATION_FEE_PAISE=
```

Use Razorpay test-mode credentials before attempting provider integration.

The fee is an integer in paise and must be at least 100. For example, `10000` represents ₹100.

Rebuild the API after changing payment configuration:

```powershell
docker compose up -d --build api web
```

Configure Razorpay webhooks for:

- `payment.captured`
- `refund.processed`
- `refund.failed`

Webhook endpoint:

```text
/api/payments/webhook
```

Razorpay must be able to reach the configured endpoint over the network. A localhost URL is not externally reachable.

Checkout signatures are verified by the API, and payment details are fetched from Razorpay before an application is marked paid. The previous unsigned `/api/payments/callback` endpoint returns `410 Gone`.

### Admit-card generation

Administrators and controllers can enter a candidate ID and select **Generate Admit Card**.

The frontend uses a stable run ID per candidate so repeating the action resumes the same generation run.

Candidate users can download completed PDFs from their console.

To populate the examination date, shift name and times, and examination-centre information, include `shiftDetails` and the centre's `name`, `address`, `city`, `state`, and `postalCode` fields in:

```text
POST /api/allocation/run
```

These values are stored with the allocation and copied into the generated card. Existing allocations without these details display an explicit "Not provided" value.

Generated cards include the application number, candidate photo when uploaded, and a QR code linked to the public generation-status check.

Set `PUBLIC_API_URL` to the externally reachable API origin before deployment. The local default is:

```text
http://localhost:4000
```

A reissue creates a new urgent run. The previous card remains valid until the replacement finishes.

A missing photo is visibly marked on the card and must be uploaded to meet the photo requirement.

### Objections and refunds

Accepted objections can be refunded by an administrator or finance user through:

```text
POST /api/objections/{id}/refund
```

The accepted decision must include an integer `refundAmount` in paise, with a minimum of 100. The amount cannot exceed the remaining captured application-fee balance.

Refund requests and idempotency keys are persisted so retrying after a network failure does not create a second refund.

Real provider refund testing requires Razorpay test credentials, a captured payment, an accepted objection with a valid refund amount, and a reachable configured webhook.

### Answer-sheet uploads and OCR

Candidate photos support JPEG, PNG, and WebP up to 5 MB.

Scanned answer sheets support JPEG, PNG, TIFF, WebP, and PDF up to 50 MB.

Uploaded objects are stored in the `parikshahub` bucket, and object keys are recorded in PostgreSQL.

The API and worker Docker image includes Tesseract with English language data.

Uploaded JPEG, PNG, TIFF, and WebP scans are queued for text extraction. OCR results can be retrieved through:

```text
GET /api/sheets/{sheetId}/ocr
```

This endpoint is available to administrator, controller, and scanning roles.

OCR results remain in manual review and are not automatically scored.

PDF processing and answer-bubble interpretation remain manual until the actual blank template, a filled sample, and the bubble/question layout are supplied and validated.

## 5. Database design

PostgreSQL stores the platform's application and operational state.

Database migrations are maintained in the `migrations/` directory and executed during API startup.

Drizzle integration is partial:

- Drizzle provides typed schemas.
- The rescoring worker uses Drizzle for its locked verification query.
- The existing PostgreSQL `PoolClient` is reused.
- Existing parameterized writes and migration execution remain with `pg`.

The entire database layer has not been migrated to Drizzle.

## 6. Running tests

### Unit tests

```powershell
npm test
```

### Full local verification

```powershell
npm run verify
```

This runs the configured test and build verification steps, including API and frontend TypeScript/build checks.

### Scenario runner

Start the full Docker Compose stack before running integration scenarios.

The scenario runner supports individual scenario execution:

```powershell
npm run scenario -- 1
npm run scenario -- 2
npm run scenario -- 3
npm run scenario -- 4
npm run scenario -- 5
npm run scenario -- 6
npm run scenario -- 7
npm run scenario -- 8
npm run scenario -- 9
npm run scenario -- 10
npm run scenario -- 11
npm run scenario -- 12
npm run scenario -- 13
npm run scenario -- 14
npm run scenario -- 15
npm run scenario -- 16
npm run scenario -- 17
npm run scenario -- 18
npm run scenario -- 19
```

Run scenarios individually so failures can be identified and investigated.

Some administrator scenarios require credentials from the initial setup:

```powershell
$env:ADMIN_USERNAME = "your-admin-username"
$env:ADMIN_PASSWORD = "your-admin-password"
npm run scenario -- 12
```

Use the actual administrator credentials created locally. Do not put real credentials in the repository.

### Scenario notes

**Scenario 1 — Payment capture**

Creates a temporary local applicant/payment order and sends two signed capture events with different event IDs. It checks duplicate-event handling and cleans up its test rows.

**Scenario 4 — Admit-card retry**

Creates a temporary controller account, generates a persisted admit-card batch, injects a post-commit worker failure, and checks that queue retry completes without duplicate or missing candidate records.

**Scenario 6 — Admit-card load and retry**

Uses synthetic candidates and generated PDFs. Its report distinguishes total HTTP attempts, first-attempt failures, retry attempts, timeouts, final valid PDFs, attempt throughput, and successful-PDF throughput. Latency includes response-body reads.

**Scenario 8 — Bulk answer-sheet upload**

Submits 3,000 synthetic unreadable sheets and 100 readable control sheets through the normal sheet-upload API.

**Scenario 9 — Authorization checks**

Checks unauthenticated refund, notification-reconciliation, and reviewer-alert-acknowledgement requests. It does not initiate a real refund.

**Scenario 11 — Worker restart**

Can restart the Compose `workers` service to check whether BullMQ resumes an interrupted rescoring job.

Enable the actual worker restart option:

```powershell
$env:ACTUAL_WORKER_RESTART = "1"
npm run scenario -- 11
Remove-Item Env:ACTUAL_WORKER_RESTART
```

BullMQ must then resume the interrupted job and persist the expected current score.

**Scenario 12 — Result read model**

Requires administrator credentials. A separate runtime test with workers stopped is needed to establish read-model availability independently of the scoring workers.

**Scenario 13 — Notifications**

The implementation does not include a real external SMS provider.

**Scenario 15 — Attendance**

Offline attendance functionality remains incomplete.

**Scenario 16 — Corrupt-sheet handling**

Uses synthetic corruption flags; it does not establish handling of every real-world damaged scan.

**Scenario 19 — Object storage**

Requires the S3-compatible object store.

Other scenarios should be interpreted according to their actual implementation and test output. A scenario script existing in the repository does not by itself establish that the scenario passes.

Scenario 1 requires the same `RAZORPAY_WEBHOOK_SECRET` in the shell running the scenario if the local webhook secret has been overridden.

## 7. Load testing

The load-test script supports results and allocation modes.

### Results mode

```powershell
$env:LOAD_MODE = "results"
$env:REQUESTS = "200"
$env:CONCURRENCY = "20"
npm run load
```

### Allocation mode

```powershell
$env:LOAD_MODE = "allocation"
$env:REQUESTS = "100"
$env:CONCURRENCY = "10"
npm run load
```

The report includes total requests, success and failure counts, throughput, average latency, p95 latency, and p99 latency.

Optional environment variables:

```text
BASE_URL
DATABASE_URL
REDIS_URL
REQUESTS
CONCURRENCY
```

These can be used to override the default local configuration.

Load-test results depend on the machine, Docker resources, database state, and test configuration. Treat recorded measurements as environment-specific rather than production capacity guarantees.

## 8. Worker operations

Scale BullMQ workers independently:

```powershell
docker compose up --scale workers=3
```

Individual services can be stopped or restarted:

```powershell
docker compose stop api
docker compose start api
```

The same commands can be used with `workers`, `postgres`, `redis`, and `minio`.

## 9. Documentation

Additional project documentation:

- [Solution design and requirements](docs/solution.md)
- [Event architecture](docs/events.md)
- [API specification](docs/openapi.yaml)
- [Operations and capacity notes](docs/operations.md)
- [Project walkthrough](docs/walkthrough.md)

## 10. Known limitations

The following limitations are documented rather than represented as completed functionality:

- The full database layer has not been migrated to Drizzle.
- OCR extracts text but does not interpret answer bubbles or automatically score scanned sheets.
- PDF answer-sheet OCR and bubble interpretation require validated examination templates and samples.
- A real SMS provider is not integrated.
- Offline attendance remains incomplete.
- Synthetic corruption tests do not establish support for every damaged image.
- Real payment and refund provider flows require valid Razorpay test configuration and reachable webhooks.
- Worker-independent result-read availability requires its dedicated runtime verification.

## 11. Security and deployment notes

The repository is configured for local development and evaluation.

Before any production deployment:

- Replace all local demo credentials and secrets.
- Configure externally reachable API and webhook URLs.
- Use production-grade secret management.
- Configure HTTPS and appropriate network restrictions.
- Review storage access policies and database permissions.
- Configure monitoring, logging, backups, and recovery procedures.
- Validate payment and refund workflows using the provider's test environment before production use.

A public deployment is not included as part of the local evaluation setup.
