ALTER TABLE quota_orders ADD COLUMN plan_id TEXT;
ALTER TABLE quota_orders ADD COLUMN plan_name TEXT;

CREATE INDEX IF NOT EXISTS quota_orders_open_by_plan
  ON quota_orders (pubkey, plan_id, interval, invoice_expires_at) WHERE paid_through IS NULL;
CREATE INDEX IF NOT EXISTS quota_orders_paid_expiry
  ON quota_orders (paid_through, pubkey) WHERE paid_through IS NOT NULL;
