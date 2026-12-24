import { createHash } from "node:crypto";
import type { TaskHandoverRecordV2 } from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type { DataClassification, JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { WorkforcePolicyV1 } from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};

import type { ToolWriteRequestV1 } from "./connector-tools.js";
import type { ToolApproverV1 } from "./tool-approval.js";
import type {
  TaskRouteDomainV1,
  TaskRouteModeV1,
  TaskRoutePrivacyModeV1,
} from "./task-router.js";

export type MidTaskEscalationTriggerReasonV1 =
  | "blast_radius_files"
  | "blast_radius_research"
  | "doom_loop"
  | "repeated_check_failures";

export type MidTaskEscalationTargetPipelineV1 =
  "git_coding_orchestrate" | "non_git_read_only_orchestrate";

export interface MidTaskEscalationTelemetryEventV1 {
  readonly toolName: string;
  readonly argumentsValue?: JsonObject | Record<string, unknown>;
  readonly status: "completed" | "failed" | "denied";
  readonly round: number;
  readonly currentPromptTokens?: number;
  readonly contextBudgetTokens?: number;
}

export interface MidTaskEscalationPolicyContextV1 {
  readonly workforcePolicy: WorkforcePolicyV1;
  readonly privacyMode: TaskRoutePrivacyModeV1;
  readonly userOverride?: "auto" | TaskRouteModeV1;
  readonly readOnlyCeiling: boolean;
  readonly domain: TaskRouteDomainV1;
  readonly hasProjectFolder: boolean;
  readonly isGitRepo: boolean;
  readonly isHostExecution: boolean;
  readonly turnKnownPaidSpendUsd: number;
  readonly estimatedEscalationCostUsd: number;
  readonly currentlyFreeOrLocal: boolean;
  readonly targetIsPaidApi: boolean;
  readonly targetIsFreeLocal?: boolean;
  readonly runId: string;
  readonly taskId: string;
  readonly approveWrite?: ToolApproverV1;
  readonly signal?: AbortSignal;
}

export interface MidTaskEscalationEvaluationV1 {
  readonly shouldEscalate: boolean;
  readonly triggerReason?: MidTaskEscalationTriggerReasonV1;
  readonly targetPipeline?: MidTaskEscalationTargetPipelineV1;
  readonly blockedReason?: string;
  readonly requiredConsent?: boolean;
  readonly consentGranted?: boolean;
  readonly remainingBudgetUsd: number;
  readonly explanation: string;
}

export interface MidTaskEscalationSnapshotV1 {
  readonly distinctFilesRead: readonly string[];
  readonly distinctFilesEdited: readonly string[];
  readonly distinctPackagesTouched: readonly string[];
  readonly distinctResearchStreams: readonly string[];
  readonly completedActions: readonly string[];
  readonly failedChecks: readonly string[];
  readonly consecutiveVerificationFailures: number;
  readonly maxToolCallRepetitionInWindow: number;
  readonly promptTokenRatio: number;
  readonly escalationsUsed: number;
  readonly escalationDenied: boolean;
}

const SLIDING_WINDOW_SIZE = 8;
const DOOM_LOOP_THRESHOLD = 3;
const CONSECUTIVE_CHECK_FAILURE_THRESHOLD = 2;
const BLAST_RADIUS_FILES_THRESHOLD = 3;
const BLAST_RADIUS_PACKAGES_THRESHOLD = 2;
/**
 * Distinct searches (or documents) before a single agent offers a parallel
 * team. Pages read from a search are part of that search, not new streams:
 * an everyday question searches once or twice and reads a few pages.
 */
const BLAST_RADIUS_RESEARCH_THRESHOLD = 5;
const BLAST_RADIUS_RESEARCH_MIN_ROUND = 3;

const VERIFICATION_TOOL_NAMES = new Set([
  "code.test",
  "code.typecheck",
  "code.lint",
  "code.build",
  "code.diagnostics",
]);

const EDIT_TOOL_NAMES = new Set([
  "code.edit",
  "code.replace",
  "code.write",
  "code.delete",
  "code.move",
  "files.write",
  "document.create",
  "document.edit",
]);

/** Looking at a page or screen: repeating it after a change is not a loop. */
const OBSERVATION_TOOL_PATTERN =
  /^(browser\.(read_page|screenshot)|computer\.screenshot)$/u;

