#!/usr/bin/env node
/**
 * Replays the brief's sample transaction stream against a running API and prints
 * the outcome (final bin snapshots + ledger for A-12).
 *
 * Requires the API (npm start) and PostgreSQL to be running.
 * Usage: npm run demo
 *
 * NOTE: This script RESETS the local `transactions` and `bins` tables through
 * DATABASE_URL first so the sample always starts from clean seeded bins.
 * Only point it at a local/test database.
 */
import pg from 'pg';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://warehouse:warehouse@localhost:5432/warehouse';

const sample = [
  { transaction_id: 'TXN-101', operation: 'RECEIVE', bin: 'A-12', product_id: 'CAP-100', batch_id: 'BATCH-001', quantity: 100, operator_id: 'OP-23', client_ts: '2026-11-10T09:00:00+05:30' },
  { transaction_id: 'TXN-102', operation: 'MOVE', from_bin: 'A-12', to_bin: 'B-05', product_id: 'CAP-100', batch_id: 'BATCH-001', quantity: 20, operator_id: 'OP-23', client_ts: '2026-11-10T09:05:00+05:30' },
  { transaction_id: 'TXN-103', operation: 'PICK', bin: 'A-12', product_id: 'CAP-100', batch_id: 'BATCH-001', quantity: 70, order_id: 'SO-10045', operator_id: 'OP-11', client_ts: '2026-11-10T09:10:00+05:30' },
  // Duplicate retry of TXN-103 with a fresh client_ts, exactly as in the brief.
  { transaction_id: 'TXN-103', operation: 'PICK', bin: 'A-12', product_id: 'CAP-100', batch_id: 'BATCH-001', quantity: 70, order_id: 'SO-10045', operator_id: 'OP-11', client_ts: '2026-11-10T09:10:04+05:30' },
  // Concurrent contention on the remaining 10 units of A-12.
  { transaction_id: 'TXN-104', operation: 'PICK', bin: 'A-12', product_id: 'CAP-100', batch_id: 'BATCH-001', quantity: 8, order_id: 'SO-10046', operator_id: 'OP-12', client_ts: '2026-11-10T09:12:00+05:30' },
  { transaction_id: 'TXN-105', operation: 'PICK', bin: 'A-12', product_id: 'CAP-100', batch_id: 'BATCH-001', quantity: 5, order_id: 'SO-10047', operator_id: 'OP-19', client_ts: '2026-11-10T09:12:00+05:30' },
];

const pathFor = (operation) => `/inventory/${operation.toLowerCase()}`;

async function post(payload) {
  const response = await fetch(BASE + pathFor(payload.operation), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => null);
  return {
    status: response.status,
    replayed: response.headers.get('idempotent-replayed') === 'true',
    body,
  };
}

async function get(path) {
  const response = await fetch(BASE + path);
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function resetDatabase() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query('TRUNCATE TABLE transactions RESTART IDENTITY');
    await client.query(
      'UPDATE bins SET product_id = NULL, batch_id = NULL, quantity = 0, updated_at = now()',
    );
  } finally {
    await client.end();
  }
}

function describe(address, result) {
  const replay = result.replayed ? ' [Idempotent-Replayed: true]' : '';
  if (result.status === 200) {
    if (result.body?.bin) {
      const { bin } = result.body;
      return `${result.status}${replay} -> ${address} now ${bin.quantity} ${bin.product_id ?? '-'}/${bin.batch_id ?? '-'}`;
    }
    const { source, destination } = result.body ?? {};
    return `${result.status}${replay} -> source ${source.bin_code}=${source.quantity}, destination ${destination.bin_code}=${destination.quantity}`;
  }
  return `${result.status}${replay} -> ${result.body?.error?.code ?? 'ERROR'}: ${result.body?.error?.message ?? ''}`;
}

async function main() {
  try {
    const health = await fetch(`${BASE}/health`);
    if (!health.ok) throw new Error(`HTTP ${health.status}`);
  } catch (err) {
    console.error(`Cannot reach the API at ${BASE}/health (${err.message}).`);
    console.error('Start it first: npm run build && npm start');
    process.exit(1);
  }

  console.log('Resetting local tables transactions and bins for a clean replay...\n');
  await resetDatabase();

  console.log('Sample stream (TXN-101, TXN-102, TXN-103, TXN-103 retry):');
  const firstFour = sample.slice(0, 4);
  for (const entry of firstFour) {
    const label = `${entry.transaction_id} ${entry.operation} ${entry.quantity}`;
    const result = await post(entry);
    console.log(`  ${label.padEnd(32)} ${describe(entry.bin ?? entry.from_bin, result)}`);
  }

  console.log('\nConcurrent contention: TXN-104 (pick 8) vs TXN-105 (pick 5) fired together:');
  const [r104, r105] = await Promise.all([post(sample[4]), post(sample[5])]);
  console.log(`  TXN-104 PICK 8                   ${describe('A-12', r104)}`);
  console.log(`  TXN-105 PICK 5                   ${describe('A-12', r105)}`);
  const successes = [r104, r105].filter((r) => r.status === 200);
  const rejections = [r104, r105].filter(
    (r) => r.status === 409 && r.body?.error?.code === 'INSUFFICIENT_STOCK',
  );
  console.log(
    `  => ${successes.length === 1 && rejections.length === 1 ? 'OK: exactly one success and one clean rejection' : 'UNEXPECTED RESULT'}`,
  );

  const a12 = await get('/inventory/A-12');
  const b05 = await get('/inventory/B-05');
  console.log('\nFinal bin snapshots:');
  console.log(`  A-12: quantity=${a12.body?.quantity} product=${a12.body?.product_id} batch=${a12.body?.batch_id}`);
  console.log(`  B-05: quantity=${b05.body?.quantity} product=${b05.body?.product_id} batch=${b05.body?.batch_id}`);

  const ledger = await get('/transactions/A-12');
  console.log(`\nLedger for A-12 (${ledger.body?.count} entries, immutable, ordered by seq):`);
  for (const t of ledger.body?.transactions ?? []) {
    const detail = t.error_code ? ` (${t.error_code})` : '';
    console.log(
      `  seq=${t.seq} ${t.transaction_id} ${t.operation.padEnd(7)} qty=${String(t.quantity).padStart(3)} ` +
        `src=${t.from_bin ?? '-'} dst=${t.to_bin ?? '-'} operator=${t.operator_id} status=${t.status}${detail}`,
    );
  }
}

main().catch((err) => {
  console.error('Demo failed:', err);
  process.exit(1);
});
