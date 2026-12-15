-- Resilient Warehouse Material Flow Engine - schema
-- Runs automatically the first time the PostgreSQL container initialises its volume.

-- ---------------------------------------------------------------------------
-- bins: current state of every physical bin.
-- A bin holds at most one (product_id, batch_id). An empty bin (quantity = 0)
-- has no identity and can be reused by a different product/batch.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bins (
  bin_code    text PRIMARY KEY,
  plant       text NOT NULL,
  warehouse   text NOT NULL,
  zone        text NOT NULL,
  product_id  text,
  batch_id    text,
  quantity    bigint NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bins_identity_pair CHECK ((product_id IS NULL) = (batch_id IS NULL)),
  CONSTRAINT bins_empty_has_no_identity CHECK ((quantity = 0) = (product_id IS NULL))
);

-- ---------------------------------------------------------------------------
-- transactions: append-only audit ledger AND idempotency record.
-- transaction_id is the client-generated idempotency key.
-- A row is inserted as PENDING inside the mutation transaction, finalized to
-- SUCCESS or REJECTED before COMMIT, and never modified again.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS transactions (
  seq            bigserial UNIQUE,
  transaction_id text PRIMARY KEY,
  operation      text NOT NULL CHECK (operation IN ('RECEIVE', 'MOVE', 'PICK')),
  product_id     text NOT NULL,
  batch_id       text NOT NULL,
  -- from_bin / to_bin intentionally have no FK to bins: rejected attempts for an
  -- unknown bin must still be recordable in the append-only ledger.
  from_bin       text,
  to_bin         text,
  quantity       bigint NOT NULL CHECK (quantity > 0),
  operator_id    text NOT NULL,
  order_id       text,
  client_ts      timestamptz,
  server_ts      timestamptz NOT NULL DEFAULT now(),
  status         text NOT NULL CHECK (status IN ('PENDING', 'SUCCESS', 'REJECTED')),
  http_status    smallint CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
  error_code     text,
  -- json (not jsonb) preserves key order so a replayed acknowledgement is byte-identical.
  response_json  json NOT NULL DEFAULT '{}'::json,
  CONSTRAINT transactions_operation_bins CHECK (
    (operation = 'RECEIVE' AND from_bin IS NULL AND to_bin IS NOT NULL) OR
    (operation = 'PICK'    AND from_bin IS NOT NULL AND to_bin IS NULL) OR
    (operation = 'MOVE'    AND from_bin IS NOT NULL AND to_bin IS NOT NULL AND from_bin <> to_bin)
  )
);

CREATE INDEX IF NOT EXISTS transactions_from_bin_idx ON transactions (from_bin, seq);
CREATE INDEX IF NOT EXISTS transactions_to_bin_idx ON transactions (to_bin, seq);

-- ---------------------------------------------------------------------------
-- Ledger immutability guard.
-- The only UPDATE allowed is finalizing a PENDING row to SUCCESS/REJECTED,
-- without changing any business field. DELETE is always rejected.
-- (Committed rows are final; history can never be overwritten.)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION transactions_guard_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'transactions ledger is append-only: DELETE is not allowed';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'PENDING'
       AND NEW.status IN ('SUCCESS', 'REJECTED')
       AND NEW.transaction_id = OLD.transaction_id
       AND NEW.operation = OLD.operation
       AND NEW.product_id = OLD.product_id
       AND NEW.batch_id = OLD.batch_id
       AND NEW.from_bin IS NOT DISTINCT FROM OLD.from_bin
       AND NEW.to_bin IS NOT DISTINCT FROM OLD.to_bin
       AND NEW.quantity = OLD.quantity
       AND NEW.operator_id = OLD.operator_id
       AND NEW.order_id IS NOT DISTINCT FROM OLD.order_id
       AND NEW.client_ts IS NOT DISTINCT FROM OLD.client_ts
    THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'transactions ledger is append-only: only finalizing a PENDING row is allowed';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS transactions_immutable ON transactions;
CREATE TRIGGER transactions_immutable
  BEFORE UPDATE OR DELETE ON transactions
  FOR EACH ROW
  EXECUTE FUNCTION transactions_guard_immutable();
