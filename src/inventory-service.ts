import type { Pool, PoolClient } from 'pg';
import { withTransaction } from './db.js';
import type { InventoryEventBus } from './events.js';
import type {
  BinRow,
  BinSnapshot,
  InventoryEvent,
  InventoryRequest,
  MoveRequest,
  PickRequest,
  ReceiveRequest,
  TransactionRow,
} from './types.js';

export interface MutationResult {
  httpStatus: number;
  body: unknown;
  /** True when this response replays a previously committed transaction_id. */
  replayed: boolean;
}

interface Rejection {
  code: string;
  httpStatus: number;
  message: string;
}

type OperationOutcome =
  | { rejected: Rejection }
  | { responseBody: unknown; snapshots: BinSnapshot[] };

interface InternalOutcome {
  result: MutationResult;
  events: InventoryEvent[];
}

function requireRow<T>(row: T | undefined, context: string): T {
  if (row === undefined) {
    throw new Error(`Expected a database row: ${context}`);
  }
  return row;
}

function toBinSnapshot(row: BinRow): BinSnapshot {
  return {
    bin_code: row.bin_code,
    plant: row.plant,
    warehouse: row.warehouse,
    zone: row.zone,
    product_id: row.product_id,
    batch_id: row.batch_id,
    quantity: Number(row.quantity),
    updated_at: row.updated_at.toISOString(),
  };
}

function errorBody(transactionId: string, code: string, message: string): unknown {
  return {
    error: { code, message },
    transaction_id: transactionId,
  };
}

function ledgerBins(request: InventoryRequest): {
  from_bin: string | null;
  to_bin: string | null;
} {
  switch (request.operation) {
    case 'RECEIVE':
      return { from_bin: null, to_bin: request.bin };
    case 'PICK':
      return { from_bin: request.bin, to_bin: null };
    case 'MOVE':
      return { from_bin: request.from_bin, to_bin: request.to_bin };
  }
}

/**
 * Two requests with the same transaction_id match when they describe the same
 * business intent. client_ts is deliberately excluded: a device retry may carry
 * a fresh timestamp (see the TXN-103 sample retry), and the timestamp is audit
 * metadata, never a stock decision input.
 */
function sameBusinessPayload(
  existing: TransactionRow,
  request: InventoryRequest,
  bins: { from_bin: string | null; to_bin: string | null },
): boolean {
  return (
    existing.operation === request.operation &&
    existing.product_id === request.product_id &&
    existing.batch_id === request.batch_id &&
    existing.from_bin === bins.from_bin &&
    existing.to_bin === bins.to_bin &&
    Number(existing.quantity) === request.quantity &&
    existing.operator_id === request.operator_id &&
    (existing.order_id ?? null) === (request.order_id ?? null)
  );
}

function snapshotFor(request: InventoryRequest, row: BinRow): unknown {
  const snapshot = toBinSnapshot(row);
  if (request.operation === 'MOVE') {
    // Caller replaces these placeholders with the actual source/destination pair.
    return snapshot;
  }
  return {
    transaction_id: request.transaction_id,
    operation: request.operation,
    status: 'SUCCESS',
    bin: snapshot,
  };
}

async function lockBin(client: PoolClient, binCode: string): Promise<BinRow | undefined> {
  const result = await client.query<BinRow>(
    `SELECT bin_code, plant, warehouse, zone, product_id, batch_id, quantity, updated_at
       FROM bins
      WHERE bin_code = $1
      FOR UPDATE`,
    [binCode],
  );
  return result.rows[0];
}

