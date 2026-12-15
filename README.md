# Resilient Warehouse Material Flow Engine

Backend engine for warehouse handheld scanners that **Receive**, **Move**, and **Pick** material over unreliable
shop-floor Wi-Fi. Built for correctness under concurrency, retries and late offline submissions, with an immutable
audit ledger, fast lock-free reads, and live supervisor updates over Server-Sent Events (SSE).

- `POST /inventory/receive`, `/pick`, `/move` — idempotent, row-locked, ledgered mutations
- `GET /inventory/{bin}` — current bin snapshot (no locks)
- `GET /transactions/{bin}` — full immutable ledger for a bin
- `GET /stream/inventory` — live inventory updates via SSE (< 1 s)
- Extra: `GET /health`

See [`DESIGN.md`](DESIGN.md) for architecture and [`ASSUMPTIONS.md`](ASSUMPTIONS.md) for interpretations,
[`DECISIONS.md`](DECISIONS.md) for status/ADRs, and [`PROMPTS.md`](PROMPTS.md) for the raw AI prompt log.

## Stack

- Node.js 22+, TypeScript, Fastify 5
- PostgreSQL 16 via Docker Compose (named persistent volume `warehouse_pgdata`)
- SSE for real-time updates
- Vitest for tests; dependency-free Node scripts for load test and sample replay

## Prerequisites

- Node.js 22+ and npm
- Docker Desktop (or Docker Engine + Compose v2), running — used only for local PostgreSQL
- Ports: `3000` (API, override with `PORT`) and `5432` (PostgreSQL, mapped by `docker-compose.yml`)

## Quick start (exact steps)

From PowerShell in the project root (`D:\warehouse`):

```powershell
npm install
docker compose up -d db
docker compose ps          # wait until warehouse-db shows (healthy)
npm run build
npm start                  # -> Warehouse API listening on http://localhost:3000
```

- On the **first** DB start, PostgreSQL automatically runs `db/init/001_schema.sql` (tables, constraints,
  immutability trigger) and `db/init/002_seed.sql` (8 empty bins: `A-12, A-13, A-14, B-05, B-06, B-07, C-01, C-02`).
- Leave the API running in that terminal. Open a **second terminal** for the commands below.
- Check it is up: `Invoke-RestMethod http://localhost:3000/health` → `status: ok`, `database: up`.
- For development with auto-reload instead of `npm start`: `npm run dev` (runs `tsx watch src/server.ts`).

### Configuration (optional)

Defaults work with `docker-compose.yml`. To override, either set environment variables in your shell
(e.g. `$env:PORT=3001; npm start`) or copy `.env.example` to `.env` — the server loads `.env` if present.
`npm run demo` and `npm run load` read `BASE_URL` and `DATABASE_URL` from the environment (defaults match Compose).

| Variable | Default | Used by |
|---|---|---|
| `PORT` | `3000` | API server |
| `HOST` | `0.0.0.0` | API server |
| `DATABASE_URL` | `postgres://warehouse:warehouse@localhost:5432/warehouse` | API server, tests, demo, load |
| `BASE_URL` | `http://localhost:3000` | demo, load |

### Reset the database (wipe all data and re-seed)

```powershell
docker compose down -v
docker compose up -d db
```

`-v` removes the named volume, so schema + seed are applied again on the next start.

## Try the sample stream (demo)

With the API running (terminal 1), in terminal 2:

```powershell
npm run demo
```

`scripts/replay-sample.mjs` **resets the local `transactions` and `bins` tables** so the replay always starts
clean, then sends the brief's sample stream `TXN-101 … TXN-105`, including the duplicate `TXN-103` retry (with the
later `client_ts` from the brief) and `TXN-104` vs `TXN-105` fired simultaneously on A-12's remaining 10 units.
Expected output:

