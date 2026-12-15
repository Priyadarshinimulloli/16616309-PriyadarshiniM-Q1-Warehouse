# DESIGN.md — Resilient Warehouse Material Flow Engine

## 1. Problem and goals

Handheld scanners in a warehouse **Receive**, **Move**, and **Pick** material over unreliable Wi-Fi.
The engine must keep digital inventory equal to physical inventory even when requests are retried, arrive
concurrently, or arrive late from offline scanners.

**In scope**
- Three mutation APIs (`receive`, `pick`, `move`), two read APIs (`GET /inventory/{bin}`, `GET /transactions/{bin}`),
  and one live update stream (`GET /stream/inventory`).
- Local, persistent database. Full audit ledger. Concurrency-safe inventory.

**Out of scope (explicitly excluded by the brief):** UI, login/auth, mobile app, complete WMS, cloud/Kubernetes.

**Non-negotiable invariants**
1. A `transaction_id` is applied **at most once**, even when two identical requests arrive concurrently.
2. Stock never goes negative.
3. A bin holds only one `(product_id, batch_id)` at a time; an empty bin may be reused by a new batch.
4. Every attempt (success or rejection) is appended to an immutable ledger; history is never updated or deleted.
5. Correctness is never traded for latency.

## 2. Stack

| Layer | Choice |
|---|---|
| Runtime | Node.js 22 + TypeScript |
| HTTP server | Fastify |
| Database | PostgreSQL 16 (local, via Docker Compose; named volume for persistence) |
| DB access | `pg` connection pool, hand-written SQL, explicit transactions |
| Live updates | Server-Sent Events (SSE) |
| Tests | Vitest (`npm test`), load/SSE latency script (`npm run load`), sample replay script (`npm run demo`) |

PostgreSQL is chosen because it provides the guarantees we need directly in the database: row-level locks
(`SELECT … FOR UPDATE`), MVCC snapshot reads that never block writers, `CHECK` constraints, and unique-index
conflict handling (`ON CONFLICT`). The whole design is a single API process against one database.

## 3. Architecture

```
   Handhelds / test scripts (50 concurrent, retries, offline replays)
                         │  HTTP JSON  (transaction_id as idempotency key)
                         ▼
        ┌─────────────────────────────────────────────────┐
        │  API server (single process, pg connection pool) │
        │                                                   │
        │  Mutation path (receive / pick / move)            │
        │    1. validate request shape                      │
        │    2. BEGIN                                       │
        │    3. INSERT ledger row keyed by transaction_id   │
        │    4. SELECT … FOR UPDATE on bin row(s)           │
        │    5. check invariants, update quantity           │
        │    6. finalize row status (SUCCESS | REJECTED)    │
        │    7. COMMIT                                      │
        │    8. publish event (outside the transaction)     │
        │                                                   │
        │  Read path: plain SELECT, no locks (MVCC snapshot)│
        │  Stream path: in-memory subscriber set → SSE      │
        └───────────────────────┬───────────────────────────┘
                                ▼
              PostgreSQL 16 (persistent Docker volume)
                bins          — current state, one row per bin
                transactions  — append-only ledger + idempotency record
```

Key property: **the idempotency record and the stock change commit atomically**. There is no separate cache or
dedupe store that could disagree with the ledger.

## 4. Data model

```sql
CREATE TABLE bins (
  bin_code    text PRIMARY KEY,                 -- e.g. 'A-12'
  plant       text NOT NULL,
  warehouse   text NOT NULL,
  zone        text NOT NULL,
  product_id  text,                             -- NULL only when quantity = 0
  batch_id    text,                             -- NULL only when quantity = 0
  quantity    bigint NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((product_id IS NULL) = (batch_id IS NULL)),
  CHECK ((quantity = 0) = (product_id IS NULL))
);

CREATE TABLE transactions (
  seq            bigserial UNIQUE,              -- authoritative ledger order
  transaction_id text PRIMARY KEY,              -- idempotency key, client generated
  operation      text NOT NULL CHECK (operation IN ('RECEIVE','MOVE','PICK')),
  product_id     text NOT NULL,
  batch_id       text NOT NULL,
  from_bin       text,                           -- PICK, MOVE source (no FK: rejected unknown-bin attempts are kept)
  to_bin         text,                           -- RECEIVE, MOVE destination
  quantity       bigint NOT NULL CHECK (quantity > 0),
  operator_id    text NOT NULL,
  order_id       text,
  client_ts      timestamptz,
  server_ts      timestamptz NOT NULL DEFAULT now(),
  status         text NOT NULL CHECK (status IN ('PENDING','SUCCESS','REJECTED')),
  http_status    smallint,                       -- replay returns the original HTTP status
  error_code     text,
  response_json  json NOT NULL                  -- exact acknowledgement (key order preserved) replayed on retry
);

CREATE INDEX transactions_from_bin_idx ON transactions (from_bin, seq);
CREATE INDEX transactions_to_bin_idx   ON transactions (to_bin, seq);
```