async function applyReceive(client: PoolClient, request: ReceiveRequest): Promise<OperationOutcome> {
  const bin = await lockBin(client, request.bin);
  if (!bin) {
    return {
      rejected: {
        code: 'BIN_NOT_FOUND',
        httpStatus: 404,
        message: `Bin ${request.bin} does not exist`,
      },
    };
  }

  if (
    bin.quantity > 0 &&
    (bin.product_id !== request.product_id || bin.batch_id !== request.batch_id)
  ) {
    return {
      rejected: {
        code: 'BATCH_CONFLICT',
        httpStatus: 409,
        message: `Bin ${request.bin} already holds ${bin.product_id}/${bin.batch_id}; it must be empty before receiving ${request.product_id}/${request.batch_id}`,
      },
    };
  }

  const newQuantity = bin.quantity + request.quantity;
  const updated = await client.query<BinRow>(
    `UPDATE bins
        SET product_id = $2, batch_id = $3, quantity = $4, updated_at = now()
      WHERE bin_code = $1
      RETURNING bin_code, plant, warehouse, zone, product_id, batch_id, quantity, updated_at`,
    [request.bin, request.product_id, request.batch_id, newQuantity],
  );
  const row = requireRow(updated.rows[0], `receive update for ${request.bin}`);
  const snapshot = toBinSnapshot(row);
  return { responseBody: snapshotFor(request, row), snapshots: [snapshot] };
}

async function applyPick(client: PoolClient, request: PickRequest): Promise<OperationOutcome> {
  const bin = await lockBin(client, request.bin);
  if (!bin) {
    return {
      rejected: {
        code: 'BIN_NOT_FOUND',
        httpStatus: 404,
        message: `Bin ${request.bin} does not exist`,
      },
    };
  }

  if (
    bin.quantity > 0 &&
    (bin.product_id !== request.product_id || bin.batch_id !== request.batch_id)
  ) {
    return {
      rejected: {
        code: 'PRODUCT_BATCH_MISMATCH',
        httpStatus: 409,
        message: `Bin ${request.bin} holds ${bin.product_id}/${bin.batch_id}, not ${request.product_id}/${request.batch_id}`,
      },
    };
  }

  if (bin.quantity < request.quantity) {
    return {
      rejected: {
        code: 'INSUFFICIENT_STOCK',
        httpStatus: 409,
        message: `Bin ${request.bin} has ${bin.quantity} units; cannot pick ${request.quantity}`,
      },
    };
  }

  const newQuantity = bin.quantity - request.quantity;
  const updated = await client.query<BinRow>(
    `UPDATE bins
        SET quantity = $2,
            product_id = CASE WHEN $2::bigint = 0 THEN NULL ELSE product_id END,
            batch_id   = CASE WHEN $2::bigint = 0 THEN NULL ELSE batch_id END,
            updated_at = now()
      WHERE bin_code = $1
      RETURNING bin_code, plant, warehouse, zone, product_id, batch_id, quantity, updated_at`,
    [request.bin, newQuantity],
  );
  const row = requireRow(updated.rows[0], `pick update for ${request.bin}`);
  const snapshot = toBinSnapshot(row);
  return { responseBody: snapshotFor(request, row), snapshots: [snapshot] };
}