/** Calls that change what the next look will see. */
function changesState(toolName: string): boolean {
  if (EDIT_TOOL_NAMES.has(toolName)) return true;
  if (/^(browser|computer)\./u.test(toolName))
    return !OBSERVATION_TOOL_PATTERN.test(toolName);
  return /^(code\.(run|shell|exec|commit|checkout|apply_patch)|shell\.)/u.test(
    toolName,
  );
}

const READ_TOOL_NAMES = new Set([
  "code.read",
  "code.grep",
  "code.glob",
  "code.symbols",
  "files.read",
  "workspace.read",
]);

const RESEARCH_TOOL_NAMES = new Set([
  "web.search",
  "web.fetch",
  "research.search",
  "files.read",
  "document.read",
  "connector.search",
]);

const FILE_ARG_KEYS = [
  "path",
  "filePath",
  "file",
  "targetPath",
  "from",
  "to",
] as const;

function normalizePathToken(rawPath: string): string {
  return rawPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//u, "")
    .replace(/\/+/gu, "/");
}

function packageKeyFromPath(rawPath: string): string {
  const clean = normalizePathToken(rawPath);
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0) return ".";
  if (
    (parts[0] === "apps" ||
      parts[0] === "packages" ||
      parts[0] === "services") &&
    parts.length >= 2
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

function extractPathsFromArgs(
  args: Record<string, unknown> | undefined,
): readonly string[] {
  if (!args) return [];
  const found: string[] = [];
  for (const key of FILE_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      found.push(normalizePathToken(val));
    }
  }
  if (Array.isArray(args["paths"])) {
    for (const item of args["paths"]) {
      if (typeof item === "string" && item.trim().length > 0) {
        found.push(normalizePathToken(item));
      }
    }
  }
  if (Array.isArray(args["readFiles"])) {
    for (const item of args["readFiles"]) {
      if (typeof item === "string" && item.trim().length > 0) {
        found.push(normalizePathToken(item));
      } else if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>)["path"] === "string"
      ) {
        found.push(
          normalizePathToken(
            (item as Record<string, unknown>)["path"] as string,
          ),
        );
      }
    }
  }
  return found;
}

function isVerificationCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
): boolean {
  if (VERIFICATION_TOOL_NAMES.has(toolName)) return true;
  if (toolName === "code.run" && typeof args?.["command"] === "string") {
    return /\b(?:test|vitest|jest|pytest|typecheck|tsc|lint|eslint|build|cargo\s+test|go\s+test)\b/iu.test(
      args["command"],
    );
  }
  return false;
}

function deterministicToolSignatureHash(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string {
  const relevant: Record<string, unknown> = {};
  if (args) {
    for (const key of Object.keys(args).sort()) {
      const value = args[key];
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        relevant[key] =
          typeof value === "string" ? value.trim().slice(0, 200) : value;
      } else if (Array.isArray(value)) {
        relevant[key] = value.slice(0, 8);
      }
    }
  }
  return createHash("sha256")
    .update(JSON.stringify({ toolName, relevant }), "utf8")
    .digest("hex")
    .slice(0, 24);
}

/**
 * Observes ONLY deterministic tool-turn telemetry (arguments, touched paths,
 * check exit status, sliding-window call hashes, and prompt-token ratio) —
 * NEVER untrusted tool stdout/stderr prose (RT-01 / CaMeL).
 */
export class MidTaskEscalationMonitorV1 {
  readonly #filesRead = new Set<string>();
  readonly #filesEdited = new Set<string>();
  readonly #packagesTouched = new Set<string>();
  readonly #researchStreams = new Set<string>();
  /** Bumped after each state-changing call; tags repeated observations. */
  #stateEpoch = 0;
  /**
   * A run driving the browser or the computer holds one live session that a
   * parallel team can neither see nor share, so it never escalates.
   */
  #usedLiveSession = false;
  readonly #completedActions: string[] = [];
  readonly #failedChecks: string[] = [];
  readonly #recentCallWindow: string[] = [];
  #consecutiveVerificationFailures = 0;
  #maxRound = 0;
  #promptTokenRatio = 0;
  #escalationsUsed = 0;
  #escalationDenied = false;

  public recordToolTurn(event: MidTaskEscalationTelemetryEventV1): void {
    const args = event.argumentsValue as Record<string, unknown> | undefined;
    const paths = extractPathsFromArgs(args);
    if (Number.isFinite(event.round) && event.round > this.#maxRound) {
      this.#maxRound = event.round;
    }

    if (
      typeof event.currentPromptTokens === "number" &&
      typeof event.contextBudgetTokens === "number" &&
      Number.isFinite(event.currentPromptTokens) &&
      Number.isFinite(event.contextBudgetTokens) &&
      event.contextBudgetTokens > 0
    ) {
      this.#promptTokenRatio = Math.max(
        this.#promptTokenRatio,
        event.currentPromptTokens / event.contextBudgetTokens,
      );
    }

