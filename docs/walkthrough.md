# Three-Minute Submission Walkthrough

Use only a synthetic demo account and scenario-generated candidate records. Do not enter real candidate data, payment details, or provider credentials during the walkthrough.

1. **Architecture (0:00-0:30)** — Show `docker compose ps`, then explain React/Vite, Express/TypeScript, PostgreSQL, Redis/BullMQ, RustFS, and the admit-card/rescoring workers.
2. **Candidate and payment (0:30-0:50)** — Open the web app and show candidate registration/application; mention that payment callbacks are locally reproducible and no live Razorpay transaction is required.
3. **Allocation (0:50-1:10)** — Run `npm run scenario -- 2` and show deterministic, seat-safe allocation.
4. **Admit card (1:10-1:30)** — Run `npm run scenario -- 5`, then show the version advance and old-generation invalidation. The scenario checks verification-token status through the API; it does not scan the PDF's QR code.
5. **Answer-sheet processing (1:30-1:50)** — Run `npm run scenario -- 8` and report the recorded output: 3,100 processed, 3,000 unreadable/manual-review sheets, 100 readable sheets, 0 missing, 0 duplicates, and `failed: 3000`. Explain that `failed` is the OCR-failure status count, not missing uploads. The output counters conflict with the runner's current processed-count formula, so do not present this scenario as a confirmed pass until reconciled or rerun.
6. **Worker recovery (1:50-2:10)** — Run `npm run scenario -- 11` with `ACTUAL_WORKER_RESTART=1` and show the actual worker restart, job completion after two attempts, persisted score, and two history entries (initial insert plus retry upsert).
7. **Tests and load evidence (2:10-2:40)** — Run `npm run verify` and show the result/allocation load JSON plus Scenario 6: 40 valid PDFs, 116 HTTP attempts (including 76 retries), 79.59 HTTP attempts/s, average latency 47.22 ms, p95 146.23 ms, and p99 206.46 ms. Do not describe attempts/s as successful-download throughput.
8. **Submission close (2:40-3:00)** — State that no live Razorpay provider validation or public deployment was performed, offline attendance is incomplete, and there is no real SMS provider integration. Use only recorded evidence.
