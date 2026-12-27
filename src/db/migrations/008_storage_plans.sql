ALTER TABLE owners ADD COLUMN protected_until INTEGER;
CREATE INDEX IF NOT EXISTS owners_protected_blob ON owners (blob, protected_until) WHERE protected_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS quota_offers (
  interval TEXT PRIMARY KEY CHECK (interval IN ('month', 'year')),
  price_usd_cents INTEGER NOT NULL CHECK (price_usd_cents > 0),
  bytes INTEGER NOT NULL CHECK (bytes > 0)
);

CREATE TABLE IF NOT EXISTS quota_grants (
  pubkey TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes > 0)
);

CREATE TABLE IF NOT EXISTS quota_orders (
  id TEXT NOT NULL,
  pubkey TEXT NOT NULL,
  interval TEXT NOT NULL CHECK (interval IN ('month', 'year')),
  price_usd_cents INTEGER NOT NULL CHECK (price_usd_cents > 0),
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  duration_seconds INTEGER NOT NULL,
  amount_sats INTEGER NOT NULL CHECK (amount_sats > 0),
  payment_hash TEXT NOT NULL UNIQUE,
  invoice TEXT NOT NULL,
  invoice_expires_at INTEGER NOT NULL,
  paid_through INTEGER,
  PRIMARY KEY (pubkey, id)
);
CREATE INDEX IF NOT EXISTS quota_orders_account ON quota_orders (pubkey, paid_through);
CREATE INDEX IF NOT EXISTS quota_orders_pending ON quota_orders (invoice_expires_at, payment_hash) WHERE paid_through IS NULL;
