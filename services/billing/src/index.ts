import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";

import {
  FREE_PLAN_MODELS,
  isDeviceId,
  isFreePassActive,
  isFreePlanModel,
  isPaidPlanId,
  modelsForPlan,
  PLANS,
  signFreePass,
  signLicence,
  verifyFreePass,
  verifyLicence,
  type PaidPlanIdV1,
} from "@teyrin/licensing";

import {
  billingInfoPage,
  checkoutPage,
  checkoutResultPage,
  topUpCheckoutPage,
} from "./checkout-page.js";
import {
  ALLOWANCE_PER_SEAT_BY_PLAN,
  DAY_MS,
  estimateInputCost,
  estimateReserve,
  fitMaxOutputTokens,
  FIVE_HOUR_MS,
  FIVE_HOUR_SHARE,
  FREE_IP_DAILY_BUDGET,
  FREE_IP_DAILY_REQUESTS,
  FREE_PASSES_PER_IP_PER_DAY,
  FREE_STARTER_DAILY_BUDGET,
  FREE_STARTER_DAILY_REQUESTS,
  GLOBAL_FREE_DAILY_BUDGET,
  meteredStream,
  MIN_FREE_OUTPUT_TOKENS,
  MIN_PAID_OUTPUT_TOKENS,
  PAID_FREE_DAILY_BUDGET,
  PAID_FREE_DAILY_REQUESTS,
  prepareModelRequest,
  RESERVATION_TTL_MS,
  routesForModel,
  WEEK_MS,
  WEEKLY_SHARE,
  type ModelSupplier,
} from "./models.js";
import { PasskeyServiceV1, tidyPasskeys } from "./passkeys.js";
import {
  fetchChargePeriodEndFromStripe,
  isStripeSignatureValid,
  isTransientStripeError,
  isTrustedStripeUrl,
  parsePricePlanTarget,
  readChargeLinkEvents,
  readDisputeWonEvent,
  readSubscriptionEvent,
  readTopUpEvent,
  readTopUpRefundEvent,
  stripeDelete,
  stripePost,
  type BillingInterval,
} from "./stripe.js";
import {
  executeCloudFetch,
  executeCloudSearch,
  parseCloudFetchRequest,
  parseCloudSearchRequest,
  type CloudSearchCredentialsV1,
} from "./search.js";
import {
  executeAudioTranscription,
  executeImageGeneration,
  executeSpeechSynthesis,
  HOUR_MS,
  IMAGE_HOURLY_RATE_LIMIT,
  MediaRefusal,
  parseImageGenerationRequest,
  parseSpeechRequest,
  parseTranscriptionRequest,
  SPEECH_HOURLY_RATE_LIMIT,
  TRANSCRIPTION_HOURLY_RATE_LIMIT,
  type MediaConfigV1,
} from "./media.js";
import {
  appleStoreExternalId,
  DEFAULT_MOBILE_BUNDLE_ID,
  findMobileStoreProduct,
  MOBILE_STORE_PRODUCTS,
  SANDBOX_STORE_ALLOWANCE_MICRO_USD,
  googleSubscriptionId,
  isValidGoogleWebhookSecret,
  parseGoogleOrderSequence,
  parseGoogleRtdnPubSubBody,
  planRank,
  sendAppleConsumptionInformation,
  verifyAppleServerNotificationV2,
  verifyAppleTransactionJws,
  verifyGooglePlaySubscription,
  verifyGooglePubSubOidcJwt,
  type GoogleJwksCache,
  type MobileStoresConfigV1,
  type VerifiedAppleTransactionV1,
  type VerifiedGoogleSubscriptionV1,
} from "./mobile-stores.js";
import {
  isOwnerAlertConfigured,
  sendOwnerSubscriptionAlert,
  type OwnerAlertConfigV1,
  type OwnerAlertEnvironmentV1,
  type OwnerAlertStoreV1,
  type OwnerSubscriptionAlertV1,
} from "./owner-alerts.js";
import {
  BillingStore,
  type InternalBillingStatsV1,
  type SqlDatabase,
  type SubscriptionRow,
} from "./store.js";
import {
  isSupplierConfigured,
  orderRoutes,
  runWithFailover,
  SUPPLIER_START_TIMEOUT_MS,
  SupplierTimeoutError,
  isSupplierKind,
  type SupplierKind,
  type SupplierRoute,
  type UpstreamSuppliers,
} from "./suppliers.js";

/** How long a computer can stay offline, and how long a late payment has. */
const RENEW_WITHIN_MS = 30 * DAY_MS;
const SANDBOX_LICENCE_LIFETIME_MS = DAY_MS;
const LATE_PAYMENT_MS = 14 * DAY_MS;
const FREE_PASS_LIFETIME_MS = 7 * DAY_MS;
const TOP_UP_LINK_LIFETIME_MS = 30 * 60_000;
const CODE_LIFETIME_MS = DAY_MS;
const STORE_TRANSFER_CODE_LIFETIME_MS = 10 * 60_000;
const STORE_TRANSFER_ATTEMPT_WINDOW_MS = 15 * 60_000;
const MAX_FAILED_STORE_TRANSFER_ATTEMPTS = 5;
const STORE_RECLAIM_WINDOW_MS = 30 * DAY_MS;
const MAX_STORE_RECLAIMS_PER_WINDOW = 3;
const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_IMAGE_REQUEST_BYTES = 16 * 1024;
const MAX_SPEECH_REQUEST_BYTES = 24 * 1024;
const MAX_TRANSCRIPTION_REQUEST_BYTES = 14_500_000;
const MAX_WEBHOOK_BYTES = 256 * 1024;
/** Room for a long chat with a few pictures in it. */
const MAX_MODEL_REQUEST_BYTES = 12 * 1024 * 1024;
/** No 0, 1, I or O. 32 letters, so 20 of them carry 100 bits. */
const CODE_LETTERS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MEDIA_ALLOWED_STATUSES = new Set([
  "active",
  "grace",
  "past_due",
  "trialing",
]);

export interface BillingOptions {
  /** Optional dedicated secret gating `GET /v1/internal/stats`. */
  readonly adminStatsSecret?: string;
  /** Whether annual billing intervals are offered publicly (defaults true when omitted). */
  readonly annualPlansEnabled?: boolean;
  readonly automaticTax?: boolean;
  readonly database: SqlDatabase;
  readonly fetcher?: typeof fetch;
  /** Optional shared secret gating `GET /v1/internal/subscriptions/:id/status` for `services/sync` (and `/v1/internal/stats`). */
  readonly internalSyncSecret?: string;
  readonly licencePrivateKey: KeyObject;
  /** True when a subscription or free-pass client has asked too often. */
  readonly isTooBusy?: (key: string) => Promise<boolean>;
  readonly managedPayments?: boolean;
  /** Optional media endpoint configuration (defaults to `suppliers.deepinfra.apiKey`). */
  readonly media?: MediaConfigV1;
  /** Legacy Cloudflare Workers AI binding (wrapped as a fallback supplier). */
  readonly models?: ModelSupplier;
  readonly now?: () => number;
  /** Optional owner notification channel(s) for subscription lifecycle events. */
  readonly ownerAlerts?: OwnerAlertConfigV1;
  /** Where the sign-in page is. Only tests change it. */
  readonly passkeySite?: { readonly origin: string; readonly rpId: string };
  /** Optional dedicated Stripe Customer Portal configuration ID (`bpc_...`). */
  readonly portalConfiguration?: string;
  /** Stripe price id to plan target (`professional`, `pro:annual`, `topup:8000000`, etc.). */
  readonly pricePlans: Readonly<Record<string, string>>;
  /** Required on test-mode checkout, activation and free-pass endpoints (fail closed). */
  readonly sandboxAccessKey?: string;
  readonly stripeSecretKey: string;
  readonly stripeWebhookSecret: string;
  /** Optional commercial search credentials (Brave / Tavily) for `/v1/search`. */
  readonly search?: CloudSearchCredentialsV1;
  /** Optional Apple StoreKit 2 & Google Play Billing verification configuration. */
  readonly mobileStores?: MobileStoresConfigV1;
  /** Multi-provider zero-retention supplier configuration. */
  readonly suppliers?: UpstreamSuppliers;
  /** Optional override for how long to wait for a supplier to begin answering. */
  readonly supplierStartTimeoutMs?: number;
  readonly testMode: boolean;
}

class Refusal extends Error {
  public constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Readonly<Record<string, unknown>>,
    readonly topLevel?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

const MOBILE_DEVICES_PER_SEAT = 2;

function computerLimit(row: SubscriptionRow): number {
  return row.seats * PLANS[row.plan].computersPerSeat;
}

function mobileDeviceLimit(row: SubscriptionRow): number {
  return row.seats * MOBILE_DEVICES_PER_SEAT;
}

function parseDeviceKind(value: unknown): "computer" | "mobile" {
  return value === "mobile" ? "mobile" : "computer";
}

function tooManyComputers(kind: "computer" | "mobile" = "computer"): Refusal {
  return new Refusal(
    409,
    "too_many_computers",
    kind === "mobile"
      ? "Every companion phone place on this subscription is in use. Remove a phone first."
      : "Every place on this subscription is in use. Remove a computer first.",
  );
}

function busy(): Refusal {
  return new Refusal(
    429,
    "busy",
    "The included models are busy. Try again in a minute.",
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const digestA = Buffer.from(sha256(a), "hex");
  const digestB = Buffer.from(sha256(b), "hex");
  return timingSafeEqual(digestA, digestB);
}

function timingSafeSha256Match(
  secret: string,
  expectedHashHex: string,
): boolean {
  const cleanHash = expectedHashHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/u.test(cleanHash)) return false;
  const computed = Buffer.from(sha256(secret), "hex");
  const expected = Buffer.from(cleanHash, "hex");
  return timingSafeEqual(computed, expected);
}

function headOf(response: Response): Response {
  return new Response(null, {
    headers: response.headers,
    status: response.status,
  });
}

function robotsResponse(): Response {
  return new Response("User-agent: *\nAllow: /\n", {
    headers: {
      "Cache-Control": "public, max-age=3600",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
    status: 200,
  });
}

function hasCheckoutParams(url: URL): boolean {
  return (
    url.searchParams.has("plan") ||
    url.searchParams.has("claim") ||
    url.searchParams.has("seats") ||
    url.searchParams.has("interval")
  );
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
    },
    status,
  });
}

async function readText(request: Request, limit: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Refusal(413, "too_large", "The request is too large.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(
  request: Request,
  limit = MAX_REQUEST_BYTES,
): Promise<Record<string, unknown>> {
  const text = await readText(request, limit);
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Answered below.
  }
  throw new Refusal(400, "bad_request", "The request is not valid.");
}

export function normaliseActivationCode(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 60) return undefined;
  const letters = value.toUpperCase().replace(/[\s-]/gu, "");
  return new RegExp(`^[${CODE_LETTERS}]{20}$`, "u").test(letters)
    ? letters
    : undefined;
}

function newActivationCode(): string {
  const letters = [...randomBytes(20)]
    .map((byte) => CODE_LETTERS[byte % CODE_LETTERS.length])
    .join("");
  return letters.match(/.{5}/gu)!.join("-");
}

function newStoreTransferCode(): string {
  return [...randomBytes(8)]
    .map((byte) => CODE_LETTERS[byte % CODE_LETTERS.length])
    .join("");
}

function normaliseStoreTransferCode(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Refusal(400, "bad_request", "Invalid transferCode.");
  }
  if (value.length > 64) return "";
  const cleaned = value.toUpperCase().replace(/[\s-]/gu, "");
  return new RegExp(`^[${CODE_LETTERS}]{8}$`, "u").test(cleaned) ? cleaned : "";
}

function fiveHourWindow(nowMs: number): {
  readonly key: number;
  readonly resetsAt: number;
} {
  const key = Math.floor(nowMs / FIVE_HOUR_MS);
  return { key, resetsAt: (key + 1) * FIVE_HOUR_MS };
}

function weekWindow(nowMs: number): {
  readonly key: number;
  readonly resetsAt: number;
} {
  // Align to Monday 00:00 UTC (1970-01-01 was a Thursday -> shift +3 days).
  const offset = 3 * DAY_MS;
  const key = Math.floor((nowMs + offset) / WEEK_MS);
  return { key, resetsAt: (key + 1) * WEEK_MS - offset };
}

function dayWindow(nowMs: number): {
  readonly key: number;
  readonly resetsAt: number;
} {
  const key = Math.floor(nowMs / DAY_MS);
  return { key, resetsAt: (key + 1) * DAY_MS };
}

function subtractUtcMonths(timestamp: number, months: number): number {
  const end = new Date(timestamp);
  const totalMonths = end.getUTCFullYear() * 12 + end.getUTCMonth() - months;
  const year = Math.floor(totalMonths / 12);
  const month = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(end.getUTCDate(), lastDay);
  return Date.UTC(
    year,
    month,
    day,
    end.getUTCHours(),
    end.getUTCMinutes(),
    end.getUTCSeconds(),
    end.getUTCMilliseconds(),
  );
}

function addUtcMonths(timestamp: number, months: number): number {
  const start = new Date(timestamp);
  const totalMonths =
    start.getUTCFullYear() * 12 + start.getUTCMonth() + months;
  const year = Math.floor(totalMonths / 12);
  const month = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(start.getUTCDate(), lastDay);
  return Date.UTC(
    year,
    month,
    day,
    start.getUTCHours(),
    start.getUTCMinutes(),
    start.getUTCSeconds(),
    start.getUTCMilliseconds(),
  );
}

/**
 * Normalises a client IP address into a fair-use rate-limit bucket.
 * - IPv4 addresses (including IPv4-mapped IPv6 `::ffff:a.b.c.d`) map to the IPv4 address.
 * - IPv6 addresses map to their `/64` network prefix (first 64 bits) so a single
 *   home connection cycling privacy addresses cannot exhaust the shared daily free pool.
 */
export function normalizeClientIpBucket(rawIp: string | null): string {
  const cleaned = (rawIp ?? "").trim().toLowerCase();
  if (!cleaned) return "unknown";
  const withoutZone = cleaned.split("%")[0] ?? cleaned;
  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(withoutZone);
  if (v4Mapped) return v4Mapped[1]!;
  if (!withoutZone.includes(":")) return withoutZone;

  const doubleColonParts = withoutZone.split("::");
  if (doubleColonParts.length > 2) return withoutZone;
  const parsePart = (part: string): string[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: string[] = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        const octets = token.split(".").map((n) => Number(n));
        if (
          octets.length !== 4 ||
          octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
        ) {
          return null;
        }
        out.push(
          ((octets[0]! << 8) | octets[1]!).toString(16).padStart(4, "0"),
          ((octets[2]! << 8) | octets[3]!).toString(16).padStart(4, "0"),
        );
      } else if (/^[0-9a-f]{1,4}$/u.test(token)) {
        out.push(token.padStart(4, "0"));
      } else {
        return null;
      }
    }
    return out;
  };
  const left = parsePart(doubleColonParts[0] ?? "");
  const right =
    doubleColonParts.length === 2 ? parsePart(doubleColonParts[1] ?? "") : [];
  if (!left || !right) return withoutZone;
  const missing = 8 - (left.length + right.length);
  if (doubleColonParts.length === 2 ? missing < 0 : missing !== 0) {
    return withoutZone;
  }
  const full = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0000"),
    ...right,
  ];
  if (full.length !== 8) return withoutZone;
  return `v6:${full.slice(0, 4).join(":")}/64`;
}

/**
 * End timestamp of the current monthly allowance bucket. When `cycle_anchor` is
 * stored on the subscription, buckets step in UTC calendar months from that
 * immutable anchor so switching plans or billing intervals never resets spend.
 * During a late-payment grace period (`nowMs >= row.paid_through`), the bucket
 * stays pinned to the last PAID month so a failed renewal never unlocks a full
 * unpaid month's allowance.
 */
function allowancePeriod(row: SubscriptionRow, nowMs: number): number {
  const effectiveNow =
    nowMs >= row.paid_through ? Math.max(0, row.paid_through - 1) : nowMs;
  if (row.cycle_anchor !== null) {
    const anchor = row.cycle_anchor;
    if (effectiveNow < anchor) return addUtcMonths(anchor, 1);
    const anchorDate = new Date(anchor);
    const nowDate = new Date(effectiveNow);
    let months = Math.max(
      1,
      (nowDate.getUTCFullYear() - anchorDate.getUTCFullYear()) * 12 +
        (nowDate.getUTCMonth() - anchorDate.getUTCMonth()),
    );
    while (months > 1 && addUtcMonths(anchor, months - 1) > effectiveNow) {
      months -= 1;
    }
    while (addUtcMonths(anchor, months) <= effectiveNow) {
      months += 1;
    }
    return addUtcMonths(anchor, months);
  }
  const oneMonthBefore = subtractUtcMonths(row.paid_through, 1);
  if (effectiveNow >= oneMonthBefore) return row.paid_through;
  let periodEnd = oneMonthBefore;
  for (let monthsBack = 2; monthsBack <= 24; monthsBack += 1) {
    const candidate = subtractUtcMonths(row.paid_through, monthsBack);
    if (candidate <= effectiveNow) break;
    periodEnd = candidate;
  }
  return periodEnd;
}

function resolveSuppliers(options: BillingOptions): UpstreamSuppliers {
  if (options.suppliers) {
    return {
      ...options.suppliers,
      ...(options.models && !options.suppliers.cloudflare
        ? { cloudflare: options.models }
        : {}),
    };
  }
  return options.models ? { cloudflare: options.models } : {};
}

function signResubscribeQuery(
  input: {
    readonly claim: string;
    readonly expiresAt: number;
    readonly interval: BillingInterval;
    readonly plan: PaidPlanIdV1;
    readonly prevSubscriptionId: string;
    readonly seats: number;
  },
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(
      `resub:${input.prevSubscriptionId}:${input.claim}:${input.plan}:${input.interval}:${input.seats}:${input.expiresAt}`,
      "utf8",
    )
    .digest("hex");
}

function verifyResubscribeQuery(
  input: {
    readonly claim: string;
    readonly expiresAtRaw: string;
    readonly interval: BillingInterval;
    readonly plan: PaidPlanIdV1;
    readonly prevSubscriptionId: string;
    readonly seats: number;
    readonly signature: string;
  },
  secret: string,
  nowMs: number,
): boolean {
  const expiresAt = Number(input.expiresAtRaw);
  if (
    !/^sub_\w{1,70}$/u.test(input.prevSubscriptionId) ||
    !Number.isSafeInteger(expiresAt) ||
    nowMs >= expiresAt ||
    !/^[0-9a-f]{64}$/u.test(input.signature)
  ) {
    return false;
  }
  const expected = Buffer.from(
    signResubscribeQuery(
      {
        claim: input.claim,
        expiresAt,
        interval: input.interval,
        plan: input.plan,
        prevSubscriptionId: input.prevSubscriptionId,
        seats: input.seats,
      },
      secret,
    ),
    "hex",
  );
  return timingSafeEqual(expected, Buffer.from(input.signature, "hex"));
}

function signTopUpQuery(
  subscriptionId: string,
  expiresAt: number,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(`topup:${subscriptionId}:${expiresAt}`, "utf8")
    .digest("hex");
}