- `TXN-101` RECEIVE 100 → A-12 = 100
- `TXN-102` MOVE 20 → A-12 = 80, B-05 = 20
- `TXN-103` PICK 70 → A-12 = 10
- `TXN-103` retry → `200`, `[Idempotent-Replayed: true]`, same body, A-12 still 10
- `TXN-104` (pick 8) vs `TXN-105` (pick 5) → **exactly one `200` and one `409 INSUFFICIENT_STOCK`**
  (A-12 ends at 2 or 5 depending on who wins), both recorded in the ledger (the loser as `REJECTED`)
- `GET /transactions/A-12` shows 5 immutable entries ordered by `seq` (the retry is not duplicated)

## Run the automated tests

PostgreSQL must be running (`docker compose up -d db`). The API process is **not** required for this suite
(tests use Fastify `app.inject`; the SSE test starts its own listener on a random port).

```powershell
npm test
```

Vitest resets `transactions` and `bins` before each test. Current suite: **12 tests, all passing** (~2 s):

- sample stream replay + idempotent retry + read endpoints
- unknown-bin 404s
- Pick 8 vs Pick 5 race (one success, one clean rejection, no negative bins, both ledgered)
- 5 simultaneous identical `transaction_id` requests → one stock deduction, identical acknowledgements
- same `transaction_id` with a different payload → `409 IDEMPOTENCY_MISMATCH`
- malformed requests → `400`, never ledgered
- unknown-bin receive → `404`, ledgered as `REJECTED`
- batch isolation and reuse after the bin is emptied
- move rejections leave both bins unchanged; full move clears source identity
- database trigger blocks DELETE/UPDATE of committed ledger rows
- SSE: event < 1 s, two events for a MOVE, silence for rejections and retries

## Run the load / latency test

Requires the API running (terminal 1). In terminal 2:

```powershell
npm run load
```

`tests/load.mjs` **resets the local tables**, seeds every bin with 100,000 units of `LOAD-P/LOAD-B`, then runs
**50 concurrent workers at ~150 req/s for 10 s** (80% writes: receive/pick/move; 20% reads: inventory + ledger)
and measures SSE delivery with probe transactions. It exits non-zero if any target is missed.

Optional knobs: `LOAD_DURATION_S` (default 10), `LOAD_CONCURRENCY` (50), `LOAD_TARGET_RPS` (150), `BASE_URL`.

Measured on the development machine (Docker Desktop PostgreSQL; values move between runs):

| Metric | p50 | p95 | Target | Result |
|---|---|---|---|---|
| Writes (receive/pick/move) | 11.4 ms | **30.5 ms** | < 100 ms | PASS |
| Inventory reads `GET /inventory/{bin}` | 2.4 ms | **8.3 ms** | < 50 ms | PASS |
| Ledger reads `GET /transactions/{bin}` | 5.3 ms | **12.5 ms** | < 100 ms | PASS |
| SSE delivery (probe → pushed event) | 10.0 ms | **22.0 ms** | < 1000 ms | PASS |

1537 requests, 0 HTTP errors/timeouts, 38/38 SSE probes delivered, ~142–154 req/s.

## Verification evidence (screenshots)

Screenshots from a local run on Windows (PowerShell + Docker Desktop PostgreSQL). Every result can be reproduced
with the commands in this README.

| What it shows | Screenshot |
|---|---|
| `npm run demo` — sample stream, TXN-103 replay, TXN-104 vs TXN-105 contention, A-12 ledger | ![Demo output](docs/screenshots/demo.png) |
| `npm test` — 12/12 tests passing | ![Test results](docs/screenshots/tests.png) |
| `npm run load` — p95 latency report, `RESULT: PASS` | ![Load test results](docs/screenshots/load.png) |
| SSE stream (`curl.exe -N http://localhost:3000/stream/inventory`) while the demo runs | ![SSE stream](docs/screenshots/sse.png) |

## API reference

Base URL `http://localhost:3000`. Request and response bodies are JSON (UTF-8).

### Common mutation fields

