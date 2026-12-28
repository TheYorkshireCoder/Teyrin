import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  BudgetReservationLedgerV1,
  UnknownModelPricingError,
  createModelRequestSpendGuard,
  findMissingRequiredFiles,
  isUnknownPricedRouteAllowed,
  mergeRequiredFiles,
  normalizeRequiredFilePath,
  validateRequiredFiles,
  type ModelRequestSpendGuardV1,
  type GoalFinalVerificationV1,
  type MergeApprovalDecisionV1,
  type MergeExecuteResultV1,
  type OrchestratorRouteRefV1,
  type OrchestrationWorkerRoleV1,
  type OrchestratorVerificationCheckV1,
  type WorkPackageClassificationV1,
  type WorktreePrepareResultV1,
} from "./orchestrator.js";

// ---------------------------------------------------------------------------
// Phase C — Genuine parallel multi-agent orchestration.
//
// Executes a dependency-aware directed graph of implementation steps
// concurrently. A single shared `BudgetReservationLedgerV1` guarantees that
// reservations across concurrent workers cannot over-commit the campaign
// budget: every ledger mutation is synchronous, so the JS event loop makes each
// reserve/settle atomic with respect to the other running workers.
// ---------------------------------------------------------------------------

export const PARALLEL_RUN_STATE_V1_SCHEMA_VERSION =
  "parallel-campaign-state-v1" as const;

export type ParallelRunStatusV1 =
  | "running"
  | "completed"
  | "awaiting_merge_approval"
  | "merging"
  | "needs_reconciliation"
  | "failed"
  | "paused"
  | "cancelled"
  | "budget_reached";

export type ParallelStepStatusV1 =
  "pending" | "running" | "paused" | "completed" | "failed" | "cancelled";

export type ParallelStepHealthV1 = "healthy" | "degraded" | "stalled";

export type ParallelHandoffNoteKindV1 =
  "contract" | "finding" | "warning" | "artifact";

/**
 * Structured worker-to-worker handoff note. Treated strictly as untrusted
 * context data: it can never alter permissions, writable paths, budgets,
 * routes, or approval policies.
 */
export interface ParallelHandoffNoteV1 {
  readonly fromStepId: string;
  readonly kind: ParallelHandoffNoteKindV1;
  readonly summary: string;
  readonly files?: readonly string[];
  readonly createdAt: string;
}

export interface ParallelStepReassignPatchV1 {
  readonly route?: OrchestratorRouteRefV1;
  readonly engine?: string;
  readonly workerRole?: OrchestrationWorkerRoleV1;
}

export interface ParallelStepRetryOptionsV1 {
  /** Optional explicit retry allowance for caller-triggered retries. */
  readonly maxRetries?: number;
}

export interface ParallelStepPlanInputV1 {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  /** IDs of steps that must complete before this one can start. */
  readonly dependencies?: readonly string[];
  /** Per-step model/provider route chosen by the planner. */
  readonly route?: OrchestratorRouteRefV1;
  readonly workerRole?: OrchestrationWorkerRoleV1;
  /** Per-step execution engine (for example a coding CLI). */
  readonly engine?: string;
  /** Delegation depth; 0 is a top-level worker. */
  readonly depth?: number;
  readonly targetFiles?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly verificationCommands?: readonly string[];
  readonly readOnly?: boolean;
}

export interface ParallelStepStateV1 {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly status: ParallelStepStatusV1;
  readonly attempts: number;
  readonly dependencies: readonly string[];
  readonly route?: OrchestratorRouteRefV1;
  readonly workerRole?: OrchestrationWorkerRoleV1;
  readonly engine?: string;
  readonly depth?: number;
  readonly commitSha?: string;
  readonly verificationSummary?: string;
  readonly workerSummary?: string;
  readonly lastError?: string;
  readonly targetFiles?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly verificationCommands?: readonly string[];
  readonly readOnly?: boolean;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly lastHeartbeatAt?: string;
  readonly health?: ParallelStepHealthV1;
  readonly progressNote?: string;
  readonly pausedReason?: string;
  readonly escalations?: number;
  readonly handoffNotes?: readonly ParallelHandoffNoteV1[];
  /** Isolated worktree prepared for this step, when it has been launched. */
  readonly worktreePath?: string;
}

export interface ParallelRunStateV1 {
  readonly schemaVersion: typeof PARALLEL_RUN_STATE_V1_SCHEMA_VERSION;
  readonly runId: string;
  readonly goal: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly workspace?: ParallelWorkspaceCheckpointV1;
  readonly owner?: ParallelGoalOwnerV1;
  readonly status: ParallelRunStatusV1;
  readonly steps: readonly ParallelStepStateV1[];
  readonly maxSpendUsd: number;
  readonly unlimitedBudget?: boolean;
  readonly spentUsd: number;
  readonly reservedSpendUsd: number;
  readonly releasedStaleReservationUsd?: number;
  readonly maxConcurrency: number;
  readonly elapsedMs: number;
  readonly pausedReason?: string;
  readonly lastError?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finalVerification?: GoalFinalVerificationV1;
  readonly integrationWorktree?: WorktreePrepareResultV1;
  readonly mergeCommitSha?: string;
  readonly projectId?: string;
  readonly classification?: WorkPackageClassificationV1;
  readonly requiredFiles?: readonly string[];
}

export interface ParallelRunStoreStateV1 {
  readonly version: typeof PARALLEL_RUN_STATE_V1_SCHEMA_VERSION;
  readonly runs: readonly ParallelRunStateV1[];
  readonly updatedAt?: string;
}

export interface ParallelRunPersistenceAdapterV1 {
  load():
    | ParallelRunStoreStateV1
    | undefined
    | Promise<ParallelRunStoreStateV1 | undefined>;
  save(state: ParallelRunStoreStateV1): void | Promise<void>;
}

export interface ParallelPlanInputV1 {
  readonly runId: string;
  readonly goal: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly projectId?: string;
  readonly requiredFiles?: readonly string[];
}

export interface ParallelPlanResultV1 {
  readonly steps: readonly ParallelStepPlanInputV1[];
  readonly requiredFiles?: readonly string[];
  readonly summary?: string;
  readonly spentUsd?: number;
}

export interface ParallelStepExecutionInputV1 {
  readonly runId: string;
  readonly goal: string;
  readonly step: ParallelStepStateV1;
  readonly worktree: WorktreePrepareResultV1;
  readonly spendGuard: ModelRequestSpendGuardV1;
  readonly heartbeat: (note?: string) => void;
  /** Summaries (id, title, commit, handoff notes) of already-completed dependencies. */
  readonly completedDependencies: readonly {
    readonly id: string;
    readonly title: string;
    readonly commitSha?: string;
    readonly workerSummary?: string;
    readonly handoffNotes?: readonly ParallelHandoffNoteV1[];
  }[];
}

export interface ParallelStepExecutionResultV1 {
  readonly passed: boolean;
  readonly commitSha?: string;
  readonly spentUsd?: number;
  readonly budgetReached?: boolean;
  readonly verificationSummary?: string;
  readonly workerSummary?: string;
  readonly errorMessage?: string;
  readonly checks?: readonly OrchestratorVerificationCheckV1[];
  readonly changedFiles?: readonly string[];
  readonly cancelled?: boolean;
  readonly handoffNotes?: readonly ParallelHandoffNoteV1[];
  readonly executedRoute?: OrchestratorRouteRefV1;
}

export interface ParallelIntegrationInputV1 {
  readonly spendGuard: ModelRequestSpendGuardV1;
  readonly runId: string;
  readonly goal: string;
  readonly steps: readonly ParallelStepStateV1[];
  readonly requiredFiles?: readonly string[];
}

export interface ParallelIntegrationResultV1 {
  readonly passed: boolean;
  readonly summary: string;
  readonly checks: readonly OrchestratorVerificationCheckV1[];
  readonly changedFiles?: readonly string[];
  readonly changesPresent?: boolean;
  readonly worktree?: WorktreePrepareResultV1;
  readonly commitSha?: string;
  readonly conflictingFiles?: readonly string[];
  readonly spentUsd?: number;
}

