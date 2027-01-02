import { createHash, randomUUID } from "node:crypto";

import type {
  DataClassification,
  ScheduleRecordV1,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type {
  ChiefOfStaffBriefingSectionView,
  ChiefOfStaffBriefingView,
  ChiefOfStaffDelegationProposalView,
  ChiefOfStaffProposalDecisionRecordV1,
  ChiefOfStaffProposalStatus,
  ChiefOfStaffSourceCoverageView,
  CreatePersistentAgentInput,
  FounderStateRepository,
  PersistentAgentActivityView,
  PersistentAgentBudgetView,
  PersistentAgentMemoryScope,
  PersistentAgentMemoryView,
  PersistentAgentProfileView,
  PersistentAgentRoleTemplateId,
  PersistentAgentRunResultView,
  PersistentAgentTemplateView,
  PersistentAgentTriggerKind,
  PersistentAgentTriggerView,
  UpdatePersistentAgentInput,
} from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};

import {
  addBriefingItems,
  orderOpenItems,
  type DatedOpenItemV1,
  type OwnerOpenItemV1,
} from "./briefing-open-items.js";
import { mayRunWhileAway } from "./external-engine-accounting.js";
import { planBlockedWhileAwayMessage } from "./founder-runtime-types.js";
import type { ProactiveStateV1 } from "./proactive-heartbeat.js";
import type { UsageLog } from "./usage-log.js";

export type {
  ChiefOfStaffBriefingView,
  ChiefOfStaffDelegationProposalView,
  CreatePersistentAgentInput,
  PersistentAgentActivityView,
  PersistentAgentBudgetView,
  PersistentAgentMemoryScope,
  PersistentAgentMemoryView,
  PersistentAgentProfileView,
  PersistentAgentRoleTemplateId,
  PersistentAgentRunResultView,
  PersistentAgentTemplateView,
  PersistentAgentTriggerKind,
  PersistentAgentTriggerView,
  UpdatePersistentAgentInput,
};

export const HARD_MAX_DELEGATION_DEPTH = 2;
const MAX_AGENTS = 50;
const MAX_MEMORIES = 2_000;
const MAX_ACTIVITIES = 500;

const CLASSIFICATION_RANK: Record<DataClassification, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

const MEMORY_SCOPE_RANK: Record<PersistentAgentMemoryScope, number> = {
  agent_private: 0,
  project: 1,
  user_private: 2,
};

const PERMISSION_MUTATION_FIELDS = new Set<string>([
  "approvedTools",
  "assignedProjectIds",
  "budget",
  "maxDelegationDepth",
  "memoryScope",
  "modelPreference",
  "permittedFolderIds",
  "sharedProjectMemoryIds",
  "status",
  "triggers",
]);

const PLACEHOLDER_BRIEFING_ITEM_RE =
  /^(?:no (?:active |pending |open |new )?(?:approval|commitment|proposal|project|specialist|item|update|task|alert)s?(?: requests?)?(?: (?:are )?(?:active|pending|open|waiting|awaiting(?: owner)? approval|needed|required|found|logged|recorded|to review|to report))?(?: (?:right now|currently|today|at this time|on file|yet))?\.?$|0 proposals? awaiting(?: owner)? approval(?: (?:right now|today))?\.?$|none(?: (?:pending|active|open|waiting))?(?: (?:today|right now))?\.?$|nothing (?:is )?(?:pending|waiting|active|open|needed|to review|to report)(?: (?:right now|today))?\.?$|chief of staff briefing generated\b)/iu;

export const PERSISTENT_AGENT_TEMPLATES_V1: readonly PersistentAgentTemplateView[] =
  [
    {
      roleTemplate: "chief_of_staff",
      label: "Chief of Staff",
      purpose:
        "Supervises active projects, surfaces daily priorities, and proposes owner-approved delegations across your specialists.",
      defaultInstructions:
        "Review active projects, pending inbox items, recent specialist outcomes, and daily spend. Never execute or delegate work without explicit owner approval.",
      defaultResponsibilities: [
        "Synthesise daily executive briefings across active projects",
        "Triage urgent inbox items and open blockers",
        "Propose bounded specialist delegations for owner approval",
      ],
      defaultNonGoals: [
        "Modifying specialist permissions, tools, folders, or budgets",
        "Sending external messages or publishing changes without approval",
      ],
      defaultMemoryScope: "user_private",
      defaultBudget: {
        maxCostUsdCentsPerRun: 50,
        maxCostUsdCentsPerDay: 200,
        maxRunsPerDay: 20,
      },
      defaultMaxDelegationDepth: 2,
      defaultApprovedTools: [
        "memory.read",
        "project.read",
        "schedule.read",
        "inbox.read",
      ],
    },
    {
      roleTemplate: "personal_assistant",
      label: "Personal Assistant",
      purpose:
        "Prepares meeting briefs, organises follow-ups, and summarises daily calendar and inbox priorities.",
      defaultInstructions:
        "Keep summaries concise and actionable in plain English. Flag scheduling conflicts and draft replies for owner review only.",
      defaultResponsibilities: [
        "Prepare pre-meeting briefs from calendar context",
        "Summarise urgent unread mail and follow-up items",
      ],
      defaultNonGoals: [
        "Sending emails or accepting calendar invites autonomously",
      ],
      defaultMemoryScope: "user_private",
      defaultBudget: {
        maxCostUsdCentsPerRun: 30,
        maxCostUsdCentsPerDay: 120,
        maxRunsPerDay: 20,
      },
      defaultMaxDelegationDepth: 1,
      defaultApprovedTools: ["memory.read", "calendar.read", "mail.read"],
    },
    {
      roleTemplate: "engineering_lead",
      label: "Engineering Lead",
      purpose:
        "Reviews architecture decisions, code diffs, test health, and technical release readiness.",
      defaultInstructions:
        "Focus on correctness, regression risk, security boundaries, and clear engineering trade-offs within granted folders.",
      defaultResponsibilities: [
        "Review repository changes and highlight security or test gaps",
        "Track technical milestones and release blockers",
      ],
      defaultNonGoals: [
        "Pushing to remote branches or altering host security settings",
      ],
      defaultMemoryScope: "project",
      defaultBudget: {
        maxCostUsdCentsPerRun: 75,
        maxCostUsdCentsPerDay: 300,
        maxRunsPerDay: 15,
      },
      defaultMaxDelegationDepth: 1,
      defaultApprovedTools: ["repo.read", "diff.read", "tests.run"],
    },
    {
      roleTemplate: "research_scientist",
      label: "Research Scientist",
      purpose:
        "Conducts structured literature and web synthesis with verified citations and clear assumptions.",
      defaultInstructions:
        "Ground every factual claim in verified retrieved sources. Separate confirmed findings from open hypotheses.",
      defaultResponsibilities: [
        "Synthesise multi-source technical and market research",
        "Verify source citations and surface conflicting evidence",
      ],
      defaultNonGoals: [
        "Sending confidential or restricted local data to public search",
      ],
      defaultMemoryScope: "agent_private",
      defaultBudget: {
        maxCostUsdCentsPerRun: 60,
        maxCostUsdCentsPerDay: 240,
        maxRunsPerDay: 15,
      },
      defaultMaxDelegationDepth: 0,
      defaultApprovedTools: ["web.search", "web.fetch", "documents.read"],
    },
    {
      roleTemplate: "business_analyst",
      label: "Business Analyst",
      purpose:
        "Analyses metrics, specifications, requirements, and decision trade-offs for product planning.",
      defaultInstructions:
        "Present clear options, risks, and measurable outcomes. Keep confidential project figures isolated to permitted scopes.",
      defaultResponsibilities: [
        "Draft structured product requirements and decision memos",
        "Compare metrics, budgets, and delivery risks",
      ],
      defaultNonGoals: ["Making purchasing, billing, or external commitments"],
      defaultMemoryScope: "project",
      defaultBudget: {
        maxCostUsdCentsPerRun: 40,
        maxCostUsdCentsPerDay: 160,
        maxRunsPerDay: 15,
      },
      defaultMaxDelegationDepth: 0,
      defaultApprovedTools: [
        "documents.read",
        "memory.read",
        "spreadsheet.read",
      ],
    },
    {
      roleTemplate: "qa_director",
      label: "QA Director",
      purpose:
        "Designs test plans, verifies acceptance criteria, and flags regressions before release.",
      defaultInstructions:
        "Verify claims against observed test evidence and fail closed when checks are missing or skipped.",
      defaultResponsibilities: [
        "Audit acceptance test coverage and edge-case readiness",
        "Identify regressions across workflows and security boundaries",
      ],
      defaultNonGoals: [
        "Waiving failing checks or relaxing security assertions",
      ],
      defaultMemoryScope: "project",
      defaultBudget: {
        maxCostUsdCentsPerRun: 50,
        maxCostUsdCentsPerDay: 200,
        maxRunsPerDay: 15,
      },
      defaultMaxDelegationDepth: 0,
      defaultApprovedTools: ["repo.read", "tests.run", "verification.read"],
    },
    {
      roleTemplate: "marketing_manager",
      label: "Marketing & Content Lead",
      purpose:
        "Researches audience pain points, monitors competitors, drafts practical social posts and search guides, and repurposes work into marketing packs.",
      defaultInstructions:
        "Write in calm, authentic, jargon-free language tailored to the owner's industry and learned voice. Ground every claim in verified facts or real customer wording. Draft only — never publish or run paid ads without owner approval.",
      defaultResponsibilities: [
        "Prepare weekly content calendars, social posts, and evergreen search guides",
        "Repurpose finished work, case studies, or updates into multi-channel drafts",
        "Monitor public industry discussions and competitor changes",
      ],
      defaultNonGoals: [
        "Publishing posts, sending bulk campaigns, or spending ad budget autonomously",
      ],
      defaultMemoryScope: "project",
      defaultBudget: {
        maxCostUsdCentsPerRun: 45,
        maxCostUsdCentsPerDay: 180,
        maxRunsPerDay: 15,
      },
      defaultMaxDelegationDepth: 0,
      defaultApprovedTools: [
        "web.search",
        "web.fetch",
        "documents.read",
        "followups.list",
        "memory.read",
      ],
    },
    {
      roleTemplate: "sales_outreach",
      label: "Client Outreach & Pipeline Lead",
      purpose:
        "Researches prospects, prepares personalised low-pressure outreach and follow-up drafts, and keeps the follow-up ledger and pipeline organised.",
      defaultInstructions:
        "Prepare respectful, concise, non-pushy messages tailored to each recipient. Respect single-nudge follow-up limits, capture real customer language from replies, and never send emails or messages without explicit owner approval.",
      defaultResponsibilities: [
        "Draft personalised prospect and peer-feedback notes for owner review",
        "Track sent quotes, trials, and polite follow-up dates in the follow-up ledger",
        "Capture recurring buyer questions and objections to improve messaging",
      ],
      defaultNonGoals: [
        "Sending automated outreach bots or messaging contacts without approval",
      ],
      defaultMemoryScope: "project",
      defaultBudget: {
        maxCostUsdCentsPerRun: 40,
        maxCostUsdCentsPerDay: 160,
        maxRunsPerDay: 15,
      },
      defaultMaxDelegationDepth: 0,
      defaultApprovedTools: [
        "web.search",
        "followups.list",
        "followups.log",
        "followups.update",
        "memory.read",
      ],
    },
    {
      roleTemplate: "operations_admin",
      label: "Operations & Finance Admin",
      purpose:
        "Tracks recurring revenue, invoices, expenses, SOPs, and weekly KPI scorecards so routine business admin runs smoothly in the background.",
      defaultInstructions:
        "Keep figures exact and traceable to connected records. Report honestly when a data source is unavailable. Draft SOPs, weekly scorecards, and supplier or client admin for owner approval — never pay, refund, or delete records autonomously.",
      defaultResponsibilities: [
        "Compile weekly KPI scorecards and revenue/expense summaries",
        "Flag failed payments, overdue invoices, and operational bottlenecks",
        "Draft standard operating procedures (SOPs) and routine admin replies",
      ],
      defaultNonGoals: [
        "Issuing payments, refunds, tax filings, or binding commitments autonomously",
      ],
      defaultMemoryScope: "project",
      defaultBudget: {
        maxCostUsdCentsPerRun: 40,
        maxCostUsdCentsPerDay: 160,
        maxRunsPerDay: 15,
      },
      defaultMaxDelegationDepth: 0,
      defaultApprovedTools: [
        "documents.read",
        "spreadsheet.read",
        "followups.list",
        "memory.read",
      ],
    },
    {
      roleTemplate: "custom",
      label: "Custom Specialist",
      purpose:
        "A dedicated specialist configured with your own purpose, instructions, tools, and strict budget boundaries.",
      defaultInstructions:
        "Follow the owner's instructions within your assigned projects, approved tools, and daily budget limits.",
      defaultResponsibilities: ["Complete assigned objectives safely"],
      defaultNonGoals: ["Operating outside approved tools or folders"],
      defaultMemoryScope: "agent_private",
      defaultBudget: {
        maxCostUsdCentsPerRun: 25,
        maxCostUsdCentsPerDay: 100,
        maxRunsPerDay: 10,
      },
      defaultMaxDelegationDepth: 0,
      defaultApprovedTools: [],
    },
  ];

