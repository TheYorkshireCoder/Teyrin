import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type * as LicensingModule from "@teyrin/licensing" with {
  "resolution-mode": "import",
};

import type { PasskeyActionV1 } from "./passkey-sign-in.js";
import { writePrivateFile } from "./private-files.js";

/**
 * The owner's Teyrin plan (and optional zero-retention free starter models).
 *
 * Nothing already in the app depends on this: without a plan or opted-in free
 * models, offline or with the billing service gone, Teyrin works exactly as
 * before. Paying happens on a web page the owner opens and completes; there is
 * no tool for it, so a model can neither see nor start any of this.
 */
export const BILLING_CHANNEL_FILE = join(
  "dist",
  "main",
  "billing-channel.json",
);

const REQUEST_TIMEOUT_MS = 20_000;
export const CLOUD_SEARCH_PASS_TIMEOUT_MS = 1_500;
export const CLOUD_SEARCH_PASS_FAILURE_COOLDOWN_MS = 10 * 60_000;
const MAX_ANSWER_CHARS = 16_384;
/** Renewing more often than this tells the billing service more than it needs. */
const RENEW_AFTER_MS = 7 * 24 * 60 * 60_000;

export interface BillingChannelV1 {
  readonly publicKeyPem: string;
  readonly schemaVersion: 1;
  readonly serviceUrl: string;
}

export function readBillingChannel(
  appPath: string,
): BillingChannelV1 | undefined {
  try {
    const value = JSON.parse(
      readFileSync(join(appPath, BILLING_CHANNEL_FILE), "utf8"),
    ) as Record<string, unknown>;
    const { publicKeyPem, schemaVersion, serviceUrl } = value;
    if (
      schemaVersion !== 1 ||
      typeof publicKeyPem !== "string" ||
      !publicKeyPem.includes("BEGIN PUBLIC KEY") ||
      typeof serviceUrl !== "string" ||
      new URL(serviceUrl).protocol !== "https:"
    ) {
      return undefined;
    }
    return { publicKeyPem, schemaVersion, serviceUrl };
  } catch {
    return undefined;
  }
}

export type BillingIntervalV1 = "annual" | "monthly";

export interface PlanCatalogEntryV1 {
  readonly computersPerSeat: number;
  readonly id: "business" | "cloud_sync" | "pro" | "professional";
  readonly intervals: readonly BillingIntervalV1[];
  readonly maxSeats: number;
  readonly models: readonly string[];
  readonly name: string;
  readonly summary: string;
}

export interface PlanCatalogV1 {
  readonly freeModels: readonly string[];
  readonly freeModelsAvailable: boolean;
  readonly plans: readonly PlanCatalogEntryV1[];
  readonly topUpAvailable: boolean;
}

export interface SubscriptionViewV1 {
  /** False in a build that has no billing service: the card is not shown. */
  readonly available: boolean;
  readonly freeModelsEnabled?: boolean;
  readonly paidThrough?: number;
  readonly planId?:
    "business" | "cloud_sync" | "personal" | "pro" | "professional";
  readonly planName: string;
  readonly schemaVersion: 1;
  readonly seats?: number;
  readonly state: "active" | "ended" | "grace" | "none" | "waiting";
}

/** What a chat needs to use the models in the plan. */
export interface PlanModelAccessV1 {
  /** True when this build was packaged with a billing service endpoint. */
  readonly available?: boolean;
  /**
   * Optional request-scoped Teyrin Cloud `/v1/search` bearer token (paid
   * subscription licence or cached/minted free-pass token) when this build was
   * packaged with a trusted HTTPS billing service URL. Never throws and makes
   * zero network calls when no billing channel is configured.
   */
  cloudSearchAccess?(): Promise<
    { readonly bearerToken: string; readonly serviceUrl: string } | undefined
  >;
  /** Undefined without a current plan or opted-in free pass. Reads nothing from disk. */
  current():
    | { readonly endpoint: string; readonly models: readonly string[] }
    | undefined;
  /** Optional active prepaid consent headers sent with plan requests. */
  topUpConsentHeaders?(): Readonly<Record<string, string>> | undefined;
  /** The proof sent with each request. It stays in the main process. */
  licence(): Promise<string>;
}

export interface PlanWindowUsageV2 {
  readonly heldMicroUsd: number;
  readonly limitMicroUsd: number;
  readonly remainingMicroUsd: number;
  readonly resetsAt: number;
  readonly settledMicroUsd: number;
}

export interface PlanTopUpUsageV2 {
  readonly availableMicroUsd: number;
  readonly balanceMicroUsd: number;
  readonly heldMicroUsd: number;
}

export interface PlanFreeUsageV2 {
  readonly limitMicroUsd: number;
  readonly poolStatus:
    | "available"
    | "ip_limit_reached"
    | "overflow_limit_reached"
    | "personal_limit_reached"
    | "shared_pool_exhausted";
  readonly remainingMicroUsd: number;
  readonly requestsLimit: number;
  readonly requestsUsed: number;
  readonly resetsAt: number;
  readonly usedMicroUsd: number;
}

export interface TopUpConsentV1 {
  readonly capMicroUsd: number;
  readonly consentId: string;
  readonly expiresAt: number;
}