Examples: RECEIVE sets `to_bin = bin`; PICK sets `from_bin = bin`; MOVE sets both. A bin row with
`quantity = 0` has no product/batch identity, which is how an empty bin becomes reusable by a new batch.

A ledger row is claimed as `PENDING`, finalized to `SUCCESS` or `REJECTED` inside the same transaction,
and never touched again. A database trigger enforces this: `DELETE` is always rejected and the only
permitted `UPDATE` is `PENDING -> SUCCESS/REJECTED` without changing any business field.

## 5. Mutation flow and idempotency

All three mutations use the same transaction skeleton:

1. **Validate shape** (400 with no ledger row if malformed — invalid requests are not warehouse transactions).
2. **BEGIN** (READ COMMITTED).
3. **Claim the `transaction_id`:** `INSERT INTO transactions (transaction_id, …) VALUES (…) ON CONFLICT
   (transaction_id) DO NOTHING RETURNING transaction_id`.
   - **Concurrent duplicate:** PostgreSQL makes the second insert wait on the first transaction's outcome.
     - First commits → the insert affects 0 rows. The duplicate reads the committed row and returns its stored
       `status`, `error_code` and `response_json` **verbatim** — same acknowledgement, no second stock change.
     - First rolls back → the duplicate's insert succeeds and it executes normally.
   - **Semantic conflict:** same `transaction_id` but different operation/bin/product/batch/quantity/operator →
     `409 IDEMPOTENCY_MISMATCH`, original row untouched.
4. **Lock the bin row(s)** with `SELECT … FOR UPDATE`.
5. **Check invariants and apply:**
   - **RECEIVE** — bin must exist. If occupied: same product+batch → add quantity; different → reject.
     If empty: set product+batch, set quantity.
   - **PICK** — bin must exist. Product+batch must match the bin's identity and `quantity >= requested`, else reject.
     On success subtract; if the result is 0, clear product+batch so the bin is reusable.
   - **MOVE** — source and destination must exist and differ. Lock both rows in ascending `bin_code` order to
     prevent deadlocks. Source must hold the stated product+batch with enough quantity; destination must be empty
     or hold the same product+batch. Debit source, credit destination; clear source identity if it reaches 0.
     Any failure rejects the whole move — no partial debit/credit.
6. **Finalize:** for success or business rejection, write final `status`, `error_code`, `response_json` on the
   (not yet committed) row. Validation/business rejections are **committed as `REJECTED` ledger entries** so the
   history is complete and retries replay the same rejection.
7. **COMMIT** (or `ROLLBACK` on unexpected error — nothing is left behind).
8. **Publish** the resulting inventory change(s) to stream subscribers.

**Why this solves the benchmark:** with A-12 holding 10 units, Pick 8 and Pick 5 both try to insert distinct
`transaction_id`s and then serialize on A-12's row lock. The first commits (leaving 2 or 5 units). The second
then sees insufficient stock and is cleanly rejected with `409 INSUFFICIENT_STOCK`. Exactly one success.
The `CHECK (quantity >= 0)` constraint is a database-level backstop that no code path can bypass.

**Offline conflict:** a queued pick that arrives after another operator emptied the bin is rejected with
`REJECTED / INSUFFICIENT_STOCK` in the ledger; stock stays at 0. Resolving the physical discrepancy is a
supervisor action and outside this slice.

## 6. Reads and live updates