| Field | Required | Rules |
|---|---|---|
| `transaction_id` | yes | Non-empty string, ≤128 chars, globally unique idempotency key |
| `operation` | optional | If present, must match the endpoint: `RECEIVE`, `PICK`, `MOVE` |
| `product_id`, `batch_id` | yes | Non-empty strings, ≤64 chars |
| `quantity` | yes | Positive integer, ≤ 10^12 |
| `operator_id` | yes | Non-empty string, ≤64 chars |
| `client_ts` | no | ISO-8601 timestamp with timezone, e.g. `2026-11-10T09:00:00+05:30`; audit only |
| `order_id` | no | Non-empty string, ≤128 chars, stored when supplied |

Endpoint-specific fields: `bin` (receive, pick), `from_bin` and `to_bin` (move, must be different).

### Endpoints

| Method & path | Success (200) | Error responses |
|---|---|---|
| `POST /inventory/receive` | `{ transaction_id, operation: "RECEIVE", status: "SUCCESS", bin: Snapshot }` | `400 VALIDATION_ERROR`, `404 BIN_NOT_FOUND`, `409 BATCH_CONFLICT`, `409 IDEMPOTENCY_MISMATCH` |
| `POST /inventory/pick` | `{ transaction_id, operation: "PICK", status: "SUCCESS", bin: Snapshot }` | `400 VALIDATION_ERROR`, `404 BIN_NOT_FOUND`, `409 INSUFFICIENT_STOCK`, `409 PRODUCT_BATCH_MISMATCH`, `409 IDEMPOTENCY_MISMATCH` |
| `POST /inventory/move` | `{ transaction_id, operation: "MOVE", status: "SUCCESS", source: Snapshot, destination: Snapshot }` | `400 VALIDATION_ERROR`, `404 BIN_NOT_FOUND`, `409 INSUFFICIENT_STOCK`, `409 PRODUCT_BATCH_MISMATCH`, `409 BATCH_CONFLICT`, `409 IDEMPOTENCY_MISMATCH` |
| `GET /inventory/{bin}` | `Snapshot` | `404 BIN_NOT_FOUND` |
| `GET /transactions/{bin}` | `{ bin, count, transactions: [LedgerEntry] }` | `404 BIN_NOT_FOUND` |
| `GET /stream/inventory` | `200 text/event-stream` (SSE) | — |
| `GET /health` | `{ status: "ok", database: "up" }` | `503 { status: "degraded", database: "down" }` |

`Snapshot`:

```json
{
  "bin_code": "A-12",
  "plant": "PLANT-01",
  "warehouse": "WH-01",
  "zone": "ZONE-A",
  "product_id": "CAP-100",
  "batch_id": "BATCH-001",
  "quantity": 10,
  "updated_at": "2026-12-15T09:48:45.594Z"
}
```

`LedgerEntry` (ordered by `seq`, ascending; includes rejected attempts; `PENDING` never leaves the database):

```json
{
  "seq": 3,
  "transaction_id": "TXN-103",
  "operation": "PICK",
  "product_id": "CAP-100",
  "batch_id": "BATCH-001",
  "from_bin": "A-12",
  "to_bin": null,
  "quantity": 70,
  "operator_id": "OP-11",
  "order_id": "SO-10045",
  "client_ts": "2026-11-10T09:10:00.000Z",
  "server_ts": "2026-12-15T09:48:45.500Z",
  "status": "SUCCESS",
  "error_code": null
}
```

Error envelope (mutations also echo `transaction_id`):

```json
{ "error": { "code": "INSUFFICIENT_STOCK", "message": "Bin A-12 has 2 units; cannot pick 5" }, "transaction_id": "TXN-105" }
```

Error codes: `VALIDATION_ERROR` (400), `BIN_NOT_FOUND` (404), `INSUFFICIENT_STOCK`, `BATCH_CONFLICT`,
`PRODUCT_BATCH_MISMATCH`, `IDEMPOTENCY_MISMATCH` (409), `NOT_FOUND` (404 for unknown routes),
`INTERNAL_ERROR` (500).

