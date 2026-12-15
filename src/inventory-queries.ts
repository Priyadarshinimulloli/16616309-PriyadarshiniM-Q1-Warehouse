import type { Pool } from 'pg';
import { toBinSnapshot, toLedgerEntry } from './serializers.js';
import type { BinRow, BinSnapshot, LedgerEntry, TransactionRow } from './types.js';

/**
 * Read the current snapshot of one bin.
 * Plain MVCC snapshot read: takes no locks, never blocks active writers.
 */
export async function getBinInventory(
  pool: Pool,
  binCode: string,
): Promise<BinSnapshot | null> {
  const result = await pool.query<BinRow>(
    `SELECT bin_code, plant, warehouse, zone, product_id, batch_id, quantity, updated_at
       FROM bins
      WHERE bin_code = $1`,
    [binCode],
  );
  const row = result.rows[0];
  return row ? toBinSnapshot(row) : null;
}

export interface BinLedger {
  bin: string;
  count: number;
  transactions: LedgerEntry[];
}

/**
 * Full immutable audit ledger for a bin: every receive, pick and move where the
 * bin was the source or the destination, including rejected attempts.
 * Ordered by the authoritative ledger sequence.
 */
export async function getBinTransactions(
  pool: Pool,
  binCode: string,
): Promise<BinLedger | null> {
  const exists = await pool.query('SELECT 1 FROM bins WHERE bin_code = $1', [binCode]);
  if (exists.rowCount === 0) return null;

  const result = await pool.query<TransactionRow>(
    `SELECT seq, transaction_id, operation, product_id, batch_id, from_bin, to_bin,
            quantity, operator_id, order_id, client_ts, server_ts, status,
            http_status, error_code, response_json
       FROM transactions
      WHERE (from_bin = $1 OR to_bin = $1)
        AND status IN ('SUCCESS', 'REJECTED')
      ORDER BY seq ASC`,
    [binCode],
  );

  const transactions = result.rows.map(toLedgerEntry);
  return { bin: binCode, count: transactions.length, transactions };
}
