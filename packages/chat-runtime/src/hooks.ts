import type {
  ChatLoopEventV1,
  DataClassification,
  JsonObject,
} from "@teyrin/contracts";

import type {
  ChatLoopRunUsageV1,
  TrustedChatToolResultV1,
} from "./chat-loop.js";
import {
  evaluateCodingVerificationStateV1,
  reduceCodingVerificationLedgerEventsV1,
} from "./verification-reducer.js";

export const PLAN_CHECKLIST_V1_VERSION = "plan-checklist-v1" as const;

export interface PreToolUseHookContextV1 {
  readonly argumentsValue: JsonObject;
  readonly classification: DataClassification;
  readonly conversationId: string;
  readonly effectClass: "read" | "write";
  readonly round: number;
  readonly runId: string;
  readonly taskId: string;
  readonly toolCallId: string;
  readonly toolName: string;
}

export type PreToolUseHookDecisionV1 =
  | { readonly action: "allow" }
  | { readonly action: "block"; readonly reason: string };

export type PreToolUseHookV1 = (
  context: PreToolUseHookContextV1,
  signal?: AbortSignal,
) => PreToolUseHookDecisionV1 | void | Promise<PreToolUseHookDecisionV1 | void>;

export interface PostToolUseHookContextV1 {
  readonly argumentsValue?: JsonObject;
  readonly classification: DataClassification;
  readonly conversationId: string;
  readonly durationMs: number;
  readonly effectClass?: "read" | "write";
  readonly errorCode?: string;
  readonly result: TrustedChatToolResultV1;
  readonly round: number;
  readonly runId: string;
  readonly status: "error" | "success";
  readonly taskId: string;
  readonly toolCallId: string;
  readonly toolName: string;
}

export type PostToolUseHookV1 = (
  context: PostToolUseHookContextV1,
  signal?: AbortSignal,
) => void | Promise<void>;

export interface StopHookContextV1 {
  readonly classification: DataClassification;
  readonly conversationId: string;
  readonly finalText: string;
  readonly maxStopHookContinuations?: number;
  readonly round: number;
  readonly runId: string;
  readonly stopHookContinuations?: number;
  readonly taskId: string;
  readonly toolCalls: number;
  readonly usage: ChatLoopRunUsageV1;
}

export type StopHookVerificationStatusV1 = "needs_verification" | "incomplete";

export type StopHookDecisionV1 =
  | { readonly action: "allow" }
  | {
      readonly action: "continue";
      readonly reason: string;
      readonly verificationStatus?: StopHookVerificationStatusV1;
    }
  | {
      readonly action: "incomplete";
      readonly reason: string;
      readonly verificationStatus: StopHookVerificationStatusV1;
    };

export type StopHookV1 = (
  context: StopHookContextV1,
  signal?: AbortSignal,
) => StopHookDecisionV1 | void | Promise<StopHookDecisionV1 | void>;

export interface AgentHookRegistryOptionsV1 {
  readonly postToolUse?: readonly PostToolUseHookV1[];
  readonly preToolUse?: readonly PreToolUseHookV1[];
  readonly stop?: readonly StopHookV1[];
}

/**
 * Main-owned lifecycle hook registry for bounded agent loops.
 * Untrusted model, web, or tool content cannot register or mutate hooks.
 */
export class AgentHookRegistryV1 {
  readonly #preToolUse: PreToolUseHookV1[] = [];
  readonly #postToolUse: PostToolUseHookV1[] = [];
  readonly #stop: StopHookV1[] = [];

  public constructor(options?: AgentHookRegistryOptionsV1) {
    for (const hook of options?.preToolUse ?? []) {
      this.registerPreToolUse(hook);
    }
    for (const hook of options?.postToolUse ?? []) {
      this.registerPostToolUse(hook);
    }
    for (const hook of options?.stop ?? []) {
      this.registerStop(hook);
    }
  }

  public get hasPreToolUse(): boolean {
    return this.#preToolUse.length > 0;
  }

  public get hasPostToolUse(): boolean {
    return this.#postToolUse.length > 0;
  }

  public get hasStop(): boolean {
    return this.#stop.length > 0;
  }

