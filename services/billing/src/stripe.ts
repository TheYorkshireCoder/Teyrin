import { createHmac, timingSafeEqual } from "node:crypto";

import { isPaidPlanId, PLANS, type PaidPlanIdV1 } from "@teyrin/licensing";

/** Stripe's own SDK defaults to 300 seconds to tolerate webhook retry skew. */
const SIGNATURE_TOLERANCE_MS = 300_000;
const STRIPE_ENDPOINT_BASE = "https://api.stripe.com/v1";

export type BillingInterval = "annual" | "monthly";

export type PricePlanTarget =
  | {
      readonly interval: BillingInterval;
      readonly kind: "plan";
      readonly plan: PaidPlanIdV1;
    }
  | {
      readonly kind: "topup";
      readonly microUsd: number;
    };

/**
 * Parses a value from `STRIPE_PRICE_PLANS`:
 * - `"cloud_sync"` / `"professional"` / `"pro"` / `"business"` -> monthly plan
 * - `"cloud_sync:annual"` / `"professional:annual"` / `"pro:annual"` / `"business:annual"` -> annual plan
 * - `"topup:8000000"` -> one-off extra AI credit (in micro-USD)
 */
export function parsePricePlanTarget(
  value: unknown,
): PricePlanTarget | undefined {
  if (typeof value !== "string") return undefined;
  if (isPaidPlanId(value)) {
    return { interval: "monthly", kind: "plan", plan: value };
  }
  const annual = /^([a-z_]+):annual$/u.exec(value);
  if (annual && isPaidPlanId(annual[1])) {
    return { interval: "annual", kind: "plan", plan: annual[1] };
  }
  const topup = /^topup:(\d{4,12})$/u.exec(value);
  if (topup) {
    const microUsd = Number(topup[1]);
    if (Number.isSafeInteger(microUsd) && microUsd > 0) {
      return { kind: "topup", microUsd };
    }
  }
  return undefined;
}

/**
 * Validates `Stripe-Signature: t=<unix_sec>,v1=<hex64>` (multiple `v1` values
 * allowed while a signing secret is rotated).
 */
export function isStripeSignatureValid(input: {
  readonly header: string | null;
  readonly now: number;
  readonly rawBody: string;
  readonly secret: string;
}): boolean {
  if (!input.header || !input.secret || input.header.length > 1_000) {
    return false;
  }
  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const part of input.header.split(",")) {
    const [key, value] = part.trim().split("=", 2);
    if (key === "t") timestamp = value;
    if (key === "v1" && value && /^[0-9a-f]{64}$/u.test(value)) {
      signatures.push(value);
    }
  }
  if (!timestamp || !/^\d{1,12}$/u.test(timestamp)) return false;
  if (
    Math.abs(input.now - Number(timestamp) * 1_000) > SIGNATURE_TOLERANCE_MS
  ) {
    return false;
  }
  const expected = createHmac("sha256", input.secret)
    .update(`${timestamp}.${input.rawBody}`)
    .digest();
  return signatures.some((signature) =>
    timingSafeEqual(expected, Buffer.from(signature, "hex")),
  );
}

export interface SubscriptionChangeV1 {
  readonly cancelAtPeriodEnd?: boolean;
  readonly claimHash?: string;
  readonly customerId: string;
  /** Sortable as text, because events can arrive out of order. */
  readonly eventAt: string;
  readonly id: string;
  readonly paidThrough: number;
  readonly periodEnd?: number;
  readonly periodStart?: number;
  readonly plan: PaidPlanIdV1;
  readonly priceId?: string;
  readonly seats: number;
  readonly status: string;
}

export interface ChargeLinkEventV1 {
  readonly chargeId?: string;
  readonly customerId?: string;
  readonly invoiceId?: string;
  readonly paymentIntent?: string;
  readonly periodEnd?: number;
  readonly subscriptionId?: string;
}

export interface TopUpCreditEventV1 {
  readonly amount: number;
  readonly paidTotal?: number;
  readonly subscriptionId: string;
  readonly transactionId: string;
}