- **`GET /inventory/{bin}`** — primary-key lookup. Returns the bin's row plus `server_ts`/version. Takes no
  locks; MVCC gives a consistent snapshot, so writers are never blocked and reads stay far below the 50 ms target.
- **`GET /transactions/{bin}`** — `WHERE from_bin = $1 OR to_bin = $1 ORDER BY seq` using the two indexes.
  Returns the full immutable ledger for that bin, including rejected attempts.
- **`GET /stream/inventory`** — SSE (`Content-Type: text/event-stream`). On every committed mutation the server
  pushes `{seq, transaction_id, operation, bin, product_id, batch_id, quantity, status, server_ts}`
  (a MOVE emits one event for the source bin and one for the destination bin). Events are published **after**
  COMMIT only, from an in-memory subscriber set, so stream I/O never runs inside a database transaction.
  A heartbeat comment is sent periodically; slow subscribers are dropped rather than buffered unboundedly.
  A supervisor fetches one snapshot with `GET /inventory/{bin}` and then applies stream events, giving
  sub-second updates without polling.

## 7. API surface and status codes

| Method & path | Success | Errors |
|---|---|---|
| `POST /inventory/receive` | `200` + bin snapshot | `400` validation, `404 BIN_NOT_FOUND`, `409 BATCH_CONFLICT`, `409 IDEMPOTENCY_MISMATCH` |
| `POST /inventory/pick` | `200` + bin snapshot | `400`, `404 BIN_NOT_FOUND`, `409 INSUFFICIENT_STOCK`, `409 PRODUCT_BATCH_MISMATCH`, `409 IDEMPOTENCY_MISMATCH` |
| `POST /inventory/move` | `200` + source & destination snapshots | `400`, `404 BIN_NOT_FOUND`, `409 INSUFFICIENT_STOCK`, `409 PRODUCT_BATCH_MISMATCH`, `409 BATCH_CONFLICT`, `409 IDEMPOTENCY_MISMATCH` |
| `GET /inventory/{bin}` | `200` + snapshot | `404 BIN_NOT_FOUND` |
| `GET /transactions/{bin}` | `200` + ordered ledger array | `404 BIN_NOT_FOUND` |
| `GET /stream/inventory` | `200 text/event-stream` | — |

A replayed `transaction_id` returns the original HTTP status and body plus a header such as
`Idempotent-Replayed: true`.

## 8. Reliability and performance

- **Atomicity:** one database transaction per mutation; a crash before COMMIT changes nothing, a lost response
  after COMMIT is healed by the client's retry replaying the stored acknowledgement.
- **Persistence:** PostgreSQL data lives in a Docker named volume, so data survives restarts.
- **Lock discipline:** transactions touch only one bin row (two for MOVE, in sorted order), hold locks for the
  duration of a few indexed statements with no external calls or I/O, then commit.
- **Indexes:** primary keys on `bins.bin_code` and `transactions.transaction_id`; `(from_bin, seq)` and
  `(to_bin, seq)` for ledger queries.
- **Pooling:** a bounded `pg` pool shared by HTTP handlers.
- **Verification results (local machine, Docker Desktop PostgreSQL):** `npm test` → 12/12 tests (sample replay,
  concurrent duplicate `transaction_id`s, Pick 8 vs Pick 5 race, batch isolation, move rejections, ledger
  immutability, SSE events). `npm run load` → 50 concurrent workers at ~150 req/s for 10 s: writes p95 30.5 ms
  (target <100), inventory reads p95 8.3 ms (<50), ledger reads p95 12.5 ms (<100), SSE delivery p95 22.0 ms
  (<1000), 0 HTTP errors, 38/38 SSE probes delivered. Exact numbers vary per run and machine.
- **Priority:** if any performance target conflicts with an invariant, the invariant wins; the constraints stay
  in the database regardless.

## 9. Deliberate limits of the 90-minute vertical slice

- Single API instance (in-memory SSE fan-out). Horizontal scaling would need `LISTEN/NOTIFY` or an outbox table.
- SSE delivery is best-effort at-most-once; reconnecting clients refresh via the snapshot endpoint.
- Bins are pre-registered (seeded hierarchy); bin master-data management is out of scope.
- No authentication; `operator_id` is recorded as supplied.
