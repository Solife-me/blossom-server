CREATE TABLE IF NOT EXISTS moderation_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blob TEXT NOT NULL UNIQUE,
  pubkey TEXT NOT NULL,
  type TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'flagged', 'approved', 'error')),
  score REAL,
  labels TEXT,
  detail TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  FOREIGN KEY (blob) REFERENCES blobs(sha256) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS moderation_queue_status_created ON moderation_queue (status, created);
CREATE INDEX IF NOT EXISTS moderation_queue_updated ON moderation_queue (updated);