export interface TopUpRefundEventV1 {
  readonly adjustmentId: string;
  readonly chargeId?: string;
  readonly chargeTotal?: number;
  readonly cumulativeRefundTotal?: number;
  readonly customerId?: string;
  readonly eventAt: string;
  readonly invoiceId?: string;
  readonly source: "dispute" | "refund";
  readonly transactionId?: string;
  readonly type: "full" | "partial";
}

export interface DisputeWonEventV1 {
  readonly chargeId?: string;
  readonly disputeId: string;
  readonly eventAt: string;
  readonly paymentIntent?: string;
}

type Json = Readonly<Record<string, unknown>>;

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function positiveSeconds(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function sortableEventTime(createdSeconds: number): string {
  return new Date(createdSeconds * 1_000).toISOString();
}

function extractId(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value === "string" && pattern.test(value)) return value;
  const nested = record(value)?.["id"];
  return typeof nested === "string" && pattern.test(nested)
    ? nested
    : undefined;
}

const SUBSCRIPTION_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
]);

/**
 * Reads a Stripe subscription event (compatible with both Basil 2025+
 * item-level billing periods and legacy top-level periods). Undefined means
 * unrelated or not yet paid (`incomplete`). Unmapped prices throw so Stripe
 * retries instead of silently dropping a paying customer.
 */
export function readSubscriptionEvent(
  body: unknown,
  pricePlans: Readonly<Record<string, string>>,
): SubscriptionChangeV1 | undefined {
  const event = record(body);
  const type = event?.["type"];
  if (typeof type !== "string" || !SUBSCRIPTION_EVENTS.has(type)) {
    return undefined;
  }
  const created = positiveSeconds(event?.["created"]);
  const data = record(record(event?.["data"])?.["object"]);
  const id = data?.["id"];
  const customerId = extractId(data?.["customer"], /^cus_\w{1,70}$/u);
  const status = data?.["status"];
  if (
    !data ||
    created === undefined ||
    typeof id !== "string" ||
    !/^sub_\w{1,70}$/u.test(id) ||
    !customerId ||
    typeof status !== "string"
  ) {
    throw new Error("The subscription event is incomplete.");
  }
  if (status === "incomplete") return undefined;

  let plan: PaidPlanIdV1 | undefined;
  let priceId: string | undefined;
  let seats = 1;
  let itemPeriodStart: number | undefined;
  let itemPeriodEnd: number | undefined;
  const items = record(data["items"]);
  const entries = Array.isArray(items?.["data"]) ? items["data"] : [];
  for (const entry of entries) {
    const item = record(entry);
    const price = record(item?.["price"])?.["id"];
    const target =
      typeof price === "string" && Object.hasOwn(pricePlans, price)
        ? parsePricePlanTarget(pricePlans[price])
        : undefined;
    if (target?.kind !== "plan") continue;
    const quantity = item?.["quantity"];
    plan = target.plan;
    priceId = price as string;
    seats =
      typeof quantity === "number" && Number.isInteger(quantity) && quantity > 0
        ? Math.min(quantity, PLANS[target.plan].maxSeats)
        : 1;
    itemPeriodStart = positiveSeconds(item?.["current_period_start"]);
    itemPeriodEnd = positiveSeconds(item?.["current_period_end"]);
    break;
  }
  const metadata = record(data["metadata"]);
  const isTeyrinSubscription =
    metadata?.["teyrin_app"] === "teyrin" ||
    typeof metadata?.["teyrin_claim"] === "string";
  if (!plan) {
    if (isTeyrinSubscription) {
      throw new Error("The subscription is for a price with no plan.");
    }
    // Ignore sibling products on a shared Stripe account (e.g. FieldRadar).
    return undefined;
  }

  const periodStart =
    itemPeriodStart ?? positiveSeconds(data["current_period_start"]);
  const periodEnd =
    itemPeriodEnd ?? positiveSeconds(data["current_period_end"]);
  let paidThrough: number | undefined;
  if (status === "active" || status === "trialing") {
    paidThrough = periodEnd !== undefined ? periodEnd * 1_000 : undefined;
  } else if (status === "past_due" || status === "unpaid") {
    paidThrough = (periodStart ?? created) * 1_000;
  } else if (
    status === "canceled" ||
    status === "paused" ||
    status === "incomplete_expired"
  ) {
    paidThrough =
      (positiveSeconds(data["canceled_at"]) ??
        positiveSeconds(data["ended_at"]) ??
        created) * 1_000;
  }
  if (paidThrough === undefined) {
    throw new Error("The subscription event has no usable billing period.");
  }

  const cancelAtPeriodEnd = data["cancel_at_period_end"] === true;
  const claim = metadata?.["teyrin_claim"];
  return {
    ...(cancelAtPeriodEnd ? { cancelAtPeriodEnd: true } : {}),
    ...(typeof claim === "string" && /^[0-9a-f]{64}$/u.test(claim)
      ? { claimHash: claim }
      : {}),
    customerId,
    eventAt: sortableEventTime(created),
    id,
    paidThrough,
    ...(periodEnd !== undefined ? { periodEnd: periodEnd * 1_000 } : {}),
    ...(periodStart !== undefined ? { periodStart: periodStart * 1_000 } : {}),
    plan,
    ...(priceId ? { priceId } : {}),
    seats,
    status,
  };
}

