-- Teyrin billing. No names, email addresses or payment details are held here;
-- the payment provider keeps those.
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  claim_hash TEXT,
  customer_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  seats INTEGER NOT NULL,
  status TEXT NOT NULL,
  paid_through INTEGER NOT NULL,
  event_at TEXT NOT NULL,
  cycle_anchor INTEGER,
  price_id TEXT,
  allowance_micro_usd INTEGER
);
-- Not unique: someone can pay twice from one link, and both must be recorded.
CREATE INDEX IF NOT EXISTS subscriptions_claim
  ON subscriptions (claim_hash);
CREATE INDEX IF NOT EXISTS subscriptions_customer
  ON subscriptions (customer_id);
CREATE TABLE IF NOT EXISTS devices (
  subscription_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  device_kind TEXT,
  PRIMARY KEY (subscription_id, device_id)
);
CREATE TABLE IF NOT EXISTS activation_codes (
  code_hash TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
-- Spending on included models: one running total for each paid period, in
-- millionths of a US dollar. Nothing about what was asked or when is kept.
CREATE TABLE IF NOT EXISTS model_spending (
  subscription_id TEXT NOT NULL,
  period INTEGER NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, period)
);
-- Short-lived reservations expire automatically if a stream stops unexpectedly.
CREATE TABLE IF NOT EXISTS model_reservations (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  period INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  source TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  five_hour_key INTEGER,
  week_key INTEGER,
  consent_id TEXT
);
CREATE INDEX IF NOT EXISTS model_reservations_sub
  ON model_reservations (subscription_id, period, source, expires_at);