export interface PersistentAgentSchedulerAdapterV1 {
  get(scheduleId: string): ScheduleRecordV1;
  pause(request: {
    readonly expectedRevision: number;
    readonly idempotencyKey: string;
    readonly scheduleId: string;
  }): unknown;
  resume(request: {
    readonly expectedRevision: number;
    readonly idempotencyKey: string;
    readonly scheduleId: string;
  }): unknown;
  delete(request: {
    readonly expectedRevision: number;
    readonly idempotencyKey: string;
    readonly scheduleId: string;
  }): unknown;
}

export interface PersistentAgentExecutionContextV1 {
  readonly agent: PersistentAgentProfileView;
  readonly objective: string;
  readonly classification: DataClassification;
  readonly effectiveBudget: PersistentAgentBudgetView;
  readonly effectiveApprovedTools: readonly string[];
  readonly effectivePermittedFolderIds: readonly string[];
  readonly effectiveAssignedProjectIds: readonly string[];
  readonly effectiveSharedProjectMemoryIds: readonly string[];
  readonly effectiveMemoryScope: PersistentAgentMemoryScope;
  readonly memories: readonly PersistentAgentMemoryView[];
  readonly isUnattended: boolean;
  readonly triggerKind: PersistentAgentTriggerKind;
  readonly delegationDepth: number;
  readonly delegatedByAgentId?: string;
}

export interface PersistentAgentExecutionResponseV1 {
  readonly outputText: string;
  readonly costUsdCents: number;
  readonly estimatedCostUsdCents?: number;
  readonly blockedReason?: string;
  readonly status?: "completed" | "blocked" | "failed";
}

export type PersistentAgentMutationActorV1 =
  | { readonly kind: "owner" }
  | { readonly kind: "agent"; readonly agentId: string };

export interface ChiefOfStaffSynthesisInputV1 {
  readonly contextSummary: string;
  readonly googleWorkspaceIsolated: boolean;
}

export interface ChiefOfStaffSynthesisOutputV1 {
  readonly headline: string;
  readonly summary: string;
  readonly priorities: readonly string[];
  readonly sections?: readonly ChiefOfStaffBriefingSectionView[];
}

export interface ChiefOfStaffProposalDecisionResultView {
  readonly ok: boolean;
  readonly status:
    | "completed"
    | "blocked"
    | "interrupted"
    | "failed"
    | "already_claimed"
    | "already_decided"
    | "not_found";
  readonly summary: string;
  readonly targetAgentName: string;
  readonly blockedReason?: string;
  readonly resultId?: string;
  readonly error?: string;
  readonly result?: PersistentAgentRunResultView;
}

export function computeProactiveSourceCoverage(input: {
  readonly proactiveState?: ProactiveStateV1;
  readonly hasGoogleConnected: boolean;
  readonly hasMicrosoftConnected: boolean;
  readonly activeSpecialistCount: number;
  readonly nowMs?: number;
}): readonly ChiefOfStaffSourceCoverageView[] {
  const nowMs = input.nowMs ?? Date.now();
  const state = input.proactiveState;
  const config = state?.config;
  const staleAfterMs =
    Math.max((config?.intervalMinutes ?? 30) * 3, 90) * 60_000;
  const outcomes =
    state?.latestSourceOutcomes ?? state?.lastRun?.sourceOutcomes ?? [];

  const summarizeSource = (
    targetSource: "calendar" | "inbox" | "commitments",
    outcomeSource: "calendar" | "email" | "commitments",
    enabledFlag: boolean,
    requiresAccount: boolean,
    missingAccountDetail: string,
    offDetail: string,
  ): ChiefOfStaffSourceCoverageView => {
    const matching = outcomes.filter((o) => o.source === outcomeSource);
    const newest = [...matching].sort((a, b) =>
      b.completedAt.localeCompare(a.completedAt),
    )[0];
    const hasAccount = input.hasGoogleConnected || input.hasMicrosoftConnected;

    if (requiresAccount && !hasAccount) {
      return {
        detail: missingAccountDetail,
        source: targetSource,
        status: "not_connected",
      };
    }
    if (!config) {
      return {
        detail: requiresAccount
          ? "Background monitor is not active."
          : offDetail,
        source: targetSource,
        status: requiresAccount ? "never_checked" : "off",
      };
    }
    if (!enabledFlag) {
      return {
        ...(newest?.completedAt ? { checkedAt: newest.completedAt } : {}),
        detail: offDetail,
        source: targetSource,
        status: "off",
      };
    }
    if (!config.enabled || config.paused) {
      return {
        ...(newest?.completedAt ? { checkedAt: newest.completedAt } : {}),
        detail: "Background checks are paused.",
        source: targetSource,
        status: "paused",
      };
    }
    if (matching.length === 0 || !newest) {
      return {
        detail: "Not checked yet.",
        source: targetSource,
        status: "never_checked",
      };
    }
    const failed = matching.filter((o) => o.status === "failed");
    const fresh = matching.filter((o) => o.status === "fresh");
    const windowLabel = newest.windowTo
      ? `Through ${newest.windowTo.slice(11, 16)} UTC`
      : undefined;
    if (failed.length > 0 && fresh.length > 0) {
      const names = failed.map((f) => f.account || outcomeSource).join(", ");
      return {
        ...(newest.completedAt ? { checkedAt: newest.completedAt } : {}),
        detail: `Partial check — failed for ${names}.`,
        source: targetSource,
        status: "partial",
        ...(windowLabel ? { windowLabel } : {}),
      };
    }
    if (failed.length > 0) {
      const firstErr = failed[0]?.detail || "Check failed.";
      return {
        ...(newest.completedAt ? { checkedAt: newest.completedAt } : {}),
        ...(failed[0]?.account ? { account: failed[0].account } : {}),
        detail: firstErr,
        source: targetSource,
        status: "failed",
      };
    }
    const ageMs = nowMs - Date.parse(newest.completedAt);
    if (Number.isFinite(ageMs) && ageMs > staleAfterMs) {
      return {
        checkedAt: newest.completedAt,
        detail: "Last check is out of date.",
        source: targetSource,
        status: "stale",
        ...(windowLabel ? { windowLabel } : {}),
      };
    }
    const checkedCount = matching.reduce((sum, o) => sum + o.itemCount, 0);
    return {
      checkedAt: newest.completedAt,
      detail: `${plural(checkedCount, "item")} checked`,
      source: targetSource,
      status: "fresh",
      ...(windowLabel ? { windowLabel } : {}),
    };
  };

  return [
    summarizeSource(
      "inbox",
      "email",
      Boolean(config?.monitors.email),
      true,
      "No mailbox connected.",
      "Email monitoring is turned off.",
    ),
    summarizeSource(
      "calendar",
      "calendar",
      Boolean(config?.monitors.calendar),
      true,
      "No calendar connected.",
      "Calendar check is turned off.",
    ),
    summarizeSource(
      "commitments",
      "commitments",
      config?.monitors.commitments === true,
      false,
      "",
      "Local follow-up tracking is turned off.",
    ),
    {
      detail: `${input.activeSpecialistCount} active`,
      source: "specialists",
      status: "fresh",
    },
  ];
}

const NOTHING_WAITING_HEADLINE = "No waiting items in the checked window.";

export interface PersistentAgentsServiceOptionsV1 {
  readonly founderState: FounderStateRepository;
  readonly usageLog?: UsageLog;
  readonly now?: () => Date;
  readonly getScheduler?: () => PersistentAgentSchedulerAdapterV1 | undefined;
  readonly getProactiveState?: () => ProactiveStateV1 | undefined;
  readonly getPendingApprovalCount?: () => number;
  readonly getSourceCoverage?: () =>
    | readonly ChiefOfStaffSourceCoverageView[]
    | Promise<readonly ChiefOfStaffSourceCoverageView[]>;
  readonly executeObjective?: (
    context: PersistentAgentExecutionContextV1,
  ) => Promise<PersistentAgentExecutionResponseV1>;
  readonly synthesizeBriefing?: (
    input: ChiefOfStaffSynthesisInputV1,
  ) => Promise<ChiefOfStaffSynthesisOutputV1 | undefined>;
  /** Things the owner told Teyrin they still have to do. Shown, never sent to a model. */
  readonly getOpenItems?: () => readonly OwnerOpenItemV1[];
  readonly hasGoogleWorkspaceConnected?: () => boolean;
  readonly hasMicrosoftWorkspaceConnected?: () => boolean;
}

function matchSpecialistForInboxSource(
  source: string,
  specialists: readonly PersistentAgentProfileView[],
): PersistentAgentProfileView | undefined {
  const hasApprovedTool = (
    agent: PersistentAgentProfileView,
    names: readonly string[],
  ) => {
    const tools = new Set(
      agent.approvedTools.map((tool) => tool.trim().toLowerCase()),
    );
    return names.some((name) => tools.has(name));
  };
  if (source === "github") {
    return (
      specialists.find((s) => s.roleTemplate === "engineering_lead") ??
      specialists.find((s) => hasApprovedTool(s, ["repo.read", "diff.read"]))
    );
  }
  if (source === "web") {
    return (
      specialists.find((s) => s.roleTemplate === "research_scientist") ??
      specialists.find((s) => s.roleTemplate === "business_analyst")
    );
  }
  if (source === "email") {
    return (
      specialists.find((s) => s.roleTemplate === "personal_assistant") ??
      specialists.find((s) => hasApprovedTool(s, ["mail.read"]))
    );
  }
  if (source === "calendar") {
    return (
      specialists.find((s) => s.roleTemplate === "personal_assistant") ??
      specialists.find((s) => hasApprovedTool(s, ["calendar.read"]))
    );
  }
  if (source === "follow_ups") {
    return (
      specialists.find((s) => s.roleTemplate === "sales_outreach") ??
      specialists.find((s) => s.roleTemplate === "operations_admin") ??
      specialists.find((s) => s.roleTemplate === "personal_assistant")
    );
  }
  if (source === "business") {
    return (
      specialists.find((s) => s.roleTemplate === "operations_admin") ??
      specialists.find((s) => s.roleTemplate === "marketing_manager") ??
      specialists.find((s) => s.roleTemplate === "business_analyst") ??
      specialists.find((s) => s.roleTemplate === "personal_assistant")
    );
  }
  return (
    specialists.find((s) => s.roleTemplate === "personal_assistant") ??
    specialists.find((s) => hasApprovedTool(s, ["inbox.read"]))
  );
}