function allowedTopUpAmounts(
  pricePlans: Readonly<Record<string, string>>,
): Set<number> {
  const allowed = new Set<number>();
  for (const rawTarget of Object.values(pricePlans)) {
    const target = parsePricePlanTarget(rawTarget);
    if (target?.kind === "topup") allowed.add(target.microUsd);
  }
  return allowed;
}

/**
 * Reads `invoice.paid` and `charge.succeeded` events to link Stripe charge and
 * payment intent IDs back to the subscription and customer they paid for.
 */
export function readChargeLinkEvents(
  body: unknown,
): readonly ChargeLinkEventV1[] {
  const event = record(body);
  const type = event?.["type"];
  const data = record(record(event?.["data"])?.["object"]);
  if (!data || typeof type !== "string") return [];

  if (type === "charge.succeeded") {
    const chargeId = extractId(data["id"], /^ch_\w{1,70}$/u);
    const paymentIntent = extractId(data["payment_intent"], /^pi_\w{1,70}$/u);
    const invoiceId = extractId(data["invoice"], /^in_\w{1,70}$/u);
    const customerId = extractId(data["customer"], /^cus_\w{1,70}$/u);
    if (!chargeId && !paymentIntent && !invoiceId) return [];
    return [
      {
        ...(chargeId ? { chargeId } : {}),
        ...(customerId ? { customerId } : {}),
        ...(invoiceId ? { invoiceId } : {}),
        ...(paymentIntent ? { paymentIntent } : {}),
      },
    ];
  }

  if (
    type === "checkout.session.completed" &&
    data["mode"] === "subscription"
  ) {
    const subscriptionId = extractId(data["subscription"], /^sub_\w{1,70}$/u);
    const invoiceId = extractId(data["invoice"], /^in_\w{1,70}$/u);
    const paymentIntent = extractId(data["payment_intent"], /^pi_\w{1,70}$/u);
    const customerId = extractId(data["customer"], /^cus_\w{1,70}$/u);
    if (!subscriptionId || (!invoiceId && !paymentIntent)) return [];
    return [
      {
        ...(customerId ? { customerId } : {}),
        ...(invoiceId ? { invoiceId } : {}),
        ...(paymentIntent ? { paymentIntent } : {}),
        subscriptionId,
      },
    ];
  }

  if (type === "invoice_payment.paid") {
    const invoiceId = extractId(data["invoice"], /^in_\w{1,70}$/u);
    const payment = record(data["payment"]);
    const paymentIntent = extractId(
      payment?.["payment_intent"],
      /^pi_\w{1,70}$/u,
    );
    const chargeId = extractId(payment?.["charge"], /^ch_\w{1,70}$/u);
    if (!invoiceId || (!paymentIntent && !chargeId)) return [];
    return [
      {
        ...(chargeId ? { chargeId } : {}),
        invoiceId,
        ...(paymentIntent ? { paymentIntent } : {}),
      },
    ];
  }

  if (type === "invoice.paid") {
    const parentSub = record(record(data["parent"])?.["subscription_details"]);
    const subscriptionId =
      extractId(parentSub?.["subscription"], /^sub_\w{1,70}$/u) ??
      extractId(data["subscription"], /^sub_\w{1,70}$/u);
    const invoiceId = extractId(data["id"], /^in_\w{1,70}$/u);
    const customerId = extractId(data["customer"], /^cus_\w{1,70}$/u);
    if (!subscriptionId) return [];
    let periodEndSec = positiveSeconds(data["period_end"]);
    const lines = record(data["lines"]);
    const lineItems = Array.isArray(lines?.["data"]) ? lines["data"] : [];
    for (const line of lineItems) {
      const linePeriodEnd = positiveSeconds(
        record(record(line)?.["period"])?.["end"],
      );
      if (
        linePeriodEnd !== undefined &&
        (periodEndSec === undefined || linePeriodEnd > periodEndSec)
      ) {
        periodEndSec = linePeriodEnd;
      }
    }
    const periodEnd =
      periodEndSec !== undefined ? periodEndSec * 1_000 : undefined;
    const results: ChargeLinkEventV1[] = [];
    const topPi = extractId(data["payment_intent"], /^pi_\w{1,70}$/u);
    const topCharge = extractId(data["charge"], /^ch_\w{1,70}$/u);
    if (topPi || topCharge || invoiceId) {
      results.push({
        ...(topCharge ? { chargeId: topCharge } : {}),
        ...(customerId ? { customerId } : {}),
        ...(invoiceId ? { invoiceId } : {}),
        ...(topPi ? { paymentIntent: topPi } : {}),
        ...(periodEnd !== undefined ? { periodEnd } : {}),
        subscriptionId,
      });
    }
    const payments = record(data["payments"]);
    const entries = Array.isArray(payments?.["data"]) ? payments["data"] : [];
    for (const entry of entries) {
      const payment = record(record(entry)?.["payment"]);
      const paymentIntent = extractId(
        payment?.["payment_intent"],
        /^pi_\w{1,70}$/u,
      );
      const chargeId = extractId(payment?.["charge"], /^ch_\w{1,70}$/u);
      if (paymentIntent || chargeId) {
        results.push({
          ...(chargeId ? { chargeId } : {}),
          ...(customerId ? { customerId } : {}),
          ...(invoiceId ? { invoiceId } : {}),
          ...(paymentIntent ? { paymentIntent } : {}),
          ...(periodEnd !== undefined ? { periodEnd } : {}),
          subscriptionId,
        });
      }
    }
    return results;
  }

  return [];
}

