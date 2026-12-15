import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';

let pool: Pool;
let app: FastifyInstance;

const CAP_100_BATCH_001 = { product_id: 'CAP-100', batch_id: 'BATCH-001' };
const CAP_100_BATCH_002 = { product_id: 'CAP-100', batch_id: 'BATCH-002' };
const CAP_200_BATCH_002 = { product_id: 'CAP-200', batch_id: 'BATCH-002' };
const OP_23 = 'OP-23';
const TS_0900 = '2026-11-10T09:00:00+05:30';

beforeAll(async () => {
  pool = createPool(loadConfig());
  await pool.query('SELECT 1');
  app = buildApp(pool);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  // TRUNCATE bypasses the row-level append-only trigger; tests need a clean slate.
  await pool.query('TRUNCATE TABLE transactions RESTART IDENTITY');
  await pool.query(
    'UPDATE bins SET product_id = NULL, batch_id = NULL, quantity = 0, updated_at = now()',
  );
});

interface ApiResult {
  status: number;
  body: any;
  replayed: boolean;
}

async function post(url: string, payload: unknown): Promise<ApiResult> {
  const res = await app.inject({ method: 'POST', url, payload: payload as object });
  return {
    status: res.statusCode,
    body: res.json(),
    replayed: res.headers['idempotent-replayed'] === 'true',
  };
}

async function get(url: string): Promise<ApiResult> {
  const res = await app.inject({ method: 'GET', url });
  return { status: res.statusCode, body: res.json(), replayed: false };
}

function receive(
  transaction_id: string,
  bin: string,
  quantity: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    transaction_id,
    operation: 'RECEIVE',
    bin,
    ...CAP_100_BATCH_001,
    quantity,
    operator_id: OP_23,
    client_ts: TS_0900,
    ...extra,
  };
}

function move(
  transaction_id: string,
  from_bin: string,
  to_bin: string,
  quantity: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    transaction_id,
    operation: 'MOVE',
    from_bin,
    to_bin,
    ...CAP_100_BATCH_001,
    quantity,
    operator_id: OP_23,
    client_ts: '2026-11-10T09:05:00+05:30',
    ...extra,
  };
}

function pick(
  transaction_id: string,
  bin: string,
  quantity: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    transaction_id,
    operation: 'PICK',
    bin,
    ...CAP_100_BATCH_001,
    quantity,
    operator_id: 'OP-11',
    client_ts: '2026-11-10T09:10:00+05:30',
    ...extra,
  };
}

