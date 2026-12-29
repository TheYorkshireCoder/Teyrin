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

CREATE TABLE IF NOT EXISTS sync_vault_members (
  subscription_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, namespace_id, device_id)
);

-- Opt-in Cloud Connectors for standalone mobile Cloud Chat (Phase S2.5 / Phase B).
-- Credentials are envelope-encrypted under CLOUD_CONNECTOR_MASTER_KEY and
-- strictly separated from E2EE sync blobs; desktop-only tokens are never
-- auto-uploaded. Scoped strictly by (subscription_id, owner_id) so team
-- colleagues never share credentials.
CREATE TABLE IF NOT EXISTS cloud_connectors (
  subscription_id TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  connector_id TEXT NOT NULL,
  provider_kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  endpoint_url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  zdr_required INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  secret_revision INTEGER NOT NULL DEFAULT 1,
  encrypted_secret_json TEXT,
  cached_tools_json TEXT NOT NULL DEFAULT '[]',
  last_tested_at TEXT,
  refresh_lock_owner TEXT,
  refresh_lock_until INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, owner_id, connector_id)
);

-- Short-lived single-use commit tokens for two-phase safe /demote handback.
-- Bound to (subscription_id, owner_id, connector_id, secret_revision) so the
-- cloud copy is deleted ONLY after Desktop confirms safeStorage persistence.
CREATE TABLE IF NOT EXISTS connector_demote_tokens (
  subscription_id TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  connector_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  secret_revision INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, owner_id, connector_id)
);

-- Digest-pinned Rule 3 approvals for write/send/delete/unannotated cloud connector actions.
-- `args_json` (and `result_json` if ever stored) are AES-256-GCM encrypted at rest
-- under CLOUD_CONNECTOR_MASTER_KEY bound to (subscription_id, owner_id, approval_id), and
-- immediately wiped (`args_json = '{}'`, `result_json = NULL`) upon resolution or expiry.
CREATE TABLE IF NOT EXISTS cloud_connector_approvals (
  approval_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  connector_id TEXT NOT NULL,
  connector_name TEXT NOT NULL,
  connector_revision INTEGER NOT NULL DEFAULT 1,
  provider_kind TEXT NOT NULL DEFAULT 'remote_mcp',
  endpoint_url TEXT,
  conversation_id TEXT,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  args_digest TEXT NOT NULL,
  summary TEXT NOT NULL,
  zdr_required INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  result_json TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_cloud_connector_approvals_sub
  ON cloud_connector_approvals (subscription_id, owner_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_cloud_connector_approvals_conn
  ON cloud_connector_approvals (subscription_id, owner_id, connector_id, status);

-- Zero-Content Push Notification Device Registry (Wave 2 Phase D).
-- Push tokens are AES-256-GCM encrypted at rest via HKDF-SHA256 from
-- CLOUD_CONNECTOR_MASTER_KEY bound to (subscription_id, owner_id, device_id).
CREATE TABLE IF NOT EXISTS push_devices (
  subscription_id TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  push_token_encrypted TEXT NOT NULL,
  apns_environment TEXT NOT NULL DEFAULT 'production',
  enabled INTEGER NOT NULL DEFAULT 1,
  quiet_hours_start INTEGER,
  quiet_hours_end INTEGER,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, owner_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_push_devices_sub
  ON push_devices (subscription_id, owner_id, enabled);

-- 24/7 Cloud Chief of Staff Scheduled Briefings (Wave 2 Phase D).
-- Strictly read-only scheduled briefings; sensitive config metadata (title,
-- promptTemplate, weatherLocation) is encrypted in `encrypted_config_json`
-- bound to (subscription_id, owner_id, id), and generated outputs are
-- encrypted at rest in cloud_briefing_runs and retained for 30 days.
CREATE TABLE IF NOT EXISTS cloud_briefings (
  id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  schedule_kind TEXT NOT NULL,
  hour_utc INTEGER NOT NULL,
  minute_utc INTEGER NOT NULL,
  local_hour INTEGER,
  local_minute INTEGER,
  day_of_week INTEGER,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  enabled INTEGER NOT NULL DEFAULT 1,
  paused_reason TEXT,
  include_weather INTEGER NOT NULL DEFAULT 0,
  weather_location TEXT,
  include_connector_ids_json TEXT NOT NULL DEFAULT '[]',
  prompt_template TEXT,
  encrypted_config_json TEXT,
  claim_owner TEXT,
  claim_until INTEGER,
  last_run_at TEXT,
  next_run_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, owner_id, id)
);

CREATE INDEX IF NOT EXISTS idx_cloud_briefings_due
  ON cloud_briefings (enabled, next_run_at, claim_until);

CREATE INDEX IF NOT EXISTS idx_cloud_briefings_paused
  ON cloud_briefings (enabled, paused_reason);

CREATE TABLE IF NOT EXISTS cloud_briefing_runs (
  id TEXT PRIMARY KEY,
  briefing_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  encrypted_content_json TEXT NOT NULL,
  summary_title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cloud_briefing_runs_sub
  ON cloud_briefing_runs (subscription_id, owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cloud_briefing_runs_briefing
  ON cloud_briefing_runs (subscription_id, owner_id, briefing_id);

CREATE INDEX IF NOT EXISTS idx_cloud_briefing_runs_expires
  ON cloud_briefing_runs (expires_at);
