export type Operation = 'RECEIVE' | 'MOVE' | 'PICK';

export interface ReceiveRequest {
  transaction_id: string;
  operation: 'RECEIVE';
  bin: string;
  product_id: string;
  batch_id: string;
  quantity: number;
  operator_id: string;
  order_id: string | null;
  client_ts: string | null;
}

export interface PickRequest {
  transaction_id: string;
  operation: 'PICK';
  bin: string;
  product_id: string;
  batch_id: string;
  quantity: number;
  operator_id: string;
  order_id: string | null;
  client_ts: string | null;
}

export interface MoveRequest {
  transaction_id: string;
  operation: 'MOVE';
  from_bin: string;
  to_bin: string;
  product_id: string;
  batch_id: string;
  quantity: number;
  operator_id: string;
  order_id: string | null;
  client_ts: string | null;
}

export type InventoryRequest = ReceiveRequest | PickRequest | MoveRequest;

export interface BinRow {
  bin_code: string;
  plant: string;
  warehouse: string;
  zone: string;
  product_id: string | null;
  batch_id: string | null;
  quantity: number;
  updated_at: Date;
}

export interface BinSnapshot {
  bin_code: string;
  plant: string;
  warehouse: string;
  zone: string;
  product_id: string | null;
  batch_id: string | null;
  quantity: number;
  updated_at: string;
}

export type LedgerStatus = 'PENDING' | 'SUCCESS' | 'REJECTED';

export interface TransactionRow {
  seq: number;
  transaction_id: string;
  operation: Operation;
  product_id: string;
  batch_id: string;
  from_bin: string | null;
  to_bin: string | null;
  quantity: number;
  operator_id: string;
  order_id: string | null;
  client_ts: Date | null;
  server_ts: Date;
  status: LedgerStatus;
  http_status: number | null;
  error_code: string | null;
  response_json: unknown;
}

/** API representation of one immutable ledger row. */
export interface LedgerEntry {
  seq: number;
  transaction_id: string;
  operation: Operation;
  product_id: string;
  batch_id: string;
  from_bin: string | null;
  to_bin: string | null;
  quantity: number;
  operator_id: string;
  order_id: string | null;
  client_ts: string | null;
  server_ts: string;
  status: 'SUCCESS' | 'REJECTED';
  error_code: string | null;
}

/** Event published after a committed mutation changes at least one bin. */
export interface InventoryEvent {
  type: 'inventory.updated';
  seq: number;
  transaction_id: string;
  operation: Operation;
  bin: BinSnapshot;
  server_ts: string;
}