    if (EDIT_TOOL_NAMES.has(event.toolName) && event.status === "completed") {
      for (const filePath of paths) {
        this.#filesEdited.add(filePath);
        this.#packagesTouched.add(packageKeyFromPath(filePath));
      }
    } else if (READ_TOOL_NAMES.has(event.toolName) || paths.length > 0) {
      for (const filePath of paths) {
        this.#filesRead.add(filePath);
        this.#packagesTouched.add(packageKeyFromPath(filePath));
      }
    }

    if (
      RESEARCH_TOOL_NAMES.has(event.toolName) ||
      event.toolName.startsWith("web.")
    ) {
      const streamKey =
        typeof args?.["query"] === "string" && args["query"].trim()
          ? `query:${args["query"].trim().toLowerCase().slice(0, 120)}`
          : paths.length > 0
            ? `doc:${paths[0]}`
            : undefined;
      if (streamKey) {
        this.#researchStreams.add(streamKey);
      }
    }

    if (event.status === "completed") {
      const targetNote = paths[0]
        ? ` (${paths.slice(0, 2).join(", ")})`
        : typeof args?.["query"] === "string"
          ? ` (query=${args["query"].slice(0, 60)})`
          : "";
      if (this.#completedActions.length < 40) {
        this.#completedActions.push(
          `round ${event.round}: ${event.toolName}${targetNote}`,
        );
      }
    }

    if (isVerificationCall(event.toolName, args)) {
      if (event.status === "failed") {
        this.#consecutiveVerificationFailures += 1;
        if (this.#failedChecks.length < 20) {
          const cmd =
            typeof args?.["command"] === "string"
              ? ` (${args["command"].slice(0, 80)})`
              : "";
          this.#failedChecks.push(
            `round ${event.round}: ${event.toolName}${cmd} failed`,
          );
        }
      } else if (event.status === "completed") {
        this.#consecutiveVerificationFailures = 0;
      }
    }

    if (/^(browser|computer)\./u.test(event.toolName)) {
      this.#usedLiveSession = true;
    }
    if (event.status !== "denied") {
      const base = deterministicToolSignatureHash(event.toolName, args);
      const signature = OBSERVATION_TOOL_PATTERN.test(event.toolName)
        ? `${base}@${this.#stateEpoch}`
        : base;
      if (event.status === "completed" && changesState(event.toolName)) {
        this.#stateEpoch += 1;
      }
      this.#recentCallWindow.push(signature);
      if (this.#recentCallWindow.length > SLIDING_WINDOW_SIZE) {
        this.#recentCallWindow.shift();
      }
    }
  }

  public maxToolCallRepetitionInWindow(): number {
    const counts = new Map<string, number>();
    let max = 0;
    for (const hash of this.#recentCallWindow) {
      const next = (counts.get(hash) ?? 0) + 1;
      counts.set(hash, next);
      if (next > max) max = next;
    }
    return max;
  }

  public detectTrigger(): MidTaskEscalationTriggerReasonV1 | undefined {
    if (this.#usedLiveSession) return undefined;
    const totalDistinctFiles = new Set([
      ...this.#filesRead,
      ...this.#filesEdited,
    ]).size;
    if (
      totalDistinctFiles >= BLAST_RADIUS_FILES_THRESHOLD &&
      this.#packagesTouched.size >= BLAST_RADIUS_PACKAGES_THRESHOLD
    ) {
      return "blast_radius_files";
    }
    if (
      this.#researchStreams.size >= BLAST_RADIUS_RESEARCH_THRESHOLD &&
      this.#maxRound >= BLAST_RADIUS_RESEARCH_MIN_ROUND
    ) {
      return "blast_radius_research";
    }
    if (
      this.#consecutiveVerificationFailures >=
      CONSECUTIVE_CHECK_FAILURE_THRESHOLD
    ) {
      return "repeated_check_failures";
    }
    if (this.maxToolCallRepetitionInWindow() >= DOOM_LOOP_THRESHOLD) {
      return "doom_loop";
    }
    return undefined;
  }

  public snapshot(): MidTaskEscalationSnapshotV1 {
    return {
      distinctFilesRead: [...this.#filesRead],
      distinctFilesEdited: [...this.#filesEdited],
      distinctPackagesTouched: [...this.#packagesTouched],
      distinctResearchStreams: [...this.#researchStreams],
      completedActions: [...this.#completedActions],
      failedChecks: [...this.#failedChecks],
      consecutiveVerificationFailures: this.#consecutiveVerificationFailures,
      maxToolCallRepetitionInWindow: this.maxToolCallRepetitionInWindow(),
      promptTokenRatio: this.#promptTokenRatio,
      escalationsUsed: this.#escalationsUsed,
      escalationDenied: this.#escalationDenied,
    };
  }

  public async evaluateEscalation(
    policyCtx: MidTaskEscalationPolicyContextV1,
  ): Promise<MidTaskEscalationEvaluationV1> {
    const taskBudgetEnabled =
      policyCtx.workforcePolicy.taskBudgetEnabled === true;
    const remainingBudgetUsd = taskBudgetEnabled
      ? Math.max(
          0,
          Number(
            (
              policyCtx.workforcePolicy.maxTaskBudgetUsd -
              Math.max(0, policyCtx.turnKnownPaidSpendUsd)
            ).toFixed(6),
          ),
        )
      : policyCtx.workforcePolicy.maxTaskBudgetUsd;

    if (!policyCtx.workforcePolicy.autoEscalate) {
      return {
        shouldEscalate: false,
        blockedReason: "auto_escalate_disabled",
        remainingBudgetUsd,
        explanation:
          "Automatic mid-task escalation is disabled in Workforce settings.",
      };
    }
    if (policyCtx.workforcePolicy.parallelExecution === false) {
      return {
        shouldEscalate: false,
        blockedReason: "parallel_execution_disabled",
        remainingBudgetUsd,
        explanation: "Parallel execution is disabled in Workforce settings.",
      };
    }
    if (policyCtx.privacyMode !== "standard") {
      return {
        shouldEscalate: false,
        blockedReason: "private_session_s01",
        remainingBudgetUsd,
        explanation:
          "Incognito and private vault sessions cannot auto-escalate to orchestration (S01).",
      };
    }
    if (policyCtx.userOverride === "ask") {
      return {
        shouldEscalate: false,
        blockedReason: "user_override_ask",
        remainingBudgetUsd,
        explanation: "Owner explicitly locked this turn to Ask mode.",
      };
    }
    if (this.#escalationsUsed >= 1) {
      return {
        shouldEscalate: false,
        blockedReason: "escalation_limit_reached",
        remainingBudgetUsd,
        explanation:
          "Maximum of 1 mid-task escalation per logical run already used.",
      };
    }
    if (this.#escalationDenied) {
      return {
        shouldEscalate: false,
        blockedReason: "escalation_previously_declined",
        remainingBudgetUsd,
        explanation:
          "Mid-task escalation was previously declined for this run.",
      };
    }

    const triggerReason = this.detectTrigger();
    if (!triggerReason) {
      return {
        shouldEscalate: false,
        remainingBudgetUsd,
        explanation:
          "Deterministic telemetry has not crossed any escalation threshold.",
      };
    }

    // Rule 4: "Run on this computer" host shell folders NEVER auto-escalate to parallel host execution.
    if (
      policyCtx.isHostExecution &&
      (policyCtx.domain === "coding" || !policyCtx.readOnlyCeiling)
    ) {
      return {
        shouldEscalate: false,
        triggerReason,
        blockedReason: "host_execution_rule_4",
        remainingBudgetUsd,
        explanation:
          "Folders set to 'Run on this computer' cannot auto-escalate to parallel host execution (Rule 4).",
      };
    }

    // Determine target pipeline while strictly enforcing monotonic readOnlyCeiling (RT-02).
    let targetPipeline: MidTaskEscalationTargetPipelineV1;
    if (policyCtx.readOnlyCeiling) {
      // Under readOnlyCeiling, may ONLY escalate to read-only parallel investigation/research.
      targetPipeline = "non_git_read_only_orchestrate";
    } else if (
      policyCtx.domain === "coding" &&
      policyCtx.hasProjectFolder &&
      policyCtx.isGitRepo
    ) {
      targetPipeline = "git_coding_orchestrate";
    } else {
      targetPipeline = "non_git_read_only_orchestrate";
    }

    // The non-Git team has live web research and verified document deliverable
    // authoring, but cannot edit repository code, run shell commands, or
    // apply interactive edits to an already-modified file. Keep coding/build
    // and active file edits on the single tool-capable agent.
    const isWriteOrInteractiveEditTask =
      policyCtx.domain === "coding" ||
      policyCtx.userOverride === "build" ||
      this.#filesEdited.size > 0;
    if (
      targetPipeline === "non_git_read_only_orchestrate" &&
      !policyCtx.readOnlyCeiling &&
      isWriteOrInteractiveEditTask
    ) {
      return {
        shouldEscalate: false,
        triggerReason,
        blockedReason: "changes_need_tools",
        remainingBudgetUsd,
        explanation:
          "This task makes code or file edits that need direct tool execution, so the current agent carries on.",
      };
    }

    // Budget Gate (RT-03): when an explicit per-task cap is enabled, never escalate into paid work with $0 remaining.
    if (
      taskBudgetEnabled &&
      remainingBudgetUsd <= 0 &&
      !policyCtx.targetIsFreeLocal
    ) {
      return {
        shouldEscalate: false,
        triggerReason,
        targetPipeline,
        blockedReason: "budget_exhausted",
        remainingBudgetUsd,
        explanation:
          "Task budget is exhausted; continuing lean without escalating.",
      };
    }

    const crossingReadOnlyToWrite =
      policyCtx.readOnlyCeiling && targetPipeline === "git_coding_orchestrate";
    const exceedsAutoStartBudget =
      policyCtx.estimatedEscalationCostUsd >
      policyCtx.workforcePolicy.autoStartSmallPlanUsd;
    const crossingFreeToPaidApi =
      policyCtx.currentlyFreeOrLocal && policyCtx.targetIsPaidApi;

    const requiredConsent =
      crossingReadOnlyToWrite ||
      exceedsAutoStartBudget ||
      crossingFreeToPaidApi;

    if (requiredConsent) {
      if (!policyCtx.approveWrite || policyCtx.signal?.aborted) {
        this.#escalationDenied = true;
        return {
          shouldEscalate: false,
          triggerReason,
          targetPipeline,
          blockedReason: "consent_unavailable",
          requiredConsent: true,
          consentGranted: false,
          remainingBudgetUsd,
          explanation:
            "Escalation requires owner confirmation, which is unavailable; continuing lean.",
        };
      }
      const consentReason = describeTriggerForOwner(
        triggerReason,
        this.snapshot(),
      );
      const approvalRequest: ToolWriteRequestV1 = {
        destination:
          targetPipeline === "git_coding_orchestrate"
            ? "Parallel coding team (isolated Git worktrees)"
            : "Parallel specialist research/analysis team (read-only)",
        fields: [
          { label: "Trigger", value: triggerReason },
          {
            label: "Estimated cost",
            value: `$${policyCtx.estimatedEscalationCostUsd.toFixed(4)}`,
          },
          {
            label: "Remaining budget",
            value: `$${remainingBudgetUsd.toFixed(4)}`,
          },
        ],
        kind: "orchestration_escalation",
        payload: {
          triggerReason,
          targetPipeline,
          estimatedCostUsd: Number(
            policyCtx.estimatedEscalationCostUsd.toFixed(4),
          ),
          remainingBudgetUsd: Number(remainingBudgetUsd.toFixed(4)),
        },
        question: `Escalate this task to a parallel team? (${consentReason})`,
        requiresOneTimeApproval: true,
        toolCallId: `escalate_${policyCtx.runId}_${Date.now()}`,
        toolName: "orchestrate.escalate",
      };
      let decision: { readonly approved: boolean } | undefined;
      try {
        decision = await policyCtx.approveWrite(
          approvalRequest,
          policyCtx.signal,
        );
      } catch {
        decision = { approved: false };
      }
      if (!decision?.approved || policyCtx.signal?.aborted) {
        this.#escalationDenied = true;
        return {
          shouldEscalate: false,
          triggerReason,
          targetPipeline,
          blockedReason: "owner_declined_consent",
          requiredConsent: true,
          consentGranted: false,
          remainingBudgetUsd,
          explanation:
            "Owner declined mid-task escalation; continuing with single agent.",
        };
      }
    }

    this.#escalationsUsed += 1;
    return {
      shouldEscalate: true,
      triggerReason,
      targetPipeline,
      requiredConsent,
      ...(requiredConsent ? { consentGranted: true } : {}),
      remainingBudgetUsd,
      explanation: describeTriggerForOwner(triggerReason, this.snapshot()),
    };
  }
}

export function describeTriggerForOwner(
  triggerReason: MidTaskEscalationTriggerReasonV1,
  snapshot: MidTaskEscalationSnapshotV1,
): string {
  switch (triggerReason) {
    case "blast_radius_files": {
      const fileCount = new Set([
        ...snapshot.distinctFilesRead,
        ...snapshot.distinctFilesEdited,
      ]).size;
      return `Task spans ${fileCount} files across ${snapshot.distinctPackagesTouched.length} packages/directories.`;
    }
    case "blast_radius_research":
      return `Investigation expanded across ${snapshot.distinctResearchStreams.length} independent research/document workstreams.`;
    case "repeated_check_failures":
      return `Encountered ${snapshot.consecutiveVerificationFailures} consecutive verification check failures.`;
    case "doom_loop":
      return `Detected ${snapshot.maxToolCallRepetitionInWindow} near-identical repeated tool calls.`;
  }
}

/**
 * Re-computes F01 DataClassification across the initial run classification and
 * any files touched/read prior to mid-task escalation.
 */
export function classifyEscalationTouchedFiles(params: {
  readonly baseClassification: DataClassification;
  readonly touchedFiles: readonly string[];
  readonly classifyPath?: (filePath: string) => DataClassification;
}): DataClassification {
  const rank: Record<DataClassification, number> = {
    public: 0,
    internal: 1,
    confidential: 2,
    restricted: 3,
  };
  let highest = params.baseClassification;
  const raise = (candidate: DataClassification) => {
    if (rank[candidate] > rank[highest]) {
      highest = candidate;
    }
  };
  for (const filePath of params.touchedFiles) {
    const lower = filePath.toLowerCase();
    if (
      /(?:^|\/)\.(?:env|ssh|gnupg|npmrc|netrc)|secret|credential|private[_-]?key|id_rsa|id_ed25519/iu.test(
        lower,
      )
    ) {
      raise("restricted");
    } else if (params.classifyPath) {
      raise(params.classifyPath(filePath));
    }
  }
  return highest;
}

export async function compileEscalationHandoverV2(params: {
  readonly originalPrompt: string;
  readonly userFollowUps?: readonly string[];
  readonly readOnlyCeiling: boolean;
  readonly dataClassification: DataClassification;
  readonly privacyMode: TaskRoutePrivacyModeV1;
  readonly workspaceRoot?: string;
  readonly budgetCapUsd: number;
  readonly remainingBudgetUsd: number;
  readonly elapsedMs: number;
  readonly snapshot: MidTaskEscalationSnapshotV1;
  readonly triggerReason: MidTaskEscalationTriggerReasonV1;
  readonly sourceRunId: string;
  readonly parentExecutionId?: string;
  readonly nextStep: string;
  readonly taintedObservations?: readonly string[];
  readonly updatedAt?: string;
}): Promise<TaskHandoverRecordV2> {
  const { buildTaskHandoverRecordV2 } = await import("@teyrin/chat-runtime");
  const escalationReason = describeTriggerForOwner(
    params.triggerReason,
    params.snapshot,
  );
  return buildTaskHandoverRecordV2({
    escalationReason,
    nextStep: params.nextStep,
    ...(params.parentExecutionId
      ? { parentExecutionId: params.parentExecutionId }
      : {}),
    remainingBudgetUsd: Math.max(0, params.remainingBudgetUsd),
    sourceRunId: params.sourceRunId,
    ...(params.taintedObservations
      ? { taintedObservations: params.taintedObservations }
      : {}),
    trustedIntent: {
      budgetCapUsd: params.budgetCapUsd,
      dataClassification: params.dataClassification,
      originalPrompt: params.originalPrompt,
      privacyMode: params.privacyMode,
      readOnlyCeiling: params.readOnlyCeiling,
      ...(params.userFollowUps ? { userFollowUps: params.userFollowUps } : {}),
      ...(params.workspaceRoot ? { workspaceRoot: params.workspaceRoot } : {}),
    },
    ...(params.updatedAt ? { updatedAt: params.updatedAt } : {}),
    verifiedFacts: {
      completedActions: params.snapshot.completedActions,
      elapsedMs: Math.max(0, Math.round(params.elapsedMs)),
      failedChecks: params.snapshot.failedChecks,
      filesChanged: params.snapshot.distinctFilesEdited,
      filesRead: params.snapshot.distinctFilesRead,
      packagesTouched: params.snapshot.distinctPackagesTouched,
    },
  });
}
