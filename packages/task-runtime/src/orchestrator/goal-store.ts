import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  assertVerificationCheck,
  isPlainRecord,
  normalizeRequiredFilePath,
} from "./boundary.js";
import { roundUsd } from "./spend-guard.js";
import {
  GOAL_RUN_STATE_V1_SCHEMA_VERSION,
  GOAL_RUN_STATUSES,
  GOAL_STEP_STATUSES,
  VALID_CLASSIFICATIONS,
  type GoalFinalVerificationV1,
  type GoalRunPersistenceAdapterV1,
  type GoalRunStateV1,
  type GoalRunStatusV1,
  type GoalRunStoreStateV1,
  type GoalStepStatusV1,
  type GoalStepV1,
  type OrchestratorRouteRefV1,
  type WorkPackageClassificationV1,
} from "./types.js";

export class GoalRunValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GoalRunValidationError";
  }
}

export class GoalRunNotFoundError extends Error {
  public readonly goalRunId: string;

  public constructor(goalRunId: string) {
    super(`Goal run "${goalRunId}" was not found.`);
    this.name = "GoalRunNotFoundError";
    this.goalRunId = goalRunId;
  }
}

const VALID_GOAL_RUN_STATUSES = new Set<string>(GOAL_RUN_STATUSES);
const VALID_GOAL_STEP_STATUSES = new Set<string>(GOAL_STEP_STATUSES);

function cloneGoalStep(step: GoalStepV1): GoalStepV1 {
  return {
    id: step.id,
    title: step.title,
    description: step.description,
    status: step.status,
    attempts: step.attempts,
    ...(step.commitSha !== undefined ? { commitSha: step.commitSha } : {}),
    ...(step.verificationSummary !== undefined
      ? { verificationSummary: step.verificationSummary }
      : {}),
    ...(step.lastError !== undefined ? { lastError: step.lastError } : {}),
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
    ...(step.readOnly === true ? { readOnly: true } : {}),
    ...(step.dependencies !== undefined
      ? { dependencies: [...step.dependencies] }
      : {}),
  };
}

