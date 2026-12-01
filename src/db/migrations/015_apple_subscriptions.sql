-- statement-break
CREATE TABLE IF NOT EXISTS quota_apple_subscription_owners (
  environment TEXT NOT NULL,
  original_id TEXT NOT NULL,
  pubkey TEXT NOT NULL REFERENCES quota_apple_accounts(pubkey),
  PRIMARY KEY (environment, original_id)
);
-- statement-break
CREATE INDEX IF NOT EXISTS quota_apple_subscription_owner_pubkey
  ON quota_apple_subscription_owners (pubkey, environment, original_id);
-- statement-break
CREATE TABLE IF NOT EXISTS quota_apple_subscription_periods (
  environment TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  original_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  plan_name TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  purchased_at INTEGER NOT NULL,
  transaction_signed_at INTEGER NOT NULL,
  status_signed_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'grace_period', 'billing_retry', 'expired', 'revoked')),
  expires_at INTEGER NOT NULL,
  will_auto_renew INTEGER CHECK (will_auto_renew IN (0, 1)),
  PRIMARY KEY (environment, transaction_id)
);
-- statement-break
CREATE INDEX IF NOT EXISTS quota_apple_subscription_periods_lineage
  ON quota_apple_subscription_periods (environment, original_id, purchased_at DESC);
-- statement-break
CREATE TABLE IF NOT EXISTS quota_apple_history_cursor (
  environment TEXT PRIMARY KEY,
  through_ms INTEGER NOT NULL
);
-- statement-break
CREATE VIEW IF NOT EXISTS quota_current_apple_subscription AS
  SELECT * FROM (
    SELECT o.pubkey, p.*,
      ROW_NUMBER() OVER (
        PARTITION BY o.pubkey ORDER BY p.purchased_at DESC, LENGTH(p.transaction_id) DESC, p.transaction_id DESC
      ) AS current_rank
    FROM quota_apple_subscription_owners AS o
    JOIN quota_apple_subscription_periods AS p USING (environment, original_id)
    JOIN quota_apple_environment AS e USING (environment)
  ) WHERE current_rank = 1;
-- statement-break
CREATE VIEW IF NOT EXISTS quota_prepaid_capacity AS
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
-- statement-break
DROP VIEW IF EXISTS quota_paid_capacity;
-- statement-break
CREATE VIEW quota_paid_capacity AS
  SELECT * FROM quota_prepaid_capacity
  UNION ALL
  SELECT pubkey, plan_id, bytes, plan_name, expires_at / 1000, NULL
    FROM quota_current_apple_subscription WHERE state IN ('active', 'grace_period');