/**
 * Reads a paid one-off Stripe Checkout session for an optional extra AI credit
 * top-up, covering both immediate (`completed`) and delayed payment methods
 * (`async_payment_succeeded`). Only grants amounts in `STRIPE_PRICE_PLANS`.
 */
export function readTopUpEvent(
  body: unknown,
  pricePlans: Readonly<Record<string, string>>,
): TopUpCreditEventV1 | undefined {
  const event = record(body);
  const type = event?.["type"];
  if (
    type !== "checkout.session.completed" &&
    type !== "checkout.session.async_payment_succeeded"
  ) {
    return undefined;
  }
  const data = record(record(event?.["data"])?.["object"]);
  if (
    !data ||
    data["mode"] !== "payment" ||
    data["payment_status"] !== "paid"
  ) {
    return undefined;
  }
  const metadata = record(data["metadata"]);
  const subscriptionId = metadata?.["teyrin_topup_sub"];
  const rawMicroUsd = metadata?.["teyrin_topup_micro_usd"];
  if (
    typeof subscriptionId !== "string" ||
    !/^sub_\w{1,70}$/u.test(subscriptionId) ||
    typeof rawMicroUsd !== "string" ||
    !/^\d{4,12}$/u.test(rawMicroUsd)
  ) {
    return undefined;
  }
  const amount = Number(rawMicroUsd);
  if (
    !Number.isSafeInteger(amount) ||
    !allowedTopUpAmounts(pricePlans).has(amount)
  ) {
    return undefined;
  }
  const transactionId =
    extractId(data["payment_intent"], /^pi_\w{1,70}$/u) ??
    extractId(data["id"], /^cs_\w{1,80}$/u);
  if (!transactionId) return undefined;
  const paidTotal = positiveInt(data["amount_total"]);
  return {
    amount,
    ...(paidTotal !== undefined ? { paidTotal } : {}),
    subscriptionId,
    transactionId,
  };
}

