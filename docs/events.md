# Events and queues

The current implementation uses BullMQ job payloads and signed Razorpay webhook envelopes. It does not wrap every message in a common event envelope; fields below describe the payloads actually sent.

## BullMQ queues

| Queue | Job and payload | Producer | Consumer | Retry and failure |
|---|---|---|---|---|
| `admit-cards` | `generate-admit-card`: `{ runId, candidateId, traceId }`; stable job ID derived from run and candidate | API | admit-card worker pool | Exponential backoff, 10 attempts; final failures update state and go to `admit-cards-dlq` |
| `rescoring` | `rescore-complete`: `{ traceId, keyVersion, normalisationVersion, marks: [{ sheetId, candidateId, raw, normalised, keyVersion }] }` | API | rescoring worker pool | Exponential backoff, 20 attempts; final failures go to `rescoring-dlq`; the worker logs the completed mark count |
| `sheet-ocr` | `extract-text`: `{ sheetId, objectKey, contentType }`; stable job ID per sheet | API | OCR worker pool | Exponential backoff, 3 attempts; final failures update sheet state and go to `sheet-ocr-dlq` |

Admit-card completion is recorded in PostgreSQL under a unique `(run_id, candidate_id)` key. Duplicate deliveries lock and reuse that row. A retry of the same stable job ID does not create another candidate record. The scenario runner simulates a failure after that transaction commits, then checks the retry and final run status.

## Implemented and planned events

These domain names are architectural vocabulary, not all emitted as broker messages today.

| Domain event | Producer | Current implementation |
|---|---|---|
| Payment capture | Razorpay webhook | HMAC-verified; provider event IDs are persisted for webhook deduplication |
| Admit-card completion | Admit-card worker | Logged after the persisted candidate generation completes |
| OCR extraction | OCR worker | Sheet status and extracted text are persisted; OCR remains manual review |
| Other events in the assignment | Various | Not yet implemented as independent versioned broker events |

Razorpay webhook event IDs and BullMQ stable job/entity IDs provide separate deduplication boundaries. The event-versioning scenario currently checks API payload compatibility; it does not demonstrate a full event-sourced system.