async function applyMove(client: PoolClient, request: MoveRequest): Promise<OperationOutcome> {
  // Lock both bins in ascending bin_code order so concurrent moves can never deadlock.
  const firstCode = request.from_bin < request.to_bin ? request.from_bin : request.to_bin;
  const secondCode = request.from_bin < request.to_bin ? request.to_bin : request.from_bin;
  const first = await lockBin(client, firstCode);
  const second = await lockBin(client, secondCode);

  const rows = new Map<string, BinRow>();
  if (first) rows.set(first.bin_code, first);
  if (second) rows.set(second.bin_code, second);

  const source = rows.get(request.from_bin);
  if (!source) {
    return {
      rejected: {
        code: 'BIN_NOT_FOUND',
        httpStatus: 404,
        message: `Source bin ${request.from_bin} does not exist`,
      },
    };
  }
  const destination = rows.get(request.to_bin);
  if (!destination) {
    return {
      rejected: {
        code: 'BIN_NOT_FOUND',
        httpStatus: 404,
        message: `Destination bin ${request.to_bin} does not exist`,
      },
    };
  }

  if (
    source.quantity > 0 &&
    (source.product_id !== request.product_id || source.batch_id !== request.batch_id)
  ) {
    return {
      rejected: {
        code: 'PRODUCT_BATCH_MISMATCH',
        httpStatus: 409,
        message: `Source bin ${request.from_bin} holds ${source.product_id}/${source.batch_id}, not ${request.product_id}/${request.batch_id}`,
      },
    };
  }

  if (source.quantity < request.quantity) {
    return {
      rejected: {
        code: 'INSUFFICIENT_STOCK',
        httpStatus: 409,
        message: `Source bin ${request.from_bin} has ${source.quantity} units; cannot move ${request.quantity}`,
      },
    };
  }

  if (
    destination.quantity > 0 &&
    (destination.product_id !== request.product_id ||
      destination.batch_id !== request.batch_id)
  ) {
    return {
      rejected: {
        code: 'BATCH_CONFLICT',
        httpStatus: 409,
        message: `Destination bin ${request.to_bin} already holds ${destination.product_id}/${destination.batch_id}; it must be empty before receiving ${request.product_id}/${request.batch_id}`,
      },
    };
  }

  const sourceQuantity = source.quantity - request.quantity;
  const updatedSource = await client.query<BinRow>(
    `UPDATE bins
        SET quantity = $2,
            product_id = CASE WHEN $2::bigint = 0 THEN NULL ELSE product_id END,
            batch_id   = CASE WHEN $2::bigint = 0 THEN NULL ELSE batch_id END,
            updated_at = now()
      WHERE bin_code = $1
      RETURNING bin_code, plant, warehouse, zone, product_id, batch_id, quantity, updated_at`,
    [request.from_bin, sourceQuantity],
  );
  const sourceRow = requireRow(updatedSource.rows[0], `move debit for ${request.from_bin}`);

  const destinationQuantity = destination.quantity + request.quantity;
  const updatedDestination = await client.query<BinRow>(
    `UPDATE bins
        SET product_id = $2, batch_id = $3, quantity = $4, updated_at = now()
      WHERE bin_code = $1
      RETURNING bin_code, plant, warehouse, zone, product_id, batch_id, quantity, updated_at`,
    [request.to_bin, request.product_id, request.batch_id, destinationQuantity],
  );
  const destinationRow = requireRow(
    updatedDestination.rows[0],
    `move credit for ${request.to_bin}`,
  );

  const sourceSnapshot = toBinSnapshot(sourceRow);
  const destinationSnapshot = toBinSnapshot(destinationRow);
  return {
    responseBody: {
      transaction_id: request.transaction_id,
      operation: 'MOVE',
      status: 'SUCCESS',
      source: sourceSnapshot,
      destination: destinationSnapshot,
    },
    snapshots: [sourceSnapshot, destinationSnapshot],
  };
}

/**
 * Finalize the PENDING ledger row claimed at the start of the transaction.
 * The immutability trigger permits only this PENDING -> SUCCESS/REJECTED step.
 */
async function finalizeLedgerRow(
  client: PoolClient,
  transactionId: string,
  status: 'SUCCESS' | 'REJECTED',
  errorCode: string | null,
  httpStatus: number,
  body: unknown,
): Promise<{ seq: number; server_ts: string }> {
  const result = await client.query<{ seq: number; server_ts: Date }>(
    `UPDATE transactions
        SET status = $2,
            error_code = $3,
            http_status = $4,
            response_json = $5::json,
            server_ts = now()
      WHERE transaction_id = $1
      RETURNING seq, server_ts`,
    [transactionId, status, errorCode, httpStatus, JSON.stringify(body)],
  );
  const row = requireRow(result.rows[0], `finalize transaction ${transactionId}`);
  return { seq: row.seq, server_ts: row.server_ts.toISOString() };
}

