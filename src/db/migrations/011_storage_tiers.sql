-- statement-break
CREATE TABLE IF NOT EXISTS quota_tiers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  monthly_price_usd_cents INTEGER CHECK (monthly_price_usd_cents > 0),
  yearly_price_usd_cents INTEGER CHECK (yearly_price_usd_cents > 0),
  CHECK (monthly_price_usd_cents IS NOT NULL OR yearly_price_usd_cents IS NOT NULL)
);
-- statement-break
INSERT OR IGNORE INTO quota_tiers (id, name, bytes, monthly_price_usd_cents, yearly_price_usd_cents)
  SELECT 'legacy-' || bytes,
         CASE
           WHEN bytes % 1000000000 = 0 THEN (bytes / 1000000000) || ' GB'
           WHEN bytes % 1000000 = 0 THEN (bytes / 1000000) || ' MB'
           ELSE bytes || ' bytes'
         END,
         bytes,
         MAX(CASE WHEN interval = 'month' THEN price_usd_cents END),
         MAX(CASE WHEN interval = 'year' THEN price_usd_cents END)
  FROM quota_offers
  GROUP BY bytes;
-- statement-break
UPDATE quota_orders SET
  plan_id = 'legacy-' || bytes,
  plan_name = CASE
    WHEN bytes % 1000000000 = 0 THEN (bytes / 1000000000) || ' GB'
    WHEN bytes % 1000000 = 0 THEN (bytes / 1000000) || ' MB'
    ELSE bytes || ' bytes'
  END
WHERE plan_id IS NULL;
-- statement-break
DELETE FROM quota_offers;