### Example requests (PowerShell)

```powershell
$receive = '{"transaction_id":"TXN-101","operation":"RECEIVE","bin":"A-12","product_id":"CAP-100","batch_id":"BATCH-001","quantity":100,"operator_id":"OP-23","client_ts":"2026-11-10T09:00:00+05:30"}'
Invoke-RestMethod -Method Post -Uri http://localhost:3000/inventory/receive -ContentType 'application/json' -Body $receive

$pick = '{"transaction_id":"TXN-103","operation":"PICK","bin":"A-12","product_id":"CAP-100","batch_id":"BATCH-001","quantity":70,"order_id":"SO-10045","operator_id":"OP-11","client_ts":"2026-11-10T09:10:00+05:30"}'
Invoke-RestMethod -Method Post -Uri http://localhost:3000/inventory/pick -ContentType 'application/json' -Body $pick

Invoke-RestMethod http://localhost:3000/inventory/A-12
Invoke-RestMethod http://localhost:3000/transactions/A-12
```

Same thing with curl (Git Bash / WSL / macOS / Linux):

```bash
curl -s http://localhost:3000/inventory/A-12
curl -s -X POST http://localhost:3000/inventory/receive \
  -H 'Content-Type: application/json' \
  -d '{"transaction_id":"TXN-101","operation":"RECEIVE","bin":"A-12","product_id":"CAP-100","batch_id":"BATCH-001","quantity":100,"operator_id":"OP-23","client_ts":"2026-11-10T09:00:00+05:30"}'
```

### Idempotency semantics