  public registerPreToolUse(hook: PreToolUseHookV1): () => void {
    this.#preToolUse.push(hook);
    return () => {
      const index = this.#preToolUse.indexOf(hook);
      if (index >= 0) this.#preToolUse.splice(index, 1);
    };
  }

  public registerPostToolUse(hook: PostToolUseHookV1): () => void {
    this.#postToolUse.push(hook);
    return () => {
      const index = this.#postToolUse.indexOf(hook);
      if (index >= 0) this.#postToolUse.splice(index, 1);
    };
  }

  public registerStop(hook: StopHookV1): () => void {
    this.#stop.push(hook);
    return () => {
      const index = this.#stop.indexOf(hook);
      if (index >= 0) this.#stop.splice(index, 1);
    };
  }

  public async runPreToolUse(
    context: PreToolUseHookContextV1,
    signal?: AbortSignal,
  ): Promise<PreToolUseHookDecisionV1> {
    for (const hook of [...this.#preToolUse]) {
      if (signal?.aborted) {
        return { action: "block", reason: "Run was cancelled." };
      }
      const decision = await hook(context, signal);
      if (decision && decision.action === "block") {
        const reason =
          decision.reason.trim().slice(0, 1_000) ||
          "Blocked by PreToolUse hook.";
        return { action: "block", reason };
      }
    }
    return { action: "allow" };
  }

  public async runPostToolUse(
    context: PostToolUseHookContextV1,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const hook of [...this.#postToolUse]) {
      if (signal?.aborted) return;
      await hook(context, signal);
    }
  }

  public async runStop(
    context: StopHookContextV1,
    signal?: AbortSignal,
  ): Promise<StopHookDecisionV1> {
    for (const hook of [...this.#stop]) {
      if (signal?.aborted) return { action: "allow" };
      const decision = await hook(context, signal);
      if (decision && decision.action === "continue") {
        const reason =
          decision.reason.trim().slice(0, 2_000) ||
          "Final check hook requested another round before stopping.";
        const verificationStatus = isValidStopHookVerificationStatus(
          decision.verificationStatus,
        )
          ? decision.verificationStatus
          : undefined;
        return {
          action: "continue",
          reason,
          ...(verificationStatus !== undefined ? { verificationStatus } : {}),
        };
      }
      if (decision && decision.action === "incomplete") {
        const reason =
          decision.reason.trim().slice(0, 2_000) ||
          "Final check hook marked this run incomplete.";
        const verificationStatus = isValidStopHookVerificationStatus(
          decision.verificationStatus,
        )
          ? decision.verificationStatus
          : "incomplete";
        return {
          action: "incomplete",
          reason,
          verificationStatus,
        };
      }
    }
    return { action: "allow" };
  }
}

function isValidStopHookVerificationStatus(
  value: unknown,
): value is StopHookVerificationStatusV1 {
  return value === "needs_verification" || value === "incomplete";
}

export type PlanChecklistItemStatusV1 =
  "pending" | "passed" | "failed" | "untested";

const VALID_PLAN_ITEM_STATUSES = new Set<PlanChecklistItemStatusV1>([
  "pending",
  "passed",
  "failed",
  "untested",
]);

export interface PlanChecklistItemV1 {
  readonly id: string;
  readonly criterion: string;
  readonly status: PlanChecklistItemStatusV1;
  readonly evidence?: string;
}

export interface PlanChecklistV1 {
  readonly version: typeof PLAN_CHECKLIST_V1_VERSION;
  readonly goal: string;
  readonly items: readonly PlanChecklistItemV1[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PlanChecklistEvaluationV1 {
  readonly complete: boolean;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly pending: number;
  readonly untested: number;
  readonly blockingItems: readonly PlanChecklistItemV1[];
  readonly summary: string;
}

export function assertPlanChecklistV1(
  value: unknown,
): asserts value is PlanChecklistV1 {
  if (!value || typeof value !== "object") {
    throw new TypeError("Plan checklist must be an object.");
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.version !== PLAN_CHECKLIST_V1_VERSION) {
    throw new TypeError("Unsupported plan checklist version.");
  }
  if (
    typeof candidate.goal !== "string" ||
    candidate.goal.trim().length === 0
  ) {
    throw new TypeError("Plan checklist goal is required.");
  }
  if (
    typeof candidate.createdAt !== "string" ||
    !Number.isFinite(Date.parse(candidate.createdAt)) ||
    typeof candidate.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(candidate.updatedAt))
  ) {
    throw new TypeError("Plan checklist timestamps must be valid ISO strings.");
  }
  if (!Array.isArray(candidate.items)) {
    throw new TypeError("Plan checklist items must be an array.");
  }
  const seenIds = new Set<string>();
  for (const item of candidate.items) {
    if (!item || typeof item !== "object") {
      throw new TypeError("Plan checklist item is invalid.");
    }
    const record = item as Record<string, unknown>;
    if (
      typeof record.id !== "string" ||
      record.id.trim().length === 0 ||
      seenIds.has(record.id)
    ) {
      throw new TypeError(
        "Plan checklist item id must be a unique non-empty string.",
      );
    }
    seenIds.add(record.id);
    if (
      typeof record.criterion !== "string" ||
      record.criterion.trim().length === 0
    ) {
      throw new TypeError("Plan checklist item criterion is required.");
    }
    if (
      typeof record.status !== "string" ||
      !VALID_PLAN_ITEM_STATUSES.has(record.status as PlanChecklistItemStatusV1)
    ) {
      throw new TypeError("Plan checklist item status is invalid.");
    }
    if (record.evidence !== undefined && typeof record.evidence !== "string") {
      throw new TypeError("Plan checklist item evidence must be a string.");
    }
  }
}

/**
 * Evaluates a Plan-before-Execute Definition-of-Done checklist.
 * A checklist is complete only when it has at least one criterion and every
 * criterion has status "passed".
 */
export function evaluatePlanChecklist(
  checklist: PlanChecklistV1,
): PlanChecklistEvaluationV1 {
  assertPlanChecklistV1(checklist);
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let untested = 0;
  const blockingItems: PlanChecklistItemV1[] = [];

  for (const item of checklist.items) {
    switch (item.status) {
      case "passed":
        passed += 1;
        break;
      case "failed":
        failed += 1;
        blockingItems.push(item);
        break;
      case "pending":
        pending += 1;
        blockingItems.push(item);
        break;
      case "untested":
        untested += 1;
        blockingItems.push(item);
        break;
    }
  }

  const total = checklist.items.length;
  const complete = total > 0 && blockingItems.length === 0;
  const header = complete
    ? `Definition of Done satisfied (${passed}/${total} passed) for: ${checklist.goal}`
    : total === 0
      ? `Definition of Done has no criteria defined for: ${checklist.goal}`
      : `Definition of Done incomplete (${passed}/${total} passed, ${failed} failed, ${pending} pending, ${untested} untested) for: ${checklist.goal}`;
  const details = blockingItems.map(
    (item) =>
      `- [${item.status}] (${item.id}) ${item.criterion}${item.evidence ? ` — ${item.evidence}` : ""}`,
  );
  const summary = details.length > 0 ? [header, ...details].join("\n") : header;

  return {
    blockingItems,
    complete,
    failed,
    passed,
    pending,
    summary,
    total,
    untested,
  };
}

/**
 * Convenience Stop hook that checks a live Plan-before-Execute checklist and
 * requests another round if any Definition-of-Done criterion is not yet passed.
 */
export function createPlanChecklistStopHookV1(
  getChecklist: () => PlanChecklistV1 | undefined,
): StopHookV1 {
  return () => {
    const checklist = getChecklist();
    if (!checklist) return { action: "allow" };
    const evaluation = evaluatePlanChecklist(checklist);
    if (evaluation.complete) return { action: "allow" };
    return {
      action: "continue",
      reason: evaluation.summary,
    };
  };
}

export interface CodingCompletionStopHookOptionsV1 {
  /** User prompt for the current run (inspected for explicit verification/test/build/commit requests). */
  readonly prompt: string;
  /** Returns durable ledger events for the active run (e.g. `runStore.events(scope, runId)`). */
  readonly getRunEvents: (runId: string) => readonly ChatLoopEventV1[];
  /**
   * Optional cap on continuation requests before stopping (clamped by
   * `context.maxStopHookContinuations` when supplied by the loop).
   */
  readonly maxContinuations?: number;
  /** Disable enforcement for read-only modes (e.g. "ask" or "plan"). Defaults to false. */
  readonly readOnly?: boolean;
}

const DEFAULT_CODING_COMPLETION_MAX_CONTINUATIONS = 2;

const SCOPED_NO_EDIT_EXCLUSION_RE =
  /\b(?:do\s+not|don['’]?t)\s+(?:edit|modify|change|write|patch|touch)\s+(?:the\s+)?(?:tests?\b|test\s+fixtures?\b|(?:any\s+)?other\b|unrelated\b|anything\s+else\b|dependencies\b|outside\b|except\b|beyond\b)/giu;

const EXPLICIT_READ_ONLY_PROMPT_RE =
  /\b(?:no\s+(?:code\s+)?(?:edits?|changes?)\b(?!\s+(?:outside|except|beyond)\b)|without\s+(?:making\s+)?(?:any\s+)?(?:edits?|changes?|modifying)|do\s+not\s+(?:edit|modify|change|write|patch|touch)|don['’]?t\s+(?:edit|modify|change|write|patch|touch)|read[- ]?only|dry[- ]?run|report[- ]?only)\b/iu;

const EXPLICIT_BLOCKER_RE =
  /\b(?:missing\s+(?:credentials?|api\s+key|token|auth|authentication|permissions?|toolchain|binary|sdk|cli|compiler|runtime|dependencies)|not\s+installed|command\s+not\s+found|cannot\s+run\s+(?:tests?|checks?|builds?)\s+because|unable\s+to\s+(?:run|execute|verify|access|authenticate)\b[\s\S]{0,80}\b(?:credentials?|api\s+key|token|permission|sandbox|network|offline|missing|not\s+installed|unavailable|read-only)|read-only\s+(?:filesystem|file\s+system|environment|workspace)|network\s+(?:access\s+)?(?:is\s+)?(?:disabled|blocked|unavailable)|blocked\s+by\s+(?:missing|external|environment|credentials?|permissions?|network|toolchain))\b/iu;

const PREMATURE_PAUSE_RE =
  /\b(?:pausing\s+(?:here\s+)?to\s+(?:ask|check|confirm|see)\s+(?:whether|if)\s+(?:you\s+want\s+me\s+)?to\s+(?:continue|proceed)|if\s+you\s+(?:want|would\s+like)\s+me\s+to\s+(?:continue|proceed|keep\s+going|finish|implement\s+the\s+(?:rest|remaining))|would\s+you\s+like\s+me\s+to\s+(?:continue|proceed|keep\s+going|finish|implement\s+the\s+(?:rest|remaining))|shall\s+i\s+(?:continue|proceed)\s+with\s+the\s+(?:remaining|next|rest)|let\s+me\s+know\s+(?:if|whether)\s+(?:you\s+want|you['’]?d\s+like)\s+(?:me\s+)?to\s+(?:continue|proceed|finish)|(?:remaining|next|other)\s+(?:layers?|phases?|steps?|tasks?|parts?)\s+(?:are|remain|have)\s+not\s+(?:yet\s+)?(?:started|implemented|completed|done)|not\s+yet\s+started|stopping\s+here\s+before\s+(?:implementing|finishing|running))\b/iu;

function resolveCodingStopMaxContinuations(
  optionMax: number | undefined,
  contextMax: number | undefined,
): number {
  const normalizedOption =
    optionMax !== undefined && Number.isFinite(optionMax)
      ? Math.max(0, Math.floor(optionMax))
      : undefined;
  if (normalizedOption !== undefined && contextMax !== undefined) {
    return Math.min(normalizedOption, Math.max(0, Math.floor(contextMax)));
  }
  return (
    normalizedOption ??
    (contextMax !== undefined
      ? Math.max(0, Math.floor(contextMax))
      : DEFAULT_CODING_COMPLETION_MAX_CONTINUATIONS)
  );
}

/**
 * Reusable coding completion & verification Stop hook that runs on the single
 * shared verification reducer over durable run ledger events:
 * - Never blocks read-only answers (no successful write tools or read-only mode),
 *   explicit external blockers (missing credentials/toolchain), or runs that
 *   passed all required checks at the current workspace revision with zero
 *   unresolved failures.
 * - Requests continuation when edits were made without a fresh passing post-edit
 *   verification check (non-verification probes like `git status` never count),
 *   when a requested check (e.g. tests or lint) is missing at the current
 *   revision, when a failing check remains unresolved (a targeted pass cannot
 *   clear a full failure; passing lint cannot clear failing tests), or when the
 *   model tries to pause early while continuation headroom remains.
 */
export function createCodingCompletionStopHookV1(
  options: CodingCompletionStopHookOptionsV1,
): StopHookV1 {
  return (context: StopHookContextV1): StopHookDecisionV1 => {
    if (options.readOnly === true) {
      return { action: "allow" };
    }
    const prompt = options.prompt.trim();
    if (prompt.length === 0) {
      return { action: "allow" };
    }
    const withoutScopedExclusions = prompt.replace(
      SCOPED_NO_EDIT_EXCLUSION_RE,
      " ",
    );
    if (EXPLICIT_READ_ONLY_PROMPT_RE.test(withoutScopedExclusions)) {
      return { action: "allow" };
    }

    const reducerState = reduceCodingVerificationLedgerEventsV1(
      options.getRunEvents(context.runId),
      { prompt },
    );
    const evaluation = evaluateCodingVerificationStateV1(reducerState, {
      prompt,
    });
    if (!evaluation.hasSuccessfulEdit) {
      return { action: "allow" };
    }

    if (EXPLICIT_BLOCKER_RE.test(context.finalText)) {
      return { action: "allow" };
    }

    const continuationsUsed = context.stopHookContinuations ?? 0;
    const maxContinuations = resolveCodingStopMaxContinuations(
      options.maxContinuations,
      context.maxStopHookContinuations,
    );
    const hasHeadroom = continuationsUsed < maxContinuations;

    if (hasHeadroom && PREMATURE_PAUSE_RE.test(context.finalText)) {
      return {
        action: "continue",
        reason:
          "Do not pause to ask whether to continue or leave requested layers unfinished. Complete all remaining requested layers and run verification checks (tests, typecheck, lint, or build) after your final edit before wrapping up.",
        verificationStatus: "incomplete",
      };
    }

    if (!evaluation.hasPostEditVerification) {
      const needsFullE2eGuidance =
        !evaluation.hasUnresolvedFailure &&
        evaluation.missingRequiredChecks.includes("e2e") &&
        evaluation.requiredFullChecks.includes("e2e")
          ? " Run the full unfiltered E2E suite (e.g. `pnpm test:e2e` or `npx playwright test` without a file, grep, or single-project filter) before wrapping up."
          : "";
      const needsAmbiguousGuidance =
        !evaluation.hasUnresolvedFailure &&
        evaluation.ambiguousChecksAtCurrentRevision.length > 0
          ? " Do not combine checks with `||`, `;`, background `&`, or un-`pipefail`ed pipes, and do not rely on discovery (`--list`/`--help`/`--collect-only`), zero-test, or skipped-only commands; run each required check separately."
          : "";
      const reason = evaluation.hasUnresolvedFailure
        ? `Files were edited, but the latest verification check failed${evaluation.failureSummary ? ` (${evaluation.failureSummary})` : ""}. Fix the issue and re-run the failing verification check(s) at the required scope after your latest edit until they pass before wrapping up.`
        : evaluation.missingSummary
          ? `Files were edited, but required verification checks (${evaluation.missingSummary}) have not passed at the current workspace revision. Run the missing verification checks after your latest edit before wrapping up.${needsFullE2eGuidance}${needsAmbiguousGuidance}`
          : "Files were edited, but no passing verification check (code.test, code.diagnostics, or a verification command via code.run) ran after the last file edit. Non-verification shell commands like git status, `--list`/`--help` probes, and zero-test runs do not count; run verification before wrapping up.";
      if (hasHeadroom) {
        return {
          action: "continue",
          reason,
          verificationStatus: "needs_verification",
        };
      }
      return {
        action: "incomplete",
        reason,
        verificationStatus: "needs_verification",
      };
    }

    return { action: "allow" };
  };
}
