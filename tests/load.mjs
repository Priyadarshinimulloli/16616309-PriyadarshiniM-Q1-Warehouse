#!/usr/bin/env node
/**
 * Load & latency test for the Resilient Warehouse Material Flow Engine.
 *
 * Simulates 50 concurrent handhelds at ~150 requests/sec (80% writes, 20% reads)
 * and measures:
 *   - write p95            (target < 100 ms)
 *   - inventory read p95   (target < 50 ms)
 *   - ledger read p95      (target < 100 ms)
 *   - SSE delivery p95     (target < 1000 ms)
 *
 * Prerequisites:
 *   docker compose up -d db       (PostgreSQL running)
 *   npm run build && npm start    (API running on http://localhost:3000)
 *
 * Usage:
 *   npm run load
 *   LOAD_DURATION_S=15 LOAD_CONCURRENCY=50 LOAD_TARGET_RPS=150 npm run load
 *
 * NOTE: This script RESETS the local `transactions` and `bins` tables through
 * DATABASE_URL before it starts, so it runs the same way every time. Only point
 * it at a local/test database.
 */
import pg from 'pg';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://warehouse:warehouse@localhost:5432/warehouse';
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 50);
const TARGET_RPS = Number(process.env.LOAD_TARGET_RPS ?? 150);
const DURATION_S = Number(process.env.LOAD_DURATION_S ?? 10);

const PRODUCT = 'LOAD-P';
const BATCH = 'LOAD-B';
const SEED_QUANTITY = 100_000;
const REQUEST_TIMEOUT_MS = 5_000;
const PROBE_INTERVAL_MS = 250;

const TARGETS = {
  writeP95: 100,
  inventoryReadP95: 50,
  ledgerReadP95: 100,
  sseP95: 1000,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const pickRandom = (items) => items[Math.floor(Math.random() * items.length)];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    avg: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? sorted[sorted.length - 1] : 0,
  };
}

const fmt = (n) => n.toFixed(1);

const RUN_ID = Date.now().toString(36);
let opSequence = 0;
let probeSequence = 0;

const latencies = { write: [], readInventory: [], readLedger: [], sse: [] };
const counts = {
  total: 0,
  writeSuccess: 0,
  writeBusinessRejection: 0,
  readSuccess: 0,
  httpErrors: 0,
  probesSent: 0,
  probesDelivered: 0,
};
const statusCounters = new Map();
const probeSentAt = new Map();

function recordStatus(status) {
  statusCounters.set(status, (statusCounters.get(status) ?? 0) + 1);
}

async function timedRequest(category, method, path, body) {
  const startedAt = performance.now();
  counts.total += 1;
  try {
    const response = await fetch(BASE + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await response.arrayBuffer();
    const elapsed = performance.now() - startedAt;
    latencies[category].push(elapsed);
    recordStatus(response.status);

    if (category === 'write') {
      if (response.status === 200) counts.writeSuccess += 1;
      else if (response.status === 409 || response.status === 404) counts.writeBusinessRejection += 1;
      else counts.httpErrors += 1;
    } else if (response.status === 200) {
      counts.readSuccess += 1;
    } else {
      counts.httpErrors += 1;
    }
  } catch (err) {
    latencies[category].push(performance.now() - startedAt);
    counts.httpErrors += 1;
    recordStatus(err?.name === 'TimeoutError' ? 'timeout' : 'network-error');
  }
}

async function checkHealth() {
  try {
    const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw new Error(`status ${response.status}`);
  } catch (err) {
    console.error(`Cannot reach the API at ${BASE}/health (${err.message}).`);
    console.error('Start it first: npm run build && npm start');
    process.exit(1);
  }
}

async function resetDatabase() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query('TRUNCATE TABLE transactions RESTART IDENTITY');
    await client.query(
      'UPDATE bins SET product_id = NULL, batch_id = NULL, quantity = 0, updated_at = now()',
    );
    const bins = await client.query('SELECT bin_code FROM bins ORDER BY bin_code');
    return bins.rows.map((row) => row.bin_code);
  } finally {
    await client.end();
  }
}

