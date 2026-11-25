ALTER TABLE quota_orders ADD COLUMN quantity INTEGER CHECK (quantity > 0);

CREATE INDEX IF NOT EXISTS quota_orders_legacy_plan
  ON quota_orders (pubkey, plan_id, bytes, paid_through DESC, id)
  WHERE quantity IS NULL AND paid_through IS NOT NULL;
