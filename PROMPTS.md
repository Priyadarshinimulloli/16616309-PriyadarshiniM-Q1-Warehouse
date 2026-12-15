# PROMPTS.md — Raw AI Prompt Log

Chronological log of every prompt sent to AI tools during this assessment (including failed or discarded attempts).
This file is append-only: new prompts are added at the bottom; earlier entries are never edited.

- Date: 2026-12-15
- AI tool used: OpenCode (AI coding assistant in the workspace terminal)
- Note: Prompts are reproduced as sent. Stray control characters from the pasted PDF text were removed; wording is unchanged.

---

## Prompt 1

```
how to connect opencode and github
```

---

## Prompt 2

```
Explain the requirements in simple words explain the architechture prepare a checklist and flow steps before starting for the given projectQUESTION 1 | CANDIDATE BRIEF
The Resilient Warehouse Material Flow Engine
Target Role Stack & Runtime Required Root Artifacts
Backend Any Stack, Docker optional (local, persistent DB) README, DESIGN, ASSUMPTIONS, DECISIONS, 
PROMPTS, Compose file (only if you use Docker)
A. Session Workflow & Candidate Instructions
 Think First: Read the conflicting stakeholder notes carefully. Write DESIGN.md (1–2 pages) and 
ASSUMPTIONS.md, and commit them to your private Git repo BEFORE committing any application code.
 Build From Scratch: This brief is the only input for the round. Design and build the whole system yourself 
(API, data model, and how to run it), and treat every invariant in this brief as something your own 
implementation must get right from the start, not a pre-seeded bug to fix.
 Time Limit: You have 90 minutes in total for this assessment.
 Docker Is Optional: Use Docker if you want to, or run your project any other way you prefer. It is your choice. 
Whatever you submit must run, so write the exact steps to start it in README.md.
 Smart AI Usage & Prompt Log: AI tools are encouraged. Log EVERY raw prompt you send (including failed 
attempts) in chronological order inside PROMPTS.md — this file is a mandatory submission artifact; a 
submission without it is treated as incomplete. Commit to Git regularly in small, meaningful increments 
rather than as one large commit at the end.
 Honest Decision Log: Maintain DECISIONS.md with a top summary ('What works / What partly works / What I did 
not do'), ADR records ('Decision / Alternatives / Why / Revisit if'), and a section on 'Where the AI was 
wrong and how I caught it.'
 Mid-Assessment Questions: An evaluator may ask you questions about your task while you work, to understand 
your thinking. Answer in your own words. When you finish, you will also write a short typed document about 
your approach (see Final Submission below).
 Final Submission (Mandatory): Along with your code and PROMPTS.md, submit a short typed document explaining your 
design choices, trade-offs, and where the AI tool helped or misled you. Write it yourself, in your own words — it must not be 
AI-generated; submitted write-ups are run through an AI-authorship check as part of evaluation.
B. The Brief (Real-World Stakeholder Notes)
A multi-plant manufacturing company operates busy warehouses where 50 operators use handheld scanners over 
unreliable shop-floor Wi-Fi to Receive, Move, and Pick raw materials and finished goods. Today, physical bin counts drift 
from digital inventory and supervisors stare at stale numbers. You are NOT building a full WMS, UI, auth system, or 
Kubernetes deployment — prioritize correctness and concurrency.
Mahesh, Warehouse In-Charge (voice memo, transcribed)
"My operators walk through metal racking where Wi-Fi drops for up to two minutes. When a handheld spins or times out, they 
tap Submit again—or queue up 4 picks offline and walk back toward the router. Do NOT make them stand around waiting, and 
if a retry happens because the Wi-Fi dropped right after saving, do not deduct the bin twice!"
Kavya, Production Control Supervisor (email)
"Every morning two operators try to pick from the same high-runner bin at the exact same second—say bin A-12 has 10 units 
left, one asks for 8 and the other asks for 5. Last week the system let both go through and showed -3 units! That breaks our 
MRP run. Also, when stock moves, I need to see the updated count on my monitor within 1 second without hitting F5."
Nikhil, Internal Auditor (email)
"Never overwrite history. Every Receive, Move, and Pick needs a permanent ledger entry with transaction ID, 
source/destination bin, batch, operator, timestamp, and status. A bin must never mix two batches—if A-12 has CAP-100 / 
AI-Assisted Coding Round | Confidential
BATCH-001, nobody should accidentally receive BATCH-002 into it until it is empty."
Prakash, Plant IT (chat message)
"Expect 50 concurrent handhelds hitting 100–200 transactions/sec at shift peaks. Mutations must stay under 100 ms p95 and 
reads under 50 ms p95, without dashboard queries locking up the pickers. Everything must run locally with persistent DB 
storage (Docker Compose is fine but not required)."
Known Plant Facts & Constraints
 Explicit Scope Exclusions: Do NOT build a production UI, login/auth, complete WMS, mobile app, or cloud deployment.
 Concurrency Benchmark: Bin A-12 starts with 10 units. Simultaneous Pick 8 + Pick 5 must result in exactly 1 success and 1 
clean rejection.
 Duplicate Retry Scenario: Device sends Pick 10 -> DB commits -> Wi-Fi drops response -> Device retries exact same 
transaction_id. Inventory must change once and return deterministic acknowledgment.
 Performance Priority: Performance must NEVER come at the cost of inventory correctness.
C. Open Design Questions (Prioritize What Matters Most)
We are intentionally not giving you a checklist spec. Identify where stakeholders conflict, decide what belongs in a rock-solid 
90-minute vertical slice, and justify your choices in DESIGN.md and ASSUMPTIONS.md:
 How do you prevent check-then-act race conditions when two operators pick from A-12 in the same millisecond?
 How do you guarantee idempotency if the SAME transaction_id arrives twice concurrently (not just sequentially)?
 If an operator was offline for 120 seconds and recorded 'Pick 20 from A-12', but another online operator emptied A-12 in the 
meantime, how do you resolve the contradiction between 'record physical movement' and 'never allow negative inventory'?
 How do you ensure supervisor dashboards get <1s updates and <50ms reads without holding locks on the inventory mutation 
tables?
D. Sample Data & Attachments
Warehouse Hierarchy & Bin Rule
Hierarchy: Plant -> Warehouse -> Zone -> Bin. Every bin holds inventory identified by (Product ID, Batch ID, Quantity). Rule: 
A bin may hold multiple packets, but ALL inventory in a bin at any time must share the same Product ID + Batch ID.
Required Core Endpoints (Design These Yourself)
Endpoint Purpose Target p95 Latency Key Invariants
POST /inventory/receive Receive stock into a bin < 100 ms Idempotent via transaction_id; reject mixed 
Product+Batch in occupied bin.
POST /inventory/pick Pick stock for 
production/dispatch
< 100 ms Idempotent; never allow negative stock; safe under 
concurrent picks.
POST /inventory/move Move stock from Source Bin to 
Dest Bin
< 100 ms Single atomic transaction; no partial debit/credit on 
crash.
GET /inventory/{bin} Current bin inventory snapshot < 50 ms Fast read; must not lock or slow down active write 
transactions.
GET /transactions/{bin} Full audit ledger for a bin < 100 ms Immutable history: txn_id, op, product, batch, src, dst, qty, operator, ts, status.
GET /stream/inventory (SSE/WS) Real-time supervisor updates < 1 second Push inventory changes automatically without page 
refresh (no UI required).
AI-Assisted Coding Round | Confidential
Sample Messy Transaction Stream (Includes Duplicate Retry TXN-103 & Concurrent Contention TXN-104 vs TXN-105 on Remaining 10 
Units)
[
 {"transaction_id":"TXN-101","operation":"RECEIVE","bin":"A-12","product_id":"CAP-100","batch_id":"BATCH-001","quantity":100,"operator_id":"OP-23","client_ts":"2026-11-10T09:00:00+05:30"},
 {"transaction_id":"TXN-102","operation":"MOVE","from_bin":"A-12","to_bin":"B-05","product_id":"CAP-100","batch_id":"BATCH-001","quantity":20,"operator_id":"OP-23","client_ts":"2026-11-10T09:05:00+05:30"},
 {"transaction_id":"TXN-103","operation":"PICK","bin":"A-12","product_id":"CAP-100","batch_id":"BATCH-001","quantity":70,"order_id":"SO-10045","operator_id":"OP-11","client_ts":"2026-11-10T09:10:00+05:30"},
 {"transaction_id":"TXN-103","operation":"PICK","bin":"A-12","product_id":"CAP-100","batch_id":"BATCH-001","quantity":70,"order_id":"SO-10045","operator_id":"OP-11","client_ts":"2026-11-10T09:10:04+05:30"},
 {"transaction_id":"TXN-104","operation":"PICK","bin":"A-12","product_id":"CAP-100","batch_id":"BATCH-001","quantity":8,"order_id":"SO-10046","operator_id":"OP-12","client_ts":"2026-11-10T09:12:00+05:30"},
 {"transaction_id":"TXN-105","operation":"PICK","bin":"A-12","product_id":"CAP-100","batch_id":"BATCH-001","quantity":5,"order_id":"SO-10047","operator_id":"OP-19","client_ts":"2026-11-10T09:12:00+05:30"}
]
E. Domain Glossary
 Bin / Batch Isolation: A physical storage slot in a warehouse; mixing two manufacturing batches inside one bin violates 
traceability.
 Idempotency Key (transaction_id): A client-generated unique ID ensuring repeated delivery of the same network request 
applies its state change at most once.
 MRP (Material Requirements Planning): Planning software that schedules raw material purchases based on digital inventory; 
negative or phantom stock causes factory line stoppage...also how to push every 2 mins to github
```

---

## Prompt 3

```
actually explain in very simple what the project is about as well as should i start in vs code ?
```

---

## Prompt 4

```
first empty folder then in the root .md?
```

---

## Prompt 5

```
i created repo connected locally now inside these files content and commit and push
```

---

## Prompt 6

```
i will commit manuallly
```

---

## Prompt 7

```
these i will commit at end the end ...now start the project one by one after each i will commit manually give me commit msg like professional simple like feat add,...
```

---

## Prompt 8

```
PS D:\warehouse> docker compose config --quiet
PS D:\warehouse>  no output...next after evry step we will validate
```

---

## Prompt 9

```
next
```

---

## Prompt 10

```
how many steps in total next ?
```

---

## Prompt 11

```
next
```

---

## Prompt 12

```
next
```

---

## Prompt 13

```
next
```

---

## Prompt 14

```
next
```

---

<!-- Append new prompts below this line, in chronological order. Do not edit or delete earlier entries. -->
