-- statement-break
CREATE TABLE IF NOT EXISTS quota_apple_subscription_polling (
  environment TEXT NOT NULL,
  original_id TEXT NOT NULL,
  next_check_ms INTEGER NOT NULL,
  PRIMARY KEY (environment, original_id)
);
