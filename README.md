# Resilient Warehouse Material Flow Engine

Backend engine for warehouse handheld scanners that **Receive**, **Move**, and **Pick** material over unreliable
shop-floor Wi-Fi. Built for correctness under concurrency, retries, and late offline submissions, with an
immutable audit ledger, fast reads, and live supervisor updates over SSE.

> **Status: design phase.** The design documents are committed before any application code, in the required
> order. The implementation (API, database schema, stream, tests, Docker Compose) and the exact run steps are
> added in the following commits. See `DECISIONS.md` for the up-to-date status summary.

## Documents

| File | What it contains |
|---|---|
| [`DESIGN.md`](DESIGN.md) | Architecture, data model, concurrency/idempotency design, API surface, performance plan |
| [`ASSUMPTIONS.md`](ASSUMPTIONS.md) | Interpretations made where the brief is silent or ambiguous |
| [`DECISIONS.md`](DECISIONS.md) | Status summary, ADR records, and where the AI was wrong and how it was caught |
| [`PROMPTS.md`](PROMPTS.md) | Chronological raw log of every AI prompt used during the assessment |

## Planned stack

- Node.js 22 + TypeScript + Fastify
- PostgreSQL 16 via Docker Compose (persistent named volume)
- Server-Sent Events for `GET /stream/inventory`
- Scripted tests + load test for concurrency, idempotency, and latency targets

## Planned API

| Endpoint | Purpose |
|---|---|
| `POST /inventory/receive` | Receive stock into a bin (idempotent; rejects mixed product+batch) |
| `POST /inventory/pick` | Pick stock from a bin (idempotent; never negative; concurrency-safe) |
| `POST /inventory/move` | Atomically move stock between bins |
| `GET /inventory/{bin}` | Current bin snapshot (lock-free read) |
| `GET /transactions/{bin}` | Immutable audit ledger for a bin |
| `GET /stream/inventory` | SSE stream of inventory changes |

## How to run

_To be completed in the same commit as the first runnable implementation: exact commands to start PostgreSQL,
apply the schema/seed, start the API, replay the sample stream, and run the tests._