export interface PlanUsageV1 {
  readonly asOf?: number;
  readonly fiveHour?: PlanWindowUsageV2;
  readonly fiveHourResetsAt?: number;
  readonly fiveHourUsedPercent?: number;
  readonly free?: PlanFreeUsageV2;
  readonly freeResetsAt?: number;
  readonly freeUsedPercent?: number;
  readonly limitingWindow?:
    | "five_hour"
    | "free_ip"
    | "free_overflow"
    | "free_pass"
    | "free_pool"
    | "monthly"
    | "none"
    | "weekly";
  readonly mode?: "free" | "paid";
  readonly monthly?: PlanWindowUsageV2;
  readonly planId?: "business" | "cloud_sync" | "pro" | "professional";
  readonly resetsAt: number;
  readonly schemaVersion?: 2;
  readonly seats?: number;
  readonly topUp?: PlanTopUpUsageV2;
  readonly topUpBalanceUsd?: number;
  readonly usedPercent: number;
  readonly weekly?: PlanWindowUsageV2;
  readonly weeklyResetsAt?: number;
  readonly weeklyUsedPercent?: number;
}

interface SavedV1 {
  readonly claim?: string;
  readonly deviceId: string;
  readonly freeModelsEnabled?: boolean;
  readonly freePass?: string;
  readonly licence?: string;
  readonly previousLicence?: string;
  readonly schemaVersion: 1;
}

export interface SubscriptionOptions {
  readonly channel: BillingChannelV1 | undefined;
  readonly cloudSearchPassTimeoutMs?: number;
  readonly encryption: {
    decryptString(value: Buffer): string;
    encryptString(value: string): Buffer;
  };
  readonly fetcher?: typeof fetch;
  readonly file: string;
  readonly now?: () => number;
  readonly openExternal: (url: string) => Promise<void>;
}

