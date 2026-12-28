import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";

/**
 * Plans and the signed licence that proves one.
 *
 * The desktop app checks a licence with a public key built into the release,
 * so it works offline and the billing service learns nothing about how the app
 * is used. A licence never carries a name, an email address or a payment
 * detail.
 */

export type PlanIdV1 =
  "business" | "cloud_sync" | "personal" | "pro" | "professional";
export type PaidPlanIdV1 = Exclude<PlanIdV1, "personal">;

export interface PlanV1 {
  readonly id: PlanIdV1;
  /** The one place a plan's public name is written. */
  readonly name: string;
  readonly summary: string;
  readonly computersPerSeat: number;
  readonly maxSeats: number;
}

export const PLANS: Readonly<Record<PlanIdV1, PlanV1>> = {
  personal: {
    computersPerSeat: Number.POSITIVE_INFINITY,
    id: "personal",
    maxSeats: 1,
    name: "Personal",
    summary:
      "The complete desktop application with your own API keys, local models or optional free models.",
  },
  cloud_sync: {
    computersPerSeat: 3,
    id: "cloud_sync",
    maxSeats: 1,
    name: "Cloud Sync",
    summary:
      "End-to-end encrypted multi-computer sync, 30-day automatic daily backups (30 daily + 5 manual) and multi-PC phone link on up to three computers, plus the included free model (up to 40 requests or $0.05/UTC day).",
  },
  professional: {
    computersPerSeat: 3,
    id: "professional",
    maxSeats: 1,
    name: "Plus",
    summary:
      "AI models included each month plus encrypted Cloud Sync, 30-day automatic daily backups and the included free overflow model (up to 40 requests or $0.05/UTC day), for one person on up to three computers.",
  },
  pro: {
    computersPerSeat: 5,
    id: "pro",
    maxSeats: 1,
    name: "Pro",
    summary:
      "More than three times the monthly AI allowance on up to five computers, plus encrypted Cloud Sync, 365-day backups (30 daily + 12 monthly + 10 manual) and the included free overflow model (up to 40 requests or $0.05/UTC day).",
  },
  business: {
    computersPerSeat: 3,
    id: "business",
    maxSeats: 500,
    name: "Business",
    summary:
      "AI models included each month plus encrypted Cloud Sync, 365-day backups (30 daily + 12 monthly + 10 manual) and the included free overflow model (up to 40 requests or $0.05/UTC day), billed per seat on one invoice.",
  },
};

export type PaidPlanModelIdV1 =
  "deepseek-v4.1-flash" | "glm-5.3" | "kimi-k3.1-pro";

export type FreePlanModelIdV1 = "nemotron-3.5-lightning-free";

export type PlanModelIdV1 = PaidPlanModelIdV1 | FreePlanModelIdV1;

/**
 * The metered zero-retention models a paid plan includes, everyday one first.
 * Prices and suppliers are in `services/billing/src/models.ts`.
 */
export const PAID_PLAN_MODELS: readonly PaidPlanModelIdV1[] = [
  "deepseek-v4.1-flash",
  "glm-5.3",
  "kimi-k3.1-pro",
];

/**
 * Daily-capped zero-retention free models for opt-in starter users and paid
 * subscribers whose monthly or pacing allowance has been used.
 */
export const FREE_PLAN_MODELS: readonly FreePlanModelIdV1[] = [
  "nemotron-3.5-lightning-free",
];

/** Every model hosted by the Teyrin plan service. */
export const PLAN_MODELS: readonly PlanModelIdV1[] = [
  ...PAID_PLAN_MODELS,
  ...FREE_PLAN_MODELS,
];

export function isFreePlanModel(value: unknown): value is FreePlanModelIdV1 {
  return (
    typeof value === "string" &&
    (FREE_PLAN_MODELS as readonly string[]).includes(value)
  );
}

export function modelsForPlan(plan: PlanIdV1): readonly PlanModelIdV1[] {
  return plan === "personal" || plan === "cloud_sync"
    ? FREE_PLAN_MODELS
    : PLAN_MODELS;
}

export function isPaidPlanId(value: unknown): value is PaidPlanIdV1 {
  return (
    value === "business" ||
    value === "cloud_sync" ||
    value === "pro" ||
    value === "professional"
  );
}

export interface LicenceV1 {
  readonly v: 1;
  readonly subscriptionId: string;
  readonly deviceId: string;
  readonly plan: PaidPlanIdV1;
  readonly seats: number;
  /** All times are milliseconds since 1970. */
  readonly issuedAt: number;
  readonly paidThrough: number;
  /** The app must have renewed the licence by this time. */
  readonly expiresAt: number;
}

const PREFIX = "teyrin1";
const MAX_LICENCE_CHARS = 2_048;

