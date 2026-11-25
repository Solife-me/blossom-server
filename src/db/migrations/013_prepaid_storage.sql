-- statement-break
CREATE TABLE IF NOT EXISTS quota_prepaid_storage (
  pubkey TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  plan_name TEXT NOT NULL,
  paid_through INTEGER NOT NULL,
  carried_order_id TEXT,
  PRIMARY KEY (pubkey, plan_id, bytes)
);
-- statement-break
CREATE INDEX IF NOT EXISTS quota_prepaid_storage_expiry ON quota_prepaid_storage (paid_through, pubkey);
-- statement-break
CREATE VIEW IF NOT EXISTS quota_paid_capacity AS
  SELECT pubkey, plan_id, bytes, plan_name, paid_through, NULL AS legacy_order_id
    FROM quota_prepaid_storage
  UNION ALL
  SELECT o.pubkey, o.plan_id, o.bytes, o.plan_name, o.paid_through, o.id
    FROM quota_orders AS o
    WHERE o.quantity IS NULL AND o.paid_through IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM quota_prepaid_storage AS p
        WHERE p.pubkey = o.pubkey AND p.plan_id = o.plan_id AND p.bytes = o.bytes AND p.carried_order_id = o.id
      );