class BillingAnswerError extends Error {
  public constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class SubscriptionRuntime implements PlanModelAccessV1 {
  readonly #cloudSearchPassTimeoutMs: number;
  readonly #options: SubscriptionOptions;
  readonly #licensing: typeof LicensingModule;
  readonly #now: () => number;
  /** The licence last read or saved, for questions that can't wait. */
  #latest: LicensingModule.LicenceV1 | undefined;
  /** Whether the owner opted into anonymous free starter models. */
  #freeModelsEnabled = false;
  /** Cooldown expiry (ms) after a failed/stalled cloud-search free-pass mint. */
  #cloudSearchPassFailureUntilMs: number | undefined;
  /** Optional explicit owner-authorised prepaid spending cap (never automatic). */
  #topUpConsent: TopUpConsentV1 | undefined;
  /** One change at a time, so two clicks can't overwrite each other. */
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(
    options: SubscriptionOptions,
    licensing: typeof LicensingModule,
  ) {
    this.#options = options;
    this.#licensing = licensing;
    this.#now = options.now ?? Date.now;
    this.#cloudSearchPassTimeoutMs =
      typeof options.cloudSearchPassTimeoutMs === "number" &&
      Number.isFinite(options.cloudSearchPassTimeoutMs) &&
      options.cloudSearchPassTimeoutMs > 0
        ? options.cloudSearchPassTimeoutMs
        : CLOUD_SEARCH_PASS_TIMEOUT_MS;
  }

  static async create(
    options: SubscriptionOptions,
  ): Promise<SubscriptionRuntime> {
    const runtime = new SubscriptionRuntime(
      options,
      await import("@teyrin/licensing"),
    );
    // A plan that can't be read is reported by the plan card, not here.
    if (options.channel) await runtime.status().catch(() => undefined);
    return runtime;
  }

  public get available(): boolean {
    return this.#options.channel !== undefined;
  }

  current(): ReturnType<PlanModelAccessV1["current"]> {
    if (!this.#options.channel) return undefined;
    const now = this.#now();
    const licence = this.#latest;
    if (licence && this.#licensing.licenceState(licence, now) !== "ended") {
      return {
        endpoint: this.#url("v1/chat/completions").href,
        models: this.#licensing.modelsForPlan(licence.plan),
      };
    }
    if (this.#freeModelsEnabled) {
      return {
        endpoint: this.#url("v1/chat/completions").href,
        models: this.#licensing.FREE_PLAN_MODELS,
      };
    }
    return undefined;
  }

  /** Not in turn: a chat must not wait for a slow renewal. */
  async licence(): Promise<string> {
    const saved = await this.#load();
    const { licence, token } = this.#licence(saved);
    if (
      licence &&
      token &&
      this.#licensing.licenceState(licence, this.#now()) !== "ended"
    ) {
      return token;
    }
    if (saved.freeModelsEnabled) {
      const existing = this.#freePass(saved);
      if (
        existing.pass &&
        existing.token &&
        this.#licensing.isFreePassActive(existing.pass, this.#now())
      ) {
        return existing.token;
      }
      const next = await this.#issueAndSaveFreePass(saved);
      return next.freePass!;
    }
    throw new Error("This computer has no plan.");
  }

  /**
   * Provides a valid paid licence or opted-in cached/minted free-pass bearer
   * token for Teyrin Cloud commercial search (`POST /v1/search`) strictly on an
   * opt-in basis:
   * - Active paid plan -> returns paid licence immediately (0 network calls).
   * - Free Starter NOT opted in (`saved.freeModelsEnabled !== true`) ->
   *   returns `undefined` immediately with ZERO billing network calls.
   * - Opted into Free Starter -> returns active cached `saved.freePass` (0
   *   network calls), or checks the 10-minute failure cooldown, or mints a
   *   free pass with a strict 1,500ms timeout (recording cooldown on failure).
   */
  async cloudSearchAccess(): Promise<
    { readonly bearerToken: string; readonly serviceUrl: string } | undefined
  > {
    const { channel } = this.#options;
    if (!channel) return undefined;
    let serviceOrigin: string;
    try {
      const parsed = new URL(channel.serviceUrl);
      if (parsed.protocol !== "https:") return undefined;
      serviceOrigin = parsed.origin;
    } catch {
      return undefined;
    }
    try {
      const saved = await this.#load();
      const now = this.#now();
      const { licence, token } = this.#licence(saved);
      if (
        licence &&
        token &&
        this.#licensing.licenceState(licence, now) !== "ended"
      ) {
        return { bearerToken: token, serviceUrl: serviceOrigin };
      }
      if (saved.freeModelsEnabled !== true) {
        return undefined;
      }
      const existingPass = this.#freePass(saved);
      if (
        existingPass.pass &&
        existingPass.token &&
        this.#licensing.isFreePassActive(existingPass.pass, now)
      ) {
        return { bearerToken: existingPass.token, serviceUrl: serviceOrigin };
      }
      if (
        this.#cloudSearchPassFailureUntilMs !== undefined &&
        now < this.#cloudSearchPassFailureUntilMs
      ) {
        return undefined;
      }
      const minted = await this.#inTurn(async () => {
        const latestSaved = await this.#load();
        const turnNow = this.#now();
        const latestLic = this.#licence(latestSaved);
        if (
          latestLic.licence &&
          latestLic.token &&
          this.#licensing.licenceState(latestLic.licence, turnNow) !== "ended"
        ) {
          return latestLic.token;
        }
        if (latestSaved.freeModelsEnabled !== true) {
          return undefined;
        }
        const latestPass = this.#freePass(latestSaved);
        if (
          latestPass.pass &&
          latestPass.token &&
          this.#licensing.isFreePassActive(latestPass.pass, turnNow)
        ) {
          return latestPass.token;
        }
        if (
          this.#cloudSearchPassFailureUntilMs !== undefined &&
          turnNow < this.#cloudSearchPassFailureUntilMs
        ) {
          return undefined;
        }
        try {
          const answer = await this.#ask(
            "free-pass",
            { deviceId: latestSaved.deviceId },
            { timeoutMs: this.#cloudSearchPassTimeoutMs },
          );
          const next: SavedV1 = {
            ...latestSaved,
            freePass: String(answer["freePass"]),
            schemaVersion: 1,
          };
          if (!this.#freePass(next).pass) {
            this.#cloudSearchPassFailureUntilMs =
              this.#now() + CLOUD_SEARCH_PASS_FAILURE_COOLDOWN_MS;
            return undefined;
          }
          await this.#save(next);
          this.#cloudSearchPassFailureUntilMs = undefined;
          return next.freePass;
        } catch {
          this.#cloudSearchPassFailureUntilMs =
            this.#now() + CLOUD_SEARCH_PASS_FAILURE_COOLDOWN_MS;
          return undefined;
        }
      });
      return minted?.trim()
        ? { bearerToken: minted.trim(), serviceUrl: serviceOrigin }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Returns active/grace paid subscription licence details for Cloud Sync.
   * Never returns an anonymous free starter pass.
   */
  async paidLicence(): Promise<
    | {
        readonly deviceId: string;
        readonly planId: LicensingModule.PaidPlanIdV1;
        readonly planName: string;
        readonly state: "active" | "grace";
        readonly token: string;
      }
    | undefined
  > {
    const saved = await this.#load();
    const { licence, token } = this.#licence(saved);
    if (!licence || !token) return undefined;
    const state = this.#licensing.licenceState(licence, this.#now());
    if (state === "ended") return undefined;
    return {
      deviceId: licence.deviceId,
      planId: licence.plan,
      planName: this.#licensing.PLANS[licence.plan].name,
      state,
      token,
    };
  }

  /**
   * Returns any genuine Ed25519-signed subscription licence stored on this
   * computer — active, grace, or ended (`previousLicence`) — so customers can
   * ALWAYS delete their online synced data even after a plan ends (Finding #7).
   */
  async anyLicenceForDeletion(): Promise<
    { readonly deviceId: string; readonly token: string } | undefined
  > {
    const { channel } = this.#options;
    if (!channel) return undefined;
    const saved = await this.#load();
    for (const candidate of [saved.licence, saved.previousLicence]) {
      if (!candidate) continue;
      const verified = this.#licensing.verifyLicence(
        candidate,
        channel.publicKeyPem,
      );
      if (verified?.deviceId === saved.deviceId) {
        return { deviceId: verified.deviceId, token: candidate };
      }
    }
    return undefined;
  }

  /** Available plans, intervals, free models, and top-up status from billing. */
  async plans(): Promise<PlanCatalogV1> {
    if (!this.#options.channel) {
      return {
        freeModels: [],
        freeModelsAvailable: false,
        plans: [],
        topUpAvailable: false,
      };
    }
    const answer = await this.#askGet("plans");
    const plans = Array.isArray(answer["plans"])
      ? (answer["plans"] as PlanCatalogEntryV1[])
      : [];
    const freeModels = Array.isArray(answer["freeModels"])
      ? (answer["freeModels"] as string[])
      : [];
    return {
      freeModels,
      freeModelsAvailable: answer["freeModelsAvailable"] === true,
      plans,
      topUpAvailable: answer["topUpAvailable"] === true,
    };
  }

  /** Opts into or out of anonymous zero-retention free starter models. */
  setFreeModelsEnabled(enabled: boolean): Promise<SubscriptionViewV1> {
    return this.#inTurn(async () => {
      this.#cloudSearchPassFailureUntilMs = undefined;
      const saved = await this.#load();
      if (!enabled) {
        const next: SavedV1 = {
          ...(saved.claim ? { claim: saved.claim } : {}),
          deviceId: saved.deviceId,
          ...(saved.licence ? { licence: saved.licence } : {}),
          ...(saved.previousLicence
            ? { previousLicence: saved.previousLicence }
            : {}),
          schemaVersion: 1,
        };
        await this.#save(next);
        return this.#view(next);
      }
      const next = await this.#issueAndSaveFreePass({
        ...saved,
        freeModelsEnabled: true,
      });
      return this.#view(next);
    });
  }

  /** Explicitly authorises capped extra-credit spend for up to 24 hours. */
  setTopUpConsent(capUsd: number, ttlMs = 60 * 60_000): TopUpConsentV1 {
    if (!Number.isFinite(capUsd) || capUsd <= 0 || capUsd > 100) {
      throw new Error("Choose a spending cap between $0.01 and $100.00.");
    }
    const boundedTtl = Math.max(
      60_000,
      Math.min(24 * 60 * 60_000, Math.round(ttlMs)),
    );
    const consent: TopUpConsentV1 = {
      capMicroUsd: Math.round(capUsd * 1_000_000),
      consentId: randomBytes(16).toString("hex"),
      expiresAt: this.#now() + boundedTtl,
    };
    this.#topUpConsent = consent;
    return consent;
  }

  /** Clears any active prepaid extra-credit consent immediately. */
  clearTopUpConsent(): void {
    this.#topUpConsent = undefined;
  }

  /** Active unexpired prepaid consent headers for model requests, if any. */
  topUpConsentHeaders(): Readonly<Record<string, string>> | undefined {
    const consent = this.#topUpConsent;
    if (!consent || consent.expiresAt <= this.#now()) {
      this.#topUpConsent = undefined;
      return undefined;
    }
    return {
      "X-Teyrin-TopUp-Cap-MicroUsd": String(consent.capMicroUsd),
      "X-Teyrin-TopUp-Consent-Id": consent.consentId,
      "X-Teyrin-TopUp-Expires-At": String(consent.expiresAt),
    };
  }

  /** Returns active unexpired prepaid consent for display in Settings. */
  getTopUpConsent(): TopUpConsentV1 | undefined {
    const consent = this.#topUpConsent;
    if (!consent || consent.expiresAt <= this.#now()) {
      this.#topUpConsent = undefined;
      return undefined;
    }
    return consent;
  }

  /** How much of the plan's included AI (or daily free allowance) is used. */
  async usage(): Promise<PlanUsageV1> {
    const saved = await this.#load();
    const { licence, token } = this.#licence(saved);
    const hasActiveLicence =
      licence &&
      token &&
      this.#licensing.licenceState(licence, this.#now()) !== "ended";

    const payload = hasActiveLicence
      ? { licence: token }
      : saved.freeModelsEnabled
        ? { freePass: await this.licence() }
        : undefined;
    if (!payload) throw new Error("This computer has no plan.");

    const raw = await this.#ask("usage", payload);
    const { resetsAt, usedPercent } = raw;
    if (
      typeof resetsAt !== "number" ||
      !Number.isSafeInteger(resetsAt) ||
      typeof usedPercent !== "number" ||
      !(usedPercent >= 0 && usedPercent <= 100)
    ) {
      throw new Error("The billing service gave an answer Teyrin can't use.");
    }
    const optionalPct = (key: string): number | undefined => {
      const val = raw[key];
      return typeof val === "number" && val >= 0 && val <= 100
        ? val
        : undefined;
    };
    const optionalTime = (key: string): number | undefined => {
      const val = raw[key];
      return typeof val === "number" && Number.isSafeInteger(val)
        ? val
        : undefined;
    };
    const fiveHourUsedPercent = optionalPct("fiveHourUsedPercent");
    const fiveHourResetsAt = optionalTime("fiveHourResetsAt");
    const weeklyUsedPercent = optionalPct("weeklyUsedPercent");
    const weeklyResetsAt = optionalTime("weeklyResetsAt");
    const freeUsedPercent = optionalPct("freeUsedPercent");
    const freeResetsAt = optionalTime("freeResetsAt");
    const topUpBalanceUsd =
      typeof raw["topUpBalanceUsd"] === "number" &&
      Number.isFinite(raw["topUpBalanceUsd"]) &&
      raw["topUpBalanceUsd"] >= 0
        ? raw["topUpBalanceUsd"]
        : undefined;
    const mode =
      raw["mode"] === "free" || raw["mode"] === "paid"
        ? raw["mode"]
        : undefined;
    const parseWindow = (key: string): PlanWindowUsageV2 | undefined => {
      const obj = raw[key];
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        return undefined;
      }
      const w = obj as Record<string, unknown>;
      if (
        typeof w["limitMicroUsd"] !== "number" ||
        typeof w["settledMicroUsd"] !== "number" ||
        typeof w["heldMicroUsd"] !== "number" ||
        typeof w["remainingMicroUsd"] !== "number" ||
        typeof w["resetsAt"] !== "number"
      ) {
        return undefined;
      }
      return {
        heldMicroUsd: w["heldMicroUsd"],
        limitMicroUsd: w["limitMicroUsd"],
        remainingMicroUsd: w["remainingMicroUsd"],
        resetsAt: w["resetsAt"],
        settledMicroUsd: w["settledMicroUsd"],
      };
    };
    const parseTopUp = (): PlanTopUpUsageV2 | undefined => {
      const obj = raw["topUp"];
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        return undefined;
      }
      const t = obj as Record<string, unknown>;
      if (
        typeof t["balanceMicroUsd"] !== "number" ||
        typeof t["heldMicroUsd"] !== "number" ||
        typeof t["availableMicroUsd"] !== "number"
      ) {
        return undefined;
      }
      return {
        availableMicroUsd: t["availableMicroUsd"],
        balanceMicroUsd: t["balanceMicroUsd"],
        heldMicroUsd: t["heldMicroUsd"],
      };
    };
    const parseFree = (): PlanFreeUsageV2 | undefined => {
      const obj = raw["free"];
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        return undefined;
      }
      const f = obj as Record<string, unknown>;
      const status = f["poolStatus"];
      if (
        typeof f["limitMicroUsd"] !== "number" ||
        typeof f["usedMicroUsd"] !== "number" ||
        typeof f["remainingMicroUsd"] !== "number" ||
        typeof f["requestsUsed"] !== "number" ||
        typeof f["requestsLimit"] !== "number" ||
        typeof f["resetsAt"] !== "number" ||
        (status !== "available" &&
          status !== "ip_limit_reached" &&
          status !== "overflow_limit_reached" &&
          status !== "personal_limit_reached" &&
          status !== "shared_pool_exhausted")
      ) {
        return undefined;
      }
      return {
        limitMicroUsd: f["limitMicroUsd"],
        poolStatus: status,
        remainingMicroUsd: f["remainingMicroUsd"],
        requestsLimit: f["requestsLimit"],
        requestsUsed: f["requestsUsed"],
        resetsAt: f["resetsAt"],
        usedMicroUsd: f["usedMicroUsd"],
      };
    };
    const asOf = optionalTime("asOf");
    const monthly = parseWindow("monthly");
    const fiveHour = parseWindow("fiveHour");
    const weekly = parseWindow("weekly");
    const topUp = parseTopUp();
    const free = parseFree();
    const limitingWindowRaw = raw["limitingWindow"];
    const limitingWindow =
      limitingWindowRaw === "none" ||
      limitingWindowRaw === "monthly" ||
      limitingWindowRaw === "five_hour" ||
      limitingWindowRaw === "weekly" ||
      limitingWindowRaw === "free_pass" ||
      limitingWindowRaw === "free_ip" ||
      limitingWindowRaw === "free_pool" ||
      limitingWindowRaw === "free_overflow"
        ? limitingWindowRaw
        : undefined;
    const planIdRaw = raw["planId"];
    const planId =
      planIdRaw === "cloud_sync" ||
      planIdRaw === "professional" ||
      planIdRaw === "pro" ||
      planIdRaw === "business"
        ? planIdRaw
        : undefined;
    return {
      ...(asOf !== undefined ? { asOf } : {}),
      ...(fiveHour ? { fiveHour } : {}),
      ...(fiveHourResetsAt !== undefined ? { fiveHourResetsAt } : {}),
      ...(fiveHourUsedPercent !== undefined ? { fiveHourUsedPercent } : {}),
      ...(free ? { free } : {}),
      ...(freeResetsAt !== undefined ? { freeResetsAt } : {}),
      ...(freeUsedPercent !== undefined ? { freeUsedPercent } : {}),
      ...(limitingWindow ? { limitingWindow } : {}),
      ...(mode ? { mode } : {}),
      ...(monthly ? { monthly } : {}),
      ...(planId ? { planId } : {}),
      resetsAt,
      ...(raw["schemaVersion"] === 2 ? { schemaVersion: 2 as const } : {}),
      ...(typeof raw["seats"] === "number" ? { seats: raw["seats"] } : {}),
      ...(topUp ? { topUp } : {}),
      ...(topUpBalanceUsd !== undefined ? { topUpBalanceUsd } : {}),
      usedPercent,
      ...(weekly ? { weekly } : {}),
      ...(weeklyResetsAt !== undefined ? { weeklyResetsAt } : {}),
      ...(weeklyUsedPercent !== undefined ? { weeklyUsedPercent } : {}),
    };
  }

  status(): Promise<SubscriptionViewV1> {
    return this.#inTurn(async () => this.#view(await this.#load()));
  }

  /** Opens the payment page. The page gets a hash; only this app can claim. */
  subscribe(input: {
    readonly interval?: unknown;
    readonly plan: unknown;
    readonly seats: unknown;
    readonly startFresh?: unknown;
  }): Promise<SubscriptionViewV1> {
    return this.#inTurn(async () => {
      const { interval, plan, seats, startFresh } = input;
      const resolvedInterval: BillingIntervalV1 =
        interval === "annual" ? "annual" : "monthly";
      if (
        !this.#licensing.isPaidPlanId(plan) ||
        typeof seats !== "number" ||
        !Number.isInteger(seats) ||
        seats < 1 ||
        seats > this.#licensing.PLANS[plan].maxSeats
      ) {
        throw new Error("Choose a plan and a number of seats.");
      }
      const saved = await this.#load();
      const { licence } = this.#licence(saved);
      if (
        licence &&
        this.#licensing.licenceState(licence, this.#now()) !== "ended"
      ) {
        throw new Error("This computer already has a plan.");
      }
      // Kept from an earlier try, so a payment made then is still found.
      const claim = saved.claim ?? randomBytes(32).toString("base64url");
      const next = { ...saved, claim };
      const claimHash = createHash("sha256").update(claim).digest("hex");
      const previousToken = saved.licence ?? saved.previousLicence;
      let targetUrl: string | undefined;
      if (previousToken && startFresh !== true) {
        let answer: Record<string, unknown>;
        try {
          answer = await this.#ask("resubscribe-url", {
            claim: claimHash,
            interval: resolvedInterval,
            licence: previousToken,
            plan,
            seats,
          });
        } catch (error) {
          if (
            error instanceof BillingAnswerError &&
            error.code === "already_active"
          ) {
            try {
              await this.#accept(
                saved,
                await this.#ask("renew", { licence: previousToken }),
              );
            } catch {
              // Keep the clear active-subscription message below even if refresh fails.
            }
            throw new Error(
              "Your subscription is still active. Open Manage billing in Settings → Plans & Usage instead of starting a new subscription.",
              { cause: error },
            );
          }
          if (
            error instanceof BillingAnswerError &&
            (error.code === "not_recognised" || error.code === "bad_licence")
          ) {
            throw new Error(
              "Teyrin could not verify your previous subscription automatically, so checkout was not opened (to avoid stranding any prepaid credit). Contact hello@teyrin.app with your Stripe receipt before subscribing again.",
              { cause: error },
            );
          }
          throw new Error(
            "Teyrin couldn't reach the billing service to verify your previous subscription, so checkout was not opened. Your local state is unchanged — try again in a moment.",
            { cause: error },
          );
        }
        const expectedOrigin = new URL(this.#options.channel!.serviceUrl)
          .origin;
        const parsed =
          typeof answer["url"] === "string"
            ? new URL(answer["url"])
            : undefined;
        if (
          parsed?.protocol !== "https:" ||
          parsed.origin !== expectedOrigin ||
          parsed.pathname !== "/subscribe"
        ) {
          throw new Error("The payment address was not one Teyrin trusts.");
        }
        targetUrl = parsed.href;
      }
      if (!targetUrl) {
        const url = this.#url("subscribe");
        url.searchParams.set("plan", plan);
        url.searchParams.set("seats", String(seats));
        if (resolvedInterval === "annual") {
          url.searchParams.set("interval", "annual");
        }
        url.searchParams.set("claim", claimHash);
        targetUrl = url.href;
      }
      await this.#save(next);
      await this.#options.openExternal(targetUrl);
      return this.#view(next);
    });
  }

  /** Opens the one-off extra AI credit checkout page on the billing service. */
  topUp(): Promise<{ readonly opened: true }> {
    return this.#inTurn(async () => {
      const { url } = await this.#ask("top-up-url", {
        licence: this.#requireToken(await this.#load()),
      });
      const expectedOrigin = new URL(this.#options.channel!.serviceUrl).origin;
      const parsed = typeof url === "string" ? new URL(url) : undefined;
      if (
        parsed?.protocol !== "https:" ||
        parsed.origin !== expectedOrigin ||
        parsed.pathname !== "/top-up"
      ) {
        throw new Error("The top-up address was not one Teyrin trusts.");
      }
      await this.#options.openExternal(parsed.href);
      return { opened: true };
    });
  }

  /** Collects a new payment, or renews a licence that is due. */
  refresh(force = false): Promise<SubscriptionViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      if (!this.#options.channel) return this.#view(saved);
      if (saved.claim) {
        try {
          return await this.#activate(saved, { claim: saved.claim });
        } catch (error) {
          if (
            error instanceof BillingAnswerError &&
            error.code === "not_paid_yet"
          ) {
            return this.#view(saved);
          }
          throw error;
        }
      }
      const { licence, token } = this.#licence(saved);
      if (!licence || !token) return this.#view(saved);
      const due = this.#now() - licence.issuedAt >= RENEW_AFTER_MS;
      if (!force && !due && this.#now() < licence.paidThrough) {
        return this.#view(saved);
      }
      try {
        return await this.#accept(
          saved,
          await this.#ask("renew", { licence: token }),
        );
      } catch (error) {
        if (
          error instanceof BillingAnswerError &&
          error.code === "subscription_ended"
        ) {
          const ended: SavedV1 = {
            deviceId: saved.deviceId,
            ...(saved.freeModelsEnabled ? { freeModelsEnabled: true } : {}),
            ...(saved.freePass ? { freePass: saved.freePass } : {}),
            previousLicence: token,
            schemaVersion: 1,
          };
          await this.#save(ended);
          return this.#view(ended);
        }
        throw error;
      }
    });
  }

  activateWithCode(code: unknown): Promise<SubscriptionViewV1> {
    return this.#inTurn(async () => {
      if (typeof code !== "string" || !code.trim() || code.length > 60) {
        throw new Error("Enter the activation code.");
      }
      return this.#activate(await this.#load(), { code: code.trim() });
    });
  }

  /** Signing in with a passkey, and the passkeys on this plan. */
  askPasskeys(
    action: PasskeyActionV1,
    body: Record<string, unknown>,
    withLicence: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#inTurn(async () => {
      const licence = withLicence
        ? { licence: this.#requireToken(await this.#load()) }
        : {};
      try {
        return await this.#ask(`passkeys/${action}`, { ...body, ...licence });
      } catch (error) {
        // A service from before passkeys knows none of these addresses.
        if (error instanceof BillingAnswerError && error.code === "not_found") {
          throw new Error(
            "Signing in with a passkey isn't ready yet. Try again later, or use a code from your other device.",
            { cause: error },
          );
        }
        throw error;
      }
    });
  }

  /** A single-use code to type into Teyrin on another computer. */
  addComputer(): Promise<{
    readonly code: string;
    readonly expiresAt: number;
  }> {
    return this.#inTurn(async () => {
      const answer = await this.#ask("activation-codes", {
        licence: this.#requireToken(await this.#load()),
      });
      const { code, expiresAt } = answer;
      if (
        typeof code !== "string" ||
        !/^[2-9A-Z-]{23}$/u.test(code) ||
        typeof expiresAt !== "number"
      ) {
        throw new Error("The billing service gave an answer Teyrin can't use.");
      }
      return { code, expiresAt };
    });
  }

  /**
   * Mints a single-use phone transfer code (`POST /v1/store/device-transfer-code`)
   * using this computer's active paid licence so a reinstalled or second phone
   * can link to the subscription without being locked out (Finding 1).
   */
  createDeviceTransferCode(): Promise<{
    readonly expiresAt: number;
    readonly transferCode: string;
  }> {
    return this.#inTurn(async () => {
      const token = this.#requireToken(await this.#load());
      let answer: Response;
      let text: string;
      try {
        answer = await (this.#options.fetcher ?? fetch)(
          this.#url("v1/store/device-transfer-code"),
          {
            body: JSON.stringify({}),
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        text = (await answer.text()).slice(0, MAX_ANSWER_CHARS);
      } catch (error) {
        throw new Error(
          "Teyrin couldn't reach the billing service. Try again later.",
          { cause: error },
        );
      }
      const parsed = this.#parseResponse(answer, text);
      const rawCode =
        typeof parsed["transferCode"] === "string"
          ? parsed["transferCode"].trim()
          : "";
      const expiresAt = parsed["expiresAt"];
      if (
        !/^[A-Z0-9-]{6,32}$/iu.test(rawCode) ||
        typeof expiresAt !== "number" ||
        !Number.isSafeInteger(expiresAt)
      ) {
        throw new Error("The billing service gave an answer Teyrin can't use.");
      }
      return {
        expiresAt,
        transferCode: rawCode.toUpperCase(),
      };
    });
  }

  /** Stripe's own billing portal: card, invoices, plan changes and cancelling. */
  openBilling(): Promise<{ readonly opened: true }> {
    return this.#inTurn(async () => {
      const { url } = await this.#ask("portal", {
        licence: this.#requireToken(await this.#load()),
      });
      const parsed = typeof url === "string" ? new URL(url) : undefined;
      if (
        parsed?.protocol !== "https:" ||
        !/(?:^|\.)stripe\.com$/u.test(parsed.hostname)
      ) {
        throw new Error("The billing page address was not one Teyrin trusts.");
      }
      await this.#options.openExternal(parsed.href);
      return { opened: true };
    });
  }

  /** Frees this computer's place. It does not cancel the subscription. */
  removeComputer(): Promise<SubscriptionViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      try {
        await this.#ask("deactivate", { licence: this.#requireToken(saved) });
      } catch (error) {
        // Already gone from the subscription: forgetting it here is right.
        if (
          !(error instanceof BillingAnswerError) ||
          error.code !== "not_recognised"
        ) {
          throw error;
        }
      }
      const next: SavedV1 = {
        deviceId: saved.deviceId,
        ...(saved.freeModelsEnabled ? { freeModelsEnabled: true } : {}),
        ...(saved.freePass ? { freePass: saved.freePass } : {}),
        schemaVersion: 1,
      };
      await this.#save(next);
      return this.#view(next);
    });
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #url(path: string): URL {
    const { channel } = this.#options;
    if (!channel) throw new Error("This build of Teyrin has no paid plans.");
    const base = channel.serviceUrl.replace(/\/*$/u, "/");
    return new URL(path, base);
  }

  async #issueAndSaveFreePass(saved: SavedV1): Promise<SavedV1> {
    const answer = await this.#ask("free-pass", { deviceId: saved.deviceId });
    const next: SavedV1 = {
      ...saved,
      freeModelsEnabled: true,
      freePass: String(answer["freePass"]),
      schemaVersion: 1,
    };
    if (!this.#freePass(next).pass) {
      throw new Error(
        "The free pass was not signed by Teyrin, so it isn't used.",
      );
    }
    await this.#save(next);
    this.#freeModelsEnabled = true;
    return next;
  }

  async #askGet(action: string): Promise<Record<string, unknown>> {
    let answer: Response;
    let text: string;
    try {
      answer = await (this.#options.fetcher ?? fetch)(
        this.#url(`v1/${action}`),
        {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      text = (await answer.text()).slice(0, MAX_ANSWER_CHARS);
    } catch (error) {
      throw new Error(
        "Teyrin couldn't reach the billing service. Try again later.",
        { cause: error },
      );
    }
    return this.#parseResponse(answer, text);
  }

  async #ask(
    action: string,
    body: Record<string, unknown>,
    options?: { readonly timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let answer: Response;
    let text: string;
    try {
      const fetchPromise = (this.#options.fetcher ?? fetch)(
        this.#url(`v1/${action}`),
        {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
          method: "POST",
          redirect: "error",
          signal: controller.signal,
        },
      );
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new Error(
              "Teyrin couldn't reach the billing service. Try again later.",
            ),
          );
        }, timeoutMs);
        timer.unref?.();
      });
      answer = await Promise.race([fetchPromise, timeoutPromise]);
      text = (await answer.text()).slice(0, MAX_ANSWER_CHARS);
    } catch (error) {
      throw new Error(
        "Teyrin couldn't reach the billing service. Try again later.",
        { cause: error },
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
    return this.#parseResponse(answer, text);
  }

  #parseResponse(answer: Response, text: string): Record<string, unknown> {
    let value: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) {
        value = parsed as Record<string, unknown>;
      }
    } catch {
      // Handled as an unusable answer below.
    }
    if (answer.ok) return value;
    const problem = value["error"] as
      { readonly code?: unknown; readonly message?: unknown } | undefined;
    throw new BillingAnswerError(
      typeof problem?.code === "string" ? problem.code : "failed",
      typeof problem?.message === "string"
        ? problem.message.slice(0, 200)
        : "The billing service had a problem. Try again later.",
    );
  }

  async #activate(
    saved: SavedV1,
    proof: { readonly claim: string } | { readonly code: string },
  ): Promise<SubscriptionViewV1> {
    return this.#accept(
      saved,
      await this.#ask("activate", { ...proof, deviceId: saved.deviceId }),
    );
  }

  async #accept(
    saved: SavedV1,
    answer: Record<string, unknown>,
  ): Promise<SubscriptionViewV1> {
    const next: SavedV1 = {
      deviceId: saved.deviceId,
      ...(saved.freeModelsEnabled ? { freeModelsEnabled: true } : {}),
      ...(saved.freePass ? { freePass: saved.freePass } : {}),
      licence: String(answer["licence"]),
      schemaVersion: 1,
    };
    if (!this.#licence(next).licence) {
      throw new Error(
        "The licence was not signed by Teyrin, so it isn't used.",
      );
    }
    await this.#save(next);
    this.#cloudSearchPassFailureUntilMs = undefined;
    return this.#view(next);
  }

  /** The licence, if it is genuine and was issued to this computer. */
  #licence(saved: SavedV1): {
    readonly licence?: LicensingModule.LicenceV1;
    readonly token?: string;
  } {
    const { channel } = this.#options;
    if (!channel || !saved.licence) return {};
    const licence = this.#licensing.verifyLicence(
      saved.licence,
      channel.publicKeyPem,
    );
    return licence?.deviceId === saved.deviceId
      ? { licence, token: saved.licence }
      : {};
  }

  /** The free pass, if it is genuine and was issued to this computer. */
  #freePass(saved: SavedV1): {
    readonly pass?: LicensingModule.FreePassV1;
    readonly token?: string;
  } {
    const { channel } = this.#options;
    if (!channel || !saved.freePass) return {};
    const pass = this.#licensing.verifyFreePass(
      saved.freePass,
      channel.publicKeyPem,
    );
    return pass?.deviceId === saved.deviceId
      ? { pass, token: saved.freePass }
      : {};
  }

  #requireToken(saved: SavedV1): string {
    const { token } = this.#licence(saved);
    if (!token) throw new Error("This computer has no plan.");
    return token;
  }

  #view(saved: SavedV1): SubscriptionViewV1 {
    const { licence } = this.#licence(saved);
    this.#latest = licence;
    this.#freeModelsEnabled = saved.freeModelsEnabled === true;
    const base = {
      available: this.#options.channel !== undefined,
      ...(saved.freeModelsEnabled ? { freeModelsEnabled: true } : {}),
      schemaVersion: 1 as const,
    };
    if (!licence) {
      return {
        ...base,
        planId: "personal",
        planName: this.#licensing.PLANS.personal.name,
        state: saved.claim ? "waiting" : "none",
      };
    }
    const state = this.#licensing.licenceState(licence, this.#now());
    const planId = state === "ended" ? "personal" : licence.plan;
    return {
      ...base,
      paidThrough: licence.paidThrough,
      planId,
      planName: this.#licensing.PLANS[planId].name,
      seats: licence.seats,
      state: saved.claim && state === "ended" ? "waiting" : state,
    };
  }

  async #load(): Promise<SavedV1> {
    let raw: Buffer;
    try {
      raw = await readFile(this.#options.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { deviceId: randomUUID(), schemaVersion: 1 };
    }
    try {
      const value = JSON.parse(
        this.#options.encryption.decryptString(raw),
      ) as Record<string, unknown>;
      const {
        claim,
        deviceId,
        freeModelsEnabled,
        freePass,
        licence,
        previousLicence,
        schemaVersion,
      } = value;
      if (schemaVersion === 1 && this.#licensing.isDeviceId(deviceId)) {
        return {
          ...(typeof claim === "string" ? { claim } : {}),
          deviceId,
          ...(freeModelsEnabled === true ? { freeModelsEnabled: true } : {}),
          ...(typeof freePass === "string" ? { freePass } : {}),
          ...(typeof licence === "string" ? { licence } : {}),
          ...(typeof previousLicence === "string" ? { previousLicence } : {}),
          schemaVersion: 1,
        };
      }
    } catch {
      // Unreadable: answered below rather than silently replaced.
    }
    throw new Error("The saved plan could not be read.");
  }

  async #save(saved: SavedV1): Promise<void> {
    await writePrivateFile(
      this.#options.file,
      this.#options.encryption.encryptString(JSON.stringify(saved)),
    );
  }
}