/** Replays TXN-101, TXN-102, TXN-103 so A-12 holds 10 units and B-05 holds 20. */
async function loadSamplePrefix(): Promise<void> {
  expect((await post('/inventory/receive', receive('TXN-101', 'A-12', 100))).status).toBe(200);
  expect(
    (await post('/inventory/move', move('TXN-102', 'A-12', 'B-05', 20))).status,
  ).toBe(200);
  const picked = await post(
    '/inventory/pick',
    pick('TXN-103', 'A-12', 70, { order_id: 'SO-10045', operator_id: 'OP-11' }),
  );
  expect(picked.status).toBe(200);
  expect(picked.body.bin.quantity).toBe(10);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('sample transaction stream', () => {
  it('applies TXN-101..TXN-103, replays the TXN-103 retry without deducting twice, and exposes reads', async () => {
    const r101 = await post('/inventory/receive', receive('TXN-101', 'A-12', 100));
    expect(r101.status).toBe(200);
    expect(r101.body.bin).toMatchObject({ bin_code: 'A-12', quantity: 100, ...CAP_100_BATCH_001 });

    const r102 = await post('/inventory/move', move('TXN-102', 'A-12', 'B-05', 20));
    expect(r102.status).toBe(200);
    expect(r102.body.source.quantity).toBe(80);
    expect(r102.body.destination.quantity).toBe(20);

    const first103 = await post(
      '/inventory/pick',
      pick('TXN-103', 'A-12', 70, {
        order_id: 'SO-10045',
        operator_id: 'OP-11',
        client_ts: '2026-11-10T09:10:00+05:30',
      }),
    );
    expect(first103.status).toBe(200);
    expect(first103.replayed).toBe(false);
    expect(first103.body.bin.quantity).toBe(10);

    // Exact retry after the response was lost; note the later client_ts, as in the brief's sample.
    const retry103 = await post(
      '/inventory/pick',
      pick('TXN-103', 'A-12', 70, {
        order_id: 'SO-10045',
        operator_id: 'OP-11',
        client_ts: '2026-11-10T09:10:04+05:30',
      }),
    );
    expect(retry103.status).toBe(200);
    expect(retry103.replayed).toBe(true);
    expect(retry103.body).toEqual(first103.body);

    const a12 = await get('/inventory/A-12');
    expect(a12.status).toBe(200);
    expect(a12.body).toMatchObject({ bin_code: 'A-12', quantity: 10, ...CAP_100_BATCH_001 });
    expect(typeof a12.body.updated_at).toBe('string');

    const b05 = await get('/inventory/B-05');
    expect(b05.body).toMatchObject({ bin_code: 'B-05', quantity: 20, ...CAP_100_BATCH_001 });

    const ledger = await get('/transactions/A-12');
    expect(ledger.status).toBe(200);
    expect(ledger.body.count).toBe(3);
    expect(ledger.body.transactions.map((t: any) => t.transaction_id)).toEqual([
      'TXN-101',
      'TXN-102',
      'TXN-103',
    ]);
    expect(ledger.body.transactions[0]).toMatchObject({
      operation: 'RECEIVE',
      from_bin: null,
      to_bin: 'A-12',
      quantity: 100,
      operator_id: OP_23,
      status: 'SUCCESS',
      error_code: null,
    });
    expect(ledger.body.transactions[1]).toMatchObject({
      operation: 'MOVE',
      from_bin: 'A-12',
      to_bin: 'B-05',
      quantity: 20,
      status: 'SUCCESS',
    });
    expect(ledger.body.transactions[2]).toMatchObject({
      operation: 'PICK',
      from_bin: 'A-12',
      to_bin: null,
      quantity: 70,
      operator_id: 'OP-11',
      order_id: 'SO-10045',
      status: 'SUCCESS',
    });
  });

  it('returns 404 for unknown bins on reads without changing anything', async () => {
    expect((await get('/inventory/Z-99')).body.error.code).toBe('BIN_NOT_FOUND');
    expect((await get('/inventory/Z-99')).status).toBe(404);
    expect((await get('/transactions/Z-99')).status).toBe(404);
    expect((await get('/transactions/Z-99')).body.error.code).toBe('BIN_NOT_FOUND');
  });
});

describe('concurrency', () => {
  it('Pick 8 vs Pick 5 on A-12=10: exactly one success and one clean rejection, never negative', async () => {
    await loadSamplePrefix();

    const [r104, r105] = await Promise.all([
      post(
        '/inventory/pick',
        pick('TXN-104', 'A-12', 8, {
          order_id: 'SO-10046',
          operator_id: 'OP-12',
          client_ts: '2026-11-10T09:12:00+05:30',
        }),
      ),
      post(
        '/inventory/pick',
        pick('TXN-105', 'A-12', 5, {
          order_id: 'SO-10047',
          operator_id: 'OP-19',
          client_ts: '2026-11-10T09:12:00+05:30',
        }),
      ),
    ]);

    const results = [r104, r105];
    const successes = results.filter((r) => r.status === 200);
    const rejections = results.filter(
      (r) => r.status === 409 && r.body.error.code === 'INSUFFICIENT_STOCK',
    );
    expect(successes).toHaveLength(1);
    expect(rejections).toHaveLength(1);

    const winner = r104.status === 200 ? r104 : r105;
    const remaining = r104.status === 200 ? 2 : 5;
    expect(winner.body.bin.quantity).toBe(remaining);

    const a12 = await get('/inventory/A-12');
    expect(a12.body.quantity).toBe(remaining);

    // Database backstop: no bin may ever be negative.
    const negative = await pool.query('SELECT COUNT(*)::int AS n FROM bins WHERE quantity < 0');
    expect(negative.rows[0].n).toBe(0);

    // Both attempts are in the ledger: the winner as SUCCESS, the loser as REJECTED.
    const ledger = await get('/transactions/A-12');
    expect(ledger.body.count).toBe(5);
    const t104 = ledger.body.transactions.find((t: any) => t.transaction_id === 'TXN-104');
    const t105 = ledger.body.transactions.find((t: any) => t.transaction_id === 'TXN-105');
    expect([t104.status, t105.status].sort()).toEqual(['REJECTED', 'SUCCESS']);
    const loser = t104.status === 'REJECTED' ? t104 : t105;
    expect(loser.error_code).toBe('INSUFFICIENT_STOCK');
    expect(loser.from_bin).toBe('A-12');
    expect([8, 5]).toContain(loser.quantity);
  });

  it('applies 5 simultaneous identical requests with the same transaction_id exactly once', async () => {
    expect((await post('/inventory/receive', receive('TXN-201', 'A-13', 50))).status).toBe(200);

    const request = pick('TXN-202', 'A-13', 7, { operator_id: 'OP-05', order_id: 'SO-1' });
    const results = await Promise.all([
      post('/inventory/pick', request),
      post('/inventory/pick', request),
      post('/inventory/pick', request),
      post('/inventory/pick', request),
      post('/inventory/pick', request),
    ]);

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(results.filter((r) => r.replayed)).toHaveLength(4);
    for (const r of results) {
      expect(r.body).toEqual(results[0]!.body);
      expect(r.body.bin.quantity).toBe(43);
    }

    const a13 = await get('/inventory/A-13');
    expect(a13.body.quantity).toBe(43);

    const rows = await pool.query(
      "SELECT COUNT(*)::int AS n FROM transactions WHERE transaction_id = 'TXN-202'",
    );
    expect(rows.rows[0].n).toBe(1);
  });
});

describe('idempotency and validation', () => {
  it('rejects reusing a transaction_id with a different business payload', async () => {
    expect((await post('/inventory/receive', receive('TXN-301', 'A-12', 100))).status).toBe(200);

    const mismatch = await post('/inventory/receive', receive('TXN-301', 'A-12', 55));
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe('IDEMPOTENCY_MISMATCH');
    expect(mismatch.replayed).toBe(false);

    const a12 = await get('/inventory/A-12');
    expect(a12.body.quantity).toBe(100);

    const rows = await pool.query(
      "SELECT COUNT(*)::int AS n FROM transactions WHERE transaction_id = 'TXN-301'",
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it('rejects malformed requests with 400 and never writes them to the ledger', async () => {
    const badPayloads: Array<[string, unknown]> = [
      ['missing transaction_id', { operation: 'RECEIVE', bin: 'A-12', ...CAP_100_BATCH_001, quantity: 5, operator_id: OP_23 }],
      ['zero quantity', receive('TXN-401', 'A-12', 0)],
      ['negative quantity', receive('TXN-402', 'A-12', -5)],
      ['fractional quantity', receive('TXN-403', 'A-12', 1.5)],
      ['wrong operation for endpoint', receive('TXN-404', 'A-12', 5, { operation: 'PICK' })],
      ['bad client_ts', receive('TXN-405', 'A-12', 5, { client_ts: 'yesterday' })],
      ['same source and destination', move('TXN-406', 'A-12', 'A-12', 1)],
      ['missing from_bin', { transaction_id: 'TXN-407', operation: 'MOVE', to_bin: 'B-05', ...CAP_100_BATCH_001, quantity: 1, operator_id: OP_23 }],
    ];

    for (const [label, payload] of badPayloads) {
      const url = label === 'same source and destination' || label === 'missing from_bin'
        ? '/inventory/move'
        : '/inventory/receive';
      const result = await post(url, payload);
      expect(result.status, label).toBe(400);
      expect(result.body.error.code, label).toBe('VALIDATION_ERROR');
    }

    const malformedJson = await app.inject({
      method: 'POST',
      url: '/inventory/receive',
      payload: '{"transaction_id": ',
      headers: { 'content-type': 'application/json' },
    });
    expect(malformedJson.statusCode).toBe(400);
    expect(malformedJson.json().error.code).toBe('VALIDATION_ERROR');

    const count = await pool.query('SELECT COUNT(*)::int AS n FROM transactions');
    expect(count.rows[0].n).toBe(0);
  });

  it('rejects unknown bins with 404 and records the rejected attempt in the ledger', async () => {
    const result = await post('/inventory/receive', receive('TXN-501', 'Z-99', 5));
    expect(result.status).toBe(404);
    expect(result.body.error.code).toBe('BIN_NOT_FOUND');

    const ledger = await pool.query(
      "SELECT status, error_code, from_bin, to_bin FROM transactions WHERE transaction_id = 'TXN-501'",
    );
    expect(ledger.rows).toEqual([
      { status: 'REJECTED', error_code: 'BIN_NOT_FOUND', from_bin: null, to_bin: 'Z-99' },
    ]);
  });
});

describe('batch isolation and moves', () => {
  it('never mixes two batches in one bin and allows reuse only after the bin is empty', async () => {
    expect((await post('/inventory/receive', receive('TXN-601', 'A-12', 10))).status).toBe(200);

    const mixed = await post(
      '/inventory/receive',
      receive('TXN-602', 'A-12', 5, { ...CAP_100_BATCH_002 }),
    );
    expect(mixed.status).toBe(409);
    expect(mixed.body.error.code).toBe('BATCH_CONFLICT');
    expect((await get('/inventory/A-12')).body.quantity).toBe(10);

    // Empty the bin completely.
    const emptied = await post('/inventory/pick', pick('TXN-603', 'A-12', 10));
    expect(emptied.status).toBe(200);
    expect(emptied.body.bin).toMatchObject({ quantity: 0, product_id: null, batch_id: null });

    // Now a different batch is allowed.
    const reused = await post(
      '/inventory/receive',
      receive('TXN-604', 'A-12', 5, { ...CAP_100_BATCH_002 }),
    );
    expect(reused.status).toBe(200);
    expect(reused.body.bin).toMatchObject({ quantity: 5, ...CAP_100_BATCH_002 });

    const ledger = await get('/transactions/A-12');
    expect(ledger.body.count).toBe(4);
    expect(ledger.body.transactions[1]).toMatchObject({
      transaction_id: 'TXN-602',
      status: 'REJECTED',
      error_code: 'BATCH_CONFLICT',
    });
  });

  it('rejects moves that would oversell or mix batches and leaves both bins unchanged', async () => {
    expect((await post('/inventory/receive', receive('TXN-701', 'A-12', 20))).status).toBe(200);
    expect(
      (await post('/inventory/receive', receive('TXN-702', 'C-01', 5, { ...CAP_200_BATCH_002 })))
        .status,
    ).toBe(200);

    // Destination holds a different product/batch.
    const batchConflict = await post('/inventory/move', move('TXN-703', 'A-12', 'C-01', 5));
    expect(batchConflict.status).toBe(409);
    expect(batchConflict.body.error.code).toBe('BATCH_CONFLICT');
    expect((await get('/inventory/A-12')).body.quantity).toBe(20);
    expect((await get('/inventory/C-01')).body.quantity).toBe(5);

    // Source does not have enough stock.
    const insufficient = await post('/inventory/move', move('TXN-704', 'A-12', 'B-05', 25));
    expect(insufficient.status).toBe(409);
    expect(insufficient.body.error.code).toBe('INSUFFICIENT_STOCK');
    expect((await get('/inventory/A-12')).body.quantity).toBe(20);
    expect((await get('/inventory/B-05')).body.quantity).toBe(0);

    // Move the full quantity: source empties and loses its batch identity, destination gains it.
    const movedAll = await post('/inventory/move', move('TXN-705', 'A-12', 'B-05', 20));
    expect(movedAll.status).toBe(200);
    expect(movedAll.body.source).toMatchObject({ bin_code: 'A-12', quantity: 0, product_id: null, batch_id: null });
    expect(movedAll.body.destination).toMatchObject({ bin_code: 'B-05', quantity: 20, ...CAP_100_BATCH_001 });

    // Moving again from the now-empty source is a clean rejection.
    const fromEmpty = await post('/inventory/move', move('TXN-706', 'A-12', 'B-05', 1));
    expect(fromEmpty.status).toBe(409);
    expect(fromEmpty.body.error.code).toBe('INSUFFICIENT_STOCK');

    const ledger = await get('/transactions/A-12');
    const ids = ledger.body.transactions.map((t: any) => `${t.transaction_id}:${t.status}`);
    expect(ids).toEqual([
      'TXN-701:SUCCESS',
      'TXN-703:REJECTED',
      'TXN-704:REJECTED',
      'TXN-705:SUCCESS',
      'TXN-706:REJECTED',
    ]);
  });

  it('rejects picking with the wrong product/batch', async () => {
    await post('/inventory/receive', receive('TXN-801', 'A-12', 10));
    const wrong = await post(
      '/inventory/pick',
      pick('TXN-802', 'A-12', 1, { ...CAP_100_BATCH_002 }),
    );
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe('PRODUCT_BATCH_MISMATCH');
    expect((await get('/inventory/A-12')).body.quantity).toBe(10);
  });
});

describe('ledger immutability', () => {
  it('blocks DELETE and UPDATE of committed ledger rows at the database level', async () => {
    const created = await post('/inventory/receive', receive('TXN-901', 'A-12', 10));
    expect(created.status).toBe(200);

    await expect(
      pool.query("DELETE FROM transactions WHERE transaction_id = 'TXN-901'"),
    ).rejects.toThrow(/append-only/);

    await expect(
      pool.query("UPDATE transactions SET quantity = 1 WHERE transaction_id = 'TXN-901'"),
    ).rejects.toThrow(/append-only/);

    await expect(
      pool.query("UPDATE transactions SET status = 'REJECTED' WHERE transaction_id = 'TXN-901'"),
    ).rejects.toThrow(/append-only/);

    const rows = await pool.query(
      "SELECT quantity, status FROM transactions WHERE transaction_id = 'TXN-901'",
    );
    expect(rows.rows).toEqual([{ quantity: 10, status: 'SUCCESS' }]);
  });
});

describe('live SSE stream', () => {
  it('pushes committed changes within 1 second, emits two events for a move, and stays silent for replays/rejections', async () => {
    const liveApp = buildApp(pool);
    await liveApp.listen({ port: 0, host: '127.0.0.1' });
    const port = (liveApp.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    const controller = new AbortController();
    const events: Array<{ event: any; at: number }> = [];
    let buffer = '';

    const sseResponse = await fetch(`${base}/stream/inventory`, {
      signal: controller.signal,
      headers: { accept: 'text/event-stream' },
    });
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, idx).replace(/\r/g, '');
            buffer = buffer.slice(idx + 2);
            const data = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (data.length > 0) {
              events.push({ event: JSON.parse(data.join('\n')), at: Date.now() });
            }
          }
        }
      } catch {
        /* aborted at the end of the test */
      }
    })();

    const waitForEvents = async (count: number, timeoutMs = 3000): Promise<void> => {
      const start = Date.now();
      while (events.length < count) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Timed out waiting for ${count} SSE events (have ${events.length})`);
        }
        await sleep(10);
      }
    };

    const postLive = (url: string, payload: unknown) =>
      fetch(base + url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

    try {
      expect(sseResponse.status).toBe(200);
      expect(sseResponse.headers.get('content-type') ?? '').toContain('text/event-stream');

      // RECEIVE -> one event within 1s
      const sentAt = Date.now();
      expect((await postLive('/inventory/receive', receive('TXN-1001', 'A-12', 100))).status).toBe(200);
      await waitForEvents(1);
      expect(events[0]!.at - sentAt).toBeLessThan(1000);
      expect(events[0]!.event).toMatchObject({
        type: 'inventory.updated',
        seq: 1,
        transaction_id: 'TXN-1001',
        operation: 'RECEIVE',
        bin: { bin_code: 'A-12', quantity: 100, ...CAP_100_BATCH_001 },
      });

      // MOVE -> two events (source + destination)
      expect((await postLive('/inventory/move', move('TXN-1002', 'A-12', 'B-05', 20))).status).toBe(200);
      await waitForEvents(3);
      expect(events[1]!.event).toMatchObject({
        seq: 2,
        transaction_id: 'TXN-1002',
        operation: 'MOVE',
        bin: { bin_code: 'A-12', quantity: 80 },
      });
      expect(events[2]!.event).toMatchObject({
        seq: 2,
        transaction_id: 'TXN-1002',
        operation: 'MOVE',
        bin: { bin_code: 'B-05', quantity: 20 },
      });

      // Rejected pick -> no event
      const rejected = await postLive('/inventory/pick', pick('TXN-1003', 'A-12', 999));
      expect(rejected.status).toBe(409);

      // Idempotent retry of the committed MOVE -> same ack, no event
      const retry = await postLive('/inventory/move', move('TXN-1002', 'A-12', 'B-05', 20));
      expect(retry.status).toBe(200);
      expect(retry.headers.get('idempotent-replayed')).toBe('true');

      await sleep(250);
      expect(events).toHaveLength(3);
    } finally {
      controller.abort();
      await pump;
      await liveApp.close();
    }
  });
});
