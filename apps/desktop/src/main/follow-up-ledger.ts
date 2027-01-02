/**
 * Dot-style Living Follow-Up & Relationship Ledger for Teyrin.
 *
 * Works for any user in any sector (trades, agencies, SaaS, consulting,
 * retail, hospitality, freelancing, personal admin): tracks ongoing outreach,
 * quotes, proposals, supplier chases, and commitments across weeks, schedules
 * a single polite follow-up nudge, stops cleanly on reply or close, and
 * captures real customer/client language (`capturedPhrases`) so future drafts
 * naturally reflect how real people talk.
 *
 * Security invariants (AGENTS.md Rules 1, 2, 3):
 * - Stored in encrypted LocalStateStore per profile scope.
 * - Never sends messages autonomously: proactive follow-up items always
 *   produce a drafted action with `requiresApproval: true`.
 */
import { randomUUID } from "node:crypto";

import type { TrustedChatToolV1 } from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type {
  CanonicalScopeV2,
  DataClassification,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { LocalStateStore as LocalStateStoreType } from "@teyrin/local-state" with {
  "resolution-mode": "import",
};

import type {
  ProactiveCandidateItemV1,
  ProactiveCollectorResultV1,
} from "./proactive-heartbeat.js";

export const FOLLOW_UP_LEDGER_TABLE = "follow_up_ledger_v1" as const;
export const FOLLOW_UP_LEDGER_RESOURCE_ID = "state" as const;
export const MAX_FOLLOW_UP_ENTRIES = 500;
const DAY_MS = 86_400_000;

export type FollowUpChannelV1 =
  "email" | "linkedin" | "phone" | "message" | "in_person" | "other";

export type FollowUpStatusV1 = "open" | "replied" | "snoozed" | "closed";

export interface FollowUpEntryV1 {
  readonly id: string;
  readonly contactName: string;
  readonly organisation?: string;
  readonly channel: FollowUpChannelV1;
  readonly topic: string;
  readonly projectId?: string;
  readonly classification?: DataClassification;
  readonly status: FollowUpStatusV1;
  readonly lastTouchAt: string;
  readonly nextFollowUpAt?: string;
  readonly retiredFingerprints?: readonly string[];
  readonly followUpCount: number;
  readonly maxFollowUps: number;
  readonly notes?: string;
  readonly capturedPhrases: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PersistedFollowUpLedgerV1 {
  readonly version: 1;
  readonly entries: readonly FollowUpEntryV1[];
}

export interface LogFollowUpInputV1 {
  readonly contactName: string;
  readonly organisation?: string;
  readonly channel?: FollowUpChannelV1;
  readonly topic: string;
  readonly projectId?: string;
  readonly classification?: DataClassification;
  readonly followUpInDays?: number;
  readonly nextFollowUpAt?: string;
  readonly maxFollowUps?: number;
  readonly notes?: string;
  readonly capturedPhrases?: readonly string[];
}

export interface UpdateFollowUpInputV1 {
  readonly status?: FollowUpStatusV1;
  readonly incrementFollowUpCount?: boolean;
  readonly nextFollowUpAt?: string | null;
  readonly snoozeDays?: number;
  readonly notes?: string | null;
  readonly classification?: DataClassification;
  readonly addCapturedPhrases?: readonly string[];
}

const CLASSIFICATION_RANK: Readonly<Record<DataClassification, number>> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

function highestClassification(
  values: readonly (DataClassification | undefined)[],
  fallback: DataClassification = "internal",
): DataClassification {
  let best: DataClassification = fallback;
  let bestRank = CLASSIFICATION_RANK[best];
  for (const val of values) {
    if (!val) continue;
    const rank = CLASSIFICATION_RANK[val];
    if (rank > bestRank) {
      best = val;
      bestRank = rank;
    }
  }
  return best;
}

const VALID_CHANNELS: ReadonlySet<string> = new Set([
  "email",
  "linkedin",
  "phone",
  "message",
  "in_person",
  "other",
]);

const VALID_STATUSES: ReadonlySet<string> = new Set([
  "open",
  "replied",
  "snoozed",
  "closed",
]);

function cleanPhrases(
  existing: readonly string[],
  added: readonly string[] | undefined,
): readonly string[] {
  if (!added?.length) return existing;
  const out = [...existing];
  const seen = new Set(out.map((p) => p.toLowerCase()));
  for (const raw of added) {
    const cleaned = raw.replace(/\s+/gu, " ").trim().slice(0, 200);
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    out.push(cleaned);
    if (out.length >= 20) break;
  }
  return out;
}

export class FollowUpLedgerService {
  readonly #store: LocalStateStoreType;
  readonly #scope: CanonicalScopeV2;
  readonly #now: () => Date;
  #entries: readonly FollowUpEntryV1[];

  public constructor(options: {
    readonly store: LocalStateStoreType;
    readonly scope: CanonicalScopeV2;
    readonly now?: () => Date;
  }) {
    this.#store = options.store;
    this.#scope = options.scope;
    this.#now = options.now ?? (() => new Date());
    this.#entries = this.#load();
  }

  #load(): readonly FollowUpEntryV1[] {
    const record = this.#store.readCurrent<PersistedFollowUpLedgerV1>(
      FOLLOW_UP_LEDGER_TABLE,
      this.#scope,
      FOLLOW_UP_LEDGER_RESOURCE_ID,
    );
    if (
      record?.payload &&
      record.payload.version === 1 &&
      Array.isArray(record.payload.entries)
    ) {
      return record.payload.entries;
    }
    return [];
  }

  #save(next: readonly FollowUpEntryV1[]): void {
    this.#entries = next.slice(0, MAX_FOLLOW_UP_ENTRIES);
    const payload: PersistedFollowUpLedgerV1 = {
      entries: this.#entries,
      version: 1,
    };
    this.#store.transaction((tx) => {
      tx.replaceCurrent({
        payload,
        resourceId: FOLLOW_UP_LEDGER_RESOURCE_ID,
        scope: this.#scope,
        table: FOLLOW_UP_LEDGER_TABLE,
      });
    });
  }

  public list(options?: {
    readonly status?: FollowUpStatusV1;
    readonly projectId?: string;
    readonly maxClassification?: DataClassification;
    readonly dueOnly?: boolean;
  }): readonly FollowUpEntryV1[] {
    this.#entries = this.#load();
    const nowMs = this.#now().getTime();
    const maxRank = options?.maxClassification
      ? CLASSIFICATION_RANK[options.maxClassification]
      : undefined;
    return this.#entries.filter((entry) => {
      if (options?.status && entry.status !== options.status) return false;
      if (
        options?.projectId !== undefined &&
        entry.projectId !== options.projectId
      ) {
        return false;
      }
      if (maxRank !== undefined) {
        const entryRank =
          CLASSIFICATION_RANK[entry.classification ?? "internal"];
        if (entryRank > maxRank) return false;
      }
      if (options?.dueOnly) {
        if (entry.status !== "open" && entry.status !== "snoozed") return false;
        if (entry.followUpCount >= entry.maxFollowUps) return false;
        if (!entry.nextFollowUpAt) return false;
        const dueMs = Date.parse(entry.nextFollowUpAt);
        if (!Number.isFinite(dueMs) || dueMs > nowMs) return false;
      }
      return true;
    });
  }

  public log(input: LogFollowUpInputV1): FollowUpEntryV1 {
    const contactName = input.contactName.trim().slice(0, 120);
    if (!contactName) {
      throw new TypeError("Contact name is required to log a follow-up.");
    }
    const topic = input.topic.trim().slice(0, 240);
    if (!topic) {
      throw new TypeError("Topic is required to log a follow-up.");
    }
    const channel: FollowUpChannelV1 =
      input.channel && VALID_CHANNELS.has(input.channel)
        ? input.channel
        : "email";
    const now = this.#now();
    const nowIso = now.toISOString();
    const days =
      typeof input.followUpInDays === "number" &&
      Number.isFinite(input.followUpInDays)
        ? Math.max(1, Math.min(90, Math.round(input.followUpInDays)))
        : 8;
    const explicitDue =
      input.nextFollowUpAt && Number.isFinite(Date.parse(input.nextFollowUpAt))
        ? new Date(Date.parse(input.nextFollowUpAt)).toISOString()
        : new Date(now.getTime() + days * DAY_MS).toISOString();
    const maxFollowUps =
      typeof input.maxFollowUps === "number" &&
      Number.isInteger(input.maxFollowUps)
        ? Math.max(0, Math.min(5, input.maxFollowUps))
        : 1;

    const entry: FollowUpEntryV1 = {
      capturedPhrases: cleanPhrases([], input.capturedPhrases),
      channel,
      classification: input.classification ?? "internal",
      contactName,
      createdAt: nowIso,
      followUpCount: 0,
      id: `fup_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
      lastTouchAt: nowIso,
      maxFollowUps,
      nextFollowUpAt: explicitDue,
      ...(input.notes?.trim()
        ? { notes: input.notes.trim().slice(0, 1000) }
        : {}),
      ...(input.organisation?.trim()
        ? { organisation: input.organisation.trim().slice(0, 160) }
        : {}),
      ...(input.projectId?.trim()
        ? { projectId: input.projectId.trim().slice(0, 120) }
        : {}),
      status: "open",
      topic,
      updatedAt: nowIso,
    };

    const current = this.#load();
    this.#save([entry, ...current]);
    return entry;
  }

  public update(
    id: string,
    patch: UpdateFollowUpInputV1,
    options?: { readonly expectedProjectId?: string },
  ): FollowUpEntryV1 {
    const current = this.#load();
    const cleanId = id.trim();
    const idx = current.findIndex((e) => e.id === cleanId);
    if (idx === -1) {
      throw new TypeError(`Follow-up entry '${cleanId}' was not found.`);
    }
    const prev = current[idx]!;
    if (
      options?.expectedProjectId !== undefined &&
      prev.projectId !== options.expectedProjectId
    ) {
      throw new TypeError(
        `Follow-up entry '${cleanId}' belongs to a different project.`,
      );
    }
    const now = this.#now();
    const nowIso = now.toISOString();
    const nextStatus: FollowUpStatusV1 =
      patch.status && VALID_STATUSES.has(patch.status)
        ? patch.status
        : prev.status;
    let nextFollowUpAt: string | undefined = prev.nextFollowUpAt;
    if (
      patch.nextFollowUpAt === null ||
      patch.nextFollowUpAt === "" ||
      nextStatus === "replied" ||
      nextStatus === "closed"
    ) {
      nextFollowUpAt = undefined;
    } else if (
      typeof patch.nextFollowUpAt === "string" &&
      Number.isFinite(Date.parse(patch.nextFollowUpAt))
    ) {
      nextFollowUpAt = new Date(Date.parse(patch.nextFollowUpAt)).toISOString();
    } else if (
      typeof patch.snoozeDays === "number" &&
      Number.isFinite(patch.snoozeDays) &&
      patch.snoozeDays > 0
    ) {
      nextFollowUpAt = new Date(
        now.getTime() + Math.min(90, Math.round(patch.snoozeDays)) * DAY_MS,
      ).toISOString();
    }

    let nextNotes: string | undefined = prev.notes;
    if (patch.notes === null) {
      nextNotes = undefined;
    } else if (typeof patch.notes === "string") {
      const trimmedNotes = patch.notes.trim();
      nextNotes = trimmedNotes ? trimmedNotes.slice(0, 1000) : undefined;
    }

    const retiredFingerprints = new Set<string>(prev.retiredFingerprints ?? []);
    if (prev.nextFollowUpAt && prev.nextFollowUpAt !== nextFollowUpAt) {
      retiredFingerprints.add(`followup:${prev.id}:${prev.nextFollowUpAt}`);
    }

    const updated: FollowUpEntryV1 = {
      capturedPhrases: cleanPhrases(
        prev.capturedPhrases,
        patch.addCapturedPhrases,
      ),
      channel: prev.channel,
      classification: highestClassification([
        prev.classification,
        patch.classification,
      ]),
      contactName: prev.contactName,
      createdAt: prev.createdAt,
      followUpCount: patch.incrementFollowUpCount
        ? prev.followUpCount + 1
        : prev.followUpCount,
      id: prev.id,
      lastTouchAt: patch.incrementFollowUpCount ? nowIso : prev.lastTouchAt,
      maxFollowUps: prev.maxFollowUps,
      ...(nextFollowUpAt ? { nextFollowUpAt } : {}),
      ...(retiredFingerprints.size > 0
        ? { retiredFingerprints: [...retiredFingerprints].slice(-10) }
        : {}),
      ...(nextNotes ? { notes: nextNotes } : {}),
      ...(prev.organisation ? { organisation: prev.organisation } : {}),
      ...(prev.projectId ? { projectId: prev.projectId } : {}),
      status: nextStatus,
      topic: prev.topic,
      updatedAt: nowIso,
    };
    const next = [...current];
    next[idx] = updated;
    this.#save(next);
    return updated;
  }

  public getCustomerLanguageInsights(
    limit = 30,
    options?: {
      readonly projectId?: string;
      readonly maxClassification?: DataClassification;
    },
  ): readonly {
    readonly classification: DataClassification;
    readonly contactName: string;
    readonly organisation?: string;
    readonly phrase: string;
    readonly topic: string;
  }[] {
    const entries = this.list({
      ...(options?.projectId !== undefined
        ? { projectId: options.projectId }
        : {}),
      ...(options?.maxClassification
        ? { maxClassification: options.maxClassification }
        : {}),
    });
    const out: {
      readonly classification: DataClassification;
      readonly contactName: string;
      readonly organisation?: string;
      readonly phrase: string;
      readonly topic: string;
    }[] = [];
    for (const entry of entries) {
      for (const phrase of entry.capturedPhrases) {
        out.push({
          classification: entry.classification ?? "internal",
          contactName: entry.contactName,
          ...(entry.organisation ? { organisation: entry.organisation } : {}),
          phrase,
          topic: entry.topic,
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  /**
   * ProactiveHeartbeatService collector: surfaces due follow-ups with ready-to-approve
   * calm nudge drafts and resolves fingerprints for entries already replied, snoozed,
   * cleared, or closed.
   */
  public collectProactiveItems(): ProactiveCollectorResultV1 {
    const allEntries = this.#load();
    this.#entries = allEntries;
    const due = this.list({ dueOnly: true });
    const dueIds = new Set(due.map((e) => e.id));
    const resolvedFingerprints: string[] = [];
    for (const entry of allEntries) {
      if (entry.retiredFingerprints) {
        for (const fp of entry.retiredFingerprints) {
          resolvedFingerprints.push(fp);
        }
      }
      if (!dueIds.has(entry.id)) {
        resolvedFingerprints.push(`followup:${entry.id}`);
        if (entry.nextFollowUpAt) {
          resolvedFingerprints.push(
            `followup:${entry.id}:${entry.nextFollowUpAt}`,
          );
        }
      }
    }

    const items: ProactiveCandidateItemV1[] = due.slice(0, 12).map((entry) => {
      const who = entry.organisation
        ? `${entry.contactName} (${entry.organisation})`
        : entry.contactName;
      const daysSince = Math.max(
        1,
        Math.round(
          (this.#now().getTime() - Date.parse(entry.lastTouchAt)) / DAY_MS,
        ),
      );
      const isSensitive =
        entry.classification === "confidential" ||
        entry.classification === "restricted";
      const dueTag = entry.nextFollowUpAt ?? entry.updatedAt;
      return {
        detail: [
          `Channel: ${entry.channel}`,
          `Topic: ${entry.topic}`,
          `Last touch: ${daysSince} day${daysSince === 1 ? "" : "s"} ago`,
          !isSensitive && entry.notes ? `Notes: ${entry.notes}` : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
        draftedAction: {
          kind: "follow_up",
          label: "Draft polite follow-up",
          prompt: `Draft one brief, polite, low-pressure follow-up note via ${entry.channel} for ${who} regarding "${entry.topic}" (last contacted ${daysSince} days ago). Keep it human, concise, and respectful of their time. Draft only — do not send.`,
          requiresApproval: true,
        },
        fingerprint: `followup:${entry.id}:${dueTag}`,
        severity: daysSince >= 10 ? "important" : "info",
        source: "follow_ups",
        summary: `Due for a polite follow-up (${daysSince} days since last ${entry.channel} touch) — ${entry.topic}`,
        title: `Follow up with ${who}`,
      };
    });

    return {
      items,
      outcomes: [
        {
          itemCount: items.length,
          source: "follow_ups",
          status: "fresh",
        },
      ],
      resolvedFingerprints,
    };
  }
}

export function createFollowUpLedgerTools(
  ledger: FollowUpLedgerService,
  options?: { readonly activeProjectId?: string },
): readonly TrustedChatToolV1[] {
  const boundProjectId = options?.activeProjectId;

  const listTool: TrustedChatToolV1 = {
    applicableClassifications: [
      "public",
      "internal",
      "confidential",
      "restricted",
    ],
    cancellation: "abort_signal",
    definition: {
      description:
        "List logged client, lead, quote, or partner follow-ups for the active project (optionally filtering to items currently due or by status) and recent captured customer phrasing.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          dueOnly: { type: "boolean" },
          includeInsights: { type: "boolean" },
          status: {
            enum: ["open", "replied", "snoozed", "closed"],
            type: "string",
          },
        },
        type: "object",
      },
      name: "followups.list",
    },
    deriveResultClassification: () => "internal",
    effectClass: "read",
    isEligible: () => true,
    label: "Checking follow-ups…",
    maxResultBytes: 16_384,
    name: "followups.list",
    async execute(args, _signal, context) {
      const dueOnly = args["dueOnly"] === true;
      const status =
        typeof args["status"] === "string" && VALID_STATUSES.has(args["status"])
          ? (args["status"] as FollowUpStatusV1)
          : undefined;
      const entries = ledger
        .list({
          ...(dueOnly ? { dueOnly: true } : {}),
          ...(boundProjectId !== undefined
            ? { projectId: boundProjectId }
            : {}),
          ...(status ? { status } : {}),
        })
        .slice(0, 40);
      const insights =
        args["includeInsights"] === true
          ? ledger.getCustomerLanguageInsights(20, {
              ...(boundProjectId !== undefined
                ? { projectId: boundProjectId }
                : {}),
            })
          : undefined;
      const resultClassification = highestClassification([
        context?.currentClassification,
        ...entries.map((e) => e.classification),
        ...(insights ? insights.map((i) => i.classification) : []),
      ]);
      return {
        classification: resultClassification,
        content: JSON.stringify(
          {
            count: entries.length,
            entries,
            ...(insights ? { customerPhrases: insights } : {}),
          },
          null,
          2,
        ),
        status: "success",
      };
    },
  };

  const logTool: TrustedChatToolV1 = {
    applicableClassifications: [
      "public",
      "internal",
      "confidential",
      "restricted",
    ],
    cancellation: "abort_signal",
    definition: {
      description:
        "Log an outreach message, sent quote, client check-in, or partner thread into the follow-up ledger so Teyrin reminds you calmly when a polite follow-up is due.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          capturedPhrases: {
            items: { maxLength: 200, type: "string" },
            maxItems: 10,
            type: "array",
          },
          channel: {
            enum: [
              "email",
              "linkedin",
              "phone",
              "message",
              "in_person",
              "other",
            ],
            type: "string",
          },
          contactName: { maxLength: 120, minLength: 1, type: "string" },
          followUpInDays: { maximum: 90, minimum: 1, type: "number" },
          maxFollowUps: { maximum: 5, minimum: 0, type: "integer" },
          notes: { maxLength: 1000, type: "string" },
          organisation: { maxLength: 160, type: "string" },
          projectId: { maxLength: 120, type: "string" },
          topic: { maxLength: 240, minLength: 1, type: "string" },
        },
        required: ["contactName", "topic"],
        type: "object",
      },
      name: "followups.log",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Logging follow-up…",
    maxResultBytes: 4_096,
    name: "followups.log",
    async execute(args, _signal, context) {
      try {
        const effectiveClassification = highestClassification([
          context?.currentClassification,
        ]);
        const effectiveProjectId =
          boundProjectId !== undefined
            ? boundProjectId
            : typeof args["projectId"] === "string"
              ? args["projectId"]
              : undefined;
        const entry = ledger.log({
          ...(Array.isArray(args["capturedPhrases"])
            ? {
                capturedPhrases: args["capturedPhrases"].filter(
                  (p): p is string => typeof p === "string",
                ),
              }
            : {}),
          ...(typeof args["channel"] === "string" &&
          VALID_CHANNELS.has(args["channel"])
            ? { channel: args["channel"] as FollowUpChannelV1 }
            : {}),
          classification: effectiveClassification,
          contactName:
            typeof args["contactName"] === "string" ? args["contactName"] : "",
          ...(typeof args["followUpInDays"] === "number"
            ? { followUpInDays: args["followUpInDays"] }
            : {}),
          ...(typeof args["maxFollowUps"] === "number"
            ? { maxFollowUps: args["maxFollowUps"] }
            : {}),
          ...(typeof args["notes"] === "string"
            ? { notes: args["notes"] }
            : {}),
          ...(typeof args["organisation"] === "string"
            ? { organisation: args["organisation"] }
            : {}),
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          topic: typeof args["topic"] === "string" ? args["topic"] : "",
        });
        return {
          classification: entry.classification ?? effectiveClassification,
          content: JSON.stringify(entry, null, 2),
          status: "success",
        };
      } catch (error) {
        return {
          classification: context?.currentClassification ?? "internal",
          content:
            error instanceof Error ? error.message : "Could not log follow-up.",
          status: "error",
        };
      }
    },
  };

  const updateTool: TrustedChatToolV1 = {
    applicableClassifications: [
      "public",
      "internal",
      "confidential",
      "restricted",
    ],
    cancellation: "abort_signal",
    definition: {
      description:
        "Update a logged follow-up when a reply arrives, a polite nudge was sent, a contact asks to be closed, or useful customer wording should be recorded.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          addCapturedPhrases: {
            items: { maxLength: 200, type: "string" },
            maxItems: 10,
            type: "array",
          },
          id: { maxLength: 64, minLength: 1, type: "string" },
          incrementFollowUpCount: { type: "boolean" },
          notes: { maxLength: 1000, type: "string" },
          snoozeDays: { maximum: 90, minimum: 1, type: "number" },
          status: {
            enum: ["open", "replied", "snoozed", "closed"],
            type: "string",
          },
        },
        required: ["id"],
        type: "object",
      },
      name: "followups.update",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Updating follow-up…",
    maxResultBytes: 4_096,
    name: "followups.update",
    async execute(args, _signal, context) {
      try {
        const entry = ledger.update(
          typeof args["id"] === "string" ? args["id"] : "",
          {
            ...(Array.isArray(args["addCapturedPhrases"])
              ? {
                  addCapturedPhrases: args["addCapturedPhrases"].filter(
                    (p): p is string => typeof p === "string",
                  ),
                }
              : {}),
            ...(context?.currentClassification
              ? { classification: context.currentClassification }
              : {}),
            ...(args["incrementFollowUpCount"] === true
              ? { incrementFollowUpCount: true }
              : {}),
            ...(typeof args["notes"] === "string"
              ? { notes: args["notes"] }
              : {}),
            ...(typeof args["snoozeDays"] === "number"
              ? { snoozeDays: args["snoozeDays"] }
              : {}),
            ...(typeof args["status"] === "string" &&
            VALID_STATUSES.has(args["status"])
              ? { status: args["status"] as FollowUpStatusV1 }
              : {}),
          },
          ...(boundProjectId !== undefined
            ? [{ expectedProjectId: boundProjectId }]
            : []),
        );
        return {
          classification: entry.classification ?? "internal",
          content: JSON.stringify(entry, null, 2),
          status: "success",
        };
      } catch (error) {
        return {
          classification: context?.currentClassification ?? "internal",
          content:
            error instanceof Error
              ? error.message
              : "Could not update follow-up.",
          status: "error",
        };
      }
    },
  };

  return [listTool, logTool, updateTool];
}
