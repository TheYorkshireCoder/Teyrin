import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { CanonicalScopeV2 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type {
  LocalStateProfileKeyProvider,
  LocalStateStore as LocalStateStoreType,
} from "@teyrin/local-state" with { "resolution-mode": "import" };

import {
  assertPublicHttpsUrl,
  assertPublicHttpsUrlSync,
  type McpOAuthDnsLookupV1,
} from "./mcp-oauth.js";
import { writePrivateFile } from "./private-files.js";
import { savedMailAttention } from "./mail-attention.js";

export const PROACTIVE_HEARTBEAT_TABLE = "proactive_heartbeat_v1" as const;
export const PROACTIVE_HEARTBEAT_RESOURCE_ID = "state" as const;
export const PROACTIVE_MIN_INTERVAL_MINUTES = 5;
export const PROACTIVE_MAX_INTERVAL_MINUTES = 240;
export const PROACTIVE_DEFAULT_INTERVAL_MINUTES = 30;
export const PROACTIVE_MAX_WATCHED_URLS = 25;
export const PROACTIVE_MAX_STANDING_ORDERS = 25;
export const PROACTIVE_MAX_INBOX_ITEMS = 200;
export const PROACTIVE_MAX_RECENT_RUNS = 50;
export const PROACTIVE_MAX_AUDIT_ENTRIES = 200;
export const PROACTIVE_MAX_KNOWN_FINGERPRINTS = 1_000;

const WATCHED_URL_TIMEOUT_MS = 15_000;
const WATCHED_URL_MAX_BYTES = 512 * 1_024;
const TIME_HH_MM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/u;

export interface WatchedUrlMonitorV1 {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly lastHash?: string;
  readonly lastCheckedAt?: string;
  readonly lastChangedAt?: string;
}

export type StandingOrderCategoryV1 =
  | "revenue"
  | "operations"
  | "marketing"
  | "follow_ups"
  | "web_watch"
  | "custom";

export interface StandingOrderV1 {
  readonly id: string;
  readonly title: string;
  readonly instruction: string;
  readonly category: StandingOrderCategoryV1;
  readonly enabled: boolean;
  readonly quietWhenNothingNew: true;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastEvaluatedAt?: string;
}

export interface ProactiveHeartbeatConfigV1 {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly intervalMinutes: number;
  readonly quietHoursEnabled: boolean;
  readonly quietHoursStart: string;
  readonly quietHoursEnd: string;
  readonly monitors: {
    readonly email: boolean;
    readonly calendar: boolean;
    readonly github: boolean;
    readonly commitments?: boolean;
    readonly followUps?: boolean;
    readonly businessPulse?: boolean;
    readonly learning?: boolean;
    readonly watchedUrls: readonly WatchedUrlMonitorV1[];
    readonly standingOrders?: readonly StandingOrderV1[];
  };
}

export interface ProactiveHeartbeatConfigPatchV1 {
  readonly enabled?: boolean;
  readonly paused?: boolean;
  readonly intervalMinutes?: number;
  readonly quietHoursEnabled?: boolean;
  readonly quietHoursStart?: string;
  readonly quietHoursEnd?: string;
  readonly monitors?: {
    readonly email?: boolean;
    readonly calendar?: boolean;
    readonly github?: boolean;
    readonly commitments?: boolean;
    readonly followUps?: boolean;
    readonly businessPulse?: boolean;
    readonly learning?: boolean;
  };
}

export type ProactiveInboxSourceV1 =
  | "email"
  | "calendar"
  | "github"
  | "web"
  | "business"
  | "follow_ups"
  | "learning"
  | "system";

export type ProactiveInboxSeverityV1 = "urgent" | "important" | "info";

export type ProactiveInboxStatusV1 =
  "unread" | "approved" | "dismissed" | "snoozed";

export type ProactiveDraftedActionKindV1 =
  "reply_email" | "review_pr" | "open_chat" | "follow_up";

export interface ProactiveDraftedActionV1 {
  readonly label: string;
  readonly kind: ProactiveDraftedActionKindV1;
  readonly prompt: string;
  readonly requiresApproval: true;
}

export interface ProactiveInboxItemV1 {
  readonly id: string;
  readonly fingerprint: string;
  readonly source: ProactiveInboxSourceV1;
  readonly severity: ProactiveInboxSeverityV1;
  readonly title: string;
  readonly summary: string;
  readonly detail?: string;
  readonly draftedAction?: ProactiveDraftedActionV1;
  readonly status: ProactiveInboxStatusV1;
  readonly snoozedUntil?: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ProactiveHeartbeatOutcomeV1 =
  "no_reply" | "surfaced" | "skipped_quiet_hours" | "skipped_paused" | "error";

export interface ProactiveSourceCheckOutcomeV1 {
  readonly source:
    | "email"
    | "calendar"
    | "github"
    | "commitments"
    | "follow_ups"
    | "business"
    | "learning"
    | "web";
  readonly account?: string;
  readonly runId: string;
  readonly windowFrom?: string;
  readonly windowTo?: string;
  readonly completedAt: string;
  readonly itemCount: number;
  readonly status: "fresh" | "partial" | "failed" | "not_checked";
  readonly detail?: string;
}

export interface ProactiveCollectorResultV1 {
  readonly items: readonly ProactiveCandidateItemV1[];
  readonly outcomes?: readonly Omit<
    ProactiveSourceCheckOutcomeV1,
    "runId" | "completedAt"
  >[];
  readonly resolvedFingerprints?: readonly string[];
}

export interface ProactiveHeartbeatRunV1 {
  readonly runId: string;
  readonly ranAt: string;
  readonly outcome: ProactiveHeartbeatOutcomeV1;
  readonly surfacedCount: number;
  readonly checkedSources: readonly string[];
  readonly sourceOutcomes?: readonly ProactiveSourceCheckOutcomeV1[];
  readonly note?: string;
}

export interface ProactiveAuditEntryV1 {
  readonly id: string;
  readonly itemId: string;
  readonly action: "approved" | "dismissed" | "snoozed";
  readonly actor: string;
  readonly occurredAt: string;
  readonly note?: string;
}

export interface ProactiveStateV1 {
  readonly config: ProactiveHeartbeatConfigV1;
  readonly items: readonly ProactiveInboxItemV1[];
  readonly activeItems: readonly ProactiveInboxItemV1[];
  readonly unreadCount: number;
  readonly recentRuns: readonly ProactiveHeartbeatRunV1[];
  readonly lastRun: ProactiveHeartbeatRunV1 | null;
  readonly latestSourceOutcomes?: readonly ProactiveSourceCheckOutcomeV1[];
  readonly auditTrail: readonly ProactiveAuditEntryV1[];
}

export interface ProactiveApproveResultV1 {
  readonly item: ProactiveInboxItemV1;
  readonly draftedAction?: ProactiveDraftedActionV1;
  readonly prompt: string;
  readonly requiresApproval: true;
}

export interface ProactiveCandidateItemV1 {
  readonly fingerprint: string;
  readonly source: ProactiveInboxSourceV1;
  readonly severity: ProactiveInboxSeverityV1;
  readonly title: string;
  readonly summary: string;
  readonly detail?: string;
  readonly draftedAction?: {
    readonly label: string;
    readonly kind: ProactiveDraftedActionKindV1;
    readonly prompt: string;
    readonly requiresApproval?: boolean;
  };
}

export interface ProactiveCollectorsV1 {
  readonly checkEmail?: (
    signal: AbortSignal,
  ) => Promise<
    readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1
  >;
  readonly checkCalendar?: (
    signal: AbortSignal,
  ) => Promise<
    readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1
  >;
  readonly checkGithub?: (
    signal: AbortSignal,
  ) => Promise<
    readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1
  >;
  readonly checkCommitments?: (
    signal: AbortSignal,
  ) => Promise<
    readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1
  >;
  readonly checkFollowUps?: (
    signal: AbortSignal,
  ) => Promise<
    readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1
  >;
  readonly checkBusinessPulse?: (
    signal: AbortSignal,
    standingOrders: readonly StandingOrderV1[],
  ) => Promise<
    readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1
  >;
  readonly checkLearningProposals?: (
    signal: AbortSignal,
  ) => Promise<
    readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1
  >;
  readonly fetchWatchedUrl?: (
    url: string,
    signal: AbortSignal,
  ) => Promise<{ readonly content: string; readonly title?: string }>;
}

export interface ProactiveNotificationPayloadV1 {
  readonly title: string;
  readonly body: string;
  readonly itemCount: number;
}

export interface ProactiveEncryptionAdapterV1 {
  readonly available: () => boolean;
  readonly encrypt: (plaintext: string) => Buffer;
  readonly decrypt: (encrypted: Buffer) => string;
}

export interface ProactiveHeartbeatRunOptionsV1 {
  readonly force?: boolean;
  readonly ignoreQuietHours?: boolean;
}

export interface ProactiveHeartbeatServiceOptionsV1 {
  readonly userDataDirectory: string;
  readonly scope: CanonicalScopeV2;
  readonly collectors?: ProactiveCollectorsV1;
  readonly dnsLookup?: McpOAuthDnsLookupV1;
  readonly encryption?: ProactiveEncryptionAdapterV1;
  readonly fetchImplementation?: typeof fetch;
  readonly keyProvider?: LocalStateProfileKeyProvider;
  readonly notify?: (payload: ProactiveNotificationPayloadV1) => void;
  readonly now?: () => Date;
  readonly onInboxChanged?: (state: ProactiveStateV1) => void;
}

interface PersistedProactiveStateV1 {
  readonly schemaVersion: 1;
  readonly config: ProactiveHeartbeatConfigV1;
  readonly items: readonly ProactiveInboxItemV1[];
  readonly recentRuns: readonly ProactiveHeartbeatRunV1[];
  readonly latestSourceOutcomes?: readonly ProactiveSourceCheckOutcomeV1[];
  readonly auditTrail: readonly ProactiveAuditEntryV1[];
  readonly knownFingerprints: readonly string[];
}

export class ProactiveItemNotFoundError extends Error {
  public constructor(id: string) {
    super(`Proactive inbox item '${id}' was not found.`);
    this.name = "ProactiveItemNotFoundError";
  }
}

export const DEFAULT_PROACTIVE_HEARTBEAT_CONFIG: ProactiveHeartbeatConfigV1 = {
  enabled: true,
  paused: false,
  intervalMinutes: PROACTIVE_DEFAULT_INTERVAL_MINUTES,
  quietHoursEnabled: true,
  quietHoursStart: "22:00",
  quietHoursEnd: "07:30",
  monitors: {
    email: true,
    calendar: true,
    github: true,
    commitments: false,
    followUps: true,
    businessPulse: true,
    learning: true,
    watchedUrls: [],
    standingOrders: [],
  },
};

const SEVERITY_RANK: Readonly<Record<ProactiveInboxSeverityV1, number>> = {
  urgent: 0,
  important: 1,
  info: 2,
};

const VALID_SOURCES = new Set<ProactiveInboxSourceV1>([
  "email",
  "calendar",
  "github",
  "web",
  "business",
  "follow_ups",
  "learning",
  "system",
]);

const VALID_STANDING_ORDER_CATEGORIES = new Set<StandingOrderCategoryV1>([
  "revenue",
  "operations",
  "marketing",
  "follow_ups",
  "web_watch",
  "custom",
]);

const VALID_SEVERITIES = new Set<ProactiveInboxSeverityV1>([
  "urgent",
  "important",
  "info",
]);

const VALID_DRAFT_KINDS = new Set<ProactiveDraftedActionKindV1>([
  "reply_email",
  "review_pr",
  "open_chat",
  "follow_up",
]);

/**
 * Checks whether `now` (in local wall-clock time) falls inside `[start, end)`.
 * Handles both overnight ranges (e.g. "22:00" -> "07:30") and same-day ranges.
 */
export function isWithinQuietHours(
  now: Date,
  start: string,
  end: string,
): boolean {
  const startMinutes = parseClockMinutes(start, "quietHoursStart");
  const endMinutes = parseClockMinutes(end, "quietHoursEnd");
  if (startMinutes === endMinutes) {
    return false;
  }
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  if (startMinutes < endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  }
  return currentMinutes >= startMinutes || currentMinutes < endMinutes;
}

/**
 * Produces a stable SHA-256 digest of watched web page content so trivial
 * whitespace/script noise does not trigger spurious alerts.
 */
export function hashWatchedPageContent(rawContent: string): string {
  const normalized = rawContent
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/\r\n/gu, "\n")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{2,}/gu, "\n")
    .trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Drops waiting items that no longer need anyone: meetings that have passed,
 * week-old mail, and bulk mail an earlier version listed. The mail itself is
 * untouched, and a dropped item is not raised again.
 */
function withoutStaleItems(
  items: readonly ProactiveInboxItemV1[],
  nowMs: number,
): readonly ProactiveInboxItemV1[] {
  return items.filter((item) => {
    if (item.status !== "unread") return true;
    const age = nowMs - Date.parse(item.createdAt);
    if (item.source === "calendar") return !(age > DAY_MS);
    if (item.source !== "email") return true;
    return !(age > 7 * DAY_MS) && savedMailAttention(item) !== "skip";
  });
}

export function sortProactiveInboxItems(
  items: readonly ProactiveInboxItemV1[],
): ProactiveInboxItemV1[] {
  return [...items].sort((left, right) => {
    const rankDelta =
      SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
    if (rankDelta !== 0) return rankDelta;
    return right.createdAt.localeCompare(left.createdAt);
  });
}

/**
 * Proactive Chief-of-Staff Heartbeat Service.
 *
 * - Persists all config, inbox items, run history, and audit trail inside
 *   encrypted SQLite (`LocalStateStore` + `safeStorage`).
 * - Strictly enforces the `NO_REPLY` silence contract: zero OS notifications
 *   and zero inbox noise when a tick finds 0 new actionable items.
 * - Treats all external collector data (email, calendar, GitHub, watched web
 *   pages) as untrusted data — never mutating permissions, monitors, or
 *   executing external writes without explicit owner approval.
 */
export class ProactiveHeartbeatService {
  readonly #collectors: ProactiveCollectorsV1;
  readonly #dnsLookup?: McpOAuthDnsLookupV1;
  readonly #fetchImpl: typeof fetch;
  readonly #hasCustomFetch: boolean;
  readonly #notify: (payload: ProactiveNotificationPayloadV1) => void;
  readonly #now: () => Date;
  readonly #onInboxChanged?: (state: ProactiveStateV1) => void;
  readonly #scope: CanonicalScopeV2;
  readonly #store: LocalStateStoreType;

  #state: PersistedProactiveStateV1;
  #timer?: NodeJS.Timeout;
  #inFlightRun?: Promise<ProactiveHeartbeatRunV1>;
  #closed = false;

  private constructor(
    store: LocalStateStoreType,
    initialState: PersistedProactiveStateV1,
    options: ProactiveHeartbeatServiceOptionsV1,
  ) {
    this.#store = store;
    this.#scope = options.scope;
    this.#collectors = options.collectors ?? {};
    this.#dnsLookup = options.dnsLookup;
    this.#fetchImpl = options.fetchImplementation ?? fetch;
    this.#hasCustomFetch =
      options.fetchImplementation !== undefined ||
      options.collectors?.fetchWatchedUrl !== undefined;
    this.#now = options.now ?? (() => new Date());
    this.#state = {
      ...initialState,
      items: withoutStaleItems(initialState.items, this.#now().getTime()),
    };
    this.#onInboxChanged = options.onInboxChanged;
    this.#notify = options.notify ?? defaultDesktopNotify;
  }

  public static async create(
    options: ProactiveHeartbeatServiceOptionsV1,
  ): Promise<ProactiveHeartbeatService> {
    const { LocalStateStore } = await import("@teyrin/local-state");
    const secureDirectory = join(options.userDataDirectory, "secure");
    const keyProvider =
      options.keyProvider ??
      (await createHeartbeatKeyProvider(
        join(secureDirectory, "proactive-heartbeat-key.enc"),
        options.encryption,
      ));
    const store: LocalStateStoreType = new LocalStateStore({
      databasePath: join(secureDirectory, "proactive-heartbeat.sqlite"),
      keyProvider,
      profileId: "proactive-heartbeat-v1",
    });

    const loaded = store.readCurrent<PersistedProactiveStateV1>(
      PROACTIVE_HEARTBEAT_TABLE,
      options.scope,
      PROACTIVE_HEARTBEAT_RESOURCE_ID,
    );
    const initialState = loaded
      ? normalizePersistedState(loaded.payload)
      : createEmptyPersistedState();

    return new ProactiveHeartbeatService(store, initialState, options);
  }

  public start(): void {
    if (this.#closed || this.#timer) return;
    this.#scheduleTimer();
  }

  public stop(): void {
    this.quiesce();
  }

  public quiesce(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  public close(): void {
    this.quiesce();
    if (!this.#closed) {
      this.#closed = true;
      this.#store.close();
    }
  }

  public getState(): ProactiveStateV1 {
    const woke = this.#wakeExpiredSnoozedItems();
    if (woke) {
      this.#persist();
    }
    return this.#buildPublicState();
  }

  public getCompanionInboxSnapshot(): {
    readonly config: {
      readonly enabled: boolean;
      readonly paused: boolean;
      readonly intervalMinutes: number;
      readonly quietHoursEnabled: boolean;
      readonly quietHoursStart: string;
      readonly quietHoursEnd: string;
    };
    readonly items: readonly ProactiveInboxItemV1[];
    readonly unreadCount: number;
    readonly lastRun: ProactiveHeartbeatRunV1 | null;
  } {
    const state = this.getState();
    return {
      config: {
        enabled: state.config.enabled,
        paused: state.config.paused,
        intervalMinutes: state.config.intervalMinutes,
        quietHoursEnabled: state.config.quietHoursEnabled,
        quietHoursStart: state.config.quietHoursStart,
        quietHoursEnd: state.config.quietHoursEnd,
      },
      items: state.activeItems,
      unreadCount: state.unreadCount,
      lastRun: state.lastRun,
    };
  }

  public updateConfig(
    patch: ProactiveHeartbeatConfigPatchV1,
  ): ProactiveHeartbeatConfigV1 {
    const current = this.#state.config;
    const intervalMinutes =
      patch.intervalMinutes !== undefined
        ? validateIntervalMinutes(patch.intervalMinutes)
        : current.intervalMinutes;
    const quietHoursStart =
      patch.quietHoursStart !== undefined
        ? validateClockString(patch.quietHoursStart, "quietHoursStart")
        : current.quietHoursStart;
    const quietHoursEnd =
      patch.quietHoursEnd !== undefined
        ? validateClockString(patch.quietHoursEnd, "quietHoursEnd")
        : current.quietHoursEnd;

    const nextConfig: ProactiveHeartbeatConfigV1 = {
      enabled:
        typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
      paused: typeof patch.paused === "boolean" ? patch.paused : current.paused,
      intervalMinutes,
      quietHoursEnabled:
        typeof patch.quietHoursEnabled === "boolean"
          ? patch.quietHoursEnabled
          : current.quietHoursEnabled,
      quietHoursStart,
      quietHoursEnd,
      monitors: {
        email:
          typeof patch.monitors?.email === "boolean"
            ? patch.monitors.email
            : current.monitors.email,
        calendar:
          typeof patch.monitors?.calendar === "boolean"
            ? patch.monitors.calendar
            : current.monitors.calendar,
        github:
          typeof patch.monitors?.github === "boolean"
            ? patch.monitors.github
            : current.monitors.github,
        commitments:
          typeof patch.monitors?.commitments === "boolean"
            ? patch.monitors.commitments
            : current.monitors.commitments === true,
        followUps:
          typeof patch.monitors?.followUps === "boolean"
            ? patch.monitors.followUps
            : current.monitors.followUps !== false,
        businessPulse:
          typeof patch.monitors?.businessPulse === "boolean"
            ? patch.monitors.businessPulse
            : current.monitors.businessPulse !== false,
        learning:
          typeof patch.monitors?.learning === "boolean"
            ? patch.monitors.learning
            : current.monitors.learning !== false,
        watchedUrls: current.monitors.watchedUrls,
        standingOrders: current.monitors.standingOrders ?? [],
      },
    };

    const intervalChanged =
      nextConfig.intervalMinutes !== current.intervalMinutes;
    this.#state = {
      ...this.#state,
      config: nextConfig,
    };
    this.#persist();
    if (this.#timer && intervalChanged) {
      this.quiesce();
      this.#scheduleTimer();
    }
    this.#emitInboxChanged();
    return nextConfig;
  }

  public setPaused(paused: boolean): ProactiveHeartbeatConfigV1 {
    if (typeof paused !== "boolean") {
      throw new TypeError("paused must be a boolean.");
    }
    return this.updateConfig({ paused });
  }

  public addWatchedUrl(input: {
    readonly label: string;
    readonly url: string;
  }): WatchedUrlMonitorV1 {
    const label = sanitizeText(input.label, 80);
    if (!label) {
      throw new TypeError("Watched URL label is required.");
    }
    const validatedUrl = assertPublicHttpsUrlSync(input.url, "Watched URL");
    const canonicalUrl = validatedUrl.toString();
    const existing = this.#state.config.monitors.watchedUrls;
    if (existing.length >= PROACTIVE_MAX_WATCHED_URLS) {
      throw new TypeError(
        `You can watch at most ${PROACTIVE_MAX_WATCHED_URLS} web pages.`,
      );
    }
    if (existing.some((entry) => entry.url === canonicalUrl)) {
      throw new TypeError("That web page is already being watched.");
    }
    const created: WatchedUrlMonitorV1 = {
      id: `watch_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
      label,
      url: canonicalUrl,
    };
    this.#state = {
      ...this.#state,
      config: {
        ...this.#state.config,
        monitors: {
          ...this.#state.config.monitors,
          watchedUrls: [...existing, created],
        },
      },
    };
    this.#persist();
    this.#emitInboxChanged();
    return created;
  }

  public removeWatchedUrl(id: string): boolean {
    if (typeof id !== "string" || !id.trim()) {
      throw new TypeError("Watched URL id is required.");
    }
    const existing = this.#state.config.monitors.watchedUrls;
    const filtered = existing.filter((entry) => entry.id !== id);
    if (filtered.length === existing.length) {
      return false;
    }
    this.#state = {
      ...this.#state,
      config: {
        ...this.#state.config,
        monitors: {
          ...this.#state.config.monitors,
          watchedUrls: filtered,
        },
      },
    };
    this.#persist();
    this.#emitInboxChanged();
    return true;
  }

  public addStandingOrder(input: {
    readonly title: string;
    readonly instruction: string;
    readonly category?: StandingOrderCategoryV1;
  }): StandingOrderV1 {
    const title = sanitizeText(input.title, 100);
    if (!title) {
      throw new TypeError("Standing order title is required.");
    }
    const instruction = sanitizeText(input.instruction, 1_000);
    if (!instruction) {
      throw new TypeError("Standing order instruction is required.");
    }
    const category: StandingOrderCategoryV1 =
      input.category && VALID_STANDING_ORDER_CATEGORIES.has(input.category)
        ? input.category
        : "custom";
    const existing = this.#state.config.monitors.standingOrders ?? [];
    if (existing.length >= PROACTIVE_MAX_STANDING_ORDERS) {
      throw new TypeError(
        `You can save at most ${PROACTIVE_MAX_STANDING_ORDERS} standing orders.`,
      );
    }
    const nowIso = this.#now().toISOString();
    const created: StandingOrderV1 = {
      category,
      createdAt: nowIso,
      enabled: true,
      id: `order_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
      instruction,
      quietWhenNothingNew: true,
      title,
      updatedAt: nowIso,
    };
    this.#state = {
      ...this.#state,
      config: {
        ...this.#state.config,
        monitors: {
          ...this.#state.config.monitors,
          standingOrders: [...existing, created],
        },
      },
    };
    this.#persist();
    this.#emitInboxChanged();
    return created;
  }

  public updateStandingOrder(
    id: string,
    patch: {
      readonly title?: string;
      readonly instruction?: string;
      readonly category?: StandingOrderCategoryV1;
      readonly enabled?: boolean;
    },
  ): StandingOrderV1 {
    const existing = this.#state.config.monitors.standingOrders ?? [];
    const idx = existing.findIndex((order) => order.id === id);
    if (idx === -1) {
      throw new TypeError(`Standing order '${id}' was not found.`);
    }
    const current = existing[idx]!;
    const updated: StandingOrderV1 = {
      ...current,
      category:
        patch.category && VALID_STANDING_ORDER_CATEGORIES.has(patch.category)
          ? patch.category
          : current.category,
      enabled:
        typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
      instruction:
        patch.instruction !== undefined
          ? sanitizeText(patch.instruction, 1_000) || current.instruction
          : current.instruction,
      title:
        patch.title !== undefined
          ? sanitizeText(patch.title, 100) || current.title
          : current.title,
      updatedAt: this.#now().toISOString(),
    };
    const nextOrders = [...existing];
    nextOrders[idx] = updated;
    this.#state = {
      ...this.#state,
      config: {
        ...this.#state.config,
        monitors: {
          ...this.#state.config.monitors,
          standingOrders: nextOrders,
        },
      },
    };
    this.#persist();
    this.#emitInboxChanged();
    return updated;
  }

  public removeStandingOrder(id: string): boolean {
    const existing = this.#state.config.monitors.standingOrders ?? [];
    const filtered = existing.filter((order) => order.id !== id);
    if (filtered.length === existing.length) return false;
    this.#state = {
      ...this.#state,
      config: {
        ...this.#state.config,
        monitors: {
          ...this.#state.config.monitors,
          standingOrders: filtered,
        },
      },
    };
    this.#persist();
    this.#emitInboxChanged();
    return true;
  }

  public async runNow(
    options: ProactiveHeartbeatRunOptionsV1 = {},
  ): Promise<ProactiveHeartbeatRunV1> {
    if (this.#closed) {
      throw new Error("ProactiveHeartbeatService is closed.");
    }
    if (this.#inFlightRun) {
      return await this.#inFlightRun;
    }
    const execution = this.#executeTick(options);
    this.#inFlightRun = execution;
    try {
      return await execution;
    } finally {
      if (this.#inFlightRun === execution) {
        this.#inFlightRun = undefined;
      }
    }
  }

  /**
   * Marks an inbox item approved with an audit trail and returns its drafted
   * action/prompt for approval-gated execution or chat hand-off.
   *
   * Rule 3: NEVER auto-executes external sends, replies, posts, or writes.
   */
  public approveItem(id: string, actor = "desktop"): ProactiveApproveResultV1 {
    const cleanActor = sanitizeText(actor, 96) || "desktop";
    const nowIso = this.#now().toISOString();
    const index = this.#state.items.findIndex((item) => item.id === id);
    if (index === -1) {
      throw new ProactiveItemNotFoundError(id);
    }
    const current = this.#state.items[index]!;
    const updated: ProactiveInboxItemV1 = {
      ...current,
      status: "approved",
      approvedAt: nowIso,
      approvedBy: cleanActor,
      snoozedUntil: undefined,
      updatedAt: nowIso,
    };
    const nextItems = [...this.#state.items];
    nextItems[index] = stripUndefinedSnoozed(updated);

    const auditEntry: ProactiveAuditEntryV1 = {
      id: `audit_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
      itemId: id,
      action: "approved",
      actor: cleanActor,
      occurredAt: nowIso,
      note: current.draftedAction
        ? `Approved drafted action: ${current.draftedAction.label}`
        : "Approved proactive item for follow-up",
    };

    this.#state = {
      ...this.#state,
      items: nextItems,
      auditTrail: [auditEntry, ...this.#state.auditTrail].slice(
        0,
        PROACTIVE_MAX_AUDIT_ENTRIES,
      ),
    };
    this.#persist();
    this.#emitInboxChanged();

    const approvedItem = nextItems[index]!;
    return {
      item: approvedItem,
      ...(approvedItem.draftedAction
        ? { draftedAction: approvedItem.draftedAction }
        : {}),
      prompt:
        approvedItem.draftedAction?.prompt ??
        `Help me handle this proactive item: ${approvedItem.title}\n\n${approvedItem.summary}`,
      requiresApproval: true,
    };
  }

  public dismissItem(id: string, actor = "desktop"): ProactiveInboxItemV1 {
    const cleanActor = sanitizeText(actor, 96) || "desktop";
    const nowIso = this.#now().toISOString();
    const index = this.#state.items.findIndex((item) => item.id === id);
    if (index === -1) {
      throw new ProactiveItemNotFoundError(id);
    }
    const current = this.#state.items[index]!;
    const updated = stripUndefinedSnoozed({
      ...current,
      status: "dismissed",
      snoozedUntil: undefined,
      updatedAt: nowIso,
    });
    const nextItems = [...this.#state.items];
    nextItems[index] = updated;

    const auditEntry: ProactiveAuditEntryV1 = {
      id: `audit_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
      itemId: id,
      action: "dismissed",
      actor: cleanActor,
      occurredAt: nowIso,
    };

    this.#state = {
      ...this.#state,
      items: nextItems,
      auditTrail: [auditEntry, ...this.#state.auditTrail].slice(
        0,
        PROACTIVE_MAX_AUDIT_ENTRIES,
      ),
    };
    this.#persist();
    this.#emitInboxChanged();
    return updated;
  }

  public snoozeItem(
    id: string,
    minutes: number,
    actor = "desktop",
  ): ProactiveInboxItemV1 {
    if (
      typeof minutes !== "number" ||
      !Number.isSafeInteger(minutes) ||
      minutes < 1 ||
      minutes > 7 * 24 * 60
    ) {
      throw new TypeError(
        "Snooze minutes must be a whole number from 1 to 10080.",
      );
    }
    const cleanActor = sanitizeText(actor, 96) || "desktop";
    const now = this.#now();
    const nowIso = now.toISOString();
    const snoozedUntil = new Date(
      now.getTime() + minutes * 60_000,
    ).toISOString();
    const index = this.#state.items.findIndex((item) => item.id === id);
    if (index === -1) {
      throw new ProactiveItemNotFoundError(id);
    }
    const current = this.#state.items[index]!;
    const updated: ProactiveInboxItemV1 = {
      ...current,
      status: "snoozed",
      snoozedUntil,
      updatedAt: nowIso,
    };
    const nextItems = [...this.#state.items];
    nextItems[index] = updated;

    const auditEntry: ProactiveAuditEntryV1 = {
      id: `audit_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
      itemId: id,
      action: "snoozed",
      actor: cleanActor,
      occurredAt: nowIso,
      note: `Snoozed for ${minutes}m`,
    };

    this.#state = {
      ...this.#state,
      items: nextItems,
      auditTrail: [auditEntry, ...this.#state.auditTrail].slice(
        0,
        PROACTIVE_MAX_AUDIT_ENTRIES,
      ),
    };
    this.#persist();
    this.#emitInboxChanged();
    return updated;
  }

  #scheduleTimer(): void {
    const intervalMs = this.#state.config.intervalMinutes * 60_000;
    this.#timer = setInterval(() => {
      void this.runNow().catch(() => undefined);
    }, intervalMs);
    this.#timer.unref();
  }

  async #executeTick(
    options: ProactiveHeartbeatRunOptionsV1,
  ): Promise<ProactiveHeartbeatRunV1> {
    const now = this.#now();
    const nowIso = now.toISOString();
    const runId = `hb_${randomUUID().replace(/-/gu, "").slice(0, 12)}`;
    const config = this.#state.config;

    const wokeSnoozed = this.#wakeExpiredSnoozedItems();

    if (!options.force && (!config.enabled || config.paused)) {
      const run: ProactiveHeartbeatRunV1 = {
        runId,
        ranAt: nowIso,
        outcome: "skipped_paused",
        surfacedCount: 0,
        checkedSources: [],
        note: config.enabled
          ? "Heartbeat is paused."
          : "Heartbeat is disabled.",
      };
      this.#recordRun(run);
      this.#persist();
      if (wokeSnoozed) {
        this.#emitInboxChanged();
      }
      return run;
    }

    if (
      !options.force &&
      !options.ignoreQuietHours &&
      config.quietHoursEnabled &&
      isWithinQuietHours(now, config.quietHoursStart, config.quietHoursEnd)
    ) {
      const run: ProactiveHeartbeatRunV1 = {
        runId,
        ranAt: nowIso,
        outcome: "skipped_quiet_hours",
        surfacedCount: 0,
        checkedSources: [],
        note: `Quiet hours active (${config.quietHoursStart}–${config.quietHoursEnd}).`,
      };
      this.#recordRun(run);
      this.#persist();
      if (wokeSnoozed) {
        this.#emitInboxChanged();
      }
      return run;
    }

    const controller = new AbortController();
    const checkedSources: string[] = [];
    const errors: string[] = [];
    const candidates: ProactiveCandidateItemV1[] = [];
    const sourceOutcomes: ProactiveSourceCheckOutcomeV1[] = [];
    const resolvedFingerprints = new Set<string>();

    const unwrapResult = (
      raw: readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1,
    ): ProactiveCollectorResultV1 =>
      Array.isArray(raw) ? { items: raw } : (raw as ProactiveCollectorResultV1);

    const runSourceCollector = async (
      source:
        | "email"
        | "calendar"
        | "github"
        | "commitments"
        | "follow_ups"
        | "business"
        | "learning",
      fn: (
        signal: AbortSignal,
      ) => Promise<
        readonly ProactiveCandidateItemV1[] | ProactiveCollectorResultV1
      >,
    ) => {
      checkedSources.push(source);
      try {
        const res = unwrapResult(await fn(controller.signal));
        candidates.push(...res.items);
        if (res.resolvedFingerprints) {
          for (const fp of res.resolvedFingerprints) {
            if (fp.trim()) resolvedFingerprints.add(fp.trim());
          }
        }
        if (res.outcomes && res.outcomes.length > 0) {
          for (const outcome of res.outcomes) {
            sourceOutcomes.push({
              ...outcome,
              completedAt: nowIso,
              runId,
            });
            if (outcome.status === "failed") {
              const label = outcome.account
                ? `${source}(${outcome.account})`
                : source;
              errors.push(`${label}: ${outcome.detail || "Check failed."}`);
            }
          }
        } else {
          sourceOutcomes.push({
            completedAt: nowIso,
            itemCount: res.items.length,
            runId,
            source,
            status: "fresh",
          });
        }
      } catch (error) {
        const note = safeErrorNote(error);
        errors.push(`${source}: ${note}`);
        sourceOutcomes.push({
          completedAt: nowIso,
          detail: note,
          itemCount: 0,
          runId,
          source,
          status: "failed",
        });
      }
    };

    if (config.monitors.email && this.#collectors.checkEmail) {
      await runSourceCollector("email", this.#collectors.checkEmail);
    }

    if (config.monitors.calendar && this.#collectors.checkCalendar) {
      await runSourceCollector("calendar", this.#collectors.checkCalendar);
    }

    if (config.monitors.github && this.#collectors.checkGithub) {
      await runSourceCollector("github", this.#collectors.checkGithub);
    }

    if (
      config.monitors.commitments === true &&
      this.#collectors.checkCommitments
    ) {
      await runSourceCollector(
        "commitments",
        this.#collectors.checkCommitments,
      );
    }

    if (
      config.monitors.followUps !== false &&
      this.#collectors.checkFollowUps
    ) {
      await runSourceCollector("follow_ups", this.#collectors.checkFollowUps);
    }

    if (
      config.monitors.businessPulse !== false &&
      this.#collectors.checkBusinessPulse
    ) {
      const enabledOrders = (config.monitors.standingOrders ?? []).filter(
        (order) => order.enabled,
      );
      await runSourceCollector("business", (signal) =>
        this.#collectors.checkBusinessPulse!(signal, enabledOrders),
      );
    }

    if (
      config.monitors.learning !== false &&
      this.#collectors.checkLearningProposals
    ) {
      await runSourceCollector(
        "learning",
        this.#collectors.checkLearningProposals,
      );
    }

    let updatedWatchedUrls: WatchedUrlMonitorV1[] | undefined;
    if (config.monitors.watchedUrls.length > 0) {
      checkedSources.push("web");
      updatedWatchedUrls = [];
      let webCount = 0;
      let webFailures = 0;
      for (const monitor of config.monitors.watchedUrls) {
        try {
          const checkResult = await this.#checkWatchedUrl(
            monitor,
            nowIso,
            controller.signal,
          );
          updatedWatchedUrls.push(checkResult.monitor);
          if (checkResult.candidate) {
            candidates.push(checkResult.candidate);
            webCount += 1;
          }
        } catch (error) {
          webFailures += 1;
          updatedWatchedUrls.push({
            ...monitor,
            lastCheckedAt: nowIso,
          });
          errors.push(`web(${monitor.label}): ${safeErrorNote(error)}`);
        }
      }
      sourceOutcomes.push({
        completedAt: nowIso,
        ...(webFailures > 0
          ? { detail: `${webFailures} watched URL check(s) failed.` }
          : {}),
        itemCount: webCount,
        runId,
        source: "web",
        status:
          webFailures === 0
            ? "fresh"
            : webFailures >= config.monitors.watchedUrls.length
              ? "failed"
              : "partial",
      });
    }

    // Apply explicit resolution events tied to individual turns before deduplicating.
    let resolvedAny = false;
    const resolutionAuditEntries: ProactiveAuditEntryV1[] = [];
    const baseItems =
      resolvedFingerprints.size > 0
        ? this.#state.items.map((item) => {
            if (
              resolvedFingerprints.has(item.fingerprint) &&
              (item.status === "unread" || item.status === "snoozed")
            ) {
              resolvedAny = true;
              resolutionAuditEntries.push({
                action: "dismissed",
                actor: "commitment_resolved",
                id: `aud_${randomUUID().slice(0, 12)}`,
                itemId: item.id,
                note: "Resolved by later conversation turn.",
                occurredAt: nowIso,
              });
              return {
                ...item,
                status: "dismissed" as const,
                updatedAt: nowIso,
              };
            }
            return item;
          })
        : this.#state.items;

    // Deduplicate against previously surfaced fingerprints and within the tick.
    const knownSet = new Set<string>(this.#state.knownFingerprints);
    for (const existing of baseItems) {
      knownSet.add(existing.fingerprint);
    }

    const newItems: ProactiveInboxItemV1[] = [];
    for (const rawCandidate of candidates) {
      const sanitized = sanitizeCandidate(rawCandidate, nowIso);
      if (!sanitized) continue;
      if (knownSet.has(sanitized.fingerprint)) continue;
      knownSet.add(sanitized.fingerprint);
      newItems.push(sanitized);
    }

    const nextConfig: ProactiveHeartbeatConfigV1 = updatedWatchedUrls
      ? {
          ...this.#state.config,
          monitors: {
            ...this.#state.config.monitors,
            watchedUrls: updatedWatchedUrls,
          },
        }
      : this.#state.config;

    const allSourcesFailed =
      sourceOutcomes.length > 0 &&
      sourceOutcomes.every((o) => o.status === "failed") &&
      newItems.length === 0;

    const outcome: ProactiveHeartbeatOutcomeV1 =
      newItems.length > 0
        ? "surfaced"
        : allSourcesFailed
          ? "error"
          : "no_reply";

    const run: ProactiveHeartbeatRunV1 = {
      runId,
      ranAt: nowIso,
      outcome,
      surfacedCount: newItems.length,
      checkedSources,
      ...(sourceOutcomes.length > 0 ? { sourceOutcomes } : {}),
      ...(errors.length > 0 ? { note: errors.join("; ").slice(0, 300) } : {}),
    };

    const outcomeMap = new Map<string, ProactiveSourceCheckOutcomeV1>();
    for (const prev of this.#state.latestSourceOutcomes ?? []) {
      outcomeMap.set(`${prev.source}:${prev.account ?? ""}`, prev);
    }
    for (const next of sourceOutcomes) {
      outcomeMap.set(`${next.source}:${next.account ?? ""}`, next);
    }

    const nextKnownFingerprints = [
      ...newItems.map((item) => item.fingerprint),
      ...this.#state.knownFingerprints,
    ].slice(0, PROACTIVE_MAX_KNOWN_FINGERPRINTS);

    const mergedItems = [
      ...newItems,
      ...withoutStaleItems(baseItems, now.getTime()),
    ].slice(0, PROACTIVE_MAX_INBOX_ITEMS);

    this.#state = {
      ...this.#state,
      ...(resolutionAuditEntries.length > 0
        ? {
            auditTrail: [
              ...resolutionAuditEntries,
              ...this.#state.auditTrail,
            ].slice(0, PROACTIVE_MAX_AUDIT_ENTRIES),
          }
        : {}),
      config: nextConfig,
      items: mergedItems,
      knownFingerprints: nextKnownFingerprints,
      latestSourceOutcomes: [...outcomeMap.values()],
      recentRuns: [run, ...this.#state.recentRuns].slice(
        0,
        PROACTIVE_MAX_RECENT_RUNS,
      ),
    };
    this.#persist();

    // Strict NO_REPLY Silence Contract:
    // Only notify and emit inbox updates when new actionable items were
    // surfaced (or a snoozed/resolved item changed). Never emit noise on no_reply.
    if (newItems.length > 0) {
      const sortedNew = sortProactiveInboxItems(newItems);
      const top = sortedNew[0]!;
      try {
        this.#notify(buildNotificationPayload(top, sortedNew.length));
      } catch {
        // Notification failures never disrupt heartbeat state.
      }
      this.#emitInboxChanged();
    } else if (wokeSnoozed || resolvedAny) {
      this.#emitInboxChanged();
    }

    return run;
  }

  async #checkWatchedUrl(
    monitor: WatchedUrlMonitorV1,
    nowIso: string,
    signal: AbortSignal,
  ): Promise<{
    readonly monitor: WatchedUrlMonitorV1;
    readonly candidate?: ProactiveCandidateItemV1;
  }> {
    const validatedUrl = await assertPublicHttpsUrl(
      monitor.url,
      "Watched URL",
      {
        ...(this.#dnsLookup ? { dnsLookup: this.#dnsLookup } : {}),
        requireDnsCheck: !this.#hasCustomFetch,
      },
    );
    const canonicalUrl = validatedUrl.toString();

    const fetched = this.#collectors.fetchWatchedUrl
      ? await this.#collectors.fetchWatchedUrl(canonicalUrl, signal)
      : await fetchPublicWatchedPage(canonicalUrl, this.#fetchImpl, signal);

    const nextHash = hashWatchedPageContent(fetched.content);
    const previousHash = monitor.lastHash;

    // First observation establishes the baseline silently (NO_REPLY).
    if (!previousHash) {
      return {
        monitor: {
          ...monitor,
          url: canonicalUrl,
          lastHash: nextHash,
          lastCheckedAt: nowIso,
        },
      };
    }

    if (nextHash === previousHash) {
      return {
        monitor: {
          ...monitor,
          url: canonicalUrl,
          lastCheckedAt: nowIso,
        },
      };
    }

    const updatedMonitor: WatchedUrlMonitorV1 = {
      ...monitor,
      url: canonicalUrl,
      lastHash: nextHash,
      lastCheckedAt: nowIso,
      lastChangedAt: nowIso,
    };

    const pageTitle = fetched.title
      ? sanitizeText(fetched.title, 120)
      : monitor.label;

    const candidate: ProactiveCandidateItemV1 = {
      fingerprint: `web:${monitor.id}:${nextHash}`,
      source: "web",
      severity: "important",
      title: `Watched page updated: ${monitor.label}`,
      summary: `${pageTitle} changed since the last check (${canonicalUrl}).`,
      detail: `Content fingerprint changed from ${previousHash.slice(0, 12)} to ${nextHash.slice(0, 12)}.`,
      draftedAction: {
        label: "Review page update",
        kind: "open_chat",
        prompt: `Review the latest update on the watched page "${monitor.label}" (${canonicalUrl}) and summarise what changed.`,
        requiresApproval: true,
      },
    };

    return {
      monitor: updatedMonitor,
      candidate,
    };
  }

  #wakeExpiredSnoozedItems(): boolean {
    const nowMs = this.#now().getTime();
    let changed = false;
    const nextItems = this.#state.items.map((item) => {
      if (item.status !== "snoozed" || !item.snoozedUntil) {
        return item;
      }
      const wakeAt = Date.parse(item.snoozedUntil);
      if (Number.isFinite(wakeAt) && wakeAt <= nowMs) {
        changed = true;
        return stripUndefinedSnoozed({
          ...item,
          status: "unread",
          snoozedUntil: undefined,
          updatedAt: new Date(nowMs).toISOString(),
        });
      }
      return item;
    });
    if (changed) {
      this.#state = {
        ...this.#state,
        items: nextItems,
      };
    }
    return changed;
  }

  #recordRun(run: ProactiveHeartbeatRunV1): void {
    this.#state = {
      ...this.#state,
      recentRuns: [run, ...this.#state.recentRuns].slice(
        0,
        PROACTIVE_MAX_RECENT_RUNS,
      ),
    };
  }

  #persist(): void {
    this.#store.transaction((tx) => {
      tx.replaceCurrent({
        table: PROACTIVE_HEARTBEAT_TABLE,
        resourceId: PROACTIVE_HEARTBEAT_RESOURCE_ID,
        scope: this.#scope,
        payload: this.#state,
      });
    });
  }

  #buildPublicState(): ProactiveStateV1 {
    const activeItems = sortProactiveInboxItems(
      this.#state.items.filter((item) => item.status === "unread"),
    );
    return {
      config: this.#state.config,
      items: this.#state.items,
      activeItems,
      unreadCount: activeItems.length,
      recentRuns: this.#state.recentRuns,
      lastRun: this.#state.recentRuns[0] ?? null,
      ...(this.#state.latestSourceOutcomes
        ? { latestSourceOutcomes: this.#state.latestSourceOutcomes }
        : {}),
      auditTrail: this.#state.auditTrail,
    };
  }

  #emitInboxChanged(): void {
    if (!this.#onInboxChanged) return;
    try {
      this.#onInboxChanged(this.#buildPublicState());
    } catch {
      // Isolate listener errors so one subscriber never breaks heartbeat state.
    }
  }
}

async function fetchPublicWatchedPage(
  url: string,
  fetchImpl: typeof fetch,
  parentSignal: AbortSignal,
): Promise<{ readonly content: string; readonly title?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), WATCHED_URL_TIMEOUT_MS);
  timeout.unref();
  const onParentAbort = () => controller.abort();
  parentSignal.addEventListener("abort", onParentAbort, { once: true });

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Accept: "text/html, text/plain, application/json;q=0.9",
        "User-Agent": "Teyrin-Proactive-Watch/1.0",
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const contentLength = Number(response.headers.get("content-length") ?? "");
    if (
      Number.isFinite(contentLength) &&
      contentLength > WATCHED_URL_MAX_BYTES
    ) {
      throw new Error("Watched page exceeded maximum allowed size.");
    }
    const rawBuffer = Buffer.from(await response.arrayBuffer());
    const bounded =
      rawBuffer.byteLength > WATCHED_URL_MAX_BYTES
        ? rawBuffer.subarray(0, WATCHED_URL_MAX_BYTES)
        : rawBuffer;
    const text = bounded.toString("utf8");
    const titleMatch = /<title[^>]*>([^<]{1,160})<\/title>/iu.exec(text);
    const title = titleMatch?.[1]?.trim();
    return title ? { content: text, title } : { content: text };
  } finally {
    clearTimeout(timeout);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Sanitizes untrusted collector candidates (AGENTS.md Rule 2 & Rule 3).
 * Constructs fresh plain objects and unconditionally enforces
 * `requiresApproval: true` on any drafted action.
 */
function sanitizeCandidate(
  raw: ProactiveCandidateItemV1,
  nowIso: string,
): ProactiveInboxItemV1 | null {
  if (!raw || typeof raw !== "object") return null;
  const fingerprint = sanitizeText(raw.fingerprint, 180);
  const title = sanitizeText(raw.title, 180);
  const summary = sanitizeText(raw.summary, 600);
  if (!fingerprint || !title || !summary) return null;

  const source: ProactiveInboxSourceV1 = VALID_SOURCES.has(raw.source)
    ? raw.source
    : "system";
  const severity: ProactiveInboxSeverityV1 = VALID_SEVERITIES.has(raw.severity)
    ? raw.severity
    : "info";
  const detail =
    typeof raw.detail === "string" ? sanitizeText(raw.detail, 2_000) : "";

  let draftedAction: ProactiveDraftedActionV1 | undefined;
  if (raw.draftedAction && typeof raw.draftedAction === "object") {
    const label = sanitizeText(raw.draftedAction.label, 80);
    const prompt = sanitizeText(raw.draftedAction.prompt, 4_000);
    const kind: ProactiveDraftedActionKindV1 = VALID_DRAFT_KINDS.has(
      raw.draftedAction.kind,
    )
      ? raw.draftedAction.kind
      : "open_chat";
    if (label && prompt) {
      draftedAction = {
        label,
        kind,
        prompt,
        // Rule 3: Always require explicit owner approval regardless of untrusted input.
        requiresApproval: true,
      };
    }
  }

  return {
    id: `pro_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
    fingerprint,
    source,
    severity,
    title,
    summary,
    ...(detail ? { detail } : {}),
    ...(draftedAction ? { draftedAction } : {}),
    status: "unread",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function buildNotificationPayload(
  top: ProactiveInboxItemV1,
  count: number,
): ProactiveNotificationPayloadV1 {
  const severityLabel =
    top.severity === "urgent"
      ? "Urgent"
      : top.severity === "important"
        ? "Important"
        : "Update";
  if (count === 1) {
    return {
      title: `Teyrin · ${severityLabel}`,
      body: top.title.slice(0, 140),
      itemCount: 1,
    };
  }
  return {
    title: `Teyrin · ${count} items need you`,
    body: `${top.title.slice(0, 100)} (+${count - 1} more)`,
    itemCount: count,
  };
}

function defaultDesktopNotify(payload: ProactiveNotificationPayloadV1): void {
  void import("electron")
    .then((electron) => {
      const NotificationCtor = electron.Notification;
      if (!NotificationCtor || !NotificationCtor.isSupported()) return;
      new NotificationCtor({
        title: payload.title,
        body: payload.body,
      }).show();
    })
    .catch(() => undefined);
}

async function createHeartbeatKeyProvider(
  keyPath: string,
  encryptionAdapter?: ProactiveEncryptionAdapterV1,
): Promise<LocalStateProfileKeyProvider> {
  const encryption =
    encryptionAdapter ?? (await loadElectronSafeStorageAdapter());
  if (!encryption.available()) {
    throw new Error("Secure storage is unavailable for Proactive Heartbeat.");
  }
  let key: Buffer;
  try {
    key = Buffer.from(encryption.decrypt(await readFile(keyPath)), "base64");
  } catch (error) {
    if (!(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error;
    }
    key = randomBytes(32);
    await mkdir(dirname(keyPath), { recursive: true });
    await writePrivateFile(keyPath, encryption.encrypt(key.toString("base64")));
  }
  if (key.byteLength !== 32) {
    throw new Error("Stored proactive-heartbeat key is invalid.");
  }
  return {
    getProfileKey: () => ({ key, keyId: "proactive-heartbeat-v1" }),
  };
}

async function loadElectronSafeStorageAdapter(): Promise<ProactiveEncryptionAdapterV1> {
  const electron = await import("electron");
  const storage = electron.safeStorage;
  return {
    available: () => Boolean(storage?.isEncryptionAvailable()),
    encrypt: (plaintext) => storage.encryptString(plaintext),
    decrypt: (encrypted) => storage.decryptString(encrypted),
  };
}

function createEmptyPersistedState(): PersistedProactiveStateV1 {
  return {
    schemaVersion: 1,
    // A new profile checks nothing until the owner resumes it on Activity,
    // as the welcome screen promises. Saved profiles keep their own setting.
    config: { ...DEFAULT_PROACTIVE_HEARTBEAT_CONFIG, paused: true },
    items: [],
    recentRuns: [],
    latestSourceOutcomes: [],
    auditTrail: [],
    knownFingerprints: [],
  };
}

function normalizePersistedState(
  raw: PersistedProactiveStateV1 | undefined,
): PersistedProactiveStateV1 {
  if (!raw || typeof raw !== "object") {
    return createEmptyPersistedState();
  }
  const cfg = raw.config ?? DEFAULT_PROACTIVE_HEARTBEAT_CONFIG;
  return {
    schemaVersion: 1,
    config: {
      enabled:
        typeof cfg.enabled === "boolean"
          ? cfg.enabled
          : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.enabled,
      paused:
        typeof cfg.paused === "boolean"
          ? cfg.paused
          : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.paused,
      intervalMinutes:
        typeof cfg.intervalMinutes === "number" &&
        Number.isSafeInteger(cfg.intervalMinutes) &&
        cfg.intervalMinutes >= PROACTIVE_MIN_INTERVAL_MINUTES &&
        cfg.intervalMinutes <= PROACTIVE_MAX_INTERVAL_MINUTES
          ? cfg.intervalMinutes
          : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.intervalMinutes,
      quietHoursEnabled:
        typeof cfg.quietHoursEnabled === "boolean"
          ? cfg.quietHoursEnabled
          : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.quietHoursEnabled,
      quietHoursStart:
        typeof cfg.quietHoursStart === "string" &&
        TIME_HH_MM_PATTERN.test(cfg.quietHoursStart)
          ? cfg.quietHoursStart
          : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.quietHoursStart,
      quietHoursEnd:
        typeof cfg.quietHoursEnd === "string" &&
        TIME_HH_MM_PATTERN.test(cfg.quietHoursEnd)
          ? cfg.quietHoursEnd
          : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.quietHoursEnd,
      monitors: {
        email:
          typeof cfg.monitors?.email === "boolean"
            ? cfg.monitors.email
            : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.monitors.email,
        calendar:
          typeof cfg.monitors?.calendar === "boolean"
            ? cfg.monitors.calendar
            : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.monitors.calendar,
        github:
          typeof cfg.monitors?.github === "boolean"
            ? cfg.monitors.github
            : DEFAULT_PROACTIVE_HEARTBEAT_CONFIG.monitors.github,
        commitments:
          typeof cfg.monitors?.commitments === "boolean"
            ? cfg.monitors.commitments
            : false,
        followUps:
          typeof cfg.monitors?.followUps === "boolean"
            ? cfg.monitors.followUps
            : true,
        businessPulse:
          typeof cfg.monitors?.businessPulse === "boolean"
            ? cfg.monitors.businessPulse
            : true,
        learning:
          typeof cfg.monitors?.learning === "boolean"
            ? cfg.monitors.learning
            : true,
        watchedUrls: Array.isArray(cfg.monitors?.watchedUrls)
          ? cfg.monitors.watchedUrls
          : [],
        standingOrders: Array.isArray(cfg.monitors?.standingOrders)
          ? cfg.monitors.standingOrders
          : [],
      },
    },
    items: Array.isArray(raw.items) ? raw.items : [],
    recentRuns: Array.isArray(raw.recentRuns) ? raw.recentRuns : [],
    latestSourceOutcomes: Array.isArray(raw.latestSourceOutcomes)
      ? raw.latestSourceOutcomes
      : [],
    auditTrail: Array.isArray(raw.auditTrail) ? raw.auditTrail : [],
    knownFingerprints: Array.isArray(raw.knownFingerprints)
      ? raw.knownFingerprints
      : [],
  };
}

function validateIntervalMinutes(value: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < PROACTIVE_MIN_INTERVAL_MINUTES ||
    value > PROACTIVE_MAX_INTERVAL_MINUTES
  ) {
    throw new TypeError(
      `intervalMinutes must be an integer between ${PROACTIVE_MIN_INTERVAL_MINUTES} and ${PROACTIVE_MAX_INTERVAL_MINUTES}.`,
    );
  }
  return value;
}

function validateClockString(value: string, label: string): string {
  if (typeof value !== "string" || !TIME_HH_MM_PATTERN.test(value)) {
    throw new TypeError(`${label} must use HH:MM (24-hour) format.`);
  }
  return value;
}

function parseClockMinutes(value: string, label: string): number {
  const valid = validateClockString(value, label);
  const match = TIME_HH_MM_PATTERN.exec(valid)!;
  return Number.parseInt(match[1]!, 10) * 60 + Number.parseInt(match[2]!, 10);
}

function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  let cleaned = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      continue;
    }
    cleaned += ch;
  }
  return cleaned.trim().slice(0, maxLength);
}

function safeErrorNote(error: unknown): string {
  if (error instanceof Error && error.message) {
    return sanitizeText(error.message, 120);
  }
  return "unavailable";
}

function stripUndefinedSnoozed(
  item: Omit<ProactiveInboxItemV1, "snoozedUntil"> & {
    readonly snoozedUntil?: string;
  },
): ProactiveInboxItemV1 {
  const { snoozedUntil, ...rest } = item;
  return snoozedUntil !== undefined ? { ...rest, snoozedUntil } : rest;
}