function cloneGoalRunState(state: GoalRunStateV1): GoalRunStateV1 {
  return {
    ...state,
    ...(state.pendingCheckpoint
      ? { pendingCheckpoint: { ...state.pendingCheckpoint } }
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
    ...(state.architectRoute !== undefined
      ? { architectRoute: { ...state.architectRoute } }
      : {}),
    ...(state.localWorkerRoute !== undefined
      ? { localWorkerRoute: { ...state.localWorkerRoute } }
      : {}),
    ...(state.cloudEscalationRoute !== undefined
      ? { cloudEscalationRoute: { ...state.cloudEscalationRoute } }
      : {}),
    ...(state.localFallbackRoute !== undefined
      ? { localFallbackRoute: { ...state.localFallbackRoute } }
      : {}),
    ...(state.verificationCommands !== undefined
      ? { verificationCommands: [...state.verificationCommands] }
      : {}),
    ...(state.workerWritablePaths !== undefined
      ? { workerWritablePaths: [...state.workerWritablePaths] }
      : {}),
    ...(state.verifierProtectedPaths !== undefined
      ? { verifierProtectedPaths: [...state.verifierProtectedPaths] }
      : {}),
    ...(state.requiredFiles !== undefined
      ? { requiredFiles: [...state.requiredFiles] }
      : {}),
    steps: state.steps.map(cloneGoalStep),
  };
}

function normalizePersistedGoalStep(value: unknown): GoalStepV1 | null {
  if (!isPlainRecord(value)) return null;
  if (
    typeof value["id"] !== "string" ||
    value["id"].trim().length === 0 ||
    typeof value["title"] !== "string" ||
    value["title"].trim().length === 0 ||
    typeof value["description"] !== "string" ||
    typeof value["status"] !== "string" ||
    !VALID_GOAL_STEP_STATUSES.has(value["status"]) ||
    typeof value["attempts"] !== "number" ||
    !Number.isInteger(value["attempts"]) ||
    value["attempts"] < 0
  ) {
    return null;
  }
  const stringList = (raw: unknown): readonly string[] | undefined =>
    Array.isArray(raw) &&
    raw.every((item) => typeof item === "string" && item.trim().length > 0)
      ? [...(raw as readonly string[])]
      : undefined;
  const targetFiles = stringList(value["targetFiles"]);
  const rawRequiredFiles = stringList(value["requiredFiles"]);
  let requiredFiles: readonly string[] | undefined;
  if (rawRequiredFiles) {
    const normalized: string[] = [];
    for (const file of rawRequiredFiles) {
      const cleaned = normalizeRequiredFilePath(file);
      if (!cleaned) return null;
      normalized.push(cleaned);
    }
    requiredFiles = normalized;
  }
  const acceptanceCriteria = stringList(value["acceptanceCriteria"]);
  const verificationCommands = stringList(value["verificationCommands"]);
  const dependencies = stringList(value["dependencies"]);
  if (
    value["readOnly"] === true &&
    requiredFiles !== undefined &&
    requiredFiles.length > 0
  ) {
    return null;
  }
  return {
    id: value["id"].trim(),
    title: value["title"].trim(),
    description: value["description"],
    status: value["status"] as GoalStepStatusV1,
    attempts: value["attempts"],
    ...(typeof value["commitSha"] === "string" && value["commitSha"].trim()
      ? { commitSha: value["commitSha"].trim() }
      : {}),
    ...(typeof value["verificationSummary"] === "string"
      ? { verificationSummary: value["verificationSummary"] }
      : {}),
    ...(typeof value["lastError"] === "string"
      ? { lastError: value["lastError"] }
      : {}),
    ...(targetFiles ? { targetFiles } : {}),
    ...(requiredFiles ? { requiredFiles } : {}),
    ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
    ...(verificationCommands ? { verificationCommands } : {}),
    ...(dependencies ? { dependencies } : {}),
    ...(value["readOnly"] === true ? { readOnly: true } : {}),
  };
}

function normalizePersistedRouteRef(
  value: unknown,
): OrchestratorRouteRefV1 | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (
    typeof value["providerId"] !== "string" ||
    !value["providerId"].trim() ||
    typeof value["modelId"] !== "string" ||
    !value["modelId"].trim()
  ) {
    return undefined;
  }
  return {
    providerId: value["providerId"].trim(),
    modelId: value["modelId"].trim(),
    ...(typeof value["routeId"] === "string" && value["routeId"].trim()
      ? { routeId: value["routeId"].trim() }
      : {}),
    ...(typeof value["label"] === "string" && value["label"].trim()
      ? { label: value["label"].trim() }
      : {}),
  };
}