async function seedBins(bins) {
  for (const bin of bins) {
    const response = await fetch(`${BASE}/inventory/receive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transaction_id: `LOAD-SEED-${RUN_ID}-${bin}`,
        operation: 'RECEIVE',
        bin,
        product_id: PRODUCT,
        batch_id: BATCH,
        quantity: SEED_QUANTITY,
        operator_id: 'OP-SEED',
        client_ts: new Date().toISOString(),
      }),
    });
    if (!response.ok) {
      throw new Error(`Failed to seed bin ${bin}: ${response.status} ${await response.text()}`);
    }
  }
}

function buildWrite(bins, workerId) {
  const bin = pickRandom(bins);
  let other = pickRandom(bins);
  while (other === bin) other = pickRandom(bins);

  const roll = Math.random();
  const common = {
    transaction_id: `LOAD-${RUN_ID}-${opSequence++}`,
    product_id: PRODUCT,
    batch_id: BATCH,
    operator_id: `OP-${workerId}`,
    client_ts: new Date().toISOString(),
  };

  if (roll < 0.35) {
    return {
      path: '/inventory/receive',
      body: { ...common, operation: 'RECEIVE', bin, quantity: randomInt(1, 5) },
    };
  }
  if (roll < 0.65) {
    return {
      path: '/inventory/pick',
      body: {
        ...common,
        operation: 'PICK',
        bin,
        quantity: randomInt(1, 3),
        order_id: `SO-${randomInt(10000, 99999)}`,
      },
    };
  }
  return {
    path: '/inventory/move',
    body: { ...common, operation: 'MOVE', from_bin: bin, to_bin: other, quantity: randomInt(1, 2) },
  };
}

async function runWorker(workerId, bins, intervalMs, endAt) {
  // Independent handhelds do not act in lockstep: a random starting phase spreads
  // the 50 workers evenly across the interval instead of firing all of them in one
  // artificial burst every intervalMs.
  let nextTick = performance.now() + Math.random() * intervalMs;
  while (Date.now() < endAt) {
    const wait = nextTick - performance.now();
    if (wait > 0) await sleep(wait);
    if (Date.now() >= endAt) break;
    nextTick = Math.max(nextTick + intervalMs, performance.now());

    const roll = Math.random();
    if (roll < 0.8) {
      const write = buildWrite(bins, workerId);
      await timedRequest('write', 'POST', write.path, write.body);
    } else if (roll < 0.95) {
      await timedRequest('readInventory', 'GET', `/inventory/${encodeURIComponent(pickRandom(bins))}`);
    } else {
      await timedRequest('readLedger', 'GET', `/transactions/${encodeURIComponent(pickRandom(bins))}`);
    }
  }
}

async function runProbes(probeBin, endAt) {
  while (Date.now() < endAt) {
    const transactionId = `LOAD-${RUN_ID}-PROBE-${probeSequence++}`;
    probeSentAt.set(transactionId, Date.now());
    counts.probesSent += 1;
    await timedRequest('write', 'POST', '/inventory/pick', {
      transaction_id: transactionId,
      operation: 'PICK',
      bin: probeBin,
      product_id: PRODUCT,
      batch_id: BATCH,
      quantity: 1,
      operator_id: 'OP-PROBE',
      order_id: 'PROBE',
      client_ts: new Date().toISOString(),
    });
    await sleep(PROBE_INTERVAL_MS);
  }
}

async function openSse() {
  const controller = new AbortController();
  const response = await fetch(`${BASE}/stream/inventory`, {
    signal: controller.signal,
    headers: { accept: 'text/event-stream' },
  });
  if (!response.ok || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    throw new Error(`SSE stream unavailable: HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx).replace(/\r/g, '');
          buffer = buffer.slice(idx + 2);
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim());
          if (data.length === 0) continue;
          const event = JSON.parse(data.join('\n'));
          const sentAt = probeSentAt.get(event.transaction_id);
          if (sentAt !== undefined) {
            latencies.sse.push(Date.now() - sentAt);
            probeSentAt.delete(event.transaction_id);
            counts.probesDelivered += 1;
          }
        }
      }
    } catch {
      /* connection closed at the end of the run */
    }
  })();

  return { close: async () => { controller.abort(); await pump; } };
}