/**
 * Execute one Receive / Pick / Move request.
 *
 * The whole operation is one database transaction:
 *   1. claim transaction_id in the append-only ledger (concurrent duplicates wait here)
 *   2. lock the bin row(s), check invariants, update stock
 *   3. finalize the ledger row (SUCCESS or REJECTED) with the exact response snapshot
 *   4. COMMIT; only after commit are SSE events published
 */
export async function executeInventoryTransaction(
  pool: Pool,
  request: InventoryRequest,
  eventBus?: InventoryEventBus,
): Promise<MutationResult> {
  const outcome = await withTransaction<InternalOutcome>(pool, async (client) => {
    const bins = ledgerBins(request);

    const claim = await client.query<{ transaction_id: string }>(
      `INSERT INTO transactions
         (transaction_id, operation, product_id, batch_id, from_bin, to_bin,
          quantity, operator_id, order_id, client_ts, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING')
       ON CONFLICT (transaction_id) DO NOTHING
       RETURNING transaction_id`,
      [
        request.transaction_id,
        request.operation,
        request.product_id,
        request.batch_id,
        bins.from_bin,
        bins.to_bin,
        request.quantity,
        request.operator_id,
        request.order_id,
        request.client_ts,
      ],
    );

    if (claim.rowCount === 0) {
      // A row with this transaction_id already exists (committed), or a concurrent
      // identical insert just committed while we were waiting on the unique index.
      const existing = await client.query<TransactionRow>(
        'SELECT * FROM transactions WHERE transaction_id = $1',
        [request.transaction_id],
      );
      const row = requireRow(existing.rows[0], `existing transaction ${request.transaction_id}`);

      if (row.status === 'PENDING') {
        throw new Error(`Transaction ${request.transaction_id} is unexpectedly still PENDING`);
      }

      if (!sameBusinessPayload(row, request, bins)) {
        return {
          result: {
            httpStatus: 409,
            body: errorBody(
              request.transaction_id,
              'IDEMPOTENCY_MISMATCH',
              'transaction_id was already used with a different payload',
            ),
            replayed: false,
          },
          events: [],
        };
      }

      const replayStatus =
        row.http_status ?? (row.status === 'SUCCESS' ? 200 : 409);
      return {
        result: { httpStatus: replayStatus, body: row.response_json, replayed: true },
        events: [],
      };
    }

    let operationOutcome: OperationOutcome;
    switch (request.operation) {
      case 'RECEIVE':
        operationOutcome = await applyReceive(client, request);
        break;
      case 'PICK':
        operationOutcome = await applyPick(client, request);
        break;
      case 'MOVE':
        operationOutcome = await applyMove(client, request);
        break;
    }

    if ('rejected' in operationOutcome) {
      const { code, httpStatus, message } = operationOutcome.rejected;
      const body = errorBody(request.transaction_id, code, message);
      await finalizeLedgerRow(client, request.transaction_id, 'REJECTED', code, httpStatus, body);
      return {
        result: { httpStatus, body, replayed: false },
        events: [],
      };
    }

    const finalized = await finalizeLedgerRow(
      client,
      request.transaction_id,
      'SUCCESS',
      null,
      200,
      operationOutcome.responseBody,
    );

    const events: InventoryEvent[] = operationOutcome.snapshots.map((bin) => ({
      type: 'inventory.updated',
      seq: finalized.seq,
      transaction_id: request.transaction_id,
      operation: request.operation,
      bin,
      server_ts: finalized.server_ts,
    }));

    return {
      result: { httpStatus: 200, body: operationOutcome.responseBody, replayed: false },
      events,
    };
  });

  // COMMIT has completed: safe to notify live subscribers.
  if (!outcome.result.replayed && outcome.events.length > 0) {
    eventBus?.publish(outcome.events);
  }

  return outcome.result;
}
