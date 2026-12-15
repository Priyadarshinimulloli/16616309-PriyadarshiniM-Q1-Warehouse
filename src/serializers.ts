import type { BinRow, BinSnapshot, LedgerEntry, TransactionRow } from './types.js';

export function toBinSnapshot(row: BinRow): BinSnapshot {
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

export function toLedgerEntry(row: TransactionRow): LedgerEntry {
  return {
    seq: Number(row.seq),
    transaction_id: row.transaction_id,
    operation: row.operation,
    product_id: row.product_id,
    batch_id: row.batch_id,
    from_bin: row.from_bin,
    to_bin: row.to_bin,
    quantity: Number(row.quantity),
    operator_id: row.operator_id,
    order_id: row.order_id,
    client_ts: row.client_ts ? row.client_ts.toISOString() : null,
    server_ts: row.server_ts.toISOString(),
    status: row.status === 'REJECTED' ? 'REJECTED' : 'SUCCESS',
    error_code: row.error_code,
  };
}
