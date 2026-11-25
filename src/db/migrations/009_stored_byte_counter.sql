-- statement-break
CREATE TABLE IF NOT EXISTS stored_byte_counter (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL
);
-- statement-break
INSERT OR IGNORE INTO stored_byte_counter (id, bytes)
  SELECT 1, (SELECT COALESCE(SUM(size), 0) FROM blobs)
  WHERE NOT EXISTS (SELECT 1 FROM stored_byte_counter WHERE id = 1);
-- statement-break
CREATE TRIGGER IF NOT EXISTS stored_byte_counter_insert AFTER INSERT ON blobs
BEGIN
  UPDATE stored_byte_counter SET bytes = bytes + NEW.size WHERE id = 1;
END;
-- statement-break
CREATE TRIGGER IF NOT EXISTS stored_byte_counter_delete AFTER DELETE ON blobs
BEGIN
  UPDATE stored_byte_counter SET bytes = bytes - OLD.size WHERE id = 1;
END;
-- statement-break
CREATE TRIGGER IF NOT EXISTS stored_byte_counter_update AFTER UPDATE OF size ON blobs
BEGIN
  UPDATE stored_byte_counter SET bytes = bytes + NEW.size - OLD.size WHERE id = 1;
END;