function normalizePersistedGoalRunState(value: unknown): GoalRunStateV1 | null {
  if (!isPlainRecord(value)) return null;
  if (
    typeof value["goalRunId"] !== "string" ||
    value["goalRunId"].trim().length === 0 ||
    typeof value["goal"] !== "string" ||
    value["goal"].trim().length === 0 ||
    typeof value["workspaceId"] !== "string" ||
    value["workspaceId"].trim().length === 0 ||
    typeof value["baseBranch"] !== "string" ||
    value["baseBranch"].trim().length === 0 ||
    typeof value["baseHeadSha"] !== "string" ||
    typeof value["worktreeBranch"] !== "string" ||
    typeof value["worktreePath"] !== "string" ||
    typeof value["status"] !== "string" ||
    !VALID_GOAL_RUN_STATUSES.has(value["status"]) ||
    !Array.isArray(value["steps"]) ||
    typeof value["currentStepIndex"] !== "number" ||
    !Number.isInteger(value["currentStepIndex"]) ||
    value["currentStepIndex"] < 0 ||
    typeof value["elapsedMs"] !== "number" ||
    !Number.isFinite(value["elapsedMs"]) ||
    value["elapsedMs"] < 0 ||
    typeof value["spentUsd"] !== "number" ||
    !Number.isFinite(value["spentUsd"]) ||
    value["spentUsd"] < 0 ||
    typeof value["maxSpendUsd"] !== "number" ||
    !Number.isFinite(value["maxSpendUsd"]) ||
    value["maxSpendUsd"] < 0 ||
    typeof value["consecutiveFailures"] !== "number" ||
    !Number.isInteger(value["consecutiveFailures"]) ||
    value["consecutiveFailures"] < 0 ||
    typeof value["maxConsecutiveFailures"] !== "number" ||
    !Number.isInteger(value["maxConsecutiveFailures"]) ||
    value["maxConsecutiveFailures"] < 1 ||
    typeof value["createdAt"] !== "string" ||
    typeof value["updatedAt"] !== "string"
  ) {
    return null;
  }
  const steps: GoalStepV1[] = [];
  for (const rawStep of value["steps"]) {
    const normalizedStep = normalizePersistedGoalStep(rawStep);
    if (!normalizedStep) return null;
    steps.push(normalizedStep);
  }
  const stringList = (raw: unknown): readonly string[] | undefined =>
    Array.isArray(raw) &&
    raw.every((item) => typeof item === "string" && item.trim().length > 0)
      ? [...(raw as readonly string[])]
      : undefined;
  const architectRoute = normalizePersistedRouteRef(value["architectRoute"]);
  const localWorkerRoute = normalizePersistedRouteRef(
    value["localWorkerRoute"],
  );
  const cloudEscalationRoute = normalizePersistedRouteRef(
    value["cloudEscalationRoute"],
  );
  const localFallbackRoute = normalizePersistedRouteRef(
    value["localFallbackRoute"],
  );
  const classification =
    typeof value["classification"] === "string" &&
    VALID_CLASSIFICATIONS.has(value["classification"])
      ? (value["classification"] as WorkPackageClassificationV1)
      : undefined;
  const verificationCommands = stringList(value["verificationCommands"]);
  const workerWritablePaths = stringList(value["workerWritablePaths"]);
  const verifierProtectedPaths = stringList(value["verifierProtectedPaths"]);
  const rawCampaignRequiredFiles = stringList(value["requiredFiles"]);
  let campaignRequiredFiles: readonly string[] | undefined;
  if (rawCampaignRequiredFiles) {
    const normalized: string[] = [];
    for (const file of rawCampaignRequiredFiles) {
      const cleaned = normalizeRequiredFilePath(file);
      if (!cleaned) return null;
      normalized.push(cleaned);
    }
    campaignRequiredFiles = normalized;
  }
  const finalVerification = normalizeGoalFinalVerification(
    value["finalVerification"],
  );
  const rawCheckpoint = value["pendingCheckpoint"];
  const pendingCheckpoint =
    isPlainRecord(rawCheckpoint) &&
    typeof rawCheckpoint["stepId"] === "string" &&
    typeof rawCheckpoint["parentSha"] === "string" &&
    typeof rawCheckpoint["treeSha"] === "string" &&
    /^[0-9a-f]{40}$/u.test(rawCheckpoint["parentSha"]) &&
    /^[0-9a-f]{40}$/u.test(rawCheckpoint["treeSha"])
      ? {
          stepId: rawCheckpoint["stepId"],
          parentSha: rawCheckpoint["parentSha"],
          treeSha: rawCheckpoint["treeSha"],
          ...(typeof rawCheckpoint["verificationSummary"] === "string"
            ? { verificationSummary: rawCheckpoint["verificationSummary"] }
            : {}),
        }
      : undefined;
  return {
    schemaVersion: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
    goalRunId: value["goalRunId"].trim(),
    goal: value["goal"],
    workspaceId: value["workspaceId"].trim(),
    baseBranch: value["baseBranch"].trim(),
    baseHeadSha: value["baseHeadSha"],
    worktreeBranch: value["worktreeBranch"],
    worktreePath: value["worktreePath"],
    runUntilComplete: true,
    status: value["status"] as GoalRunStatusV1,
    steps,
    currentStepIndex: Math.min(value["currentStepIndex"], steps.length),
    elapsedMs: value["elapsedMs"],
    spentUsd: roundUsd(value["spentUsd"]),
    maxSpendUsd: roundUsd(value["maxSpendUsd"]),
    ...(value["unlimitedBudget"] === true ? { unlimitedBudget: true } : {}),
    consecutiveFailures: value["consecutiveFailures"],
    maxConsecutiveFailures: value["maxConsecutiveFailures"],
    ...(typeof value["pausedReason"] === "string" &&
    value["pausedReason"].trim()
      ? { pausedReason: value["pausedReason"].trim() }
      : {}),
    createdAt: value["createdAt"],
    updatedAt: value["updatedAt"],
    ...(typeof value["repoPath"] === "string" && value["repoPath"].trim()
      ? { repoPath: value["repoPath"] }
      : {}),
    ...(typeof value["projectId"] === "string" && value["projectId"].trim()
      ? { projectId: value["projectId"].trim() }
      : {}),
    ...(typeof value["conversationId"] === "string" &&
    value["conversationId"].trim()
      ? { conversationId: value["conversationId"].trim() }
      : {}),
    ...(typeof value["taskId"] === "string" && value["taskId"].trim()
      ? { taskId: value["taskId"].trim() }
      : {}),
    ...(typeof value["runId"] === "string" && value["runId"].trim()
      ? { runId: value["runId"].trim() }
      : {}),
    ...(classification ? { classification } : {}),
    ...(verificationCommands ? { verificationCommands } : {}),
    ...(workerWritablePaths ? { workerWritablePaths } : {}),
    ...(verifierProtectedPaths ? { verifierProtectedPaths } : {}),
    ...(campaignRequiredFiles ? { requiredFiles: campaignRequiredFiles } : {}),
    ...(finalVerification ? { finalVerification } : {}),
    ...(pendingCheckpoint ? { pendingCheckpoint } : {}),
    ...(typeof value["allowCloudEscalation"] === "boolean"
      ? { allowCloudEscalation: value["allowCloudEscalation"] }
      : {}),
    ...(typeof value["maxLocalRepairAttempts"] === "number" &&
    Number.isInteger(value["maxLocalRepairAttempts"])
      ? { maxLocalRepairAttempts: value["maxLocalRepairAttempts"] }
      : {}),
    ...(typeof value["maxCloudEscalations"] === "number" &&
    Number.isInteger(value["maxCloudEscalations"])
      ? { maxCloudEscalations: value["maxCloudEscalations"] }
      : {}),
    ...(architectRoute ? { architectRoute } : {}),
    ...(localWorkerRoute ? { localWorkerRoute } : {}),
    ...(cloudEscalationRoute ? { cloudEscalationRoute } : {}),
    ...(localFallbackRoute ? { localFallbackRoute } : {}),
    ...(typeof value["lastError"] === "string" && value["lastError"].trim()
      ? { lastError: value["lastError"] }
      : {}),
  };
}

