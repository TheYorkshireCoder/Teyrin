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
  executeCloudSearch,
  parseCloudSearchRequest,
  type CloudSearchCredentialsV1,
} from "./search.js";
import {
  BillingStore,
  type SqlDatabase,
  type SubscriptionRow,
} from "./store.js";
import {
  isSupplierConfigured,
  orderRoutes,
  runWithFailover,
  isSupplierKind,
  type SupplierKind,
  type SupplierRoute,
  type UpstreamSuppliers,
} from "./suppliers.js";

/** How long a computer can stay offline, and how long a late payment has. */
const RENEW_WITHIN_MS = 30 * DAY_MS;
const LATE_PAYMENT_MS = 14 * DAY_MS;
const FREE_PASS_LIFETIME_MS = 7 * DAY_MS;
const TOP_UP_LINK_LIFETIME_MS = 30 * 60_000;
const CODE_LIFETIME_MS = DAY_MS;
const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_WEBHOOK_BYTES = 256 * 1024;
/** Room for a long chat with a few pictures in it. */
const MAX_MODEL_REQUEST_BYTES = 12 * 1024 * 1024;
/** No 0, 1, I or O. 32 letters, so 20 of them carry 100 bits. */
const CODE_LETTERS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export interface BillingOptions {
  /** Whether annual billing intervals are offered publicly (defaults true when omitted). */
  readonly annualPlansEnabled?: boolean;
  readonly automaticTax?: boolean;
  readonly database: SqlDatabase;
  readonly fetcher?: typeof fetch;
  readonly licencePrivateKey: KeyObject;
  /** True when a subscription or free-pass client has asked too often. */
  readonly isTooBusy?: (key: string) => Promise<boolean>;
  readonly managedPayments?: boolean;
  /** Legacy Cloudflare Workers AI binding (wrapped as a fallback supplier). */
  readonly models?: ModelSupplier;
  readonly now?: () => number;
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
  /** Multi-provider zero-retention supplier configuration. */
  readonly suppliers?: UpstreamSuppliers;
  readonly testMode: boolean;
}

class Refusal extends Error {
  public constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Readonly<Record<string, unknown>>,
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