export interface ParallelCampaignDependenciesV1 {
  readonly store?: ParallelRunStoreV1;
  readonly onStateUpdated?: (state: ParallelRunStateV1) => void;
  readonly now?: () => string;
  readonly nowMs?: () => number;
  readonly keepAwake?: {
    acquire(runId: string): void | Promise<void>;
    release(runId: string): void | Promise<void>;
  };
  readonly validateWorkspaceGrant?: (input: {
    readonly baseBranch: string;
    readonly workspaceId: string;
  }) => Promise<boolean> | boolean;
  plan(
    input: ParallelPlanInputV1,
    signal?: AbortSignal,
    spendGuard?: ModelRequestSpendGuardV1,
  ): Promise<ParallelPlanResultV1>;
  prepareWorktree(
    input: {
      readonly runId: string;
      readonly stepId: string;
      readonly attempt: number;
      readonly baseBranch: string;
    },
    signal?: AbortSignal,
  ): Promise<WorktreePrepareResultV1>;
  runStep(
    input: ParallelStepExecutionInputV1,
    signal?: AbortSignal,
  ): Promise<ParallelStepExecutionResultV1>;
  integrate(
    input: ParallelIntegrationInputV1,
    signal?: AbortSignal,
  ): Promise<ParallelIntegrationResultV1>;
  requestMergeApproval(
    integration: ParallelIntegrationResultV1,
    signal?: AbortSignal,
  ): Promise<MergeApprovalDecisionV1>;
  executeMerge(
    integration: ParallelIntegrationResultV1,
    approval: MergeApprovalDecisionV1,
    signal?: AbortSignal,
  ): Promise<MergeExecuteResultV1>;
  /** Optional bounded single-pass conflict recovery callback when merging verified steps collides. */
  resolveMergeConflict?(
    input: {
      readonly conflictingFiles: readonly string[];
      readonly integrationWorktreePath: string;
      readonly stepId: string;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly resolved: boolean; readonly summary?: string }>;
  /** Adapters that do not call models must explicitly return null for free work. */
  estimatePlanSpendUsd?: number | null;
  estimateStepSpendUsd?(step: ParallelStepStateV1): number | null | undefined;
  estimateIntegrationSpendUsd?: number | null | undefined;
  /** Maximum delegation depth; defaults to 2. */
  readonly maxNestedDepth?: number;
  /** Abort a worker that has made no progress for this long. */
  readonly stepStallTimeoutMs?: number;
  /** Minimum interval between throttled heartbeat state emissions/persists (default 500ms). */
  readonly heartbeatPersistIntervalMs?: number;
  /**
   * Hardware/provider-aware effective concurrency for the current scheduling
   * pass. The runner never exceeds the campaign's configured cap; this hook may
   * lower it (for example under memory pressure or provider rate limits).
   */
  readonly resourceLimit?: () => number;
  /**
   * Optional scheduling policy for selecting which ready steps to dispatch
   * next (for example mixed local+remote scheduling). Defaults to FIFO order
   * up to `availableSlots`.
   */
  readonly selectNextSteps?: (
    ready: readonly ParallelStepStateV1[],
    ctx: {
      readonly running: readonly ParallelStepStateV1[];
      readonly availableSlots: number;
    },
  ) => readonly ParallelStepStateV1[];
  /**
   * Optional owner-safe explanation for why `selectNextSteps` selected no
   * ready steps. Replaces the generic scheduling failure text so a resource
   * guard (for example critical memory pressure) is named instead of hidden.
   */
  readonly describeUnschedulable?: (
    ready: readonly ParallelStepStateV1[],
    ctx: {
      readonly running: readonly ParallelStepStateV1[];
      readonly availableSlots: number;
    },
  ) => string | undefined;
  /** Maximum per-step retries allowed via `retryStep` (default 0). */
  readonly maxStepRetries?: number;
  allowUnknownPricedRoutes?: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
}

export interface ParallelGoalOwnerV1 {
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly chatRunId?: string;
  readonly architectRoute?: OrchestratorRouteRefV1;
  readonly workerRoute?: OrchestratorRouteRefV1;
  readonly reviewerRoute?: OrchestratorRouteRefV1;
}

export interface ParallelWorkspaceCheckpointV1 {
  readonly repoPath: string;
  readonly baseHeadSha: string;
  readonly workerWritablePaths: readonly string[];
  readonly verifierProtectedPaths: readonly string[];
  readonly verificationCommands: readonly string[];
}

export interface ParallelCampaignStartInputV1 {
  readonly runId?: string;
  readonly goal: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly workspace?: ParallelWorkspaceCheckpointV1;
  readonly owner?: ParallelGoalOwnerV1;
  readonly projectId?: string;
  readonly classification?: WorkPackageClassificationV1;
  readonly requiredFiles?: readonly string[];
  readonly maxSpendUsd?: number;
  readonly unlimitedBudget?: boolean;
  readonly maxConcurrency?: number;
  readonly signal?: AbortSignal;
}

export interface ParallelCampaignResumeOptionsV1 {
  readonly maxSpendUsd?: number;
  readonly unlimitedBudget?: boolean;
  readonly maxConcurrency?: number;
  readonly signal?: AbortSignal;
}

interface ActiveStepControl {
  readonly abortController: AbortController;
  readonly done: Promise<void>;
  action?: "pause" | "cancel";
  reason?: string;
}

interface ActiveRunControl {
  readonly abortController: AbortController;
  action?: "pause" | "stop";
  reason?: string;
  readonly stepControls: Map<string, ActiveStepControl>;
  budget?: BudgetReservationLedgerV1;
  getState?: () => ParallelRunStateV1;
  updateState?: (
    updater: (current: ParallelRunStateV1) => ParallelRunStateV1,
  ) => Promise<ParallelRunStateV1>;
  wake?: () => void;
}

const DEFAULT_HEARTBEAT_PERSIST_INTERVAL_MS = 500;
const MAX_PROGRESS_NOTE_CHARS = 240;
const MAX_HANDOFF_NOTES_PER_STEP = 16;
const MAX_HANDOFF_NOTE_SUMMARY_CHARS = 500;
const MAX_HANDOFF_NOTE_FILES = 20;
const MAX_HANDOFF_NOTE_FILE_CHARS = 260;

const VALID_HANDOFF_NOTE_KINDS = new Set<ParallelHandoffNoteKindV1>([
  "contract",
  "finding",
  "warning",
  "artifact",
]);

const VALID_WORKER_ROLES = new Set<OrchestrationWorkerRoleV1>([
  "implementation",
  "research",
  "repair",
  "specialist",
]);

const NON_MUTABLE_RUN_STATUSES = new Set<ParallelRunStatusV1>([
  "completed",
  "cancelled",
  "merging",
  "needs_reconciliation",
  "awaiting_merge_approval",
]);

export class ParallelRunNotFoundError extends Error {
  public readonly runId: string;
  public constructor(runId: string) {
    super(`Parallel run "${runId}" was not found.`);
    this.name = "ParallelRunNotFoundError";
    this.runId = runId;
  }
}

export class ParallelStepNotFoundError extends Error {
  public readonly runId: string;
  public readonly stepId: string;
  public constructor(runId: string, stepId: string) {
    super(`Step "${stepId}" was not found in parallel run "${runId}".`);
    this.name = "ParallelStepNotFoundError";
    this.runId = runId;
    this.stepId = stepId;
  }
}

export class ParallelCycleError extends Error {
  public constructor() {
    super("The task graph contains a dependency cycle.");
    this.name = "ParallelCycleError";
  }
}

class InMemoryParallelRunPersistence implements ParallelRunPersistenceAdapterV1 {
  #state: ParallelRunStoreStateV1 | undefined;
  public load(): ParallelRunStoreStateV1 | undefined {
    return this.#state;
  }
  public save(state: ParallelRunStoreStateV1): void {
    this.#state = state;
  }
}

/** Atomic JSON-file persistence for parallel campaigns. */
export class JsonFileParallelRunPersistenceV1 implements ParallelRunPersistenceAdapterV1 {
  public constructor(private readonly filePath: string) {}

  public async load(): Promise<ParallelRunStoreStateV1 | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return JSON.parse(trimmed) as ParallelRunStoreStateV1;
  }

  public async save(state: ParallelRunStoreStateV1): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

function cloneParallelStep(step: ParallelStepStateV1): ParallelStepStateV1 {
  return {
    ...step,
    dependencies: [...step.dependencies],
    ...(step.route ? { route: { ...step.route } } : {}),
    ...(step.targetFiles !== undefined
      ? { targetFiles: [...step.targetFiles] }
      : {}),
    ...(step.requiredFiles !== undefined
      ? { requiredFiles: [...step.requiredFiles] }
      : {}),
    ...(step.acceptanceCriteria !== undefined
      ? { acceptanceCriteria: [...step.acceptanceCriteria] }
      : {}),
    ...(step.verificationCommands !== undefined
      ? { verificationCommands: [...step.verificationCommands] }
      : {}),
    ...(step.handoffNotes !== undefined
      ? {
          handoffNotes: step.handoffNotes.map((note) => ({
            ...note,
            ...(note.files !== undefined ? { files: [...note.files] } : {}),
          })),
        }
      : {}),
  };
}

function cloneParallelRunState(state: ParallelRunStateV1): ParallelRunStateV1 {
  return {
    ...state,
    ...(state.workspace
      ? {
          workspace: {
            ...state.workspace,
            workerWritablePaths: [...state.workspace.workerWritablePaths],
            verifierProtectedPaths: [...state.workspace.verifierProtectedPaths],
            verificationCommands: [...state.workspace.verificationCommands],
          },
        }
      : {}),
    ...(state.owner
      ? {
          owner: {
            ...state.owner,
            ...(state.owner.architectRoute
              ? { architectRoute: { ...state.owner.architectRoute } }
              : {}),
            ...(state.owner.workerRoute
              ? { workerRoute: { ...state.owner.workerRoute } }
              : {}),
            ...(state.owner.reviewerRoute
              ? { reviewerRoute: { ...state.owner.reviewerRoute } }
              : {}),
          },
        }
      : {}),
    ...(state.requiredFiles !== undefined
      ? { requiredFiles: [...state.requiredFiles] }
      : {}),
    ...(state.finalVerification
      ? {
          finalVerification: {
            ...state.finalVerification,
            ...(state.finalVerification.changedFiles !== undefined
              ? { changedFiles: [...state.finalVerification.changedFiles] }
              : {}),
            checks: state.finalVerification.checks.map((check) => ({
              ...check,
            })),
          },
        }
      : {}),
    ...(state.integrationWorktree
      ? { integrationWorktree: { ...state.integrationWorktree } }
      : {}),
    steps: state.steps.map(cloneParallelStep),
  };
}

function normalizePersistedRequiredFiles(
  raw: unknown,
  readOnly?: boolean,
):
  | { readonly ok: true; readonly files?: readonly string[] }
  | { readonly ok: false } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false };
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false };
    const cleaned = normalizeRequiredFilePath(item);
    if (!cleaned) return { ok: false };
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      normalized.push(cleaned);
    }
  }
  if (readOnly === true && normalized.length > 0) return { ok: false };
  return normalized.length > 0 ? { ok: true, files: normalized } : { ok: true };
}

function normalizePersistedParallelRunState(
  raw: ParallelRunStateV1,
): ParallelRunStateV1 | undefined {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.steps)) {
    return undefined;
  }
  const runRequired = normalizePersistedRequiredFiles(raw.requiredFiles);
  if (!runRequired.ok) return undefined;
  const steps: ParallelStepStateV1[] = [];
  for (const step of raw.steps) {
    if (!step || typeof step !== "object") return undefined;
    const stepRequired = normalizePersistedRequiredFiles(
      step.requiredFiles,
      step.readOnly,
    );
    if (!stepRequired.ok) return undefined;
    const cloned = cloneParallelStep(step);
    if (stepRequired.files !== undefined) {
      steps.push({ ...cloned, requiredFiles: stepRequired.files });
    } else {
      const rest = { ...cloned } as { requiredFiles?: readonly string[] };
      delete rest.requiredFiles;
      steps.push(rest as ParallelStepStateV1);
    }
  }
  const clonedRun = cloneParallelRunState({
    ...raw,
    steps,
  });
  if (runRequired.files !== undefined) {
    return { ...clonedRun, requiredFiles: runRequired.files };
  }
  const restRun = { ...clonedRun } as { requiredFiles?: readonly string[] };
  delete restRun.requiredFiles;
  return restRun as ParallelRunStateV1;
}

export class ParallelRunStoreV1 {
  readonly #adapter: ParallelRunPersistenceAdapterV1;
  readonly #now: () => string;
  #loaded = false;
  #runsById = new Map<string, ParallelRunStateV1>();
  #queue: Promise<unknown> = Promise.resolve();

  public constructor(
    adapter: ParallelRunPersistenceAdapterV1 = new InMemoryParallelRunPersistence(),
    options: { readonly now?: () => string } = {},
  ) {
    this.#adapter = adapter;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  public async load(): Promise<void> {
    if (this.#loaded) return;
    await this.#serialize(async () => {
      if (this.#loaded) return;
      const state = await this.#adapter.load();
      this.#runsById = new Map();
      for (const raw of state?.runs ?? []) {
        const normalized = normalizePersistedParallelRunState(raw);
        if (normalized) {
          this.#runsById.set(normalized.runId, normalized);
        }
      }
      this.#loaded = true;
    });
  }