/** A random id the app makes for itself; it is not derived from the machine. */
export function isDeviceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/u.test(value);
}

function parsePayload(value: unknown): LicenceV1 | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const time = (key: string): number | undefined => {
    const entry = raw[key];
    return typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0
      ? entry
      : undefined;
  };
  const { deviceId, plan, seats, subscriptionId } = raw;
  const issuedAt = time("issuedAt");
  const paidThrough = time("paidThrough");
  const expiresAt = time("expiresAt");
  if (
    raw["v"] !== 1 ||
    typeof subscriptionId !== "string" ||
    !/^[\w-]{1,80}$/u.test(subscriptionId) ||
    !isDeviceId(deviceId) ||
    !isPaidPlanId(plan) ||
    typeof seats !== "number" ||
    !Number.isInteger(seats) ||
    seats < 1 ||
    seats > PLANS[plan].maxSeats ||
    issuedAt === undefined ||
    paidThrough === undefined ||
    expiresAt === undefined ||
    expiresAt <= issuedAt
  ) {
    return undefined;
  }
  return {
    deviceId,
    expiresAt,
    issuedAt,
    paidThrough,
    plan,
    seats,
    subscriptionId,
    v: 1,
  };
}

export function signLicence(licence: LicenceV1, privateKey: KeyObject): string {
  const checked = parsePayload(licence);
  if (!checked) throw new Error("The licence is not valid.");
  const body = `${PREFIX}.${Buffer.from(JSON.stringify(checked), "utf8").toString("base64url")}`;
  const signature = sign(null, Buffer.from(body, "utf8"), privateKey);
  return `${body}.${signature.toString("base64url")}`;
}

/**
 * Checks the signature and shape. It does not check the dates: an expired
 * licence is still proof of which subscription to renew.
 */
export function verifyLicence(
  token: unknown,
  publicKey: KeyObject | string,
): LicenceV1 | undefined {
  if (typeof token !== "string" || token.length > MAX_LICENCE_CHARS) {
    return undefined;
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) return undefined;
  try {
    const key =
      typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
    if (key.asymmetricKeyType !== "ed25519") return undefined;
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    if (!verify(null, signed, key, Buffer.from(parts[2]!, "base64url"))) {
      return undefined;
    }
    return parsePayload(
      JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")),
    );
  } catch {
    return undefined;
  }
}

export interface FreePassV1 {
  readonly v: 1;
  readonly deviceId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

const FREE_PASS_PREFIX = "teyrinf1";

function parseFreePassPayload(value: unknown): FreePassV1 | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const time = (key: string): number | undefined => {
    const entry = raw[key];
    return typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0
      ? entry
      : undefined;
  };
  const { deviceId } = raw;
  const issuedAt = time("issuedAt");
  const expiresAt = time("expiresAt");
  if (
    raw["v"] !== 1 ||
    !isDeviceId(deviceId) ||
    issuedAt === undefined ||
    expiresAt === undefined ||
    expiresAt <= issuedAt
  ) {
    return undefined;
  }
  return {
    deviceId,
    expiresAt,
    issuedAt,
    v: 1,
  };
}

/**
 * Signs an anonymous free-starter pass with its own prefix so it can never be
 * accepted as a paid licence.
 */
export function signFreePass(pass: FreePassV1, privateKey: KeyObject): string {
  const checked = parseFreePassPayload(pass);
  if (!checked) throw new Error("The free pass is not valid.");
  const body = `${FREE_PASS_PREFIX}.${Buffer.from(JSON.stringify(checked), "utf8").toString("base64url")}`;
  const signature = sign(null, Buffer.from(body, "utf8"), privateKey);
  return `${body}.${signature.toString("base64url")}`;
}

export function verifyFreePass(
  token: unknown,
  publicKey: KeyObject | string,
): FreePassV1 | undefined {
  if (typeof token !== "string" || token.length > MAX_LICENCE_CHARS) {
    return undefined;
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== FREE_PASS_PREFIX) return undefined;
  try {
    const key =
      typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
    if (key.asymmetricKeyType !== "ed25519") return undefined;
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    if (!verify(null, signed, key, Buffer.from(parts[2]!, "base64url"))) {
      return undefined;
    }
    return parseFreePassPayload(
      JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")),
    );
  } catch {
    return undefined;
  }
}

export function isFreePassActive(pass: FreePassV1, now: number): boolean {
  return now < pass.expiresAt;
}

export type LicenceStateV1 = "active" | "ended" | "grace";

/** "grace" covers a late payment or a computer that has been offline. */
export function licenceState(licence: LicenceV1, now: number): LicenceStateV1 {
  if (now >= licence.expiresAt) return "ended";
  return now < licence.paidThrough ? "active" : "grace";
}