  function hasEnded(row: SubscriptionRow): boolean {
    return (
      row.status === "canceled" ||
      row.status === "paused" ||
      row.status === "incomplete_expired" ||
      now() >= row.paid_through + LATE_PAYMENT_MS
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
    return json(200, {
      licence: signLicence(
        {
          deviceId,
          expiresAt: Math.min(
            issuedAt + RENEW_WITHIN_MS,
            row.paid_through + LATE_PAYMENT_MS,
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
      );
    } catch (error) {
      await onSettle(0, false);
      throw error;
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
        Promise.all(
          freeGuards.map((guard) =>
            store.settleFreeSpending({
              cost,
              dayKey: day.key,
              refundRequest: !ok,
              reserved: reservedResult.reserved,
              subjectHash: guard.subjectHash,
            }),
          ),
        ).then(async () => {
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
    if (!(await store.isWithinLimit(row.id, deviceId, computerLimit(row)))) {
      throw tooManyComputers();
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
        store.settleFreeSpending({
          cost,
          dayKey: day.key,
          refundRequest: !ok,
          reserved: reservedResult.reserved,
          subjectHash,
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
        "Cloud Sync includes encrypted multi-computer sync and the included free model (up to 40 calls or $0.05 per UTC day). Upgrade to Plus or Pro in Settings to include paid hosted models.",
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

  async function webhook(request: Request): Promise<Response> {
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
    const chargeLinks = readChargeLinkEvents(parsed);
    for (const link of chargeLinks) {
      const linkedSubId = await store.recordChargeLink({ ...link, now: now() });
      if (linkedSubId) {
        await store.reconcilePendingRefundsForSubscriptionCharge(
          [link.paymentIntent, link.chargeId, link.invoiceId],
          now(),
        );
      }
    }
    const change = readSubscriptionEvent(parsed, options.pricePlans);
    if (change) {
      await store.apply(change, {
        allowanceMicroUsd:
          change.seats * ALLOWANCE_PER_SEAT_BY_PLAN[change.plan],
        now: now(),
      });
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
            const revokedSubIds = await store.revokeSubscriptionByCharge({
              ...(refund.chargeId ? { chargeId: refund.chargeId } : {}),
              ...(refund.customerId ? { customerId: refund.customerId } : {}),
              eventAt: refund.eventAt,
              ...(refund.invoiceId ? { invoiceId: refund.invoiceId } : {}),
              now: now(),
              ...(refund.transactionId
                ? { paymentIntent: refund.transactionId }
                : {}),
              reason: refund.adjustmentId,
              ...(resolvedPeriodEnd !== undefined ? { resolvedPeriodEnd } : {}),
            });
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
  const SEARCH_GLOBAL_DAILY_REQUESTS = 2_500;

  async function search(request: Request): Promise<Response> {
    const token = /^Bearer (\S+)$/u.exec(
      request.headers.get("Authorization") ?? "",
    )?.[1];
    if (!token) {
      throw new Refusal(
        401,
        "auth_required",
        "Sign in with a Teyrin plan or free pass to use cloud search.",
      );
    }
    const nowMs = now();
    const day = dayWindow(nowMs);
    let subjectGuard: {
      readonly dayKey: number;
      readonly maxBudget: number;
      readonly maxRequests: number;
      readonly reserve: number;
      readonly subjectHash: string;
    };
    let isFreeSubject = false;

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
      isFreeSubject = true;
      subjectGuard = {
        dayKey: day.key,
        maxBudget: SEARCH_FREE_DAILY_REQUESTS * SEARCH_UNIT_MICRO_USD,
        maxRequests: SEARCH_FREE_DAILY_REQUESTS,
        reserve: SEARCH_UNIT_MICRO_USD,
        subjectHash: sha256(`search:free:dev:${freePass.deviceId}`),
      };
    } else {
      const { deviceId, row } = await fromLicence(token);
      requireCurrent(row);
      if (!(await store.isWithinLimit(row.id, deviceId, computerLimit(row)))) {
        throw tooManyComputers();
      }
      if (await options.isTooBusy?.(`search:sub:${row.id}`)) {
        throw busy();
      }
      subjectGuard = {
        dayKey: day.key,
        maxBudget: SEARCH_PAID_DAILY_REQUESTS * SEARCH_UNIT_MICRO_USD,
        maxRequests: SEARCH_PAID_DAILY_REQUESTS,
        reserve: SEARCH_UNIT_MICRO_USD,
        subjectHash: sha256(`search:paid:sub:${row.id}`),
      };
    }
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

    const globalGuard = {
      dayKey: day.key,
      maxBudget: SEARCH_GLOBAL_DAILY_REQUESTS * SEARCH_UNIT_MICRO_USD,
      maxRequests: SEARCH_GLOBAL_DAILY_REQUESTS,
      reason: "global_search_cap",
      reserve: SEARCH_UNIT_MICRO_USD,
      subjectHash: sha256("search:global"),
    };
    const reserved = await store.reserveFreeSpendingMulti([
      subjectGuard,
      globalGuard,
    ]);
    if (!reserved.ok) {
      if (reserved.reason === "global_search_cap") {
        throw new Refusal(
          503,
          "search_daily_budget_exhausted",
          "Teyrin Cloud search reached today's safety cap. Built-in fallback search remains available.",
          { resetsAt: day.resetsAt },
        );
      }
      throw new Refusal(
        429,
        isFreeSubject ? "search_free_daily_limit" : "search_daily_limit",
        isFreeSubject
          ? "Today's free cloud search allowance is used up. Built-in search still works, or upgrade for a higher daily allowance."
          : "Today's cloud search allowance is used up. It resets tomorrow UTC, and built-in fallback search still works.",
        { resetsAt: day.resetsAt },
      );
    }

    const refundSearch = async () => {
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
      ]);
    };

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
    if (key === "POST /v1/webhooks/stripe") return webhook(request);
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
      const code = newActivationCode();
      const expiresAt = now() + CODE_LIFETIME_MS;
      await store.saveCode({
        codeHash: sha256(code.replaceAll("-", "")),
        expiresAt,
        now: now(),
        subscriptionId: row.id,
      });
      return json(200, { code, expiresAt });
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
    if (key === "POST /v1/search") {
      return search(request);
    }
    if (key === "POST /v1/usage") return usage(request);
    if (key === "POST /v1/portal") {
      const { row } = await fromLicence((await readBody(request))["licence"]);
      return portal(row);
    }
    throw new Refusal(404, "not_found", "Not found.");
  }

  return async (request, waitUntil = (work) => void work.catch(() => {})) => {
    try {
      return await route(request, waitUntil);
    } catch (error) {
      if (error instanceof Refusal) {
        return json(error.status, {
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
  };
}

/** Values set in Cloudflare. Those marked secret never go in wrangler.toml. */
export interface BillingEnvironment {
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
  /** Secret (optional). Enables Tavily web & image search on `/v1/search`. */
  readonly TAVILY_API_KEY?: string;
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
  return {
    annualPlansEnabled: env.ANNUAL_PLANS_ENABLED !== "false",
    automaticTax: env.STRIPE_AUTOMATIC_TAX === "true",
    database: env.DB,
    isTooBusy: async (key) =>
      !(await env.MODEL_REQUESTS.limit({ key })).success,
    licencePrivateKey: createPrivateKey(env.LICENCE_PRIVATE_KEY),
    managedPayments: env.STRIPE_MANAGED_PAYMENTS === "true",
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
    stripeSecretKey: env.STRIPE_SECRET_KEY,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
    suppliers,
    testMode,
  };
}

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
};