async function main() {
  await checkHealth();

  console.log(`Load test: ${CONCURRENCY} concurrent clients, target ${TARGET_RPS} req/s, duration ${DURATION_S}s`);
  console.log(`API: ${BASE} | DB: ${DATABASE_URL.replace(/:\/\/[^@]*@/, '://***@')}`);

  const bins = await resetDatabase();
  if (bins.length < 2) throw new Error('At least two bins are required');
  await seedBins(bins);
  console.log(`Seeded ${bins.length} bins with ${SEED_QUANTITY} units each of ${PRODUCT}/${BATCH}.`);

  const sse = await openSse();
  const intervalMs = (CONCURRENCY * 1000) / TARGET_RPS;
  const startAt = Date.now();
  const endAt = startAt + DURATION_S * 1000;

  const probePromise = runProbes(bins[bins.length - 1], endAt);
  const workers = Array.from({ length: CONCURRENCY }, (_, id) =>
    runWorker(id, bins, intervalMs, endAt),
  );
  await Promise.all([...workers, probePromise]);

  // Give in-flight SSE events a moment to arrive, then close the stream.
  await sleep(500);
  await sse.close();
  const elapsedS = (Date.now() - startAt) / 1000;

  const write = summarize(latencies.write);
  const readInventory = summarize(latencies.readInventory);
  const readLedger = summarize(latencies.readLedger);
  const sseStats = summarize(latencies.sse);
  const achievedRps = counts.total / elapsedS;
  const missedProbes = probeSentAt.size;

  const statusSummary = [...statusCounters.entries()]
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    .map(([status, count]) => `${status}=${count}`)
    .join(', ');

  console.log('');
  console.log(`Requests       : ${counts.total} total in ${fmt(elapsedS)}s -> ${fmt(achievedRps)} req/s achieved`);
  console.log(`Breakdown      : writes ok=${counts.writeSuccess}, business rejections (409/404)=${counts.writeBusinessRejection}, reads ok=${counts.readSuccess}, HTTP errors=${counts.httpErrors}`);
  console.log(`Status counts  : ${statusSummary}`);
  console.log('');
  console.log('Latency (client-side, milliseconds)');
  console.log(`  Writes          n=${String(write.n).padStart(4)}  p50=${fmt(write.p50).padStart(6)}  p95=${fmt(write.p95).padStart(6)}  p99=${fmt(write.p99).padStart(6)}  max=${fmt(write.max).padStart(6)}   target p95 < ${TARGETS.writeP95} ms`);
  console.log(`  Inventory reads n=${String(readInventory.n).padStart(4)}  p50=${fmt(readInventory.p50).padStart(6)}  p95=${fmt(readInventory.p95).padStart(6)}  p99=${fmt(readInventory.p99).padStart(6)}  max=${fmt(readInventory.max).padStart(6)}   target p95 < ${TARGETS.inventoryReadP95} ms`);
  console.log(`  Ledger reads    n=${String(readLedger.n).padStart(4)}  p50=${fmt(readLedger.p50).padStart(6)}  p95=${fmt(readLedger.p95).padStart(6)}  p99=${fmt(readLedger.p99).padStart(6)}  max=${fmt(readLedger.max).padStart(6)}   target p95 < ${TARGETS.ledgerReadP95} ms`);
  console.log(`  SSE delivery    n=${String(sseStats.n).padStart(4)}  p50=${fmt(sseStats.p50).padStart(6)}  p95=${fmt(sseStats.p95).padStart(6)}  p99=${fmt(sseStats.p99).padStart(6)}  max=${fmt(sseStats.max).padStart(6)}   target p95 < ${TARGETS.sseP95} ms`);
  console.log(`  Probes          sent=${counts.probesSent}, delivered over SSE=${counts.probesDelivered}, missing=${missedProbes}`);
  console.log('');

  const checks = [
    ['write p95 < 100 ms', write.n > 0 && write.p95 < TARGETS.writeP95, `${fmt(write.p95)} ms`],
    ['inventory read p95 < 50 ms', readInventory.n > 0 && readInventory.p95 < TARGETS.inventoryReadP95, `${fmt(readInventory.p95)} ms`],
    ['ledger read p95 < 100 ms', readLedger.n > 0 && readLedger.p95 < TARGETS.ledgerReadP95, `${fmt(readLedger.p95)} ms`],
    ['SSE delivery p95 < 1000 ms', sseStats.n > 0 && sseStats.p95 < TARGETS.sseP95, `${fmt(sseStats.p95)} ms`],
    ['SSE probes all delivered', counts.probesSent > 0 && missedProbes === 0, `${counts.probesDelivered}/${counts.probesSent}`],
    ['zero HTTP errors/timeouts', counts.httpErrors === 0, `${counts.httpErrors}`],
    ['throughput >= 90% of target', achievedRps >= TARGET_RPS * 0.9, `${fmt(achievedRps)}/${TARGET_RPS} req/s`],
  ];

  let allPassed = true;
  for (const [label, passed, detail] of checks) {
    if (!passed) allPassed = false;
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${label}  (${detail})`);
  }
  console.log(`\nRESULT: ${allPassed ? 'PASS' : 'FAIL'}`);
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('Load test failed to run:', err);
  process.exit(1);
});