- A `transaction_id` is applied **at most once**. A retry with the same business payload (operation, bins,
  product, batch, quantity, operator, order) returns the **original HTTP status and byte-identical body** with
  header `Idempotent-Replayed: true`; stock is not changed again. This holds for sequential retries and for
  simultaneous duplicates (the unique index makes the later request wait for the first transaction's outcome).
- `client_ts` is excluded from the payload comparison because a retry after a lost response can carry a fresh
  device timestamp (as in the brief's TXN-103 retry).
- Same `transaction_id` with a different business payload → `409 IDEMPOTENCY_MISMATCH`; the original row and
  stock are untouched.
- Business rejections (`INSUFFICIENT_STOCK`, `BATCH_CONFLICT`, `PRODUCT_BATCH_MISMATCH`, `BIN_NOT_FOUND`) are
  committed as `REJECTED` ledger rows and replayed identically on retry — deterministic acknowledgement.
- Malformed requests (`400 VALIDATION_ERROR`) are not written to the ledger.

### Live updates (SSE)

```powershell
curl.exe -N http://localhost:3000/stream/inventory
```

While that stream is open, mutations push frames like:

```
id: 3:A-12
event: inventory.updated
data: {"type":"inventory.updated","seq":3,"transaction_id":"TXN-103","operation":"PICK","bin":{"bin_code":"A-12","plant":"PLANT-01","warehouse":"WH-01","zone":"ZONE-A","product_id":"CAP-100","batch_id":"BATCH-001","quantity":10,"updated_at":"..."},"server_ts":"..."}
```

- Events are published **only after COMMIT** and only when stock actually changed.
- A `MOVE` emits **two** events (source bin, then destination bin) with the same `seq` and `transaction_id`.
- Replays and rejected attempts emit no event.
- Heartbeat comments (`: heartbeat`) every 15 s keep idle connections alive.
- Slow subscribers (more than 1 MiB of unsent data) are disconnected so dashboards can never slow down writers.
- Delivery is best-effort at-most-once with no replay buffer: after reconnecting, call `GET /inventory/{bin}`
  for a fresh snapshot and continue consuming events.

## Correctness design in one paragraph

Every mutation runs in a single PostgreSQL transaction: claim the `transaction_id` in the append-only ledger
(`INSERT … ON CONFLICT DO NOTHING`, status `PENDING`), lock the bin row(s) with `SELECT … FOR UPDATE` (a MOVE
locks both bins in ascending `bin_code` order), validate the bin's product/batch identity and quantity, update
stock, finalize the ledger row with the exact response snapshot, and commit. `CHECK (quantity >= 0)` guards
against negative stock at the database level; a trigger blocks DELETE and any UPDATE of committed ledger rows.
Reads are plain MVCC snapshot queries with no locks. See `DESIGN.md` for the full rationale and ADRs.

## Project structure

```
.
├── db/init/
│   ├── 001_schema.sql          # bins, transactions ledger, indexes, immutability trigger
│   └── 002_seed.sql            # 8 empty bins (plant/warehouse/zone hierarchy)
├── scripts/
│   └── replay-sample.mjs       # npm run demo  (resets local tables, replays TXN-101..105)
├── src/
│   ├── app.ts                  # Fastify app + routes
│   ├── config.ts               # env config
│   ├── db.ts                   # pg pool + withTransaction()
│   ├── events.ts               # in-process event bus (publish after commit)
│   ├── inventory-queries.ts    # lock-free read queries
│   ├── inventory-service.ts    # receive/pick/move transaction engine + idempotency
│   ├── serializers.ts          # DB row -> API shapes
│   ├── server.ts               # entry point
│   ├── sse.ts                  # SSE formatting/heartbeat/cleanup
│   ├── types.ts
│   └── validation.ts
├── tests/
│   ├── inventory.test.ts       # npm test  (12 Vitest tests)
│   └── load.mjs                # npm run load (50 clients, ~150 req/s, latency report)
├── docker-compose.yml          # PostgreSQL 16 + persistent volume
├── package.json
├── tsconfig.json
├── .env.example
├── README.md
├── DESIGN.md
├── ASSUMPTIONS.md
├── DECISIONS.md
└── PROMPTS.md
```

## Scripts

| Command | What it does |
|---|---|
| `npm run build` | Compile TypeScript (`src/` → `dist/`) |
| `npm start` | Run the compiled API (`node dist/server.js`) |
| `npm run dev` | Run the API from source with reload (`tsx watch`) |
| `npm test` | Run the Vitest suite (DB must be running) |
| `npm run demo` | Replay the sample stream against a running API (resets local tables) |
| `npm run load` | Run the 50-client load test against a running API (resets local tables) |
| `npm run db:up` / `db:down` | `docker compose up -d db` / `docker compose down` |

## Troubleshooting

- **`failed to connect to the docker API … dockerDesktopLinuxEngine`** — Docker Desktop is not running; start
  it, wait for the engine, then rerun `docker compose up -d db`.
- **`npm test` connection errors** — PostgreSQL is not running or the port/credentials differ; check
  `docker compose ps` and `DATABASE_URL`.
- **`npm run demo` or `npm run load` says it cannot reach `/health`** — start the API first (`npm run build && npm start`).
- **Port 3000 in use** — `$env:PORT=3001; npm start` (and `$env:BASE_URL='http://localhost:3001'` for demo/load).
- **Schema looks outdated after pulling changes** — the init SQL only runs on a fresh volume:
  `docker compose down -v; docker compose up -d db`.
- **`npm start` runs old code** — run `npm run build` first (`start` executes `dist/server.js`).
- **Windows PowerShell `curl` alias** — use `curl.exe` for the real curl (needed for `-N` streaming).

## Scope notes

Out of scope per the brief and not built: production UI, login/auth, complete WMS, mobile app, cloud/Kubernetes.
Also not built: supervisor manual-adjustment workflow for stale offline picks, bin master-data CRUD,
multi-instance scaling. See `DECISIONS.md` for an honest "what works / what partly works / what I did not do"
summary and the "Where the AI was wrong and how I caught it" log.