function dedupeStrings(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.replace(/\s+/gu, " ").trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Main-process authority for persistent specialist agents, Chief of Staff
 * supervisory briefings, bounded owner-approved delegation, disjoint scoped
 * memory, per-run/daily budgets, and emergency permission containment.
 */
export class PersistentAgentsServiceV1 {
  readonly #founderState: FounderStateRepository;
  readonly #usageLog: UsageLog | undefined;
  readonly #now: () => Date;
  readonly #getScheduler:
    (() => PersistentAgentSchedulerAdapterV1 | undefined) | undefined;
  readonly #getProactiveState: (() => ProactiveStateV1 | undefined) | undefined;
  readonly #getPendingApprovalCount: (() => number) | undefined;
  readonly #getSourceCoverage:
    | (() =>
        | readonly ChiefOfStaffSourceCoverageView[]
        | Promise<readonly ChiefOfStaffSourceCoverageView[]>)
    | undefined;
  readonly #executeObjective:
    | ((
        context: PersistentAgentExecutionContextV1,
      ) => Promise<PersistentAgentExecutionResponseV1>)
    | undefined;
  readonly #synthesizeBriefing:
    | ((
        input: ChiefOfStaffSynthesisInputV1,
      ) => Promise<ChiefOfStaffSynthesisOutputV1 | undefined>)
    | undefined;
  readonly #getOpenItems: (() => readonly OwnerOpenItemV1[]) | undefined;
  readonly #hasGoogleWorkspaceConnected: (() => boolean) | undefined;
  readonly #hasMicrosoftWorkspaceConnected: (() => boolean) | undefined;
  readonly #triggerFingerprints = new Map<string, number>();
  readonly #inFlightProposalClaims = new Set<string>();
  #latestBriefing: ChiefOfStaffBriefingView | null = null;

  public constructor(options: PersistentAgentsServiceOptionsV1) {
    this.#founderState = options.founderState;
    this.#usageLog = options.usageLog;
    this.#now = options.now ?? (() => new Date());
    this.#getScheduler = options.getScheduler;
    this.#getProactiveState = options.getProactiveState;
    this.#getPendingApprovalCount = options.getPendingApprovalCount;
    this.#getSourceCoverage = options.getSourceCoverage;
    this.#executeObjective = options.executeObjective;
    this.#synthesizeBriefing = options.synthesizeBriefing;
    this.#getOpenItems = options.getOpenItems;
    this.#hasGoogleWorkspaceConnected = options.hasGoogleWorkspaceConnected;
    this.#hasMicrosoftWorkspaceConnected =
      options.hasMicrosoftWorkspaceConnected;
  }

  #reconcileDecisions(
    decisions: readonly ChiefOfStaffProposalDecisionRecordV1[],
  ): readonly ChiefOfStaffProposalDecisionRecordV1[] {
    const activities = this.listActivity();
    const nowMs = this.#now().getTime();
    const activeClaimLeaseMs = 5 * 60_000;
    return decisions.map((decision) => {
      if (
        decision.status !== "claimed" ||
        this.#inFlightProposalClaims.has(decision.proposalId)
      ) {
        return decision;
      }
      const matchedActivity = decision.resultId
        ? activities.find(
            (a) => a.id === decision.resultId && a.status === "completed",
          )
        : undefined;
      if (matchedActivity) {
        return {
          ...decision,
          completedAt: matchedActivity.createdAt,
          status: "completed" as const,
          summary: decision.summary || matchedActivity.summary,
        };
      }
      const claimedMs = decision.claimedAt
        ? Date.parse(decision.claimedAt)
        : NaN;
      if (
        Number.isFinite(claimedMs) &&
        nowMs - claimedMs < activeClaimLeaseMs
      ) {
        return decision;
      }
      return {
        ...decision,
        blockedReason: "Interrupted — review needed before retrying.",
        status: "interrupted" as const,
        summary: "Interrupted — review needed before retrying.",
      };
    });
  }

  #mergeBriefingWithDecisions(
    briefing: ChiefOfStaffBriefingView | null,
    decisions: readonly ChiefOfStaffProposalDecisionRecordV1[],
  ): ChiefOfStaffBriefingView | null {
    if (!briefing) return null;
    const reconciled = this.#reconcileDecisions(decisions);
    const byId = new Map<string, ChiefOfStaffProposalDecisionRecordV1>();
    for (const decision of reconciled) {
      byId.set(decision.proposalId, decision);
    }
    const dismissed = new Set(briefing.dismissedProposalIds ?? []);
    const proposals = briefing.proposals.map((proposal) => {
      const decision = byId.get(proposal.id);
      if (!decision) return proposal;
      if (decision.status === "dismissed" || decision.hidden === true) {
        dismissed.add(proposal.id);
      }
      const nextStatus: ChiefOfStaffProposalStatus = decision.status;
      return {
        ...proposal,
        ...(decision.attemptId ? { attemptId: decision.attemptId } : {}),
        ...(decision.blockedReason
          ? { blockedReason: decision.blockedReason }
          : {}),
        ...(decision.hidden ? { hidden: true } : {}),
        ...(decision.resultId ? { resultId: decision.resultId } : {}),
        ...(decision.status === "completed" && decision.summary
          ? { resultSummary: decision.summary }
          : {}),
        status: nextStatus,
      };
    });
    return {
      ...briefing,
      dismissedProposalIds: [...dismissed],
      proposals,
    };
  }

  #recordProposalDecision(
    record: ChiefOfStaffProposalDecisionRecordV1,
  ): ChiefOfStaffBriefingView | null {
    const persisted = this.#founderState.loadChiefOfStaffState();
    const baseBriefing = persisted.latestBriefing ?? this.#latestBriefing;
    const nextDecisions = [
      ...persisted.decisions.filter(
        (entry) => entry.proposalId !== record.proposalId,
      ),
      record,
    ].slice(-200);
    const hydrated = this.#mergeBriefingWithDecisions(
      baseBriefing,
      nextDecisions,
    );
    this.#founderState.saveChiefOfStaffState({
      decisions: nextDecisions,
      latestBriefing: baseBriefing,
      version: 1,
    });
    this.#latestBriefing = hydrated;
    return hydrated;
  }

  public getLatestChiefOfStaffBriefing(): ChiefOfStaffBriefingView | null {
    const persisted = this.#founderState.loadChiefOfStaffState();
    const base = persisted.latestBriefing ?? this.#latestBriefing;
    const merged = this.#mergeBriefingWithDecisions(base, persisted.decisions);
    this.#latestBriefing = merged;
    return merged;
  }

  public dismissChiefOfStaffProposalChecked(proposalId: string): {
    readonly rejected: boolean;
    readonly reason?: string;
    readonly briefing: ChiefOfStaffBriefingView | null;
  } {
    const cleanId = proposalId.trim();
    if (!cleanId) {
      return {
        briefing: this.getLatestChiefOfStaffBriefing(),
        rejected: false,
      };
    }
    const persisted = this.#founderState.loadChiefOfStaffState();
    const existing = persisted.decisions.find(
      (item) => item.proposalId === cleanId,
    );
    if (
      existing?.status === "completed" ||
      existing?.status === "claimed" ||
      this.#inFlightProposalClaims.has(cleanId)
    ) {
      return {
        briefing: this.getLatestChiefOfStaffBriefing(),
        reason:
          existing?.status === "completed"
            ? "This proposal is already completed and its draft is saved."
            : "This proposal is currently running and cannot be dismissed.",
        rejected: true,
      };
    }
    return {
      briefing: this.#recordProposalDecision({
        actor: "owner",
        decidedAt: this.#now().toISOString(),
        proposalId: cleanId,
        status: "dismissed",
      }),
      rejected: false,
    };
  }

  public dismissChiefOfStaffProposal(
    proposalId: string,
  ): ChiefOfStaffBriefingView | null {
    return this.dismissChiefOfStaffProposalChecked(proposalId).briefing;
  }

  public hideChiefOfStaffProposalResult(
    proposalId: string,
  ): ChiefOfStaffBriefingView | null {
    const cleanId = proposalId.trim();
    if (!cleanId) return this.getLatestChiefOfStaffBriefing();
    const persisted = this.#founderState.loadChiefOfStaffState();
    const existing = persisted.decisions.find(
      (item) => item.proposalId === cleanId,
    );
    if (!existing) return this.getLatestChiefOfStaffBriefing();
    return this.#recordProposalDecision({
      ...existing,
      hidden: true,
    });
  }

  public async approveChiefOfStaffProposal(
    proposalId: string,
    options?: {
      readonly actor?: "desktop" | "companion" | "owner";
      readonly retryInterrupted?: boolean;
    },
  ): Promise<ChiefOfStaffProposalDecisionResultView> {
    const cleanId = proposalId.trim();
    const actor = options?.actor ?? "owner";
    const persisted = this.#founderState.loadChiefOfStaffState();
    const reconciled = this.#reconcileDecisions(persisted.decisions);
    const current = this.#mergeBriefingWithDecisions(
      persisted.latestBriefing ?? this.#latestBriefing,
      reconciled,
    );
    const proposal = current?.proposals.find((item) => item.id === cleanId);
    if (!proposal || !proposal.targetAgentId) {
      return {
        error: "This briefing proposal is no longer available.",
        ok: false,
        status: "not_found",
        summary: "This briefing proposal is no longer available.",
        targetAgentName: "",
      };
    }
    const existingDecision = reconciled.find(
      (item) => item.proposalId === cleanId,
    );
    if (existingDecision?.status === "dismissed") {
      return {
        error: "This proposal was already dismissed.",
        ok: false,
        status: "already_decided",
        summary: "This proposal was already dismissed.",
        targetAgentName: proposal.targetAgentName,
      };
    }
    if (existingDecision?.status === "completed") {
      return {
        error: "This proposal was already approved and completed.",
        ok: false,
        ...(existingDecision.resultId
          ? { resultId: existingDecision.resultId }
          : {}),
        status: "already_decided",
        summary:
          existingDecision.summary ||
          "This proposal was already approved and completed.",
        targetAgentName: proposal.targetAgentName,
      };
    }
    if (
      existingDecision?.status === "claimed" ||
      this.#inFlightProposalClaims.has(cleanId)
    ) {
      return {
        error: "This proposal is already being handled.",
        ok: false,
        status: "already_claimed",
        summary: "This proposal is already being handled.",
        targetAgentName: proposal.targetAgentName,
      };
    }
    if (
      existingDecision?.status === "interrupted" &&
      options?.retryInterrupted !== true
    ) {
      const msg = "Interrupted — review needed before retrying.";
      return {
        blockedReason: msg,
        error: msg,
        ok: false,
        status: "interrupted",
        summary: msg,
        targetAgentName: proposal.targetAgentName,
      };
    }

    const attemptId = `att_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const claimedAt = this.#now().toISOString();
    this.#inFlightProposalClaims.add(cleanId);
    // Persist the claim synchronously BEFORE any await so a second instance or
    // restart sees the attempt immediately.
    this.#recordProposalDecision({
      actor,
      attemptId,
      claimedAt,
      decidedAt: claimedAt,
      proposalId: cleanId,
      status: "claimed",
    });

    try {
      const agents = this.list();
      const target = agents.find((item) => item.id === proposal.targetAgentId);
      if (!target) {
        const msg = `${proposal.targetAgentName || "That specialist"} is no longer available.`;
        this.#recordProposalDecision({
          actor,
          attemptId,
          blockedReason: msg,
          claimedAt,
          decidedAt: this.#now().toISOString(),
          proposalId: cleanId,
          status: "failed",
          summary: msg,
        });
        return {
          error: msg,
          ok: false,
          status: "failed",
          summary: msg,
          targetAgentName: proposal.targetAgentName,
        };
      }
      const distinctChief = agents.find(
        (item) =>
          item.id !== target.id &&
          item.roleTemplate === "chief_of_staff" &&
          item.status === "active",
      );
      const result = distinctChief
        ? await this.delegate({
            approvedByOwner: true,
            objective: proposal.objective,
            parentAgentId: distinctChief.id,
            targetAgentId: target.id,
          })
        : await this.run(target.id, proposal.objective);

      // The paired phone reads this field as the draft itself. Keep ordinary
      // drafts intact and explicitly mark an oversized result as incomplete.
      const draft = result.outputText || result.activity.summary;
      const summary =
        draft.length > 16_000
          ? draft.slice(0, 16_000).trimEnd() +
            "\n\n[Preview ends here. The draft exceeds the display limit.]"
          : draft;
      const finishedAt = this.#now().toISOString();
      if (result.activity.status === "completed" && !result.blockedReason) {
        this.#recordProposalDecision({
          actor,
          attemptId,
          claimedAt,
          completedAt: finishedAt,
          decidedAt: finishedAt,
          proposalId: cleanId,
          resultId: result.activity.id,
          status: "completed",
          summary,
        });
        return {
          ok: true,
          result,
          resultId: result.activity.id,
          status: "completed",
          summary,
          targetAgentName: target.name,
        };
      }
      if (
        result.activity.status === "blocked" ||
        result.activity.status === "denied" ||
        Boolean(result.blockedReason)
      ) {
        const blockedReason =
          result.blockedReason ||
          result.activity.summary ||
          "That specialist cannot handle this right now.";
        this.#recordProposalDecision({
          actor,
          attemptId,
          blockedReason,
          claimedAt,
          decidedAt: finishedAt,
          proposalId: cleanId,
          resultId: result.activity.id,
          status: "blocked",
          summary: blockedReason,
        });
        return {
          blockedReason,
          ok: false,
          result,
          resultId: result.activity.id,
          status: "blocked",
          summary: blockedReason,
          targetAgentName: target.name,
        };
      }
      const failureSummary =
        result.activity.summary || "Specialist run failed.";
      this.#recordProposalDecision({
        actor,
        attemptId,
        blockedReason: failureSummary,
        claimedAt,
        decidedAt: finishedAt,
        proposalId: cleanId,
        resultId: result.activity.id,
        status: "failed",
        summary: failureSummary,
      });
      return {
        error: failureSummary,
        ok: false,
        result,
        resultId: result.activity.id,
        status: "failed",
        summary: failureSummary,
        targetAgentName: target.name,
      };
    } catch (error) {
      const msg =
        error instanceof Error
          ? error.message
          : "Specialist execution failed unexpectedly.";
      this.#recordProposalDecision({
        actor,
        attemptId,
        blockedReason: msg,
        claimedAt,
        decidedAt: this.#now().toISOString(),
        proposalId: cleanId,
        status: "failed",
        summary: msg,
      });
      return {
        error: msg,
        ok: false,
        status: "failed",
        summary: msg,
        targetAgentName: proposal.targetAgentName,
      };
    } finally {
      this.#inFlightProposalClaims.delete(cleanId);
    }
  }

  public templates(): readonly PersistentAgentTemplateView[] {
    return PERSISTENT_AGENT_TEMPLATES_V1;
  }

  public list(): readonly PersistentAgentProfileView[] {
    const todayKey = this.#todayUtcKey();
    return this.#founderState
      .loadPersistentAgents()
      .map((agent) => normalizeDailyUsage(agent, todayKey));
  }

  public get(agentId: string): PersistentAgentProfileView | undefined {
    const cleanId = requireSafeId(agentId, "agentId");
    return this.list().find((agent) => agent.id === cleanId);
  }

  public create(input: CreatePersistentAgentInput): PersistentAgentProfileView {
    const existing = this.#founderState.loadPersistentAgents();
    if (existing.length >= MAX_AGENTS) {
      throw new TypeError(
        `You can create at most ${MAX_AGENTS} persistent specialists.`,
      );
    }
    const name = requireNonEmptyText(input.name, "name", 120);
    const template = requireTemplate(input.roleTemplate);
    const nowIso = this.#now().toISOString();
    const triggers = normalizeTriggers(input.triggers ?? []);
    const linkedScheduleId = triggers.find((t) => t.scheduleId)?.scheduleId;
    const budget = normalizeBudget(input.budget, template.defaultBudget);
    const maxDelegationDepth = normalizeDelegationDepth(
      input.maxDelegationDepth,
      template.defaultMaxDelegationDepth,
    );

    const profile: PersistentAgentProfileView = {
      schemaVersion: 1,
      id: `agent_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      name,
      roleTemplate: template.roleTemplate,
      purpose:
        input.purpose !== undefined
          ? input.purpose.trim().slice(0, 2_000)
          : template.purpose,
      instructions:
        input.instructions !== undefined
          ? input.instructions.trim().slice(0, 16_000)
          : template.defaultInstructions,
      responsibilities: normalizeStringList(
        input.responsibilities ?? template.defaultResponsibilities,
        "responsibilities",
        32,
        500,
      ),
      nonGoals: normalizeStringList(
        input.nonGoals ?? template.defaultNonGoals,
        "nonGoals",
        32,
        500,
      ),
      assignedProjectIds: normalizeIdList(
        input.assignedProjectIds ?? [],
        "assignedProjectIds",
        32,
      ),
      permittedFolderIds: normalizeStringList(
        input.permittedFolderIds ?? [],
        "permittedFolderIds",
        32,
        512,
      ),
      approvedTools: normalizeStringList(
        input.approvedTools ?? template.defaultApprovedTools,
        "approvedTools",
        64,
        128,
      ),
      memoryScope: input.memoryScope ?? template.defaultMemoryScope,
      sharedProjectMemoryIds: normalizeIdList(
        input.sharedProjectMemoryIds ?? [],
        "sharedProjectMemoryIds",
        32,
      ),
      budget,
      maxDelegationDepth,
      triggers,
      status: "active",
      ...(linkedScheduleId ? { scheduleId: linkedScheduleId } : {}),
      ...(input.modelPreference
        ? { modelPreference: normalizeModelPreference(input.modelPreference) }
        : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
      spentTodayUsdCents: 0,
      runsToday: 0,
    };

    this.#founderState.savePersistentAgents([...existing, profile]);
    return profile;
  }

  public update(
    agentId: string,
    patch: UpdatePersistentAgentInput,
    options?: { readonly actor?: PersistentAgentMutationActorV1 },
  ): PersistentAgentProfileView {
    const cleanId = requireSafeId(agentId, "agentId");
    const agents = this.list();
    const index = agents.findIndex((agent) => agent.id === cleanId);
    if (index === -1) {
      throw new TypeError(`Specialist '${cleanId}' was not found.`);
    }
    const current = agents[index]!;

    if (options?.actor?.kind === "agent") {
      const patchKeys = Object.keys(patch).filter(
        (key) => (patch as Record<string, unknown>)[key] !== undefined,
      );
      const touchesProtected = patchKeys.some((key) =>
        PERMISSION_MUTATION_FIELDS.has(key),
      );
      this.#appendActivity({
        agentId: current.id,
        agentName: current.name,
        kind: "permission_revoked",
        status: "denied",
        summary: touchesProtected
          ? `Blocked agent '${options.actor.agentId}' from modifying permissions, scopes, tools, or budgets.`
          : `Blocked agent '${options.actor.agentId}' from modifying specialist profile.`,
        costUsdCents: 0,
      });
      throw new TypeError(
        "Specialists cannot modify permissions, tools, folders, memory scopes, or budgets.",
      );
    }

    const roleTemplate = patch.roleTemplate
      ? requireTemplate(patch.roleTemplate).roleTemplate
      : current.roleTemplate;
    const triggers =
      patch.triggers !== undefined
        ? normalizeTriggers(patch.triggers)
        : current.triggers;
    const linkedScheduleId =
      current.scheduleId ?? triggers.find((t) => t.scheduleId)?.scheduleId;
    const nowIso = this.#now().toISOString();

    const updated: PersistentAgentProfileView = {
      ...current,
      name:
        patch.name !== undefined
          ? requireNonEmptyText(patch.name, "name", 120)
          : current.name,
      roleTemplate,
      purpose:
        patch.purpose !== undefined
          ? patch.purpose.trim().slice(0, 2_000)
          : current.purpose,
      instructions:
        patch.instructions !== undefined
          ? patch.instructions.trim().slice(0, 16_000)
          : current.instructions,
      responsibilities:
        patch.responsibilities !== undefined
          ? normalizeStringList(
              patch.responsibilities,
              "responsibilities",
              32,
              500,
            )
          : current.responsibilities,
      nonGoals:
        patch.nonGoals !== undefined
          ? normalizeStringList(patch.nonGoals, "nonGoals", 32, 500)
          : current.nonGoals,
      assignedProjectIds:
        patch.assignedProjectIds !== undefined
          ? normalizeIdList(patch.assignedProjectIds, "assignedProjectIds", 32)
          : current.assignedProjectIds,
      permittedFolderIds:
        patch.permittedFolderIds !== undefined
          ? normalizeStringList(
              patch.permittedFolderIds,
              "permittedFolderIds",
              32,
              512,
            )
          : current.permittedFolderIds,
      approvedTools:
        patch.approvedTools !== undefined
          ? normalizeStringList(patch.approvedTools, "approvedTools", 64, 128)
          : current.approvedTools,
      memoryScope: patch.memoryScope ?? current.memoryScope,
      sharedProjectMemoryIds:
        patch.sharedProjectMemoryIds !== undefined
          ? normalizeIdList(
              patch.sharedProjectMemoryIds,
              "sharedProjectMemoryIds",
              32,
            )
          : current.sharedProjectMemoryIds,
      budget:
        patch.budget !== undefined
          ? normalizeBudget(patch.budget, current.budget)
          : current.budget,
      maxDelegationDepth:
        patch.maxDelegationDepth !== undefined
          ? normalizeDelegationDepth(
              patch.maxDelegationDepth,
              current.maxDelegationDepth,
            )
          : current.maxDelegationDepth,
      triggers,
      status: patch.status ?? current.status,
      ...(linkedScheduleId ? { scheduleId: linkedScheduleId } : {}),
      ...(patch.modelPreference !== undefined
        ? { modelPreference: normalizeModelPreference(patch.modelPreference) }
        : current.modelPreference
          ? { modelPreference: current.modelPreference }
          : {}),
      updatedAt: nowIso,
    };

    const nextAgents = [...agents];
    nextAgents[index] = updated;
    this.#founderState.savePersistentAgents(nextAgents);
    return updated;
  }

  public linkSchedule(
    agentId: string,
    scheduleId: string | undefined,
  ): PersistentAgentProfileView {
    const cleanId = requireSafeId(agentId, "agentId");
    const cleanScheduleId =
      scheduleId !== undefined
        ? requireSafeId(scheduleId, "scheduleId")
        : undefined;
    const agents = this.list();
    const index = agents.findIndex((agent) => agent.id === cleanId);
    if (index === -1) {
      throw new TypeError(`Specialist '${cleanId}' was not found.`);
    }
    const current = agents[index]!;
    const withoutSchedule: Record<string, unknown> = { ...current };
    delete withoutSchedule["scheduleId"];
    const updated: PersistentAgentProfileView = {
      ...(withoutSchedule as unknown as PersistentAgentProfileView),
      ...(cleanScheduleId ? { scheduleId: cleanScheduleId } : {}),
      updatedAt: this.#now().toISOString(),
    };
    const nextAgents = [...agents];
    nextAgents[index] = updated;
    this.#founderState.savePersistentAgents(nextAgents);
    return updated;
  }

  public async delete(agentId: string): Promise<{ readonly deleted: boolean }> {
    const cleanId = requireSafeId(agentId, "agentId");
    const agents = this.list();
    const target = agents.find((agent) => agent.id === cleanId);
    if (!target) {
      return { deleted: false };
    }

    const scheduleIds = collectLinkedScheduleIds(target);
    this.#syncLinkedSchedules(scheduleIds, "delete");

    const remainingMemories = this.#founderState
      .loadPersistentAgentMemories()
      .filter(
        (memory) => !(memory.agentId === cleanId && memory.scope !== "project"),
      );
    this.#founderState.savePersistentAgentMemories(remainingMemories);

    this.#founderState.savePersistentAgents(
      agents.filter((agent) => agent.id !== cleanId),
    );
    return { deleted: true };
  }

  public async pause(agentId: string): Promise<PersistentAgentProfileView> {
    const cleanId = requireSafeId(agentId, "agentId");
    const agents = this.list();
    const index = agents.findIndex((agent) => agent.id === cleanId);
    if (index === -1) {
      throw new TypeError(`Specialist '${cleanId}' was not found.`);
    }
    const current = agents[index]!;
    this.#syncLinkedSchedules(collectLinkedScheduleIds(current), "pause");
    const updated: PersistentAgentProfileView = {
      ...current,
      status: "paused",
      updatedAt: this.#now().toISOString(),
    };
    const nextAgents = [...agents];
    nextAgents[index] = updated;
    this.#founderState.savePersistentAgents(nextAgents);
    this.#appendActivity({
      agentId: updated.id,
      agentName: updated.name,
      kind: "paused",
      status: "completed",
      summary: `Paused ${updated.name}.`,
      costUsdCents: 0,
    });
    return updated;
  }

  public async resume(agentId: string): Promise<PersistentAgentProfileView> {
    const cleanId = requireSafeId(agentId, "agentId");
    const agents = this.list();
    const index = agents.findIndex((agent) => agent.id === cleanId);
    if (index === -1) {
      throw new TypeError(`Specialist '${cleanId}' was not found.`);
    }
    const current = agents[index]!;
    this.#syncLinkedSchedules(collectLinkedScheduleIds(current), "resume");
    const updated: PersistentAgentProfileView = {
      ...current,
      status: "active",
      updatedAt: this.#now().toISOString(),
    };
    const nextAgents = [...agents];
    nextAgents[index] = updated;
    this.#founderState.savePersistentAgents(nextAgents);
    this.#appendActivity({
      agentId: updated.id,
      agentName: updated.name,
      kind: "resumed",
      status: "completed",
      summary: `Resumed ${updated.name}.`,
      costUsdCents: 0,
    });
    return updated;
  }

  public async pauseAll(): Promise<{ readonly pausedCount: number }> {
    const agents = this.list();
    let pausedCount = 0;
    const nowIso = this.#now().toISOString();
    const nextAgents = agents.map((agent) => {
      if (agent.status === "paused") return agent;
      pausedCount += 1;
      this.#syncLinkedSchedules(collectLinkedScheduleIds(agent), "pause");
      this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: "paused",
        status: "completed",
        summary: `Paused ${agent.name} via Pause All.`,
        costUsdCents: 0,
      });
      return {
        ...agent,
        status: "paused" as const,
        updatedAt: nowIso,
      };
    });
    if (pausedCount > 0) {
      this.#founderState.savePersistentAgents(nextAgents);
    }
    return { pausedCount };
  }

  public async revokePermissions(
    agentId: string,
  ): Promise<PersistentAgentProfileView> {
    const cleanId = requireSafeId(agentId, "agentId");
    const agents = this.list();
    const index = agents.findIndex((agent) => agent.id === cleanId);
    if (index === -1) {
      throw new TypeError(`Specialist '${cleanId}' was not found.`);
    }
    const current = agents[index]!;
    this.#syncLinkedSchedules(collectLinkedScheduleIds(current), "pause");
    const updated: PersistentAgentProfileView = {
      ...current,
      approvedTools: [],
      permittedFolderIds: [],
      sharedProjectMemoryIds: [],
      memoryScope: "agent_private",
      triggers: current.triggers.map((trigger) => ({
        ...trigger,
        enabled: false,
      })),
      updatedAt: this.#now().toISOString(),
    };
    const nextAgents = [...agents];
    nextAgents[index] = updated;
    this.#founderState.savePersistentAgents(nextAgents);
    this.#appendActivity({
      agentId: updated.id,
      agentName: updated.name,
      kind: "permission_revoked",
      status: "completed",
      summary: `Revoked all tools, folders, shared memories, and triggers for ${updated.name}.`,
      costUsdCents: 0,
    });
    return updated;
  }

  public listMemories(agentId: string): readonly PersistentAgentMemoryView[] {
    const agent = this.#requireAgent(agentId);
    const sharedProjects = new Set(agent.sharedProjectMemoryIds);
    return this.#founderState.loadPersistentAgentMemories().filter((memory) => {
      if (memory.scope === "agent_private") {
        return memory.agentId === agent.id;
      }
      if (memory.scope === "project") {
        return (
          memory.projectId !== undefined && sharedProjects.has(memory.projectId)
        );
      }
      return (
        memory.scope === "user_private" &&
        memory.agentId === agent.id &&
        agent.memoryScope === "user_private"
      );
    });
  }

  public addMemory(
    agentId: string,
    input: {
      readonly content: string;
      readonly projectId?: string;
      readonly classification?: DataClassification;
      readonly provenance?: string;
    },
  ): PersistentAgentMemoryView {
    const agent = this.#requireAgent(agentId);
    const content = requireNonEmptyText(input.content, "content", 16_000);
    const projectId =
      input.projectId !== undefined && input.projectId.trim().length > 0
        ? requireSafeId(input.projectId.trim(), "projectId")
        : undefined;
    if (projectId && !agent.sharedProjectMemoryIds.includes(projectId)) {
      throw new TypeError(
        `Project '${projectId}' is not listed in ${agent.name}'s sharedProjectMemoryIds.`,
      );
    }
    const classification = normalizeClassification(input.classification);
    const provenance =
      typeof input.provenance === "string" && input.provenance.trim().length > 0
        ? input.provenance.trim().slice(0, 256)
        : "owner:manual";
    const scope: PersistentAgentMemoryScope = projectId
      ? "project"
      : agent.memoryScope === "user_private"
        ? "user_private"
        : "agent_private";

    const record: PersistentAgentMemoryView = {
      id: `mem_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      agentId: agent.id,
      scope,
      ...(projectId ? { projectId } : {}),
      content,
      classification,
      provenance,
      createdAt: this.#now().toISOString(),
    };
    const memories = this.#founderState.loadPersistentAgentMemories();
    if (memories.length >= MAX_MEMORIES) {
      throw new TypeError(
        `Persistent agent memory limit (${MAX_MEMORIES}) reached.`,
      );
    }
    this.#founderState.savePersistentAgentMemories([...memories, record]);
    return record;
  }

  public deleteMemory(
    agentId: string,
    memoryId: string,
  ): { readonly deleted: boolean } {
    const agent = this.#requireAgent(agentId);
    const cleanMemoryId = requireSafeId(memoryId, "memoryId");
    const memories = this.#founderState.loadPersistentAgentMemories();
    const target = memories.find((memory) => memory.id === cleanMemoryId);
    if (!target) {
      return { deleted: false };
    }
    const canDelete =
      target.agentId === agent.id ||
      (target.scope === "project" &&
        target.projectId !== undefined &&
        agent.sharedProjectMemoryIds.includes(target.projectId));
    if (!canDelete) {
      return { deleted: false };
    }
    this.#founderState.savePersistentAgentMemories(
      memories.filter((memory) => memory.id !== cleanMemoryId),
    );
    return { deleted: true };
  }

  public listActivity(
    agentId?: string,
  ): readonly PersistentAgentActivityView[] {
    const cleanId =
      agentId !== undefined && agentId.trim().length > 0
        ? requireSafeId(agentId, "agentId")
        : undefined;
    const all = this.#founderState.loadPersistentAgentActivity();
    const filtered = cleanId
      ? all.filter((entry) => entry.agentId === cleanId)
      : all;
    return [...filtered].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    );
  }

  public async run(
    agentId: string,
    objective: string,
    options?: {
      readonly triggerKind?: PersistentAgentTriggerKind;
      readonly unattended?: boolean;
    },
  ): Promise<PersistentAgentRunResultView> {
    const agent = this.#requireAgent(agentId);
    const cleanObjective = requireNonEmptyText(objective, "objective", 16_000);
    const triggerKind = options?.triggerKind ?? "manual";
    const isUnattended =
      options?.unattended === true || triggerKind !== "manual";
    const activityKind = triggerKind === "manual" ? "run" : "trigger";

    return this.#executeWithGuards({
      agent,
      objective: cleanObjective,
      activityKind,
      triggerKind,
      isUnattended,
      delegationDepth: 0,
      effectiveBudget: agent.budget,
      effectiveApprovedTools: agent.approvedTools,
      effectivePermittedFolderIds: agent.permittedFolderIds,
      effectiveAssignedProjectIds: agent.assignedProjectIds,
      effectiveSharedProjectMemoryIds: agent.sharedProjectMemoryIds,
      effectiveMemoryScope: agent.memoryScope,
    });
  }

  public async fireTrigger(
    agentId: string,
    triggerId: string,
    objective: string,
    options?: { readonly eventFingerprint?: string },
  ): Promise<PersistentAgentRunResultView> {
    const agent = this.#requireAgent(agentId);
    const cleanTriggerId = requireSafeId(triggerId, "triggerId");
    const cleanObjective = requireNonEmptyText(objective, "objective", 16_000);
    const triggerIndex = agent.triggers.findIndex(
      (item) => item.id === cleanTriggerId || item.kind === cleanTriggerId,
    );
    if (triggerIndex === -1) {
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: "trigger",
        status: "blocked",
        summary: `Trigger '${cleanTriggerId}' not found on ${agent.name}.`,
        costUsdCents: 0,
      });
      return {
        activity,
        outputText: "",
        blockedReason: "Trigger was not found on this specialist.",
      };
    }

    const trigger = agent.triggers[triggerIndex]!;
    if (agent.status === "paused") {
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: "trigger",
        status: "blocked",
        summary: `Skipped trigger for paused specialist ${agent.name}.`,
        costUsdCents: 0,
      });
      return {
        activity,
        outputText: "",
        blockedReason: "This specialist is paused.",
      };
    }
    if (!trigger.enabled) {
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: "trigger",
        status: "blocked",
        summary: `Trigger '${trigger.id}' is disabled.`,
        costUsdCents: 0,
      });
      return {
        activity,
        outputText: "",
        blockedReason: "This trigger is disabled.",
      };
    }

    const nowMs = this.#now().getTime();
    const cooldownMs = Math.max(0, trigger.cooldownMinutes) * 60_000;
    if (trigger.lastTriggeredAt && cooldownMs > 0) {
      const lastMs = Date.parse(trigger.lastTriggeredAt);
      if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
        const activity = this.#appendActivity({
          agentId: agent.id,
          agentName: agent.name,
          kind: "trigger",
          status: "blocked",
          summary: `Suppressed duplicate trigger '${trigger.id}' within ${trigger.cooldownMinutes}m cooldown.`,
          costUsdCents: 0,
        });
        return {
          activity,
          outputText: "",
          blockedReason: `Trigger '${trigger.id}' is within its ${trigger.cooldownMinutes}-minute cooldown window.`,
        };
      }
    }

    if (options?.eventFingerprint) {
      const fpKey = `${agent.id}:${trigger.id}:${options.eventFingerprint}`;
      const prevFpAt = this.#triggerFingerprints.get(fpKey);
      const dedupWindowMs = Math.max(cooldownMs, 60_000);
      if (prevFpAt !== undefined && nowMs - prevFpAt < dedupWindowMs) {
        const activity = this.#appendActivity({
          agentId: agent.id,
          agentName: agent.name,
          kind: "trigger",
          status: "blocked",
          summary: `Deduplicated repeated trigger event for '${trigger.id}'.`,
          costUsdCents: 0,
        });
        return {
          activity,
          outputText: "",
          blockedReason: "Duplicate trigger event was suppressed.",
        };
      }
      this.#triggerFingerprints.set(fpKey, nowMs);
      if (this.#triggerFingerprints.size > 500) {
        const oldestKey = this.#triggerFingerprints.keys().next().value;
        if (oldestKey) this.#triggerFingerprints.delete(oldestKey);
      }
    }

    const isUnattended = trigger.kind !== "manual";
    const result = await this.#executeWithGuards({
      agent,
      objective: cleanObjective,
      activityKind: "trigger",
      triggerKind: trigger.kind,
      isUnattended,
      delegationDepth: 0,
      effectiveBudget: agent.budget,
      effectiveApprovedTools: agent.approvedTools,
      effectivePermittedFolderIds: agent.permittedFolderIds,
      effectiveAssignedProjectIds: agent.assignedProjectIds,
      effectiveSharedProjectMemoryIds: agent.sharedProjectMemoryIds,
      effectiveMemoryScope: agent.memoryScope,
    });

    if (result.activity.status === "completed") {
      const latestAgents = this.list();
      const latestIndex = latestAgents.findIndex(
        (item) => item.id === agent.id,
      );
      if (latestIndex !== -1) {
        const latest = latestAgents[latestIndex]!;
        const updatedTriggers = latest.triggers.map((item, idx) =>
          idx === triggerIndex
            ? { ...item, lastTriggeredAt: this.#now().toISOString() }
            : item,
        );
        const nextAgents = [...latestAgents];
        nextAgents[latestIndex] = {
          ...latest,
          triggers: updatedTriggers,
          updatedAt: this.#now().toISOString(),
        };
        this.#founderState.savePersistentAgents(nextAgents);
      }
    }

    return result;
  }

  public async chiefOfStaffReview(
    agentId?: string,
  ): Promise<ChiefOfStaffBriefingView> {
    const agents = this.list();
    let chief: PersistentAgentProfileView | undefined;
    if (agentId !== undefined && agentId.trim().length > 0) {
      chief = this.#requireAgent(agentId);
    } else {
      chief =
        agents.find(
          (item) =>
            item.roleTemplate === "chief_of_staff" && item.status === "active",
        ) ?? agents.find((item) => item.roleTemplate === "chief_of_staff");
    }

    const specialists = agents.filter(
      (item) =>
        item.id !== chief?.id &&
        item.roleTemplate !== "chief_of_staff" &&
        item.status === "active",
    );
    const projectIds = new Set<string>();
    let spentTodayUsdCents = 0;
    for (const agent of agents) {
      spentTodayUsdCents += agent.spentTodayUsdCents;
      if (agent.status === "active") {
        for (const projectId of agent.assignedProjectIds) {
          projectIds.add(projectId);
        }
      }
    }

    const proactiveState = this.#getProactiveState?.();
    const pendingInboxCount = proactiveState?.unreadCount ?? 0;
    const pendingApprovalCount = this.#getPendingApprovalCount?.() ?? 0;
    const inboxItems = proactiveState?.activeItems ?? [];
    const recentActivity = this.listActivity().slice(0, 20);
    const meaningfulRecentActivity = recentActivity.filter(
      (entry) => entry.kind !== "briefing",
    );
    const blockedCount = recentActivity.filter(
      (entry) => entry.status === "blocked" || entry.status === "failed",
    ).length;

    const prioritiesRaw: string[] = [];
    if (pendingApprovalCount > 0) {
      prioritiesRaw.push(
        `${pendingApprovalCount} approval${pendingApprovalCount === 1 ? "" : "s"} waiting for your decision.`,
      );
    }
    for (const item of inboxItems.slice(0, 3)) {
      prioritiesRaw.push(
        `[${item.severity.toUpperCase()}] ${item.title}: ${item.summary}`,
      );
    }
    if (blockedCount > 0) {
      prioritiesRaw.push(
        `Review ${plural(blockedCount, "recent blocked or failed specialist run")} in the activity log.`,
      );
    }
    if (prioritiesRaw.length === 0) {
      prioritiesRaw.push(
        specialists.length === 1
          ? "1 active specialist is ready for owner-directed tasks."
          : specialists.length > 1
            ? `All ${plural(specialists.length, "active specialist")} are ready for owner-directed tasks.`
            : "No active specialists yet — create a specialist from a starter template when ready.",
      );
    }
    const priorities = [...dedupeStrings(prioritiesRaw)];

    const proposals: ChiefOfStaffDelegationProposalView[] = [];
    const seenProposalIds = new Set<string>();
    for (const item of inboxItems.slice(0, 3)) {
      const matchedSpecialist = matchSpecialistForInboxSource(
        item.source,
        specialists,
      );
      if (!matchedSpecialist) continue;
      const objective =
        item.draftedAction?.prompt ??
        `Prepare a concise summary and next-step options for: ${item.title}`;
      const proposalId = `prop_${createHash("sha256")
        .update(`${item.id}:${matchedSpecialist.id}:${objective}`)
        .digest("hex")
        .slice(0, 16)}`;
      if (seenProposalIds.has(proposalId)) continue;
      seenProposalIds.add(proposalId);
      proposals.push({
        id: proposalId,
        targetAgentId: matchedSpecialist.id,
        targetAgentName: matchedSpecialist.name,
        roleTemplate: matchedSpecialist.roleTemplate,
        objective,
        rationale: `Triggered by ${item.source} item (${item.severity}).`,
        estimatedCostUsdCents: Math.min(
          matchedSpecialist.budget.maxCostUsdCentsPerRun,
          25,
        ),
        requiresOwnerApproval: true,
        status: "pending",
      });
    }

    const generatedAt = this.#now().toISOString();
    const providedCoverage = this.#getSourceCoverage
      ? await Promise.resolve(this.#getSourceCoverage()).catch(() => undefined)
      : undefined;
    const coverage: readonly ChiefOfStaffSourceCoverageView[] =
      providedCoverage && providedCoverage.length > 0
        ? providedCoverage
        : computeProactiveSourceCoverage({
            activeSpecialistCount: specialists.length,
            hasGoogleConnected: Boolean(this.#hasGoogleWorkspaceConnected?.()),
            hasMicrosoftConnected: Boolean(
              this.#hasMicrosoftWorkspaceConnected?.(),
            ),
            nowMs: this.#now().getTime(),
            ...(proactiveState ? { proactiveState } : {}),
          });
    const calendarCov = coverage.find((c) => c.source === "calendar");
    const inboxCov = coverage.find((c) => c.source === "inbox");
    const calendarFailed =
      calendarCov?.status === "failed" ||
      calendarCov?.status === "unavailable" ||
      calendarCov?.status === "partial";
    const calendarOffWhileConnected = calendarCov?.status === "off";
    const hasConnectedMailbox =
      Boolean(this.#hasGoogleWorkspaceConnected?.()) ||
      Boolean(this.#hasMicrosoftWorkspaceConnected?.());
    const hasIncompleteCoverage = coverage.some(
      (entry) =>
        entry.source !== "specialists" &&
        !(entry.source === "commitments" && entry.status === "off") &&
        (entry.status === "paused" ||
          entry.status === "never_checked" ||
          entry.status === "stale" ||
          entry.status === "partial" ||
          entry.status === "failed" ||
          entry.status === "unavailable" ||
          entry.status === "off"),
    );
    const hasUnavailableCoverage =
      calendarFailed ||
      inboxCov?.status === "failed" ||
      inboxCov?.status === "unavailable";
    const hasActiveMonitoringSource = coverage.some(
      (entry) =>
        entry.source !== "specialists" &&
        entry.status !== "not_connected" &&
        !(entry.source === "commitments" && entry.status === "off"),
    );
    const isFreshIdle =
      specialists.length === 0 &&
      pendingInboxCount === 0 &&
      pendingApprovalCount === 0 &&
      inboxItems.length === 0 &&
      meaningfulRecentActivity.length === 0 &&
      spentTodayUsdCents === 0 &&
      !hasConnectedMailbox &&
      !hasActiveMonitoringSource;
    const isQuietBriefing =
      specialists.length === 0 &&
      pendingInboxCount === 0 &&
      pendingApprovalCount === 0 &&
      inboxItems.length === 0 &&
      meaningfulRecentActivity.length === 0 &&
      spentTodayUsdCents === 0 &&
      !hasUnavailableCoverage &&
      !hasIncompleteCoverage;

    const summaryParts: string[] = [
      `${plural(specialists.length, "active specialist")} across ${plural(projectIds.size, "assigned project")}`,
      `${plural(pendingInboxCount, "unread inbox item")}`,
    ];
    if (pendingApprovalCount > 0) {
      summaryParts.push(`${plural(pendingApprovalCount, "approval")} waiting`);
    }
    if (spentTodayUsdCents > 0) {
      summaryParts.push(
        `$${(spentTodayUsdCents / 100).toFixed(2)} spent today`,
      );
    }
    const inboxFresh =
      inboxCov?.status === "fresh" || inboxCov?.status === "ok";
    const calendarFresh =
      calendarCov?.status === "fresh" || calendarCov?.status === "ok";
    const quietConnectedSummary =
      inboxFresh && calendarFresh
        ? "Nothing waiting in your connected inbox or calendar right now."
        : inboxFresh
          ? "Nothing waiting in your connected inbox right now."
          : calendarFresh
            ? "Nothing waiting in your connected calendar right now."
            : "Nothing waiting right now.";
    const deterministicSummary = isQuietBriefing
      ? isFreshIdle
        ? "Nothing scheduled or waiting yet. Tap Brief me any time, or add a routine with +."
        : quietConnectedSummary
      : `${summaryParts.join("; ")}.`;

    // Structured Dots/Duet-style sections (deterministic fallback when offline).
    const todayItems = dedupeStrings(
      inboxItems
        .filter(
          (item) => item.source === "calendar" || item.severity === "urgent",
        )
        .slice(0, 4)
        .map((item) => `${item.title}: ${item.summary}`),
    );
    const waitingItems = dedupeStrings(
      inboxItems
        .filter((item) => item.source === "email" || item.source === "github")
        .slice(0, 4)
        .map((item) => `${item.title}: ${item.summary}`),
    );
    const commitmentItems = dedupeStrings(
      inboxItems
        .filter((item) => item.source === "system")
        .slice(0, 4)
        .map((item) => `${item.title}: ${item.summary}`),
    );
    const movedItems = dedupeStrings(
      meaningfulRecentActivity
        .filter((entry) => entry.status === "completed")
        .slice(0, 4)
        .map((entry) => `${entry.agentName}: ${entry.summary}`),
    );
    const deterministicSections: ChiefOfStaffBriefingSectionView[] = [
      ...(todayItems.length > 0
        ? [{ kind: "today" as const, title: "Today", items: todayItems }]
        : []),
      ...(waitingItems.length > 0
        ? [
            {
              kind: "waiting" as const,
              title: "Waiting on you",
              items: waitingItems,
            },
          ]
        : []),
      ...(commitmentItems.length > 0
        ? [
            {
              kind: "commitments" as const,
              title: "Open commitments",
              items: commitmentItems,
            },
          ]
        : []),
      ...(movedItems.length > 0
        ? [{ kind: "moved" as const, title: "What moved", items: movedItems }]
        : []),
    ];

    const hasMailOrCalendar = inboxItems.some(
      (item) => item.source === "email" || item.source === "calendar",
    );
    const googleWorkspaceIsolated =
      Boolean(this.#hasGoogleWorkspaceConnected?.()) || hasMailOrCalendar;

    let headline: string;
    if (pendingApprovalCount > 0 && pendingInboxCount > 0) {
      const total = pendingApprovalCount + pendingInboxCount;
      headline = `${plural(total, "item")} waiting for your review.`;
    } else if (pendingApprovalCount > 0) {
      headline = `${plural(pendingApprovalCount, "decision")} waiting for you.`;
    } else if (pendingInboxCount > 0) {
      headline = `${plural(pendingInboxCount, "item")} waiting for your review.`;
    } else if (calendarFailed) {
      headline = "Calendar unavailable. Meeting preparation may be incomplete.";
    } else if (calendarOffWhileConnected) {
      headline =
        "Calendar check is turned off — meeting preparation may be incomplete.";
    } else if (hasUnavailableCoverage) {
      headline = "Some sources could not be checked.";
    } else if (hasIncompleteCoverage) {
      headline = "Checks have not run recently — brief may be incomplete.";
    } else if (isQuietBriefing) {
      headline = isFreshIdle ? "Ready when you are." : "All quiet today.";
    } else {
      headline = NOTHING_WAITING_HEADLINE;
    }
    let summary = deterministicSummary;
    let finalPriorities: readonly string[] = isQuietBriefing ? [] : priorities;
    let sections: readonly ChiefOfStaffBriefingSectionView[] = isQuietBriefing
      ? []
      : deterministicSections;
    let usedAiSynthesis = false;

    if (this.#synthesizeBriefing && !isQuietBriefing) {
      const contextLines = [
        `Active specialists: ${specialists.map((s) => `${s.name} (${s.roleTemplate})`).join(", ") || "none"}.`,
        `Assigned projects: ${projectIds.size}. Spend today: $${(spentTodayUsdCents / 100).toFixed(2)}.`,
        `Pending approvals: ${pendingApprovalCount}.`,
        `Coverage: ${coverage.map((c) => `${c.source}=${c.status}`).join(", ")}.`,
        inboxItems.length > 0
          ? `Inbox items (${inboxItems.length}):\n${inboxItems
              .slice(0, 10)
              .map(
                (i) => `- [${i.source}/${i.severity}] ${i.title}: ${i.summary}`,
              )
              .join("\n")}`
          : "Inbox items: none.",
        meaningfulRecentActivity.length > 0
          ? `Recent specialist runs:\n${meaningfulRecentActivity
              .slice(0, 8)
              .map((a) => `- ${a.agentName} (${a.status}): ${a.summary}`)
              .join("\n")}`
          : "Recent specialist runs: none.",
      ].join("\n\n");
      try {
        const synthesised = await this.#synthesizeBriefing({
          contextSummary: contextLines,
          googleWorkspaceIsolated,
        });
        if (synthesised && synthesised.summary.trim().length > 0) {
          const synthHeadline = synthesised.headline.trim();
          const hasActionableOrUnavailable =
            pendingApprovalCount > 0 ||
            pendingInboxCount > 0 ||
            hasUnavailableCoverage ||
            hasIncompleteCoverage;
          const falselyQuiet =
            hasActionableOrUnavailable &&
            /\b(?:quiet|all\s+clear|nothing\s+(?:waiting|needs)|no\s+waiting\s+items)\b/iu.test(
              synthHeadline,
            );
          if (synthHeadline && !falselyQuiet) {
            headline = synthHeadline;
          }
          summary = synthesised.summary.trim();
          if (synthesised.priorities.length > 0) {
            finalPriorities = dedupeStrings(synthesised.priorities);
          }
          if (synthesised.sections && synthesised.sections.length > 0) {
            sections = synthesised.sections
              .map((section) => ({
                ...section,
                items: section.items.filter((item) => {
                  const trimmed = item.trim();
                  return (
                    trimmed.length > 0 &&
                    !PLACEHOLDER_BRIEFING_ITEM_RE.test(trimmed)
                  );
                }),
              }))
              .filter((section) => section.items.length > 0);
          }
          usedAiSynthesis = true;
        }
      } catch {
        // Offline or synthesis failure always falls back cleanly to deterministic briefing.
      }
    }

    let openItems: readonly DatedOpenItemV1[] = [];
    try {
      openItems = orderOpenItems(this.#getOpenItems?.() ?? [], this.#now());
    } catch {
      // A briefing without the saved list is better than no briefing.
    }
    if (openItems.length > 0) {
      const shown = openItems.slice(0, 6);
      sections = addBriefingItems(
        addBriefingItems(
          sections,
          "today",
          "Today",
          shown.filter((item) => item.daysAway === 0).map((item) => item.text),
        ),
        "commitments",
        "Open commitments",
        shown
          .filter((item) => item.daysAway !== 0)
          .map((item) =>
            item.daysAway !== undefined && item.daysAway < 0
              ? `${item.text} (date has passed)`
              : item.text,
          ),
      );
      if (isQuietBriefing || headline === NOTHING_WAITING_HEADLINE) {
        headline = `${plural(openItems.length, "thing")} on your list.`;
        const next = openItems.find((item) => (item.daysAway ?? -1) >= 0);
        summary = next
          ? `Next up: ${next.text.replace(/[.!\s]+$/u, "")}.`
          : "Nothing with a date coming up.";
      }
    }

    this.#appendActivity({
      agentId: chief?.id ?? "chief_of_staff",
      agentName: chief?.name ?? "Chief of Staff",
      kind: "briefing",
      status: "completed",
      summary: `Briefing generated (${plural(proposals.length, "proposal")} awaiting owner approval).`,
      costUsdCents: 0,
    });

    const persisted = this.#founderState.loadChiefOfStaffState();
    const rawBriefing: ChiefOfStaffBriefingView = {
      generatedAt,
      ...(chief ? { agentId: chief.id } : {}),
      headline,
      summary,
      activeProjectCount: projectIds.size,
      activeSpecialistCount: specialists.length,
      pendingInboxCount,
      spentTodayUsdCents,
      priorities: finalPriorities,
      ...(sections.length > 0 ? { sections } : {}),
      proposals,
      dismissedProposalIds: [],
      usedAiSynthesis,
      coverage,
    };
    this.#founderState.saveChiefOfStaffState({
      decisions: persisted.decisions,
      latestBriefing: rawBriefing,
      version: 1,
    });
    const hydrated = this.#mergeBriefingWithDecisions(
      rawBriefing,
      persisted.decisions,
    )!;
    this.#latestBriefing = hydrated;
    return hydrated;
  }

  public async delegate(input: {
    readonly parentAgentId: string;
    readonly targetAgentId: string;
    readonly objective: string;
    readonly approvedByOwner: boolean;
    readonly currentDepth?: number;
    readonly delegationChain?: readonly string[];
    readonly unattended?: boolean;
  }): Promise<PersistentAgentRunResultView> {
    const parent = this.#requireAgent(input.parentAgentId);
    const target = this.#requireAgent(input.targetAgentId);
    const cleanObjective = requireNonEmptyText(
      input.objective,
      "objective",
      16_000,
    );

    if (input.approvedByOwner !== true) {
      const activity = this.#appendActivity({
        agentId: target.id,
        agentName: target.name,
        kind: "delegation",
        status: "denied",
        summary: `Denied unapproved delegation from ${parent.name} to ${target.name}.`,
        costUsdCents: 0,
        delegatedByAgentId: parent.id,
      });
      return {
        activity,
        outputText: "",
        blockedReason:
          "Owner approval is required before delegating work to a specialist.",
      };
    }

    if (parent.id === target.id) {
      const activity = this.#appendActivity({
        agentId: target.id,
        agentName: target.name,
        kind: "delegation",
        status: "denied",
        summary: `Blocked self-delegation attempt by ${parent.name}.`,
        costUsdCents: 0,
        delegatedByAgentId: parent.id,
      });
      return {
        activity,
        outputText: "",
        blockedReason: "A specialist cannot delegate work to itself.",
      };
    }

    const chain = input.delegationChain ?? [parent.id];
    if (chain.includes(target.id)) {
      const activity = this.#appendActivity({
        agentId: target.id,
        agentName: target.name,
        kind: "delegation",
        status: "denied",
        summary: `Blocked cyclic delegation from ${parent.name} to ${target.name}.`,
        costUsdCents: 0,
        delegatedByAgentId: parent.id,
      });
      return {
        activity,
        outputText: "",
        blockedReason: "Delegation cycle detected.",
      };
    }

    const currentDepth = input.currentDepth ?? 0;
    const effectiveMaxDepth = Math.min(
      parent.maxDelegationDepth,
      HARD_MAX_DELEGATION_DEPTH,
    );
    if (
      !Number.isSafeInteger(currentDepth) ||
      currentDepth < 0 ||
      currentDepth >= effectiveMaxDepth
    ) {
      const activity = this.#appendActivity({
        agentId: target.id,
        agentName: target.name,
        kind: "delegation",
        status: "denied",
        summary: `Blocked delegation from ${parent.name} to ${target.name}: depth ${currentDepth} exceeds allowed limit (${effectiveMaxDepth}).`,
        costUsdCents: 0,
        delegatedByAgentId: parent.id,
      });
      return {
        activity,
        outputText: "",
        blockedReason: `Delegation depth limit reached (maximum depth is ${HARD_MAX_DELEGATION_DEPTH}).`,
      };
    }

    if (parent.status === "paused" || target.status === "paused") {
      const activity = this.#appendActivity({
        agentId: target.id,
        agentName: target.name,
        kind: "delegation",
        status: "blocked",
        summary: `Blocked delegation because ${parent.status === "paused" ? parent.name : target.name} is paused.`,
        costUsdCents: 0,
        delegatedByAgentId: parent.id,
      });
      return {
        activity,
        outputText: "",
        blockedReason:
          "Cannot delegate while the parent or target specialist is paused.",
      };
    }

    const parentRemainingDailyCents = Math.max(
      0,
      parent.budget.maxCostUsdCentsPerDay - parent.spentTodayUsdCents,
    );
    const parentRemainingRuns = Math.max(
      0,
      parent.budget.maxRunsPerDay - parent.runsToday,
    );
    const targetRemainingDailyCents = Math.max(
      0,
      target.budget.maxCostUsdCentsPerDay - target.spentTodayUsdCents,
    );
    const targetRemainingRuns = Math.max(
      0,
      target.budget.maxRunsPerDay - target.runsToday,
    );

    if (
      parentRemainingRuns <= 0 ||
      targetRemainingRuns <= 0 ||
      parentRemainingDailyCents <= 0 ||
      targetRemainingDailyCents <= 0
    ) {
      const activity = this.#appendActivity({
        agentId: target.id,
        agentName: target.name,
        kind: "delegation",
        status: "blocked",
        summary: `Blocked delegation from ${parent.name} to ${target.name}: daily budget or run limit reached.`,
        costUsdCents: 0,
        delegatedByAgentId: parent.id,
      });
      return {
        activity,
        outputText: "",
        blockedReason: "Daily budget or run limit reached.",
      };
    }

    const effectiveBudget: PersistentAgentBudgetView = {
      maxCostUsdCentsPerRun: Math.min(
        parent.budget.maxCostUsdCentsPerRun,
        target.budget.maxCostUsdCentsPerRun,
        parentRemainingDailyCents,
        targetRemainingDailyCents,
      ),
      maxCostUsdCentsPerDay: Math.min(
        parent.budget.maxCostUsdCentsPerDay,
        target.budget.maxCostUsdCentsPerDay,
      ),
      maxRunsPerDay: Math.min(
        parent.budget.maxRunsPerDay,
        target.budget.maxRunsPerDay,
      ),
    };

    const effectiveApprovedTools = intersectStrings(
      parent.approvedTools,
      target.approvedTools,
    );
    const effectivePermittedFolderIds = intersectStrings(
      parent.permittedFolderIds,
      target.permittedFolderIds,
    );
    const effectiveAssignedProjectIds = intersectStrings(
      parent.assignedProjectIds,
      target.assignedProjectIds,
    );
    const effectiveSharedProjectMemoryIds = intersectStrings(
      parent.sharedProjectMemoryIds,
      target.sharedProjectMemoryIds,
    );
    const effectiveMemoryScope =
      MEMORY_SCOPE_RANK[parent.memoryScope] <=
      MEMORY_SCOPE_RANK[target.memoryScope]
        ? parent.memoryScope
        : target.memoryScope;

    return this.#executeWithGuards({
      agent: target,
      objective: cleanObjective,
      activityKind: "delegation",
      triggerKind: "manual",
      isUnattended: input.unattended === true,
      delegationDepth: currentDepth + 1,
      delegatedByAgentId: parent.id,
      effectiveBudget,
      effectiveApprovedTools,
      effectivePermittedFolderIds,
      effectiveAssignedProjectIds,
      effectiveSharedProjectMemoryIds,
      effectiveMemoryScope,
    });
  }

  async #executeWithGuards(input: {
    readonly agent: PersistentAgentProfileView;
    readonly objective: string;
    readonly activityKind: "run" | "delegation" | "trigger";
    readonly triggerKind: PersistentAgentTriggerKind;
    readonly isUnattended: boolean;
    readonly delegationDepth: number;
    readonly delegatedByAgentId?: string;
    readonly effectiveBudget: PersistentAgentBudgetView;
    readonly effectiveApprovedTools: readonly string[];
    readonly effectivePermittedFolderIds: readonly string[];
    readonly effectiveAssignedProjectIds: readonly string[];
    readonly effectiveSharedProjectMemoryIds: readonly string[];
    readonly effectiveMemoryScope: PersistentAgentMemoryScope;
  }): Promise<PersistentAgentRunResultView> {
    const { agent } = input;
    if (agent.status === "paused") {
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: input.activityKind,
        status: "blocked",
        summary: `Skipped ${input.activityKind} because ${agent.name} is paused.`,
        costUsdCents: 0,
        ...(input.delegatedByAgentId
          ? { delegatedByAgentId: input.delegatedByAgentId }
          : {}),
      });
      return {
        activity,
        outputText: "",
        blockedReason: "This specialist is currently paused.",
      };
    }

    if (
      input.isUnattended &&
      agent.modelPreference &&
      !mayRunWhileAway(
        agent.modelPreference.providerId,
        this.#founderState.loadAllowSubscriptionCliUnattended(),
      )
    ) {
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: input.activityKind,
        status: "blocked",
        summary: `Blocked unattended subscription CLI route (${agent.modelPreference.providerId}) for ${agent.name}.`,
        costUsdCents: 0,
        ...(input.delegatedByAgentId
          ? { delegatedByAgentId: input.delegatedByAgentId }
          : {}),
      });
      return {
        activity,
        outputText: "",
        blockedReason: planBlockedWhileAwayMessage(
          agent.modelPreference.providerId,
        ),
      };
    }

    if (agent.runsToday >= input.effectiveBudget.maxRunsPerDay) {
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: input.activityKind,
        status: "blocked",
        summary: `Blocked ${agent.name}: daily run limit (${input.effectiveBudget.maxRunsPerDay}) reached.`,
        costUsdCents: 0,
        ...(input.delegatedByAgentId
          ? { delegatedByAgentId: input.delegatedByAgentId }
          : {}),
      });
      return {
        activity,
        outputText: "",
        blockedReason: `Daily run limit (${input.effectiveBudget.maxRunsPerDay}) reached for ${agent.name}.`,
      };
    }

    const remainingDailyCents = Math.max(
      0,
      input.effectiveBudget.maxCostUsdCentsPerDay - agent.spentTodayUsdCents,
    );
    const effectivePerRunCapCents = Math.min(
      input.effectiveBudget.maxCostUsdCentsPerRun,
      remainingDailyCents,
    );
    if (
      agent.spentTodayUsdCents >= input.effectiveBudget.maxCostUsdCentsPerDay ||
      effectivePerRunCapCents <= 0
    ) {
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: input.activityKind,
        status: "blocked",
        summary: `Blocked ${agent.name}: daily spend ceiling reached.`,
        costUsdCents: 0,
        ...(input.delegatedByAgentId
          ? { delegatedByAgentId: input.delegatedByAgentId }
          : {}),
      });
      return {
        activity,
        outputText: "",
        blockedReason: `Daily spend limit ($${(input.effectiveBudget.maxCostUsdCentsPerDay / 100).toFixed(2)}) reached for ${agent.name}.`,
      };
    }

    const scopedMemories = this.#scopedMemoriesForExecution(
      agent,
      input.effectiveMemoryScope,
      input.effectiveSharedProjectMemoryIds,
    );
    const highestClassification = highestMemoryClassification(scopedMemories);
    // Restricted memories never leave the device for cloud execution.
    const outboundMemories =
      highestClassification === "restricted"
        ? scopedMemories.filter((m) => m.classification !== "restricted")
        : scopedMemories;

    const reservationId = `agent_run_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    let releaseRollingSpend: (() => void) | undefined;
    if (this.#usageLog) {
      const caps = this.#founderState.loadRollingSpendCaps();
      const reservation = this.#usageLog.tryReserveRollingSpend({
        reservationId,
        caps,
        estimatedSpendUsd: effectivePerRunCapCents / 100,
      });
      if (!reservation.ok) {
        const activity = this.#appendActivity({
          agentId: agent.id,
          agentName: agent.name,
          kind: input.activityKind,
          status: "blocked",
          summary: `Blocked ${agent.name}: ${reservation.reason}`,
          costUsdCents: 0,
          ...(input.delegatedByAgentId
            ? { delegatedByAgentId: input.delegatedByAgentId }
            : {}),
        });
        return {
          activity,
          outputText: "",
          blockedReason: reservation.reason,
        };
      }
      releaseRollingSpend = reservation.release;
    }

    try {
      const execContext: PersistentAgentExecutionContextV1 = {
        agent,
        objective: input.objective,
        classification: highestClassification,
        effectiveBudget: {
          ...input.effectiveBudget,
          maxCostUsdCentsPerRun: effectivePerRunCapCents,
        },
        effectiveApprovedTools: input.effectiveApprovedTools,
        effectivePermittedFolderIds: input.effectivePermittedFolderIds,
        effectiveAssignedProjectIds: input.effectiveAssignedProjectIds,
        effectiveSharedProjectMemoryIds: input.effectiveSharedProjectMemoryIds,
        effectiveMemoryScope: input.effectiveMemoryScope,
        memories: outboundMemories,
        isUnattended: input.isUnattended,
        triggerKind: input.triggerKind,
        delegationDepth: input.delegationDepth,
        ...(input.delegatedByAgentId
          ? { delegatedByAgentId: input.delegatedByAgentId }
          : {}),
      };

      const response = this.#executeObjective
        ? await this.#executeObjective(execContext)
        : defaultExecutionFallback(execContext);

      if (
        response.estimatedCostUsdCents !== undefined &&
        response.estimatedCostUsdCents > effectivePerRunCapCents
      ) {
        const activity = this.#appendActivity({
          agentId: agent.id,
          agentName: agent.name,
          kind: input.activityKind,
          status: "blocked",
          summary: `Blocked ${agent.name}: estimated run cost (${response.estimatedCostUsdCents}¢) exceeds per-run ceiling (${effectivePerRunCapCents}¢).`,
          costUsdCents: 0,
          ...(input.delegatedByAgentId
            ? { delegatedByAgentId: input.delegatedByAgentId }
            : {}),
        });
        return {
          activity,
          outputText: "",
          blockedReason: `Estimated run cost exceeds the per-run cap ($${(effectivePerRunCapCents / 100).toFixed(2)}).`,
        };
      }

      if (response.blockedReason || response.status === "blocked") {
        const reason =
          response.blockedReason ?? "Run was blocked by runtime guardrails.";
        const activity = this.#appendActivity({
          agentId: agent.id,
          agentName: agent.name,
          kind: input.activityKind,
          status: "blocked",
          summary: reason,
          costUsdCents: 0,
          ...(input.delegatedByAgentId
            ? { delegatedByAgentId: input.delegatedByAgentId }
            : {}),
        });
        return {
          activity,
          outputText: "",
          blockedReason: reason,
        };
      }

      if (response.status === "failed") {
        const activity = this.#appendActivity({
          agentId: agent.id,
          agentName: agent.name,
          kind: input.activityKind,
          status: "failed",
          summary: response.outputText || `${agent.name} run failed.`,
          costUsdCents: Math.max(0, Math.round(response.costUsdCents)),
          ...(input.delegatedByAgentId
            ? { delegatedByAgentId: input.delegatedByAgentId }
            : {}),
        });
        return {
          activity,
          outputText: response.outputText,
        };
      }

      const costUsdCents = Math.max(0, Math.round(response.costUsdCents));
      if (costUsdCents > effectivePerRunCapCents) {
        const nowIso = this.#now().toISOString();
        this.#recordRunSpend(agent.id, costUsdCents, nowIso);
        const activity = this.#appendActivity({
          agentId: agent.id,
          agentName: agent.name,
          kind: input.activityKind,
          status: "blocked",
          summary: `Stopped ${agent.name}: run cost (${costUsdCents}¢) exceeded per-run ceiling (${effectivePerRunCapCents}¢).`,
          costUsdCents,
          ...(input.delegatedByAgentId
            ? { delegatedByAgentId: input.delegatedByAgentId }
            : {}),
        });
        return {
          activity,
          outputText: "",
          blockedReason: `Run cost ($${(costUsdCents / 100).toFixed(2)}) exceeded per-run ceiling ($${(effectivePerRunCapCents / 100).toFixed(2)}).`,
        };
      }

      const nowIso = this.#now().toISOString();
      this.#recordRunSpend(agent.id, costUsdCents, nowIso);
      const summaryPrefix = input.delegatedByAgentId
        ? `Delegated objective completed`
        : `${input.activityKind === "trigger" ? "Trigger" : "Run"} completed`;
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: input.activityKind,
        status: "completed",
        summary: `${summaryPrefix}: ${input.objective.slice(0, 140)}`,
        costUsdCents,
        ...(input.delegatedByAgentId
          ? { delegatedByAgentId: input.delegatedByAgentId }
          : {}),
      });
      return {
        activity,
        outputText: response.outputText,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Specialist execution failed.";
      const activity = this.#appendActivity({
        agentId: agent.id,
        agentName: agent.name,
        kind: input.activityKind,
        status: "failed",
        summary: message.slice(0, 500),
        costUsdCents: 0,
        ...(input.delegatedByAgentId
          ? { delegatedByAgentId: input.delegatedByAgentId }
          : {}),
      });
      return {
        activity,
        outputText: "",
        blockedReason: message,
      };
    } finally {
      releaseRollingSpend?.();
    }
  }

  #scopedMemoriesForExecution(
    agent: PersistentAgentProfileView,
    effectiveMemoryScope: PersistentAgentMemoryScope,
    effectiveSharedProjectMemoryIds: readonly string[],
  ): readonly PersistentAgentMemoryView[] {
    const sharedSet = new Set(effectiveSharedProjectMemoryIds);
    return this.#founderState.loadPersistentAgentMemories().filter((memory) => {
      if (memory.scope === "agent_private") {
        return memory.agentId === agent.id;
      }
      if (memory.scope === "project") {
        return (
          effectiveMemoryScope !== "agent_private" &&
          memory.projectId !== undefined &&
          sharedSet.has(memory.projectId)
        );
      }
      return (
        memory.scope === "user_private" &&
        memory.agentId === agent.id &&
        effectiveMemoryScope === "user_private"
      );
    });
  }

  #recordRunSpend(agentId: string, costUsdCents: number, nowIso: string): void {
    const agents = this.list();
    const index = agents.findIndex((item) => item.id === agentId);
    if (index === -1) return;
    const current = agents[index]!;
    const nextAgents = [...agents];
    nextAgents[index] = {
      ...current,
      spentTodayUsdCents: current.spentTodayUsdCents + costUsdCents,
      runsToday: current.runsToday + 1,
      lastRunAt: nowIso,
      updatedAt: nowIso,
    };
    this.#founderState.savePersistentAgents(nextAgents);
  }

  #appendActivity(input: {
    readonly agentId: string;
    readonly agentName: string;
    readonly kind: PersistentAgentActivityView["kind"];
    readonly status: PersistentAgentActivityView["status"];
    readonly summary: string;
    readonly costUsdCents: number;
    readonly delegatedByAgentId?: string;
  }): PersistentAgentActivityView {
    const entry: PersistentAgentActivityView = {
      id: `act_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      agentId: input.agentId,
      agentName: input.agentName,
      kind: input.kind,
      status: input.status,
      summary: input.summary.trim().slice(0, 2_000),
      costUsdCents: Math.max(0, Math.round(input.costUsdCents)),
      ...(input.delegatedByAgentId
        ? { delegatedByAgentId: input.delegatedByAgentId }
        : {}),
      createdAt: this.#now().toISOString(),
    };
    const existing = this.#founderState.loadPersistentAgentActivity();
    const next = [...existing, entry].slice(-MAX_ACTIVITIES);
    this.#founderState.savePersistentAgentActivity(next);
    return entry;
  }

  #syncLinkedSchedules(
    scheduleIds: readonly string[],
    action: "pause" | "resume" | "delete",
  ): void {
    const scheduler = this.#getScheduler?.();
    if (!scheduler || scheduleIds.length === 0) return;
    for (const scheduleId of scheduleIds) {
      let current: ScheduleRecordV1;
      try {
        current = scheduler.get(scheduleId);
      } catch {
        continue;
      }
      if (current.status === "deleted") continue;
      if (action === "pause" && current.status === "paused") continue;
      if (action === "resume" && current.status === "active") continue;
      const request = {
        expectedRevision: current.revision,
        idempotencyKey: `agent_${action}_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
        scheduleId,
      };
      if (action === "pause") scheduler.pause(request);
      else if (action === "resume") scheduler.resume(request);
      else scheduler.delete(request);
    }
  }

  #requireAgent(agentId: string): PersistentAgentProfileView {
    const cleanId = requireSafeId(agentId, "agentId");
    const agent = this.get(cleanId);
    if (!agent) {
      throw new TypeError(`Specialist '${cleanId}' was not found.`);
    }
    return agent;
  }

  #todayUtcKey(): string {
    return this.#now().toISOString().slice(0, 10);
  }
}

