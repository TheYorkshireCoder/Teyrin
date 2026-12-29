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
