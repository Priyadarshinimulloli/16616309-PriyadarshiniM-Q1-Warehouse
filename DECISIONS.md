# DECISIONS.md

_Last updated: 2026-12-15 — final (implementation, tests and load verification complete)._

## Status summary

### What works
- **All required endpoints** (plus `GET /health`): `POST /inventory/receive`, `POST /inventory/pick`,
  `POST /inventory/move`, `GET /inventory/{bin}`, `GET /transactions/{bin}`, `GET /stream/inventory` (SSE).
- **Idempotency**: sequential retries and simultaneous duplicate `transaction_id`s apply stock once and return
  the stored HTTP status + byte-identical body with header `Idempotent-Replayed: true`. Same id with a different
  business payload → `409 IDEMPOTENCY_MISMATCH`.
- **Concurrency**: Pick 8 vs Pick 5 on A-12 = 10 units yields exactly one `200` and one
  `409 INSUFFICIENT_STOCK`; stock never goes negative (`CHECK (quantity >= 0)` backstop + row locks).
- **Batch isolation**: a bin never mixes two product/batch pairs; it can be reused only after reaching 0.
- **Immutable ledger**: every well-formed attempt is appended (success and rejection); a database trigger blocks
  DELETE and any UPDATE except finalizing a `PENDING` row inside its own transaction.
- **Live updates**: SSE pushes inventory changes after COMMIT (a MOVE emits two events); replays and rejected
  attempts emit nothing; heartbeat comments keep connections alive; slow clients are dropped.
- **Automated tests**: `npm test` → 12/12 passing (sample stream, concurrent pick race, 5× simultaneous duplicate
  retries, idempotency mismatch, validation errors, unknown bins, batch isolation/reuse, move rejection paths,
  DB-level ledger immutability, SSE stream behaviour).
- **Load test**: `npm run load` → PASS. 50 concurrent workers, ~150 req/s for 10 s on the local dev machine:
  writes p95 30.5 ms (<100), inventory reads p95 8.3 ms (<50), ledger reads p95 12.5 ms (<100), SSE delivery
  p95 22.0 ms (<1000), 0 HTTP errors/timeouts, 38/38 SSE probes delivered. Numbers vary per run.
- **Demo**: `npm run demo` replays the brief's sample stream (including duplicate TXN-103 and simultaneous
  TXN-104 vs TXN-105) against a running server and prints snapshots + the A-12 ledger.
- **Runtime**: `docker compose up -d db` starts PostgreSQL 16 with a persistent volume and auto-applies schema
  and seed; `npm run build && npm start` runs the API on port 3000.

### What partly works
- **Move atomicity** relies on a single PostgreSQL transaction (debit + credit + ledger finalization commit or
  roll back together). Rejection paths are tested to leave both bins untouched; a crash/fault-injection test that
  kills the connection mid-commit was **not** written.
- **SSE delivery** is best-effort at-most-once from a single in-process bus. Slow-client dropping (1 MiB unsent
  threshold) is implemented but not exercised by an automated test; reconnect recovery is "fetch a fresh snapshot"
  (no replay buffer).
- **Load test** is a 10-second local run against Docker Desktop PostgreSQL. It shows the targets are met in this
  environment; it is not a capacity plan for production hardware, and p95 values move between runs.

### What I did not do
- Out of scope per brief: production UI, login/auth, complete WMS, mobile app, cloud/Kubernetes deployment.
- No supervisor reconciliation/adjustment workflow for stale offline picks (documented assumption D4).
- No bin master-data CRUD API (bins are seeded via SQL).
- No multi-instance scaling (`LISTEN/NOTIFY` or transactional outbox) — design is a single API process.
- No auth, rate limiting, metrics/tracing beyond `/health` and server logs.
- The final typed reflection document is written separately by me, in my own words, as required.

---

## ADR records