function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : (pluralForm ?? `${singular}s`)}`;
}

function defaultExecutionFallback(
  context: PersistentAgentExecutionContextV1,
): PersistentAgentExecutionResponseV1 {
  const memoryNote =
    context.memories.length > 0
      ? ` Referenced ${plural(context.memories.length, "scoped memory item")}.`
      : "";
  return {
    outputText: `${context.agent.name} completed objective within ${plural(context.effectiveApprovedTools.length, "approved tool")}.${memoryNote}`,
    costUsdCents: 0,
    status: "completed",
  };
}

function collectLinkedScheduleIds(
  agent: PersistentAgentProfileView,
): readonly string[] {
  const ids = new Set<string>();
  if (agent.scheduleId) ids.add(agent.scheduleId);
  for (const trigger of agent.triggers) {
    if (trigger.scheduleId) ids.add(trigger.scheduleId);
  }
  return [...ids];
}

function normalizeDailyUsage(
  agent: PersistentAgentProfileView,
  todayUtcKey: string,
): PersistentAgentProfileView {
  if (!agent.lastRunAt || agent.lastRunAt.slice(0, 10) === todayUtcKey) {
    return agent;
  }
  return {
    ...agent,
    spentTodayUsdCents: 0,
    runsToday: 0,
  };
}

function requireSafeId(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  ) {
    throw new TypeError(`${label} must be a safe identifier.`);
  }
  return value;
}

function requireNonEmptyText(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new TypeError(`${label} must be 1..${maxLength} characters.`);
  }
  return trimmed;
}

function requireTemplate(
  roleTemplate: PersistentAgentRoleTemplateId,
): PersistentAgentTemplateView {
  const found = PERSISTENT_AGENT_TEMPLATES_V1.find(
    (entry) => entry.roleTemplate === roleTemplate,
  );
  if (!found) {
    throw new TypeError(`Unknown role template '${String(roleTemplate)}'.`);
  }
  return found;
}

function normalizeBudget(
  patch: Partial<PersistentAgentBudgetView> | undefined,
  fallback: PersistentAgentBudgetView,
): PersistentAgentBudgetView {
  const perRun = patch?.maxCostUsdCentsPerRun ?? fallback.maxCostUsdCentsPerRun;
  const perDay = patch?.maxCostUsdCentsPerDay ?? fallback.maxCostUsdCentsPerDay;
  const maxRuns = patch?.maxRunsPerDay ?? fallback.maxRunsPerDay;
  if (
    typeof perRun !== "number" ||
    !Number.isFinite(perRun) ||
    perRun < 0 ||
    perRun > 50_000
  ) {
    throw new TypeError("budget.maxCostUsdCentsPerRun is invalid.");
  }
  if (
    typeof perDay !== "number" ||
    !Number.isFinite(perDay) ||
    perDay < 0 ||
    perDay > 100_000
  ) {
    throw new TypeError("budget.maxCostUsdCentsPerDay is invalid.");
  }
  if (
    typeof maxRuns !== "number" ||
    !Number.isSafeInteger(maxRuns) ||
    maxRuns < 1 ||
    maxRuns > 500
  ) {
    throw new TypeError("budget.maxRunsPerDay is invalid.");
  }
  return {
    maxCostUsdCentsPerRun: Math.round(perRun),
    maxCostUsdCentsPerDay: Math.round(perDay),
    maxRunsPerDay: maxRuns,
  };
}

function normalizeDelegationDepth(
  value: number | undefined,
  fallback: number,
): number {
  const raw = value ?? fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new TypeError("maxDelegationDepth must be a non-negative integer.");
  }
  return Math.min(HARD_MAX_DELEGATION_DEPTH, Math.floor(raw));
}

function normalizeStringList(
  values: readonly string[],
  label: string,
  maxItems: number,
  maxChars: number,
): readonly string[] {
  if (!Array.isArray(values) || values.length > maxItems) {
    throw new TypeError(`${label} must contain at most ${maxItems} items.`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== "string") {
      throw new TypeError(`${label} entries must be strings.`);
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > maxChars) {
      throw new TypeError(`${label} entries must be 1..${maxChars} chars.`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizeIdList(
  values: readonly string[],
  label: string,
  maxItems: number,
): readonly string[] {
  if (!Array.isArray(values) || values.length > maxItems) {
    throw new TypeError(`${label} must contain at most ${maxItems} items.`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    const clean = requireSafeId(item, label);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizeTriggers(
  triggers: readonly PersistentAgentTriggerView[],
): readonly PersistentAgentTriggerView[] {
  if (!Array.isArray(triggers) || triggers.length > 16) {
    throw new TypeError("triggers must contain at most 16 items.");
  }
  return triggers.map((trigger) => ({
    id: requireSafeId(trigger.id, "trigger.id"),
    kind: trigger.kind,
    enabled: Boolean(trigger.enabled),
    cooldownMinutes: Math.min(
      10_080,
      Math.max(0, Math.round(Number(trigger.cooldownMinutes) || 0)),
    ),
    ...(trigger.scheduleId !== undefined
      ? { scheduleId: requireSafeId(trigger.scheduleId, "trigger.scheduleId") }
      : {}),
    ...(trigger.lastTriggeredAt !== undefined
      ? { lastTriggeredAt: trigger.lastTriggeredAt }
      : {}),
  }));
}

function normalizeModelPreference(pref: {
  readonly providerId: string;
  readonly modelId: string;
}): { readonly providerId: string; readonly modelId: string } {
  const providerId = requireNonEmptyText(
    pref.providerId,
    "modelPreference.providerId",
    64,
  );
  const modelId = requireNonEmptyText(
    pref.modelId,
    "modelPreference.modelId",
    256,
  );
  return { providerId, modelId };
}

function normalizeClassification(
  value: DataClassification | undefined,
): DataClassification {
  if (
    value === "public" ||
    value === "internal" ||
    value === "confidential" ||
    value === "restricted"
  ) {
    return value;
  }
  if (value === undefined) return "internal";
  throw new TypeError(`Invalid data classification '${String(value)}'.`);
}

function highestMemoryClassification(
  memories: readonly PersistentAgentMemoryView[],
): DataClassification {
  let current: DataClassification = "internal";
  for (const memory of memories) {
    if (
      CLASSIFICATION_RANK[memory.classification] > CLASSIFICATION_RANK[current]
    ) {
      current = memory.classification;
    }
  }
  return current;
}

function intersectStrings(
  left: readonly string[],
  right: readonly string[],
): readonly string[] {
  const leftSet = new Set(left);
  return right.filter((item) => leftSet.has(item));
}