  public async list(): Promise<readonly ParallelRunStateV1[]> {
    await this.load();
    return [...this.#runsById.values()].map(cloneParallelRunState);
  }

  public async get(runId: string): Promise<ParallelRunStateV1 | undefined> {
    await this.load();
    const found = this.#runsById.get(runId);
    return found ? cloneParallelRunState(found) : undefined;
  }

  public async save(state: ParallelRunStateV1): Promise<void> {
    await this.load();
    await this.#serialize(async () => {
      const cloned = cloneParallelRunState(state);
      const updated = new Map(this.#runsById);
      updated.set(cloned.runId, cloned);
      await this.#adapter.save({
        version: PARALLEL_RUN_STATE_V1_SCHEMA_VERSION,
        runs: [...updated.values()],
        updatedAt: this.#now(),
      });
      this.#runsById = updated;
    });
  }

  public async delete(runId: string): Promise<boolean> {
    await this.load();
    return this.#serialize(async () => {
      if (!this.#runsById.has(runId)) return false;
      const updated = new Map(this.#runsById);
      updated.delete(runId);
      await this.#adapter.save({
        version: PARALLEL_RUN_STATE_V1_SCHEMA_VERSION,
        runs: [...updated.values()],
        updatedAt: this.#now(),
      });
      this.#runsById = updated;
      return true;
    });
  }
}

function assertNonNegativeFinite(value: number, field: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative finite number.`);
  }
}

function assertNonNegativeInteger(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative integer.`);
  }
  return value;
}