### ADR-001 — Runtime stack: Node.js + TypeScript + Fastify + PostgreSQL (Docker Compose)
- **Decision:** Build the API in TypeScript on Node.js 22 with Fastify, backed by PostgreSQL 16 running locally
  through Docker Compose with a named persistent volume.
- **Alternatives:** Python + FastAPI + PostgreSQL; Go + net/http + PostgreSQL; Node + SQLite (WAL, single writer).
- **Why:** Postgres gives row-level locks, MVCC snapshot reads, `CHECK` constraints and `ON CONFLICT` handling
  directly in the database — the hard guarantees (no negative stock, race-safe picks, idempotency under
  concurrent duplicates) become mostly a matter of using the right single transaction. Fastify is lightweight
  and fast to write. Docker Compose makes the database reproducible and persistent for the evaluator.
- **Revisit if:** Docker/PostgreSQL cannot be run on the target machine → fall back to the SQLite WAL design
  (single-writer serialization, WAL readers), which preserves the same invariants.

### ADR-002 — Concurrency control: pessimistic row locks (`SELECT … FOR UPDATE`) under READ COMMITTED
- **Decision:** Every mutation locks the affected bin row(s) with `FOR UPDATE` inside the same short
  transaction that validates and updates stock. MOVE locks both bins in ascending `bin_code` order.
- **Alternatives:** Optimistic concurrency (version column + compare-and-swap retry loop); `SERIALIZABLE`
  isolation with application retries; in-memory/application-level mutex.
- **Why:** Pessimistic row locks are simple, deterministic and easy to reason about for the A-12 benchmark: the
  second picker waits for the first to commit and then sees the true remaining quantity. The critical section is
  a few indexed statements with no external I/O, so lock hold time is tiny. No retry storms like optimistic
  schemes, and no serialization-failure retry loop like SERIALIZABLE.
- **Revisit if:** lock waits or deadlock rates show up in load tests at 100–200 txn/s, or contention spreads
  beyond single-bin hotspots → consider optimistic versioning or finer-grained reservation.

### ADR-003 — Idempotency record lives in the ledger: `transactions.transaction_id` as PRIMARY KEY
- **Decision:** The first step of every mutation transaction inserts the ledger row keyed by
  `transaction_id` (`INSERT … ON CONFLICT (transaction_id) DO NOTHING RETURNING …`) as `PENDING`. After the
  business outcome is known, the same transaction finalizes it (`SUCCESS`/`REJECTED`, `http_status`,
  `error_code`, `response_json`) before COMMIT. Duplicates replay the stored response.
- **Alternatives:** Separate `idempotency_keys` table; Redis `SETNX` dedupe cache; check-then-insert in
  application code.
- **Why:** One write both claims the idempotency key and records the permanent audit entry, atomically with the
  stock change. A concurrent duplicate blocks on the unique index until the first transaction commits (then reads
  the stored result) or rolls back (then proceeds). Redis would add a second system that can disagree with the
  ledger; check-then-insert has a race window.
- **Revisit if:** the blocking behaviour of unique-index waits proves problematic in load tests, or the ledger
  has to be split from idempotency state for retention reasons.

### ADR-004 — Rejected business attempts are committed to the ledger
- **Decision:** Well-formed transactions that fail business validation (insufficient stock, batch conflict,
  product/batch mismatch, unknown bin) are committed with `status = REJECTED`, an `error_code`, and the
  response snapshot. No stock is changed.
- **Alternatives:** Roll back rejections entirely / log them elsewhere.
- **Why:** The auditor requires a permanent record of every attempt; replaying the same `transaction_id` must
  return the same deterministic rejection; and the stale-offline-pick conflict must remain visible in history.
  It also lets the unique-key wait protocol work uniformly for success and rejection.
- **Revisit if:** the ledger grows with noisy invalid traffic → malformed-request (`400`) rejections are already
  not ledgered; add rate limiting if ever needed.

