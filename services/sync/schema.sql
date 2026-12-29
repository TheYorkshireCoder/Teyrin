-- Teyrin End-to-End Encrypted Sync & Chunked Backup Snapshots (D1)

CREATE TABLE IF NOT EXISTS sync_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  paid_through_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_devices (
  subscription_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, device_id)
);

CREATE TABLE IF NOT EXISTS sync_envelopes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  record_kind TEXT NOT NULL,
  revision INTEGER NOT NULL,
  device_id TEXT NOT NULL DEFAULT '',
  envelope_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (subscription_id, namespace_id, record_id, revision, device_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_envelopes_cursor
  ON sync_envelopes (subscription_id, namespace_id, seq);

CREATE INDEX IF NOT EXISTS idx_sync_envelopes_prune
  ON sync_envelopes (subscription_id, namespace_id, record_id, device_id);

CREATE TABLE IF NOT EXISTS sync_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  label TEXT NOT NULL,
  snapshot_kind TEXT,
  record_count INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'complete',
  envelopes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_snapshot_chunks (
  snapshot_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  chunk_json TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, chunk_index)
);