function normalizeGoalFinalVerification(
  value: unknown,
): GoalFinalVerificationV1 | undefined {
  if (
    !isPlainRecord(value) ||
    typeof value["passed"] !== "boolean" ||
    typeof value["summary"] !== "string" ||
    !Array.isArray(value["checks"])
  )
    return undefined;
  const checks = value["checks"];
  try {
    checks.forEach((check) =>
      assertVerificationCheck(check, "finalVerification.checks"),
    );
  } catch {
    return undefined;
  }
  const changedFiles =
    Array.isArray(value["changedFiles"]) &&
    value["changedFiles"].every(
      (item) => typeof item === "string" && item.trim().length > 0,
    )
      ? [...(value["changedFiles"] as readonly string[])]
      : undefined;
  return {
    passed: value["passed"],
    summary: value["summary"],
    ...(typeof value["commitSha"] === "string"
      ? { commitSha: value["commitSha"] }
      : {}),
    ...(changedFiles ? { changedFiles } : {}),
    checks,
  };
}

export class InMemoryGoalRunPersistenceV1 implements GoalRunPersistenceAdapterV1 {
  #state: GoalRunStoreStateV1 | undefined;

  public constructor(initialState?: GoalRunStoreStateV1) {
    this.#state = initialState
      ? {
          version: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
          runs: initialState.runs.map(cloneGoalRunState),
          ...(initialState.updatedAt !== undefined
            ? { updatedAt: initialState.updatedAt }
            : {}),
        }
      : undefined;
  }