### ADR-005 — Live updates via SSE, published after commit from in-memory subscribers
- **Decision:** `GET /stream/inventory` is a Server-Sent Events stream. Mutations publish their resulting bin
  snapshots after `COMMIT` to an in-memory subscriber set. MOVE emits two events (source and destination). Events
  use `event: inventory.updated` with a JSON `data:` payload; comments are used for the initial handshake and
  heartbeats.
- **Alternatives:** WebSocket (bidirectional, more moving parts); client polling; Postgres `LISTEN/NOTIFY`;
  transactional outbox table.
- **Why:** Updates are one-way (server → supervisor dashboard) and SSE needs no extra dependency, works with
  plain HTTP, and the brief explicitly allows SSE or WS. Publishing after commit guarantees subscribers never
  see uncommitted state and keeps stream I/O outside database transactions and locks.
- **Revisit if:** multiple API instances are needed (then use `LISTEN/NOTIFY` or an outbox) or clients require
  guaranteed replay after reconnect.

### ADR-006 — Reads served directly from PostgreSQL snapshots; no cache, no locks
- **Decision:** `GET /inventory/{bin}` and `GET /transactions/{bin}` are plain indexed `SELECT`s with no
  application-level cache and no locks.
- **Alternatives:** In-memory cache of bin state; materialized dashboard views; read replicas.
- **Why:** MVCC reads never block writers and are well under the 50 ms p95 target (measured 8.3 ms p95 under
  load). A cache would introduce a second source of truth that could serve stale or wrong counts (phantom
  stock), which the brief explicitly forbids.
- **Revisit if:** load tests show the database cannot meet the read latency target → add a cache updated
  strictly after commit with the ledger `seq` as version, never as the source of truth.

### ADR-007 — Single API process; in-memory fan-out; best-effort SSE delivery
- **Decision:** One API instance with a bounded `pg` pool (max 20) and in-memory SSE subscribers. Slow
  subscribers are dropped above 1 MiB of unsent data; no replay buffer; clients refresh via the snapshot endpoint
  after reconnect.
- **Alternatives:** Horizontal scaling with outbox/`LISTEN/NOTIFY`; per-client unbounded queues.
- **Why:** Fits the 90-minute vertical slice and the stated scale (50 handhelds, 100–200 txn/s). An unbounded
  queue could slow writers and violate "dashboards must not lock pickers".
- **Revisit if:** high availability or multiple instances are required.

### ADR-008 — Process: docs-first commit order with prompt log kept from the start
- **Decision:** Write and commit `DESIGN.md`, `ASSUMPTIONS.md`, `DECISIONS.md`, `PROMPTS.md` (and a placeholder
  `README.md`) **before** any application code, then commit code in small increments.
- **Alternatives:** Code first and docs at the end.
- **Why:** Explicit requirement of the brief; it also forces the concurrency and idempotency design to be settled
  before coding.
- **Revisit if:** not applicable (process requirement).

### ADR-009 — Database-level ledger immutability; response snapshot stored as `json`
- **Decision:** A `BEFORE UPDATE OR DELETE` trigger rejects DELETE outright and allows only the
  `PENDING → SUCCESS/REJECTED` finalization update without changing any business field. `response_json` uses
  PostgreSQL `json` (not `jsonb`) and `http_status` stores the original status so replays are exact.
- **Alternatives:** Rely on application discipline only; store responses in `jsonb`.
- **Why:** "Never overwrite history" should hold even if a future code change has a bug. `jsonb` canonicalizes
  key order, which made replayed bodies differ in byte order from the original response (caught by the
  concurrent-duplicate test); `json` preserves the exact text. `http_status` lets a replay of a rejected
  transaction return the same status code, not just the same body.
- **Revisit if:** ledger storage size becomes a concern (jsonb compression) or a separate archive store is added.

### ADR-010 — `client_ts` excluded from duplicate payload matching
- **Decision:** Matching an existing `transaction_id` compares operation, bins, product, batch, quantity,
  operator and order id — not `client_ts`.
