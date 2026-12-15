# DECISIONS.md

_Last updated: 2026-12-15 — design phase (docs committed before any application code, as required by the brief)._

## Status summary

### What works
- Design (`DESIGN.md`), assumptions (`ASSUMPTIONS.md`), decisions (this file) and raw prompt log (`PROMPTS.md`)
  are written and committed **before any application code**, as the brief requires.
- No application code has been written yet at this commit.

### What partly works
- Nothing yet — implementation starts after this docs commit.

### What I did not do (yet, or by design)
- Not yet built: database schema/migrations, API endpoints, SSE stream, seed/sample replay, concurrency tests,
  load test, Docker Compose, run instructions in `README.md`.
- Explicitly out of scope per brief: production UI, login/auth, complete WMS, mobile app, cloud/Kubernetes.
- Out of scope by design: supervisor adjustment workflow for stale offline picks, multi-instance SSE fan-out,
  bin master-data management.

> This summary is updated in the same commit as every implementation increment so it always reflects the true
> state of the repository.

---

## ADR records

### ADR-001 — Runtime stack: Node.js + TypeScript + Fastify + PostgreSQL (Docker Compose)
- **Decision:** Build the API in TypeScript on Node.js 22 with Fastify, backed by PostgreSQL 16 running locally
  through Docker Compose with a named persistent volume.
- **Alternatives:** Python + FastAPI + PostgreSQL; Go + net/http + PostgreSQL; Node + SQLite (WAL, single writer).
- **Why:** Postgres gives row-level locks, MVCC snapshot reads, `CHECK` constraints and `ON CONFLICT` handling
  directly in the database — the three hard guarantees (no negative stock, race-safe picks, idempotency under
  concurrent duplicates) become mostly a matter of using the right single transaction. Fastify is lightweight
  and fast to write. Docker Compose makes the database reproducible and persistent for the evaluator.
- **Revisit if:** Docker/PostgreSQL cannot be run on the target machine or setup time eats the 90-minute
  budget → fall back to the SQLite WAL design (single-writer serialization, WAL readers) which preserves the
  same invariants.

### ADR-002 — Concurrency control: pessimistic row locks (`SELECT … FOR UPDATE`) under READ COMMITTED
- **Decision:** Every mutation locks the affected bin row(s) with `FOR UPDATE` inside the same short
  transaction that validates and updates stock. MOVE locks both bins in ascending `bin_code` order.
- **Alternatives:** Optimistic concurrency (version column + compare-and-swap retry loop); `SERIALIZABLE`
  isolation with application retries; in-memory/application-level mutex.
- **Why:** Pessimistic row locks are simple, deterministic and easy to reason about for the A-12 Pick 8 vs
  Pick 5 benchmark: the second picker simply waits for the first to commit and then sees the true remaining
  quantity. The critical section is a few indexed statements with no external I/O, so lock hold time is tiny.
  No retry storms like optimistic schemes, and no serialization-failure retry loop like SERIALIZABLE.
- **Revisit if:** lock waits or deadlock rates show up in load tests at 100–200 txn/s, or contention spreads
  beyond single-bin hotspots → consider optimistic versioning or finer-grained reservation.

### ADR-003 — Idempotency record lives in the ledger: `transactions.transaction_id` as PRIMARY KEY
- **Decision:** The first step of every mutation transaction inserts the ledger row keyed by
  `transaction_id` (`INSERT … ON CONFLICT (transaction_id) DO NOTHING RETURNING …`). The row stores the final
  HTTP status and response snapshot (`response_json`), which are replayed verbatim on any duplicate.
- **Alternatives:** Separate `idempotency_keys` table; Redis `SETNX` dedupe cache; check-then-insert in
  application code.
- **Why:** One write both claims the idempotency key and records the permanent audit entry, atomically with the
  stock change. A concurrent duplicate blocks on the unique index until the first transaction commits (then
  reads the stored result) or rolls back (then proceeds). Redis would add a second system that can disagree with
  the ledger; check-then-insert has a race window.
- **Revisit if:** the blocking behaviour of unique-index waits proves problematic in load tests, or the ledger
  has to be split from idempotency state for retention reasons.

### ADR-004 — Rejected business attempts are committed to the ledger
- **Decision:** Well-formed transactions that fail business validation (insufficient stock, batch conflict,
  product/batch mismatch, unknown bin) are committed with `status = REJECTED`, an `error_code`, and the
  response snapshot. No stock is changed.
- **Alternatives:** Roll back rejections entirely / log them elsewhere.
- **Why:** The auditor requires a permanent record of every attempt; replaying the same `transaction_id` must
  return the same deterministic rejection; and the stale-offline-pick conflict must remain visible in the
  history. It also lets the unique-key wait protocol work uniformly for success and rejection.
- **Revisit if:** the ledger grows with noisy invalid traffic → keep malformed-request (`400`) rejections
  unledgered (already assumed) and add rate limiting if ever needed.

### ADR-005 — Live updates via SSE, published after commit from in-memory subscribers
- **Decision:** `GET /stream/inventory` is a Server-Sent Events stream. Mutations publish their resulting bin
  snapshots after `COMMIT` to an in-memory subscriber set. MOVE emits two events (source and destination).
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
- **Why:** MVCC reads never block writers and are well under the 50 ms p95 target from a primary-key lookup.
  A cache would introduce a second source of truth that could serve stale or wrong counts (phantom stock), which
  the brief explicitly forbids. Correctness and simplicity win.
- **Revisit if:** load tests show the database cannot meet the read latency target → add a cache updated
  strictly after commit with the ledger `seq` as version, never as the source of truth.

### ADR-007 — Single API process; in-memory fan-out; best-effort SSE delivery
- **Decision:** One API instance with a bounded `pg` pool and in-memory SSE subscribers. Slow subscribers are
  dropped; no replay buffer; clients refresh via the snapshot endpoint after reconnect.
- **Alternatives:** Horizontal scaling with outbox/`LISTEN/NOTIFY`; per-client unbounded queues.
- **Why:** Fits the 90-minute vertical slice and the stated scale (50 handhelds, 100–200 txn/s). An unbounded
  queue or slow-client backpressure path could slow writers and violate the "dashboards must not lock pickers"
  requirement.
- **Revisit if:** high availability or multiple instances are required.

### ADR-008 — Process: docs-first commit order with prompt log kept from the start
- **Decision:** Write and commit `DESIGN.md`, `ASSUMPTIONS.md`, `DECISIONS.md`, `PROMPTS.md` (and a placeholder
  `README.md`) **before** any application code, then commit code in small increments.
- **Alternatives:** Code first and docs at the end.
- **Why:** Explicit requirement of the brief. It also forces the concurrency and idempotency design to be
  settled before coding.
- **Revisit if:** not applicable (process requirement).

---

## Where the AI was wrong and how I caught it

- **Design phase (this commit):** no AI-generated application code has been written or accepted yet, so there
  are no code-level AI errors to report here yet. This section will be updated in the same commit as each
  implementation increment, recording any incorrect or unsafe AI suggestion that was rejected or corrected,
  with how it was caught (reasoning, test failure, or review).
- **Risk flagged for review (from the planning conversation):** the concurrent-duplicate idempotency design
  relies on PostgreSQL unique-index insert blocking until the first transaction finishes. This must be proven
  with a real concurrent test (two identical `transaction_id`s fired at once), not assumed from documentation
  alone. If the test shows different behaviour, ADR-003 is revisited.
