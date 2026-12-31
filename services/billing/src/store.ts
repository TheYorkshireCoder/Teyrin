import { randomUUID } from "node:crypto";

import type { PaidPlanIdV1 } from "@teyrin/licensing";

import type { SubscriptionChangeV1 } from "./stripe.js";

/** The small part of Cloudflare D1 this service uses. */
export interface SqlStatement {
  all<T>(): Promise<{ readonly results: readonly T[] }>;
  bind(...values: readonly (number | string | null)[]): SqlStatement;
  first<T>(): Promise<T | null>;
  run(): Promise<{ readonly meta: { readonly changes: number } }>;
}
export interface SqlDatabase {
  batch(
    statements: readonly SqlStatement[],
  ): Promise<readonly { readonly meta: { readonly changes: number } }[]>;
  prepare(sql: string): SqlStatement;
}

export interface PendingRefundRow {
  readonly adjustment_id: string;
  readonly charge_id: string | null;
  readonly charge_total: number | null;
  readonly created_at: number;
  readonly cumulative_refund_total: number | null;
  readonly customer_id: string | null;
  readonly event_at: string;
  readonly payment_intent: string | null;
  readonly refund_type: "full" | "partial";
}

export interface SubscriptionRow {
  readonly allowance_micro_usd?: number | null;
  readonly customer_id: string;
  readonly cycle_anchor: number | null;
  readonly id: string;
  readonly paid_through: number;
  readonly plan: PaidPlanIdV1;
  readonly price_id?: string | null;
  readonly seats: number;
  readonly status: string;
}

export type ReservationFailureReason =
  "allowance_used" | "window_limit_5h" | "window_limit_week";

export type ReserveResult =
  | {
      readonly ok: true;
      readonly reserved: number;
      readonly source: "plan" | "topup";
    }
  | {
      readonly ok: false;
      readonly reason: ReservationFailureReason;
    };

export type FreeReserveResult =
  | { readonly ok: true; readonly reserved: number }
  | { readonly ok: false; readonly reason?: string };

export type ReclaimMobileDeviceResult = "in_progress" | "limit_reached" | "ok";

export interface FreeSpendingGuard {
  readonly dayKey: number;
  readonly maxBudget: number;
  readonly maxRequests: number;
  readonly minReserve?: number;
  readonly reason?: string;
  readonly recordDailyTotal?: boolean;
  readonly reserve: number;
  readonly subjectHash: string;
}

export interface InternalBillingStatsV1 {
  readonly activeDevices: {
    readonly computer: number;
    readonly mobile: number;
    readonly total: number;
  };
  readonly activeSubscriptionsByPlanAndStore: Readonly<
    Record<
      PaidPlanIdV1,
      {
        readonly apple: number;
        readonly google: number;
        readonly stripe: number;
        readonly total: number;
      }
    >
  >;
  readonly freeTierRequests7d: number;
  readonly freeTierUniqueSubjects7d: number;
  readonly generatedAt: string;
  readonly totalActiveSeats: number;
}

const COLUMNS =
  "id, customer_id, plan, seats, status, paid_through, cycle_anchor, price_id, allowance_micro_usd";

const FREE_DAILY_TOTALS_RETENTION_DAYS = 30;
const OWNER_ALERT_RETENTION_MS = 90 * 24 * 60 * 60_000;

const FREE_DAILY_TOTALS_DDL = `CREATE TABLE IF NOT EXISTS free_daily_totals (
  day_key INTEGER PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  unique_subjects INTEGER NOT NULL DEFAULT 0
)`;

const OWNER_ALERT_EVENTS_DDL = `CREATE TABLE IF NOT EXISTS owner_alert_events (
  dedup_key TEXT PRIMARY KEY,
  sent_at INTEGER NOT NULL
)`;

const STORE_RECLAIM_LEASES_DDL = `CREATE TABLE IF NOT EXISTS store_reclaim_leases (
  subscription_id TEXT PRIMARY KEY,
  holder_device_id TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
)`;

const STORE_DEVICE_RECLAIMS_TOKEN_INDEX_DDL = `CREATE INDEX IF NOT EXISTS store_device_reclaims_token
  ON store_device_reclaims (subscription_id, reclaim_token)`;

const RECLAIM_LEASE_TTL_MS = 10_000;
const MAX_SAME_DEVICE_LEASE_POLLS = 100;
const SAME_DEVICE_LEASE_POLL_MS = 2;

interface InFlightReclaim {
  readonly deviceId: string;
  readonly done: Promise<void>;
}

/**
 * Per-database in-flight mobile reclaim ownership map.
 * - Same `deviceId` arriving while its own reclaim is in flight waits for the
 *   active reclaim to finish and then resolves idempotently (0 extra moves).
 * - A different `deviceId` arriving while another device's reclaim is in flight
 *   is rejected immediately with `"in_progress"` (0 moves burned).
 */
const inFlightReclaimsByDb = new WeakMap<
  SqlDatabase,
  Map<string, InFlightReclaim>
>();

function getInFlightReclaimsMap(db: SqlDatabase): Map<string, InFlightReclaim> {
  let map = inFlightReclaimsByDb.get(db);
  if (!map) {
    map = new Map<string, InFlightReclaim>();
    inFlightReclaimsByDb.set(db, map);
  }
  return map;
}

const ensuredTablesByDb = new WeakMap<
  SqlDatabase,
  Map<string, Promise<void>>
>();

export async function ensureTable(
  db: SqlDatabase,
  tableName: string,
  createSql: string,
): Promise<void> {
  let tableMap = ensuredTablesByDb.get(db);
  if (!tableMap) {
    tableMap = new Map<string, Promise<void>>();
    ensuredTablesByDb.set(db, tableMap);
  }
  let ready = tableMap.get(tableName);
  if (!ready) {
    ready = db
      .prepare(createSql)
      .run()
      .then(
        () => undefined,
        (error: unknown) => {
          if (tableMap.get(tableName) === ready) {
            tableMap.delete(tableName);
          }
          throw error;
        },
      );
    tableMap.set(tableName, ready);
  }
  await ready;
}

async function ensureStoreReclaimSchema(db: SqlDatabase): Promise<void> {
  await ensureTable(db, "store_reclaim_leases", STORE_RECLAIM_LEASES_DDL);
  let tableMap = ensuredTablesByDb.get(db);
  if (!tableMap) {
    tableMap = new Map<string, Promise<void>>();
    ensuredTablesByDb.set(db, tableMap);
  }
  const migrationKey = "store_device_reclaims.reclaim_token";
  let ready = tableMap.get(migrationKey);
  if (!ready) {
    ready = (async () => {
      try {
        await db
          .prepare(
            "ALTER TABLE store_device_reclaims ADD COLUMN reclaim_token TEXT",
          )
          .run();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!/duplicate column name/iu.test(msg)) {
          throw error;
        }
      }
      await db.prepare(STORE_DEVICE_RECLAIMS_TOKEN_INDEX_DDL).run();
    })().catch((error: unknown) => {
      if (tableMap.get(migrationKey) === ready) {
        tableMap.delete(migrationKey);
      }
      throw error;
    });
    tableMap.set(migrationKey, ready);
  }
  await ready;
}

export class BillingStore {
  readonly #db: SqlDatabase;

  public constructor(db: SqlDatabase) {
    this.#db = db;
  }

  /**
   * Repeated and out-of-order events change nothing. Full refunds/disputes
   * prevent stale updates for the same billing period from reviving access,
   * and `cycle_anchor` stays pinned so plan switching never resets spending.
   */
  async apply(
    change: SubscriptionChangeV1,
    options?: {
      readonly allowanceMicroUsd?: number;
      readonly now?: number;
    },
  ): Promise<boolean> {
    const revoked = await this.#db
      .prepare(
        "SELECT revoked_through FROM revoked_subscriptions WHERE subscription_id = ?",
      )
      .bind(change.id)
      .first<{ revoked_through: number }>();
    if (revoked) {
      if (
        change.paidThrough <= revoked.revoked_through &&
        (change.status === "active" ||
          change.status === "trialing" ||
          change.status === "past_due")
      ) {
        return false;
      }
      if (
        change.paidThrough > revoked.revoked_through &&
        (change.status === "active" || change.status === "trialing")
      ) {
        await this.#db
          .prepare(
            "DELETE FROM revoked_subscriptions WHERE subscription_id = ?",
          )
          .bind(change.id)
          .run();
      }
    }
    const { meta } = await this.#db
      .prepare(
        `INSERT INTO subscriptions
           (id, claim_hash, customer_id, plan, seats, status, paid_through, event_at, cycle_anchor, price_id, allowance_micro_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           claim_hash = COALESCE(subscriptions.claim_hash, excluded.claim_hash),
           customer_id = excluded.customer_id, plan = excluded.plan,
           seats = excluded.seats, status = excluded.status,
           paid_through = excluded.paid_through, event_at = excluded.event_at,
           cycle_anchor = COALESCE(subscriptions.cycle_anchor, excluded.cycle_anchor),
           price_id = COALESCE(excluded.price_id, subscriptions.price_id),
           allowance_micro_usd = CASE
             WHEN excluded.plan <> subscriptions.plan OR excluded.seats <> subscriptions.seats
               THEN excluded.allowance_micro_usd
             ELSE COALESCE(subscriptions.allowance_micro_usd, excluded.allowance_micro_usd)
           END
         WHERE excluded.event_at >= subscriptions.event_at`,
      )
      .bind(
        change.id,
        change.claimHash ?? null,
        change.customerId,
        change.plan,
        change.seats,
        change.status,
        change.paidThrough,
        change.eventAt,
        change.periodStart ?? null,
        change.priceId ?? null,
        options?.allowanceMicroUsd ?? null,
      )
      .run();
    if (meta.changes > 0 && change.status === "active") {
      await this.reconcileCustomerTopUpCarryover(
        change.id,
        change.customerId,
        options?.now ?? Date.now(),
      );
    }
    return meta.changes > 0;
  }

