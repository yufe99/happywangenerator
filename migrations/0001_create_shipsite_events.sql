-- Shipsite site-events table (migration 0001).
-- Additive only: creates the shipsite_events table and its indexes.
-- No row removal and no insert reaction live in this file; retention
-- is a separate operation that needs explicit owner authorization.
CREATE TABLE IF NOT EXISTS shipsite_events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  props TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  sid TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS shipsite_events_occurred_at_idx ON shipsite_events (occurred_at);
CREATE INDEX IF NOT EXISTS shipsite_events_name_idx ON shipsite_events (name);
CREATE INDEX IF NOT EXISTS shipsite_events_sid_idx ON shipsite_events (sid);