/**
 * Reads Stripe refund and dispute events so refunded or charged-back top-up
 * credit is clawed back idempotently (cumulatively for partial refunds).
 */
export function readTopUpRefundEvent(
  body: unknown,
): TopUpRefundEventV1 | undefined {
  const event = record(body);
  const type = event?.["type"];
  const data = record(record(event?.["data"])?.["object"]);
  if (!data || typeof type !== "string") return undefined;
  const created = positiveSeconds(event?.["created"]);
  const eventAt = sortableEventTime(created ?? Math.floor(Date.now() / 1_000));

  if (type === "charge.refunded") {
    const chargeId = extractId(data["id"], /^ch_\w{1,70}$/u);
    const transactionId = extractId(data["payment_intent"], /^pi_\w{1,70}$/u);
    const invoiceId = extractId(data["invoice"], /^in_\w{1,70}$/u);
    const customerId = extractId(data["customer"], /^cus_\w{1,70}$/u);
    const chargeTotal = positiveInt(data["amount"]);
    const cumulativeRefundTotal = positiveInt(data["amount_refunded"]);
    if (
      !chargeId ||
      chargeTotal === undefined ||
      cumulativeRefundTotal === undefined
    ) {
      return undefined;
    }
    return {
      adjustmentId: `${chargeId}:${cumulativeRefundTotal}`,
      chargeId,
      chargeTotal,
      cumulativeRefundTotal,
      ...(customerId ? { customerId } : {}),
      eventAt,
      ...(invoiceId ? { invoiceId } : {}),
      source: "refund",
      ...(transactionId ? { transactionId } : {}),
      type: cumulativeRefundTotal >= chargeTotal ? "full" : "partial",
    };
  }

  if (
    type === "charge.dispute.created" ||
    type === "charge.dispute.funds_withdrawn"
  ) {
    // Stripe uses both `dp_` and `du_` prefixes for dispute IDs.
    const disputeId = extractId(data["id"], /^(?:du|dp)_\w{1,70}$/u);
    const chargeId = extractId(data["charge"], /^ch_\w{1,70}$/u);
    const transactionId = extractId(data["payment_intent"], /^pi_\w{1,70}$/u);
    const customerId = extractId(data["customer"], /^cus_\w{1,70}$/u);
    if (!disputeId || (!transactionId && !chargeId && !customerId)) {
      return undefined;
    }
    return {
      adjustmentId: disputeId,
      ...(chargeId ? { chargeId } : {}),
      ...(customerId ? { customerId } : {}),
      eventAt,
      source: "dispute",
      ...(transactionId ? { transactionId } : {}),
      type: "full",
    };
  }

  return undefined;
}

/**
 * Reads Stripe dispute-won / funds-reinstated events so access revoked when
 * a dispute opened can be restored automatically once the merchant wins.
 */
export function readDisputeWonEvent(
  body: unknown,
): DisputeWonEventV1 | undefined {
  const event = record(body);
  const type = event?.["type"];
  const data = record(record(event?.["data"])?.["object"]);
  if (!data || typeof type !== "string") return undefined;
  const isWon =
    (type === "charge.dispute.closed" && data["status"] === "won") ||
    type === "charge.dispute.funds_reinstated";
  if (!isWon) return undefined;
  const disputeId = extractId(data["id"], /^(?:du|dp)_\w{1,70}$/u);
  const chargeId = extractId(data["charge"], /^ch_\w{1,70}$/u);
  const paymentIntent = extractId(data["payment_intent"], /^pi_\w{1,70}$/u);
  if (!disputeId || (!chargeId && !paymentIntent)) return undefined;
  const created = positiveSeconds(event?.["created"]);
  const eventAt = sortableEventTime(created ?? Math.floor(Date.now() / 1_000));
  return {
    ...(chargeId ? { chargeId } : {}),
    disputeId,
    eventAt,
    ...(paymentIntent ? { paymentIntent } : {}),
  };
}