- **Alternatives:** Require the whole body including the timestamp to be identical.
- **Why:** The brief's own TXN-103 retry carries `09:10:04` vs the original `09:10:00`: a device retry after a
  lost response is a new send with a fresh clock reading. `client_ts` is audit metadata only (assumption E1);
  authoritative ordering uses the server timestamp and ledger `seq`. The first request's `client_ts` is kept.
- **Revisit if:** an audit requirement needs the original device send time kept distinct from retry times.

### ADR-011 — Ledger bin codes are plain text with no foreign key to `bins`
- **Decision:** `transactions.from_bin` / `to_bin` have no FK constraint to `bins(bin_code)`.
- **Alternatives:** Keep FK constraints and validate bin existence before claiming the ledger row.
- **Why:** A rejected receive/move for an unknown bin must still be recorded as a `REJECTED` ledger row
  (assumption B3/C1). With an FK, the claim insert itself failed with a 500 instead of returning
  `404 BIN_NOT_FOUND` (caught by validation). Bin existence is checked under the row lock for the actual stock
  operations; the ledger keeps the historical bin code even if master data changes later.
- **Revisit if:** bin master data becomes mutable/deletable and referential integrity of history matters.

### ADR-012 — Load generator spreads worker phases instead of firing in lockstep
- **Decision:** `tests/load.mjs` gives each of the 50 workers a random starting phase across the pacing interval
  (interval = concurrency / target rate) so requests arrive spread out at ~150 req/s.
- **Alternatives:** Start all workers on the same tick (synchronized bursts every interval).
- **Why:** The first version did the latter and reported FAIL (write p95 103.1 ms, inventory read p95 50.0 ms),
  while a sequential diagnostic showed the API itself was fast (write ~8 ms, read ~2 ms). Independent handhelds
  do not act in lockstep; the synchronization created artificial queueing at the pool and skewed results.
- **Revisit if:** worst-case synchronized burst behavior needs its own separate stress scenario.

---

## Where the AI was wrong and how I caught it

1. **Foreign keys on ledger bin columns broke unknown-bin rejection.**
   The AI's schema and claim insert used `REFERENCES bins(bin_code)` on `transactions.from_bin/to_bin`. Sending a
   well-formed receive to bin `Z-99` returned `500 INTERNAL_ERROR` (FK violation on the claim insert) instead of
   the intended `404 BIN_NOT_FOUND` + ledgered rejection. **Caught by** the Step 3 validation script and server
   error log. **Fixed** by removing the FKs (ADR-011) and covered by an automated test.
2. **`jsonb` response storage broke byte-identical replay.**
   The AI stored the acknowledgement in a `jsonb` column. The concurrent-duplicate test failed because the
   replayed body had the same values but a different key order (`JSON.stringify` comparison). **Caught by** the
   validation script comparing original and replayed responses. **Fixed** by storing `response_json` as `json`
   and adding `http_status` so replays return the original status too (ADR-009).
3. **Wrong test payload for an idempotent retry.**
   In the first SSE test, the AI retried `TXN-1002` (a MOVE) as a PICK with the same id; the API correctly
   answered `409 IDEMPOTENCY_MISMATCH` and the test failed. **Caught by** the failing Vitest run. **Fixed** by
   retrying the exact MOVE payload. The API behaviour was right; the test was wrong.
4. **Load-test generator produced misleading latency.**
   The AI's first `tests/load.mjs` started all 50 workers on the same tick, creating synchronized bursts; it
   reported write p95 103.1 ms and inventory read p95 50.0 ms (FAIL). **Caught by** a sequential diagnostic
   (pg `SELECT 1` ~0.6 ms, HTTP read ~2 ms, HTTP write ~8 ms) showing the API was not the bottleneck.
   **Fixed** by randomizing each worker's starting phase (ADR-012); the rerun passed all targets with 3–5× margin.
5. **Minor TypeScript friction:** Fastify 5 typed the error handler argument as `unknown`; fixed by typing it as
   `FastifyError`. Caught immediately by `tsc --noEmit`.
