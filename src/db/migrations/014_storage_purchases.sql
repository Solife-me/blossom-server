-- statement-break
CREATE TABLE IF NOT EXISTS quota_prepaid_baseline (
  pubkey TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  plan_name TEXT NOT NULL,
  paid_through INTEGER NOT NULL,
  carried_order_id TEXT,
  PRIMARY KEY (pubkey, plan_id, bytes)
);
-- statement-break
INSERT OR IGNORE INTO quota_prepaid_baseline
  SELECT pubkey, plan_id, bytes, plan_name, paid_through, carried_order_id FROM quota_prepaid_storage;
-- statement-break
CREATE TABLE IF NOT EXISTS quota_purchase_events (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('lightning', 'apple')),
  purchase_id TEXT NOT NULL,
  pubkey TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  plan_name TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0),
  confirmed_at INTEGER,
  in_prepaid INTEGER NOT NULL CHECK (in_prepaid IN (0, 1)),
  UNIQUE (provider, purchase_id)
);
-- statement-break
CREATE INDEX IF NOT EXISTS quota_purchase_events_plan ON quota_purchase_events (pubkey, plan_id, bytes, confirmed_at, id) WHERE in_prepaid = 1;
-- statement-break
-- Earlier settlements are already reflected in the baseline or legacy orders.
INSERT OR IGNORE INTO quota_purchase_events (provider, purchase_id, pubkey, plan_id, bytes, plan_name, duration_seconds, in_prepaid)
  SELECT 'lightning', payment_hash, pubkey, plan_id, bytes, plan_name, duration_seconds, 0
  FROM quota_orders WHERE paid_through IS NOT NULL;
-- statement-break
CREATE TABLE IF NOT EXISTS quota_apple_environment (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  environment TEXT NOT NULL CHECK (environment IN ('Production', 'Sandbox'))
);
-- statement-break
CREATE TABLE IF NOT EXISTS quota_apple_offer (
  product_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  plan_name TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0)
);
-- statement-break
CREATE TABLE IF NOT EXISTS quota_apple_accounts (
  pubkey TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
-- statement-break
CREATE TABLE IF NOT EXISTS quota_apple_refund_state (
  transaction_id TEXT PRIMARY KEY,
  signed_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL CHECK (revoked IN (0, 1))
);
