import type {
  MoveRequest,
  PickRequest,
  ReceiveRequest,
  Operation,
} from './types.js';

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})$/;
const MAX_QUANTITY = 1_000_000_000_000; // 1e12: keeps totals safely inside JS safe integers

const LIMITS = {
  transactionId: 128,
  code: 64,
  operatorId: 64,
  orderId: 128,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
  errors: string[],
): string | null {
  const value = body[field];
  if (typeof value !== 'string' || value.length === 0) {
    errors.push(`${field} must be a non-empty string`);
    return null;
  }
  if (value.length > maxLength) {
    errors.push(`${field} must be at most ${maxLength} characters`);
    return null;
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
  errors: string[],
): string | null {
  const value = body[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    errors.push(`${field} must be a non-empty string when provided`);
    return null;
  }
  if (value.length > maxLength) {
    errors.push(`${field} must be at most ${maxLength} characters`);
    return null;
  }
  return value;
}

interface CommonFields {
  transaction_id: string;
  product_id: string;
  batch_id: string;
  quantity: number;
  operator_id: string;
  order_id: string | null;
  client_ts: string | null;
}

function parseCommon(
  operation: Operation,
  body: unknown,
  errors: string[],
): CommonFields | null {
  if (!isRecord(body)) {
    errors.push('request body must be a JSON object');
    return null;
  }

  const providedOperation = body.operation;
  if (providedOperation !== undefined && providedOperation !== operation) {
    errors.push(`operation must be "${operation}" for this endpoint`);
  }

  const transaction_id = requireString(body, 'transaction_id', LIMITS.transactionId, errors);
  const product_id = requireString(body, 'product_id', LIMITS.code, errors);
  const batch_id = requireString(body, 'batch_id', LIMITS.code, errors);
  const operator_id = requireString(body, 'operator_id', LIMITS.operatorId, errors);
  const order_id = optionalString(body, 'order_id', LIMITS.orderId, errors);

  let quantity: number | null = null;
  const rawQuantity = body.quantity;
  if (
    typeof rawQuantity !== 'number' ||
    !Number.isInteger(rawQuantity) ||
    rawQuantity <= 0 ||
    rawQuantity > MAX_QUANTITY
  ) {
    errors.push('quantity must be a positive integer');
  } else {
    quantity = rawQuantity;
  }

  let client_ts: string | null = null;
  const rawTs = body.client_ts;
  if (rawTs !== undefined && rawTs !== null) {
    if (typeof rawTs !== 'string' || !ISO_TS.test(rawTs) || Number.isNaN(Date.parse(rawTs))) {
      errors.push(
        'client_ts must be an ISO-8601 timestamp with timezone, e.g. 2026-11-10T09:00:00+05:30',
      );
    } else {
      client_ts = rawTs;
    }
  }

  if (!transaction_id || !product_id || !batch_id || !operator_id || quantity === null) {
    return null;
  }
  return { transaction_id, product_id, batch_id, quantity, operator_id, order_id, client_ts };
}

export function validateReceive(body: unknown): ValidationResult<ReceiveRequest> {
  const errors: string[] = [];
  const common = parseCommon('RECEIVE', body, errors);
  let bin: string | null = null;
  if (isRecord(body)) {
    bin = requireString(body, 'bin', LIMITS.code, errors);
  }
  if (errors.length > 0 || !common || !bin) return { ok: false, errors };
  return { ok: true, value: { ...common, operation: 'RECEIVE', bin } };
}

export function validatePick(body: unknown): ValidationResult<PickRequest> {
  const errors: string[] = [];
  const common = parseCommon('PICK', body, errors);
  let bin: string | null = null;
  if (isRecord(body)) {
    bin = requireString(body, 'bin', LIMITS.code, errors);
  }
  if (errors.length > 0 || !common || !bin) return { ok: false, errors };
  return { ok: true, value: { ...common, operation: 'PICK', bin } };
}

export function validateMove(body: unknown): ValidationResult<MoveRequest> {
  const errors: string[] = [];
  const common = parseCommon('MOVE', body, errors);
  let from_bin: string | null = null;
  let to_bin: string | null = null;
  if (isRecord(body)) {
    from_bin = requireString(body, 'from_bin', LIMITS.code, errors);
    to_bin = requireString(body, 'to_bin', LIMITS.code, errors);
    if (from_bin && to_bin && from_bin === to_bin) {
      errors.push('from_bin and to_bin must be different bins');
    }
  }
  if (errors.length > 0 || !common || !from_bin || !to_bin) return { ok: false, errors };
  return { ok: true, value: { ...common, operation: 'MOVE', from_bin, to_bin } };
}