function normalizeRouteRef(
  route: OrchestratorRouteRefV1,
): OrchestratorRouteRefV1 {
  if (!route || typeof route !== "object") {
    throw new TypeError("route must be an object with providerId and modelId.");
  }
  const providerId =
    typeof route.providerId === "string" ? route.providerId.trim() : "";
  const modelId = typeof route.modelId === "string" ? route.modelId.trim() : "";
  if (!providerId || !modelId) {
    throw new TypeError(
      "route.providerId and route.modelId must be non-empty.",
    );
  }
  const routeId =
    typeof route.routeId === "string" && route.routeId.trim()
      ? route.routeId.trim()
      : undefined;
  const label =
    typeof route.label === "string" && route.label.trim()
      ? route.label.trim()
      : undefined;
  const engineId =
    typeof route.engineId === "string" && route.engineId.trim()
      ? route.engineId.trim()
      : undefined;
  const reasoningEffort =
    typeof route.reasoningEffort === "string" && route.reasoningEffort.trim()
      ? route.reasoningEffort.trim()
      : undefined;
  return {
    providerId,
    modelId,
    ...(routeId ? { routeId } : {}),
    ...(label ? { label } : {}),
    ...(engineId ? { engineId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function normalizeEngine(engine: string): string {
  const trimmed = typeof engine === "string" ? engine.trim() : "";
  if (!trimmed) {
    throw new TypeError("engine must be a non-empty string.");
  }
  return trimmed;
}

function sanitizeProgressNote(note: string | undefined): string | undefined {
  if (typeof note !== "string") return undefined;
  const trimmed = note.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_PROGRESS_NOTE_CHARS);
}

function sanitizeHandoffNotes(
  stepId: string,
  notes: readonly ParallelHandoffNoteV1[] | undefined,
  fallbackCreatedAt: string,
): readonly ParallelHandoffNoteV1[] | undefined {
  if (!Array.isArray(notes) || notes.length === 0) return undefined;
  const sanitized: ParallelHandoffNoteV1[] = [];
  for (const raw of notes) {
    if (sanitized.length >= MAX_HANDOFF_NOTES_PER_STEP) break;
    if (!raw || typeof raw !== "object") continue;
    const candidate = raw as Partial<ParallelHandoffNoteV1>;
    if (
      typeof candidate.kind !== "string" ||
      !VALID_HANDOFF_NOTE_KINDS.has(candidate.kind as ParallelHandoffNoteKindV1)
    ) {
      continue;
    }
    const summary =
      typeof candidate.summary === "string"
        ? candidate.summary.trim().slice(0, MAX_HANDOFF_NOTE_SUMMARY_CHARS)
        : "";
    if (!summary) continue;
    const files: string[] = [];
    if (Array.isArray(candidate.files)) {
      const seen = new Set<string>();
      for (const file of candidate.files) {
        if (files.length >= MAX_HANDOFF_NOTE_FILES) break;
        if (typeof file !== "string") continue;
        const cleaned = file.trim().slice(0, MAX_HANDOFF_NOTE_FILE_CHARS);
        if (!cleaned || seen.has(cleaned)) continue;
        seen.add(cleaned);
        files.push(cleaned);
      }
    }
    const createdAt =
      typeof candidate.createdAt === "string" && candidate.createdAt.trim()
        ? candidate.createdAt.trim().slice(0, 64)
        : fallbackCreatedAt;
    sanitized.push({
      fromStepId: stepId,
      kind: candidate.kind as ParallelHandoffNoteKindV1,
      summary,
      ...(files.length > 0 ? { files } : {}),
      createdAt,
    });
  }
  return sanitized.length > 0 ? sanitized : undefined;
}

function toMicroUsd(value: number): number {
  return Math.round(value * 1_000_000);
}

function assertTopologicalOrder(steps: readonly ParallelStepStateV1[]): void {
  const ids = new Set(steps.map((step) => step.id));
  if (steps.length === 0 || ids.has("") || ids.size !== steps.length) {
    throw new Error(
      "A campaign plan needs at least one step and unique, non-empty step IDs.",
    );
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new ParallelCycleError();
    visiting.add(id);
    const step = steps.find((entry) => entry.id === id);
    for (const dependency of step?.dependencies ?? []) {
      if (!ids.has(dependency)) {
        throw new Error(
          `Step "${id}" depends on unknown step "${dependency}".`,
        );
      }
      visit(dependency);
    }
    visiting.delete(id);
    visited.add(id);
  };

  for (const step of steps) visit(step.id);
}

function normalizeTargetFile(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "")
    .toLowerCase();
}

export function stepsOverlapTargetFiles(
  left: Pick<ParallelStepStateV1, "targetFiles">,
  right: Pick<ParallelStepStateV1, "targetFiles">,
): boolean {
  const leftFiles = left.targetFiles;
  const rightFiles = right.targetFiles;
  if (!leftFiles?.length || !rightFiles?.length) return false;
  for (const rawA of leftFiles) {
    const a = normalizeTargetFile(rawA);
    if (!a) continue;
    for (const rawB of rightFiles) {
      const b = normalizeTargetFile(rawB);
      if (!b) continue;
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        return true;
      }
    }
  }
  return false;
}

export class ParallelCampaignRunnerV1 {
  readonly #deps: ParallelCampaignDependenciesV1;
  readonly #now: () => string;
  readonly #nowMs: () => number;
  readonly #active = new Map<string, ActiveRunControl>();
  readonly #store: ParallelRunStoreV1;
  readonly #stepContext = new AsyncLocalStorage<string>();
  #inactiveUpdateQueue: Promise<unknown> = Promise.resolve();

  public constructor(deps: ParallelCampaignDependenciesV1) {
    if (deps.maxStepRetries !== undefined) {
      assertNonNegativeInteger(deps.maxStepRetries, "maxStepRetries");
    }
    if (deps.heartbeatPersistIntervalMs !== undefined) {
      assertNonNegativeFinite(
        deps.heartbeatPersistIntervalMs,
        "heartbeatPersistIntervalMs",
      );
    }
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date().toISOString());
    this.#nowMs = deps.nowMs ?? (() => Date.now());
    this.#store = deps.store ?? new ParallelRunStoreV1();
  }

  public get store(): ParallelRunStoreV1 {
    return this.#store;
  }

  public async start(
    input: ParallelCampaignStartInputV1,
  ): Promise<ParallelRunStateV1> {
    const runId = input.runId ?? `par_${randomUUID().slice(0, 12)}`;
    if (this.#active.has(runId)) throw new Error("Campaign is already active.");
    const unlimitedBudget = input.unlimitedBudget === true;
    const maxSpendUsd = unlimitedBudget ? 0 : (input.maxSpendUsd ?? 0);
    const maxConcurrency = Math.max(1, Math.floor(input.maxConcurrency ?? 2));
    assertNonNegativeFinite(maxSpendUsd, "maxSpendUsd");
    assertNonNegativeFinite(maxConcurrency, "maxConcurrency");
    const ownerRequiredFiles = validateRequiredFiles(input.requiredFiles, {
      workerWritablePaths: input.workspace?.workerWritablePaths,
      verifierProtectedPaths: input.workspace?.verifierProtectedPaths,
      label: "campaign requiredFiles",
    });
    const budget = new BudgetReservationLedgerV1({
      maxSpendUsd,
      ...(unlimitedBudget ? { unbounded: true } : {}),
    });
    const control: ActiveRunControl = {
      abortController: new AbortController(),
      stepControls: new Map(),
      budget,
    };
    const signal = input.signal
      ? AbortSignal.any([control.abortController.signal, input.signal])
      : control.abortController.signal;
    const startMs = this.#nowMs();
    const createdAt = this.#now();
    const initial: ParallelRunStateV1 = {
      schemaVersion: PARALLEL_RUN_STATE_V1_SCHEMA_VERSION,
      runId,
      goal: input.goal,
      workspaceId: input.workspaceId,
      baseBranch: input.baseBranch,
      ...(input.workspace ? { workspace: input.workspace } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
      status: "running",
      steps: [],
      maxSpendUsd,
      ...(unlimitedBudget ? { unlimitedBudget: true } : {}),
      spentUsd: 0,
      reservedSpendUsd: 0,
      maxConcurrency,
      elapsedMs: 0,
      createdAt,
      updatedAt: createdAt,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.classification ? { classification: input.classification } : {}),
      ...(ownerRequiredFiles !== undefined
        ? { requiredFiles: [...ownerRequiredFiles] }
        : {}),
    };
    if ((await this.#store.get(runId)) || this.#active.has(runId)) {
      throw new Error("Campaign already exists. Resume it instead.");
    }
    this.#active.set(runId, control);
    try {
      await this.#deps.keepAwake?.acquire(runId);
      signal.throwIfAborted();
      const planProviderId = input.owner?.architectRoute?.providerId;
      const reservation = this.#resolveReservation(
        "planning",
        this.#deps.estimatePlanSpendUsd,
        budget,
        planProviderId,
      );
      const reserved = budget.reserve("plan", reservation);
      if (!reserved.ok) throw new Error(reserved.reason);
      await this.#persist({
        ...initial,
        reservedSpendUsd: budget.reservedSpendUsd,
      });
      const guard = this.#guard(
        reservation,
        planProviderId,
        undefined,
        budget.unbounded,
      );
      const plan = await this.#deps.plan(
        {
          runId,
          goal: input.goal,
          workspaceId: input.workspaceId,
          baseBranch: input.baseBranch,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(ownerRequiredFiles !== undefined
            ? { requiredFiles: [...ownerRequiredFiles] }
            : {}),
        },
        signal,
        guard,
      );
      budget.settle(
        "plan",
        plan.spentUsd ??
          (guard.requestCount > 0
            ? guard.spentUsd + guard.reservedUsd
            : reservation),
      );
      signal.throwIfAborted();
      const plannedCampaignRequiredFiles = validateRequiredFiles(
        plan.requiredFiles,
        {
          workerWritablePaths: input.workspace?.workerWritablePaths,
          verifierProtectedPaths: input.workspace?.verifierProtectedPaths,
          label: "plan requiredFiles",
        },
      );
      const mergedCampaignRequiredFiles = mergeRequiredFiles(
        ownerRequiredFiles,
        plannedCampaignRequiredFiles,
      );
      const steps: ParallelStepStateV1[] = plan.steps.map((step) => {
        const stepId = step.id.trim();
        const readOnly = step.readOnly === true;
        const validatedRequiredFiles = validateRequiredFiles(
          step.requiredFiles,
          {
            readOnly,
            workerWritablePaths: input.workspace?.workerWritablePaths,
            verifierProtectedPaths: input.workspace?.verifierProtectedPaths,
            label: `step "${stepId}" requiredFiles`,
          },
        );
        return {
          id: stepId,
          title: step.title.trim(),
          description: step.description.trim(),
          status: "pending",
          attempts: 0,
          dependencies: [...(step.dependencies ?? [])],
          ...(step.route ? { route: { ...step.route } } : {}),
          ...(step.workerRole ? { workerRole: step.workerRole } : {}),
          ...(step.engine ? { engine: step.engine } : {}),
          ...(step.depth !== undefined ? { depth: step.depth } : {}),
          ...(step.targetFiles ? { targetFiles: [...step.targetFiles] } : {}),
          ...(validatedRequiredFiles !== undefined
            ? { requiredFiles: [...validatedRequiredFiles] }
            : {}),
          ...(step.acceptanceCriteria
            ? { acceptanceCriteria: [...step.acceptanceCriteria] }
            : {}),
          ...(step.verificationCommands
            ? { verificationCommands: [...step.verificationCommands] }
            : {}),
          ...(readOnly ? { readOnly: true } : {}),
        };
      });
      assertTopologicalOrder(steps);
      const maxDepth = this.#deps.maxNestedDepth ?? 2;
      const tooDeep = steps.find((step) => (step.depth ?? 0) > maxDepth);
      if (tooDeep) {
        throw new Error(
          `Step "${tooDeep.id}" exceeds the maximum nested delegation depth of ${maxDepth}.`,
        );
      }

      const state: ParallelRunStateV1 = {
        ...initial,
        ...(mergedCampaignRequiredFiles !== undefined
          ? { requiredFiles: [...mergedCampaignRequiredFiles] }
          : {}),
        steps,
        spentUsd: budget.spentUsd,
        reservedSpendUsd: budget.reservedSpendUsd,
        updatedAt: this.#now(),
      };
      await this.#persist(state);
      return await this.#execute(state, control, budget, startMs, input.signal);
    } catch (error: unknown) {
      const latest = await this.#store.get(runId);
      if (latest?.status === "merging") throw error;
      const stopped = this.#controlState(control, input.signal);
      const failed: ParallelRunStateV1 = {
        ...(latest ?? initial),
        status: stopped?.status ?? "failed",
        ...(stopped ? { pausedReason: stopped.reason } : {}),
        spentUsd: budget.spentUsd + budget.reservedSpendUsd,
        reservedSpendUsd: 0,
        elapsedMs: Math.max(0, this.#nowMs() - startMs),
        lastError: error instanceof Error ? error.message : String(error),
        updatedAt: this.#now(),
      };
      await this.#persist(failed);
      return failed;
    } finally {
      this.#active.delete(runId);
      await this.#deps.keepAwake?.release(runId);
    }
  }

  public async resume(
    runId: string,
    options: ParallelCampaignResumeOptionsV1 = {},
  ): Promise<ParallelRunStateV1> {
    const existing = await this.#store.get(runId);
    if (!existing) throw new ParallelRunNotFoundError(runId);
    if (existing.status === "completed" || existing.status === "cancelled") {
      return existing;
    }
    if (this.#active.has(runId)) throw new Error("Campaign is already active.");
    if (existing.status === "needs_reconciliation") return existing;
    if (existing.status === "merging") {
      const interrupted: ParallelRunStateV1 = {
        ...existing,
        status: "needs_reconciliation",
        lastError:
          "The merge was interrupted. Inspect Git before taking another action.",
        updatedAt: this.#now(),
      };
      await this.#persist(interrupted);
      return interrupted;
    }
    if (this.#deps.validateWorkspaceGrant) {
      const grantValid = await this.#deps.validateWorkspaceGrant({
        baseBranch: existing.baseBranch,
        workspaceId: existing.workspaceId,
      });
      if (!grantValid) {
        const revoked: ParallelRunStateV1 = {
          ...existing,
          lastError:
            "Workspace folder access changed or was revoked; re-grant access before resuming.",
          status: "needs_reconciliation",
          updatedAt: this.#now(),
        };
        await this.#persist(revoked);
        return revoked;
      }
    }
    const releasedStaleReservationUsd =
      existing.reservedSpendUsd > 0 ? existing.reservedSpendUsd : 0;
    const unbounded =
      options.maxSpendUsd !== undefined
        ? false
        : existing.unlimitedBudget === true;
    const budget = new BudgetReservationLedgerV1({
      maxSpendUsd: options.maxSpendUsd ?? existing.maxSpendUsd,
      // Only confirmed settled spend carries forward; un-settled reservations
      // from a crashed/interrupted run are released instead of leaked.
      initialSpentUsd: existing.spentUsd,
      ...(unbounded ? { unbounded: true } : {}),
    });
    const control: ActiveRunControl = {
      abortController: new AbortController(),
      stepControls: new Map(),
      budget,
    };
    if (existing.steps.length === 0)
      throw new Error("Campaign has no saved plan to resume.");
    const maxConcurrency = Math.max(
      1,
      Math.floor(options.maxConcurrency ?? existing.maxConcurrency),
    );
    assertNonNegativeFinite(maxConcurrency, "maxConcurrency");
    this.#active.set(runId, control);
    try {
      await this.#deps.keepAwake?.acquire(runId);
      const resumed: ParallelRunStateV1 = {
        ...existing,
        status: "running",
        pausedReason: undefined,
        lastError: undefined,
        finalVerification: undefined,
        integrationWorktree: undefined,
        maxConcurrency,
        maxSpendUsd: budget.maxSpendUsd,
        unlimitedBudget: budget.unbounded,
        spentUsd: budget.spentUsd,
        reservedSpendUsd: 0,
        ...(releasedStaleReservationUsd > 0
          ? {
              releasedStaleReservationUsd:
                (existing.releasedStaleReservationUsd ?? 0) +
                releasedStaleReservationUsd,
            }
          : {}),
        steps: existing.steps.map((step) =>
          step.status === "completed" || step.status === "cancelled"
            ? step
            : {
                ...step,
                status: "pending",
                pausedReason: undefined,
                lastError: undefined,
                health: undefined,
                finishedAt: undefined,
              },
        ),
      };
      await this.#persist(resumed);
      return await this.#execute(
        resumed,
        control,
        budget,
        this.#nowMs(),
        options.signal,
      );
    } finally {
      this.#active.delete(runId);
      await this.#deps.keepAwake?.release(runId);
    }
  }

  public async pause(
    runId: string,
    reason = "Paused by owner.",
  ): Promise<void> {
    const control = this.#active.get(runId);
    if (!control) return;
    control.action = "pause";
    control.reason = reason;
    control.abortController.abort();
    control.wake?.();
  }

  public async stop(
    runId: string,
    reason = "Stopped by owner.",
  ): Promise<void> {
    const control = this.#active.get(runId);
    if (!control) return;
    control.action = "stop";
    control.reason = reason;
    control.abortController.abort();
    control.wake?.();
  }

  /**
   * Pauses an individual pending or running step without halting sibling
   * workers. If running, signals only that step's per-step AbortController and
   * settles its reservation safely.
   */
  public async pauseStep(
    runId: string,
    stepId: string,
    reason = "Paused by owner.",
  ): Promise<ParallelRunStateV1> {
    const active = this.#active.get(runId);
    if (active?.getState && active.updateState) {
      const current = active.getState();
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      if (step.status === "running") {
        const stepControl = active.stepControls.get(stepId);
        if (stepControl) {
          stepControl.action = "pause";
          stepControl.reason = reason;
          stepControl.abortController.abort();
          if (this.#stepContext.getStore() !== `${runId}:${stepId}`) {
            await stepControl.done;
          }
          return active.getState
            ? active.getState()
            : ((await this.#store.get(runId)) ?? current);
        }
      }
      if (step.status === "paused") {
        return await active.updateState((state) =>
          this.#mapStep(state, stepId, (entry) => ({
            ...entry,
            pausedReason: reason,
          })),
        );
      }
      if (step.status !== "pending") {
        throw new Error(
          `Cannot pause step "${stepId}" from status "${step.status}".`,
        );
      }
      const updated = await active.updateState((state) =>
        this.#mapStep(state, stepId, (entry) => ({
          ...entry,
          status: "paused",
          pausedReason: reason,
          health: undefined,
        })),
      );
      active.wake?.();
      return updated;
    }

    return await this.#updateInactiveRun(runId, (current) => {
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      if (
        step.status !== "pending" &&
        step.status !== "running" &&
        step.status !== "paused"
      ) {
        throw new Error(
          `Cannot pause step "${stepId}" from status "${step.status}".`,
        );
      }
      return this.#mapStep(current, stepId, (entry) => ({
        ...entry,
        status: "paused",
        pausedReason: reason,
        health: undefined,
      }));
    });
  }

  /**
   * Moves a paused step back to `pending` so the scheduler dispatches it when
   * dependencies and concurrency slots allow.
   */
  public async resumeStep(
    runId: string,
    stepId: string,
  ): Promise<ParallelRunStateV1> {
    const active = this.#active.get(runId);
    if (active?.getState && active.updateState) {
      const current = active.getState();
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      if (step.status === "pending") return current;
      if (step.status !== "paused") {
        throw new Error(
          `Cannot resume step "${stepId}" from status "${step.status}". Use retryStep for failed or cancelled steps.`,
        );
      }
      const updated = await active.updateState((state) =>
        this.#mapStep(state, stepId, (entry) => ({
          ...entry,
          status: "pending",
          pausedReason: undefined,
          lastError: undefined,
          health: undefined,
          finishedAt: undefined,
        })),
      );
      active.wake?.();
      return updated;
    }

    return await this.#updateInactiveRun(runId, (current) => {
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      if (step.status === "pending") return current;
      if (step.status !== "paused") {
        throw new Error(
          `Cannot resume step "${stepId}" from status "${step.status}". Use retryStep for failed or cancelled steps.`,
        );
      }
      return this.#mapStep(current, stepId, (entry) => ({
        ...entry,
        status: "pending",
        pausedReason: undefined,
        lastError: undefined,
        health: undefined,
        finishedAt: undefined,
      }));
    });
  }

  /**
   * Cancels an individual step cleanly. If running, aborts only that step's
   * per-step AbortController so sibling workers continue uninterrupted and
   * settles its budget reservation cleanly. Dependent steps will not run on
   * cancelled predecessors.
   */
  public async cancelStep(
    runId: string,
    stepId: string,
    reason = "Cancelled by owner.",
  ): Promise<ParallelRunStateV1> {
    const active = this.#active.get(runId);
    if (active?.getState && active.updateState) {
      const current = active.getState();
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      if (step.status === "completed") {
        throw new Error(
          `Cannot cancel step "${stepId}" because it is already completed.`,
        );
      }
      if (step.status === "cancelled") return current;
      if (step.status === "running") {
        const stepControl = active.stepControls.get(stepId);
        if (stepControl) {
          stepControl.action = "cancel";
          stepControl.reason = reason;
          stepControl.abortController.abort();
          if (this.#stepContext.getStore() !== `${runId}:${stepId}`) {
            await stepControl.done;
          }
          return active.getState
            ? active.getState()
            : ((await this.#store.get(runId)) ?? current);
        }
      }
      const updated = await active.updateState((state) =>
        this.#mapStep(state, stepId, (entry) => ({
          ...entry,
          status: "cancelled",
          lastError: reason,
          pausedReason: undefined,
          health: undefined,
          finishedAt: this.#now(),
        })),
      );
      active.wake?.();
      return updated;
    }

    return await this.#updateInactiveRun(runId, (current) => {
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      if (step.status === "completed") {
        throw new Error(
          `Cannot cancel step "${stepId}" because it is already completed.`,
        );
      }
      if (step.status === "cancelled") return current;
      return this.#mapStep(current, stepId, (entry) => ({
        ...entry,
        status: "cancelled",
        lastError: reason,
        pausedReason: undefined,
        health: undefined,
        finishedAt: this.#now(),
      }));
    });
  }

  /**
   * Retries a failed or cancelled step within the configured `maxStepRetries`
   * (or explicit retry allowance) while respecting campaign budget invariants.
   */
  public async retryStep(
    runId: string,
    stepId: string,
    options?: ParallelStepRetryOptionsV1,
  ): Promise<ParallelRunStateV1> {
    const maxRetries = this.#resolveMaxRetries(options?.maxRetries);
    const active = this.#active.get(runId);
    if (active?.getState && active.updateState) {
      const current = active.getState();
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      this.#assertRetryEligible(step, maxRetries, current, active.budget);
      const updated = await active.updateState((state) =>
        this.#mapStep(state, stepId, (entry) => ({
          ...entry,
          status: "pending",
          lastError: undefined,
          pausedReason: undefined,
          health: undefined,
          progressNote: undefined,
          finishedAt: undefined,
          handoffNotes: undefined,
        })),
      );
      active.wake?.();
      return updated;
    }

    return await this.#updateInactiveRun(runId, (current) => {
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      this.#assertRetryEligible(step, maxRetries, current, undefined);
      return this.#mapStep(current, stepId, (entry) => ({
        ...entry,
        status: "pending",
        lastError: undefined,
        pausedReason: undefined,
        health: undefined,
        progressNote: undefined,
        finishedAt: undefined,
        handoffNotes: undefined,
      }));
    });
  }

  /**
   * Re-assigns a step to a caller-supplied policy-checked route/engine,
   * increments `escalations`, and marks it `pending` if failed, paused, or
   * cancelled. Never invoked automatically from untrusted worker output.
   */
  public async escalateStep(
    runId: string,
    stepId: string,
    route: OrchestratorRouteRefV1,
    engine?: string,
  ): Promise<ParallelRunStateV1> {
    const normalizedRoute = normalizeRouteRef(route);
    const normalizedEngine =
      engine !== undefined ? normalizeEngine(engine) : undefined;
    const applyEscalation = (
      current: ParallelRunStateV1,
    ): ParallelRunStateV1 => {
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      if (step.status === "running" || step.status === "completed") {
        throw new Error(
          `Cannot escalate step "${stepId}" while status is "${step.status}".`,
        );
      }
      const nextStep: ParallelStepStateV1 = {
        ...step,
        route: normalizedRoute,
        ...(normalizedEngine !== undefined ? { engine: normalizedEngine } : {}),
        escalations: (step.escalations ?? 0) + 1,
        status: "pending",
        lastError: undefined,
        pausedReason: undefined,
        health: undefined,
        progressNote: undefined,
        finishedAt: undefined,
        handoffNotes: undefined,
      };
      return this.#mapStep(current, stepId, () => nextStep);
    };

    const active = this.#active.get(runId);
    if (active?.getState && active.updateState) {
      const updated = await active.updateState(applyEscalation);
      active.wake?.();
      return updated;
    }
    return await this.#updateInactiveRun(runId, applyEscalation);
  }

  /**
   * Dynamic task redistribution hook allowing a caller or scheduler to update
   * a pending, paused, or failed step's route, engine, or workerRole before
   * dispatch without altering writable paths, verification rules, or budgets.
   */
  public async reassignStep(
    runId: string,
    stepId: string,
    patch: ParallelStepReassignPatchV1,
  ): Promise<ParallelRunStateV1> {
    if (!patch || typeof patch !== "object") {
      throw new TypeError("patch must be an object.");
    }
    const normalizedRoute =
      patch.route !== undefined ? normalizeRouteRef(patch.route) : undefined;
    const normalizedEngine =
      patch.engine !== undefined ? normalizeEngine(patch.engine) : undefined;
    let normalizedRole: OrchestrationWorkerRoleV1 | undefined;
    if (patch.workerRole !== undefined) {
      if (!VALID_WORKER_ROLES.has(patch.workerRole)) {
        throw new TypeError(
          `Unsupported workerRole "${String(patch.workerRole)}".`,
        );
      }
      normalizedRole = patch.workerRole;
    }

    const applyPatch = (current: ParallelRunStateV1): ParallelRunStateV1 => {
      this.#assertMutableRun(current, stepId);
      const step = this.#requireStep(current, stepId);
      if (
        step.status !== "pending" &&
        step.status !== "paused" &&
        step.status !== "failed"
      ) {
        throw new Error(
          `Cannot reassign step "${stepId}" from status "${step.status}".`,
        );
      }
      return this.#mapStep(current, stepId, (entry) => ({
        ...entry,
        ...(normalizedRoute !== undefined ? { route: normalizedRoute } : {}),
        ...(normalizedEngine !== undefined ? { engine: normalizedEngine } : {}),
        ...(normalizedRole !== undefined ? { workerRole: normalizedRole } : {}),
      }));
    };

    const active = this.#active.get(runId);
    if (active?.getState && active.updateState) {
      const updated = await active.updateState(applyPatch);
      active.wake?.();
      return updated;
    }
    return await this.#updateInactiveRun(runId, applyPatch);
  }

  #assertMutableRun(state: ParallelRunStateV1, stepId: string): void {
    if (NON_MUTABLE_RUN_STATUSES.has(state.status)) {
      throw new Error(
        `Cannot modify step "${stepId}" because campaign "${state.runId}" is "${state.status}".`,
      );
    }
  }

  #requireStep(state: ParallelRunStateV1, stepId: string): ParallelStepStateV1 {
    const step = state.steps.find((entry) => entry.id === stepId);
    if (!step) throw new ParallelStepNotFoundError(state.runId, stepId);
    return step;
  }

  #mapStep(
    state: ParallelRunStateV1,
    stepId: string,
    updater: (step: ParallelStepStateV1) => ParallelStepStateV1,
  ): ParallelRunStateV1 {
    return {
      ...state,
      steps: state.steps.map((entry) =>
        entry.id === stepId ? updater(entry) : entry,
      ),
      updatedAt: this.#now(),
    };
  }

  #resolveMaxRetries(override: number | undefined): number {
    if (override !== undefined) {
      return assertNonNegativeInteger(override, "maxRetries");
    }
    return this.#deps.maxStepRetries ?? 0;
  }

  #heartbeatPersistIntervalMs(): number {
    return (
      this.#deps.heartbeatPersistIntervalMs ??
      DEFAULT_HEARTBEAT_PERSIST_INTERVAL_MS
    );
  }

  #assertRetryEligible(
    step: ParallelStepStateV1,
    maxRetries: number,
    state: ParallelRunStateV1,
    activeBudget: BudgetReservationLedgerV1 | undefined,
  ): void {
    if (step.status !== "failed" && step.status !== "cancelled") {
      throw new Error(
        `Cannot retry step "${step.id}" from status "${step.status}". Only failed or cancelled steps can be retried.`,
      );
    }
    const retriesUsed = Math.max(0, step.attempts - 1);
    if (step.attempts >= 1 && retriesUsed >= maxRetries) {
      throw new Error(
        `Step "${step.id}" has reached its maximum retry limit (${maxRetries}).`,
      );
    }
    const estimate = this.#deps.estimateStepSpendUsd?.(step);
    const isUnlimited = activeBudget
      ? activeBudget.unbounded
      : state.unlimitedBudget === true;
    const maxSpendUsd = activeBudget
      ? activeBudget.maxSpendUsd
      : state.maxSpendUsd;
    const committedSpentUsd = activeBudget
      ? activeBudget.spentUsd
      : state.spentUsd + state.reservedSpendUsd;
    if (estimate === null) return;
    if (estimate !== undefined) {
      assertNonNegativeFinite(estimate, `step "${step.id}" estimate`);
      if (estimate > 0) {
        if (
          !isUnlimited &&
          toMicroUsd(committedSpentUsd) + toMicroUsd(estimate) >
            toMicroUsd(maxSpendUsd)
        ) {
          throw new Error(
            `Cannot retry step "${step.id}": remaining campaign budget is insufficient.`,
          );
        }
        return;
      }
    }
    const stepProviderId =
      step.route?.providerId ?? state.owner?.workerRoute?.providerId;
    if (!this.#isUnknownPriceAllowed(stepProviderId)) {
      throw new UnknownModelPricingError(
        `Cannot retry step "${step.id}" without a known price or authorised budget for unknown pricing.`,
      );
    }
    if (
      !isUnlimited &&
      toMicroUsd(committedSpentUsd) >= toMicroUsd(maxSpendUsd)
    ) {
      throw new Error(
        `Cannot retry step "${step.id}": remaining campaign budget is insufficient.`,
      );
    }
  }

  async #updateInactiveRun(
    runId: string,
    updater: (state: ParallelRunStateV1) => ParallelRunStateV1,
  ): Promise<ParallelRunStateV1> {
    const next = this.#inactiveUpdateQueue.then(async () => {
      const existing = await this.#store.get(runId);
      if (!existing) throw new ParallelRunNotFoundError(runId);
      const updated = updater(existing);
      if (updated !== existing) {
        await this.#persist(updated);
      }
      return updated;
    });
    this.#inactiveUpdateQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #persist(state: ParallelRunStateV1): Promise<void> {
    await this.#store.save(state);
    try {
      this.#deps.onStateUpdated?.(state);
    } catch {
      // An activity observer cannot interrupt campaign execution.
    }
  }

  #controlState(
    control: ActiveRunControl,
    external?: AbortSignal,
  ):
    | { readonly status: "paused" | "cancelled"; readonly reason: string }
    | undefined {
    if (control.action === "pause") {
      return { status: "paused", reason: control.reason ?? "Paused by owner." };
    }
    if (control.action === "stop" || external?.aborted) {
      return {
        status: "cancelled",
        reason: control.reason ?? "Stopped by owner.",
      };
    }
    return undefined;
  }

  #readySteps(
    state: ParallelRunStateV1,
    inFlight: ReadonlyMap<string, Promise<void>>,
  ): readonly ParallelStepStateV1[] {
    const completed = new Set(
      state.steps
        .filter((step) => step.status === "completed")
        .map((step) => step.id),
    );
    return state.steps.filter(
      (step) =>
        step.status === "pending" &&
        !inFlight.has(step.id) &&
        step.dependencies.every((dependency) => completed.has(dependency)),
    );
  }

  #selectStepsToLaunch(
    ready: readonly ParallelStepStateV1[],
    running: readonly ParallelStepStateV1[],
    capacity: number,
  ): readonly ParallelStepStateV1[] {
    if (capacity <= 0 || ready.length === 0) return [];
    const nonOverlapping = ready.filter(
      (candidate) =>
        !running.some((active) => stepsOverlapTargetFiles(candidate, active)),
    );
    if (nonOverlapping.length === 0) return [];
    const candidates = this.#deps.selectNextSteps
      ? this.#deps.selectNextSteps(nonOverlapping, {
          running,
          availableSlots: capacity,
        })
      : nonOverlapping;
    if (!Array.isArray(candidates) || candidates.length === 0) return [];
    const readyById = new Map(nonOverlapping.map((step) => [step.id, step]));
    const selected: ParallelStepStateV1[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (selected.length >= capacity) break;
      if (!candidate || typeof candidate.id !== "string") continue;
      if (seen.has(candidate.id)) continue;
      const authoritative = readyById.get(candidate.id);
      if (!authoritative) continue;
      if (
        selected.some((picked) =>
          stepsOverlapTargetFiles(authoritative, picked),
        )
      ) {
        continue;
      }
      seen.add(candidate.id);
      selected.push(authoritative);
    }
    return selected;
  }

  async #execute(
    initialState: ParallelRunStateV1,
    control: ActiveRunControl,
    budget: BudgetReservationLedgerV1,
    startMs: number,
    external?: AbortSignal,
  ): Promise<ParallelRunStateV1> {
    const inFlight = new Map<string, Promise<void>>();
    let workerFailure: { readonly error: unknown } | undefined;
    const elapsedNow = (): number =>
      initialState.elapsedMs + Math.max(0, this.#nowMs() - startMs);
    const signal = external
      ? AbortSignal.any([control.abortController.signal, external])
      : control.abortController.signal;

    // `state` is the authoritative in-memory copy. All transitions mutate it
    // synchronously (JS is single-threaded), so concurrent workers cannot
    // interleave partial updates. The store is only a durability projection.
    let state = initialState;

    let wakePending = false;
    let wakeResolve: (() => void) | undefined;
    let wakePromise = new Promise<void>((resolve) => {
      wakeResolve = resolve;
    });
    const triggerWake = (): void => {
      wakePending = true;
      const resolve = wakeResolve;
      wakePromise = new Promise<void>((nextResolve) => {
        wakeResolve = nextResolve;
      });
      resolve?.();
    };
    const waitForChange = async (): Promise<void> => {
      if (wakePending) return;
      await Promise.race([...inFlight.values(), wakePromise]);
    };

    control.getState = () => state;
    control.updateState = async (updater) => {
      const updated = updater(state);
      state = updated;
      await this.#persist(state);
      return state;
    };
    control.wake = triggerWake;

    const markRunning = (step: ParallelStepStateV1): void => {
      const nowIso = this.#now();
      state = {
        ...state,
        steps: state.steps.map((entry) =>
          entry.id === step.id
            ? {
                ...entry,
                status: "running",
                attempts: entry.attempts + 1,
                startedAt: nowIso,
                lastHeartbeatAt: nowIso,
                health: "healthy",
                progressNote: undefined,
                pausedReason: undefined,
                finishedAt: undefined,
                lastError: undefined,
                handoffNotes: undefined,
              }
            : entry,
        ),
        spentUsd: budget.spentUsd,
        reservedSpendUsd: budget.reservedSpendUsd,
        updatedAt: nowIso,
      };
    };

    const settle = async (
      step: ParallelStepStateV1,
      intentId: string,
      reservation: number,
      result: ParallelStepExecutionResultV1,
      outcome: {
        readonly stepControl: ActiveStepControl;
        readonly stalled: boolean;
        readonly campaignCancelled: boolean;
        readonly worktreePath?: string;
      },
    ): Promise<void> => {
      budget.settle(intentId, result.spentUsd ?? reservation);
      const nowIso = this.#now();
      const handoffNotes = sanitizeHandoffNotes(
        step.id,
        result.handoffNotes,
        nowIso,
      );
      const stepAction = outcome.stepControl.action;
      let nextStatus: ParallelStepStatusV1;
      let health: ParallelStepHealthV1 | undefined;
      let pausedReason: string | undefined;
      let lastError: string | undefined;
      let finishedAt: string | undefined;
      if (stepAction === "pause") {
        nextStatus = "paused";
        pausedReason = outcome.stepControl.reason ?? "Paused by owner.";
        health = undefined;
        lastError = undefined;
        finishedAt = undefined;
      } else if (stepAction === "cancel") {
        nextStatus = "cancelled";
        pausedReason = undefined;
        health = undefined;
        lastError = outcome.stepControl.reason ?? "Cancelled by owner.";
        finishedAt = nowIso;
      } else if (result.passed) {
        nextStatus = "completed";
        pausedReason = undefined;
        health = "healthy";
        lastError = undefined;
        finishedAt = nowIso;
      } else {
        nextStatus = "failed";
        pausedReason = undefined;
        health = outcome.stalled ? "stalled" : undefined;
        lastError =
          result.errorMessage ??
          (outcome.campaignCancelled ? "Cancelled." : "Step failed.");
        finishedAt = nowIso;
      }

      state = {
        ...state,
        spentUsd: budget.spentUsd,
        reservedSpendUsd: budget.reservedSpendUsd,
        steps: state.steps.map((entry) =>
          entry.id === step.id
            ? {
                ...entry,
                status: nextStatus,
                health,
                pausedReason,
                finishedAt,
                lastError,
                ...(outcome.worktreePath
                  ? { worktreePath: outcome.worktreePath }
                  : {}),
                ...(result.commitSha ? { commitSha: result.commitSha } : {}),
                ...(result.executedRoute
                  ? { route: { ...result.executedRoute } }
                  : {}),
                ...(handoffNotes ? { handoffNotes } : {}),
                ...(nextStatus === "completed"
                  ? {
                      verificationSummary: result.verificationSummary,
                      ...(result.workerSummary
                        ? { workerSummary: result.workerSummary }
                        : {}),
                    }
                  : {}),
              }
            : entry,
        ),
        updatedAt: nowIso,
      };
      await this.#persist(state);
    };

    const runWorker = async (
      step: ParallelStepStateV1,
      intentId: string,
      reservation: number,
      stepControl: ActiveStepControl,
    ): Promise<void> => {
      let settled = false;
      let enteredRunStep = false;
      let guard: ModelRequestSpendGuardV1 | undefined;
      let degradedTimer: ReturnType<typeof setTimeout> | undefined;
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      let heartbeatPersistTimer: ReturnType<typeof setTimeout> | undefined;
      const clearTimers = (): void => {
        clearTimeout(degradedTimer);
        clearTimeout(stallTimer);
        clearTimeout(heartbeatPersistTimer);
        degradedTimer = undefined;
        stallTimer = undefined;
        heartbeatPersistTimer = undefined;
      };
      const stepSignal = AbortSignal.any([
        signal,
        stepControl.abortController.signal,
      ]);
      const stepContextKey = `${state.runId}:${step.id}`;

      try {
        await this.#persist(state);
        if (stepSignal.aborted) {
          settled = true;
          await settle(
            step,
            intentId,
            0,
            { passed: false, spentUsd: 0 },
            {
              stepControl,
              stalled: false,
              campaignCancelled: signal.aborted,
            },
          );
          return;
        }

        const worktree = await this.#stepContext.run(stepContextKey, () =>
          this.#deps
            .prepareWorktree(
              {
                runId: state.runId,
                stepId: step.id,
                attempt: step.attempts + 1,
                baseBranch: state.baseBranch,
              },
              stepSignal,
            )
            .catch(() => undefined),
        );
        if (!worktree || stepSignal.aborted) {
          settled = true;
          await settle(
            step,
            intentId,
            0,
            {
              passed: false,
              spentUsd: 0,
              ...(!stepSignal.aborted
                ? { errorMessage: "Could not prepare an isolated worktree." }
                : {}),
            },
            {
              stepControl,
              stalled: false,
              campaignCancelled: signal.aborted,
              ...(worktree ? { worktreePath: worktree.worktreePath } : {}),
            },
          );
          return;
        }
        state = {
          ...state,
          steps: state.steps.map((entry) =>
            entry.id === step.id
              ? { ...entry, worktreePath: worktree.worktreePath }
              : entry,
          ),
          updatedAt: this.#now(),
        };
        await this.#persist(state);
        if (stepSignal.aborted) {
          settled = true;
          await settle(
            step,
            intentId,
            0,
            { passed: false, spentUsd: 0 },
            {
              stepControl,
              stalled: false,
              campaignCancelled: signal.aborted,
              worktreePath: worktree.worktreePath,
            },
          );
          return;
        }

        const completedDependencies = state.steps
          .filter(
            (entry) =>
              entry.status === "completed" &&
              step.dependencies.includes(entry.id),
          )
          .map((entry) => ({
            id: entry.id,
            title: entry.title,
            ...(entry.workerSummary
              ? { workerSummary: entry.workerSummary }
              : {}),
            ...(entry.commitSha !== undefined
              ? { commitSha: entry.commitSha }
              : {}),
            ...(entry.handoffNotes && entry.handoffNotes.length > 0
              ? { handoffNotes: entry.handoffNotes }
              : {}),
          }));
        guard = this.#guard(
          reservation,
          step.route?.providerId ?? state.owner?.workerRoute?.providerId,
          budget.unbounded
            ? undefined
            : (neededAdditionalUsd) => {
                const available = budget.remainingSpendUsd;
                if (available <= 0) return 0;
                const grant = Math.min(
                  available,
                  Math.max(neededAdditionalUsd, 0.1),
                );
                return budget.expandReservation(intentId, grant) ? grant : 0;
              },
          budget.unbounded,
        );
        const stall = new AbortController();
        const workerSignal = AbortSignal.any([stepSignal, stall.signal]);
        let lastHeartbeatPersistMs: number | undefined;

        const armHealthTimers = (): void => {
          clearTimeout(degradedTimer);
          clearTimeout(stallTimer);
          degradedTimer = undefined;
          stallTimer = undefined;
          const timeoutMs = this.#deps.stepStallTimeoutMs;
          if (
            timeoutMs === undefined ||
            !Number.isFinite(timeoutMs) ||
            timeoutMs <= 0
          ) {
            return;
          }
          const degradedMs = Math.max(1, Math.floor(timeoutMs * 0.5));
          degradedTimer = setTimeout(() => {
            if (workerSignal.aborted) return;
            const currentStep = state.steps.find((e) => e.id === step.id);
            if (currentStep?.status !== "running") return;
            const nowIso = this.#now();
            state = {
              ...state,
              steps: state.steps.map((entry) =>
                entry.id === step.id ? { ...entry, health: "degraded" } : entry,
              ),
              updatedAt: nowIso,
            };
            void this.#persist(state).catch(() => undefined);
          }, degradedMs);
          stallTimer = setTimeout(() => {
            if (workerSignal.aborted) return;
            const currentStep = state.steps.find((e) => e.id === step.id);
            if (currentStep?.status === "running") {
              const nowIso = this.#now();
              state = {
                ...state,
                steps: state.steps.map((entry) =>
                  entry.id === step.id
                    ? { ...entry, health: "stalled" }
                    : entry,
                ),
                updatedAt: nowIso,
              };
            }
            stall.abort();
          }, timeoutMs);
        };

        const heartbeat = (note?: string): void => {
          if (workerSignal.aborted) return;
          const currentStep = state.steps.find((e) => e.id === step.id);
          if (currentStep?.status !== "running") return;
          const sanitizedNote = sanitizeProgressNote(note);
          const wasDegraded = currentStep.health === "degraded";
          const nowIso = this.#now();
          state = {
            ...state,
            steps: state.steps.map((entry) =>
              entry.id === step.id
                ? {
                    ...entry,
                    lastHeartbeatAt: nowIso,
                    health: "healthy",
                    ...(sanitizedNote !== undefined
                      ? { progressNote: sanitizedNote }
                      : {}),
                  }
                : entry,
            ),
            updatedAt: nowIso,
          };
          armHealthTimers();

          const nowMs = this.#nowMs();
          const intervalMs = this.#heartbeatPersistIntervalMs();
          if (
            wasDegraded ||
            lastHeartbeatPersistMs === undefined ||
            nowMs - lastHeartbeatPersistMs >= intervalMs
          ) {
            clearTimeout(heartbeatPersistTimer);
            heartbeatPersistTimer = undefined;
            lastHeartbeatPersistMs = nowMs;
            void this.#persist(state).catch(() => undefined);
          } else if (!heartbeatPersistTimer) {
            const delayMs = Math.max(
              1,
              intervalMs - (nowMs - lastHeartbeatPersistMs),
            );
            heartbeatPersistTimer = setTimeout(() => {
              heartbeatPersistTimer = undefined;
              if (workerSignal.aborted) return;
              const liveStep = state.steps.find((e) => e.id === step.id);
              if (liveStep?.status !== "running") return;
              lastHeartbeatPersistMs = this.#nowMs();
              void this.#persist(state).catch(() => undefined);
            }, delayMs);
          }
        };

        // Initialize health timers before invoking the worker without consuming
        // the leading heartbeat throttle slot.
        state = {
          ...state,
          steps: state.steps.map((entry) =>
            entry.id === step.id
              ? { ...entry, lastHeartbeatAt: this.#now(), health: "healthy" }
              : entry,
          ),
        };
        armHealthTimers();

        let result: ParallelStepExecutionResultV1;
        try {
          stepSignal.throwIfAborted();
          enteredRunStep = true;
          result = await this.#stepContext.run(stepContextKey, () =>
            this.#deps.runStep(
              {
                runId: state.runId,
                goal: state.goal,
                step: {
                  ...step,
                  status: "running",
                  worktreePath: worktree.worktreePath,
                },
                worktree,
                completedDependencies,
                spendGuard: guard!,
                heartbeat,
              },
              workerSignal,
            ),
          );
        } catch (error: unknown) {
          result = {
            passed: false,
            errorMessage:
              error instanceof Error ? error.message : String(error),
          };
        } finally {
          clearTimers();
        }
        settled = true;
        const settledSpendUsd =
          result.spentUsd ??
          (guard.requestCount > 0
            ? guard.spentUsd + guard.reservedUsd
            : reservation);
        let effectiveResult = result;
        if (
          effectiveResult.passed &&
          !workerSignal.aborted &&
          step.readOnly !== true &&
          step.requiredFiles &&
          step.requiredFiles.length > 0
        ) {
          const missing = findMissingRequiredFiles(
            step.requiredFiles,
            effectiveResult.changedFiles ?? [],
          );
          if (missing.length > 0) {
            effectiveResult = {
              ...effectiveResult,
              passed: false,
              errorMessage: `Step "${step.id}" did not touch required file(s): ${missing.join(", ")}.`,
            };
          }
        }
        await settle(
          step,
          intentId,
          reservation,
          {
            ...effectiveResult,
            passed: effectiveResult.passed && !workerSignal.aborted,
            ...(stall.signal.aborted
              ? {
                  errorMessage:
                    "The worker stopped reporting progress and was cancelled.",
                }
              : {}),
            spentUsd: settledSpendUsd,
          },
          {
            stepControl,
            stalled: stall.signal.aborted,
            campaignCancelled: signal.aborted,
            worktreePath: worktree.worktreePath,
          },
        );
      } finally {
        clearTimers();
        if (!settled) {
          const fallbackSpend =
            guard && guard.requestCount > 0
              ? guard.spentUsd + guard.reservedUsd
              : enteredRunStep
                ? reservation
                : 0;
          try {
            budget.settle(intentId, fallbackSpend);
          } catch {
            budget.release(intentId);
          }
        }
      }
    };

    try {
      while (true) {
        wakePending = false;
        if (workerFailure) throw workerFailure.error;
        const ctrl = this.#controlState(control, external);
        if (ctrl) {
          await Promise.allSettled(inFlight.values());
          const stopped = {
            ...state,
            status: ctrl.status,
            pausedReason: ctrl.reason,
            elapsedMs: elapsedNow(),
            updatedAt: this.#now(),
          } satisfies ParallelRunStateV1;
          await this.#persist(stopped);
          return stopped;
        }

        const running = state.steps.filter((step) => step.status === "running");
        const ready = this.#readySteps(state, inFlight);
        const probedLimit = this.#deps.resourceLimit?.();
        const effectiveLimit = Math.max(
          1,
          Math.min(
            state.maxConcurrency,
            typeof probedLimit === "number" && Number.isFinite(probedLimit)
              ? Math.floor(probedLimit)
              : state.maxConcurrency,
          ),
        );

        if (ready.length === 0 && running.length === 0) {
          if (state.steps.every((step) => step.status === "completed")) {
            return await this.#integrate(
              state,
              control,
              budget,
              startMs,
              external,
            );
          }
          const pausedSteps = state.steps.filter(
            (step) => step.status === "paused",
          );
          if (pausedSteps.length > 0) {
            const failed = state.steps.find((step) => step.status === "failed");
            const pausedReason =
              pausedSteps.length === 1
                ? (pausedSteps[0]?.pausedReason ?? "Paused by owner.")
                : `Waiting on ${pausedSteps.length} paused steps.`;
            const pausedState = {
              ...state,
              status: "paused",
              pausedReason,
              ...(failed?.lastError ? { lastError: failed.lastError } : {}),
              elapsedMs: elapsedNow(),
              updatedAt: this.#now(),
            } satisfies ParallelRunStateV1;
            await this.#persist(pausedState);
            return pausedState;
          }
          const failed = state.steps.find((step) => step.status === "failed");
          const cancelled = state.steps.find(
            (step) => step.status === "cancelled",
          );
          const failedState = {
            ...state,
            status: "failed",
            lastError:
              failed?.lastError ??
              cancelled?.lastError ??
              "No runnable steps remain but the campaign did not complete.",
            elapsedMs: elapsedNow(),
            updatedAt: this.#now(),
          } satisfies ParallelRunStateV1;
          await this.#persist(failedState);
          return failedState;
        }

        if (running.length >= effectiveLimit || ready.length === 0) {
          if (inFlight.size === 0) {
            const stuck = {
              ...state,
              status: "failed",
              lastError: "Workers reported running but no work is in flight.",
              elapsedMs: elapsedNow(),
              updatedAt: this.#now(),
            } satisfies ParallelRunStateV1;
            await this.#persist(stuck);
            return stuck;
          }
          await waitForChange();
          continue;
        }

        const capacity = effectiveLimit - running.length;
        const toLaunch = this.#selectStepsToLaunch(ready, running, capacity);
        if (toLaunch.length === 0) {
          if (inFlight.size > 0) {
            await waitForChange();
            continue;
          }
          let describedReason: string | undefined;
          try {
            describedReason = this.#deps
              .describeUnschedulable?.(ready, {
                running,
                availableSlots: capacity,
              })
              ?.trim();
          } catch {
            describedReason = undefined;
          }
          const unschedulable = {
            ...state,
            status: "failed",
            lastError:
              describedReason && describedReason.length > 0
                ? describedReason
                : "No ready steps were eligible for scheduling.",
            elapsedMs: elapsedNow(),
            updatedAt: this.#now(),
          } satisfies ParallelRunStateV1;
          await this.#persist(unschedulable);
          return unschedulable;
        }
        let deferred = false;
        let launchedAny = false;
        for (const step of toLaunch) {
          if (signal.aborted) break;
          // Re-check latest status in case a per-step control changed it mid-loop.
          const latestStep = state.steps.find((entry) => entry.id === step.id);
          if (!latestStep || latestStep.status !== "pending") continue;
          const stepProviderId =
            latestStep.route?.providerId ??
            state.owner?.workerRoute?.providerId;
          let reservation: number;
          try {
            reservation = this.#resolveReservation(
              `step "${latestStep.id}"`,
              this.#deps.estimateStepSpendUsd?.(latestStep),
              budget,
              stepProviderId,
            );
          } catch (error: unknown) {
            if (
              !(error instanceof UnknownModelPricingError) &&
              this.#isUnknownPriceAllowed(stepProviderId) &&
              budget.reservedSpendUsd > 0
            ) {
              deferred = true;
              continue;
            }
            state = {
              ...state,
              steps: state.steps.map((entry) =>
                entry.id === latestStep.id
                  ? {
                      ...entry,
                      status: "failed",
                      lastError:
                        error instanceof Error ? error.message : String(error),
                    }
                  : entry,
              ),
              updatedAt: this.#now(),
            };
            await this.#persist(state);
            continue;
          }
          const intentId = `parallel-${state.runId}-${latestStep.id}-${latestStep.attempts + 1}`;
          const reserveResult = budget.reserve(intentId, reservation);
          if (!reserveResult.ok) {
            if (budget.reservedSpendUsd > 0) {
              deferred = true;
              continue;
            }
            state = {
              ...state,
              steps: state.steps.map((entry) =>
                entry.id === latestStep.id
                  ? {
                      ...entry,
                      status: "failed",
                      lastError: reserveResult.reason,
                    }
                  : entry,
              ),
              updatedAt: this.#now(),
            };
            await this.#persist(state);
            continue;
          }

          let resolveStepDone!: () => void;
          const stepDone = new Promise<void>((resolve) => {
            resolveStepDone = resolve;
          });
          const stepControl: ActiveStepControl = {
            abortController: new AbortController(),
            done: stepDone,
          };
          control.stepControls.set(latestStep.id, stepControl);
          markRunning(latestStep);
          launchedAny = true;
          const promise = runWorker(
            latestStep,
            intentId,
            reservation,
            stepControl,
          )
            .catch((error: unknown) => {
              workerFailure ??= { error };
            })
            .finally(() => {
              if (control.stepControls.get(latestStep.id) === stepControl) {
                control.stepControls.delete(latestStep.id);
              }
              inFlight.delete(latestStep.id);
              resolveStepDone();
              triggerWake();
            });
          inFlight.set(latestStep.id, promise);
        }
        if (deferred && !launchedAny && inFlight.size > 0) {
          await waitForChange();
        }
      }
    } finally {
      control.getState = undefined;
      control.updateState = undefined;
      control.wake = undefined;
      if (inFlight.size > 0) {
        control.abortController.abort();
        await Promise.allSettled(inFlight.values());
      }
    }
  }

  async #integrate(
    state: ParallelRunStateV1,
    control: ActiveRunControl,
    budget: BudgetReservationLedgerV1,
    startMs: number,
    external?: AbortSignal,
  ): Promise<ParallelRunStateV1> {
    const elapsedNow = (): number =>
      state.elapsedMs + Math.max(0, this.#nowMs() - startMs);
    const ctrl = this.#controlState(control, external);
    if (ctrl) {
      const stopped = {
        ...state,
        status: ctrl.status,
        pausedReason: ctrl.reason,
        elapsedMs: elapsedNow(),
        updatedAt: this.#now(),
      } satisfies ParallelRunStateV1;
      await this.#persist(stopped);
      return stopped;
    }

    const signal = external
      ? AbortSignal.any([control.abortController.signal, external])
      : control.abortController.signal;
    const integrationProviderId =
      state.owner?.reviewerRoute?.providerId ??
      state.owner?.architectRoute?.providerId;
    const estimate = this.#resolveReservation(
      "integration",
      this.#deps.estimateIntegrationSpendUsd,
      budget,
      integrationProviderId,
    );
    const integrationIntentId = `parallel-integration-${state.runId}`;
    const reservation = budget.reserve(integrationIntentId, estimate);
    if (!reservation.ok) {
      const budgetReached = {
        ...state,
        status: "budget_reached",
        pausedReason: reservation.reason,
        elapsedMs: elapsedNow(),
        updatedAt: this.#now(),
      } satisfies ParallelRunStateV1;
      await this.#persist(budgetReached);
      return budgetReached;
    }

    await this.#persist({
      ...state,
      reservedSpendUsd: budget.reservedSpendUsd,
    });
    const guard = this.#guard(
      estimate,
      integrationProviderId,
      undefined,
      budget.unbounded,
    );
    const allRequiredFiles =
      mergeRequiredFiles(
        state.requiredFiles,
        ...state.steps
          .filter((step) => step.readOnly !== true)
          .map((step) => step.requiredFiles),
      ) ?? [];
    let integration: ParallelIntegrationResultV1;
    try {
      integration = await this.#deps.integrate(
        {
          runId: state.runId,
          goal: state.goal,
          steps: state.steps,
          ...(state.requiredFiles !== undefined
            ? { requiredFiles: [...state.requiredFiles] }
            : {}),
          spendGuard: guard,
        },
        signal,
      );
      if (
        !integration.passed &&
        integration.conflictingFiles &&
        integration.conflictingFiles.length > 0 &&
        integration.worktree?.worktreePath &&
        this.#deps.resolveMergeConflict &&
        !signal.aborted
      ) {
        const conflictStepId =
          state.steps.find((step) => step.status === "completed")?.id ??
          state.runId;
        const resolution = await this.#deps.resolveMergeConflict(
          {
            conflictingFiles: integration.conflictingFiles,
            integrationWorktreePath: integration.worktree.worktreePath,
            stepId: conflictStepId,
          },
          signal,
        );
        if (resolution.resolved) {
          integration = await this.#deps.integrate(
            {
              runId: state.runId,
              goal: state.goal,
              steps: state.steps,
              ...(state.requiredFiles !== undefined
                ? { requiredFiles: [...state.requiredFiles] }
                : {}),
              spendGuard: guard,
            },
            signal,
          );
        }
      }
    } catch (error: unknown) {
      integration = {
        passed: false,
        summary: error instanceof Error ? error.message : String(error),
        checks: [],
      };
    }
    if (integration.passed && allRequiredFiles.length > 0) {
      const missing =
        integration.changesPresent === false
          ? allRequiredFiles
          : findMissingRequiredFiles(
              allRequiredFiles,
              integration.changedFiles ?? [],
            );
      if (missing.length > 0) {
        integration = {
          ...integration,
          passed: false,
          summary: `Integration failed: required file(s) were not touched: ${missing.join(", ")}.`,
        };
      }
    }
    budget.settle(
      integrationIntentId,
      integration.spentUsd ??
        (guard.requestCount > 0
          ? guard.spentUsd + guard.reservedUsd
          : estimate),
    );

    const stopped = this.#controlState(control, external);
    const overBudget =
      !budget.unbounded && budget.spentUsd > budget.maxSpendUsd;
    if (!integration.passed || stopped || overBudget) {
      const failedIntegration = {
        ...state,
        status: stopped?.status ?? (overBudget ? "budget_reached" : "failed"),
        ...(stopped ? { pausedReason: stopped.reason } : {}),
        lastError: overBudget
          ? "The campaign exceeded its budget before merge approval."
          : integration.summary,
        spentUsd: budget.spentUsd,
        reservedSpendUsd: budget.reservedSpendUsd,
        elapsedMs: elapsedNow(),
        updatedAt: this.#now(),
      } satisfies ParallelRunStateV1;
      await this.#persist(failedIntegration);
      return failedIntegration;
    }

    const ready: ParallelRunStateV1 = {
      ...state,
      status:
        integration.changesPresent === false
          ? "completed"
          : "awaiting_merge_approval",
      ...(integration.worktree
        ? { integrationWorktree: integration.worktree }
        : {}),
      finalVerification: {
        passed: true,
        summary: integration.summary,
        checks: integration.checks,
        ...(integration.commitSha ? { commitSha: integration.commitSha } : {}),
      },
      spentUsd: budget.spentUsd,
      reservedSpendUsd: budget.reservedSpendUsd,
      elapsedMs: elapsedNow(),
      updatedAt: this.#now(),
    };
    await this.#persist(ready);
    if (integration.changesPresent === false) return ready;
    let approval: MergeApprovalDecisionV1 | undefined;
    let merge: MergeExecuteResultV1 | undefined;
    let mergeStarted = false;
    let mergeError: string | undefined;
    try {
      signal.throwIfAborted();
      approval = await this.#deps.requestMergeApproval(integration, signal);
      signal.throwIfAborted();
      if (approval.approved) {
        await this.#persist({
          ...ready,
          status: "merging",
          updatedAt: this.#now(),
        });
        signal.throwIfAborted();
        mergeStarted = true;
        merge = await this.#deps.executeMerge(integration, approval, signal);
      }
    } catch (error: unknown) {
      mergeError = error instanceof Error ? error.message : String(error);
    }
    const interrupted = this.#controlState(control, external);
    const status = merge
      ? "completed"
      : mergeStarted
        ? "needs_reconciliation"
        : (interrupted?.status ?? ready.status);
    const completed: ParallelRunStateV1 = {
      ...ready,
      status,
      ...(interrupted && !merge ? { pausedReason: interrupted.reason } : {}),
      ...(merge ? { mergeCommitSha: merge.mergeCommitSha } : {}),
      ...((mergeError ?? approval?.reason)
        ? { lastError: mergeError ?? approval?.reason }
        : {}),
      updatedAt: this.#now(),
    };
    await this.#persist(completed);
    return completed;
  }

  #isUnknownPriceAllowed(providerId?: string): boolean {
    return isUnknownPricedRouteAllowed(
      providerId,
      this.#deps.allowUnknownPricedRoutes,
      this.#deps.allowUnknownPricedProviders,
    );
  }

  #guard(
    reservation: number,
    providerId?: string,
    onExpandBudget?: (neededAdditionalUsd: number) => number,
    unbounded?: boolean,
  ): ModelRequestSpendGuardV1 {
    return createModelRequestSpendGuard({
      stageLimitUsd: reservation,
      ...(unbounded ? { unbounded: true } : {}),
      allowUnknownPricing: this.#deps.allowUnknownPricedRoutes === true,
      ...(this.#deps.allowUnknownPricedProviders
        ? {
            allowUnknownPricedProviders: this.#deps.allowUnknownPricedProviders,
          }
        : {}),
      ...(providerId ? { defaultProviderId: providerId } : {}),
      ...(onExpandBudget ? { onExpandBudget } : {}),
    });
  }

  #resolveReservation(
    stage: string,
    estimate: number | null | undefined,
    budget: BudgetReservationLedgerV1,
    providerId?: string,
  ): number {
    if (estimate === null) return 0;
    if (estimate !== undefined) {
      assertNonNegativeFinite(estimate, stage + " estimate");
      if (estimate > 0) return estimate;
    }
    if (!this.#isUnknownPriceAllowed(providerId)) {
      throw new UnknownModelPricingError(
        `Cannot dispatch ${stage} without a known price or authorised budget for unknown pricing.`,
      );
    }
    if (budget.unbounded) {
      return 0;
    }
    if (budget.remainingSpendUsd > 0) {
      return budget.remainingSpendUsd;
    }
    throw new Error(
      `Cannot dispatch ${stage}: remaining campaign budget is exhausted.`,
    );
  }
}