function verifyTopUpQuery(
  subscriptionId: string,
  expiresAtRaw: string,
  signature: string,
  secret: string,
  nowMs: number,
): boolean {
  const expiresAt = Number(expiresAtRaw);
  if (
    !/^sub_\w{1,70}$/u.test(subscriptionId) ||
    !Number.isSafeInteger(expiresAt) ||
    nowMs >= expiresAt ||
    !/^[0-9a-f]{64}$/u.test(signature)
  ) {
    return false;
  }
  const expected = Buffer.from(
    signTopUpQuery(subscriptionId, expiresAt, secret),
    "hex",
  );
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

function findPlanPrice(
  pricePlans: Readonly<Record<string, string>>,
  plan: PaidPlanIdV1,
  interval: BillingInterval,
): string | undefined {
  for (const [priceId, rawTarget] of Object.entries(pricePlans)) {
    const target = parsePricePlanTarget(rawTarget);
    if (
      target?.kind === "plan" &&
      target.plan === plan &&
      target.interval === interval
    ) {
      return priceId;
    }
  }
  return undefined;
}

function findTopUpPrice(
  pricePlans: Readonly<Record<string, string>>,
): { readonly microUsd: number; readonly priceId: string } | undefined {
  for (const [priceId, rawTarget] of Object.entries(pricePlans)) {
    const target = parsePricePlanTarget(rawTarget);
    if (target?.kind === "topup") {
      return { microUsd: target.microUsd, priceId };
    }
  }
  return undefined;
}

/** Lets work finish after the answer has gone, as Cloudflare Workers do. */
type WaitUntil = (work: Promise<unknown>) => void;

export function createBillingHandler(
  options: BillingOptions,
): (request: Request, waitUntil?: WaitUntil) => Promise<Response> {
  const store = new BillingStore(options.database);
  const now = options.now ?? Date.now;
  const publicKey = createPublicKey(options.licencePrivateKey);
  const runFetch = options.fetcher ?? fetch;
  const suppliers = resolveSuppliers(options);
  const topUpSecret = options.stripeWebhookSecret;
  const googleJwksCache: GoogleJwksCache = { expiresAt: 0, keys: [] };
  const passkeys = new PasskeyServiceV1({
    currentPlan: async (subscriptionId) => {
      const row = await store.byId(subscriptionId);
      if (!row || !hasEnded(row)) return row;
      const others = await store.othersOfCustomer(row);
      return others.find((other) => !hasEnded(other)) ?? null;
    },
    database: options.database,
    fromLicence,
    ...(options.isTooBusy ? { isTooBusy: options.isTooBusy } : {}),
    newPlanCode: async (row) => (await savePlanCode(row)).code,
    now,
    origin: "https://teyrin.app",
    refuse: (status, code, message) => new Refusal(status, code, message),
    rpId: "teyrin.app",
    ...options.passkeySite,
  });

  function isActiveLikeStatus(status: string): boolean {
    return status === "active" || status === "trialing";
  }

  function isCanceledLikeStatus(status: string): boolean {
    return (
      status === "canceled" ||
      status === "paused" ||
      status === "on_hold" ||
      status === "incomplete_expired"
    );
  }

  interface OwnerAlertDispatch {
    readonly alert: OwnerSubscriptionAlertV1;
    readonly dedupKey: string;
  }

  function determineSubscriptionAlert(
    previous: SubscriptionRow | null,
    updated: SubscriptionRow | null,
    storeName: OwnerAlertStoreV1,
    environment: OwnerAlertEnvironmentV1,
    nowMs: number,
    opts?: {
      readonly cancelAtPeriodEnd?: boolean;
      readonly periodEnd?: number;
    },
  ): OwnerAlertDispatch | undefined {
    if (!updated) return undefined;
    const timestamp = new Date(nowMs).toISOString();
    const cancelPeriodKey =
      opts?.periodEnd ?? previous?.paid_through ?? updated.paid_through;

    if (updated.status === "unpaid" && previous?.status !== "unpaid") {
      return {
        alert: {
          environment,
          event: "unpaid",
          plan: updated.plan,
          seats: updated.seats,
          store: storeName,
          timestamp,
        },
        dedupKey: `${storeName}:${updated.id}:unpaid:${updated.paid_through}`,
      };
    }

    if (!previous) {
      if (isActiveLikeStatus(updated.status)) {
        if (
          opts?.cancelAtPeriodEnd &&
          (opts.periodEnd === undefined ||
            opts.periodEnd >= updated.paid_through)
        ) {
          return {
            alert: {
              environment,
              event: "canceled",
              plan: updated.plan,
              seats: updated.seats,
              store: storeName,
              timestamp,
            },
            dedupKey: `${storeName}:${updated.id}:canceled:${cancelPeriodKey}`,
          };
        }
        return {
          alert: {
            environment,
            event: "subscribed",
            plan: updated.plan,
            seats: updated.seats,
            store: storeName,
            timestamp,
          },
          dedupKey: `${storeName}:${updated.id}:subscribed:${updated.paid_through}`,
        };
      }
      return undefined;
    }

    if (
      isCanceledLikeStatus(previous.status) &&
      isActiveLikeStatus(updated.status)
    ) {
      return {
        alert: {
          environment,
          event: "subscribed",
          plan: updated.plan,
          seats: updated.seats,
          store: storeName,
          timestamp,
        },
        dedupKey: `${storeName}:${updated.id}:subscribed:${updated.paid_through}`,
      };
    }

    if (
      !isCanceledLikeStatus(previous.status) &&
      isCanceledLikeStatus(updated.status)
    ) {
      return {
        alert: {
          environment,
          event: "canceled",
          plan: updated.plan,
          seats: updated.seats,
          store: storeName,
          timestamp,
        },
        dedupKey: `${storeName}:${updated.id}:canceled:${cancelPeriodKey}`,
      };
    }

    if (
      isActiveLikeStatus(updated.status) &&
      (previous.plan !== updated.plan || previous.seats !== updated.seats)
    ) {
      const seatSuffix =
        previous.plan === updated.plan
          ? `:seats:${previous.seats}->${updated.seats}`
          : "";
      return {
        alert: {
          environment,
          event: "plan_changed",
          plan: updated.plan,
          ...(previous.plan !== updated.plan
            ? { previousPlan: previous.plan }
            : {}),
          seats: updated.seats,
          store: storeName,
          timestamp,
        },
        dedupKey: `${storeName}:${updated.id}:plan_changed:${previous.plan}:${updated.plan}:${updated.paid_through}${seatSuffix}`,
      };
    }

    if (
      isActiveLikeStatus(updated.status) &&
      opts?.cancelAtPeriodEnd &&
      (opts.periodEnd === undefined || opts.periodEnd >= updated.paid_through)
    ) {
      return {
        alert: {
          environment,
          event: "canceled",
          plan: updated.plan,
          seats: updated.seats,
          store: storeName,
          timestamp,
        },
        dedupKey: `${storeName}:${updated.id}:canceled:${cancelPeriodKey}`,
      };
    }

    return undefined;
  }

  async function notifyOwner(
    dispatch: OwnerAlertDispatch | undefined,
    waitUntil: WaitUntil,
  ): Promise<void> {
    if (!dispatch || !isOwnerAlertConfigured(options.ownerAlerts)) return;
    if (
      dispatch.alert.environment === "sandbox" &&
      options.ownerAlerts?.includeSandbox !== true
    ) {
      return;
    }
    let claimed: boolean;
    try {
      claimed = await store.claimOwnerAlertEvent(dispatch.dedupKey, now());
    } catch (error) {
      console.error(
        "owner alert dedup failed:",
        error instanceof Error ? error.name : "error",
      );
      return;
    }
    if (!claimed) return;
    waitUntil(
      sendOwnerSubscriptionAlert(dispatch.alert, options.ownerAlerts, runFetch),
    );
  }

  async function clearCanceledAlertDedup(
    storeName: OwnerAlertStoreV1,
    subscriptionId: string,
    periodKeys: readonly (number | undefined)[],
  ): Promise<void> {
    if (!isOwnerAlertConfigured(options.ownerAlerts)) return;
    const uniqueKeys = new Set<number>();
    for (const key of periodKeys) {
      if (typeof key === "number" && Number.isFinite(key)) {
        uniqueKeys.add(key);
      }
    }
    for (const periodKey of uniqueKeys) {
      try {
        await store.clearOwnerAlertEvent(
          `${storeName}:${subscriptionId}:canceled:${periodKey}`,
        );
      } catch (error) {
        console.error(
          "owner alert dedup clear failed:",
          error instanceof Error ? error.name : "error",
        );
      }
    }
  }

  function isSandboxStoreSubscription(row: SubscriptionRow): boolean {
    return (
      row.id.startsWith("apple_sandbox_") ||
      row.customer_id.startsWith("apple_sandbox:")
    );
  }

  function mobileStoreAllowance(
    plan: PaidPlanIdV1,
    environment: "production" | "sandbox",
  ): number {
    const base = ALLOWANCE_PER_SEAT_BY_PLAN[plan];
    return environment === "sandbox"
      ? Math.min(base, SANDBOX_STORE_ALLOWANCE_MICRO_USD)
      : base;
  }

  function hasEnded(row: SubscriptionRow): boolean {
    const graceWindow =
      isSandboxStoreSubscription(row) && row.status !== "past_due"
        ? 0
        : LATE_PAYMENT_MS;
    return (
      row.status === "canceled" ||
      row.status === "paused" ||
      row.status === "on_hold" ||
      row.status === "incomplete_expired" ||
      now() >= row.paid_through + graceWindow
    );
  }

  function requireCurrent(row: SubscriptionRow): void {
    if (hasEnded(row)) {
      throw new Refusal(
        410,
        "subscription_ended",
        "This subscription has ended.",
      );
    }
  }

  function requireSandboxAccess(
    request: Request,
    url: URL,
    formKey?: string,
  ): void {
    if (!options.testMode) return;
    const expected = options.sandboxAccessKey;
    const provided =
      request.headers.get("X-Teyrin-Sandbox-Key") ??
      url.searchParams.get("key") ??
      formKey ??
      "";
    if (!expected || !provided) {
      throw new Refusal(
        403,
        "sandbox_closed",
        "Test mode is closed while billing is being set up.",
      );
    }
    const expectedDigest = Buffer.from(sha256(expected), "hex");
    const providedDigest = Buffer.from(sha256(provided), "hex");
    if (!timingSafeEqual(expectedDigest, providedDigest)) {
      throw new Refusal(
        403,
        "sandbox_closed",
        "Test mode is closed while billing is being set up.",
      );
    }
  }

  function issue(row: SubscriptionRow, deviceId: string): Response {
    const issuedAt = now();
    const isSandbox = isSandboxStoreSubscription(row);
    const maxLifetime = isSandbox
      ? SANDBOX_LICENCE_LIFETIME_MS
      : RENEW_WITHIN_MS;
    const graceWindow =
      isSandbox && row.status !== "past_due" ? 0 : LATE_PAYMENT_MS;
    return json(200, {
      licence: signLicence(
        {
          deviceId,
          expiresAt: Math.min(
            issuedAt + maxLifetime,
            row.paid_through + graceWindow,
          ),
          issuedAt,
          paidThrough: row.paid_through,
          plan: row.plan,
          seats: row.seats,
          subscriptionId: row.id,
          v: 1,
        },
        options.licencePrivateKey,
      ),
    });
  }

  /** A licence proves the subscription only while its computer is registered. */
  async function fromLicence(token: unknown): Promise<{
    readonly deviceId: string;
    readonly row: SubscriptionRow;
  }> {
    const licence = verifyLicence(token, publicKey);
    const row = licence ? await store.byId(licence.subscriptionId) : null;
    if (
      !licence ||
      !row ||
      !(await store.hasDevice(row.id, licence.deviceId))
    ) {
      throw new Refusal(
        401,
        "not_recognised",
        "This computer is not on the subscription.",
      );
    }
    return { deviceId: licence.deviceId, row };
  }

  async function savePlanCode(
    row: SubscriptionRow,
  ): Promise<{ readonly code: string; readonly expiresAt: number }> {
    const code = newActivationCode();
    const expiresAt = now() + CODE_LIFETIME_MS;
    await store.saveCode({
      codeHash: sha256(code.replaceAll("-", "")),
      expiresAt,
      now: now(),
      subscriptionId: row.id,
    });
    return { code, expiresAt };
  }

  async function activate(body: Record<string, unknown>): Promise<Response> {
    const { claim, code, deviceId } = body;
    if (!isDeviceId(deviceId)) {
      throw new Refusal(400, "bad_request", "The request is not valid.");
    }
    let row: SubscriptionRow | null;
    if (typeof claim === "string" && /^[\w-]{43}$/u.test(claim)) {
      row = await store.byClaim(sha256(claim));
      if (!row) {
        throw new Refusal(
          404,
          "not_paid_yet",
          "No payment has been received for this request yet.",
        );
      }
    } else {
      const letters = normaliseActivationCode(code);
      const id = letters
        ? await store.takeCode(sha256(letters), now())
        : undefined;
      row = id ? await store.byId(id) : null;
      if (!row) {
        throw new Refusal(
          404,
          "code_not_valid",
          "The code is wrong, has been used or has expired.",
        );
      }
    }
    requireCurrent(row);
    const kind = parseDeviceKind(body["deviceKind"]);
    const limit =
      kind === "mobile" ? mobileDeviceLimit(row) : computerLimit(row);
    const added = await store.addDevice({
      deviceId,
      deviceKind: kind,
      limit,
      now: now(),
      subscriptionId: row.id,
    });
    if (!added) throw tooManyComputers(kind);
    return issue(row, deviceId);
  }

  function taxParams(): Readonly<Record<string, string>> {
    if (options.managedPayments) return { "managed_payments[enabled]": "true" };
    if (options.automaticTax) return { "automatic_tax[enabled]": "true" };
    return {};
  }

  function seeOther(location: string): Response {
    if (!isTrustedStripeUrl(location)) {
      throw new Refusal(
        502,
        "provider_unavailable",
        "The payment page could not be opened. Try again later.",
      );
    }
    return new Response(null, {
      headers: {
        "Cache-Control": "no-store",
        Location: location,
        "X-Content-Type-Options": "nosniff",
      },
      status: 303,
    });
  }

  async function portal(row: SubscriptionRow): Promise<Response> {
    let session: Record<string, unknown>;
    try {
      session = await stripePost(
        "/billing_portal/sessions",
        {
          ...(options.portalConfiguration
            ? { configuration: options.portalConfiguration }
            : {}),
          customer: row.customer_id,
          return_url: "https://teyrin.app/",
        },
        options.stripeSecretKey,
        runFetch,
      );
    } catch {
      throw new Refusal(
        502,
        "provider_unavailable",
        "The billing page could not be opened. Try again later.",
      );
    }
    const url = session["url"];
    if (!isTrustedStripeUrl(url)) {
      throw new Refusal(
        502,
        "provider_unavailable",
        "The billing page could not be opened. Try again later.",
      );
    }
    return json(200, { url });
  }

  function monthlyAllowance(row: SubscriptionRow): number {
    return (
      row.allowance_micro_usd ??
      row.seats * ALLOWANCE_PER_SEAT_BY_PLAN[row.plan]
    );
  }

  function isIntervalAllowed(interval: BillingInterval): boolean {
    if (interval === "annual" && options.annualPlansEnabled === false) {
      return false;
    }
    return true;
  }

  function plansManifest(): Response {
    const intervalsByPlan = new Map<PaidPlanIdV1, Set<BillingInterval>>();
    let topUpAvailable = false;
    for (const rawTarget of Object.values(options.pricePlans)) {
      const target = parsePricePlanTarget(rawTarget);
      if (!target) continue;
      if (target.kind === "topup") {
        topUpAvailable = true;
        continue;
      }
      if (!isIntervalAllowed(target.interval)) continue;
      const set =
        intervalsByPlan.get(target.plan) ?? new Set<BillingInterval>();
      set.add(target.interval);
      intervalsByPlan.set(target.plan, set);
    }
    const availableFreeModels = FREE_PLAN_MODELS.filter(
      (id) => orderRoutes(routesForModel(id), suppliers).length > 0,
    );
    const orderedPlanIds: readonly PaidPlanIdV1[] = [
      "cloud_sync",
      "professional",
      "pro",
      "business",
    ];
    const plans = orderedPlanIds
      .filter((id) => intervalsByPlan.has(id))
      .map((id) => {
        const plan = PLANS[id];
        const intervals = [...(intervalsByPlan.get(id) ?? [])].sort();
        const models = modelsForPlan(plan.id).filter(
          (modelId) =>
            orderRoutes(routesForModel(modelId), suppliers).length > 0,
        );
        return {
          computersPerSeat: plan.computersPerSeat,
          id: plan.id,
          intervals,
          maxSeats: plan.maxSeats,
          models,
          name: plan.name,
          summary: plan.summary,
        };
      });
    return json(200, {
      freeModels: availableFreeModels,
      freeModelsAvailable: availableFreeModels.length > 0,
      mobileStoreProducts: MOBILE_STORE_PRODUCTS,
      plans,
      topUpAvailable,
    });
  }

  async function issueFreePass(request: Request): Promise<Response> {
    const body = await readBody(request);
    const { deviceId } = body;
    if (!isDeviceId(deviceId)) {
      throw new Refusal(400, "bad_request", "The request is not valid.");
    }
    const ip = normalizeClientIpBucket(request.headers.get("CF-Connecting-IP"));
    if (await options.isTooBusy?.(`fp:${sha256(ip)}`)) throw busy();
    const issuedAt = now();
    const day = dayWindow(issuedAt);
    const mintAllowed = await store.reserveFreeSpending({
      dayKey: day.key,
      maxBudget: FREE_PASSES_PER_IP_PER_DAY,
      maxRequests: FREE_PASSES_PER_IP_PER_DAY,
      minReserve: 1,
      recordDailyTotal: false,
      reserve: 1,
      subjectHash: sha256(`ip-mint:${ip}`),
    });
    if (!mintAllowed.ok) {
      throw new Refusal(
        429,
        "free_pass_limit",
        "Too many free starter sessions were started from this connection today. Try again tomorrow.",
        { resetsAt: day.resetsAt },
      );
    }
    return json(200, {
      freePass: signFreePass(
        {
          deviceId,
          expiresAt: issuedAt + FREE_PASS_LIFETIME_MS,
          issuedAt,
          v: 1,
        },
        options.licencePrivateKey,
      ),
    });
  }

  function reservePriceFor(
    routes: readonly SupplierRoute[],
  ): SupplierRoute["price"] {
    const primary = orderRoutes(routes, suppliers)[0];
    if (!primary) {
      throw new Refusal(
        502,
        "provider_unavailable",
        "The included model is not answering. Try again in a moment.",
      );
    }
    return primary.price;
  }

  function safePercent(used: number, limit: number): number {
    if (limit <= 0) return 100;
    if (used >= limit) return 100;
    return Math.min(99, Math.max(0, Math.floor((used / limit) * 100)));
  }

  async function dispatchModel(
    prepared: Exclude<ReturnType<typeof prepareModelRequest>, { code: string }>,
    sessionPrefix: string,
    waitUntil: WaitUntil,
    onSettle: (cost: number, ok: boolean) => Promise<void>,
    allowedRoutes?: readonly SupplierRoute[],
  ): Promise<Response> {
    let failoverResult: Awaited<ReturnType<typeof runWithFailover>>;
    try {
      failoverResult = await runWithFailover(
        allowedRoutes ?? prepared.model.routes,
        prepared.input,
        sha256(`${sessionPrefix}:${prepared.session}`),
        suppliers,
        runFetch,
        options.supplierStartTimeoutMs ?? SUPPLIER_START_TIMEOUT_MS,
      );
    } catch (error) {
      await onSettle(0, false);
      if (error instanceof Refusal) throw error;
      if (error instanceof SupplierTimeoutError) {
        throw new Refusal(
          504,
          "supplier_timeout",
          "The AI model took too long to start answering. Please try again.",
        );
      }
      console.error(
        "model supplier failed:",
        error instanceof Error ? error.message : "unknown error",
      );
      throw new Refusal(
        502,
        "supplier_unavailable",
        "The AI model provider could not be reached. Please try again.",
      );
    }

    const { response: answer, route } = failoverResult;
    if (!answer.ok || !answer.body) {
      await answer.body?.cancel().catch(() => undefined);
      await onSettle(0, false);
      console.error("model supplier answered", route.supplier, answer.status);
      if (answer.status === 429) throw busy();
      if (answer.status === 400 || answer.status === 413) {
        throw new Refusal(
          400,
          "bad_request",
          "The model could not use this request. It may be too long.",
        );
      }
      throw new Refusal(
        502,
        "provider_unavailable",
        "The included model is not answering. Try again in a moment.",
      );
    }

    let report: (cost: number) => void = () => undefined;
    const cost = new Promise<number>((resolve) => {
      report = resolve;
    });
    waitUntil(cost.then((value) => onSettle(value, true)));
    return new Response(
      meteredStream(answer.body, prepared, route.price, report),
      {
        headers: {
          "Cache-Control": "no-store",
          "Content-Type": "text/event-stream",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }

  /** Answers like the usual chat completions address, so any client can ask. */
  async function chat(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const token = /^Bearer (\S+)$/u.exec(
      request.headers.get("Authorization") ?? "",
    )?.[1];
    const nowMs = now();
    const freePass = token ? verifyFreePass(token, publicKey) : undefined;

    if (freePass) {
      if (!isFreePassActive(freePass, nowMs)) {
        throw new Refusal(
          401,
          "free_pass_expired",
          "Your free starter session needs renewing. Try again in a moment.",
        );
      }
      if (await options.isTooBusy?.(`dev:${freePass.deviceId}`)) throw busy();
      const prepared = prepareModelRequest(
        await readBody(request, MAX_MODEL_REQUEST_BYTES),
      );
      if ("code" in prepared) {
        throw new Refusal(400, prepared.code, prepared.message);
      }
      if (!isFreePlanModel(prepared.modelId)) {
        throw new Refusal(
          403,
          "plan_required",
          "That model requires a paid Teyrin plan. Switch to a free model or upgrade in Settings.",
        );
      }
      const ip = normalizeClientIpBucket(
        request.headers.get("CF-Connecting-IP"),
      );
      const deviceHash = sha256(`dev:${freePass.deviceId}`);
      const ipHash = sha256(`ip:${ip}`);
      const globalHash = sha256("global:free");
      const day = dayWindow(nowMs);
      const primaryPrice = reservePriceFor(prepared.model.routes);
      const minReserve = estimateReserve(
        { ...prepared, maxOutput: MIN_FREE_OUTPUT_TOKENS },
        primaryPrice,
      );
      if (
        estimateInputCost(prepared, primaryPrice) > FREE_STARTER_DAILY_BUDGET ||
        minReserve > FREE_STARTER_DAILY_BUDGET
      ) {
        throw new Refusal(
          400,
          "request_too_large",
          "This request is too large for the free daily limit. Shorten it or switch to a paid plan.",
        );
      }
      const reserveAmount = estimateReserve(prepared, primaryPrice);
      const freeGuards = [
        {
          dayKey: day.key,
          maxBudget: FREE_STARTER_DAILY_BUDGET,
          maxRequests: FREE_STARTER_DAILY_REQUESTS,
          minReserve,
          reason: "free_pass_daily_limit",
          reserve: reserveAmount,
          subjectHash: deviceHash,
        },
        {
          dayKey: day.key,
          maxBudget: FREE_IP_DAILY_BUDGET,
          maxRequests: FREE_IP_DAILY_REQUESTS,
          minReserve,
          reason: "free_ip_daily_limit",
          reserve: reserveAmount,
          subjectHash: ipHash,
        },
        {
          dayKey: day.key,
          maxBudget: GLOBAL_FREE_DAILY_BUDGET,
          maxRequests: 1_000_000,
          minReserve,
          reason: "free_shared_pool_exhausted",
          reserve: reserveAmount,
          subjectHash: globalHash,
        },
      ];
      const reservedResult = await store.reserveFreeSpendingMulti(freeGuards);
      if (!reservedResult.ok) {
        const reason = reservedResult.reason ?? "free_pass_daily_limit";
        if (reason === "free_shared_pool_exhausted") {
          throw new Refusal(
            429,
            "free_shared_pool_exhausted",
            "Teyrin's shared free daily pool is full right now. It resets tomorrow UTC, or you can use your own key or a local model.",
            { limitingWindow: "free_pool", resetsAt: day.resetsAt },
          );
        }
        if (reason === "free_ip_daily_limit") {
          throw new Refusal(
            429,
            "free_ip_daily_limit",
            "This network has reached today's free starter limit. It resets tomorrow UTC, or you can use your own key or a local model.",
            { limitingWindow: "free_ip", resetsAt: day.resetsAt },
          );
        }
        throw new Refusal(
          429,
          "free_daily_limit",
          "Today's free starter allowance is used up. It resets tomorrow UTC, or upgrade to Plus for more.",
          { limitingWindow: "free_pass", resetsAt: day.resetsAt },
        );
      }
      const settleAll = (cost: number, ok: boolean) =>
        Promise.all([
          ...freeGuards.map((guard) =>
            store.settleFreeSpending({
              cost,
              dayKey: day.key,
              refundRequest: !ok,
              reserved: reservedResult.reserved,
              subjectHash: guard.subjectHash,
            }),
          ),
          ...(!ok ? [store.refundFreeDailyTotal(day.key)] : []),
        ]).then(async () => {
          const pool = await store.freeSpending(globalHash, day.key);
          if (pool.used >= Math.floor(GLOBAL_FREE_DAILY_BUDGET / 2)) {
            console.warn(
              "free_shared_pool_half_used",
              JSON.stringify({
                dayKey: day.key,
                limitMicroUsd: GLOBAL_FREE_DAILY_BUDGET,
                usedMicroUsd: pool.used,
              }),
            );
          }
        });
      let activePrepared = prepared;
      if (reservedResult.reserved < reserveAmount) {
        const fitted = fitMaxOutputTokens(
          prepared,
          primaryPrice,
          reservedResult.reserved,
          MIN_FREE_OUTPUT_TOKENS,
        );
        if (!fitted) {
          await settleAll(0, false);
          throw new Refusal(
            429,
            "free_daily_limit",
            "Today's free starter allowance is used up. It resets tomorrow, or upgrade to Plus for more.",
            { resetsAt: day.resetsAt },
          );
        }
        activePrepared = {
          ...prepared,
          input: { ...prepared.input, max_completion_tokens: fitted },
          maxOutput: fitted,
        };
      }
      return dispatchModel(
        activePrepared,
        `dev:${freePass.deviceId}`,
        waitUntil,
        settleAll,
      );
    }

    const { deviceId, row } = await fromLicence(token);
    requireCurrent(row);
    const deviceKind = await store.deviceKind(row.id, deviceId);
    const deviceLimit =
      deviceKind === "mobile" ? mobileDeviceLimit(row) : computerLimit(row);
    if (!(await store.isWithinLimit(row.id, deviceId, deviceLimit))) {
      throw tooManyComputers(deviceKind);
    }
    if (await options.isTooBusy?.(row.id)) throw busy();
    const prepared = prepareModelRequest(
      await readBody(request, MAX_MODEL_REQUEST_BYTES),
    );
    if ("code" in prepared) {
      throw new Refusal(400, prepared.code, prepared.message);
    }

    // Paid subscribers can keep using the always-free models even after hitting
    // their monthly or pacing allowance, independent of the anonymous free cap.
    if (isFreePlanModel(prepared.modelId)) {
      const subjectHash = sha256(`sub:${row.id}`);
      const day = dayWindow(nowMs);
      const primaryPrice = reservePriceFor(prepared.model.routes);
      const minReserve = estimateReserve(
        { ...prepared, maxOutput: MIN_FREE_OUTPUT_TOKENS },
        primaryPrice,
      );
      if (
        estimateInputCost(prepared, primaryPrice) > PAID_FREE_DAILY_BUDGET ||
        minReserve > PAID_FREE_DAILY_BUDGET
      ) {
        throw new Refusal(
          400,
          "request_too_large",
          "This request is too large for the free daily overflow limit. Shorten it or use your own key.",
        );
      }
      const reserveAmount = estimateReserve(prepared, primaryPrice);
      const reservedResult = await store.reserveFreeSpending({
        dayKey: day.key,
        maxBudget: PAID_FREE_DAILY_BUDGET,
        maxRequests: PAID_FREE_DAILY_REQUESTS,
        minReserve,
        reserve: reserveAmount,
        subjectHash,
      });
      if (!reservedResult.ok) {
        throw new Refusal(
          429,
          "free_overflow_daily_limit",
          "Today's included free overflow allowance is used up. It resets tomorrow UTC, or your own keys still work.",
          { limitingWindow: "free_overflow", resetsAt: day.resetsAt },
        );
      }
      const settleOverflow = (cost: number, ok: boolean) =>
        Promise.all([
          store.settleFreeSpending({
            cost,
            dayKey: day.key,
            refundRequest: !ok,
            reserved: reservedResult.reserved,
            subjectHash,
          }),
          ...(!ok ? [store.refundFreeDailyTotal(day.key)] : []),
        ]).then(() => undefined);
      let activePrepared = prepared;
      if (reservedResult.reserved < reserveAmount) {
        const fitted = fitMaxOutputTokens(
          prepared,
          primaryPrice,
          reservedResult.reserved,
          MIN_FREE_OUTPUT_TOKENS,
        );
        if (!fitted) {
          await settleOverflow(0, false);
          throw new Refusal(
            429,
            "free_overflow_daily_limit",
            "Today's included free overflow allowance is used up. It resets tomorrow UTC, or your own keys still work.",
            { limitingWindow: "free_overflow", resetsAt: day.resetsAt },
          );
        }
        activePrepared = {
          ...prepared,
          input: { ...prepared.input, max_completion_tokens: fitted },
          maxOutput: fitted,
        };
      }
      return dispatchModel(activePrepared, row.id, waitUntil, settleOverflow);
    }

    const period = allowancePeriod(row, nowMs);
    const limit = monthlyAllowance(row);
    if (row.plan === "cloud_sync" || limit <= 0) {
      throw new Refusal(
        403,
        "plan_required",
        "Cloud Sync includes encrypted multi-computer sync and the included daily free model. Upgrade to Plus or Pro in Settings to include paid hosted models.",
      );
    }
    const fiveHourLimit = Math.ceil(limit * FIVE_HOUR_SHARE);
    const weekLimit = Math.ceil(limit * WEEKLY_SHARE);
    const fiveHour = fiveHourWindow(nowMs);
    const week = weekWindow(nowMs);
    const reservationId = randomBytes(16).toString("hex");
    const primaryPrice = reservePriceFor(prepared.model.routes);
    const minReserve = estimateReserve(
      { ...prepared, maxOutput: MIN_PAID_OUTPUT_TOKENS },
      primaryPrice,
    );
    if (
      estimateInputCost(prepared, primaryPrice) > limit ||
      minReserve > limit
    ) {
      throw new Refusal(
        400,
        "request_too_large",
        "This request is too large for the monthly plan allowance.",
      );
    }
    const reserveAmount = estimateReserve(prepared, primaryPrice);

    const reservation = await store.reservePlanSpending({
      amount: reserveAmount,
      fiveHourKey: fiveHour.key,
      fiveHourLimit,
      minAmount: minReserve,
      monthlyLimit: limit,
      now: nowMs,
      period,
      reservationId,
      subscriptionId: row.id,
      ttlMs: RESERVATION_TTL_MS,
      weekKey: week.key,
      weekLimit,
    });

    let activeSource: "plan" | "topup";
    let reservedAmount: number;
    let consentIdUsed: string | undefined;
    if (reservation.ok) {
      activeSource = reservation.source;
      reservedAmount = reservation.reserved;
    } else {
      const rawConsentId = request.headers.get("X-Teyrin-TopUp-Consent-Id");
      const rawCap = request.headers.get("X-Teyrin-TopUp-Cap-MicroUsd");
      const rawExpires = request.headers.get("X-Teyrin-TopUp-Expires-At");
      const capMicroUsd = rawCap !== null ? Number(rawCap) : NaN;
      const consentExpiresAt = rawExpires !== null ? Number(rawExpires) : NaN;
      const hasValidConsentHeader =
        typeof rawConsentId === "string" &&
        /^[A-Za-z0-9_-]{16,64}$/u.test(rawConsentId) &&
        Number.isSafeInteger(capMicroUsd) &&
        capMicroUsd > 0 &&
        Number.isSafeInteger(consentExpiresAt) &&
        consentExpiresAt > nowMs &&
        consentExpiresAt <= nowMs + DAY_MS;

      if (hasValidConsentHeader) {
        const topUp = await store.reserveTopUpWithConsent({
          amount: reserveAmount,
          capMicroUsd,
          consentExpiresAt,
          consentId: rawConsentId,
          minAmount: minReserve,
          now: nowMs,
          period,
          reservationId,
          subscriptionId: row.id,
          ttlMs: RESERVATION_TTL_MS,
        });
        if (topUp.ok) {
          activeSource = topUp.source;
          reservedAmount = topUp.reserved;
          consentIdUsed = rawConsentId;
        } else if (topUp.reason === "consent_cap_reached") {
          throw new Refusal(
            402,
            "topup_cap_reached",
            "Your authorised extra-credit limit for this session has been reached.",
            {
              choices: ["wait", "use_free_overflow", "authorise_topup"],
              freeOverflowAvailable: true,
              limitingWindow: "topup_cap",
              topUpAvailableMicroUsd: await store.availableTopUpBalance(
                row.id,
                nowMs,
              ),
            },
          );
        } else if (reservation.reason === "window_limit_5h") {
          throw new Refusal(
            429,
            "window_limit_reached",
            "You've reached this 5-hour pace limit. Included free model still works, and full speed resumes shortly.",
            {
              choices: ["wait", "use_free_overflow", "authorise_topup"],
              freeOverflowAvailable: true,
              limitingWindow: "five_hour",
              resetsAt: fiveHour.resetsAt,
              topUpAvailableMicroUsd: await store.availableTopUpBalance(
                row.id,
                nowMs,
              ),
            },
          );
        } else if (reservation.reason === "window_limit_week") {
          throw new Refusal(
            429,
            "window_limit_reached",
            "You've reached this week's pace limit. Included free model still works until the week resets.",
            {
              choices: ["wait", "use_free_overflow", "authorise_topup"],
              freeOverflowAvailable: true,
              limitingWindow: "weekly",
              resetsAt: week.resetsAt,
              topUpAvailableMicroUsd: await store.availableTopUpBalance(
                row.id,
                nowMs,
              ),
            },
          );
        } else {
          throw new Refusal(
            402,
            "allowance_used",
            "This month's included AI is used up. Included free model and your own keys still work.",
            {
              choices: ["wait", "use_free_overflow", "authorise_topup"],
              freeOverflowAvailable: true,
              limitingWindow: "monthly",
              resetsAt: period,
              topUpAvailableMicroUsd: await store.availableTopUpBalance(
                row.id,
                nowMs,
              ),
            },
          );
        }
      } else {
        const topUpAvailableMicroUsd = await store.availableTopUpBalance(
          row.id,
          nowMs,
        );
        if (reservation.reason === "window_limit_5h") {
          throw new Refusal(
            429,
            "window_limit_reached",
            "You've reached this 5-hour pace limit. Wait for reset, use the included free model, or authorise capped extra credit.",
            {
              choices: ["wait", "use_free_overflow", "authorise_topup"],
              freeOverflowAvailable: true,
              limitingWindow: "five_hour",
              resetsAt: fiveHour.resetsAt,
              topUpAvailableMicroUsd,
            },
          );
        } else if (reservation.reason === "window_limit_week") {
          throw new Refusal(
            429,
            "window_limit_reached",
            "You've reached this week's pace limit. Wait for reset, use the included free model, or authorise capped extra credit.",
            {
              choices: ["wait", "use_free_overflow", "authorise_topup"],
              freeOverflowAvailable: true,
              limitingWindow: "weekly",
              resetsAt: week.resetsAt,
              topUpAvailableMicroUsd,
            },
          );
        } else {
          throw new Refusal(
            402,
            "allowance_used",
            "This month's included AI is used up. Wait for reset, use the included free model, or authorise capped extra credit.",
            {
              choices: ["wait", "use_free_overflow", "authorise_topup"],
              freeOverflowAvailable: true,
              limitingWindow: "monthly",
              resetsAt: period,
              topUpAvailableMicroUsd,
            },
          );
        }
      }
    }

    let activePrepared = prepared;
    if (reservedAmount < reserveAmount) {
      const fitted = fitMaxOutputTokens(
        prepared,
        primaryPrice,
        reservedAmount,
        MIN_PAID_OUTPUT_TOKENS,
      );
      if (!fitted) {
        await store.settleReservation({
          ...(consentIdUsed ? { consentId: consentIdUsed } : {}),
          cost: 0,
          fiveHourKey: fiveHour.key,
          now: now(),
          period,
          reservationId,
          source: activeSource,
          subscriptionId: row.id,
          weekKey: week.key,
        });
        if (activeSource === "topup") {
          throw new Refusal(
            402,
            "topup_cap_reached",
            "Remaining extra credit or consent cap cannot fit this reply.",
            { limitingWindow: "topup_cap" },
          );
        }
        if (
          !reservation.ok &&
          (reservation.reason === "window_limit_5h" ||
            reservation.reason === "window_limit_week")
        ) {
          throw new Refusal(
            429,
            "window_limit_reached",
            "You've reached your pace limit. Included free model still works.",
            {
              limitingWindow:
                reservation.reason === "window_limit_5h"
                  ? "five_hour"
                  : "weekly",
              resetsAt:
                reservation.reason === "window_limit_5h"
                  ? fiveHour.resetsAt
                  : week.resetsAt,
            },
          );
        }
        throw new Refusal(
          402,
          "allowance_used",
          "This month's included AI is used up. Included free model and your own keys still work.",
          { limitingWindow: "monthly", resetsAt: period },
        );
      }
      activePrepared = {
        ...prepared,
        input: { ...prepared.input, max_completion_tokens: fitted },
        maxOutput: fitted,
      };
    }

    // Never fail over to a pricier supplier route that would exceed the reserved budget.
    const safeRoutes = orderRoutes(
      activePrepared.model.routes,
      suppliers,
    ).filter(
      (route) =>
        estimateReserve(activePrepared, route.price) <= reservedAmount &&
        route.price.input <= primaryPrice.input * 1.5 &&
        route.price.output <= primaryPrice.output * 1.5,
    );
    if (safeRoutes.length === 0) {
      await store.settleReservation({
        ...(consentIdUsed ? { consentId: consentIdUsed } : {}),
        cost: 0,
        fiveHourKey: fiveHour.key,
        now: now(),
        period,
        reservationId,
        source: activeSource,
        subscriptionId: row.id,
        weekKey: week.key,
      });
      throw new Refusal(
        502,
        "provider_unavailable",
        "No supplier route fits within the reserved request cost right now.",
      );
    }

    return dispatchModel(
      activePrepared,
      row.id,
      waitUntil,
      (cost) =>
        store.settleReservation({
          ...(consentIdUsed ? { consentId: consentIdUsed } : {}),
          cost,
          fiveHourKey: fiveHour.key,
          now: now(),
          period,
          reservationId,
          source: activeSource,
          subscriptionId: row.id,
          weekKey: week.key,
        }),
      safeRoutes,
    );
  }

  async function usage(request: Request): Promise<Response> {
    const body = await readBody(request);
    const nowMs = now();
    const day = dayWindow(nowMs);

    if (typeof body["freePass"] === "string") {
      const pass = verifyFreePass(body["freePass"], publicKey);
      if (!pass || !isFreePassActive(pass, nowMs)) {
        throw new Refusal(
          401,
          "free_pass_expired",
          "Your free starter session needs renewing.",
        );
      }
      const ip = normalizeClientIpBucket(
        request.headers.get("CF-Connecting-IP"),
      );
      const [spent, ipSpent, globalSpent] = await Promise.all([
        store.freeSpending(sha256(`dev:${pass.deviceId}`), day.key),
        store.freeSpending(sha256(`ip:${ip}`), day.key),
        store.freeSpending(sha256("global:free"), day.key),
      ]);
      const devExhausted =
        spent.used >= FREE_STARTER_DAILY_BUDGET ||
        spent.requests >= FREE_STARTER_DAILY_REQUESTS;
      const ipExhausted =
        ipSpent.used >= FREE_IP_DAILY_BUDGET ||
        ipSpent.requests >= FREE_IP_DAILY_REQUESTS;
      const poolExhausted = globalSpent.used >= GLOBAL_FREE_DAILY_BUDGET;
      const poolStatus = poolExhausted
        ? "shared_pool_exhausted"
        : ipExhausted
          ? "ip_limit_reached"
          : devExhausted
            ? "personal_limit_reached"
            : "available";
      const limitingWindow = poolExhausted
        ? "free_pool"
        : ipExhausted
          ? "free_ip"
          : devExhausted
            ? "free_pass"
            : "none";
      const pct = Math.max(
        safePercent(spent.used, FREE_STARTER_DAILY_BUDGET),
        safePercent(spent.requests, FREE_STARTER_DAILY_REQUESTS),
      );
      return json(200, {
        asOf: nowMs,
        free: {
          limitMicroUsd: FREE_STARTER_DAILY_BUDGET,
          poolStatus,
          remainingMicroUsd: Math.max(
            0,
            FREE_STARTER_DAILY_BUDGET - spent.used,
          ),
          requestsLimit: FREE_STARTER_DAILY_REQUESTS,
          requestsUsed: spent.requests,
          resetsAt: day.resetsAt,
          usedMicroUsd: spent.used,
        },
        freeResetsAt: day.resetsAt,
        freeUsedPercent: pct,
        limitingWindow,
        mode: "free",
        resetsAt: day.resetsAt,
        schemaVersion: 2,
        usedPercent: pct,
      });
    }

    const { row } = await fromLicence(body["licence"]);
    requireCurrent(row);
    const period = allowancePeriod(row, nowMs);
    const limit = monthlyAllowance(row);
    const fiveHourLimit = Math.ceil(limit * FIVE_HOUR_SHARE);
    const weekLimit = Math.ceil(limit * WEEKLY_SHARE);
    const fiveHour = fiveHourWindow(nowMs);
    const week = weekWindow(nowMs);
    const [monthlyBd, fiveHourBd, weekBd, topUpBd, freeSpent] =
      await Promise.all([
        store.spendingBreakdown(row.id, period, nowMs),
        store.windowSpendingBreakdown(row.id, "5h", fiveHour.key, nowMs),
        store.windowSpendingBreakdown(row.id, "week", week.key, nowMs),
        store.topUpBreakdown(row.id, nowMs),
        store.freeSpending(sha256(`sub:${row.id}`), day.key),
      ]);
    const monthlyUsed = monthlyBd.settled + monthlyBd.held;
    const fiveHourUsed = fiveHourBd.settled + fiveHourBd.held;
    const weekUsed = weekBd.settled + weekBd.held;
    const monthlyRemaining = Math.max(0, limit - monthlyUsed);
    const fiveHourRemaining = Math.max(0, fiveHourLimit - fiveHourUsed);
    const weekRemaining = Math.max(0, weekLimit - weekUsed);
    const topUpAvailable = Math.max(0, topUpBd.balance - topUpBd.held);
    const freeOverflowExhausted =
      freeSpent.used >= PAID_FREE_DAILY_BUDGET ||
      freeSpent.requests >= PAID_FREE_DAILY_REQUESTS;
    const isSyncOnly = row.plan === "cloud_sync" || limit <= 0;
    const limitingWindow = isSyncOnly
      ? freeOverflowExhausted
        ? "free_overflow"
        : "none"
      : monthlyRemaining === 0
        ? "monthly"
        : fiveHourRemaining === 0
          ? "five_hour"
          : weekRemaining === 0
            ? "weekly"
            : freeOverflowExhausted
              ? "free_overflow"
              : "none";
    return json(200, {
      asOf: nowMs,
      fiveHour: {
        heldMicroUsd: fiveHourBd.held,
        limitMicroUsd: fiveHourLimit,
        remainingMicroUsd: fiveHourRemaining,
        resetsAt: fiveHour.resetsAt,
        settledMicroUsd: fiveHourBd.settled,
      },
      fiveHourResetsAt: fiveHour.resetsAt,
      fiveHourUsedPercent: isSyncOnly
        ? 0
        : safePercent(fiveHourUsed, fiveHourLimit),
      free: {
        limitMicroUsd: PAID_FREE_DAILY_BUDGET,
        poolStatus: freeOverflowExhausted
          ? "overflow_limit_reached"
          : "available",
        remainingMicroUsd: Math.max(0, PAID_FREE_DAILY_BUDGET - freeSpent.used),
        requestsLimit: PAID_FREE_DAILY_REQUESTS,
        requestsUsed: freeSpent.requests,
        resetsAt: day.resetsAt,
        usedMicroUsd: freeSpent.used,
      },
      freeResetsAt: day.resetsAt,
      freeUsedPercent: Math.max(
        safePercent(freeSpent.used, PAID_FREE_DAILY_BUDGET),
        safePercent(freeSpent.requests, PAID_FREE_DAILY_REQUESTS),
      ),
      limitingWindow,
      mode: "paid",
      monthly: {
        heldMicroUsd: monthlyBd.held,
        limitMicroUsd: limit,
        remainingMicroUsd: monthlyRemaining,
        resetsAt: period,
        settledMicroUsd: monthlyBd.settled,
      },
      planId: row.plan,
      resetsAt: period,
      schemaVersion: 2,
      seats: row.seats,
      topUp: {
        availableMicroUsd: topUpAvailable,
        balanceMicroUsd: topUpBd.balance,
        heldMicroUsd: topUpBd.held,
      },
      topUpBalanceUsd: Math.round((topUpAvailable / 1_000_000) * 100) / 100,
      usedPercent: isSyncOnly ? 0 : safePercent(monthlyUsed, limit),
      weekly: {
        heldMicroUsd: weekBd.held,
        limitMicroUsd: weekLimit,
        remainingMicroUsd: weekRemaining,
        resetsAt: week.resetsAt,
        settledMicroUsd: weekBd.settled,
      },
      weeklyResetsAt: week.resetsAt,
      weeklyUsedPercent: isSyncOnly ? 0 : safePercent(weekUsed, weekLimit),
    });
  }

  async function webhook(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const rawBody = await readText(request, MAX_WEBHOOK_BYTES);
    if (
      !isStripeSignatureValid({
        header: request.headers.get("Stripe-Signature"),
        now: now(),
        rawBody,
        secret: options.stripeWebhookSecret,
      })
    ) {
      throw new Refusal(401, "bad_signature", "The signature is not valid.");
    }
    const parsed: unknown = JSON.parse(rawBody);
    const stripeEnv: OwnerAlertEnvironmentV1 = options.testMode
      ? "sandbox"
      : "production";
    const chargeLinks = readChargeLinkEvents(parsed);
    for (const link of chargeLinks) {
      const linkNowMs = now();
      const linkedSubId = await store.recordChargeLink({
        ...link,
        now: linkNowMs,
      });
      if (linkedSubId) {
        const reconciledRevoked =
          await store.reconcilePendingRefundsForSubscriptionCharge(
            [link.paymentIntent, link.chargeId, link.invoiceId],
            linkNowMs,
          );
        for (const revokedEntry of reconciledRevoked) {
          await notifyOwner(
            {
              alert: {
                environment: stripeEnv,
                event: "refunded",
                plan: revokedEntry.row.plan,
                seats: revokedEntry.row.seats,
                store: "stripe",
                timestamp: new Date(linkNowMs).toISOString(),
              },
              dedupKey: `stripe:${revokedEntry.row.id}:refunded:${revokedEntry.adjustmentId}`,
            },
            waitUntil,
          );
        }
      }
    }
    const change = readSubscriptionEvent(parsed, options.pricePlans);
    if (change) {
      const changeNowMs = now();
      const previous = await store.byId(change.id);
      const appliedChange = await store.apply(change, {
        allowanceMicroUsd:
          change.seats * ALLOWANCE_PER_SEAT_BY_PLAN[change.plan],
        now: changeNowMs,
      });
      const updated = await store.byId(change.id);
      if (
        appliedChange &&
        updated &&
        isActiveLikeStatus(updated.status) &&
        !change.cancelAtPeriodEnd
      ) {
        await clearCanceledAlertDedup("stripe", updated.id, [
          change.periodEnd,
          previous?.paid_through,
          updated.paid_through,
        ]);
      }
      await notifyOwner(
        determineSubscriptionAlert(
          previous,
          updated,
          "stripe",
          stripeEnv,
          changeNowMs,
          {
            ...(change.cancelAtPeriodEnd ? { cancelAtPeriodEnd: true } : {}),
            ...(change.periodEnd !== undefined
              ? { periodEnd: change.periodEnd }
              : {}),
          },
        ),
        waitUntil,
      );
    }
    const topUp = readTopUpEvent(parsed, options.pricePlans);
    if (topUp) {
      await store.applyTopUp({
        amount: topUp.amount,
        now: now(),
        ...(topUp.paidTotal !== undefined
          ? { paidTotal: topUp.paidTotal }
          : {}),
        subscriptionId: topUp.subscriptionId,
        transactionId: topUp.transactionId,
      });
      await store.reconcilePendingRefundsForTopUp(topUp.transactionId, now());
    }
    const refund = readTopUpRefundEvent(parsed);
    if (refund) {
      const isTopUp =
        refund.transactionId !== undefined &&
        (await store.isTopUpTransaction(refund.transactionId));
      if (isTopUp && refund.transactionId) {
        await store.clawBackTopUp({
          adjustmentId: refund.adjustmentId,
          ...(refund.chargeTotal !== undefined
            ? { chargeTotal: refund.chargeTotal }
            : {}),
          ...(refund.cumulativeRefundTotal !== undefined
            ? { cumulativeRefundTotal: refund.cumulativeRefundTotal }
            : {}),
          now: now(),
          transactionId: refund.transactionId,
          type: refund.type,
        });
      } else {
        const linkedCharges = await store.findLinkedSubscriptionCharges({
          ...(refund.chargeId ? { chargeId: refund.chargeId } : {}),
          ...(refund.invoiceId ? { invoiceId: refund.invoiceId } : {}),
          ...(refund.transactionId
            ? { paymentIntent: refund.transactionId }
            : {}),
        });
        if (linkedCharges.length > 0) {
          if (refund.type === "full") {
            // For legacy charges stored before `period_end` was persisted, look
            // up the invoice period from Stripe BEFORE deciding whether to
            // revoke access or cancel the subscription. If the period cannot be
            // verified for ANY reason on an active subscription, fail safe with
            // 503 rather than risking revoking a current paying customer.
            let resolvedPeriodEnd: number | undefined;
            if (linkedCharges.some((entry) => entry.periodEnd === null)) {
              let lookupFailed = false;
              try {
                resolvedPeriodEnd = await fetchChargePeriodEndFromStripe(
                  {
                    ...(refund.chargeId ? { chargeId: refund.chargeId } : {}),
                    ...(refund.invoiceId
                      ? { invoiceId: refund.invoiceId }
                      : {}),
                    ...(refund.transactionId
                      ? { paymentIntent: refund.transactionId }
                      : {}),
                  },
                  options.stripeSecretKey,
                  runFetch,
                );
                if (resolvedPeriodEnd !== undefined) {
                  await store.updateChargePeriodEnd({
                    ...(refund.chargeId ? { chargeId: refund.chargeId } : {}),
                    ...(refund.invoiceId
                      ? { invoiceId: refund.invoiceId }
                      : {}),
                    ...(refund.transactionId
                      ? { paymentIntent: refund.transactionId }
                      : {}),
                    periodEnd: resolvedPeriodEnd,
                  });
                }
              } catch (error) {
                lookupFailed = true;
                console.error(
                  "failed to look up legacy charge period_end from Stripe",
                  isTransientStripeError(error) ? "(transient)" : "(lookup)",
                  error instanceof Error ? error.message : String(error),
                );
              }
              if (lookupFailed || resolvedPeriodEnd === undefined) {
                const hasActive = (
                  await Promise.all(
                    linkedCharges.map((entry) =>
                      store.byId(entry.subscriptionId),
                    ),
                  )
                ).some((row) => row != null && row.paid_through > now());
                if (hasActive) {
                  return json(503, {
                    error: "stripe_period_lookup_failed",
                    retry: true,
                  });
                }
              }
            }
            const refundNowMs = now();
            const unrevokedBefore = new Map<string, SubscriptionRow>();
            for (const entry of linkedCharges) {
              const preRow = await store.byId(entry.subscriptionId);
              if (
                preRow &&
                !(await store.isSubscriptionRevoked(
                  preRow.id,
                  preRow.paid_through,
                  refundNowMs,
                ))
              ) {
                unrevokedBefore.set(preRow.id, preRow);
              }
            }
            const revokedSubIds = await store.revokeSubscriptionByCharge({
              ...(refund.chargeId ? { chargeId: refund.chargeId } : {}),
              ...(refund.customerId ? { customerId: refund.customerId } : {}),
              eventAt: refund.eventAt,
              ...(refund.invoiceId ? { invoiceId: refund.invoiceId } : {}),
              now: refundNowMs,
              ...(refund.transactionId
                ? { paymentIntent: refund.transactionId }
                : {}),
              reason: refund.adjustmentId,
              ...(resolvedPeriodEnd !== undefined ? { resolvedPeriodEnd } : {}),
            });
            for (const subId of revokedSubIds) {
              const preRow = unrevokedBefore.get(subId);
              if (preRow) {
                await notifyOwner(
                  {
                    alert: {
                      environment: stripeEnv,
                      event: "refunded",
                      plan: preRow.plan,
                      seats: preRow.seats,
                      store: "stripe",
                      timestamp: new Date(refundNowMs).toISOString(),
                    },
                    dedupKey: `stripe:${subId}:refunded:${refund.adjustmentId}`,
                  },
                  waitUntil,
                );
              }
            }
            // When a current-period full refund revokes a subscription, also
            // cancel it in Stripe so the customer is not billed again next month.
            if (refund.source === "refund") {
              for (const subId of revokedSubIds) {
                try {
                  await stripeDelete(
                    `/subscriptions/${encodeURIComponent(subId)}`,
                    options.stripeSecretKey,
                    runFetch,
                  );
                } catch (error) {
                  console.error(
                    "failed to cancel refunded subscription in Stripe",
                    subId,
                    error instanceof Error ? error.message : String(error),
                  );
                }
              }
            }
          }
        } else {
          // Payment type and subscription are not yet known: buffer by payment ID
          // so out-of-order top-up or subscription webhooks reconcile cleanly.
          await store.recordPendingRefund({
            adjustmentId: refund.adjustmentId,
            ...(refund.chargeId ? { chargeId: refund.chargeId } : {}),
            ...(refund.chargeTotal !== undefined
              ? { chargeTotal: refund.chargeTotal }
              : {}),
            ...(refund.cumulativeRefundTotal !== undefined
              ? { cumulativeRefundTotal: refund.cumulativeRefundTotal }
              : {}),
            ...(refund.customerId ? { customerId: refund.customerId } : {}),
            eventAt: refund.eventAt,
            now: now(),
            ...(refund.transactionId
              ? { paymentIntent: refund.transactionId }
              : {}),
            type: refund.type,
          });
        }
      }
    }
    const disputeWon = readDisputeWonEvent(parsed);
    if (disputeWon) {
      await store.restoreDisputeWonSubscription({
        ...(disputeWon.chargeId ? { chargeId: disputeWon.chargeId } : {}),
        disputeId: disputeWon.disputeId,
        eventAt: disputeWon.eventAt,
        now: now(),
        ...(disputeWon.paymentIntent
          ? { paymentIntent: disputeWon.paymentIntent }
          : {}),
      });
    }
    return json(200, { received: true });
  }

  function validateSubscribeParams(params: {
    readonly claim: string;
    readonly intervalRaw: string;
    readonly plan: string | null;
    readonly seatsRaw: string;
  }): {
    readonly claim: string;
    readonly interval: BillingInterval;
    readonly plan: PaidPlanIdV1;
    readonly price: string;
    readonly seats: number;
  } {
    const interval: BillingInterval | undefined =
      params.intervalRaw === "annual" || params.intervalRaw === "monthly"
        ? params.intervalRaw
        : undefined;
    const seats = Number(params.seatsRaw);
    const price =
      isPaidPlanId(params.plan) && interval && isIntervalAllowed(interval)
        ? findPlanPrice(options.pricePlans, params.plan, interval)
        : undefined;
    if (
      !isPaidPlanId(params.plan) ||
      !interval ||
      !price ||
      !/^[0-9a-f]{64}$/u.test(params.claim) ||
      !Number.isInteger(seats) ||
      seats < 1 ||
      seats > PLANS[params.plan].maxSeats
    ) {
      throw new Refusal(400, "bad_request", "The link is not valid.");
    }
    return { claim: params.claim, interval, plan: params.plan, price, seats };
  }

  async function readForm(request: Request): Promise<URLSearchParams> {
    const text = await readText(request, MAX_REQUEST_BYTES);
    return new URLSearchParams(text);
  }

  const SEARCH_UNIT_MICRO_USD = 5_000;
  const SEARCH_FREE_DAILY_REQUESTS = 15;
  const SEARCH_PAID_DAILY_REQUESTS = 150;
  const SEARCH_FREE_GLOBAL_DAILY_REQUESTS = 1_000;
  const SEARCH_PAID_GLOBAL_DAILY_REQUESTS = 2_500;

  interface CloudWebSubjectGuard {
    readonly dayKey: number;
    readonly maxBudget: number;
    readonly maxRequests: number;
    readonly reserve: number;
    readonly subjectHash: string;
  }

  async function authorizeCloudWebCaller(
    request: Request,
    authRequiredMessage: string,
    dayKey: number,
    nowMs: number,
  ): Promise<{
    readonly isFreeSubject: boolean;
    readonly subjectGuard: CloudWebSubjectGuard;
  }> {
    const token = /^Bearer (\S+)$/u.exec(
      request.headers.get("Authorization") ?? "",
    )?.[1];
    if (!token) {
      throw new Refusal(401, "auth_required", authRequiredMessage);
    }

    const freePass = verifyFreePass(token, publicKey);
    if (freePass) {
      if (!isFreePassActive(freePass, nowMs)) {
        throw new Refusal(
          401,
          "free_pass_expired",
          "Your free starter session needs renewing. Try again in a moment.",
        );
      }
      if (await options.isTooBusy?.(`search:dev:${freePass.deviceId}`)) {
        throw busy();
      }
      return {
        isFreeSubject: true,
        subjectGuard: {
          dayKey,
          maxBudget: SEARCH_FREE_DAILY_REQUESTS * SEARCH_UNIT_MICRO_USD,
          maxRequests: SEARCH_FREE_DAILY_REQUESTS,
          reserve: SEARCH_UNIT_MICRO_USD,
          subjectHash: sha256(`search:free:dev:${freePass.deviceId}`),
        },
      };
    }

    const { deviceId, row } = await fromLicence(token);
    requireCurrent(row);
    const kind = await store.deviceKind(row.id, deviceId);
    const limit =
      kind === "mobile" ? mobileDeviceLimit(row) : computerLimit(row);
    if (!(await store.isWithinLimit(row.id, deviceId, limit))) {
      throw tooManyComputers(kind);
    }
    if (await options.isTooBusy?.(`search:sub:${row.id}`)) {
      throw busy();
    }
    return {
      isFreeSubject: false,
      subjectGuard: {
        dayKey,
        maxBudget: SEARCH_PAID_DAILY_REQUESTS * SEARCH_UNIT_MICRO_USD,
        maxRequests: SEARCH_PAID_DAILY_REQUESTS,
        reserve: SEARCH_UNIT_MICRO_USD,
        subjectHash: sha256(`search:paid:sub:${row.id}`),
      },
    };
  }

  /**
   * Reserves per-subject and tier-isolated daily global quotas for cloud
   * search/fetch so free-pass traffic can never exhaust paid subscribers' pool.
   */
  async function reserveCloudWebAllowance(params: {
    readonly day: { readonly key: number; readonly resetsAt: number };
    readonly isFreeSubject: boolean;
    readonly messages: {
      readonly freeDailyLimit: string;
      readonly freeGlobalLimit: string;
      readonly paidDailyLimit: string;
      readonly paidGlobalLimit: string;
    };
    readonly subjectGuard: CloudWebSubjectGuard;
  }): Promise<() => Promise<void>> {
    const { day, isFreeSubject, messages, subjectGuard } = params;
    const globalRequests = isFreeSubject
      ? SEARCH_FREE_GLOBAL_DAILY_REQUESTS
      : SEARCH_PAID_GLOBAL_DAILY_REQUESTS;
    const globalGuard = {
      dayKey: day.key,
      maxBudget: globalRequests * SEARCH_UNIT_MICRO_USD,
      maxRequests: globalRequests,
      reason: isFreeSubject
        ? "global_free_search_cap"
        : "global_paid_search_cap",
      reserve: SEARCH_UNIT_MICRO_USD,
      subjectHash: sha256(
        isFreeSubject ? "search:global:free" : "search:global:paid",
      ),
    };
    const reserved = await store.reserveFreeSpendingMulti(
      [subjectGuard, globalGuard],
      { recordDailyTotal: isFreeSubject },
    );
    if (!reserved.ok) {
      if (reserved.reason === "global_free_search_cap") {
        throw new Refusal(
          429,
          "search_free_global_limit",
          messages.freeGlobalLimit,
          { resetsAt: day.resetsAt },
        );
      }
      if (reserved.reason === "global_paid_search_cap") {
        throw new Refusal(
          503,
          "search_daily_budget_exhausted",
          messages.paidGlobalLimit,
          { resetsAt: day.resetsAt },
        );
      }
      throw new Refusal(
        429,
        isFreeSubject ? "search_free_daily_limit" : "search_daily_limit",
        isFreeSubject ? messages.freeDailyLimit : messages.paidDailyLimit,
        { resetsAt: day.resetsAt },
      );
    }

    return async () => {
      await Promise.all([
        store.settleFreeSpending({
          cost: 0,
          dayKey: day.key,
          refundRequest: true,
          reserved: SEARCH_UNIT_MICRO_USD,
          subjectHash: subjectGuard.subjectHash,
        }),
        store.settleFreeSpending({
          cost: 0,
          dayKey: day.key,
          refundRequest: true,
          reserved: SEARCH_UNIT_MICRO_USD,
          subjectHash: globalGuard.subjectHash,
        }),
        ...(isFreeSubject ? [store.refundFreeDailyTotal(day.key)] : []),
      ]);
    };
  }

  async function search(request: Request): Promise<Response> {
    const nowMs = now();
    const day = dayWindow(nowMs);
    const { isFreeSubject, subjectGuard } = await authorizeCloudWebCaller(
      request,
      "Sign in with a Teyrin plan or free pass to use cloud search.",
      day.key,
      nowMs,
    );
    if (!options.search?.braveApiKey && !options.search?.tavilyApiKey) {
      throw new Refusal(
        503,
        "search_unconfigured",
        "Teyrin Cloud web search is not configured on this deployment yet.",
      );
    }
    const parsed = parseCloudSearchRequest(await readBody(request));
    if ("code" in parsed) {
      throw new Refusal(400, parsed.code, parsed.message);
    }

    const refundSearch = await reserveCloudWebAllowance({
      day,
      isFreeSubject,
      messages: {
        freeDailyLimit:
          "Today's free cloud search allowance is used up. Built-in search still works, or upgrade for a higher daily allowance.",
        freeGlobalLimit:
          "Today's free shared cloud search allowance is full. Built-in fallback search still works, or upgrade for a dedicated daily allowance.",
        paidDailyLimit:
          "Today's cloud search allowance is used up. It resets tomorrow UTC, and built-in fallback search still works.",
        paidGlobalLimit:
          "Teyrin Cloud search reached today's safety cap. Built-in fallback search remains available.",
      },
      subjectGuard,
    });

    try {
      const response = await executeCloudSearch(
        parsed,
        options.search,
        options.fetcher ?? fetch,
      );
      if (!response) {
        await refundSearch();
        throw new Refusal(
          503,
          "search_unconfigured",
          "Teyrin Cloud web search is not configured on this deployment yet.",
        );
      }
      return json(200, response);
    } catch (error) {
      if (error instanceof Refusal) {
        throw error;
      }
      await refundSearch();
      throw new Refusal(
        503,
        "search_upstream_unavailable",
        "Teyrin Cloud web search is temporarily unavailable. Built-in fallback search remains available.",
      );
    }
  }

  async function fetchPublicPage(request: Request): Promise<Response> {
    const nowMs = now();
    const day = dayWindow(nowMs);
    const { isFreeSubject, subjectGuard } = await authorizeCloudWebCaller(
      request,
      "Sign in with a Teyrin plan or free pass to fetch public web pages.",
      day.key,
      nowMs,
    );

    const parsed = parseCloudFetchRequest(await readBody(request));
    if ("code" in parsed) {
      throw new Refusal(400, parsed.code, parsed.message);
    }

    const refundFetch = await reserveCloudWebAllowance({
      day,
      isFreeSubject,
      messages: {
        freeDailyLimit:
          "Today's free cloud web allowance is used up. It resets tomorrow UTC, or upgrade for a higher daily allowance.",
        freeGlobalLimit:
          "Today's free shared cloud web allowance is full. It resets tomorrow UTC, or upgrade for a dedicated daily allowance.",
        paidDailyLimit:
          "Today's cloud web allowance is used up. It resets tomorrow UTC.",
        paidGlobalLimit:
          "Teyrin Cloud web fetch reached today's safety cap. Try again tomorrow UTC.",
      },
      subjectGuard,
    });

    try {
      const result = await executeCloudFetch(
        parsed,
        options.fetcher ?? fetch,
        nowMs,
      );
      return json(200, result);
    } catch (error) {
      await refundFetch();
      const message =
        error instanceof Error
          ? error.message
          : "Could not fetch that public web page.";
      const isValidation =
        message.includes("HTTPS") ||
        message.includes("Private") ||
        message.includes("credentials") ||
        message.includes("port") ||
        message.includes("readable");
      throw new Refusal(
        isValidation ? 400 : 502,
        isValidation ? "bad_url" : "fetch_failed",
        message,
      );
    }
  }

  function resolveDeepInfraApiKey(): string | undefined {
    const key =
      options.media?.deepinfraApiKey ?? suppliers.deepinfra?.apiKey ?? "";
    const trimmed = key.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  async function readMediaBody(
    request: Request,
    limit: number,
  ): Promise<Record<string, unknown>> {
    const contentLengthHeader = request.headers.get("Content-Length");
    if (contentLengthHeader) {
      const parsedLen = Number(contentLengthHeader);
      if (Number.isFinite(parsedLen) && parsedLen > limit) {
        throw new MediaRefusal(
          413,
          "payload_too_large",
          "The request is too large.",
        );
      }
    }
    try {
      return await readBody(request, limit);
    } catch (error) {
      if (error instanceof Refusal) {
        throw new MediaRefusal(
          error.status,
          error.status === 413 ? "payload_too_large" : error.code,
          error.message,
        );
      }
      throw new MediaRefusal(400, "bad_request", "The request is not valid.");
    }
  }

  async function authenticatePaidMedia(
    token: unknown,
    freeTierGate: { readonly errorCode: string; readonly message: string },
    nowMs: number,
  ): Promise<{
    readonly deviceId: string;
    readonly isSandbox: boolean;
    readonly limit: number;
    readonly row: SubscriptionRow;
  }> {
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new MediaRefusal(
        401,
        "auth_required",
        "Sign in with an active Teyrin paid plan to use this feature.",
      );
    }
    const cleanToken = token.trim();
    const freePass = verifyFreePass(cleanToken, publicKey);
    if (freePass) {
      if (!isFreePassActive(freePass, nowMs)) {
        throw new MediaRefusal(
          401,
          "free_pass_expired",
          "Your free starter session has expired.",
        );
      }
      throw new MediaRefusal(403, freeTierGate.errorCode, freeTierGate.message);
    }

    const licence = verifyLicence(cleanToken, publicKey);
    if (!licence) {
      throw new MediaRefusal(
        401,
        "invalid_licence",
        "The Teyrin licence is not valid.",
      );
    }
    if (nowMs >= licence.expiresAt) {
      throw new MediaRefusal(
        401,
        "licence_expired",
        "Your Teyrin licence has expired. Renew it and try again.",
      );
    }

    const row = await store.byId(licence.subscriptionId);
    if (!row || !(await store.hasDevice(row.id, licence.deviceId))) {
      throw new MediaRefusal(
        401,
        "not_recognised",
        "This device is not registered on the subscription.",
      );
    }
    if (await store.isSubscriptionRevoked(row.id, row.paid_through, nowMs)) {
      throw new MediaRefusal(
        403,
        "subscription_revoked",
        "This subscription has been revoked.",
      );
    }

    const rawPlan = row.plan as string;
    if (
      rawPlan === "free" ||
      rawPlan === "personal" ||
      rawPlan === "cloud_sync"
    ) {
      throw new MediaRefusal(403, freeTierGate.errorCode, freeTierGate.message);
    }

    const isSandbox =
      isSandboxStoreSubscription(row) ||
      (await store.hasSandboxStoreRecord(row.id));
    const graceWindow =
      isSandbox && row.status !== "past_due" && row.status !== "grace"
        ? 0
        : LATE_PAYMENT_MS;
    if (
      !MEDIA_ALLOWED_STATUSES.has(row.status) ||
      nowMs >= row.paid_through + graceWindow
    ) {
      throw new MediaRefusal(
        410,
        "subscription_ended",
        "This subscription is not active.",
      );
    }

    const kind = await store.deviceKind(row.id, licence.deviceId);
    const deviceLimit =
      kind === "mobile" ? mobileDeviceLimit(row) : computerLimit(row);
    if (!(await store.isWithinLimit(row.id, licence.deviceId, deviceLimit))) {
      throw new MediaRefusal(
        409,
        "too_many_computers",
        kind === "mobile"
          ? "Every companion phone place on this subscription is in use. Remove a phone first."
          : "Every place on this subscription is in use. Remove a computer first.",
      );
    }

    const baseAllowance = monthlyAllowance(row);
    const limit = isSandbox
      ? Math.min(baseAllowance, SANDBOX_STORE_ALLOWANCE_MICRO_USD)
      : baseAllowance;
    if (limit <= 0) {
      throw new MediaRefusal(403, freeTierGate.errorCode, freeTierGate.message);
    }

    return {
      deviceId: licence.deviceId,
      isSandbox,
      limit,
      row,
    };
  }

  async function parseAndAuthMediaRequest(
    request: Request,
    maxBodyBytes: number,
    freeTierGate: { readonly errorCode: string; readonly message: string },
    nowMs: number,
  ): Promise<{
    readonly auth: {
      readonly deviceId: string;
      readonly isSandbox: boolean;
      readonly limit: number;
      readonly row: SubscriptionRow;
    };
    readonly body: Record<string, unknown>;
  }> {
    const authHeader = (request.headers.get("Authorization") ?? "").trim();
    const bearerMatch = /^Bearer\s+(\S+)$/iu.exec(authHeader);
    const headerToken = bearerMatch?.[1];
    if (headerToken) {
      const auth = await authenticatePaidMedia(
        headerToken,
        freeTierGate,
        nowMs,
      );
      const body = await readMediaBody(request, maxBodyBytes);
      return { auth, body };
    }
    const body = await readMediaBody(request, maxBodyBytes);
    const bodyToken = body["licence"] ?? body["freePass"];
    const auth = await authenticatePaidMedia(bodyToken, freeTierGate, nowMs);
    return { auth, body };
  }

  async function withMediaAccounting<T>(params: {
    readonly hourLimit: number;
    readonly limit: number;
    readonly nowMs: number;
    readonly rateBucket: "images" | "speech" | "transcriptions";
    readonly reserveMicroUsd: number;
    readonly row: SubscriptionRow;
    readonly runUpstream: () => Promise<{
      readonly actualCostMicroUsd: number;
      readonly result: T;
    }>;
  }): Promise<{ readonly costMicroUsd: number; readonly result: T }> {
    if (
      await options.isTooBusy?.(`media:${params.rateBucket}:${params.row.id}`)
    ) {
      throw new MediaRefusal(
        429,
        "rate_limited",
        "Too many requests. Try again in a moment.",
      );
    }

    const hourKey = Math.floor(params.nowMs / HOUR_MS);
    const rateSubjectHash = sha256(
      `media:${params.rateBucket}:${params.row.id}`,
    );
    const withinRate = await store.reserveMediaRateLimit({
      hourKey,
      maxRequests: params.hourLimit,
      subjectHash: rateSubjectHash,
    });
    if (!withinRate) {
      throw new MediaRefusal(
        429,
        "rate_limited",
        params.rateBucket === "images"
          ? "Hourly image generation limit reached (30 per hour). Try again later."
          : "Hourly natural voice limit reached. Try again later.",
        { resetsAt: (hourKey + 1) * HOUR_MS },
      );
    }

    const period = allowancePeriod(params.row, params.nowMs);
    const fiveHour = fiveHourWindow(params.nowMs);
    const week = weekWindow(params.nowMs);
    const reservationId = randomBytes(16).toString("hex");
    const reservation = await store.reservePlanSpending({
      amount: params.reserveMicroUsd,
      fiveHourKey: fiveHour.key,
      fiveHourLimit: params.limit,
      minAmount: params.reserveMicroUsd,
      monthlyLimit: params.limit,
      now: params.nowMs,
      period,
      reservationId,
      subscriptionId: params.row.id,
      ttlMs: RESERVATION_TTL_MS,
      weekKey: week.key,
      weekLimit: params.limit,
    });
    if (!reservation.ok) {
      await store
        .releaseMediaRateLimit({ hourKey, subjectHash: rateSubjectHash })
        .catch(() => undefined);
      throw new MediaRefusal(
        402,
        "allowance_exceeded",
        "Your monthly included AI allowance has been reached.",
        { resetsAt: period },
      );
    }

    let settled = false;
    const settleOnce = async (cost: number): Promise<void> => {
      if (settled) return;
      settled = true;
      await store.settleReservation({
        cost,
        fiveHourKey: fiveHour.key,
        now: now(),
        period,
        reservationId,
        source: "plan",
        subscriptionId: params.row.id,
        weekKey: week.key,
      });
    };

    try {
      const { actualCostMicroUsd, result } = await params.runUpstream();
      await settleOnce(actualCostMicroUsd);
      return { costMicroUsd: actualCostMicroUsd, result };
    } catch (error) {
      if (error instanceof MediaRefusal && error.keepReservedCost) {
        await settleOnce(params.reserveMicroUsd).catch(() => undefined);
      } else {
        await settleOnce(0).catch(() => undefined);
        await store
          .releaseMediaRateLimit({ hourKey, subjectHash: rateSubjectHash })
          .catch(() => undefined);
      }
      throw error;
    }
  }

  async function generateImage(request: Request): Promise<Response> {
    const nowMs = now();
    const { auth, body } = await parseAndAuthMediaRequest(
      request,
      MAX_IMAGE_REQUEST_BYTES,
      {
        errorCode: "image_generation_requires_paid_plan",
        message:
          "Image generation is included on Teyrin Plus, Pro, and Business plans.",
      },
      nowMs,
    );
    const parsed = parseImageGenerationRequest(body);
    const apiKey = resolveDeepInfraApiKey();
    if (!apiKey) {
      throw new MediaRefusal(
        503,
        "media_unconfigured",
        "Image generation is not configured on this deployment yet.",
      );
    }

    const { costMicroUsd, result } = await withMediaAccounting({
      hourLimit: IMAGE_HOURLY_RATE_LIMIT,
      limit: auth.limit,
      nowMs,
      rateBucket: "images",
      reserveMicroUsd: parsed.costMicroUsd,
      row: auth.row,
      runUpstream: async () => {
        const generated = await executeImageGeneration(
          parsed,
          {
            apiKey,
            ...(options.media?.imagesUrl
              ? { url: options.media.imagesUrl }
              : {}),
          },
          runFetch,
        );
        return {
          actualCostMicroUsd: parsed.costMicroUsd,
          result: generated,
        };
      },
    });

    return json(200, {
      height: result.height,
      id: result.id,
      imageBase64: result.imageBase64,
      mimeType: result.mimeType,
      model: result.model,
      ok: true,
      usage: { costMicroUsd },
      width: result.width,
    });
  }

  async function synthesizeSpeech(request: Request): Promise<Response> {
    const nowMs = now();
    const { auth, body } = await parseAndAuthMediaRequest(
      request,
      MAX_SPEECH_REQUEST_BYTES,
      {
        errorCode: "neural_voice_requires_paid_plan",
        message:
          "Natural voice is included with Teyrin Plus, Pro and Business.",
      },
      nowMs,
    );
    const parsed = parseSpeechRequest(body);
    const apiKey = resolveDeepInfraApiKey();
    if (!apiKey) {
      throw new MediaRefusal(
        503,
        "media_unconfigured",
        "Natural voice is not configured on this deployment yet.",
      );
    }

    const { costMicroUsd, result } = await withMediaAccounting({
      hourLimit: SPEECH_HOURLY_RATE_LIMIT,
      limit: auth.limit,
      nowMs,
      rateBucket: "speech",
      reserveMicroUsd: parsed.costMicroUsd,
      row: auth.row,
      runUpstream: async () => {
        const bytes = await executeSpeechSynthesis(
          parsed,
          {
            apiKey,
            ...(options.media?.speechUrl
              ? { url: options.media.speechUrl }
              : {}),
          },
          runFetch,
        );
        return {
          actualCostMicroUsd: parsed.costMicroUsd,
          result: bytes,
        };
      },
    });

    return new Response(new Uint8Array(result), {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": parsed.format === "wav" ? "audio/wav" : "audio/mpeg",
        "X-Content-Type-Options": "nosniff",
        "X-Teyrin-Cost-Micro-Usd": String(costMicroUsd),
      },
      status: 200,
    });
  }

  async function transcribeAudio(request: Request): Promise<Response> {
    const nowMs = now();
    const { auth, body } = await parseAndAuthMediaRequest(
      request,
      MAX_TRANSCRIPTION_REQUEST_BYTES,
      {
        errorCode: "neural_voice_requires_paid_plan",
        message:
          "Natural voice is included with Teyrin Plus, Pro and Business.",
      },
      nowMs,
    );
    const parsed = parseTranscriptionRequest(body);
    const apiKey = resolveDeepInfraApiKey();
    if (!apiKey) {
      throw new MediaRefusal(
        503,
        "media_unconfigured",
        "Audio transcription is not configured on this deployment yet.",
      );
    }

    const { costMicroUsd, result } = await withMediaAccounting({
      hourLimit: TRANSCRIPTION_HOURLY_RATE_LIMIT,
      limit: auth.limit,
      nowMs,
      rateBucket: "transcriptions",
      reserveMicroUsd: parsed.reserveMicroUsd,
      row: auth.row,
      runUpstream: async () => {
        const transcribed = await executeAudioTranscription(
          parsed,
          {
            apiKey,
            ...(options.media?.transcriptionsUrl
              ? { url: options.media.transcriptionsUrl }
              : {}),
          },
          runFetch,
        );
        return {
          actualCostMicroUsd: transcribed.costMicroUsd,
          result: transcribed,
        };
      },
    });

    return json(200, {
      ...(result.durationSeconds !== undefined
        ? { durationSeconds: result.durationSeconds }
        : {}),
      ...(result.language !== undefined ? { language: result.language } : {}),
      ok: true,
      text: result.text,
      usage: { costMicroUsd },
    });
  }

  const ACCOUNT_MISMATCH_MESSAGE =
    "This subscription belongs to another device or account. Sign in with your recovery key or enter a transfer code from your first device.";
  const RECLAIM_IN_PROGRESS_MESSAGE =
    "Another device is currently moving this plan. Please try again in a moment.";
  const RECLAIM_LIMIT_MESSAGE =
    "This plan has been moved too many times recently. Please try again later or use a transfer code from a linked device.";
  const TOO_MANY_TRANSFER_ATTEMPTS_MESSAGE =
    "Too many incorrect transfer codes. Wait 15 minutes before trying again.";

  function parseOptionalReclaimDevice(raw: unknown): boolean {
    if (raw === undefined || raw === null) return false;
    if (typeof raw !== "boolean") {
      throw new Refusal(400, "bad_request", "Invalid reclaimDevice.");
    }
    return raw;
  }

  function parseOptionalAccountToken(raw: unknown): string | undefined {
    if (raw === undefined || raw === null || raw === "") return undefined;
    if (typeof raw !== "string") {
      throw new Refusal(400, "bad_request", "Invalid appAccountToken.");
    }
    const clean = raw.trim().toLowerCase();
    if (clean.length === 0) return undefined;
    if (clean.length > 128) {
      throw new Refusal(400, "bad_request", "Invalid appAccountToken.");
    }
    return clean;
  }

  function parseOptionalAccountSecret(raw: unknown): string | undefined {
    if (raw === undefined || raw === null || raw === "") return undefined;
    if (typeof raw !== "string") {
      throw new Refusal(
        400,
        "bad_request",
        "Invalid accountSecret. Provide a secret of at least 16 characters.",
      );
    }
    const clean = raw.trim();
    if (clean.length === 0) return undefined;
    if (clean.length < 16 || clean.length > 256) {
      throw new Refusal(
        400,
        "bad_request",
        "Invalid accountSecret. Provide a secret of at least 16 characters.",
      );
    }
    return clean;
  }

  async function verifyStoreOwnership(input: {
    readonly existingAccountSecretHash?: string;
    readonly existingAppAccountToken?: string;
    readonly existingDeviceOwned: boolean;
    readonly hasAnyDevice: boolean;
    readonly nowMs: number;
    readonly preAuthorizedByTransfer?: boolean;
    readonly receiptAccountToken?: string;
    readonly reclaimDevice?: boolean;
    readonly recordedFailedTransferSubs?: Set<string>;
    readonly requestAccountSecret?: string;
    readonly requestAccountToken?: string;
    readonly requestTransferCode?: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly accountSecretHashToStore?: string;
    readonly appAccountTokenToStore?: string;
    readonly consumeTransferCodeHash?: string;
    readonly performReclaim?: boolean;
    readonly replaceAccountSecret?: boolean;
    readonly replaceAppAccountToken?: boolean;
  }> {
    const requestSecretHash = input.requestAccountSecret
      ? sha256(input.requestAccountSecret)
      : undefined;
    const hasTransferCodeAttempt = input.requestTransferCode !== undefined;
    const transferCodeHash =
      input.requestTransferCode && input.requestTransferCode.length > 0
        ? sha256(input.requestTransferCode)
        : undefined;

    const hasExistingOwner =
      Boolean(input.existingAccountSecretHash) || input.hasAnyDevice;

    // Already-registered device on this subscription restores/renews cleanly,
    // and updates account_secret_hash whenever it sends a valid accountSecret
    // (e.g. after Recovery Key creation or rotation on that known device).
    if (input.existingDeviceOwned) {
      const appToken =
        input.existingAppAccountToken ??
        input.receiptAccountToken ??
        input.requestAccountToken;
      return {
        ...(requestSecretHash
          ? {
              accountSecretHashToStore: requestSecretHash,
              replaceAccountSecret: true,
            }
          : {}),
        ...(appToken ? { appAccountTokenToStore: appToken } : {}),
      };
    }

    // First activation of a subscription (no bound secret and no devices yet).
    if (!hasExistingOwner) {
      if (
        input.receiptAccountToken &&
        input.requestAccountToken &&
        input.receiptAccountToken !== input.requestAccountToken
      ) {
        throw new Refusal(
          403,
          "account_mismatch",
          "This store receipt belongs to a different account.",
        );
      }
      const effectiveToken =
        input.receiptAccountToken ?? input.requestAccountToken;
      if (
        input.existingAppAccountToken &&
        effectiveToken !== undefined &&
        effectiveToken !== input.existingAppAccountToken
      ) {
        throw new Refusal(403, "account_mismatch", ACCOUNT_MISMATCH_MESSAGE);
      }
      const appToken = input.existingAppAccountToken ?? effectiveToken;
      return {
        ...(requestSecretHash
          ? { accountSecretHashToStore: requestSecretHash }
          : {}),
        ...(appToken ? { appAccountTokenToStore: appToken } : {}),
      };
    }

    // Explicit reinstall recovery ("Move my plan to this phone"):
    // removes all previous mobile devices so this does not add an extra phone
    // slot, subject to cryptographic store verification, active/unrevoked
    // status, and the rolling 3-per-30-days reclaim cap.
    if (input.reclaimDevice === true) {
      const appToken =
        input.requestAccountToken ??
        input.receiptAccountToken ??
        input.existingAppAccountToken;
      return {
        ...(requestSecretHash
          ? { accountSecretHashToStore: requestSecretHash }
          : {}),
        ...(appToken ? { appAccountTokenToStore: appToken } : {}),
        performReclaim: true,
        replaceAccountSecret: true,
        ...(input.requestAccountToken ? { replaceAppAccountToken: true } : {}),
      };
    }

    // Subsequent activation/restore from a DIFFERENT deviceId:
    // appAccountToken alone is NOT sufficient because it is plaintext in the JWS.
    const secretMatches = Boolean(
      input.existingAccountSecretHash &&
      input.requestAccountSecret &&
      timingSafeSha256Match(
        input.requestAccountSecret,
        input.existingAccountSecretHash,
      ),
    );
    if (secretMatches) {
      const appToken =
        input.existingAppAccountToken ??
        input.receiptAccountToken ??
        input.requestAccountToken;
      return {
        ...(appToken ? { appAccountTokenToStore: appToken } : {}),
      };
    }

    if (input.preAuthorizedByTransfer) {
      const appToken =
        input.existingAppAccountToken ??
        input.receiptAccountToken ??
        input.requestAccountToken;
      return {
        ...(!input.existingAccountSecretHash && requestSecretHash
          ? { accountSecretHashToStore: requestSecretHash }
          : {}),
        ...(appToken ? { appAccountTokenToStore: appToken } : {}),
      };
    }

    if (hasTransferCodeAttempt) {
      const recentFailures = await store.countRecentFailedStoreTransferAttempts(
        {
          now: input.nowMs,
          subscriptionId: input.subscriptionId,
          windowMs: STORE_TRANSFER_ATTEMPT_WINDOW_MS,
        },
      );
      if (recentFailures >= MAX_FAILED_STORE_TRANSFER_ATTEMPTS) {
        await store.invalidateStoreTransferCodes(
          input.subscriptionId,
          input.nowMs,
        );
        throw new Refusal(
          429,
          "too_many_transfer_attempts",
          TOO_MANY_TRANSFER_ATTEMPTS_MESSAGE,
        );
      }
      if (
        transferCodeHash &&
        (await store.hasValidStoreTransferCode({
          codeHash: transferCodeHash,
          now: input.nowMs,
          subscriptionId: input.subscriptionId,
        }))
      ) {
        const appToken =
          input.existingAppAccountToken ??
          input.receiptAccountToken ??
          input.requestAccountToken;
        return {
          ...(!input.existingAccountSecretHash && requestSecretHash
            ? { accountSecretHashToStore: requestSecretHash }
            : {}),
          ...(appToken ? { appAccountTokenToStore: appToken } : {}),
          consumeTransferCodeHash: transferCodeHash,
        };
      }
      if (!input.recordedFailedTransferSubs?.has(input.subscriptionId)) {
        input.recordedFailedTransferSubs?.add(input.subscriptionId);
        const newFailures = await store.recordFailedStoreTransferAttempt({
          now: input.nowMs,
          subscriptionId: input.subscriptionId,
          windowMs: STORE_TRANSFER_ATTEMPT_WINDOW_MS,
        });
        if (newFailures > MAX_FAILED_STORE_TRANSFER_ATTEMPTS) {
          await store.invalidateStoreTransferCodes(
            input.subscriptionId,
            input.nowMs,
          );
          throw new Refusal(
            429,
            "too_many_transfer_attempts",
            TOO_MANY_TRANSFER_ATTEMPTS_MESSAGE,
          );
        }
      }
    }

    throw new Refusal(403, "account_mismatch", ACCOUNT_MISMATCH_MESSAGE);
  }

  function appleCustomerId(tx: VerifiedAppleTransactionV1): string {
    return tx.environment === "sandbox"
      ? `apple_sandbox:${tx.originalTransactionId}`
      : `apple:${tx.originalTransactionId}`;
  }

  function appleTransactionEventMs(tx: VerifiedAppleTransactionV1): number {
    return tx.signedDate ?? tx.purchaseDate;
  }

  function isStaleAppleUpdate(
    existing: SubscriptionRow | null,
    tx: VerifiedAppleTransactionV1,
    nowMs: number,
  ): boolean {
    return Boolean(
      existing &&
      existing.status === "active" &&
      existing.paid_through > nowMs &&
      tx.expiresDate < existing.paid_through,
    );
  }

  async function applyVerifiedAppleTransaction(
    tx: VerifiedAppleTransactionV1,
    opts?: {
      readonly consumptionConsent?: boolean;
      readonly deviceId?: string;
      readonly onTransferConsumed?: (subscriptionId: string) => void;
      readonly preAuthorizedTransferSubs?: ReadonlySet<string>;
      readonly reclaimDevice?: boolean;
      readonly recordedFailedTransferSubs?: Set<string>;
      readonly requestAccountSecret?: string;
      readonly requestAccountToken?: string;
      readonly requestTransferCode?: string;
      readonly waitUntil?: WaitUntil;
    },
  ): Promise<{ readonly reclaimed: boolean; readonly row: SubscriptionRow }> {
    const nowMs = now();
    const externalId = appleStoreExternalId(
      tx.originalTransactionId,
      tx.environment,
    );
    const existingStore = await store.findStoreSubscription(
      "apple",
      externalId,
    );
    const existingSub = await store.byId(tx.subscriptionId);

    let accountSecretHashToStore: string | undefined;
    let boundAccountToken: string | undefined =
      existingStore?.appAccountToken ??
      tx.appAccountToken ??
      opts?.requestAccountToken;
    let consumeTransferCodeHash: string | undefined;
    let performReclaim = false;
    let replaceAccountSecret = false;
    let replaceAppAccountToken = false;

    if (opts?.deviceId) {
      const [existingDeviceOwned, hasAnyDevice, subSecretHash] =
        await Promise.all([
          store.hasDevice(tx.subscriptionId, opts.deviceId),
          store.hasAnyDevice(tx.subscriptionId),
          existingStore?.accountSecretHash
            ? Promise.resolve(existingStore.accountSecretHash)
            : store.findStoreAccountSecretHashBySubscription(tx.subscriptionId),
        ]);
      const ownership = await verifyStoreOwnership({
        ...(subSecretHash ? { existingAccountSecretHash: subSecretHash } : {}),
        ...(existingStore?.appAccountToken
          ? { existingAppAccountToken: existingStore.appAccountToken }
          : {}),
        existingDeviceOwned,
        hasAnyDevice,
        nowMs,
        ...(opts.preAuthorizedTransferSubs?.has(tx.subscriptionId)
          ? { preAuthorizedByTransfer: true }
          : {}),
        ...(tx.appAccountToken
          ? { receiptAccountToken: tx.appAccountToken }
          : {}),
        ...(opts.reclaimDevice ? { reclaimDevice: true } : {}),
        ...(opts.recordedFailedTransferSubs
          ? { recordedFailedTransferSubs: opts.recordedFailedTransferSubs }
          : {}),
        ...(opts.requestAccountSecret
          ? { requestAccountSecret: opts.requestAccountSecret }
          : {}),
        ...(opts.requestAccountToken
          ? { requestAccountToken: opts.requestAccountToken }
          : {}),
        ...(opts.requestTransferCode !== undefined
          ? { requestTransferCode: opts.requestTransferCode }
          : {}),
        subscriptionId: tx.subscriptionId,
      });
      accountSecretHashToStore = ownership.accountSecretHashToStore;
      boundAccountToken = ownership.appAccountTokenToStore;
      consumeTransferCodeHash = ownership.consumeTransferCodeHash;
      performReclaim = ownership.performReclaim === true;
      replaceAccountSecret = ownership.replaceAccountSecret === true;
      replaceAppAccountToken = ownership.replaceAppAccountToken === true;
    }

    const eventIso = new Date(appleTransactionEventMs(tx)).toISOString();
    if (tx.revocationDate !== undefined) {
      const isHistoricalRevocation = Boolean(
        existingSub &&
        existingSub.status === "active" &&
        existingSub.paid_through > nowMs &&
        tx.expiresDate > 0 &&
        tx.expiresDate < existingSub.paid_through &&
        (!existingStore?.latestTransactionId ||
          tx.transactionId !== existingStore.latestTransactionId),
      );
      if (isHistoricalRevocation) {
        await store.recordStoreRefundHistory({
          expiresDate: tx.expiresDate,
          externalId,
          id: `apple:${externalId}:${tx.transactionId}:tx_revoked`,
          reason: "apple_historical_revoked_transaction",
          recordedAt: nowMs,
          revoked: false,
          store: "apple",
          subscriptionId: tx.subscriptionId,
          transactionId: tx.transactionId,
        });
        throw new Refusal(
          410,
          "transaction_expired_or_historical",
          "This older App Store transaction was refunded, while your current subscription remains active.",
          undefined,
          {
            currentSubscriptionActive: true,
            finishTransaction: true,
            genuineExpired: true,
            historicalRefund: true,
            transactionId: tx.transactionId,
          },
        );
      }
      const wasAlreadyRevoked = await store.isSubscriptionRevoked(
        tx.subscriptionId,
        existingSub?.paid_through ?? tx.expiresDate,
        nowMs,
      );
      await store.revokeStoreSubscription({
        eventAt: eventIso,
        now: nowMs,
        reason: "apple_revoked",
        revokedThrough: Math.max(nowMs, tx.expiresDate),
        subscriptionId: tx.subscriptionId,
      });
      await store.recordStoreRefundHistory({
        ...(tx.expiresDate > 0 ? { expiresDate: tx.expiresDate } : {}),
        externalId,
        id: `apple:${externalId}:${tx.transactionId}:tx_revoked`,
        reason: "apple_revoked",
        recordedAt: nowMs,
        revoked: true,
        store: "apple",
        subscriptionId: tx.subscriptionId,
        transactionId: tx.transactionId,
      });
      if (!wasAlreadyRevoked && opts?.waitUntil) {
        await notifyOwner(
          {
            alert: {
              environment: tx.environment,
              event: "refunded",
              plan: existingSub?.plan ?? tx.plan,
              seats: existingSub?.seats ?? 1,
              store: "apple",
              timestamp: new Date(nowMs).toISOString(),
            },
            dedupKey: `apple:${tx.subscriptionId}:refunded:${tx.transactionId}`,
          },
          opts.waitUntil,
        );
      }
      throw new Refusal(
        403,
        "store_purchase_revoked",
        "This App Store subscription was refunded or revoked.",
      );
    }

    if (tx.expiresDate <= nowMs) {
      const currentSubscriptionActive = Boolean(
        existingSub &&
        existingSub.status === "active" &&
        existingSub.paid_through > nowMs,
      );
      throw new Refusal(
        410,
        "subscription_ended",
        "This App Store transaction has expired.",
        undefined,
        {
          ...(currentSubscriptionActive
            ? { currentSubscriptionActive: true }
            : {}),
          finishTransaction: true,
          genuineExpired: true,
          transactionId: tx.transactionId,
        },
      );
    }

    if (consumeTransferCodeHash) {
      const consumed = await store.consumeStoreTransferCode({
        codeHash: consumeTransferCodeHash,
        now: nowMs,
        subscriptionId: tx.subscriptionId,
      });
      if (!consumed) {
        throw new Refusal(403, "account_mismatch", ACCOUNT_MISMATCH_MESSAGE);
      }
      opts?.onTransferConsumed?.(tx.subscriptionId);
    }

    if (isStaleAppleUpdate(existingSub, tx, nowMs)) {
      let didReclaim = false;
      if (performReclaim && opts?.deviceId) {
        if (
          await store.isSubscriptionRevoked(
            existingSub!.id,
            existingSub!.paid_through,
            nowMs,
          )
        ) {
          throw new Refusal(
            403,
            "store_purchase_revoked",
            "This App Store subscription was refunded or revoked.",
          );
        }
        const reclaimResult = await store.reclaimMobileDevice({
          ...(accountSecretHashToStore
            ? { accountSecretHash: accountSecretHashToStore }
            : {}),
          ...(boundAccountToken ? { appAccountToken: boundAccountToken } : {}),
          maxReclaims: MAX_STORE_RECLAIMS_PER_WINDOW,
          newDeviceId: opts.deviceId,
          now: nowMs,
          ...(replaceAppAccountToken ? { replaceAppAccountToken: true } : {}),
          subscriptionId: tx.subscriptionId,
          windowMs: STORE_RECLAIM_WINDOW_MS,
        });
        if (reclaimResult === "limit_reached") {
          throw new Refusal(
            429,
            "reclaim_limit_reached",
            RECLAIM_LIMIT_MESSAGE,
          );
        }
        if (reclaimResult === "in_progress") {
          throw new Refusal(
            409,
            "reclaim_in_progress",
            RECLAIM_IN_PROGRESS_MESSAGE,
          );
        }
        didReclaim = true;
      }
      if (
        !didReclaim &&
        (accountSecretHashToStore ||
          replaceAccountSecret ||
          replaceAppAccountToken) &&
        existingStore
      ) {
        await store.upsertStoreSubscription({
          ...(accountSecretHashToStore
            ? { accountSecretHash: accountSecretHashToStore }
            : {}),
          ...(boundAccountToken ? { appAccountToken: boundAccountToken } : {}),
          environment: tx.environment,
          externalId,
          now: nowMs,
          productId: existingStore.productId,
          ...(replaceAccountSecret ? { replaceAccountSecret: true } : {}),
          ...(replaceAppAccountToken ? { replaceAppAccountToken: true } : {}),
          store: "apple",
          subscriptionId: tx.subscriptionId,
        });
      }
      return { reclaimed: didReclaim, row: existingSub! };
    }

    await store.apply(
      {
        customerId: appleCustomerId(tx),
        eventAt: eventIso,
        id: tx.subscriptionId,
        paidThrough: tx.expiresDate,
        plan: tx.plan,
        priceId: tx.productId,
        seats: 1,
        status: "active",
      },
      {
        allowanceMicroUsd: mobileStoreAllowance(tx.plan, tx.environment),
        now: nowMs,
      },
    );
    const row = await store.byId(tx.subscriptionId);
    if (!row) {
      throw new Refusal(
        403,
        "store_purchase_revoked",
        "This App Store subscription is no longer active.",
      );
    }
    let didReclaim = false;
    if (performReclaim && opts?.deviceId) {
      if (await store.isSubscriptionRevoked(row.id, row.paid_through, nowMs)) {
        throw new Refusal(
          403,
          "store_purchase_revoked",
          "This App Store subscription was refunded or revoked.",
        );
      }
      requireCurrent(row);
      const reclaimResult = await store.reclaimMobileDevice({
        ...(accountSecretHashToStore
          ? { accountSecretHash: accountSecretHashToStore }
          : {}),
        ...(boundAccountToken ? { appAccountToken: boundAccountToken } : {}),
        maxReclaims: MAX_STORE_RECLAIMS_PER_WINDOW,
        newDeviceId: opts.deviceId,
        now: nowMs,
        ...(replaceAppAccountToken ? { replaceAppAccountToken: true } : {}),
        subscriptionId: tx.subscriptionId,
        windowMs: STORE_RECLAIM_WINDOW_MS,
      });
      if (reclaimResult === "limit_reached") {
        throw new Refusal(429, "reclaim_limit_reached", RECLAIM_LIMIT_MESSAGE);
      }
      if (reclaimResult === "in_progress") {
        throw new Refusal(
          409,
          "reclaim_in_progress",
          RECLAIM_IN_PROGRESS_MESSAGE,
        );
      }
      didReclaim = true;
    }
    await store.upsertStoreSubscription({
      ...(!didReclaim || !existingStore
        ? accountSecretHashToStore
          ? { accountSecretHash: accountSecretHashToStore }
          : {}
        : {}),
      ...(!didReclaim || !existingStore
        ? boundAccountToken
          ? { appAccountToken: boundAccountToken }
          : {}
        : {}),
      ...(opts?.consumptionConsent !== undefined
        ? { consumptionConsent: opts.consumptionConsent }
        : {}),
      environment: tx.environment,
      externalId,
      latestTransactionId: tx.transactionId,
      now: nowMs,
      productId: tx.productId,
      ...(!didReclaim && replaceAccountSecret
        ? { replaceAccountSecret: true }
        : {}),
      ...(!didReclaim && replaceAppAccountToken
        ? { replaceAppAccountToken: true }
        : {}),
      store: "apple",
      subscriptionId: tx.subscriptionId,
    });
    if (opts?.waitUntil) {
      await notifyOwner(
        determineSubscriptionAlert(
          existingSub,
          row,
          "apple",
          tx.environment,
          nowMs,
        ),
        opts.waitUntil,
      );
    }
    return { reclaimed: didReclaim, row };
  }

  async function applyVerifiedGoogleSubscription(
    sub: VerifiedGoogleSubscriptionV1,
    purchaseToken: string,
    opts?: {
      readonly deviceId?: string;
      readonly googleNotificationType?: number;
      readonly ignoreIfRetired?: boolean;
      readonly onTransferConsumed?: (subscriptionId: string) => void;
      readonly preAuthorizedTransferSubs?: ReadonlySet<string>;
      readonly reclaimDevice?: boolean;
      readonly recordedFailedTransferSubs?: Set<string>;
      readonly requestAccountSecret?: string;
      readonly requestAccountToken?: string;
      readonly requestTransferCode?: string;
      readonly waitUntil?: WaitUntil;
    },
  ): Promise<{
    readonly alert?: OwnerAlertDispatch;
    readonly existingSub: SubscriptionRow | null;
    readonly reclaimed: boolean;
    readonly row: SubscriptionRow;
  } | null> {
    const nowMs = now();
    const existingCurrent = await store.findStoreSubscription(
      "google",
      sub.externalId,
    );
    if (existingCurrent?.retiredAt !== undefined) {
      if (opts?.ignoreIfRetired) return null;
      throw new Refusal(
        409,
        "store_token_retired",
        "This Google Play purchase token was replaced by a newer plan change.",
      );
    }

    const existingLinked = sub.linkedExternalId
      ? await store.findStoreSubscription("google", sub.linkedExternalId)
      : null;
    let canonicalSubscriptionId =
      existingCurrent?.subscriptionId ?? existingLinked?.subscriptionId;
    if (!canonicalSubscriptionId && sub.linkedPurchaseToken) {
      const legacyLinkedSubId = googleSubscriptionId(sub.linkedPurchaseToken);
      if (await store.byId(legacyLinkedSubId)) {
        canonicalSubscriptionId = legacyLinkedSubId;
      }
    }
    canonicalSubscriptionId ??= sub.subscriptionId;

    const existingAccountBound =
      existingCurrent?.appAccountToken ?? existingLinked?.appAccountToken;
    const existingAccountSecretHash =
      existingCurrent?.accountSecretHash ??
      existingLinked?.accountSecretHash ??
      (await store.findStoreAccountSecretHashBySubscription(
        canonicalSubscriptionId,
      ));

    let accountSecretHashToStore: string | undefined =
      existingAccountSecretHash;
    let boundAccountToken: string | undefined =
      existingAccountBound ?? sub.appAccountToken ?? opts?.requestAccountToken;
    let consumeTransferCodeHash: string | undefined;
    let performReclaim = false;
    let replaceAccountSecret = false;
    let replaceAppAccountToken = false;

    if (opts?.deviceId) {
      const [existingDeviceOwned, hasAnyDevice] = await Promise.all([
        store.hasDevice(canonicalSubscriptionId, opts.deviceId),
        store.hasAnyDevice(canonicalSubscriptionId),
      ]);
      const ownership = await verifyStoreOwnership({
        ...(existingAccountSecretHash ? { existingAccountSecretHash } : {}),
        ...(existingAccountBound
          ? { existingAppAccountToken: existingAccountBound }
          : {}),
        existingDeviceOwned,
        hasAnyDevice,
        nowMs,
        ...(opts.preAuthorizedTransferSubs?.has(canonicalSubscriptionId)
          ? { preAuthorizedByTransfer: true }
          : {}),
        ...(sub.appAccountToken
          ? { receiptAccountToken: sub.appAccountToken }
          : {}),
        ...(opts.reclaimDevice ? { reclaimDevice: true } : {}),
        ...(opts.recordedFailedTransferSubs
          ? { recordedFailedTransferSubs: opts.recordedFailedTransferSubs }
          : {}),
        ...(opts.requestAccountSecret
          ? { requestAccountSecret: opts.requestAccountSecret }
          : {}),
        ...(opts.requestAccountToken
          ? { requestAccountToken: opts.requestAccountToken }
          : {}),
        ...(opts.requestTransferCode !== undefined
          ? { requestTransferCode: opts.requestTransferCode }
          : {}),
        subscriptionId: canonicalSubscriptionId,
      });
      replaceAccountSecret = ownership.replaceAccountSecret === true;
      replaceAppAccountToken = ownership.replaceAppAccountToken === true;
      accountSecretHashToStore = replaceAccountSecret
        ? ownership.accountSecretHashToStore
        : (ownership.accountSecretHashToStore ?? existingAccountSecretHash);
      boundAccountToken = ownership.appAccountTokenToStore;
      consumeTransferCodeHash = ownership.consumeTransferCodeHash;
      performReclaim = ownership.performReclaim === true;
    }

    if (
      consumeTransferCodeHash &&
      (sub.status === "active" || sub.status === "past_due")
    ) {
      const consumed = await store.consumeStoreTransferCode({
        codeHash: consumeTransferCodeHash,
        now: nowMs,
        subscriptionId: canonicalSubscriptionId,
      });
      if (!consumed) {
        throw new Refusal(403, "account_mismatch", ACCOUNT_MISMATCH_MESSAGE);
      }
      opts?.onTransferConsumed?.(canonicalSubscriptionId);
    }

    const existingSub = await store.byId(canonicalSubscriptionId);
    const customerId =
      existingSub?.customer_id ??
      `google:${sub.linkedExternalId ?? sub.externalId}`;
    await store.apply(
      {
        customerId,
        eventAt: new Date(nowMs).toISOString(),
        id: canonicalSubscriptionId,
        paidThrough: sub.expiryTimeMs,
        plan: sub.plan,
        priceId: sub.productId,
        seats: 1,
        status: sub.status,
      },
      {
        allowanceMicroUsd: mobileStoreAllowance(sub.plan, sub.environment),
        now: nowMs,
      },
    );
    const row = await store.byId(canonicalSubscriptionId);
    if (!row) {
      throw new Refusal(
        403,
        "store_purchase_revoked",
        "This Google Play subscription is no longer active.",
      );
    }
    let didReclaim = false;
    if (performReclaim && opts?.deviceId) {
      if (await store.isSubscriptionRevoked(row.id, row.paid_through, nowMs)) {
        throw new Refusal(
          403,
          "store_purchase_revoked",
          "This Google Play subscription was refunded or revoked.",
        );
      }
      requireCurrent(row);
      const reclaimResult = await store.reclaimMobileDevice({
        ...(accountSecretHashToStore
          ? { accountSecretHash: accountSecretHashToStore }
          : {}),
        ...(boundAccountToken ? { appAccountToken: boundAccountToken } : {}),
        maxReclaims: MAX_STORE_RECLAIMS_PER_WINDOW,
        newDeviceId: opts.deviceId,
        now: nowMs,
        ...(replaceAppAccountToken ? { replaceAppAccountToken: true } : {}),
        subscriptionId: canonicalSubscriptionId,
        windowMs: STORE_RECLAIM_WINDOW_MS,
      });
      if (reclaimResult === "limit_reached") {
        throw new Refusal(429, "reclaim_limit_reached", RECLAIM_LIMIT_MESSAGE);
      }
      if (reclaimResult === "in_progress") {
        throw new Refusal(
          409,
          "reclaim_in_progress",
          RECLAIM_IN_PROGRESS_MESSAGE,
        );
      }
      didReclaim = true;
    }
    const preservePostReclaim = didReclaim && Boolean(existingCurrent);
    await store.upsertStoreSubscription({
      ...(!preservePostReclaim && accountSecretHashToStore
        ? { accountSecretHash: accountSecretHashToStore }
        : {}),
      ...(!preservePostReclaim && boundAccountToken
        ? { appAccountToken: boundAccountToken }
        : {}),
      environment: sub.environment,
      externalId: sub.externalId,
      ...(sub.orderId ? { latestTransactionId: sub.orderId } : {}),
      now: nowMs,
      productId: sub.productId,
      purchaseToken,
      ...(!didReclaim && replaceAccountSecret
        ? { replaceAccountSecret: true }
        : {}),
      ...(!didReclaim && replaceAppAccountToken
        ? { replaceAppAccountToken: true }
        : {}),
      store: "google",
      subscriptionId: canonicalSubscriptionId,
    });
    if (sub.linkedExternalId && sub.linkedExternalId !== sub.externalId) {
      await store.retireStoreSubscriptionToken({
        ...(!didReclaim && accountSecretHashToStore
          ? { accountSecretHash: accountSecretHashToStore }
          : {}),
        ...(!didReclaim && boundAccountToken
          ? { appAccountToken: boundAccountToken }
          : {}),
        environment: sub.environment,
        now: nowMs,
        oldExternalId: sub.linkedExternalId,
        productId: existingLinked?.productId ?? sub.productId,
        ...(!didReclaim && replaceAccountSecret
          ? { replaceAccountSecret: true }
          : {}),
        ...(!didReclaim && replaceAppAccountToken
          ? { replaceAppAccountToken: true }
          : {}),
        replacedByExternalId: sub.externalId,
        store: "google",
        subscriptionId: canonicalSubscriptionId,
      });
    }
    if (
      sub.subscriptionState === "SUBSCRIPTION_STATE_ACTIVE" &&
      opts?.googleNotificationType !== 3 &&
      opts?.googleNotificationType !== 10 &&
      opts?.googleNotificationType !== 12 &&
      opts?.googleNotificationType !== 13
    ) {
      await clearCanceledAlertDedup("google", canonicalSubscriptionId, [
        sub.expiryTimeMs,
        existingSub?.paid_through,
        row.paid_through,
      ]);
    }
    const alert = determineSubscriptionAlert(
      existingSub,
      row,
      "google",
      sub.environment,
      nowMs,
      { periodEnd: sub.expiryTimeMs },
    );
    if (opts?.waitUntil) {
      await notifyOwner(alert, opts.waitUntil);
    }
    return {
      ...(alert ? { alert } : {}),
      existingSub,
      reclaimed: didReclaim,
      row,
    };
  }

  async function issueMobileStoreLicence(
    row: SubscriptionRow,
    deviceId: string,
    productId: string,
    storeName: "apple" | "google",
    environment: "production" | "sandbox",
    opts?: { readonly reclaimed?: boolean },
  ): Promise<Response> {
    requireCurrent(row);
    if (opts?.reclaimed) {
      if (!(await store.hasDevice(row.id, deviceId))) {
        throw new Refusal(
          409,
          "device_reclaimed",
          "This plan was just moved to another device. Try again if you want to move it here.",
        );
      }
    } else {
      const added = await store.addDevice({
        deviceId,
        deviceKind: "mobile",
        limit: mobileDeviceLimit(row),
        now: now(),
        subscriptionId: row.id,
      });
      if (!added) throw tooManyComputers("mobile");
    }
    const issuedAt = now();
    const isSandbox =
      environment === "sandbox" || isSandboxStoreSubscription(row);
    const maxLifetime = isSandbox
      ? SANDBOX_LICENCE_LIFETIME_MS
      : RENEW_WITHIN_MS;
    const graceWindow =
      isSandbox && row.status !== "past_due" ? 0 : LATE_PAYMENT_MS;
    const expiresAt = Math.min(
      issuedAt + maxLifetime,
      row.paid_through + graceWindow,
    );
    const licence = signLicence(
      {
        deviceId,
        expiresAt,
        issuedAt,
        paidThrough: row.paid_through,
        plan: row.plan,
        seats: row.seats,
        subscriptionId: row.id,
        v: 1,
      },
      options.licencePrivateKey,
    );
    return json(200, {
      licence,
      subscription: {
        environment,
        id: row.id,
        paidThrough: row.paid_through,
        plan: row.plan,
        productId,
        seats: row.seats,
        status: row.status,
        store: storeName,
      },
    });
  }

  async function updateAppleConsumptionConsent(
    request: Request,
  ): Promise<Response> {
    const body = await readBody(request);
    const authBearer = /^Bearer (\S+)$/u.exec(
      request.headers.get("Authorization") ?? "",
    )?.[1];
    const { row } = await fromLicence(body["licence"] ?? authBearer);
    if (typeof body["consumptionConsent"] !== "boolean") {
      throw new Refusal(
        400,
        "bad_request",
        "Provide consumptionConsent as a boolean.",
      );
    }
    const consumptionConsent = body["consumptionConsent"];
    const updated = await store.updateStoreConsumptionConsent({
      consumptionConsent,
      now: now(),
      store: "apple",
      subscriptionId: row.id,
    });
    if (!updated) {
      throw new Refusal(
        404,
        "store_subscription_not_found",
        "No Apple App Store subscription was found for this licence.",
      );
    }
    return json(200, { consumptionConsent, ok: true });
  }

  async function issueStoreDeviceTransferCode(
    request: Request,
  ): Promise<Response> {
    const authHeader = (request.headers.get("Authorization") ?? "").trim();
    const bearerToken = /^Bearer\s+(\S+)$/iu.exec(authHeader)?.[1];
    let bodyToken: unknown;
    if (!bearerToken) {
      const body = await readBody(request);
      bodyToken = body["licence"];
    } else {
      const text = await readText(request, MAX_REQUEST_BYTES);
      if (text.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            !Array.isArray(parsed)
          ) {
            bodyToken = (parsed as Record<string, unknown>)["licence"];
          } else {
            throw new Refusal(400, "bad_request", "The request is not valid.");
          }
        } catch (error) {
          if (error instanceof Refusal) throw error;
          throw new Refusal(400, "bad_request", "The request is not valid.");
        }
      }
    }
    const { deviceId, row } = await fromLicence(bearerToken ?? bodyToken);
    const nowMs = now();
    if (await store.isSubscriptionRevoked(row.id, row.paid_through, nowMs)) {
      throw new Refusal(
        410,
        "subscription_ended",
        "This subscription has been revoked.",
      );
    }
    requireCurrent(row);
    const kind = await store.deviceKind(row.id, deviceId);
    const limit =
      kind === "mobile" ? mobileDeviceLimit(row) : computerLimit(row);
    if (!(await store.isWithinLimit(row.id, deviceId, limit))) {
      throw tooManyComputers(kind);
    }
    const transferCode = newStoreTransferCode();
    const expiresAt = nowMs + STORE_TRANSFER_CODE_LIFETIME_MS;
    await store.saveStoreTransferCode({
      codeHash: sha256(transferCode),
      createdByDeviceId: deviceId,
      expiresAt,
      now: nowMs,
      subscriptionId: row.id,
    });
    return json(200, { expiresAt, ok: true, transferCode });
  }

  async function internalSubscriptionStatus(
    request: Request,
    rawSubscriptionId: string,
  ): Promise<Response> {
    const expectedSecret = options.internalSyncSecret?.trim();
    if (!expectedSecret) {
      throw new Refusal(404, "not_found", "Not found.");
    }
    const authHeader = (request.headers.get("Authorization") ?? "").trim();
    const bearerToken = /^Bearer\s+(\S+)$/iu.exec(authHeader)?.[1];
    if (!bearerToken || !timingSafeEqualStrings(bearerToken, expectedSecret)) {
      throw new Refusal(401, "unauthorized", "Internal authorization failed.");
    }
    let subscriptionId: string;
    try {
      subscriptionId = decodeURIComponent(rawSubscriptionId).trim();
    } catch {
      throw new Refusal(400, "bad_request", "Invalid subscriptionId.");
    }
    if (!subscriptionId || subscriptionId.length > 128) {
      throw new Refusal(400, "bad_request", "Invalid subscriptionId.");
    }

    const nowMs = now();
    const row = await store.byId(subscriptionId);
    if (!row) {
      const revoked = await store.isSubscriptionRevoked(
        subscriptionId,
        0,
        nowMs,
      );
      return json(404, {
        active: false,
        error: {
          code: "subscription_not_found",
          message: "Subscription not found.",
        },
        inGrace: false,
        paidThrough: 0,
        plan: null,
        revoked,
        status: "not_found",
        subscriptionId,
      });
    }

    const revoked = await store.isSubscriptionRevoked(
      row.id,
      row.paid_through,
      nowMs,
    );
    const isGraceEligibleStatus =
      row.status === "active" ||
      row.status === "past_due" ||
      row.status === "trialing";
    const active =
      !revoked &&
      isGraceEligibleStatus &&
      row.paid_through + LATE_PAYMENT_MS > nowMs;
    const inGrace =
      active && (row.status === "past_due" || row.paid_through <= nowMs);

    return json(200, {
      active,
      inGrace,
      paidThrough: row.paid_through,
      plan: row.plan,
      revoked,
      status: row.status,
      subscriptionId: row.id,
    });
  }

  async function internalStats(request: Request): Promise<Response> {
    const allowedSecrets = [
      options.adminStatsSecret?.trim(),
      options.internalSyncSecret?.trim(),
    ].filter((secret): secret is string => Boolean(secret));
    if (allowedSecrets.length === 0) {
      throw new Refusal(404, "not_found", "Not found.");
    }
    const authHeader = (request.headers.get("Authorization") ?? "").trim();
    const bearerToken = /^Bearer\s+(\S+)$/iu.exec(authHeader)?.[1];
    let matched = false;
    if (bearerToken) {
      for (const expectedSecret of allowedSecrets) {
        if (timingSafeEqualStrings(bearerToken, expectedSecret)) {
          matched = true;
        }
      }
    }
    if (!matched) {
      throw new Refusal(401, "unauthorized", "Internal authorization failed.");
    }
    const stats: InternalBillingStatsV1 = await store.internalStats({
      latePaymentMs: LATE_PAYMENT_MS,
      nowMs: now(),
    });
    return json(200, stats);
  }

  async function verifyAppleStorePurchaseBody(
    body: Record<string, unknown>,
    waitUntil: WaitUntil,
    opts?: { readonly forcedReclaim?: boolean },
  ): Promise<Response> {
    const signedTransactionInfo =
      typeof body["signedTransactionInfo"] === "string"
        ? body["signedTransactionInfo"].trim()
        : "";
    const deviceId = body["deviceId"];
    const consumptionConsent =
      typeof body["consumptionConsent"] === "boolean"
        ? body["consumptionConsent"]
        : undefined;
    const requestAccountToken = parseOptionalAccountToken(
      body["appAccountToken"],
    );
    const requestAccountSecret = parseOptionalAccountSecret(
      body["accountSecret"],
    );
    const requestTransferCode = normaliseStoreTransferCode(
      body["transferCode"],
    );
    const reclaimDevice =
      opts?.forcedReclaim === true ||
      parseOptionalReclaimDevice(body["reclaimDevice"]);
    if (!signedTransactionInfo || !isDeviceId(deviceId)) {
      throw new Refusal(
        400,
        "bad_request",
        "Provide a valid signedTransactionInfo and deviceId.",
      );
    }
    const appleConfig = {
      allowSandbox: options.mobileStores?.apple?.allowSandbox ?? true,
      ...(options.mobileStores?.apple ?? {}),
    };
    let tx: VerifiedAppleTransactionV1;
    try {
      tx = verifyAppleTransactionJws(signedTransactionInfo, appleConfig, now());
    } catch (error) {
      throw new Refusal(
        400,
        "invalid_apple_transaction",
        error instanceof Error
          ? error.message
          : "App Store transaction verification failed.",
      );
    }
    const { reclaimed, row } = await applyVerifiedAppleTransaction(tx, {
      ...(consumptionConsent !== undefined ? { consumptionConsent } : {}),
      deviceId,
      ...(reclaimDevice ? { reclaimDevice: true } : {}),
      ...(requestAccountSecret ? { requestAccountSecret } : {}),
      ...(requestAccountToken ? { requestAccountToken } : {}),
      ...(requestTransferCode !== undefined ? { requestTransferCode } : {}),
      waitUntil,
    });
    return issueMobileStoreLicence(
      row,
      deviceId,
      tx.productId,
      "apple",
      tx.environment,
      { reclaimed },
    );
  }

  async function verifyAppleStorePurchase(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    return verifyAppleStorePurchaseBody(body, waitUntil);
  }

  async function verifyGoogleStorePurchaseBody(
    body: Record<string, unknown>,
    waitUntil: WaitUntil,
    opts?: { readonly forcedReclaim?: boolean },
  ): Promise<Response> {
    const purchaseToken =
      typeof body["purchaseToken"] === "string"
        ? body["purchaseToken"].trim()
        : "";
    const productId =
      typeof body["productId"] === "string"
        ? body["productId"].trim()
        : undefined;
    const deviceId = body["deviceId"];
    const requestAccountToken = parseOptionalAccountToken(
      body["appAccountToken"],
    );
    const requestAccountSecret = parseOptionalAccountSecret(
      body["accountSecret"],
    );
    const requestTransferCode = normaliseStoreTransferCode(
      body["transferCode"],
    );
    const reclaimDevice =
      opts?.forcedReclaim === true ||
      parseOptionalReclaimDevice(body["reclaimDevice"]);
    if (!purchaseToken || !isDeviceId(deviceId)) {
      throw new Refusal(
        400,
        "bad_request",
        "Provide a valid purchaseToken and deviceId.",
      );
    }
    const googleConfig = options.mobileStores?.google;
    if (
      !googleConfig?.serviceAccountEmail ||
      !googleConfig?.serviceAccountPrivateKeyPem
    ) {
      throw new Refusal(
        503,
        "google_play_unconfigured",
        "Google Play Billing verification is not configured on this deployment yet.",
      );
    }
    let verified: VerifiedGoogleSubscriptionV1;
    try {
      verified = await verifyGooglePlaySubscription({
        allowSandbox: googleConfig.allowSandbox ?? options.testMode,
        config: googleConfig,
        ...(productId ? { expectedProductId: productId } : {}),
        fetcher: options.fetcher ?? fetch,
        nowMs: now(),
        purchaseToken,
      });
    } catch (error) {
      throw new Refusal(
        400,
        "invalid_google_purchase",
        error instanceof Error
          ? error.message
          : "Google Play subscription verification failed.",
      );
    }
    const applied = await applyVerifiedGoogleSubscription(
      verified,
      purchaseToken,
      {
        deviceId,
        ...(reclaimDevice ? { reclaimDevice: true } : {}),
        ...(requestAccountSecret ? { requestAccountSecret } : {}),
        ...(requestAccountToken ? { requestAccountToken } : {}),
        ...(requestTransferCode !== undefined ? { requestTransferCode } : {}),
        waitUntil,
      },
    );
    if (!applied) {
      throw new Refusal(
        409,
        "store_token_retired",
        "This Google Play purchase token was replaced by a newer plan change.",
      );
    }
    return issueMobileStoreLicence(
      applied.row,
      deviceId,
      verified.productId,
      "google",
      verified.environment,
      { reclaimed: applied.reclaimed },
    );
  }

  async function verifyGoogleStorePurchase(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    return verifyGoogleStorePurchaseBody(body, waitUntil);
  }

  async function restoreMobileStorePurchasesBody(
    body: Record<string, unknown>,
    waitUntil: WaitUntil,
    forcedStore?: "apple" | "google",
    opts?: { readonly forcedReclaim?: boolean },
  ): Promise<Response> {
    const storeName = forcedStore ?? body["store"];
    const deviceId = body["deviceId"];
    const requestAccountToken = parseOptionalAccountToken(
      body["appAccountToken"],
    );
    const requestAccountSecret = parseOptionalAccountSecret(
      body["accountSecret"],
    );
    const requestTransferCode = normaliseStoreTransferCode(
      body["transferCode"],
    );
    const reclaimDevice =
      opts?.forcedReclaim === true ||
      parseOptionalReclaimDevice(body["reclaimDevice"]);
    if (
      (storeName !== "apple" && storeName !== "google") ||
      !isDeviceId(deviceId)
    ) {
      throw new Refusal(
        400,
        "bad_request",
        "Provide a valid store ('apple' or 'google') and deviceId.",
      );
    }
    const nowMs = now();
    let best:
      | {
          readonly environment: "production" | "sandbox";
          readonly productId: string;
          readonly reclaimed: boolean;
          readonly row: SubscriptionRow;
        }
      | undefined;
    let sawAccountMismatch = false;
    let reclaimInProgressError: Refusal | undefined;
    let reclaimLimitError: Refusal | undefined;
    let transferRateLimitError: Refusal | undefined;
    const transferAuthorizedSubs = new Set<string>();
    const recordedFailedTransferSubs = new Set<string>();

    if (storeName === "apple") {
      const signed = Array.isArray(body["signedTransactions"])
        ? body["signedTransactions"]
            .filter(
              (s): s is string => typeof s === "string" && s.trim().length > 0,
            )
            .slice(0, 10)
        : [];
      if (signed.length === 0) {
        throw new Refusal(
          404,
          "no_active_store_subscription",
          "No active App Store subscriptions were found to restore.",
        );
      }
      const consumptionConsent =
        typeof body["consumptionConsent"] === "boolean"
          ? body["consumptionConsent"]
          : undefined;
      const appleConfig = {
        allowSandbox: options.mobileStores?.apple?.allowSandbox ?? true,
        ...(options.mobileStores?.apple ?? {}),
      };
      for (const jws of signed) {
        try {
          const tx = verifyAppleTransactionJws(jws, appleConfig, nowMs);
          if (tx.revocationDate !== undefined || tx.expiresDate <= nowMs) {
            continue;
          }
          const { reclaimed, row } = await applyVerifiedAppleTransaction(tx, {
            ...(consumptionConsent !== undefined ? { consumptionConsent } : {}),
            deviceId,
            onTransferConsumed: (subId) => {
              transferAuthorizedSubs.add(subId);
            },
            preAuthorizedTransferSubs: transferAuthorizedSubs,
            ...(reclaimDevice ? { reclaimDevice: true } : {}),
            recordedFailedTransferSubs,
            ...(requestAccountSecret ? { requestAccountSecret } : {}),
            ...(requestAccountToken ? { requestAccountToken } : {}),
            ...(requestTransferCode !== undefined
              ? { requestTransferCode }
              : {}),
            waitUntil,
          });
          if (hasEnded(row)) continue;
          if (
            !best ||
            planRank(row.plan) > planRank(best.row.plan) ||
            (planRank(row.plan) === planRank(best.row.plan) &&
              row.paid_through > best.row.paid_through)
          ) {
            best = {
              environment: tx.environment,
              productId: tx.productId,
              reclaimed,
              row,
            };
          }
        } catch (error) {
          if (error instanceof Refusal) {
            if (error.code === "reclaim_limit_reached") {
              reclaimLimitError = error;
            } else if (error.code === "reclaim_in_progress") {
              reclaimInProgressError = error;
            } else if (error.code === "too_many_transfer_attempts") {
              transferRateLimitError = error;
            } else if (error.code === "account_mismatch") {
              sawAccountMismatch = true;
            }
          }
          // Skip invalid/expired historical transactions while checking others
        }
      }
    } else {
      const googleConfig = options.mobileStores?.google;
      if (
        !googleConfig?.serviceAccountEmail ||
        !googleConfig?.serviceAccountPrivateKeyPem
      ) {
        throw new Refusal(
          503,
          "google_play_unconfigured",
          "Google Play Billing verification is not configured on this deployment yet.",
        );
      }
      const purchases = Array.isArray(body["purchases"])
        ? body["purchases"].slice(0, 10)
        : [];
      if (purchases.length === 0) {
        throw new Refusal(
          404,
          "no_active_store_subscription",
          "No active Google Play subscriptions were found to restore.",
        );
      }
      for (const rawItem of purchases) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const item = rawItem as Record<string, unknown>;
        const purchaseToken =
          typeof item["purchaseToken"] === "string"
            ? item["purchaseToken"].trim()
            : "";
        const productId =
          typeof item["productId"] === "string"
            ? item["productId"].trim()
            : undefined;
        if (!purchaseToken) continue;
        try {
          const verified = await verifyGooglePlaySubscription({
            allowSandbox: googleConfig.allowSandbox ?? options.testMode,
            config: googleConfig,
            ...(productId ? { expectedProductId: productId } : {}),
            fetcher: options.fetcher ?? fetch,
            nowMs,
            purchaseToken,
          });
          const applied = await applyVerifiedGoogleSubscription(
            verified,
            purchaseToken,
            {
              deviceId,
              ignoreIfRetired: true,
              onTransferConsumed: (subId) => {
                transferAuthorizedSubs.add(subId);
              },
              preAuthorizedTransferSubs: transferAuthorizedSubs,
              ...(reclaimDevice ? { reclaimDevice: true } : {}),
              recordedFailedTransferSubs,
              ...(requestAccountSecret ? { requestAccountSecret } : {}),
              ...(requestAccountToken ? { requestAccountToken } : {}),
              ...(requestTransferCode !== undefined
                ? { requestTransferCode }
                : {}),
              waitUntil,
            },
          );
          if (!applied || hasEnded(applied.row)) continue;
          if (
            !best ||
            planRank(applied.row.plan) > planRank(best.row.plan) ||
            (planRank(applied.row.plan) === planRank(best.row.plan) &&
              applied.row.paid_through > best.row.paid_through)
          ) {
            best = {
              environment: verified.environment,
              productId: verified.productId,
              reclaimed: applied.reclaimed,
              row: applied.row,
            };
          }
        } catch (error) {
          if (error instanceof Refusal) {
            if (error.code === "reclaim_limit_reached") {
              reclaimLimitError = error;
            } else if (error.code === "reclaim_in_progress") {
              reclaimInProgressError = error;
            } else if (error.code === "too_many_transfer_attempts") {
              transferRateLimitError = error;
            } else if (error.code === "account_mismatch") {
              sawAccountMismatch = true;
            }
          }
          // Continue checking remaining purchases
        }
      }
    }

    if (!best) {
      if (reclaimInProgressError) {
        throw reclaimInProgressError;
      }
      if (reclaimLimitError) {
        throw reclaimLimitError;
      }
      if (transferRateLimitError) {
        throw transferRateLimitError;
      }
      if (sawAccountMismatch) {
        throw new Refusal(403, "account_mismatch", ACCOUNT_MISMATCH_MESSAGE);
      }
      throw new Refusal(
        404,
        "no_active_store_subscription",
        "No active mobile store subscription was found to restore.",
      );
    }
    return issueMobileStoreLicence(
      best.row,
      deviceId,
      best.productId,
      storeName,
      best.environment,
      { reclaimed: best.reclaimed },
    );
  }

  async function restoreMobileStorePurchases(
    request: Request,
    waitUntil: WaitUntil,
    forcedStore?: "apple" | "google",
  ): Promise<Response> {
    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    return restoreMobileStorePurchasesBody(body, waitUntil, forcedStore);
  }

  async function reclaimAppleStorePurchase(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    if (
      typeof body["signedTransactionInfo"] === "string" &&
      body["signedTransactionInfo"].trim().length > 0
    ) {
      return verifyAppleStorePurchaseBody(body, waitUntil, {
        forcedReclaim: true,
      });
    }
    if (Array.isArray(body["signedTransactions"])) {
      return restoreMobileStorePurchasesBody(body, waitUntil, "apple", {
        forcedReclaim: true,
      });
    }
    throw new Refusal(
      400,
      "bad_request",
      "Provide a valid signedTransactionInfo or signedTransactions and deviceId.",
    );
  }

  async function reclaimGoogleStorePurchase(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    if (
      typeof body["purchaseToken"] === "string" &&
      body["purchaseToken"].trim().length > 0
    ) {
      return verifyGoogleStorePurchaseBody(body, waitUntil, {
        forcedReclaim: true,
      });
    }
    if (Array.isArray(body["purchases"])) {
      return restoreMobileStorePurchasesBody(body, waitUntil, "google", {
        forcedReclaim: true,
      });
    }
    throw new Refusal(
      400,
      "bad_request",
      "Provide a valid purchaseToken or purchases and deviceId.",
    );
  }

  async function appleStoreWebhook(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    const signedPayload =
      typeof body["signedPayload"] === "string"
        ? body["signedPayload"].trim()
        : "";
    if (!signedPayload) {
      throw new Refusal(
        400,
        "bad_webhook",
        "Missing signedPayload in App Store Server Notification.",
      );
    }
    const appleConfig = {
      allowSandbox: options.mobileStores?.apple?.allowSandbox ?? true,
      ...(options.mobileStores?.apple ?? {}),
    };
    const nowMs = now();
    let event;
    try {
      event = verifyAppleServerNotificationV2(
        signedPayload,
        appleConfig,
        nowMs,
      );
    } catch (error) {
      throw new Refusal(
        400,
        "invalid_apple_webhook",
        error instanceof Error
          ? error.message
          : "App Store notification signature check failed.",
      );
    }

    const claimState = await store.beginStoreWebhookEvent(
      "apple",
      event.notificationUUID,
      nowMs,
    );
    if (claimState === "completed") {
      return json(200, { duplicate: true, ok: true });
    }
    if (claimState === "in_progress") {
      return json(503, {
        error: {
          code: "webhook_in_progress",
          message: "App Store notification is currently being processed.",
        },
        retry: true,
      });
    }

    try {
      const tx = event.transaction;
      if (!tx) {
        await store.completeStoreWebhookEvent(
          "apple",
          event.notificationUUID,
          now(),
        );
        return json(200, { ignored: true, ok: true });
      }

      const type = event.notificationType.toUpperCase();
      const externalId = appleStoreExternalId(
        tx.originalTransactionId,
        tx.environment,
      );
      const eventIso = new Date(
        event.signedDate || appleTransactionEventMs(tx),
      ).toISOString();

      if (type === "REFUND" || type === "REVOKE") {
        const subRow = await store.byId(tx.subscriptionId);
        const existingStore = await store.findStoreSubscription(
          "apple",
          externalId,
        );
        const isHistoricalRefund = Boolean(
          subRow &&
          subRow.status === "active" &&
          subRow.paid_through > nowMs &&
          tx.expiresDate > 0 &&
          tx.expiresDate < subRow.paid_through &&
          (!existingStore?.latestTransactionId ||
            tx.transactionId !== existingStore.latestTransactionId),
        );
        if (isHistoricalRefund) {
          await store.recordStoreRefundHistory({
            expiresDate: tx.expiresDate,
            externalId,
            id: `apple:${event.notificationUUID}`,
            reason: `apple_historical_${type.toLowerCase()}`,
            recordedAt: nowMs,
            revoked: false,
            store: "apple",
            subscriptionId: tx.subscriptionId,
            transactionId: tx.transactionId,
          });
          await store.completeStoreWebhookEvent(
            "apple",
            event.notificationUUID,
            now(),
          );
          return json(200, {
            historicalRefund: true,
            ok: true,
            revoked: false,
          });
        }
        const wasAlreadyRevoked = await store.isSubscriptionRevoked(
          tx.subscriptionId,
          subRow?.paid_through ?? tx.expiresDate,
          nowMs,
        );
        await store.revokeStoreSubscription({
          eventAt: eventIso,
          now: nowMs,
          reason: `apple_${type.toLowerCase()}`,
          revokedThrough: Math.max(nowMs, tx.expiresDate),
          subscriptionId: tx.subscriptionId,
        });
        await store.recordStoreRefundHistory({
          ...(tx.expiresDate > 0 ? { expiresDate: tx.expiresDate } : {}),
          externalId,
          id: `apple:${event.notificationUUID}`,
          reason: `apple_${type.toLowerCase()}`,
          recordedAt: nowMs,
          revoked: true,
          store: "apple",
          subscriptionId: tx.subscriptionId,
          transactionId: tx.transactionId,
        });
        await store.completeStoreWebhookEvent(
          "apple",
          event.notificationUUID,
          now(),
        );
        if (!wasAlreadyRevoked) {
          await notifyOwner(
            {
              alert: {
                environment: tx.environment,
                event: "refunded",
                plan: subRow?.plan ?? tx.plan,
                seats: subRow?.seats ?? 1,
                store: "apple",
                timestamp: new Date(nowMs).toISOString(),
              },
              dedupKey: `apple:${tx.subscriptionId}:refunded:${tx.transactionId}`,
            },
            waitUntil,
          );
        }
        return json(200, { ok: true, revoked: true });
      }

      if (type === "REFUND_REVERSED") {
        const restored = await store.restoreReversedStoreRefund({
          allowanceMicroUsd: mobileStoreAllowance(tx.plan, tx.environment),
          customerId: appleCustomerId(tx),
          eventAt: eventIso,
          expiresDate: tx.expiresDate,
          now: nowMs,
          plan: tx.plan,
          priceId: tx.productId,
          subscriptionId: tx.subscriptionId,
        });
        if (restored) {
          await store.upsertStoreSubscription({
            ...(tx.appAccountToken
              ? { appAccountToken: tx.appAccountToken }
              : {}),
            environment: tx.environment,
            externalId,
            latestTransactionId: tx.transactionId,
            now: nowMs,
            productId: tx.productId,
            store: "apple",
            subscriptionId: tx.subscriptionId,
          });
        }
        await store.completeStoreWebhookEvent(
          "apple",
          event.notificationUUID,
          now(),
        );
        return json(200, { ok: true, restored });
      }

      if (type === "CONSUMPTION_REQUEST") {
        const stored = await store.findStoreSubscription("apple", externalId);
        let delivered = false;
        if (stored?.consumptionConsent) {
          const subRow = await store.byId(tx.subscriptionId);
          const monthlyCap = subRow
            ? mobileStoreAllowance(tx.plan, tx.environment)
            : 0;
          const periodKey =
            tx.expiresDate > 0
              ? tx.expiresDate
              : subRow
                ? allowancePeriod(subRow, nowMs)
                : 0;
          const used =
            subRow && monthlyCap > 0 && periodKey > 0
              ? await store.spending(subRow.id, periodKey)
              : 0;
          const ratio =
            monthlyCap > 0 ? Math.min(1, Math.max(0, used / monthlyCap)) : 0;
          delivered = await sendAppleConsumptionInformation({
            accountCreatedAtMs: stored.createdAt,
            ...(stored.appAccountToken
              ? { appAccountToken: stored.appAccountToken }
              : {}),
            config: appleConfig,
            environment: event.environment,
            fetcher: options.fetcher ?? fetch,
            nowMs,
            transactionId: tx.transactionId,
            usedAllowanceRatio: ratio,
          }).catch(() => false);
        }
        await store.completeStoreWebhookEvent(
          "apple",
          event.notificationUUID,
          now(),
        );
        return json(200, {
          consumptionSent: delivered,
          ok: true,
        });
      }

      if (
        type === "SUBSCRIBED" ||
        type === "DID_RENEW" ||
        type === "OFFER_REDEEMED" ||
        type === "RENEWAL_EXTENDED" ||
        type === "DID_CHANGE_RENEWAL_PREF"
      ) {
        const existingSub = await store.byId(tx.subscriptionId);
        if (isStaleAppleUpdate(existingSub, tx, nowMs)) {
          await store.completeStoreWebhookEvent(
            "apple",
            event.notificationUUID,
            now(),
          );
          return json(200, { ignored: true, ok: true });
        }
        await store.apply(
          {
            customerId: appleCustomerId(tx),
            eventAt: eventIso,
            id: tx.subscriptionId,
            paidThrough: tx.expiresDate,
            plan: tx.plan,
            priceId: tx.productId,
            seats: 1,
            status: tx.expiresDate > nowMs ? "active" : "canceled",
          },
          {
            allowanceMicroUsd: mobileStoreAllowance(tx.plan, tx.environment),
            now: nowMs,
          },
        );
        const updatedSub = await store.byId(tx.subscriptionId);
        await store.upsertStoreSubscription({
          ...(tx.appAccountToken
            ? { appAccountToken: tx.appAccountToken }
            : {}),
          environment: tx.environment,
          externalId,
          latestTransactionId: tx.transactionId,
          now: nowMs,
          productId: tx.productId,
          store: "apple",
          subscriptionId: tx.subscriptionId,
        });
        // RENEWAL_EXTENDED (developer-granted extension) and DID_CHANGE_RENEWAL_PREF
        // do not re-enable auto-renew, so they never clear a pending cancel key.
        if (
          tx.expiresDate > nowMs &&
          type !== "DID_CHANGE_RENEWAL_PREF" &&
          type !== "RENEWAL_EXTENDED"
        ) {
          await clearCanceledAlertDedup("apple", tx.subscriptionId, [
            tx.expiresDate,
            existingSub?.paid_through,
            updatedSub?.paid_through,
          ]);
        }
        await store.completeStoreWebhookEvent(
          "apple",
          event.notificationUUID,
          now(),
        );
        await notifyOwner(
          determineSubscriptionAlert(
            existingSub,
            updatedSub,
            "apple",
            tx.environment,
            nowMs,
          ),
          waitUntil,
        );
        return json(200, { ok: true });
      }

      if (type === "DID_CHANGE_RENEWAL_STATUS") {
        const existingSub = await store.byId(tx.subscriptionId);
        if (isStaleAppleUpdate(existingSub, tx, nowMs)) {
          await store.completeStoreWebhookEvent(
            "apple",
            event.notificationUUID,
            now(),
          );
          return json(200, { ignored: true, ok: true });
        }
        await store.apply(
          {
            customerId: appleCustomerId(tx),
            eventAt: eventIso,
            id: tx.subscriptionId,
            paidThrough: tx.expiresDate,
            plan: tx.plan,
            priceId: tx.productId,
            seats: 1,
            status: tx.expiresDate > nowMs ? "active" : "canceled",
          },
          {
            allowanceMicroUsd: mobileStoreAllowance(tx.plan, tx.environment),
            now: nowMs,
          },
        );
        const updatedSub = await store.byId(tx.subscriptionId);
        await store.upsertStoreSubscription({
          ...(tx.appAccountToken
            ? { appAccountToken: tx.appAccountToken }
            : {}),
          environment: tx.environment,
          externalId,
          latestTransactionId: tx.transactionId,
          now: nowMs,
          productId: tx.productId,
          store: "apple",
          subscriptionId: tx.subscriptionId,
        });
        const subtype = (event.subtype ?? "").toUpperCase();
        if (subtype === "AUTO_RENEW_ENABLED" && tx.expiresDate > nowMs) {
          await clearCanceledAlertDedup("apple", tx.subscriptionId, [
            tx.expiresDate,
            existingSub?.paid_through,
            updatedSub?.paid_through,
          ]);
        }
        await store.completeStoreWebhookEvent(
          "apple",
          event.notificationUUID,
          now(),
        );
        await notifyOwner(
          determineSubscriptionAlert(
            existingSub,
            updatedSub,
            "apple",
            tx.environment,
            nowMs,
            {
              ...(subtype === "AUTO_RENEW_DISABLED"
                ? { cancelAtPeriodEnd: true }
                : {}),
              periodEnd: tx.expiresDate,
            },
          ),
          waitUntil,
        );
        return json(200, { ok: true });
      }

      if (type === "DID_FAIL_TO_RENEW") {
        const existingSub = await store.byId(tx.subscriptionId);
        if (isStaleAppleUpdate(existingSub, tx, nowMs)) {
          await store.completeStoreWebhookEvent(
            "apple",
            event.notificationUUID,
            now(),
          );
          return json(200, { ignored: true, ok: true });
        }
        await store.apply(
          {
            customerId: appleCustomerId(tx),
            eventAt: eventIso,
            id: tx.subscriptionId,
            paidThrough: tx.expiresDate,
            plan: tx.plan,
            priceId: tx.productId,
            seats: 1,
            status: "past_due",
          },
          {
            allowanceMicroUsd: mobileStoreAllowance(tx.plan, tx.environment),
            now: nowMs,
          },
        );
        await store.completeStoreWebhookEvent(
          "apple",
          event.notificationUUID,
          now(),
        );
        return json(200, { ok: true });
      }

      if (type === "EXPIRED" || type === "GRACE_PERIOD_EXPIRED") {
        const existingSub = await store.byId(tx.subscriptionId);
        if (isStaleAppleUpdate(existingSub, tx, nowMs)) {
          await store.completeStoreWebhookEvent(
            "apple",
            event.notificationUUID,
            now(),
          );
          return json(200, { ignored: true, ok: true });
        }
        await store.apply(
          {
            customerId: appleCustomerId(tx),
            eventAt: eventIso,
            id: tx.subscriptionId,
            paidThrough: Math.min(nowMs, tx.expiresDate),
            plan: tx.plan,
            priceId: tx.productId,
            seats: 1,
            status: "canceled",
          },
          {
            allowanceMicroUsd: mobileStoreAllowance(tx.plan, tx.environment),
            now: nowMs,
          },
        );
        const updatedSub = await store.byId(tx.subscriptionId);
        await store.completeStoreWebhookEvent(
          "apple",
          event.notificationUUID,
          now(),
        );
        await notifyOwner(
          determineSubscriptionAlert(
            existingSub,
            updatedSub,
            "apple",
            tx.environment,
            nowMs,
            { periodEnd: tx.expiresDate },
          ),
          waitUntil,
        );
        return json(200, { ok: true });
      }

      await store.completeStoreWebhookEvent(
        "apple",
        event.notificationUUID,
        now(),
      );
      return json(200, { ignored: true, ok: true });
    } catch (error) {
      await store
        .releaseStoreWebhookEvent("apple", event.notificationUUID)
        .catch(() => undefined);
      throw error;
    }
  }

  async function googlePlayWebhook(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const googleConfig = options.mobileStores?.google;
    const url = new URL(request.url);
    const authHeader = request.headers.get("Authorization") ?? "";
    const bearerMatch = /^Bearer\s+(\S+)$/iu.exec(authHeader.trim());
    const bearerToken = bearerMatch?.[1];
    const expectedOidcEmail =
      googleConfig?.pubsubServiceAccountEmail?.trim() ||
      googleConfig?.serviceAccountEmail?.trim();

    let authorized = false;
    if (
      bearerToken &&
      bearerToken.split(".").length === 3 &&
      expectedOidcEmail
    ) {
      const expectedAudience =
        googleConfig?.pubsubAudience?.trim() || `${url.origin}${url.pathname}`;
      authorized = await verifyGooglePubSubOidcJwt({
        expectedAudience,
        expectedEmail: expectedOidcEmail,
        fetcher: runFetch,
        jwksCache: googleJwksCache,
        ...(googleConfig?.pubsubJwksUrl
          ? { jwksUrl: googleConfig.pubsubJwksUrl }
          : {}),
        nowMs: now(),
        token: bearerToken,
      });
    }
    if (!authorized && googleConfig?.webhookSecret) {
      const candidates = [
        request.headers.get("X-Teyrin-Webhook-Secret"),
        url.searchParams.get("token"),
        request.headers.get("Authorization"),
      ];
      authorized = candidates.some((candidate) =>
        isValidGoogleWebhookSecret(candidate, googleConfig.webhookSecret),
      );
    }
    if (!authorized) {
      throw new Refusal(
        401,
        "invalid_google_webhook",
        "Google Play notification authorisation failed.",
      );
    }

    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    const parsed = parseGoogleRtdnPubSubBody(body);
    if (!parsed) {
      throw new Refusal(
        400,
        "bad_webhook",
        "Malformed Google Play Pub/Sub notification.",
      );
    }
    const expectedPkg =
      googleConfig?.packageName?.trim() || DEFAULT_MOBILE_BUNDLE_ID;
    if (parsed.packageName && parsed.packageName !== expectedPkg) {
      return json(200, { ignored: true, ok: true });
    }

    const nowMs = now();
    const claimState = await store.beginStoreWebhookEvent(
      "google",
      parsed.messageId,
      nowMs,
    );
    if (claimState === "completed") {
      return json(200, { duplicate: true, ok: true });
    }
    if (claimState === "in_progress") {
      return json(503, {
        error: {
          code: "webhook_in_progress",
          message: "Google Play notification is currently being processed.",
        },
        retry: true,
      });
    }

    try {
      if (parsed.voidedPurchaseNotification) {
        const token = parsed.voidedPurchaseNotification.purchaseToken;
        const voidedOrderId = parsed.voidedPurchaseNotification.orderId.trim();
        const tokenHash = sha256(token);
        const existingStore = await store.findStoreSubscription(
          "google",
          tokenHash,
        );
        if (existingStore?.retiredAt !== undefined) {
          await store.recordStoreRefundHistory({
            externalId: tokenHash,
            id: `google:${parsed.messageId}`,
            reason: "google_retired_token_voided",
            recordedAt: nowMs,
            revoked: false,
            store: "google",
            subscriptionId: existingStore.subscriptionId,
            ...(voidedOrderId ? { transactionId: voidedOrderId } : {}),
          });
          await store.completeStoreWebhookEvent(
            "google",
            parsed.messageId,
            now(),
          );
          return json(200, {
            historicalRefund: true,
            ok: true,
            revoked: false,
          });
        }
        const subId =
          existingStore?.subscriptionId ?? googleSubscriptionId(token);
        const subRow = await store.byId(subId);

        let isHistoricalVoid = false;
        if (
          existingStore?.latestTransactionId &&
          voidedOrderId &&
          voidedOrderId !== existingStore.latestTransactionId
        ) {
          const voidSeq = parseGoogleOrderSequence(voidedOrderId);
          const latestSeq = parseGoogleOrderSequence(
            existingStore.latestTransactionId,
          );
          const isStrictlyNewerOrder = Boolean(
            voidSeq &&
            latestSeq &&
            voidSeq.base === latestSeq.base &&
            voidSeq.seq > latestSeq.seq,
          );
          if (!isStrictlyNewerOrder) {
            if (
              googleConfig?.serviceAccountEmail &&
              googleConfig?.serviceAccountPrivateKeyPem
            ) {
              const verified = await verifyGooglePlaySubscription({
                allowSandbox: googleConfig.allowSandbox ?? options.testMode,
                config: googleConfig,
                fetcher: options.fetcher ?? fetch,
                nowMs,
                purchaseToken: token,
              });
              if (
                verified.status === "active" &&
                verified.expiryTimeMs > nowMs &&
                (!verified.orderId || verified.orderId !== voidedOrderId)
              ) {
                isHistoricalVoid = true;
              }
            } else if (
              subRow &&
              subRow.status === "active" &&
              subRow.paid_through > nowMs
            ) {
              isHistoricalVoid = true;
            }
          }
        }

        if (isHistoricalVoid) {
          await store.recordStoreRefundHistory({
            externalId: tokenHash,
            id: `google:${parsed.messageId}`,
            reason: "google_historical_voided_purchase",
            recordedAt: nowMs,
            revoked: false,
            store: "google",
            subscriptionId: subId,
            transactionId: voidedOrderId,
          });
          await store.completeStoreWebhookEvent(
            "google",
            parsed.messageId,
            now(),
          );
          return json(200, {
            historicalRefund: true,
            ok: true,
            revoked: false,
          });
        }

        const wasAlreadyRevoked = await store.isSubscriptionRevoked(
          subId,
          subRow?.paid_through ?? nowMs,
          nowMs,
        );
        await store.revokeStoreSubscription({
          now: nowMs,
          reason: "google_voided_purchase",
          revokedThrough: nowMs + 365 * DAY_MS,
          subscriptionId: subId,
        });
        await store.recordStoreRefundHistory({
          externalId: tokenHash,
          id: `google:${parsed.messageId}`,
          reason: "google_voided_purchase",
          recordedAt: nowMs,
          revoked: true,
          store: "google",
          subscriptionId: subId,
          ...(voidedOrderId ? { transactionId: voidedOrderId } : {}),
        });
        await store.completeStoreWebhookEvent(
          "google",
          parsed.messageId,
          now(),
        );
        if (!wasAlreadyRevoked) {
          const refundedPlan =
            subRow?.plan ??
            (existingStore?.productId
              ? findMobileStoreProduct(existingStore.productId)?.plan
              : undefined);
          if (refundedPlan) {
            const refundKey =
              voidedOrderId ||
              existingStore?.latestTransactionId ||
              parsed.messageId;
            await notifyOwner(
              {
                alert: {
                  environment:
                    existingStore?.environment ??
                    (options.testMode ? "sandbox" : "production"),
                  event: "refunded",
                  plan: refundedPlan,
                  seats: subRow?.seats ?? 1,
                  store: "google",
                  timestamp: new Date(nowMs).toISOString(),
                },
                dedupKey: `google:${subId}:refunded:${refundKey}`,
              },
              waitUntil,
            );
          }
        }
        return json(200, { ok: true, revoked: true });
      }

      if (parsed.subscriptionNotification) {
        const { notificationType, purchaseToken } =
          parsed.subscriptionNotification;
        const tokenHash = sha256(purchaseToken);
        const existingStore = await store.findStoreSubscription(
          "google",
          tokenHash,
        );
        // Ignore delayed lifecycle notifications (including CANCELED, EXPIRED, and
        // replacement-triggered REVOKED) for an old token that was already retired
        // by a linkedPurchaseToken plan change.
        if (existingStore?.retiredAt !== undefined) {
          if (notificationType === 12) {
            await store.recordStoreRefundHistory({
              externalId: tokenHash,
              id: `google:${parsed.messageId}`,
              reason: "google_retired_token_revoked",
              recordedAt: nowMs,
              revoked: false,
              store: "google",
              subscriptionId: existingStore.subscriptionId,
            });
          }
          await store.completeStoreWebhookEvent(
            "google",
            parsed.messageId,
            now(),
          );
          return json(200, { ignored: true, ok: true });
        }
        // 12 = SUBSCRIPTION_REVOKED (refund/chargeback/admin revoke)
        if (notificationType === 12) {
          const subId =
            existingStore?.subscriptionId ??
            googleSubscriptionId(purchaseToken);
          const subRow = await store.byId(subId);
          const wasAlreadyRevoked = await store.isSubscriptionRevoked(
            subId,
            subRow?.paid_through ?? nowMs,
            nowMs,
          );
          await store.revokeStoreSubscription({
            now: nowMs,
            reason: "google_revoked",
            revokedThrough: nowMs + 365 * DAY_MS,
            subscriptionId: subId,
          });
          await store.recordStoreRefundHistory({
            externalId: tokenHash,
            id: `google:${parsed.messageId}`,
            reason: "google_revoked",
            recordedAt: nowMs,
            revoked: true,
            store: "google",
            subscriptionId: subId,
          });
          await store.completeStoreWebhookEvent(
            "google",
            parsed.messageId,
            now(),
          );
          if (!wasAlreadyRevoked) {
            const refundedPlan =
              subRow?.plan ??
              (existingStore?.productId
                ? findMobileStoreProduct(existingStore.productId)?.plan
                : undefined);
            if (refundedPlan) {
              const refundKey =
                existingStore?.latestTransactionId || parsed.messageId;
              await notifyOwner(
                {
                  alert: {
                    environment:
                      existingStore?.environment ??
                      (options.testMode ? "sandbox" : "production"),
                    event: "refunded",
                    plan: refundedPlan,
                    seats: subRow?.seats ?? 1,
                    store: "google",
                    timestamp: new Date(nowMs).toISOString(),
                  },
                  dedupKey: `google:${subId}:refunded:${refundKey}`,
                },
                waitUntil,
              );
            }
          }
          return json(200, { ok: true, revoked: true });
        }
        if (
          !googleConfig?.serviceAccountEmail ||
          !googleConfig?.serviceAccountPrivateKeyPem
        ) {
          throw new Error(
            "Google Play Billing verification is not configured.",
          );
        }
        const verified = await verifyGooglePlaySubscription({
          allowSandbox: googleConfig.allowSandbox ?? options.testMode,
          config: googleConfig,
          fetcher: options.fetcher ?? fetch,
          nowMs,
          purchaseToken,
        });
        const applied = await applyVerifiedGoogleSubscription(
          verified,
          purchaseToken,
          {
            googleNotificationType: notificationType,
            ignoreIfRetired: true,
          },
        );
        await store.completeStoreWebhookEvent(
          "google",
          parsed.messageId,
          now(),
        );
        if (applied) {
          if (applied.alert) {
            await notifyOwner(applied.alert, waitUntil);
          } else if (
            notificationType === 3 &&
            applied.existingSub &&
            !isCanceledLikeStatus(applied.existingSub.status)
          ) {
            await notifyOwner(
              {
                alert: {
                  environment: verified.environment,
                  event: "canceled",
                  plan: applied.row.plan,
                  seats: applied.row.seats,
                  store: "google",
                  timestamp: new Date(nowMs).toISOString(),
                },
                dedupKey: `google:${applied.row.id}:canceled:${applied.row.paid_through}`,
              },
              waitUntil,
            );
          }
        }
        return json(200, { ok: true });
      }

      await store.completeStoreWebhookEvent("google", parsed.messageId, now());
      return json(200, { ignored: true, ok: true });
    } catch (error) {
      await store
        .releaseStoreWebhookEvent("google", parsed.messageId)
        .catch(() => undefined);
      throw error;
    }
  }

  async function route(
    request: Request,
    waitUntil: WaitUntil,
  ): Promise<Response> {
    const url = new URL(request.url);
    const key = `${request.method} ${url.pathname}`;
    if (key === "GET /") return billingInfoPage();
    if (key === "HEAD /") return headOf(billingInfoPage());
    if (key === "GET /robots.txt") return robotsResponse();
    if (key === "HEAD /robots.txt") return headOf(robotsResponse());
    if (key === "HEAD /subscribe" && !hasCheckoutParams(url)) {
      return headOf(billingInfoPage());
    }
    if (key === "GET /v1/plans") return plansManifest();
    if (key === "GET /checkout-done") {
      return checkoutResultPage({
        kind:
          url.searchParams.get("kind") === "topup" ? "topup" : "subscription",
      });
    }
    if (key === "GET /checkout-cancelled") {
      return checkoutResultPage({ kind: "cancelled" });
    }
    if (key === "GET /subscribe") {
      if (!hasCheckoutParams(url)) return billingInfoPage();
      requireSandboxAccess(request, url);
      const checked = validateSubscribeParams({
        claim: url.searchParams.get("claim") ?? "",
        intervalRaw: url.searchParams.get("interval") ?? "monthly",
        plan: url.searchParams.get("plan"),
        seatsRaw: url.searchParams.get("seats") ?? "1",
      });
      const prev = url.searchParams.get("prev") ?? "";
      const exp = url.searchParams.get("exp") ?? "";
      const sig = url.searchParams.get("sig") ?? "";
      const hasPrevParams = prev !== "" || exp !== "" || sig !== "";
      if (hasPrevParams) {
        if (
          !verifyResubscribeQuery(
            {
              claim: checked.claim,
              expiresAtRaw: exp,
              interval: checked.interval,
              plan: checked.plan,
              prevSubscriptionId: prev,
              seats: checked.seats,
              signature: sig,
            },
            topUpSecret,
            now(),
          )
        ) {
          throw new Refusal(400, "bad_request", "The link is not valid.");
        }
        const prevRow = await store.byId(prev);
        if (!prevRow || !prevRow.customer_id || !hasEnded(prevRow)) {
          throw new Refusal(400, "bad_request", "The link is not valid.");
        }
      }
      const queryKey = options.testMode
        ? (url.searchParams.get("key") ?? undefined)
        : undefined;
      return checkoutPage({
        claim: checked.claim,
        ...(hasPrevParams ? { exp, prev, sig } : {}),
        interval: checked.interval,
        ...(queryKey ? { key: queryKey } : {}),
        plan: PLANS[checked.plan],
        seats: checked.seats,
      });
    }
    if (key === "POST /subscribe") {
      const form = await readForm(request);
      requireSandboxAccess(request, url, form.get("key") ?? undefined);
      const checked = validateSubscribeParams({
        claim: form.get("claim") ?? "",
        intervalRaw: form.get("interval") ?? "monthly",
        plan: form.get("plan"),
        seatsRaw: form.get("seats") ?? "1",
      });
      const prev = form.get("prev") ?? "";
      const exp = form.get("exp") ?? "";
      const sig = form.get("sig") ?? "";
      let existingCustomerId: string | undefined;
      if (prev !== "" || exp !== "" || sig !== "") {
        if (
          !verifyResubscribeQuery(
            {
              claim: checked.claim,
              expiresAtRaw: exp,
              interval: checked.interval,
              plan: checked.plan,
              prevSubscriptionId: prev,
              seats: checked.seats,
              signature: sig,
            },
            topUpSecret,
            now(),
          )
        ) {
          throw new Refusal(400, "bad_request", "The link is not valid.");
        }
        const prevRow = await store.byId(prev);
        if (!prevRow || !prevRow.customer_id || !hasEnded(prevRow)) {
          throw new Refusal(400, "bad_request", "The link is not valid.");
        }
        existingCustomerId = prevRow.customer_id;
      }
      let session: Record<string, unknown>;
      try {
        session = await stripePost(
          "/checkout/sessions",
          {
            allow_promotion_codes: "true",
            cancel_url: `${url.origin}/checkout-cancelled`,
            ...(existingCustomerId ? { customer: existingCustomerId } : {}),
            "line_items[0][price]": checked.price,
            "line_items[0][quantity]": String(checked.seats),
            "metadata[teyrin_app]": "teyrin",
            "metadata[teyrin_claim]": checked.claim,
            mode: "subscription",
            "subscription_data[metadata][teyrin_app]": "teyrin",
            "subscription_data[metadata][teyrin_claim]": checked.claim,
            success_url: `${url.origin}/checkout-done?kind=subscription`,
            ...taxParams(),
          },
          options.stripeSecretKey,
          runFetch,
        );
      } catch {
        throw new Refusal(
          502,
          "provider_unavailable",
          "The payment page could not be opened. Try again later.",
        );
      }
      return seeOther(String(session["url"] ?? ""));
    }
    if (key === "POST /v1/resubscribe-url") {
      requireSandboxAccess(request, url);
      const body = await readBody(request);
      const token = body["licence"];
      const verified =
        typeof token === "string" ? verifyLicence(token, publicKey) : undefined;
      if (!verified) {
        throw new Refusal(401, "bad_licence", "The licence is not valid.");
      }
      const prevRow = await store.byId(verified.subscriptionId);
      if (
        !prevRow ||
        !prevRow.customer_id ||
        !(await store.hasDevice(prevRow.id, verified.deviceId))
      ) {
        throw new Refusal(
          404,
          "not_recognised",
          "This computer is not linked to a previous subscription.",
        );
      }
      if (!hasEnded(prevRow)) {
        throw new Refusal(
          409,
          "already_active",
          "This subscription is still active. Manage it from Settings → Plans & Usage.",
        );
      }
      const checked = validateSubscribeParams({
        claim: typeof body["claim"] === "string" ? body["claim"] : "",
        intervalRaw:
          typeof body["interval"] === "string" ? body["interval"] : "monthly",
        plan: typeof body["plan"] === "string" ? body["plan"] : null,
        seatsRaw:
          typeof body["seats"] === "number" || typeof body["seats"] === "string"
            ? String(body["seats"])
            : "1",
      });
      const exp = now() + TOP_UP_LINK_LIFETIME_MS;
      const sig = signResubscribeQuery(
        {
          claim: checked.claim,
          expiresAt: exp,
          interval: checked.interval,
          plan: checked.plan,
          prevSubscriptionId: prevRow.id,
          seats: checked.seats,
        },
        topUpSecret,
      );
      const checkoutUrl = new URL("/subscribe", url.origin);
      checkoutUrl.searchParams.set("plan", checked.plan);
      checkoutUrl.searchParams.set("seats", String(checked.seats));
      if (checked.interval === "annual") {
        checkoutUrl.searchParams.set("interval", "annual");
      }
      checkoutUrl.searchParams.set("claim", checked.claim);
      checkoutUrl.searchParams.set("prev", prevRow.id);
      checkoutUrl.searchParams.set("exp", String(exp));
      checkoutUrl.searchParams.set("sig", sig);
      return json(200, { url: checkoutUrl.href });
    }
    if (key === "GET /top-up") {
      const subscriptionId = url.searchParams.get("sub") ?? "";
      const expiresAtRaw = url.searchParams.get("exp") ?? "";
      const sig = url.searchParams.get("sig") ?? "";
      const topUpPrice = findTopUpPrice(options.pricePlans);
      if (
        !topUpPrice ||
        !verifyTopUpQuery(subscriptionId, expiresAtRaw, sig, topUpSecret, now())
      ) {
        throw new Refusal(400, "bad_request", "The link is not valid.");
      }
      const row = await store.byId(subscriptionId);
      if (!row) throw new Refusal(400, "bad_request", "The link is not valid.");
      requireCurrent(row);
      return topUpCheckoutPage({
        creditUsd: topUpPrice.microUsd / 1_000_000,
        exp: expiresAtRaw,
        sig,
        subscriptionId: row.id,
      });
    }
    if (key === "POST /top-up") {
      const form = await readForm(request);
      const subscriptionId = form.get("sub") ?? "";
      const expiresAtRaw = form.get("exp") ?? "";
      const sig = form.get("sig") ?? "";
      const topUpPrice = findTopUpPrice(options.pricePlans);
      if (
        !topUpPrice ||
        !verifyTopUpQuery(subscriptionId, expiresAtRaw, sig, topUpSecret, now())
      ) {
        throw new Refusal(400, "bad_request", "The link is not valid.");
      }
      const row = await store.byId(subscriptionId);
      if (!row) throw new Refusal(400, "bad_request", "The link is not valid.");
      requireCurrent(row);
      let session: Record<string, unknown>;
      try {
        session = await stripePost(
          "/checkout/sessions",
          {
            cancel_url: `${url.origin}/checkout-cancelled`,
            customer: row.customer_id,
            "line_items[0][price]": topUpPrice.priceId,
            "line_items[0][quantity]": "1",
            "metadata[teyrin_topup_micro_usd]": String(topUpPrice.microUsd),
            "metadata[teyrin_topup_sub]": row.id,
            mode: "payment",
            "payment_intent_data[metadata][teyrin_topup_micro_usd]": String(
              topUpPrice.microUsd,
            ),
            "payment_intent_data[metadata][teyrin_topup_sub]": row.id,
            success_url: `${url.origin}/checkout-done?kind=topup`,
            ...taxParams(),
          },
          options.stripeSecretKey,
          runFetch,
        );
      } catch {
        throw new Refusal(
          502,
          "provider_unavailable",
          "The payment page could not be opened. Try again later.",
        );
      }
      return seeOther(String(session["url"] ?? ""));
    }
    if (key === "POST /v1/top-up-url") {
      const { row } = await fromLicence((await readBody(request))["licence"]);
      requireCurrent(row);
      if (row.plan === "cloud_sync") {
        throw new Refusal(
          403,
          "plan_required",
          "Extra AI credit packs require an active Plus or Pro plan.",
        );
      }
      const topUpPrice = findTopUpPrice(options.pricePlans);
      if (!topUpPrice) {
        throw new Refusal(
          404,
          "topup_unavailable",
          "Extra AI credit top-ups are not available right now.",
        );
      }
      const exp = now() + TOP_UP_LINK_LIFETIME_MS;
      const sig = signTopUpQuery(row.id, exp, topUpSecret);
      const checkoutUrl = new URL("/top-up", url.origin);
      checkoutUrl.searchParams.set("sub", row.id);
      checkoutUrl.searchParams.set("exp", String(exp));
      checkoutUrl.searchParams.set("sig", sig);
      return json(200, { url: checkoutUrl.href });
    }
    if (key === "POST /v1/webhooks/stripe") return webhook(request, waitUntil);
    if (key === "POST /v1/free-pass") {
      requireSandboxAccess(request, url);
      return issueFreePass(request);
    }
    if (key === "POST /v1/activate") {
      requireSandboxAccess(request, url);
      return activate(await readBody(request));
    }
    if (key === "POST /v1/renew") {
      const { deviceId, row } = await fromLicence(
        (await readBody(request))["licence"],
      );
      requireCurrent(row);
      const kind = await store.deviceKind(row.id, deviceId);
      const limit =
        kind === "mobile" ? mobileDeviceLimit(row) : computerLimit(row);
      if (!(await store.isWithinLimit(row.id, deviceId, limit))) {
        throw tooManyComputers(kind);
      }
      return issue(row, deviceId);
    }
    if (key === "POST /v1/activation-codes") {
      const { row } = await fromLicence((await readBody(request))["licence"]);
      requireCurrent(row);
      return json(200, await savePlanCode(row));
    }
    if (key === "POST /v1/deactivate") {
      const { deviceId, row } = await fromLicence(
        (await readBody(request))["licence"],
      );
      if (hasEnded(row)) {
        await store.removeDevice(row.id, deviceId);
        return json(200, { removed: true });
      }
      // Only a computer on the plan can add another or open the billing page, so
      // removing the last one would leave a customer paying with no way back.
      await store.removeUnlessLast(row.id, deviceId);
      if (await store.hasDevice(row.id, deviceId)) {
        throw new Refusal(
          409,
          "last_computer",
          "This is the only computer on the plan. Add another first. To stop paying, use Manage billing.",
        );
      }
      return json(200, { removed: true });
    }
    if (key === "POST /v1/chat/completions") {
      return chat(request, waitUntil);
    }
    if (key === "POST /v1/images") {
      return generateImage(request);
    }
    if (key === "POST /v1/audio/speech") {
      return synthesizeSpeech(request);
    }
    if (key === "POST /v1/audio/transcriptions") {
      return transcribeAudio(request);
    }
    if (key === "POST /v1/search") {
      return search(request);
    }
    if (key === "POST /v1/fetch") {
      return fetchPublicPage(request);
    }
    if (key === "POST /v1/store/apple/verify") {
      return verifyAppleStorePurchase(request, waitUntil);
    }
    if (key === "POST /v1/store/apple/restore") {
      return restoreMobileStorePurchases(request, waitUntil, "apple");
    }
    if (key === "POST /v1/store/apple/reclaim") {
      return reclaimAppleStorePurchase(request, waitUntil);
    }
    if (key === "POST /v1/store/apple/consumption-consent") {
      return updateAppleConsumptionConsent(request);
    }
    if (key === "POST /v1/store/google/verify") {
      return verifyGoogleStorePurchase(request, waitUntil);
    }
    if (key === "POST /v1/store/google/restore") {
      return restoreMobileStorePurchases(request, waitUntil, "google");
    }
    if (key === "POST /v1/store/google/reclaim") {
      return reclaimGoogleStorePurchase(request, waitUntil);
    }
    if (key === "POST /v1/store/restore") {
      return restoreMobileStorePurchases(request, waitUntil);
    }
    if (key === "POST /v1/store/device-transfer-code") {
      return issueStoreDeviceTransferCode(request);
    }
    if (key === "POST /v1/webhooks/apple") {
      return appleStoreWebhook(request, waitUntil);
    }
    if (key === "POST /v1/webhooks/google") {
      return googlePlayWebhook(request, waitUntil);
    }
    if (key === "GET /v1/internal/stats") {
      return internalStats(request);
    }
    if (request.method === "GET") {
      const internalSubMatch =
        /^\/v1\/internal\/subscriptions\/([^/]+)\/status$/u.exec(url.pathname);
      if (internalSubMatch) {
        return internalSubscriptionStatus(request, internalSubMatch[1]!);
      }
    }
    if (key === "POST /v1/usage") return usage(request);
    if (key === "POST /v1/portal") {
      const { row } = await fromLicence((await readBody(request))["licence"]);
      return portal(row);
    }
    const passkeyAnswer = await passkeys.handle(
      key,
      normalizeClientIpBucket(request.headers.get("CF-Connecting-IP")),
      () => readBody(request),
    );
    if (passkeyAnswer) return json(200, passkeyAnswer);
    throw new Refusal(404, "not_found", "Not found.");
  }

  return async (request, waitUntil) => {
    const pageHeaders = passkeys.pageHeaders(request);
    if (!pageHeaders) return answer(request, waitUntil);
    // The browser asks first whether the sign-in page may call this service.
    const response =
      request.method === "OPTIONS"
        ? new Response(null, { status: 204 })
        : await answer(request, waitUntil);
    for (const [name, value] of Object.entries(pageHeaders)) {
      response.headers.set(name, value);
    }
    return response;
  };

  async function answer(
    request: Request,
    waitUntil: WaitUntil = (work) => void work.catch(() => {}),
  ): Promise<Response> {
    try {
      return await route(request, waitUntil);
    } catch (error) {
      if (error instanceof MediaRefusal) {
        return json(error.status, {
          error: error.errorCode,
          message: error.message,
          ...(error.extra ?? {}),
        });
      }
      if (error instanceof Refusal) {
        return json(error.status, {
          ...(error.topLevel ?? {}),
          error: {
            code: error.code,
            message: error.message,
            ...(error.extra ?? {}),
          },
        });
      }
      // The message only: a request can hold a licence or a claim.
      console.error(
        "billing request failed:",
        error instanceof Error ? error.message : "unknown error",
      );
      return json(500, {
        error: { code: "failed", message: "Something went wrong. Try again." },
      });
    }
  }
}

/** Values set in Cloudflare. Those marked secret never go in wrangler.toml. */
export interface BillingEnvironment {
  /** Secret (optional). Dedicated bearer secret gating `GET /v1/internal/stats`. */
  readonly ADMIN_STATS_SECRET?: string;
  readonly AI?: ModelSupplier;
  readonly ANNUAL_PLANS_ENABLED?: string;
  /** Secret (optional). Enables fast Brave Web & Image search on `/v1/search`. */
  readonly BRAVE_SEARCH_API_KEY?: string;
  readonly DB: SqlDatabase;
  /** Secret (optional). */
  readonly DEEPINFRA_API_KEY?: string;
  /** Secret (optional). */
  readonly FIREWORKS_API_KEY?: string;
  /** Secret. */
  readonly LICENCE_PRIVATE_KEY: string;
  readonly MODEL_REQUESTS: {
    limit(input: { readonly key: string }): Promise<{ success: boolean }>;
  };
  /** Who may be sent requests, first choice first. A key alone isn't enough. */
  readonly MODEL_SUPPLIERS: string;
  /** Optional owner alert email address (used with `RESEND_API_KEY`). */
  readonly OWNER_ALERT_EMAIL?: string;
  /** Optional sender address for Resend owner alerts (defaults to `alerts@teyrin.app`). */
  readonly OWNER_ALERT_FROM?: string;
  /** Set `"true"` to also emit owner alerts for sandbox/test subscription events. */
  readonly OWNER_ALERT_INCLUDE_SANDBOX?: string;
  /** Secret (optional). Slack/Discord/ntfy/custom HTTPS webhook URL for owner alerts. */
  readonly OWNER_ALERT_WEBHOOK_URL?: string;
  /** Secret (optional). Resend API key for owner email alerts. */
  readonly RESEND_API_KEY?: string;
  /** Secret. Required when STRIPE_TEST_MODE !== "false". */
  readonly SANDBOX_ACCESS_KEY?: string;
  readonly STRIPE_AUTOMATIC_TAX?: string;
  readonly STRIPE_MANAGED_PAYMENTS?: string;
  readonly STRIPE_PORTAL_CONFIGURATION?: string;
  readonly STRIPE_PRICE_PLANS: string;
  /** Secret. */
  readonly STRIPE_SECRET_KEY: string;
  readonly STRIPE_TEST_MODE: string;
  /** Secret. */
  readonly STRIPE_WEBHOOK_SECRET: string;
  /** Secret (optional). Shared secret gating internal sync entitlement lookups. */
  readonly SYNC_BILLING_INTERNAL_SECRET?: string;
  /** Secret (optional). Enables Tavily web & image search on `/v1/search`. */
  readonly TAVILY_API_KEY?: string;
  /** Optional Apple App Store Server API & bundle settings for StoreKit 2. */
  readonly APPLE_ALLOW_SANDBOX?: string;
  readonly APPLE_BUNDLE_ID?: string;
  readonly APPLE_API_ISSUER_ID?: string;
  readonly APPLE_API_KEY_ID?: string;
  /** Secret (optional). PKCS#8 ES256 private key PEM for Apple Consumption API. */
  readonly APPLE_API_PRIVATE_KEY?: string;
  /** Optional Google Play Billing service account & RTDN Pub/Sub OIDC / secret settings. */
  readonly GOOGLE_PLAY_PACKAGE_NAME?: string;
  readonly GOOGLE_PLAY_PUBSUB_AUDIENCE?: string;
  readonly GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL?: string;
  readonly GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL?: string;
  /** Secret (optional). RSA PKCS#8 private key PEM for Android Publisher API. */
  readonly GOOGLE_PLAY_SERVICE_ACCOUNT_PRIVATE_KEY?: string;
  /** Secret (optional). Shared secret fallback for Google Play Pub/Sub RTDN push webhooks. */
  readonly GOOGLE_PLAY_WEBHOOK_SECRET?: string;
}

export function billingOptionsFrom(env: BillingEnvironment): BillingOptions {
  const missing = [
    "LICENCE_PRIVATE_KEY",
    "STRIPE_PRICE_PLANS",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
  ].filter((name) => !env[name as keyof BillingEnvironment]);
  if (missing.length) throw new Error(`Not set: ${missing.join(", ")}`);
  // Anything but an explicit "false" stays in Stripe test mode.
  const testMode = env.STRIPE_TEST_MODE !== "false";
  if (!testMode && /^(?:sk|rk)_test_/u.test(env.STRIPE_SECRET_KEY)) {
    throw new Error("Live mode cannot use a Stripe test key.");
  }
  if (testMode && /^(?:sk|rk)_live_/u.test(env.STRIPE_SECRET_KEY)) {
    throw new Error("Test mode cannot use a Stripe live key.");
  }
  const pricePlans = JSON.parse(env.STRIPE_PRICE_PLANS) as Record<
    string,
    string
  >;
  if (!Object.values(pricePlans).every((val) => parsePricePlanTarget(val))) {
    throw new Error("STRIPE_PRICE_PLANS names a plan that does not exist.");
  }
  const portalConfiguration = env.STRIPE_PORTAL_CONFIGURATION?.trim();
  if (portalConfiguration && !/^bpc_\w{1,70}$/u.test(portalConfiguration)) {
    throw new Error("STRIPE_PORTAL_CONFIGURATION is not valid.");
  }
  const approvedRaw = (env.MODEL_SUPPLIERS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const [preferred] = approvedRaw;
  if (!preferred || !approvedRaw.every(isSupplierKind)) {
    throw new Error("MODEL_SUPPLIERS must name the approved suppliers.");
  }
  const approved = [...new Set(approvedRaw)] as SupplierKind[];
  const suppliers: UpstreamSuppliers = {
    ...(env.AI && approved.includes("cloudflare")
      ? { cloudflare: env.AI }
      : {}),
    ...(env.DEEPINFRA_API_KEY && approved.includes("deepinfra")
      ? { deepinfra: { apiKey: env.DEEPINFRA_API_KEY } }
      : {}),
    ...(env.FIREWORKS_API_KEY && approved.includes("fireworks")
      ? { fireworks: { apiKey: env.FIREWORKS_API_KEY } }
      : {}),
    order: approved,
    preferred: preferred as SupplierKind,
  };
  const missingSuppliers = approved.filter(
    (kind) => !isSupplierConfigured(suppliers, kind),
  );
  if (missingSuppliers.length > 0) {
    throw new Error(
      `Not every supplier in MODEL_SUPPLIERS has its key set (${missingSuppliers.join(", ")}).`,
    );
  }
  const ownerAlerts: OwnerAlertConfigV1 = {
    ...(env.OWNER_ALERT_EMAIL?.trim()
      ? { email: env.OWNER_ALERT_EMAIL.trim() }
      : {}),
    ...(env.OWNER_ALERT_FROM?.trim()
      ? { fromEmail: env.OWNER_ALERT_FROM.trim() }
      : {}),
    includeSandbox: env.OWNER_ALERT_INCLUDE_SANDBOX === "true",
    ...(env.RESEND_API_KEY?.trim()
      ? { resendApiKey: env.RESEND_API_KEY.trim() }
      : {}),
    ...(env.OWNER_ALERT_WEBHOOK_URL?.trim()
      ? { webhookUrl: env.OWNER_ALERT_WEBHOOK_URL.trim() }
      : {}),
  };
  return {
    ...(env.ADMIN_STATS_SECRET?.trim()
      ? { adminStatsSecret: env.ADMIN_STATS_SECRET.trim() }
      : {}),
    annualPlansEnabled: env.ANNUAL_PLANS_ENABLED !== "false",
    automaticTax: env.STRIPE_AUTOMATIC_TAX === "true",
    database: env.DB,
    ...(env.SYNC_BILLING_INTERNAL_SECRET?.trim()
      ? { internalSyncSecret: env.SYNC_BILLING_INTERNAL_SECRET.trim() }
      : {}),
    isTooBusy: async (key) =>
      !(await env.MODEL_REQUESTS.limit({ key })).success,
    licencePrivateKey: createPrivateKey(env.LICENCE_PRIVATE_KEY),
    managedPayments: env.STRIPE_MANAGED_PAYMENTS === "true",
    ...(isOwnerAlertConfigured(ownerAlerts) || ownerAlerts.includeSandbox
      ? { ownerAlerts }
      : {}),
    ...(portalConfiguration ? { portalConfiguration } : {}),
    pricePlans,
    ...(env.SANDBOX_ACCESS_KEY
      ? { sandboxAccessKey: env.SANDBOX_ACCESS_KEY }
      : {}),
    ...(env.BRAVE_SEARCH_API_KEY || env.TAVILY_API_KEY
      ? {
          search: {
            ...(env.BRAVE_SEARCH_API_KEY
              ? { braveApiKey: env.BRAVE_SEARCH_API_KEY }
              : {}),
            ...(env.TAVILY_API_KEY ? { tavilyApiKey: env.TAVILY_API_KEY } : {}),
          },
        }
      : {}),
    mobileStores: {
      apple: {
        // Default true even in live mode so Apple App Review & TestFlight succeed
        // (sandbox purchases are isolated with a $0.25 cap and 24h licence lifetime).
        allowSandbox: env.APPLE_ALLOW_SANDBOX !== "false",
        ...(env.APPLE_API_ISSUER_ID
          ? { apiIssuerId: env.APPLE_API_ISSUER_ID }
          : {}),
        ...(env.APPLE_API_KEY_ID ? { apiKeyId: env.APPLE_API_KEY_ID } : {}),
        ...(env.APPLE_API_PRIVATE_KEY
          ? { apiPrivateKeyPem: env.APPLE_API_PRIVATE_KEY }
          : {}),
        ...(env.APPLE_BUNDLE_ID ? { bundleId: env.APPLE_BUNDLE_ID } : {}),
      },
      google: {
        ...(env.GOOGLE_PLAY_PACKAGE_NAME
          ? { packageName: env.GOOGLE_PLAY_PACKAGE_NAME }
          : {}),
        ...(env.GOOGLE_PLAY_PUBSUB_AUDIENCE
          ? { pubsubAudience: env.GOOGLE_PLAY_PUBSUB_AUDIENCE }
          : {}),
        ...(env.GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL
          ? {
              pubsubServiceAccountEmail:
                env.GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL,
            }
          : {}),
        ...(env.GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL
          ? { serviceAccountEmail: env.GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL }
          : {}),
        ...(env.GOOGLE_PLAY_SERVICE_ACCOUNT_PRIVATE_KEY
          ? {
              serviceAccountPrivateKeyPem:
                env.GOOGLE_PLAY_SERVICE_ACCOUNT_PRIVATE_KEY,
            }
          : {}),
        ...(env.GOOGLE_PLAY_WEBHOOK_SECRET
          ? { webhookSecret: env.GOOGLE_PLAY_WEBHOOK_SECRET }
          : {}),
      },
    },
    stripeSecretKey: env.STRIPE_SECRET_KEY,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
    suppliers,
    testMode,
  };
}

export type {
  OwnerAlertConfigV1,
  OwnerAlertEnvironmentV1,
  OwnerAlertEventTypeV1,
  OwnerAlertStoreV1,
  OwnerSubscriptionAlertV1,
} from "./owner-alerts.js";
export type { InternalBillingStatsV1 } from "./store.js";

export default {
  fetch(
    request: Request,
    env: BillingEnvironment,
    context: { waitUntil(work: Promise<unknown>): void },
  ): Promise<Response> {
    return createBillingHandler(billingOptionsFrom(env))(request, (work) =>
      context.waitUntil(work),
    );
  },
  scheduled(
    _event: unknown,
    env: Pick<BillingEnvironment, "DB">,
    context: { waitUntil(work: Promise<unknown>): void },
  ): void {
    context.waitUntil(tidyPasskeys(env.DB, Date.now()));
  },
};