  /**
   * Moves unused prepaid top-up credit from a customer's ended/canceled prior
   * subscription(s) onto their newly active subscription once, with full audit
   * journaling and fail-closed exception queueing when ambiguous or held.
   */
  async reconcileCustomerTopUpCarryover(
    toSubscriptionId: string,
    customerId: string,
    now: number,
  ): Promise<void> {
    if (!customerId) return;
    const { results: siblings } = await this.#db
      .prepare(
        `SELECT id, status FROM subscriptions
         WHERE customer_id = ? AND id <> ?`,
      )
      .bind(customerId, toSubscriptionId)
      .all<{ id: string; status: string }>();
    if (siblings.length === 0) return;

    // Never pull credit if the customer holds another active or trialing plan.
    if (
      siblings.some(
        (row) => row.status === "active" || row.status === "trialing",
      )
    ) {
      return;
    }

    const endedCandidates = siblings.filter(
      (row) =>
        row.status === "canceled" ||
        row.status === "paused" ||
        row.status === "incomplete_expired",
    );
    if (endedCandidates.length === 0) return;

    const pendingRefund = await this.#db
      .prepare(
        "SELECT 1 AS found FROM pending_refunds WHERE customer_id = ? LIMIT 1",
      )
      .bind(customerId)
      .first<{ found: number }>();

    for (const candidate of endedCandidates) {
      const bal = await this.topUpBalance(candidate.id);
      if (bal <= 0) continue;

      const openHold = await this.#db
        .prepare(
          `SELECT 1 AS found FROM model_reservations
           WHERE subscription_id = ? AND source = 'topup' AND expires_at > ? LIMIT 1`,
        )
        .bind(candidate.id, now)
        .first<{ found: number }>();

      if (pendingRefund || openHold) {
        const reason = pendingRefund
          ? "pending_refund_for_customer"
          : "open_topup_reservation";
        const excId = `exc:${candidate.id}:${toSubscriptionId}:${reason}`;
        await this.#db
          .prepare(
            `INSERT INTO top_up_transfer_exceptions
               (id, customer_id, to_subscription_id, reason, candidate_subscriptions, created_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO NOTHING`,
          )
          .bind(
            excId,
            customerId,
            toSubscriptionId,
            reason,
            JSON.stringify([candidate.id]),
            now,
          )
          .run();
        continue;
      }

      const transferId = `xfer:${candidate.id}:${toSubscriptionId}`;
      await this.#db.batch([
        this.#db
          .prepare(
            `UPDATE top_up_credits
             SET balance = MAX(0, balance - ?)
             WHERE subscription_id = ?
               AND balance >= ?
               AND NOT EXISTS (SELECT 1 FROM top_up_credit_transfers WHERE transfer_id = ?)`,
          )
          .bind(bal, candidate.id, bal, transferId),
        this.#db
          .prepare(
            `INSERT INTO top_up_credits (subscription_id, balance)
             SELECT ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM top_up_credit_transfers WHERE transfer_id = ?)
             ON CONFLICT (subscription_id) DO UPDATE
               SET balance = balance + excluded.balance`,
          )
          .bind(toSubscriptionId, bal, transferId),
        this.#db
          .prepare(
            `INSERT INTO top_up_credit_transfers
               (transfer_id, from_subscription_id, to_subscription_id, customer_id, amount, created_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (transfer_id) DO NOTHING`,
          )
          .bind(
            transferId,
            candidate.id,
            toSubscriptionId,
            customerId,
            bal,
            now,
          ),
      ]);
    }
  }

  /** Links Stripe charge/payment-intent/invoice IDs to subscriptions, customers, and billing periods. */
  async recordChargeLink(input: {
    readonly chargeId?: string;
    readonly customerId?: string;
    readonly invoiceId?: string;
    readonly now: number;
    readonly paymentIntent?: string;
    readonly periodEnd?: number;
    readonly subscriptionId?: string;
  }): Promise<string | undefined> {
    const keys = [input.paymentIntent, input.chargeId, input.invoiceId].filter(
      (value): value is string => Boolean(value),
    );
    let resolvedSubId = input.subscriptionId;
    let resolvedPeriodEnd = input.periodEnd;
    if (!resolvedSubId || resolvedPeriodEnd === undefined) {
      for (const key of keys) {
        const existing = await this.#db
          .prepare(
            "SELECT subscription_id, period_end FROM subscription_charges WHERE payment_key = ?",
          )
          .bind(key)
          .first<{
            period_end: number | null;
            subscription_id: string | null;
          }>();
        if (!resolvedSubId && existing?.subscription_id) {
          resolvedSubId = existing.subscription_id;
        }
        if (
          resolvedPeriodEnd === undefined &&
          existing?.period_end !== null &&
          existing?.period_end !== undefined
        ) {
          resolvedPeriodEnd = existing.period_end;
        }
      }
    }
    for (const paymentKey of keys) {
      await this.#db
        .prepare(
          `INSERT INTO subscription_charges (payment_key, subscription_id, customer_id, created_at, period_end)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (payment_key) DO UPDATE SET
             subscription_id = COALESCE(subscription_charges.subscription_id, excluded.subscription_id),
             customer_id = COALESCE(subscription_charges.customer_id, excluded.customer_id),
             period_end = COALESCE(subscription_charges.period_end, excluded.period_end)`,
        )
        .bind(
          paymentKey,
          resolvedSubId ?? null,
          input.customerId ?? null,
          input.now,
          resolvedPeriodEnd ?? null,
        )
        .run();
    }
    return resolvedSubId;
  }

  async isTopUpTransaction(transactionId: string): Promise<boolean> {
    const row = await this.#db
      .prepare(
        "SELECT 1 AS found FROM top_up_transactions WHERE transaction_id = ?",
      )
      .bind(transactionId)
      .first<{ found: number }>();
    return row !== null;
  }

  /** Finds subscriptions and billed period ends explicitly linked to a Stripe payment key. */
  async findLinkedSubscriptionCharges(input: {
    readonly chargeId?: string;
    readonly invoiceId?: string;
    readonly paymentIntent?: string;
  }): Promise<
    readonly {
      readonly periodEnd: number | null;
      readonly subscriptionId: string;
    }[]
  > {
    const bySub = new Map<string, number | null>();
    for (const key of [input.paymentIntent, input.chargeId, input.invoiceId]) {
      if (!key) continue;
      const link = await this.#db
        .prepare(
          "SELECT subscription_id, period_end FROM subscription_charges WHERE payment_key = ?",
        )
        .bind(key)
        .first<{ period_end: number | null; subscription_id: string | null }>();
      if (!link?.subscription_id) continue;
      const prev = bySub.get(link.subscription_id) ?? null;
      const next =
        link.period_end !== null
          ? prev !== null
            ? Math.max(prev, link.period_end)
            : link.period_end
          : prev;
      bySub.set(link.subscription_id, next);
    }
    return [...bySub.entries()].map(([subscriptionId, periodEnd]) => ({
      periodEnd,
      subscriptionId,
    }));
  }

  /** Finds subscriptions explicitly linked to a Stripe charge, payment intent, or invoice. */
  async findLinkedSubscriptions(input: {
    readonly chargeId?: string;
    readonly invoiceId?: string;
    readonly paymentIntent?: string;
  }): Promise<readonly string[]> {
    const linked = await this.findLinkedSubscriptionCharges(input);
    return linked.map((entry) => entry.subscriptionId);
  }

  /**
   * Records a refund or dispute whose payment event has not yet arrived, so it
   * can be reconciled accurately once the top-up or subscription charge lands.
   */
  async recordPendingRefund(input: {
    readonly adjustmentId: string;
    readonly chargeId?: string;
    readonly chargeTotal?: number;
    readonly cumulativeRefundTotal?: number;
    readonly customerId?: string;
    readonly eventAt: string;
    readonly now: number;
    readonly paymentIntent?: string;
    readonly type: "full" | "partial";
  }): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO pending_refunds
           (adjustment_id, charge_id, payment_intent, customer_id, refund_type, charge_total, cumulative_refund_total, event_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (adjustment_id) DO NOTHING`,
      )
      .bind(
        input.adjustmentId,
        input.chargeId ?? null,
        input.paymentIntent ?? null,
        input.customerId ?? null,
        input.type,
        input.chargeTotal ?? null,
        input.cumulativeRefundTotal ?? null,
        input.eventAt,
        input.now,
      )
      .run();
  }

  /** Reconciles any buffered refunds/disputes for a newly recorded top-up. */
  async reconcilePendingRefundsForTopUp(
    transactionId: string,
    now: number,
  ): Promise<void> {
    const { results } = await this.#db
      .prepare(
        `SELECT adjustment_id, charge_id, payment_intent, customer_id, refund_type,
                charge_total, cumulative_refund_total, event_at, created_at
         FROM pending_refunds
         WHERE payment_intent = ? OR charge_id = ?
         ORDER BY created_at ASC, adjustment_id ASC`,
      )
      .bind(transactionId, transactionId)
      .all<PendingRefundRow>();
    for (const pending of results) {
      await this.clawBackTopUp({
        adjustmentId: pending.adjustment_id,
        ...(pending.charge_total !== null
          ? { chargeTotal: pending.charge_total }
          : {}),
        ...(pending.cumulative_refund_total !== null
          ? { cumulativeRefundTotal: pending.cumulative_refund_total }
          : {}),
        now,
        transactionId,
        type: pending.refund_type,
      });
      await this.#db
        .prepare("DELETE FROM pending_refunds WHERE adjustment_id = ?")
        .bind(pending.adjustment_id)
        .run();
    }
  }

  /** Reconciles any buffered refunds/disputes once a subscription charge link lands. */
  async reconcilePendingRefundsForSubscriptionCharge(
    keys: readonly (string | undefined)[],
    now: number,
  ): Promise<
    readonly { readonly adjustmentId: string; readonly row: SubscriptionRow }[]
  > {
    const valid = keys.filter((key): key is string => Boolean(key));
    if (valid.length === 0) return [];
    const seen = new Set<string>();
    const newlyRevoked = new Map<
      string,
      { readonly adjustmentId: string; readonly row: SubscriptionRow }
    >();
    for (const key of valid) {
      const { results } = await this.#db
        .prepare(
          `SELECT adjustment_id, charge_id, payment_intent, customer_id, refund_type,
                  charge_total, cumulative_refund_total, event_at, created_at
           FROM pending_refunds
           WHERE payment_intent = ? OR charge_id = ?
           ORDER BY created_at ASC, adjustment_id ASC`,
        )
        .bind(key, key)
        .all<PendingRefundRow>();
      for (const pending of results) {
        if (seen.has(pending.adjustment_id)) continue;
        seen.add(pending.adjustment_id);
        if (pending.refund_type === "full") {
          const linked = await this.findLinkedSubscriptionCharges({
            ...(pending.charge_id ? { chargeId: pending.charge_id } : {}),
            ...(pending.payment_intent
              ? { paymentIntent: pending.payment_intent }
              : {}),
          });
          const preRevokeRows = new Map<string, SubscriptionRow>();
          for (const entry of linked) {
            const existingRow = await this.byId(entry.subscriptionId);
            if (
              existingRow &&
              !(await this.isSubscriptionRevoked(
                existingRow.id,
                existingRow.paid_through,
                now,
              ))
            ) {
              preRevokeRows.set(existingRow.id, existingRow);
            }
          }
          const revokedIds = await this.revokeSubscriptionByCharge({
            ...(pending.charge_id ? { chargeId: pending.charge_id } : {}),
            ...(pending.customer_id ? { customerId: pending.customer_id } : {}),
            eventAt: pending.event_at,
            now,
            ...(pending.payment_intent
              ? { paymentIntent: pending.payment_intent }
              : {}),
            reason: pending.adjustment_id,
          });
          for (const subId of revokedIds) {
            const preRow = preRevokeRows.get(subId);
            if (preRow && !newlyRevoked.has(subId)) {
              newlyRevoked.set(subId, {
                adjustmentId: pending.adjustment_id,
                row: preRow,
              });
            }
          }
        }
        await this.#db
          .prepare("DELETE FROM pending_refunds WHERE adjustment_id = ?")
          .bind(pending.adjustment_id)
          .run();
      }
    }
    return [...newlyRevoked.values()];
  }

  /**
   * Backfills `period_end` on legacy `subscription_charges` rows recorded
   * before `period_end` was persisted at payment time.
   */
  async updateChargePeriodEnd(input: {
    readonly chargeId?: string;
    readonly invoiceId?: string;
    readonly paymentIntent?: string;
    readonly periodEnd: number;
  }): Promise<void> {
    const keys = [input.paymentIntent, input.chargeId, input.invoiceId].filter(
      (key): key is string => Boolean(key),
    );
    if (keys.length === 0) return;
    await this.#db.batch(
      keys.map((key) =>
        this.#db
          .prepare(
            `UPDATE subscription_charges
             SET period_end = CASE
               WHEN period_end IS NULL THEN ?
               ELSE MAX(period_end, ?)
             END
             WHERE payment_key = ?`,
          )
          .bind(input.periodEnd, input.periodEnd, key),
      ),
    );
  }

  /**
   * Immediately cancels subscriptions explicitly linked to a full refund or
   * card dispute covering their CURRENT billing period, and records
   * `revoked_through` so stale webhooks cannot revive AI access.
   * Refunding an older historical month whose `period_end` is earlier than the
   * customer's already-paid current `paid_through` NEVER cuts off active access.
   * Returns the IDs of subscriptions that were actually revoked.
   */
  async revokeSubscriptionByCharge(input: {
    readonly chargeId?: string;
    readonly customerId?: string;
    readonly eventAt: string;
    readonly invoiceId?: string;
    readonly now: number;
    readonly paymentIntent?: string;
    readonly reason: string;
    readonly resolvedPeriodEnd?: number;
  }): Promise<readonly string[]> {
    const linked = await this.findLinkedSubscriptionCharges({
      ...(input.chargeId ? { chargeId: input.chargeId } : {}),
      ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
      ...(input.paymentIntent ? { paymentIntent: input.paymentIntent } : {}),
    });
    const targets: Array<{
      readonly periodEnd: number | null;
      readonly row: SubscriptionRow;
    }> = [];
    for (const entry of linked) {
      const row = await this.byId(entry.subscriptionId);
      if (!row) continue;
      const effectivePeriodEnd =
        entry.periodEnd ?? input.resolvedPeriodEnd ?? null;
      // If this charge paid for an OLDER billing period and the customer has
      // already paid for a newer period, do NOT cut off their active plan!
      if (
        effectivePeriodEnd !== null &&
        row.paid_through > effectivePeriodEnd + 60_000
      ) {
        continue;
      }
      targets.push({ periodEnd: effectivePeriodEnd, row });
    }

    if (targets.length === 0) return [];
    const statements: SqlStatement[] = [];
    for (const { periodEnd, row } of targets) {
      const revokedThrough = Math.max(periodEnd ?? row.paid_through, input.now);
      statements.push(
        this.#db
          .prepare(
            `INSERT INTO revoked_subscriptions (subscription_id, revoked_through, reason, revoked_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (subscription_id) DO UPDATE SET
               revoked_through = MAX(revoked_subscriptions.revoked_through, excluded.revoked_through),
               reason = excluded.reason,
               revoked_at = excluded.revoked_at`,
          )
          .bind(row.id, revokedThrough, input.reason, input.now),
        this.#db
          .prepare(
            `UPDATE subscriptions
             SET status = 'canceled',
                 paid_through = MIN(paid_through, ?),
                 event_at = CASE WHEN ? > event_at THEN ? ELSE event_at END
             WHERE id = ?`,
          )
          .bind(input.now, input.eventAt, input.eventAt, row.id),
      );
    }
    await this.#db.batch(statements);
    return targets.map((t) => t.row.id);
  }

  /**
   * Restores a subscription that was revoked by a card dispute once the
   * merchant wins the dispute (`charge.dispute.closed` won / funds reinstated).
   */
  async restoreDisputeWonSubscription(input: {
    readonly chargeId?: string;
    readonly disputeId: string;
    readonly eventAt: string;
    readonly now: number;
    readonly paymentIntent?: string;
  }): Promise<boolean> {
    const linked = await this.findLinkedSubscriptionCharges({
      ...(input.chargeId ? { chargeId: input.chargeId } : {}),
      ...(input.paymentIntent ? { paymentIntent: input.paymentIntent } : {}),
    });
    let restored = false;
    for (const entry of linked) {
      const rev = await this.#db
        .prepare(
          "SELECT revoked_through, reason FROM revoked_subscriptions WHERE subscription_id = ?",
        )
        .bind(entry.subscriptionId)
        .first<{ reason: string; revoked_through: number }>();
      if (!rev || rev.reason !== input.disputeId) continue;
      const restoreThrough = Math.max(
        entry.periodEnd ?? 0,
        rev.revoked_through,
      );
      const statements: SqlStatement[] = [
        this.#db
          .prepare(
            "DELETE FROM revoked_subscriptions WHERE subscription_id = ? AND reason = ?",
          )
          .bind(entry.subscriptionId, input.disputeId),
      ];
      if (restoreThrough > input.now) {
        statements.push(
          this.#db
            .prepare(
              `UPDATE subscriptions
               SET status = 'active',
                   paid_through = MAX(paid_through, ?),
                   event_at = CASE WHEN ? > event_at THEN ? ELSE event_at END
               WHERE id = ? AND status = 'canceled'`,
            )
            .bind(
              restoreThrough,
              input.eventAt,
              input.eventAt,
              entry.subscriptionId,
            ),
        );
      }
      await this.#db.batch(statements);
      restored = true;
    }
    return restored;
  }

  byId(id: string): Promise<SubscriptionRow | null> {
    return this.#db
      .prepare(`SELECT ${COLUMNS} FROM subscriptions WHERE id = ?`)
      .bind(id)
      .first<SubscriptionRow>();
  }

  /** True if the subscription has an active revocation covering this period or time. */
  async isSubscriptionRevoked(
    subscriptionId: string,
    paidThrough: number,
    now: number,
  ): Promise<boolean> {
    const row = await this.#db
      .prepare(
        "SELECT revoked_through FROM revoked_subscriptions WHERE subscription_id = ?",
      )
      .bind(subscriptionId)
      .first<{ revoked_through: number }>();
    if (!row) return false;
    return paidThrough <= row.revoked_through || now <= row.revoked_through;
  }

  /** True if the subscription is backed by a sandbox mobile store receipt. */
  async hasSandboxStoreRecord(subscriptionId: string): Promise<boolean> {
    const row = await this.#db
      .prepare(
        "SELECT 1 AS found FROM store_subscriptions WHERE subscription_id = ? AND environment = 'sandbox' LIMIT 1",
      )
      .bind(subscriptionId)
      .first<{ found: number }>();
    return row !== null;
  }

  /** Atomically consumes one hourly media rate-limit slot if under `maxRequests`. */
  async reserveMediaRateLimit(input: {
    readonly hourKey: number;
    readonly maxRequests: number;
    readonly subjectHash: string;
  }): Promise<boolean> {
    if (input.maxRequests < 1) return false;
    await this.#db
      .prepare("DELETE FROM media_rate_limits WHERE hour_key < ?")
      .bind(input.hourKey - 24)
      .run();
    const { meta } = await this.#db
      .prepare(
        `INSERT INTO media_rate_limits (subject_hash, hour_key, requests)
         VALUES (?, ?, 1)
         ON CONFLICT (subject_hash, hour_key) DO UPDATE SET
           requests = requests + 1
         WHERE requests + 1 <= ?`,
      )
      .bind(input.subjectHash, input.hourKey, input.maxRequests)
      .run();
    return meta.changes > 0;
  }

  /** Releases an hourly media rate-limit slot when an upstream call fails. */
  async releaseMediaRateLimit(input: {
    readonly hourKey: number;
    readonly subjectHash: string;
  }): Promise<void> {
    await this.#db
      .prepare(
        `UPDATE media_rate_limits
         SET requests = MAX(0, requests - 1)
         WHERE subject_hash = ? AND hour_key = ?`,
      )
      .bind(input.subjectHash, input.hourKey)
      .run();
  }

  byClaim(claimHash: string): Promise<SubscriptionRow | null> {
    return this.#db
      .prepare(
        `SELECT ${COLUMNS} FROM subscriptions WHERE claim_hash = ? ORDER BY paid_through DESC LIMIT 1`,
      )
      .bind(claimHash)
      .first<SubscriptionRow>();
  }

  async hasDevice(subscriptionId: string, deviceId: string): Promise<boolean> {
    const row = await this.#db
      .prepare(
        "SELECT 1 AS found FROM devices WHERE subscription_id = ? AND device_id = ?",
      )
      .bind(subscriptionId, deviceId)
      .first<{ found: number }>();
    return row !== null;
  }

  async hasAnyDevice(subscriptionId: string): Promise<boolean> {
    const row = await this.#db
      .prepare(
        "SELECT 1 AS found FROM devices WHERE subscription_id = ? LIMIT 1",
      )
      .bind(subscriptionId)
      .first<{ found: number }>();
    return row !== null;
  }

  async deviceKind(
    subscriptionId: string,
    deviceId: string,
  ): Promise<"computer" | "mobile"> {
    const row = await this.#db
      .prepare(
        "SELECT COALESCE(device_kind, 'computer') AS kind FROM devices WHERE subscription_id = ? AND device_id = ?",
      )
      .bind(subscriptionId, deviceId)
      .first<{ kind: string }>();
    return row?.kind === "mobile" ? "mobile" : "computer";
  }

  /** One statement, so two devices of the same class can't both take the last place. */
  async addDevice(input: {
    readonly deviceId: string;
    readonly deviceKind?: "computer" | "mobile";
    readonly limit: number;
    readonly now: number;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    if (await this.hasDevice(input.subscriptionId, input.deviceId)) return true;
    const kind = input.deviceKind === "mobile" ? "mobile" : "computer";
    await this.#db
      .prepare(
        `INSERT INTO devices (subscription_id, device_id, added_at, device_kind)
         SELECT ?, ?, ?, ?
         WHERE (
           SELECT COUNT(*) FROM devices
           WHERE subscription_id = ?
             AND COALESCE(device_kind, 'computer') = ?
         ) < ?
         ON CONFLICT DO NOTHING`,
      )
      .bind(
        input.subscriptionId,
        input.deviceId,
        input.now,
        kind,
        input.subscriptionId,
        kind,
        input.limit,
      )
      .run();
    return this.hasDevice(input.subscriptionId, input.deviceId);
  }

  /** False once seats have been reduced and this device is over the limit for its class. */
  async isWithinLimit(
    subscriptionId: string,
    deviceId: string,
    limit: number,
  ): Promise<boolean> {
    const row = await this.#db
      .prepare(
        `SELECT COUNT(*) AS earlier FROM devices AS other
         JOIN devices AS mine
           ON mine.subscription_id = other.subscription_id AND mine.device_id = ?
         WHERE other.subscription_id = ?
           AND COALESCE(other.device_kind, 'computer') = COALESCE(mine.device_kind, 'computer')
           AND (other.added_at, other.device_id) < (mine.added_at, mine.device_id)`,
      )
      .bind(deviceId, subscriptionId)
      .first<{ earlier: number }>();
    return row !== null && row.earlier < limit;
  }

  /** Removes a computer, unless it is the last one that can manage the plan. */
  async removeUnlessLast(
    subscriptionId: string,
    deviceId: string,
  ): Promise<void> {
    await this.#db
      .prepare(
        "DELETE FROM devices WHERE subscription_id = ? AND device_id = ? AND EXISTS (SELECT 1 FROM devices WHERE subscription_id = ? AND device_id <> ?)",
      )
      .bind(subscriptionId, deviceId, subscriptionId, deviceId)
      .run();
  }

  async removeDevice(subscriptionId: string, deviceId: string): Promise<void> {
    await this.#db
      .prepare(
        "DELETE FROM devices WHERE subscription_id = ? AND device_id = ?",
      )
      .bind(subscriptionId, deviceId)
      .run();
  }

  async saveCode(input: {
    readonly codeHash: string;
    readonly expiresAt: number;
    readonly now: number;
    readonly subscriptionId: string;
  }): Promise<void> {
    await this.#db
      .prepare("DELETE FROM activation_codes WHERE expires_at <= ?")
      .bind(input.now)
      .run();
    await this.#db
      .prepare(
        "INSERT INTO activation_codes (code_hash, subscription_id, expires_at) VALUES (?, ?, ?)",
      )
      .bind(input.codeHash, input.subscriptionId, input.expiresAt)
      .run();
  }

  /** Someone who stopped and subscribed again has a new subscription. */
  async othersOfCustomer(
    row: SubscriptionRow,
  ): Promise<readonly SubscriptionRow[]> {
    if (!row.customer_id) return [];
    const { results } = await this.#db
      .prepare(
        `SELECT ${COLUMNS} FROM subscriptions WHERE customer_id = ? AND id <> ? ORDER BY paid_through DESC LIMIT 10`,
      )
      .bind(row.customer_id, row.id)
      .all<SubscriptionRow>();
    return results;
  }

  /** A code works once. */
  async takeCode(codeHash: string, now: number): Promise<string | undefined> {
    const row = await this.#db
      .prepare(
        "DELETE FROM activation_codes WHERE code_hash = ? RETURNING subscription_id, expires_at",
      )
      .bind(codeHash)
      .first<{ expires_at: number; subscription_id: string }>();
    return row && row.expires_at > now ? row.subscription_id : undefined;
  }

  async purgeExpiredReservations(now: number): Promise<void> {
    await this.#db
      .prepare("DELETE FROM model_reservations WHERE expires_at <= ?")
      .bind(now)
      .run();
  }

  /**
   * Atomically reserves against the monthly allowance and rolling 5-hour /
   * weekly pacing caps. Supports clamped partial reservations near a limit so
   * subscribers can still use their remaining credit.
   */
  async reservePlanSpending(input: {
    readonly amount: number;
    readonly fiveHourKey: number;
    readonly fiveHourLimit: number;
    readonly minAmount?: number;
    readonly monthlyLimit: number;
    readonly now: number;
    readonly period: number;
    readonly reservationId: string;
    readonly subscriptionId: string;
    readonly ttlMs: number;
    readonly weekKey: number;
    readonly weekLimit: number;
  }): Promise<ReserveResult> {
    const minAmount = Math.max(1, input.minAmount ?? 1);
    await this.purgeExpiredReservations(input.now);
    const expiresAt = input.now + input.ttlMs;

    const tryInsert = async (reserveAmount: number): Promise<boolean> => {
      if (reserveAmount <= 0) return false;
      const { meta } = await this.#db
        .prepare(
          `INSERT INTO model_reservations
             (id, subscription_id, period, amount, source, expires_at, five_hour_key, week_key)
           SELECT ?, ?, ?, ?, 'plan', ?, ?, ?
           WHERE
             COALESCE((SELECT used FROM model_spending WHERE subscription_id = ? AND period = ?), 0)
             + COALESCE((SELECT SUM(amount) FROM model_reservations WHERE subscription_id = ? AND period = ? AND source = 'plan' AND expires_at > ?), 0)
             + ? <= ?
             AND COALESCE((SELECT used FROM model_window_spending WHERE subscription_id = ? AND bucket_kind = '5h' AND bucket_key = ?), 0)
             + COALESCE((SELECT SUM(amount) FROM model_reservations WHERE subscription_id = ? AND source = 'plan' AND (five_hour_key IS NULL OR five_hour_key = ?) AND expires_at > ?), 0)
             + ? <= ?
             AND COALESCE((SELECT used FROM model_window_spending WHERE subscription_id = ? AND bucket_kind = 'week' AND bucket_key = ?), 0)
             + COALESCE((SELECT SUM(amount) FROM model_reservations WHERE subscription_id = ? AND source = 'plan' AND (week_key IS NULL OR week_key = ?) AND expires_at > ?), 0)
             + ? <= ?`,
        )
        .bind(
          input.reservationId,
          input.subscriptionId,
          input.period,
          reserveAmount,
          expiresAt,
          input.fiveHourKey,
          input.weekKey,
          input.subscriptionId,
          input.period,
          input.subscriptionId,
          input.period,
          input.now,
          reserveAmount,
          input.monthlyLimit,
          input.subscriptionId,
          input.fiveHourKey,
          input.subscriptionId,
          input.fiveHourKey,
          input.now,
          reserveAmount,
          input.fiveHourLimit,
          input.subscriptionId,
          input.weekKey,
          input.subscriptionId,
          input.weekKey,
          input.now,
          reserveAmount,
          input.weekLimit,
        )
        .run();
      return meta.changes > 0;
    };

    if (await tryInsert(input.amount)) {
      return { ok: true, reserved: input.amount, source: "plan" };
    }

    const monthly = await this.spending(
      input.subscriptionId,
      input.period,
      input.now,
    );
    const fiveHour = await this.windowSpending(
      input.subscriptionId,
      "5h",
      input.fiveHourKey,
      input.now,
    );
    const weekly = await this.windowSpending(
      input.subscriptionId,
      "week",
      input.weekKey,
      input.now,
    );
    const monthlyRemaining = input.monthlyLimit - monthly;
    const fiveHourRemaining = input.fiveHourLimit - fiveHour;
    const weekRemaining = input.weekLimit - weekly;

    if (monthlyRemaining <= 0) {
      return { ok: false, reason: "allowance_used" };
    }
    if (fiveHourRemaining <= 0) {
      return { ok: false, reason: "window_limit_5h" };
    }
    if (weekRemaining <= 0) {
      return { ok: false, reason: "window_limit_week" };
    }

    const clamped = Math.min(
      input.amount,
      monthlyRemaining,
      fiveHourRemaining,
      weekRemaining,
    );
    if (clamped >= minAmount && (await tryInsert(clamped))) {
      return { ok: true, reserved: clamped, source: "plan" };
    }

    if (
      monthlyRemaining <= fiveHourRemaining &&
      monthlyRemaining <= weekRemaining
    ) {
      return { ok: false, reason: "allowance_used" };
    }
    if (fiveHourRemaining <= weekRemaining) {
      return { ok: false, reason: "window_limit_5h" };
    }
    return { ok: false, reason: "window_limit_week" };
  }

  /**
   * Reserves against prepaid top-up credit without mutating balance until
   * settlement, so expired reservations automatically release credit.
   */
  async reserveTopUpSpending(input: {
    readonly amount: number;
    readonly minAmount?: number;
    readonly now: number;
    readonly period: number;
    readonly reservationId: string;
    readonly subscriptionId: string;
    readonly ttlMs: number;
  }): Promise<ReserveResult | undefined> {
    const minAmount = Math.max(1, input.minAmount ?? 1);
    if (input.amount <= 0) return undefined;
    await this.purgeExpiredReservations(input.now);
    const expiresAt = input.now + input.ttlMs;

    const tryInsert = async (reserveAmount: number): Promise<boolean> => {
      if (reserveAmount <= 0) return false;
      const { meta } = await this.#db
        .prepare(
          `INSERT INTO model_reservations
             (id, subscription_id, period, amount, source, expires_at)
           SELECT ?, ?, ?, ?, 'topup', ?
           WHERE
             COALESCE((SELECT balance FROM top_up_credits WHERE subscription_id = ?), 0)
             - COALESCE((SELECT SUM(amount) FROM model_reservations WHERE subscription_id = ? AND source = 'topup' AND expires_at > ?), 0)
             >= ?`,
        )
        .bind(
          input.reservationId,
          input.subscriptionId,
          input.period,
          reserveAmount,
          expiresAt,
          input.subscriptionId,
          input.subscriptionId,
          input.now,
          reserveAmount,
        )
        .run();
      return meta.changes > 0;
    };

    if (await tryInsert(input.amount)) {
      return { ok: true, reserved: input.amount, source: "topup" };
    }
    const available = await this.availableTopUpBalance(
      input.subscriptionId,
      input.now,
    );
    if (available >= minAmount && (await tryInsert(available))) {
      return { ok: true, reserved: available, source: "topup" };
    }
    return undefined;
  }

  /**
   * Atomically reserves prepaid top-up credit strictly within an explicit
   * owner-authorised consent cap (`top_up_consents`) and available balance.
   */
  async reserveTopUpWithConsent(input: {
    readonly amount: number;
    readonly capMicroUsd: number;
    readonly consentExpiresAt: number;
    readonly consentId: string;
    readonly minAmount?: number;
    readonly now: number;
    readonly period: number;
    readonly reservationId: string;
    readonly subscriptionId: string;
    readonly ttlMs: number;
  }): Promise<
    | { readonly ok: true; readonly reserved: number; readonly source: "topup" }
    | {
        readonly ok: false;
        readonly reason:
          "insufficient_balance" | "consent_cap_reached" | "consent_invalid";
      }
  > {
    if (
      input.amount <= 0 ||
      input.capMicroUsd <= 0 ||
      input.consentExpiresAt <= input.now
    ) {
      return { ok: false, reason: "consent_invalid" };
    }
    await this.purgeExpiredReservations(input.now);
    const minAmount = Math.max(1, input.minAmount ?? 1);
    const expiresAt = input.now + input.ttlMs;

    await this.#db
      .prepare(
        `INSERT INTO top_up_consents
           (consent_id, subscription_id, cap_micro_usd, used_micro_usd, expires_at, created_at)
         VALUES (?, ?, ?, 0, ?, ?)
         ON CONFLICT (consent_id) DO NOTHING`,
      )
      .bind(
        input.consentId,
        input.subscriptionId,
        input.capMicroUsd,
        input.consentExpiresAt,
        input.now,
      )
      .run();

    const consent = await this.#db
      .prepare(
        `SELECT subscription_id, cap_micro_usd, used_micro_usd, expires_at
         FROM top_up_consents WHERE consent_id = ?`,
      )
      .bind(input.consentId)
      .first<{
        cap_micro_usd: number;
        expires_at: number;
        subscription_id: string;
        used_micro_usd: number;
      }>();
    if (
      !consent ||
      consent.subscription_id !== input.subscriptionId ||
      consent.expires_at <= input.now
    ) {
      return { ok: false, reason: "consent_invalid" };
    }

    const tryInsert = async (reserveAmount: number): Promise<boolean> => {
      if (reserveAmount <= 0) return false;
      const { meta } = await this.#db
        .prepare(
          `INSERT INTO model_reservations
             (id, subscription_id, period, amount, source, expires_at, consent_id)
           SELECT ?, ?, ?, ?, 'topup', ?, ?
           WHERE
             COALESCE((SELECT balance FROM top_up_credits WHERE subscription_id = ?), 0)
             - COALESCE((SELECT SUM(amount) FROM model_reservations WHERE subscription_id = ? AND source = 'topup' AND expires_at > ?), 0)
             >= ?
             AND COALESCE((SELECT used_micro_usd FROM top_up_consents WHERE consent_id = ?), 0)
             + COALESCE((SELECT SUM(amount) FROM model_reservations WHERE consent_id = ? AND source = 'topup' AND expires_at > ?), 0)
             + ? <= (SELECT cap_micro_usd FROM top_up_consents WHERE consent_id = ? AND subscription_id = ? AND expires_at > ?)`,
        )
        .bind(
          input.reservationId,
          input.subscriptionId,
          input.period,
          reserveAmount,
          expiresAt,
          input.consentId,
          input.subscriptionId,
          input.subscriptionId,
          input.now,
          reserveAmount,
          input.consentId,
          input.consentId,
          input.now,
          reserveAmount,
          input.consentId,
          input.subscriptionId,
          input.now,
        )
        .run();
      return meta.changes > 0;
    };

    if (await tryInsert(input.amount)) {
      return { ok: true, reserved: input.amount, source: "topup" };
    }

    const heldForConsent = await this.#db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS held FROM model_reservations
         WHERE consent_id = ? AND source = 'topup' AND expires_at > ?`,
      )
      .bind(input.consentId, input.now)
      .first<{ held: number }>();
    const consentRemaining = Math.max(
      0,
      consent.cap_micro_usd -
        consent.used_micro_usd -
        (heldForConsent?.held ?? 0),
    );
    const balanceRemaining = await this.availableTopUpBalance(
      input.subscriptionId,
      input.now,
    );
    const clamped = Math.min(input.amount, consentRemaining, balanceRemaining);
    if (clamped >= minAmount && (await tryInsert(clamped))) {
      return { ok: true, reserved: clamped, source: "topup" };
    }
    return {
      ok: false,
      reason:
        consentRemaining <= balanceRemaining
          ? "consent_cap_reached"
          : "insufficient_balance",
    };
  }

  /**
   * Atomically and idempotently settles a reservation in a single database
   * batch so partial failures roll back completely and retries converge.
   */
  async settleReservation(input: {
    readonly consentId?: string;
    readonly cost: number;
    readonly fiveHourKey: number;
    readonly now?: number;
    readonly period: number;
    readonly reservationId: string;
    readonly source: "plan" | "topup";
    readonly subscriptionId: string;
    readonly weekKey: number;
  }): Promise<void> {
    const existingReservation = await this.#db
      .prepare("SELECT source, consent_id FROM model_reservations WHERE id = ?")
      .bind(input.reservationId)
      .first<{ consent_id: string | null; source: string }>();
    const effectiveSource =
      existingReservation?.source === "topup" || input.source === "topup"
        ? "topup"
        : "plan";
    const effectiveConsentId =
      existingReservation?.consent_id ?? input.consentId ?? undefined;

    const statements: SqlStatement[] = [];
    if (input.cost > 0) {
      if (effectiveSource === "topup") {
        statements.push(
          this.#db
            .prepare(
              `UPDATE top_up_credits
               SET balance = MAX(0, balance - ?)
               WHERE subscription_id = ?
                 AND NOT EXISTS (SELECT 1 FROM settled_reservations WHERE id = ?)`,
            )
            .bind(input.cost, input.subscriptionId, input.reservationId),
        );
        if (effectiveConsentId) {
          statements.push(
            this.#db
              .prepare(
                `UPDATE top_up_consents
                 SET used_micro_usd = used_micro_usd + ?
                 WHERE consent_id = ?
                   AND NOT EXISTS (SELECT 1 FROM settled_reservations WHERE id = ?)`,
              )
              .bind(input.cost, effectiveConsentId, input.reservationId),
          );
        }
      } else {
        statements.push(
          this.#db
            .prepare(
              `INSERT INTO model_spending (subscription_id, period, used)
               SELECT ?, ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM settled_reservations WHERE id = ?)
               ON CONFLICT (subscription_id, period) DO UPDATE
                 SET used = used + excluded.used`,
            )
            .bind(
              input.subscriptionId,
              input.period,
              input.cost,
              input.reservationId,
            ),
          this.#db
            .prepare(
              `INSERT INTO model_window_spending (subscription_id, bucket_kind, bucket_key, used)
               SELECT ?, '5h', ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM settled_reservations WHERE id = ?)
               ON CONFLICT (subscription_id, bucket_kind, bucket_key) DO UPDATE
                 SET used = used + excluded.used`,
            )
            .bind(
              input.subscriptionId,
              input.fiveHourKey,
              input.cost,
              input.reservationId,
            ),
          this.#db
            .prepare(
              `INSERT INTO model_window_spending (subscription_id, bucket_kind, bucket_key, used)
               SELECT ?, 'week', ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM settled_reservations WHERE id = ?)
               ON CONFLICT (subscription_id, bucket_kind, bucket_key) DO UPDATE
                 SET used = used + excluded.used`,
            )
            .bind(
              input.subscriptionId,
              input.weekKey,
              input.cost,
              input.reservationId,
            ),
        );
      }
    }
    statements.push(
      this.#db
        .prepare("DELETE FROM model_reservations WHERE id = ?")
        .bind(input.reservationId),
      this.#db
        .prepare(
          `INSERT INTO settled_reservations (id, settled_at)
           VALUES (?, ?)
           ON CONFLICT (id) DO NOTHING`,
        )
        .bind(input.reservationId, input.now ?? Date.now()),
    );
    await this.#db.batch(statements);
  }

  /** Atomically and idempotently credits a completed Stripe top-up checkout session. */
  async applyTopUp(input: {
    readonly amount: number;
    readonly now: number;
    readonly paidTotal?: number;
    readonly subscriptionId: string;
    readonly transactionId: string;
  }): Promise<boolean> {
    if (input.amount <= 0) return false;
    const results = await this.#db.batch([
      this.#db
        .prepare(
          `INSERT INTO top_up_credits (subscription_id, balance)
           SELECT ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM top_up_transactions WHERE transaction_id = ?)
           ON CONFLICT (subscription_id) DO UPDATE
             SET balance = balance + excluded.balance`,
        )
        .bind(input.subscriptionId, input.amount, input.transactionId),
      this.#db
        .prepare(
          `INSERT INTO top_up_transactions (transaction_id, subscription_id, amount, paid_total, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (transaction_id) DO NOTHING`,
        )
        .bind(
          input.transactionId,
          input.subscriptionId,
          input.amount,
          input.paidTotal ?? null,
          input.now,
        ),
    ]);
    return (results[1]?.meta.changes ?? 0) > 0;
  }

  /**
   * Atomically and idempotently removes top-up credit when Stripe refunds or
   * disputes a top-up payment (handling cumulative partial refunds accurately).
   */
  async clawBackTopUp(input: {
    readonly adjustmentId: string;
    readonly chargeTotal?: number;
    readonly cumulativeRefundTotal?: number;
    readonly now: number;
    readonly transactionId: string;
    readonly type?: "full" | "partial";
  }): Promise<boolean> {
    const tx = await this.#db
      .prepare(
        "SELECT subscription_id, amount, paid_total FROM top_up_transactions WHERE transaction_id = ?",
      )
      .bind(input.transactionId)
      .first<{
        amount: number;
        paid_total: number | null;
        subscription_id: string;
      }>();
    if (!tx || tx.amount <= 0) return false;
    const refunded = await this.#db
      .prepare(
        "SELECT COALESCE(SUM(amount), 0) AS total FROM top_up_refunds WHERE transaction_id = ?",
      )
      .bind(input.transactionId)
      .first<{ total: number }>();
    const alreadyRefunded = refunded?.total ?? 0;
    const remaining = Math.max(0, tx.amount - alreadyRefunded);
    if (remaining <= 0) return false;
    const baseTotal = input.chargeTotal ?? tx.paid_total;
    const clawBack =
      input.type === "partial" &&
      input.cumulativeRefundTotal !== undefined &&
      input.cumulativeRefundTotal > 0 &&
      baseTotal !== null &&
      baseTotal > 0
        ? Math.min(
            remaining,
            Math.max(
              0,
              Math.min(
                tx.amount,
                Math.max(
                  1,
                  Math.round(
                    (tx.amount * input.cumulativeRefundTotal) / baseTotal,
                  ),
                ),
              ) - alreadyRefunded,
            ),
          )
        : remaining;
    if (clawBack <= 0) return false;
    // Follow transfer chain if credit moved to a replacement subscription on resubscribe.
    const originalBalance = await this.topUpBalance(tx.subscription_id);
    const fromOriginal = Math.min(clawBack, originalBalance);
    let remainingToClaw = clawBack - fromOriginal;
    const clawStatements: SqlStatement[] = [];
    if (fromOriginal > 0) {
      clawStatements.push(
        this.#db
          .prepare(
            `UPDATE top_up_credits
             SET balance = MAX(0, balance - ?)
             WHERE subscription_id = ?
               AND NOT EXISTS (SELECT 1 FROM top_up_refunds WHERE adjustment_id = ?)`,
          )
          .bind(fromOriginal, tx.subscription_id, input.adjustmentId),
      );
    }
    if (remainingToClaw > 0) {
      let currentSubId = tx.subscription_id;
      const visited = new Set<string>([currentSubId]);
      while (remainingToClaw > 0) {
        const nextHop = await this.#db
          .prepare(
            `SELECT to_subscription_id FROM top_up_credit_transfers
             WHERE from_subscription_id = ?
             ORDER BY created_at DESC LIMIT 1`,
          )
          .bind(currentSubId)
          .first<{ to_subscription_id: string }>();
        if (!nextHop || visited.has(nextHop.to_subscription_id)) break;
        visited.add(nextHop.to_subscription_id);
        currentSubId = nextHop.to_subscription_id;
        const hopBalance = await this.topUpBalance(currentSubId);
        const hopDebit = Math.min(remainingToClaw, hopBalance);
        if (hopDebit > 0) {
          clawStatements.push(
            this.#db
              .prepare(
                `UPDATE top_up_credits
                 SET balance = MAX(0, balance - ?)
                 WHERE subscription_id = ?
                   AND NOT EXISTS (SELECT 1 FROM top_up_refunds WHERE adjustment_id = ?)`,
              )
              .bind(hopDebit, currentSubId, input.adjustmentId),
          );
          remainingToClaw -= hopDebit;
        }
      }
    }
    if (clawStatements.length === 0) {
      clawStatements.push(
        this.#db
          .prepare(
            `UPDATE top_up_credits
             SET balance = MAX(0, balance - ?)
             WHERE subscription_id = ?
               AND NOT EXISTS (SELECT 1 FROM top_up_refunds WHERE adjustment_id = ?)`,
          )
          .bind(clawBack, tx.subscription_id, input.adjustmentId),
      );
    }
    clawStatements.push(
      this.#db
        .prepare(
          `INSERT INTO top_up_refunds (adjustment_id, transaction_id, amount, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (adjustment_id) DO NOTHING`,
        )
        .bind(input.adjustmentId, input.transactionId, clawBack, input.now),
    );
    const results = await this.#db.batch(clawStatements);
    return (results.at(-1)?.meta.changes ?? 0) > 0;
  }

  async topUpBalance(subscriptionId: string): Promise<number> {
    const row = await this.#db
      .prepare("SELECT balance FROM top_up_credits WHERE subscription_id = ?")
      .bind(subscriptionId)
      .first<{ balance: number }>();
    return row?.balance ?? 0;
  }

  async availableTopUpBalance(
    subscriptionId: string,
    now: number,
  ): Promise<number> {
    const row = await this.#db
      .prepare(
        `SELECT
           COALESCE((SELECT balance FROM top_up_credits WHERE subscription_id = ?), 0)
           - COALESCE((SELECT SUM(amount) FROM model_reservations WHERE subscription_id = ? AND source = 'topup' AND expires_at > ?), 0)
           AS available`,
      )
      .bind(subscriptionId, subscriptionId, now)
      .first<{ available: number }>();
    return Math.max(0, row?.available ?? 0);
  }

  async spending(
    subscriptionId: string,
    period: number,
    now?: number,
  ): Promise<number> {
    const usedRow = await this.#db
      .prepare(
        "SELECT used FROM model_spending WHERE subscription_id = ? AND period = ?",
      )
      .bind(subscriptionId, period)
      .first<{ used: number }>();
    const used = usedRow?.used ?? 0;
    if (now === undefined) return used;
    const reservedRow = await this.#db
      .prepare(
        "SELECT SUM(amount) AS reserved FROM model_reservations WHERE subscription_id = ? AND period = ? AND source = 'plan' AND expires_at > ?",
      )
      .bind(subscriptionId, period, now)
      .first<{ reserved: number | null }>();
    return used + (reservedRow?.reserved ?? 0);
  }

  async spendingBreakdown(
    subscriptionId: string,
    period: number,
    now: number,
  ): Promise<{ readonly held: number; readonly settled: number }> {
    const usedRow = await this.#db
      .prepare(
        "SELECT used FROM model_spending WHERE subscription_id = ? AND period = ?",
      )
      .bind(subscriptionId, period)
      .first<{ used: number }>();
    const reservedRow = await this.#db
      .prepare(
        "SELECT SUM(amount) AS reserved FROM model_reservations WHERE subscription_id = ? AND period = ? AND source = 'plan' AND expires_at > ?",
      )
      .bind(subscriptionId, period, now)
      .first<{ reserved: number | null }>();
    return {
      held: reservedRow?.reserved ?? 0,
      settled: usedRow?.used ?? 0,
    };
  }

  async topUpBreakdown(
    subscriptionId: string,
    now: number,
  ): Promise<{ readonly balance: number; readonly held: number }> {
    const [balRow, reservedRow] = await Promise.all([
      this.#db
        .prepare("SELECT balance FROM top_up_credits WHERE subscription_id = ?")
        .bind(subscriptionId)
        .first<{ balance: number }>(),
      this.#db
        .prepare(
          "SELECT SUM(amount) AS reserved FROM model_reservations WHERE subscription_id = ? AND source = 'topup' AND expires_at > ?",
        )
        .bind(subscriptionId, now)
        .first<{ reserved: number | null }>(),
    ]);
    return {
      balance: balRow?.balance ?? 0,
      held: reservedRow?.reserved ?? 0,
    };
  }

  async windowSpendingBreakdown(
    subscriptionId: string,
    bucketKind: "5h" | "week",
    bucketKey: number,
    now: number,
  ): Promise<{ readonly held: number; readonly settled: number }> {
    const usedRow = await this.#db
      .prepare(
        "SELECT used FROM model_window_spending WHERE subscription_id = ? AND bucket_kind = ? AND bucket_key = ?",
      )
      .bind(subscriptionId, bucketKind, bucketKey)
      .first<{ used: number }>();
    const keyCol = bucketKind === "5h" ? "five_hour_key" : "week_key";
    const reservedRow = await this.#db
      .prepare(
        `SELECT SUM(amount) AS reserved FROM model_reservations
         WHERE subscription_id = ? AND source = 'plan' AND (${keyCol} IS NULL OR ${keyCol} = ?) AND expires_at > ?`,
      )
      .bind(subscriptionId, bucketKey, now)
      .first<{ reserved: number | null }>();
    return {
      held: reservedRow?.reserved ?? 0,
      settled: usedRow?.used ?? 0,
    };
  }

  async windowSpending(
    subscriptionId: string,
    bucketKind: "5h" | "week",
    bucketKey: number,
    now?: number,
  ): Promise<number> {
    if (now === undefined) {
      const usedRow = await this.#db
        .prepare(
          "SELECT used FROM model_window_spending WHERE subscription_id = ? AND bucket_kind = ? AND bucket_key = ?",
        )
        .bind(subscriptionId, bucketKind, bucketKey)
        .first<{ used: number }>();
      return usedRow?.used ?? 0;
    }
    const breakdown = await this.windowSpendingBreakdown(
      subscriptionId,
      bucketKind,
      bucketKey,
      now,
    );
    return breakdown.settled + breakdown.held;
  }

  async #ensureFreeDailyTotalsTable(): Promise<void> {
    await ensureTable(this.#db, "free_daily_totals", FREE_DAILY_TOTALS_DDL);
  }

  async #ensureOwnerAlertEventsTable(): Promise<void> {
    await ensureTable(this.#db, "owner_alert_events", OWNER_ALERT_EVENTS_DDL);
  }

  async #recordFreeDailyTotal(
    dayKey: number,
    isNewSubject: boolean,
  ): Promise<void> {
    await this.#ensureFreeDailyTotalsTable();
    await this.#db.batch([
      this.#db
        .prepare("DELETE FROM free_daily_totals WHERE day_key < ?")
        .bind(dayKey - FREE_DAILY_TOTALS_RETENTION_DAYS),
      this.#db
        .prepare(
          `INSERT INTO free_daily_totals (day_key, requests, unique_subjects)
           VALUES (?, 1, ?)
           ON CONFLICT (day_key) DO UPDATE SET
             requests = requests + 1,
             unique_subjects = unique_subjects + excluded.unique_subjects`,
        )
        .bind(dayKey, isNewSubject ? 1 : 0),
    ]);
  }

  async refundFreeDailyTotal(dayKey: number): Promise<void> {
    await this.#ensureFreeDailyTotalsTable();
    await this.#db
      .prepare(
        `UPDATE free_daily_totals
         SET requests = MAX(0, requests - 1)
         WHERE day_key = ?`,
      )
      .bind(dayKey)
      .run();
  }

  async #reserveFreeSpendingSingle(input: FreeSpendingGuard): Promise<
    | {
        readonly createdNew: boolean;
        readonly ok: true;
        readonly reserved: number;
      }
    | { readonly ok: false }
  > {
    await this.#db
      .prepare("DELETE FROM free_spending WHERE day_key < ?")
      .bind(input.dayKey - 2)
      .run();
    const minReserve = Math.max(1, input.minReserve ?? 1);
    if (input.maxRequests < 1 || input.maxBudget < minReserve) {
      return { ok: false };
    }
    const tryReserve = async (
      amount: number,
    ): Promise<{ readonly createdNew: boolean; readonly ok: boolean }> => {
      if (amount <= 0 || amount > input.maxBudget) {
        return { createdNew: false, ok: false };
      }
      const inserted = await this.#db
        .prepare(
          `INSERT OR IGNORE INTO free_spending (subject_hash, day_key, used, requests)
           VALUES (?, ?, ?, 1)`,
        )
        .bind(input.subjectHash, input.dayKey, amount)
        .run();
      if (inserted.meta.changes > 0) {
        return { createdNew: true, ok: true };
      }
      const updated = await this.#db
        .prepare(
          `UPDATE free_spending
           SET used = used + ?,
               requests = requests + 1
           WHERE subject_hash = ? AND day_key = ?
             AND requests + 1 <= ? AND used + ? <= ?`,
        )
        .bind(
          amount,
          input.subjectHash,
          input.dayKey,
          input.maxRequests,
          amount,
          input.maxBudget,
        )
        .run();
      return { createdNew: false, ok: updated.meta.changes > 0 };
    };

    const primaryAttempt = await tryReserve(input.reserve);
    if (primaryAttempt.ok) {
      return {
        createdNew: primaryAttempt.createdNew,
        ok: true,
        reserved: input.reserve,
      };
    }
    const current = await this.freeSpending(input.subjectHash, input.dayKey);
    if (current.requests >= input.maxRequests) return { ok: false };
    const remaining = input.maxBudget - current.used;
    if (remaining >= minReserve) {
      const clampedAttempt = await tryReserve(remaining);
      if (clampedAttempt.ok) {
        return {
          createdNew: clampedAttempt.createdNew,
          ok: true,
          reserved: remaining,
        };
      }
    }
    return { ok: false };
  }

  async reserveFreeSpending(
    input: FreeSpendingGuard,
  ): Promise<FreeReserveResult> {
    const result = await this.#reserveFreeSpendingSingle(input);
    if (!result.ok) return { ok: false };
    if (input.recordDailyTotal !== false) {
      await this.#recordFreeDailyTotal(input.dayKey, result.createdNew);
    }
    return { ok: true, reserved: result.reserved };
  }

  /**
   * Reserves against multiple free-tier guards (e.g. device, IP and global
   * daily cap), rolling back earlier guards if a later one refuses, and
   * recording strictly ONE hash-free daily aggregate entry per accepted request.
   */
  async reserveFreeSpendingMulti(
    guards: readonly FreeSpendingGuard[],
    options?: { readonly recordDailyTotal?: boolean },
  ): Promise<FreeReserveResult> {
    const applied: {
      readonly createdNew: boolean;
      readonly dayKey: number;
      readonly reserved: number;
      readonly subjectHash: string;
    }[] = [];
    let effectiveReserve: number | undefined;
    for (const guard of guards) {
      const target =
        effectiveReserve === undefined
          ? guard.reserve
          : Math.min(guard.reserve, effectiveReserve);
      const result = await this.#reserveFreeSpendingSingle({
        ...guard,
        reserve: target,
      });
      if (!result.ok) {
        for (const prev of applied) {
          await this.settleFreeSpending({
            cost: 0,
            dayKey: prev.dayKey,
            refundRequest: true,
            reserved: prev.reserved,
            subjectHash: prev.subjectHash,
          });
          if (prev.createdNew) {
            await this.#db
              .prepare(
                `DELETE FROM free_spending
                 WHERE subject_hash = ? AND day_key = ?
                   AND requests <= 0 AND used <= 0`,
              )
              .bind(prev.subjectHash, prev.dayKey)
              .run();
          }
        }
        return {
          ok: false,
          ...(guard.reason ? { reason: guard.reason } : {}),
        };
      }
      applied.push({
        createdNew: result.createdNew,
        dayKey: guard.dayKey,
        reserved: result.reserved,
        subjectHash: guard.subjectHash,
      });
      effectiveReserve =
        effectiveReserve === undefined
          ? result.reserved
          : Math.min(effectiveReserve, result.reserved);
    }
    const finalReserved = effectiveReserve ?? 0;
    for (const prev of applied) {
      if (prev.reserved > finalReserved) {
        await this.settleFreeSpending({
          cost: finalReserved,
          dayKey: prev.dayKey,
          reserved: prev.reserved,
          subjectHash: prev.subjectHash,
        });
      }
    }
    if (options?.recordDailyTotal !== false && applied.length > 0) {
      await this.#recordFreeDailyTotal(
        applied[0]!.dayKey,
        applied[0]!.createdNew,
      );
    }
    return { ok: true, reserved: finalReserved };
  }

  async settleFreeSpending(input: {
    readonly cost: number;
    readonly dayKey: number;
    readonly refundRequest?: boolean;
    readonly reserved: number;
    readonly subjectHash: string;
  }): Promise<void> {
    const requestDelta = input.refundRequest ? -1 : 0;
    await this.#db
      .prepare(
        `UPDATE free_spending
         SET used = MAX(0, used + ?),
             requests = MAX(0, requests + ?)
         WHERE subject_hash = ? AND day_key = ?`,
      )
      .bind(
        input.cost - input.reserved,
        requestDelta,
        input.subjectHash,
        input.dayKey,
      )
      .run();
  }

  async freeSpending(
    subjectHash: string,
    dayKey: number,
  ): Promise<{ readonly requests: number; readonly used: number }> {
    const row = await this.#db
      .prepare(
        "SELECT used, requests FROM free_spending WHERE subject_hash = ? AND day_key = ?",
      )
      .bind(subjectHash, dayKey)
      .first<{ requests: number; used: number }>();
    return { requests: row?.requests ?? 0, used: row?.used ?? 0 };
  }

  async upsertStoreSubscription(input: {
    readonly accountSecretHash?: string;
    readonly appAccountToken?: string;
    readonly consumptionConsent?: boolean;
    readonly environment: "production" | "sandbox";
    readonly externalId: string;
    readonly latestTransactionId?: string;
    readonly now: number;
    readonly productId: string;
    readonly purchaseToken?: string;
    readonly replaceAccountSecret?: boolean;
    readonly replaceAppAccountToken?: boolean;
    readonly store: "apple" | "google";
    readonly subscriptionId: string;
  }): Promise<void> {
    const consentValue = input.consumptionConsent === true ? 1 : 0;
    const normalizedAccountToken = input.appAccountToken
      ? input.appAccountToken.trim().toLowerCase()
      : null;
    const normalizedSecretHash = input.accountSecretHash
      ? input.accountSecretHash.trim().toLowerCase()
      : null;
    const replaceTokenFlag = input.replaceAppAccountToken ? 1 : 0;
    const replaceSecretFlag = input.replaceAccountSecret ? 1 : 0;
    const upsertStmt = this.#db
      .prepare(
        `INSERT INTO store_subscriptions (
           store, external_id, subscription_id, product_id, environment,
           purchase_token, latest_transaction_id, consumption_consent,
           app_account_token, account_secret_hash, retired_at, replaced_by_external_id,
           created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
         ON CONFLICT (store, external_id) DO UPDATE SET
           subscription_id = excluded.subscription_id,
           product_id = excluded.product_id,
           environment = excluded.environment,
           purchase_token = COALESCE(excluded.purchase_token, store_subscriptions.purchase_token),
           latest_transaction_id = COALESCE(excluded.latest_transaction_id, store_subscriptions.latest_transaction_id),
           consumption_consent = CASE
             WHEN ? IS NOT NULL THEN ?
             ELSE store_subscriptions.consumption_consent
           END,
           app_account_token = CASE
             WHEN ? = 1 AND excluded.app_account_token IS NOT NULL THEN excluded.app_account_token
             ELSE COALESCE(store_subscriptions.app_account_token, excluded.app_account_token)
           END,
           account_secret_hash = CASE
             WHEN ? = 1 THEN excluded.account_secret_hash
             ELSE COALESCE(store_subscriptions.account_secret_hash, excluded.account_secret_hash)
           END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        input.store,
        input.externalId,
        input.subscriptionId,
        input.productId,
        input.environment,
        input.purchaseToken ?? null,
        input.latestTransactionId ?? null,
        consentValue,
        normalizedAccountToken,
        normalizedSecretHash,
        input.now,
        input.now,
        input.consumptionConsent === undefined ? null : consentValue,
        consentValue,
        replaceTokenFlag,
        replaceSecretFlag,
      );

    const statements: SqlStatement[] = [upsertStmt];
    if (input.replaceAccountSecret) {
      statements.push(
        this.#db
          .prepare(
            `UPDATE store_subscriptions
             SET account_secret_hash = ?, updated_at = ?
             WHERE subscription_id = ?`,
          )
          .bind(normalizedSecretHash, input.now, input.subscriptionId),
      );
    }
    if (input.replaceAppAccountToken && normalizedAccountToken !== null) {
      statements.push(
        this.#db
          .prepare(
            `UPDATE store_subscriptions
             SET app_account_token = ?, updated_at = ?
             WHERE subscription_id = ?`,
          )
          .bind(normalizedAccountToken, input.now, input.subscriptionId),
      );
    }
    if (statements.length === 1) {
      await statements[0]!.run();
    } else {
      await this.#db.batch(statements);
    }
  }

  /**
   * Marks an old store purchase token as retired after an upgrade/downgrade
   * (`linkedPurchaseToken`), keeping its mapping to the canonical subscriptionId
   * while clearing the old token so it cannot be replayed or overwrite the new plan.
   */
  async retireStoreSubscriptionToken(input: {
    readonly accountSecretHash?: string;
    readonly appAccountToken?: string;
    readonly environment: "production" | "sandbox";
    readonly now: number;
    readonly oldExternalId: string;
    readonly productId: string;
    readonly replaceAccountSecret?: boolean;
    readonly replaceAppAccountToken?: boolean;
    readonly replacedByExternalId: string;
    readonly store: "apple" | "google";
    readonly subscriptionId: string;
  }): Promise<void> {
    const normalizedAccountToken = input.appAccountToken
      ? input.appAccountToken.trim().toLowerCase()
      : null;
    const normalizedSecretHash = input.accountSecretHash
      ? input.accountSecretHash.trim().toLowerCase()
      : null;
    const replaceTokenFlag = input.replaceAppAccountToken ? 1 : 0;
    const replaceSecretFlag = input.replaceAccountSecret ? 1 : 0;
    await this.#db
      .prepare(
        `INSERT INTO store_subscriptions (
           store, external_id, subscription_id, product_id, environment,
           purchase_token, latest_transaction_id, consumption_consent,
           app_account_token, account_secret_hash, retired_at, replaced_by_external_id,
           created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (store, external_id) DO UPDATE SET
           purchase_token = NULL,
           retired_at = COALESCE(store_subscriptions.retired_at, excluded.retired_at),
           replaced_by_external_id = COALESCE(store_subscriptions.replaced_by_external_id, excluded.replaced_by_external_id),
           app_account_token = CASE
             WHEN ? = 1 AND excluded.app_account_token IS NOT NULL THEN excluded.app_account_token
             ELSE COALESCE(store_subscriptions.app_account_token, excluded.app_account_token)
           END,
           account_secret_hash = CASE
             WHEN ? = 1 THEN excluded.account_secret_hash
             ELSE COALESCE(store_subscriptions.account_secret_hash, excluded.account_secret_hash)
           END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        input.store,
        input.oldExternalId,
        input.subscriptionId,
        input.productId,
        input.environment,
        normalizedAccountToken,
        normalizedSecretHash,
        input.now,
        input.replacedByExternalId,
        input.now,
        input.now,
        replaceTokenFlag,
        replaceSecretFlag,
      )
      .run();
  }

  async findStoreSubscription(
    store: "apple" | "google",
    externalId: string,
  ): Promise<{
    readonly accountSecretHash?: string;
    readonly appAccountToken?: string;
    readonly consumptionConsent: boolean;
    readonly createdAt: number;
    readonly environment: "production" | "sandbox";
    readonly externalId: string;
    readonly latestTransactionId?: string;
    readonly productId: string;
    readonly purchaseToken?: string;
    readonly replacedByExternalId?: string;
    readonly retiredAt?: number;
    readonly store: "apple" | "google";
    readonly subscriptionId: string;
    readonly updatedAt: number;
  } | null> {
    const row = await this.#db
      .prepare(
        `SELECT store, external_id, subscription_id, product_id, environment,
                purchase_token, latest_transaction_id, consumption_consent,
                app_account_token, account_secret_hash, retired_at,
                replaced_by_external_id, created_at, updated_at
         FROM store_subscriptions
         WHERE store = ? AND external_id = ?`,
      )
      .bind(store, externalId)
      .first<{
        account_secret_hash: string | null;
        app_account_token: string | null;
        consumption_consent: number;
        created_at: number;
        environment: string;
        external_id: string;
        latest_transaction_id: string | null;
        product_id: string;
        purchase_token: string | null;
        replaced_by_external_id: string | null;
        retired_at: number | null;
        store: string;
        subscription_id: string;
        updated_at: number;
      }>();
    if (!row) return null;
    return {
      ...(row.account_secret_hash
        ? { accountSecretHash: row.account_secret_hash }
        : {}),
      ...(row.app_account_token
        ? { appAccountToken: row.app_account_token }
        : {}),
      consumptionConsent: row.consumption_consent === 1,
      createdAt: row.created_at,
      environment: row.environment === "sandbox" ? "sandbox" : "production",
      externalId: row.external_id,
      ...(row.latest_transaction_id
        ? { latestTransactionId: row.latest_transaction_id }
        : {}),
      productId: row.product_id,
      ...(row.purchase_token ? { purchaseToken: row.purchase_token } : {}),
      ...(row.replaced_by_external_id
        ? { replacedByExternalId: row.replaced_by_external_id }
        : {}),
      ...(row.retired_at !== null ? { retiredAt: row.retired_at } : {}),
      store: row.store === "google" ? "google" : "apple",
      subscriptionId: row.subscription_id,
      updatedAt: row.updated_at,
    };
  }

  async findStoreAccountSecretHashBySubscription(
    subscriptionId: string,
  ): Promise<string | undefined> {
    const row = await this.#db
      .prepare(
        `SELECT account_secret_hash FROM store_subscriptions
         WHERE subscription_id = ? AND account_secret_hash IS NOT NULL
         LIMIT 1`,
      )
      .bind(subscriptionId)
      .first<{ account_secret_hash: string }>();
    return row?.account_secret_hash;
  }

  async saveStoreTransferCode(input: {
    readonly codeHash: string;
    readonly createdByDeviceId: string;
    readonly expiresAt: number;
    readonly now: number;
    readonly subscriptionId: string;
  }): Promise<void> {
    await this.#db
      .prepare("DELETE FROM store_transfer_codes WHERE expires_at <= ?")
      .bind(input.now)
      .run();
    await this.#db
      .prepare(
        `INSERT INTO store_transfer_codes
           (code_hash, subscription_id, created_by_device_id, created_at, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .bind(
        input.codeHash,
        input.subscriptionId,
        input.createdByDeviceId,
        input.now,
        input.expiresAt,
      )
      .run();
  }

  async hasValidStoreTransferCode(input: {
    readonly codeHash: string;
    readonly now: number;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const row = await this.#db
      .prepare(
        `SELECT 1 AS found FROM store_transfer_codes
         WHERE code_hash = ? AND subscription_id = ?
           AND consumed_at IS NULL AND expires_at > ?`,
      )
      .bind(input.codeHash, input.subscriptionId, input.now)
      .first<{ found: number }>();
    return row !== null;
  }

  async consumeStoreTransferCode(input: {
    readonly codeHash: string;
    readonly now: number;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const { meta } = await this.#db
      .prepare(
        `UPDATE store_transfer_codes
         SET consumed_at = ?
         WHERE code_hash = ? AND subscription_id = ?
           AND consumed_at IS NULL AND expires_at > ?`,
      )
      .bind(input.now, input.codeHash, input.subscriptionId, input.now)
      .run();
    return meta.changes > 0;
  }

  async countRecentFailedStoreTransferAttempts(input: {
    readonly now: number;
    readonly subscriptionId: string;
    readonly windowMs: number;
  }): Promise<number> {
    const cutoff = input.now - input.windowMs;
    const row = await this.#db
      .prepare(
        `SELECT COUNT(*) AS attempts FROM store_transfer_code_attempts
         WHERE subscription_id = ? AND attempted_at > ?`,
      )
      .bind(input.subscriptionId, cutoff)
      .first<{ attempts: number }>();
    return row?.attempts ?? 0;
  }

  async recordFailedStoreTransferAttempt(input: {
    readonly now: number;
    readonly subscriptionId: string;
    readonly windowMs: number;
  }): Promise<number> {
    const cutoff = input.now - input.windowMs;
    await this.#db.batch([
      this.#db
        .prepare(
          `DELETE FROM store_transfer_code_attempts
           WHERE attempted_at <= ?`,
        )
        .bind(cutoff),
      this.#db
        .prepare(
          `INSERT INTO store_transfer_code_attempts
             (subscription_id, attempted_at)
           VALUES (?, ?)`,
        )
        .bind(input.subscriptionId, input.now),
    ]);
    return this.countRecentFailedStoreTransferAttempts(input);
  }

  async invalidateStoreTransferCodes(
    subscriptionId: string,
    now: number,
  ): Promise<void> {
    await this.#db
      .prepare(
        `UPDATE store_transfer_codes
         SET consumed_at = ?
         WHERE subscription_id = ? AND consumed_at IS NULL`,
      )
      .bind(now, subscriptionId)
      .run();
  }

  /**
   * Atomically moves a mobile subscription to a reinstalled device across
   * concurrent requests and independent Worker isolates / DB handles:
   * - Cross-worker D1 lease (`store_reclaim_leases`): rejects concurrent
   *   different-phone reclaims immediately with `"in_progress"` (0 moves burned)
   *   while serialising concurrent retries from the same `newDeviceId`.
   * - Single atomic SQL batch (`reclaim_token`): decides sole-mobile ownership
   *   and quota inside one transaction so same-phone retries consume strictly
   *   0 extra moves (even when 0 remaining moves are left), while real moves
   *   count 1 move and atomically replace credentials.
   */
  async reclaimMobileDevice(input: {
    readonly accountSecretHash?: string;
    readonly appAccountToken?: string;
    readonly maxReclaims: number;
    readonly newDeviceId: string;
    readonly now: number;
    readonly replaceAppAccountToken?: boolean;
    readonly subscriptionId: string;
    readonly windowMs: number;
  }): Promise<ReclaimMobileDeviceResult> {
    const inFlightMap = getInFlightReclaimsMap(this.#db);
    for (;;) {
      const active = inFlightMap.get(input.subscriptionId);
      if (!active) break;
      if (active.deviceId !== input.newDeviceId) {
        return "in_progress";
      }
      await active.done;
    }

    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const claim: InFlightReclaim = { deviceId: input.newDeviceId, done };
    inFlightMap.set(input.subscriptionId, claim);

    const leaseToken = randomUUID();
    let leaseAcquired = false;

    const tryInsertLease = async () => {
      const leaseExpiresAt = input.now + RECLAIM_LEASE_TTL_MS;
      try {
        return await this.#db
          .prepare(
            `INSERT INTO store_reclaim_leases
               (subscription_id, holder_device_id, lease_token, expires_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (subscription_id) DO UPDATE SET
               holder_device_id = excluded.holder_device_id,
               lease_token = excluded.lease_token,
               expires_at = excluded.expires_at
             WHERE store_reclaim_leases.expires_at <= ?`,
          )
          .bind(
            input.subscriptionId,
            input.newDeviceId,
            leaseToken,
            leaseExpiresAt,
            input.now,
          )
          .run();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!/no such table:\s*store_reclaim_leases/iu.test(msg)) {
          throw error;
        }
        await ensureStoreReclaimSchema(this.#db);
        return this.#db
          .prepare(
            `INSERT INTO store_reclaim_leases
               (subscription_id, holder_device_id, lease_token, expires_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (subscription_id) DO UPDATE SET
               holder_device_id = excluded.holder_device_id,
               lease_token = excluded.lease_token,
               expires_at = excluded.expires_at
             WHERE store_reclaim_leases.expires_at <= ?`,
          )
          .bind(
            input.subscriptionId,
            input.newDeviceId,
            leaseToken,
            leaseExpiresAt,
            input.now,
          )
          .run();
      }
    };

    try {
      for (let poll = 0; poll < MAX_SAME_DEVICE_LEASE_POLLS; poll += 1) {
        const leaseAttempt = await tryInsertLease();
        if (leaseAttempt.meta.changes > 0) {
          leaseAcquired = true;
          break;
        }

        const existingLease = await this.#db
          .prepare(
            `SELECT holder_device_id, expires_at
             FROM store_reclaim_leases
             WHERE subscription_id = ?`,
          )
          .bind(input.subscriptionId)
          .first<{ expires_at: number; holder_device_id: string }>();

        if (existingLease) {
          if (
            existingLease.expires_at > input.now &&
            existingLease.holder_device_id !== input.newDeviceId
          ) {
            return "in_progress";
          }
          if (
            existingLease.expires_at > input.now &&
            existingLease.holder_device_id === input.newDeviceId
          ) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, SAME_DEVICE_LEASE_POLL_MS);
            });
            continue;
          }
          continue;
        }

        // The competing lease holder released its row between INSERT and SELECT.
        // If `newDeviceId` is now the sole mobile device, it was a same-phone
        // request that just finished; otherwise another phone held the lease.
        const { results: currentMobiles } = await this.#db
          .prepare(
            `SELECT device_id FROM devices
             WHERE subscription_id = ? AND device_kind = 'mobile'`,
          )
          .bind(input.subscriptionId)
          .all<{ device_id: string }>();
        if (
          currentMobiles.length === 1 &&
          currentMobiles[0]!.device_id === input.newDeviceId
        ) {
          continue;
        }
        return "in_progress";
      }

      if (!leaseAcquired) {
        return "in_progress";
      }

      const normalizedSecretHash = input.accountSecretHash
        ? input.accountSecretHash.trim().toLowerCase()
        : null;
      const normalizedAccountToken = input.appAccountToken
        ? input.appAccountToken.trim().toLowerCase()
        : null;
      const replaceTokenFlag = input.replaceAppAccountToken ? 1 : 0;
      const cutoff = input.now - input.windowMs;
      const reclaimToken = randomUUID();

      const buildReclaimBatch = () => [
        this.#db
          .prepare(
            `INSERT INTO store_device_reclaims
               (subscription_id, new_device_id, reclaimed_at, reclaim_token)
             SELECT ?, ?, ?, ?
             WHERE ? >= 1
               AND NOT (
                 (SELECT COUNT(*) FROM devices WHERE subscription_id = ? AND device_kind = 'mobile') = 1
                 AND EXISTS (
                   SELECT 1 FROM devices
                   WHERE subscription_id = ? AND device_kind = 'mobile' AND device_id = ?
                 )
               )
               AND (
                 SELECT COUNT(*) FROM store_device_reclaims
                 WHERE subscription_id = ? AND reclaimed_at >= ?
               ) < ?`,
          )
          .bind(
            input.subscriptionId,
            input.newDeviceId,
            input.now,
            reclaimToken,
            input.maxReclaims,
            input.subscriptionId,
            input.subscriptionId,
            input.newDeviceId,
            input.subscriptionId,
            cutoff,
            input.maxReclaims,
          ),
        this.#db
          .prepare(
            `DELETE FROM devices
             WHERE subscription_id = ?
               AND device_kind = 'mobile'
               AND device_id <> ?
               AND (
                 EXISTS (
                   SELECT 1 FROM store_device_reclaims
                   WHERE subscription_id = ? AND reclaim_token = ?
                 )
                 OR (
                   (SELECT COUNT(*) FROM devices WHERE subscription_id = ? AND device_kind = 'mobile') = 1
                   AND EXISTS (
                     SELECT 1 FROM devices
                     WHERE subscription_id = ? AND device_kind = 'mobile' AND device_id = ?
                   )
                 )
               )`,
          )
          .bind(
            input.subscriptionId,
            input.newDeviceId,
            input.subscriptionId,
            reclaimToken,
            input.subscriptionId,
            input.subscriptionId,
            input.newDeviceId,
          ),
        this.#db
          .prepare(
            `INSERT INTO devices (subscription_id, device_id, added_at, device_kind)
             SELECT ?, ?, ?, 'mobile'
             WHERE (
               EXISTS (
                 SELECT 1 FROM store_device_reclaims
                 WHERE subscription_id = ? AND reclaim_token = ?
               )
               OR (
                 (SELECT COUNT(*) FROM devices WHERE subscription_id = ? AND device_kind = 'mobile') = 1
                 AND EXISTS (
                   SELECT 1 FROM devices
                   WHERE subscription_id = ? AND device_kind = 'mobile' AND device_id = ?
                 )
               )
             )
             ON CONFLICT (subscription_id, device_id) DO UPDATE SET
               added_at = CASE
                 WHEN EXISTS (
                   SELECT 1 FROM store_device_reclaims
                   WHERE subscription_id = ? AND reclaim_token = ?
                 ) THEN excluded.added_at
                 ELSE devices.added_at
               END,
               device_kind = 'mobile'`,
          )
          .bind(
            input.subscriptionId,
            input.newDeviceId,
            input.now,
            input.subscriptionId,
            reclaimToken,
            input.subscriptionId,
            input.subscriptionId,
            input.newDeviceId,
            input.subscriptionId,
            reclaimToken,
          ),
        this.#db
          .prepare(
            `UPDATE store_subscriptions
             SET account_secret_hash = CASE
                   WHEN EXISTS (
                     SELECT 1 FROM store_device_reclaims
                     WHERE subscription_id = ? AND reclaim_token = ?
                   ) THEN ?
                   ELSE COALESCE(?, account_secret_hash)
                 END,
                 app_account_token = CASE
                   WHEN ? = 1 AND ? IS NOT NULL THEN ?
                   WHEN EXISTS (
                     SELECT 1 FROM store_device_reclaims
                     WHERE subscription_id = ? AND reclaim_token = ?
                   ) THEN app_account_token
                   ELSE COALESCE(app_account_token, ?)
                 END,
                 updated_at = CASE
                   WHEN EXISTS (
                     SELECT 1 FROM store_device_reclaims
                     WHERE subscription_id = ? AND reclaim_token = ?
                   ) OR ? IS NOT NULL OR ? IS NOT NULL
                     THEN ?
                   ELSE updated_at
                 END
             WHERE subscription_id = ?
               AND (
                 EXISTS (
                   SELECT 1 FROM store_device_reclaims
                   WHERE subscription_id = ? AND reclaim_token = ?
                 )
                 OR (
                   (SELECT COUNT(*) FROM devices WHERE subscription_id = ? AND device_kind = 'mobile') = 1
                   AND EXISTS (
                     SELECT 1 FROM devices
                     WHERE subscription_id = ? AND device_kind = 'mobile' AND device_id = ?
                   )
                 )
               )`,
          )
          .bind(
            input.subscriptionId,
            reclaimToken,
            normalizedSecretHash,
            normalizedSecretHash,
            replaceTokenFlag,
            normalizedAccountToken,
            normalizedAccountToken,
            input.subscriptionId,
            reclaimToken,
            normalizedAccountToken,
            input.subscriptionId,
            reclaimToken,
            normalizedSecretHash,
            normalizedAccountToken,
            input.now,
            input.subscriptionId,
            input.subscriptionId,
            reclaimToken,
            input.subscriptionId,
            input.subscriptionId,
            input.newDeviceId,
          ),
      ];

      let batchResults: readonly {
        readonly meta: { readonly changes: number };
      }[];
      try {
        batchResults = await this.#db.batch(buildReclaimBatch());
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (
          !/(?:no column named|no such column:)\s*reclaim_token/iu.test(msg)
        ) {
          throw error;
        }
        await ensureStoreReclaimSchema(this.#db);
        batchResults = await this.#db.batch(buildReclaimBatch());
      }

      return batchResults[0]?.meta.changes === 1 ||
        (batchResults[2]?.meta.changes ?? 0) >= 1
        ? "ok"
        : "limit_reached";
    } finally {
      if (leaseAcquired) {
        await this.#db
          .prepare(
            `DELETE FROM store_reclaim_leases
             WHERE (subscription_id = ? AND lease_token = ?)
                OR expires_at <= ?`,
          )
          .bind(input.subscriptionId, leaseToken, input.now)
          .run()
          .catch(() => undefined);
      }
      if (inFlightMap.get(input.subscriptionId) === claim) {
        inFlightMap.delete(input.subscriptionId);
      }
      release();
    }
  }

  /**
   * Atomically claims an owner subscription alert deduplication key so
   * concurrent or retried webhook deliveries emit strictly one alert, while
   * pruning entries older than 90 days.
   */
  async claimOwnerAlertEvent(
    dedupKey: string,
    nowMs: number,
  ): Promise<boolean> {
    await this.#ensureOwnerAlertEventsTable();
    const cutoff = nowMs - OWNER_ALERT_RETENTION_MS;
    await this.#db
      .prepare("DELETE FROM owner_alert_events WHERE sent_at < ?")
      .bind(cutoff)
      .run();
    const { meta } = await this.#db
      .prepare(
        `INSERT OR IGNORE INTO owner_alert_events (dedup_key, sent_at)
         VALUES (?, ?)`,
      )
      .bind(dedupKey, nowMs)
      .run();
    return meta.changes === 1;
  }

  /**
   * Clears a previously recorded owner subscription alert deduplication key
   * (for example when a subscriber re-enables renewal after cancelling within
   * the same billing period, so a subsequent second cancellation alerts again).
   */
  async clearOwnerAlertEvent(dedupKey: string): Promise<void> {
    await this.#ensureOwnerAlertEventsTable();
    await this.#db
      .prepare("DELETE FROM owner_alert_events WHERE dedup_key = ?")
      .bind(dedupKey)
      .run();
  }

  /**
   * Returns strictly aggregate non-PII adoption metrics across Stripe, Apple
   * App Store, and Google Play (excluding sandbox mobile store records).
   * 7-day free-tier stats are read exclusively from the hash-free
   * `free_daily_totals` table so hashed IP/device counters never persist past 2 days.
   */
  async internalStats(input: {
    readonly globalFreeHash?: string;
    readonly globalSearchHash?: string;
    readonly latePaymentMs: number;
    readonly nowMs: number;
  }): Promise<InternalBillingStatsV1> {
    const DAY_MS = 24 * 60 * 60_000;
    const minDayKey = Math.floor(input.nowMs / DAY_MS) - 6;

    await this.#ensureFreeDailyTotalsTable();

    const [subRows, deviceRows, freeTotalsRow] = await Promise.all([
      this.#db
        .prepare(
          `SELECT
             s.plan AS plan,
             CASE
               WHEN EXISTS (
                 SELECT 1 FROM store_subscriptions ss
                 WHERE ss.subscription_id = s.id AND ss.store = 'apple'
               ) OR s.id LIKE 'apple\\_%' ESCAPE '\\'
                 THEN 'apple'
               WHEN EXISTS (
                 SELECT 1 FROM store_subscriptions ss
                 WHERE ss.subscription_id = s.id AND ss.store = 'google'
               ) OR s.id LIKE 'google\\_%' ESCAPE '\\'
                 THEN 'google'
               ELSE 'stripe'
             END AS store,
             COUNT(*) AS count,
             COALESCE(SUM(s.seats), 0) AS seats
           FROM subscriptions s
           WHERE s.status IN ('active', 'trialing', 'past_due')
             AND s.paid_through + ? > ?
             AND NOT (
               s.id LIKE 'apple\\_sandbox\\_%' ESCAPE '\\'
               OR s.customer_id LIKE 'apple\\_sandbox:%' ESCAPE '\\'
               OR EXISTS (
                 SELECT 1 FROM store_subscriptions ss
                 WHERE ss.subscription_id = s.id AND ss.environment = 'sandbox'
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM revoked_subscriptions r
               WHERE r.subscription_id = s.id
                 AND (s.paid_through <= r.revoked_through OR ? <= r.revoked_through)
             )
           GROUP BY s.plan, store`,
        )
        .bind(input.latePaymentMs, input.nowMs, input.nowMs)
        .all<{
          count: number;
          plan: string;
          seats: number;
          store: string;
        }>(),
      this.#db
        .prepare(
          `SELECT
             COALESCE(d.device_kind, 'computer') AS kind,
             COUNT(*) AS count
           FROM devices d
           INNER JOIN subscriptions s ON s.id = d.subscription_id
           WHERE s.status IN ('active', 'trialing', 'past_due')
             AND s.paid_through + ? > ?
             AND NOT (
               s.id LIKE 'apple\\_sandbox\\_%' ESCAPE '\\'
               OR s.customer_id LIKE 'apple\\_sandbox:%' ESCAPE '\\'
               OR EXISTS (
                 SELECT 1 FROM store_subscriptions ss
                 WHERE ss.subscription_id = s.id AND ss.environment = 'sandbox'
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM revoked_subscriptions r
               WHERE r.subscription_id = s.id
                 AND (s.paid_through <= r.revoked_through OR ? <= r.revoked_through)
             )
           GROUP BY COALESCE(d.device_kind, 'computer')`,
        )
        .bind(input.latePaymentMs, input.nowMs, input.nowMs)
        .all<{ count: number; kind: string }>(),
      this.#db
        .prepare(
          `SELECT
             COALESCE(SUM(requests), 0) AS requests,
             COALESCE(SUM(unique_subjects), 0) AS unique_subjects
           FROM free_daily_totals
           WHERE day_key >= ?`,
        )
        .bind(minDayKey)
        .first<{ requests: number; unique_subjects: number }>(),
    ]);

    const byPlan: Record<
      PaidPlanIdV1,
      { apple: number; google: number; stripe: number; total: number }
    > = {
      business: { apple: 0, google: 0, stripe: 0, total: 0 },
      cloud_sync: { apple: 0, google: 0, stripe: 0, total: 0 },
      pro: { apple: 0, google: 0, stripe: 0, total: 0 },
      professional: { apple: 0, google: 0, stripe: 0, total: 0 },
    };

    let totalActiveSeats = 0;
    for (const row of subRows.results) {
      const count = Number(row.count ?? 0);
      const seats = Number(row.seats ?? 0);
      totalActiveSeats += seats;
      if (Object.hasOwn(byPlan, row.plan)) {
        const bucket = byPlan[row.plan as PaidPlanIdV1];
        if (row.store === "apple") {
          bucket.apple += count;
        } else if (row.store === "google") {
          bucket.google += count;
        } else {
          bucket.stripe += count;
        }
        bucket.total += count;
      }
    }

    let computerDevices = 0;
    let mobileDevices = 0;
    for (const row of deviceRows.results) {
      const count = Number(row.count ?? 0);
      if (row.kind === "mobile") {
        mobileDevices += count;
      } else {
        computerDevices += count;
      }
    }

    return {
      activeDevices: {
        computer: computerDevices,
        mobile: mobileDevices,
        total: computerDevices + mobileDevices,
      },
      activeSubscriptionsByPlanAndStore: byPlan,
      freeTierRequests7d: Number(freeTotalsRow?.requests ?? 0),
      freeTierUniqueSubjects7d: Number(freeTotalsRow?.unique_subjects ?? 0),
      generatedAt: new Date(input.nowMs).toISOString(),
      totalActiveSeats,
    };
  }

  async recordStoreRefundHistory(input: {
    readonly expiresDate?: number;
    readonly externalId: string;
    readonly id: string;
    readonly reason: string;
    readonly recordedAt: number;
    readonly revoked: boolean;
    readonly store: "apple" | "google";
    readonly subscriptionId: string;
    readonly transactionId?: string;
  }): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO store_refund_history (
           id, store, subscription_id, external_id, transaction_id,
           expires_date, reason, revoked, recorded_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(
        input.id,
        input.store,
        input.subscriptionId,
        input.externalId,
        input.transactionId ?? null,
        input.expiresDate ?? null,
        input.reason,
        input.revoked ? 1 : 0,
        input.recordedAt,
      )
      .run();
  }

  async listStoreRefundHistory(subscriptionId: string): Promise<
    readonly {
      readonly expiresDate?: number;
      readonly externalId: string;
      readonly id: string;
      readonly reason: string;
      readonly recordedAt: number;
      readonly revoked: boolean;
      readonly store: "apple" | "google";
      readonly subscriptionId: string;
      readonly transactionId?: string;
    }[]
  > {
    const { results } = await this.#db
      .prepare(
        `SELECT id, store, subscription_id, external_id, transaction_id,
                expires_date, reason, revoked, recorded_at
         FROM store_refund_history
         WHERE subscription_id = ?
         ORDER BY recorded_at ASC, id ASC`,
      )
      .bind(subscriptionId)
      .all<{
        expires_date: number | null;
        external_id: string;
        id: string;
        reason: string;
        recorded_at: number;
        revoked: number;
        store: string;
        subscription_id: string;
        transaction_id: string | null;
      }>();
    return results.map((row) => ({
      ...(row.expires_date !== null ? { expiresDate: row.expires_date } : {}),
      externalId: row.external_id,
      id: row.id,
      reason: row.reason,
      recordedAt: row.recorded_at,
      revoked: row.revoked === 1,
      store: row.store === "google" ? "google" : "apple",
      subscriptionId: row.subscription_id,
      ...(row.transaction_id ? { transactionId: row.transaction_id } : {}),
    }));
  }

  async updateStoreConsumptionConsent(input: {
    readonly consumptionConsent: boolean;
    readonly now: number;
    readonly store: "apple" | "google";
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const { meta } = await this.#db
      .prepare(
        `UPDATE store_subscriptions
         SET consumption_consent = ?, updated_at = ?
         WHERE store = ? AND subscription_id = ?`,
      )
      .bind(
        input.consumptionConsent ? 1 : 0,
        input.now,
        input.store,
        input.subscriptionId,
      )
      .run();
    return meta.changes > 0;
  }

  /**
   * Claims a store webhook event for exclusive processing (`in_progress`).
   * - `"claimed"`: caller owns processing and MUST call either
   *   `completeStoreWebhookEvent` on success or `releaseStoreWebhookEvent` on failure.
   * - `"completed"`: already finished earlier (safe idempotent duplicate).
   * - `"in_progress"`: another worker currently holds a fresh lease; caller
   *   should return a retryable error (503) rather than acknowledging early.
   */
  async beginStoreWebhookEvent(
    store: "apple" | "google",
    eventId: string,
    nowMs: number,
    leaseMs = 60_000,
  ): Promise<"claimed" | "completed" | "in_progress"> {
    const inserted = await this.#db
      .prepare(
        `INSERT OR IGNORE INTO store_webhook_events
           (store, event_id, status, received_at, updated_at)
         VALUES (?, ?, 'in_progress', ?, ?)`,
      )
      .bind(store, eventId, nowMs, nowMs)
      .run();
    if (inserted.meta.changes > 0) return "claimed";

    const existing = await this.#db
      .prepare(
        `SELECT status, updated_at FROM store_webhook_events
         WHERE store = ? AND event_id = ?`,
      )
      .bind(store, eventId)
      .first<{ status: string; updated_at: number }>();
    if (!existing) {
      // Deleted concurrently after a failure; retry claim once.
      const retry = await this.#db
        .prepare(
          `INSERT OR IGNORE INTO store_webhook_events
             (store, event_id, status, received_at, updated_at)
           VALUES (?, ?, 'in_progress', ?, ?)`,
        )
        .bind(store, eventId, nowMs, nowMs)
        .run();
      return retry.meta.changes > 0 ? "claimed" : "in_progress";
    }
    if (existing.status === "completed") return "completed";
    if (existing.updated_at + leaseMs <= nowMs) {
      const reclaimed = await this.#db
        .prepare(
          `UPDATE store_webhook_events
           SET updated_at = ?
           WHERE store = ? AND event_id = ?
             AND status = 'in_progress'
             AND updated_at = ?`,
        )
        .bind(nowMs, store, eventId, existing.updated_at)
        .run();
      if (reclaimed.meta.changes > 0) return "claimed";
    }
    return "in_progress";
  }

  async completeStoreWebhookEvent(
    store: "apple" | "google",
    eventId: string,
    completedAt: number,
  ): Promise<void> {
    await this.#db
      .prepare(
        `UPDATE store_webhook_events
         SET status = 'completed', updated_at = ?
         WHERE store = ? AND event_id = ?`,
      )
      .bind(completedAt, store, eventId)
      .run();
  }

  async releaseStoreWebhookEvent(
    store: "apple" | "google",
    eventId: string,
  ): Promise<void> {
    await this.#db
      .prepare(
        `DELETE FROM store_webhook_events
         WHERE store = ? AND event_id = ? AND status = 'in_progress'`,
      )
      .bind(store, eventId)
      .run();
  }

  async revokeStoreSubscription(input: {
    readonly eventAt?: string;
    readonly now: number;
    readonly reason: string;
    readonly revokedThrough: number;
    readonly subscriptionId: string;
  }): Promise<void> {
    const eventIso = input.eventAt ?? new Date(input.now).toISOString();
    await this.#db.batch([
      this.#db
        .prepare(
          `INSERT INTO revoked_subscriptions (subscription_id, revoked_through, reason, revoked_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (subscription_id) DO UPDATE SET
             revoked_through = MAX(revoked_subscriptions.revoked_through, excluded.revoked_through),
             reason = excluded.reason,
             revoked_at = excluded.revoked_at`,
        )
        .bind(
          input.subscriptionId,
          input.revokedThrough,
          input.reason,
          input.now,
        ),
      this.#db
        .prepare(
          `UPDATE subscriptions
           SET status = 'canceled',
               paid_through = MIN(paid_through, ?),
               event_at = CASE WHEN ? > event_at THEN ? ELSE event_at END
           WHERE id = ?`,
        )
        .bind(input.now, eventIso, eventIso, input.subscriptionId),
    ]);
  }

  /**
   * Handles Apple `REFUND_REVERSED`: clears the revocation for the reversed
   * period and restores active access if `expiresDate > now`.
   */
  async restoreReversedStoreRefund(input: {
    readonly allowanceMicroUsd?: number;
    readonly customerId: string;
    readonly eventAt: string;
    readonly expiresDate: number;
    readonly now: number;
    readonly plan: PaidPlanIdV1;
    readonly priceId: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const existingSub = await this.#db
      .prepare("SELECT event_at FROM subscriptions WHERE id = ?")
      .bind(input.subscriptionId)
      .first<{ event_at: string }>();
    // Never let an out-of-order older REFUND_REVERSED undo a newer REFUND or update.
    if (existingSub && input.eventAt < existingSub.event_at) {
      return false;
    }

    const revoked = await this.#db
      .prepare(
        "SELECT revoked_through FROM revoked_subscriptions WHERE subscription_id = ?",
      )
      .bind(input.subscriptionId)
      .first<{ revoked_through: number }>();

    // Never clear a revocation belonging to a strictly newer future period.
    if (
      revoked &&
      revoked.revoked_through > Math.max(input.expiresDate, input.now) + 60_000
    ) {
      return false;
    }

    const shouldRestoreAccess = input.expiresDate > input.now;
    const statements: SqlStatement[] = [];
    if (revoked) {
      statements.push(
        this.#db
          .prepare(
            "DELETE FROM revoked_subscriptions WHERE subscription_id = ?",
          )
          .bind(input.subscriptionId),
      );
    }
    if (shouldRestoreAccess) {
      statements.push(
        this.#db
          .prepare(
            `INSERT INTO subscriptions
               (id, claim_hash, customer_id, plan, seats, status, paid_through, event_at, cycle_anchor, price_id, allowance_micro_usd)
             VALUES (?, NULL, ?, ?, 1, 'active', ?, ?, NULL, ?, ?)
             ON CONFLICT (id) DO UPDATE SET
               customer_id = excluded.customer_id,
               plan = excluded.plan,
               seats = excluded.seats,
               status = 'active',
               paid_through = MAX(subscriptions.paid_through, excluded.paid_through),
               event_at = excluded.event_at,
               price_id = COALESCE(excluded.price_id, subscriptions.price_id),
               allowance_micro_usd = CASE
                 WHEN excluded.plan <> subscriptions.plan OR excluded.seats <> subscriptions.seats
                   THEN excluded.allowance_micro_usd
                 ELSE COALESCE(subscriptions.allowance_micro_usd, excluded.allowance_micro_usd)
               END
             WHERE excluded.event_at >= subscriptions.event_at`,
          )
          .bind(
            input.subscriptionId,
            input.customerId,
            input.plan,
            input.expiresDate,
            input.eventAt,
            input.priceId,
            input.allowanceMicroUsd ?? null,
          ),
      );
    }
    if (statements.length > 0) {
      await this.#db.batch(statements);
    }
    return shouldRestoreAccess;
  }
}