-- Rolling 5-hour and weekly pacing totals (micro-USD) per subscription.
CREATE TABLE IF NOT EXISTS model_window_spending (
  subscription_id TEXT NOT NULL,
  bucket_kind TEXT NOT NULL,
  bucket_key INTEGER NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, bucket_kind, bucket_key)
);
-- Optional prepaid overflow credit balance (micro-USD) per subscription.
CREATE TABLE IF NOT EXISTS top_up_credits (
  subscription_id TEXT PRIMARY KEY,
  balance INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS top_up_transactions (
  transaction_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  paid_total INTEGER,
  created_at INTEGER NOT NULL
);
-- Daily fair-use counter for always-on free models, keyed only by a hash.
CREATE TABLE IF NOT EXISTS free_spending (
  subject_hash TEXT NOT NULL,
  day_key INTEGER NOT NULL,
  used INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (subject_hash, day_key)
);
-- Strictly hash-free daily aggregate counts for 7-day free-tier statistics
-- (zero IP hashes, device IDs, or PII; pruned after 30 days).
CREATE TABLE IF NOT EXISTS free_daily_totals (
  day_key INTEGER PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  unique_subjects INTEGER NOT NULL DEFAULT 0
);
-- Persistent deduplication ledger for owner subscription alerts (stores only
-- opaque deduplication keys and timestamps; never PII; pruned after 90 days).
CREATE TABLE IF NOT EXISTS owner_alert_events (
  dedup_key TEXT PRIMARY KEY,
  sent_at INTEGER NOT NULL
);
-- Marks settled reservations so late replies are still charged once.
CREATE TABLE IF NOT EXISTS settled_reservations (
  id TEXT PRIMARY KEY,
  settled_at INTEGER NOT NULL
);
-- Tracks refunded or charged-back top-up adjustments idempotently.
CREATE TABLE IF NOT EXISTS top_up_refunds (
  adjustment_id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
-- Maps Stripe payment_intent / charge IDs to subscriptions so full refunds and
-- disputes arriving up to 60 days later always revoke the right subscription
-- (and never revoke a subscription whose current paid period is newer).
CREATE TABLE IF NOT EXISTS subscription_charges (
  payment_key TEXT PRIMARY KEY,
  subscription_id TEXT,
  customer_id TEXT,
  created_at INTEGER NOT NULL,
  period_end INTEGER
);
-- Tracks full refunds and disputes so stale subscription updates for the same
-- refunded billing period cannot revive AI access.
CREATE TABLE IF NOT EXISTS revoked_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  revoked_through INTEGER NOT NULL,
  reason TEXT NOT NULL,
  revoked_at INTEGER NOT NULL
);
-- Holds refunds and disputes whose payment event (top-up checkout or invoice)
-- has not arrived yet, so out-of-order delivery never cancels the wrong plan
-- or leaves refunded top-up credit unclawed.
CREATE TABLE IF NOT EXISTS pending_refunds (
  adjustment_id TEXT PRIMARY KEY,
  charge_id TEXT,
  payment_intent TEXT,
  customer_id TEXT,
  refund_type TEXT NOT NULL,
  charge_total INTEGER,
  cumulative_refund_total INTEGER,
  event_at TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_refunds_pi
  ON pending_refunds (payment_intent);
CREATE INDEX IF NOT EXISTS pending_refunds_ch
  ON pending_refunds (charge_id);
-- Explicit owner-authorised prepaid top-up caps (prevents silent debits).
CREATE TABLE IF NOT EXISTS top_up_consents (
  consent_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  cap_micro_usd INTEGER NOT NULL,
  used_micro_usd INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
-- Audit journal for prepaid credit transferred across cancelled -> fresh subscriptions.
CREATE TABLE IF NOT EXISTS top_up_credit_transfers (
  transfer_id TEXT PRIMARY KEY,
  from_subscription_id TEXT NOT NULL,
  to_subscription_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS top_up_transfers_from
  ON top_up_credit_transfers (from_subscription_id);
CREATE INDEX IF NOT EXISTS top_up_transfers_to
  ON top_up_credit_transfers (to_subscription_id);
-- Exception queue for ambiguous or held prepaid credit transfers awaiting reconciliation.
CREATE TABLE IF NOT EXISTS top_up_transfer_exceptions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  to_subscription_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  candidate_subscriptions TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Mobile in-app subscriptions (Apple StoreKit 2 & Google Play Billing).
-- Verified directly without third-party billing SDKs or user tracking.
CREATE TABLE IF NOT EXISTS store_subscriptions (
  store TEXT NOT NULL,
  external_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  purchase_token TEXT,
  latest_transaction_id TEXT,
  consumption_consent INTEGER NOT NULL DEFAULT 0,
  app_account_token TEXT,
  account_secret_hash TEXT,
  retired_at INTEGER,
  replaced_by_external_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (store, external_id)
);
CREATE INDEX IF NOT EXISTS store_subscriptions_sub
  ON store_subscriptions (subscription_id);
-- Short-lived one-time transfer codes minted by an active device so the owner
-- can authorise another device without relying on plaintext receipt tokens.
CREATE TABLE IF NOT EXISTS store_transfer_codes (
  code_hash TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  created_by_device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS store_transfer_codes_sub
  ON store_transfer_codes (subscription_id);
-- Rolling window of failed transfer-code guesses per subscription (5 per 15 min)
-- so brute-forcing a one-time transfer code is blocked and invalidates active codes.
CREATE TABLE IF NOT EXISTS store_transfer_code_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL,
  attempted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS store_transfer_code_attempts_sub
  ON store_transfer_code_attempts (subscription_id, attempted_at);
-- Rolling window of mobile device reclaims ("Move my plan to this phone")
-- capped at 3 per 30 days per subscription so reinstall recovery works without
-- enabling account sharing.
CREATE TABLE IF NOT EXISTS store_device_reclaims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL,
  new_device_id TEXT NOT NULL,
  reclaimed_at INTEGER NOT NULL,
  reclaim_token TEXT
);
CREATE INDEX IF NOT EXISTS store_device_reclaims_sub
  ON store_device_reclaims (subscription_id, reclaimed_at);
CREATE INDEX IF NOT EXISTS store_device_reclaims_token
  ON store_device_reclaims (subscription_id, reclaim_token);
-- Cross-worker short-lived lease per subscription during a mobile device reclaim
-- so concurrent different-phone reclaims across separate Worker isolates reject
-- cleanly with 409 reclaim_in_progress (0 moves burned).
CREATE TABLE IF NOT EXISTS store_reclaim_leases (
  subscription_id TEXT PRIMARY KEY,
  holder_device_id TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
-- Audit record of mobile store refunds/revocations/voids, including historical
-- refunds of older billing periods that do not cancel the active current month.
CREATE TABLE IF NOT EXISTS store_refund_history (
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  transaction_id TEXT,
  expires_date INTEGER,
  reason TEXT NOT NULL,
  revoked INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS store_refund_history_sub
  ON store_refund_history (subscription_id);
-- Idempotency deduplication table for App Store Server Notifications V2 and
-- Google Play Real-Time Developer Notifications (RTDN). Tracks in-progress vs
-- completed processing so failed attempts can recover safely on retry.
CREATE TABLE IF NOT EXISTS store_webhook_events (
  store TEXT NOT NULL,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (store, event_id)
);
-- Per-subscription hourly rate limits for hosted media endpoints (e.g. FLUX images).
-- Keyed only by a hash; nothing about prompts or media content is stored.
CREATE TABLE IF NOT EXISTS media_rate_limits (
  subject_hash TEXT NOT NULL,
  hour_key INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (subject_hash, hour_key)
);
-- Passkeys that sign in to a plan. sealed_key is the key to the person's synced
-- chats, locked on their device with a secret only the passkey gives. Teyrin
-- has no way to open it. owner is a one-way code made from that same key: it
-- keeps people on one team plan apart.
CREATE TABLE IF NOT EXISTS passkeys (
  credential_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  public_key TEXT NOT NULL,
  sealed_key TEXT,
  made_on TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS passkeys_owner
  ON passkeys (subscription_id, owner);
-- A sign-in under way. Each works once, for ten minutes.
CREATE TABLE IF NOT EXISTS passkey_sign_ins (
  id_hash TEXT PRIMARY KEY,
  verifier_hash TEXT NOT NULL,
  challenge TEXT NOT NULL,
  subscription_id TEXT,
  owner TEXT,
  code_hash TEXT,
  credential_id TEXT,
  sealed_secret TEXT,
  expires_at INTEGER NOT NULL
);