/** Checks that a Stripe-hosted redirect URL is HTTPS on stripe.com. */
export function isTrustedStripeUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      /(?:^|\.)stripe\.com$/u.test(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Calls a Stripe REST endpoint using form-encoded parameters, rejecting any
 * redirect so the secret key is never forwarded to another origin.
 */
export async function stripePost(
  path: string,
  params: Readonly<Record<string, string>>,
  secretKey: string,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  const response = await fetcher(`${STRIPE_ENDPOINT_BASE}${path}`, {
    body: new URLSearchParams(params).toString(),
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Stripe returned an unexpected redirect (${response.status}).`,
    );
  }
  const value = (await response.json().catch(() => undefined)) as unknown;
  if (!response.ok || !record(value)) {
    throw new Error(`Stripe API request failed (${response.status}).`);
  }
  return value as Record<string, unknown>;
}

export class StripeApiError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "StripeApiError";
  }
}

export function isTransientStripeError(error: unknown): boolean {
  if (error instanceof StripeApiError) {
    return error.status === 429 || error.status >= 500;
  }
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "TimeoutError" || error.name === "AbortError";
  }
  if (error instanceof TypeError) {
    return true;
  }
  if (error instanceof Error) {
    return (
      error.name === "TimeoutError" ||
      error.name === "AbortError" ||
      /network|timeout|timed out|aborted|fetch failed|connection|reset|econn|etimedout/iu.test(
        error.message,
      )
    );
  }
  return false;
}

/**
 * Calls a Stripe GET endpoint, rejecting any redirect so the secret key is
 * never forwarded to another origin.
 */
export async function stripeGet(
  path: string,
  secretKey: string,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  const response = await fetcher(`${STRIPE_ENDPOINT_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${secretKey}`,
    },
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new StripeApiError(
      response.status,
      `Stripe returned an unexpected redirect (${response.status}).`,
    );
  }
  const value = (await response.json().catch(() => undefined)) as unknown;
  if (!response.ok || !record(value)) {
    throw new StripeApiError(
      response.status,
      `Stripe API request failed (${response.status}).`,
    );
  }
  return value as Record<string, unknown>;
}

function extractInvoicePeriodEndMs(
  invoiceObj: Record<string, unknown> | undefined,
): number | undefined {
  if (!invoiceObj) return undefined;
  const lines = record(invoiceObj["lines"]);
  const lineItems = Array.isArray(lines?.["data"]) ? lines["data"] : [];
  let maxEndSec: number | undefined;
  for (const item of lineItems) {
    const period = record(record(item)?.["period"]);
    const endSec = positiveSeconds(period?.["end"]);
    if (
      endSec !== undefined &&
      (maxEndSec === undefined || endSec > maxEndSec)
    ) {
      maxEndSec = endSec;
    }
  }
  if (maxEndSec !== undefined) return maxEndSec * 1_000;
  const topEndSec = positiveSeconds(invoiceObj["period_end"]);
  return topEndSec !== undefined ? topEndSec * 1_000 : undefined;
}

async function lookupInvoicePaymentsPeriodEnd(
  query: string,
  secretKey: string,
  fetcher: typeof fetch,
): Promise<number | undefined> {
  try {
    const list = await stripeGet(
      `/invoice_payments?${query}&expand[]=data.invoice`,
      secretKey,
      fetcher,
    );
    const items = Array.isArray(list["data"]) ? list["data"] : [];
    for (const rawEntry of items) {
      const entry = record(rawEntry);
      if (!entry) continue;
      const invRec = record(entry["invoice"]);
      if (invRec) {
        const fromExpanded = extractInvoicePeriodEndMs(invRec);
        if (fromExpanded !== undefined) return fromExpanded;
      }
      const invId = extractId(entry["invoice"], /^in_\w{1,70}$/u);
      if (invId) {
        const inv = await stripeGet(
          `/invoices/${encodeURIComponent(invId)}`,
          secretKey,
          fetcher,
        );
        const fromFetched = extractInvoicePeriodEndMs(inv);
        if (fromFetched !== undefined) return fromFetched;
      }
    }
    return undefined;
  } catch (error) {
    // Fall back to legacy endpoints ONLY when `/invoice_payments` is not
    // available (400/404); always rethrow transient/auth/server failures.
    if (
      error instanceof StripeApiError &&
      (error.status === 400 || error.status === 404)
    ) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Looks up the billing period end (ms) for a legacy Stripe charge/invoice/
 * payment_intent whose `period_end` was not stored at payment time.
 * Queries Stripe Basil's `/v1/invoice_payments` endpoint first (because Basil
 * 2025-03-31 removed `charge.invoice` and `payment_intent.invoice`), then falls
 * back to legacy `/charges` and `/payment_intents` expansion.
 */
export async function fetchChargePeriodEndFromStripe(
  input: {
    readonly chargeId?: string;
    readonly invoiceId?: string;
    readonly paymentIntent?: string;
  },
  secretKey: string,
  fetcher: typeof fetch,
): Promise<number | undefined> {
  if (input.invoiceId) {
    const inv = await stripeGet(
      `/invoices/${encodeURIComponent(input.invoiceId)}`,
      secretKey,
      fetcher,
    );
    return extractInvoicePeriodEndMs(inv);
  }
  if (input.chargeId) {
    const fromBasil = await lookupInvoicePaymentsPeriodEnd(
      `payment[type]=charge&payment[charge]=${encodeURIComponent(input.chargeId)}`,
      secretKey,
      fetcher,
    );
    if (fromBasil !== undefined) return fromBasil;
    try {
      const ch = await stripeGet(
        `/charges/${encodeURIComponent(input.chargeId)}?expand[]=invoice`,
        secretKey,
        fetcher,
      );
      const invRec = record(ch["invoice"]);
      if (invRec) {
        const fromExpanded = extractInvoicePeriodEndMs(invRec);
        if (fromExpanded !== undefined) return fromExpanded;
      }
      const invId = extractId(ch["invoice"], /^in_\w{1,70}$/u);
      if (invId) {
        const inv = await stripeGet(
          `/invoices/${encodeURIComponent(invId)}`,
          secretKey,
          fetcher,
        );
        const fromInv = extractInvoicePeriodEndMs(inv);
        if (fromInv !== undefined) return fromInv;
      }
    } catch (error) {
      // If Stripe rejects the legacy `charge.invoice` expansion (400/404) and
      // we still have a `paymentIntent` to try, carry on to the next lookup.
      if (!(
        input.paymentIntent &&
        error instanceof StripeApiError &&
        (error.status === 400 || error.status === 404)
      )) {
        throw error;
      }
    }
  }
  if (input.paymentIntent) {
    const fromBasil = await lookupInvoicePaymentsPeriodEnd(
      `payment[type]=payment_intent&payment[payment_intent]=${encodeURIComponent(input.paymentIntent)}`,
      secretKey,
      fetcher,
    );
    if (fromBasil !== undefined) return fromBasil;
    const pi = await stripeGet(
      `/payment_intents/${encodeURIComponent(input.paymentIntent)}?expand[]=invoice&expand[]=latest_charge.invoice`,
      secretKey,
      fetcher,
    );
    const directInv = record(pi["invoice"]);
    if (directInv) {
      const fromDirect = extractInvoicePeriodEndMs(directInv);
      if (fromDirect !== undefined) return fromDirect;
    }
    const latestCharge = record(pi["latest_charge"]);
    const latestInv = record(latestCharge?.["invoice"]);
    if (latestInv) {
      const fromLatest = extractInvoicePeriodEndMs(latestInv);
      if (fromLatest !== undefined) return fromLatest;
    }
    const invId =
      extractId(pi["invoice"], /^in_\w{1,70}$/u) ??
      extractId(latestCharge?.["invoice"], /^in_\w{1,70}$/u);
    if (invId) {
      const inv = await stripeGet(
        `/invoices/${encodeURIComponent(invId)}`,
        secretKey,
        fetcher,
      );
      return extractInvoicePeriodEndMs(inv);
    }
  }
  return undefined;
}

/**
 * Calls a Stripe DELETE endpoint (for example cancelling a subscription in
 * Stripe when its current period is refunded in full), rejecting redirects.
 */
export async function stripeDelete(
  path: string,
  secretKey: string,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  const response = await fetcher(`${STRIPE_ENDPOINT_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${secretKey}`,
    },
    method: "DELETE",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Stripe returned an unexpected redirect (${response.status}).`,
    );
  }
  const value = (await response.json().catch(() => undefined)) as unknown;
  if (!response.ok || !record(value)) {
    throw new Error(`Stripe API request failed (${response.status}).`);
  }
  return value as Record<string, unknown>;
}