  public load(): GoalRunStoreStateV1 | undefined {
    if (!this.#state) return undefined;
    return {
      version: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
      runs: this.#state.runs.map(cloneGoalRunState),
      ...(this.#state.updatedAt !== undefined
        ? { updatedAt: this.#state.updatedAt }
        : {}),
    };
  }

  public save(state: GoalRunStoreStateV1): void {
    this.#state = {
      version: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
      runs: state.runs.map(cloneGoalRunState),
      ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
    };
  }
}

export class JsonFileGoalRunPersistenceV1 implements GoalRunPersistenceAdapterV1 {
  public constructor(private readonly filePath: string) {}

  public async load(): Promise<GoalRunStoreStateV1 | undefined> {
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
    return JSON.parse(trimmed) as GoalRunStoreStateV1;
  }

  public async save(state: GoalRunStoreStateV1): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export class GoalRunStoreV1 {
  readonly #adapter: GoalRunPersistenceAdapterV1;
  readonly #now: () => string;
  #loaded = false;
  #runsById = new Map<string, GoalRunStateV1>();
  #queue: Promise<unknown> = Promise.resolve();

  public constructor(
    adapter: GoalRunPersistenceAdapterV1 = new InMemoryGoalRunPersistenceV1(),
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

  async #ensureLoaded(forceReload = false): Promise<void> {
    if (this.#loaded && !forceReload) return;
    const loaded = await this.#adapter.load();
    this.#runsById.clear();
    if (loaded && Array.isArray(loaded.runs)) {
      for (const raw of loaded.runs) {
        const normalized = normalizePersistedGoalRunState(raw);
        if (!normalized) continue;
        this.#runsById.set(normalized.goalRunId, normalized);
      }
    }
    this.#loaded = true;
  }

  async #persist(): Promise<void> {
    const state: GoalRunStoreStateV1 = {
      version: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
      runs: Array.from(this.#runsById.values()),
      updatedAt: this.#now(),
    };
    await this.#adapter.save(state);
  }

  public async save(state: GoalRunStateV1): Promise<GoalRunStateV1> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const copy = cloneGoalRunState({
        ...state,
        schemaVersion: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
        runUntilComplete: true,
        spentUsd: roundUsd(state.spentUsd),
        maxSpendUsd: roundUsd(state.maxSpendUsd),
      });
      this.#runsById.set(copy.goalRunId, copy);
      await this.#persist();
      return cloneGoalRunState(copy);
    });
  }

  public async get(
    goalRunId: string,
    options?: { readonly reload?: boolean },
  ): Promise<GoalRunStateV1 | undefined> {
    return this.#serialize(async () => {
      await this.#ensureLoaded(options?.reload === true);
      const found = this.#runsById.get(goalRunId);
      return found ? cloneGoalRunState(found) : undefined;
    });
  }

  public async list(options?: {
    readonly reload?: boolean;
  }): Promise<readonly GoalRunStateV1[]> {
    return this.#serialize(async () => {
      await this.#ensureLoaded(options?.reload === true);
      return Array.from(this.#runsById.values())
        .map(cloneGoalRunState)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    });
  }

  public async update(
    goalRunId: string,
    updater: (current: GoalRunStateV1) => GoalRunStateV1,
  ): Promise<GoalRunStateV1> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const current = this.#runsById.get(goalRunId);
      if (!current) {
        throw new GoalRunNotFoundError(goalRunId);
      }
      const updated = updater(cloneGoalRunState(current));
      const next = cloneGoalRunState({
        ...updated,
        schemaVersion: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
        runUntilComplete: true,
        spentUsd: roundUsd(updated.spentUsd),
      });
      this.#runsById.set(goalRunId, next);
      await this.#persist();
      return cloneGoalRunState(next);
    });
  }

  public async delete(goalRunId: string): Promise<boolean> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const deleted = this.#runsById.delete(goalRunId);
      if (!deleted) return false;
      await this.#persist();
      return true;
    });
  }
}
