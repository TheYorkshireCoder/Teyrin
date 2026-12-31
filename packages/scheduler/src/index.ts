import { createHash, randomUUID } from "node:crypto";

import {
  SCHEDULE_V1_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertScheduleCreateRequestV1,
  assertScheduleMutationRequestV1,
  assertScheduleRecordV1,
  assertScheduleRunRecordV1,
  type CanonicalScopeV2,
  type ScheduleCadenceV1,
  type ScheduleCreateRequestV1,
  type ScheduleMutationRequestV1,
  type ScheduleRecordV1,
  type ScheduleRunRecordV1,
} from "@teyrin/contracts";
import type { LocalStateStore } from "@teyrin/local-state";

const SCHEDULE_TABLE = "scheduled_tasks";
const CATALOGUE_RESOURCE = "schedule_catalogue";
const MAX_RECOVERY_OCCURRENCES = 400;
const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
const HARD_MAX_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const MAX_SUMMARY_LENGTH = 500;
const MAX_OUTPUT_SUMMARY_LENGTH = 4_000;

interface ScheduleCatalogueState {
  readonly revision: number;
  readonly schedules: readonly ScheduleRecordV1[];
}

interface ScheduleMutationState {
  readonly catalogue: ScheduleCatalogueState;
  readonly requestHash: string;
  readonly scheduleId: string;
}

export interface ScheduleExecutionContextV1 {
  readonly deviceId: string;
  readonly online: boolean;
}

export interface ScheduleExecutionResultV1 {
  readonly conversationId?: string;
  readonly costUsdCents: number;
  readonly outputSummary?: string;
  readonly taskId: string;
}

export interface ScheduleRunLogRecordV1 {
  readonly attemptCount: number;
  readonly completedAt?: string;
  readonly conversationId?: string;
  readonly costUsdCents: number;
  readonly durationMs: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly occurrenceAt: string;
  readonly outputSummary?: string;
  readonly plainEnglishSummary: string;
  readonly runId: string;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly startedAt: string;
  readonly status: ScheduleRunRecordV1["status"];
  readonly taskId?: string;
}

export interface ScheduleRunNowResultV1 {
  readonly log: ScheduleRunLogRecordV1;
  readonly run: ScheduleRunRecordV1;
}

export interface ScheduleRetryPolicyV1 {
  readonly baseDelayMs?: number;
  readonly maxRetries?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface ScheduleErrorClassificationV1 {
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly retryable: boolean;
  readonly sideEffectCommitted: boolean;
}

export class ScheduledTaskError extends Error {
  public readonly code?: string;
  public readonly retryable?: boolean;
  public readonly sideEffectCommitted?: boolean;
  public readonly status?: number;

  public constructor(
    message: string,
    options?: {
      readonly code?: string;
      readonly retryable?: boolean;
      readonly sideEffectCommitted?: boolean;
      readonly status?: number;
    },
  ) {
    super(message);
    this.name = "ScheduledTaskError";
    this.code = options?.code;
    this.retryable = options?.retryable;
    this.sideEffectCommitted = options?.sideEffectCommitted;
    this.status = options?.status;
  }
}

export interface ScheduledTaskExecutorV1 {
  execute(
    schedule: ScheduleRecordV1,
    run: ScheduleRunRecordV1,
    signal: AbortSignal,
    attempt?: number,
  ): Promise<ScheduleExecutionResultV1>;
}

export interface ScheduledTaskNotificationV1 {
  readonly attemptCount?: number;
  readonly conversationId?: string;
  readonly durationMs?: number;
  readonly errorMessage?: string;
  readonly outputSummary?: string;
  readonly runId?: string;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly status: "completed" | "failed" | "skipped";
}

export interface ScheduledTasksEngineOptionsV1 {
  readonly executionContext: () => ScheduleExecutionContextV1;
  readonly executor: ScheduledTaskExecutorV1;
  readonly notify?: (notification: ScheduledTaskNotificationV1) => void;
  readonly now?: () => Date;
  readonly repository: ScheduledTasksRepositoryV1;
  readonly retryPolicy?: ScheduleRetryPolicyV1;
}

export class ScheduleConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ScheduleConflictError";
  }
}

export class ScheduleIntegrityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ScheduleIntegrityError";
  }
}

export class ScheduledTasksRepositoryV1 {
  readonly #now: () => Date;
  readonly #scope: CanonicalScopeV2;
  readonly #store: LocalStateStore;

  public constructor(
    store: LocalStateStore,
    scope: CanonicalScopeV2,
    now: () => Date = () => new Date(),
  ) {
    assertCanonicalScopeV2(scope, "Scheduled-task repository scope");
    this.#store = store;
    this.#scope = { ...scope };
    this.#now = now;
  }

  public create(
    request: ScheduleCreateRequestV1,
    deviceBinding?: {
      readonly deviceId: string;
      readonly leaseExpiresAt: string;
    },
  ): ScheduleRecordV1 {
    assertScheduleCreateRequestV1(request);
    if (request.requiresLocalDevice !== Boolean(deviceBinding)) {
      throw new TypeError(
        "Local-source schedule requires a main-owned device binding.",
      );
    }
    const requestHash = sha256(stableJson({ request, deviceBinding }));
    return this.#store.transaction((transaction) => {
      const replay = transaction.byIdempotency<ScheduleMutationState>(
        SCHEDULE_TABLE,
        this.#scope,
        CATALOGUE_RESOURCE,
        request.idempotencyKey,
      );
      if (replay) {
        if (replay.payload.requestHash !== requestHash) {
          throw new ScheduleConflictError(
            "Schedule idempotency key was reused with a changed request.",
          );
        }
        return requireSchedule(
          replay.payload.catalogue,
          replay.payload.scheduleId,
        );
      }
      const catalogue = readCatalogue(
        transaction.list<ScheduleMutationState>(
          SCHEDULE_TABLE,
          this.#scope,
          CATALOGUE_RESOURCE,
        ),
      );
      const now = this.#now().toISOString();
      const nextRun = nextScheduleOccurrence(
        request.cadence,
        request.timeZone,
        new Date(this.#now().getTime() - 1),
      );
      if (!nextRun) throw new TypeError("Schedule has no future occurrence.");
      const schedule: ScheduleRecordV1 = {
        budget: request.budget,
        cadence: request.cadence,
        contractVersion: SCHEDULE_V1_CONTRACT_VERSION,
        createdAt: now,
        ...(deviceBinding ? { deviceBinding } : {}),
        missedRunPolicy: request.missedRunPolicy,
        ...(request.modelId !== undefined ? { modelId: request.modelId } : {}),
        modelRouteId: request.modelRouteId,
        name: request.name.trim(),
        nextRunAt: nextRun.toISOString(),
        privacyCeiling: request.privacyCeiling,
        prompt: request.prompt.trim(),
        revision: 1,
        scheduleId: `schedule_${randomUUID()}`,
        scope: this.#scope,
        ...(request.skillRef !== undefined
          ? { skillRef: { ...request.skillRef } }
          : {}),
        sourceIds: [...request.sourceIds],
        status: "active",
        taskCapability: request.taskCapability,
        timeZone: request.timeZone,
        updatedAt: now,
      };
      assertScheduleRecordV1(schedule);
      const nextCatalogue = {
        revision: catalogue.revision + 1,
        schedules: [...catalogue.schedules, schedule],
      };
      transaction.appendHistory({
        idempotencyKey: request.idempotencyKey,
        payload: {
          catalogue: nextCatalogue,
          requestHash,
          scheduleId: schedule.scheduleId,
        },
        resourceId: CATALOGUE_RESOURCE,
        scope: this.#scope,
        table: SCHEDULE_TABLE,
      });
      return schedule;
    });
  }

  /** Replaces what a schedule does and when, keeping its id and run history. */
  public update(
    request: ScheduleCreateRequestV1,
    target: { readonly expectedRevision: number; readonly scheduleId: string },
    deviceBinding?: ScheduleRecordV1["deviceBinding"],
  ): ScheduleRecordV1 {
    assertScheduleCreateRequestV1(request);
    if (request.requiresLocalDevice !== Boolean(deviceBinding)) {
      throw new TypeError(
        "Local-source schedule requires a main-owned device binding.",
      );
    }
    return this.#internalMutation(
      target.scheduleId,
      target.expectedRevision,
      request.idempotencyKey,
      (schedule, now) => {
        if (schedule.status === "deleted") {
          throw new ScheduleConflictError("Deleted schedules cannot change.");
        }
        const nextRun = nextScheduleOccurrence(
          request.cadence,
          request.timeZone,
          new Date(this.#now().getTime() - 1),
        );
        if (!nextRun) throw new TypeError("Schedule has no future occurrence.");
        return {
          budget: request.budget,
          cadence: request.cadence,
          contractVersion: SCHEDULE_V1_CONTRACT_VERSION,
          createdAt: schedule.createdAt,
          ...(deviceBinding ? { deviceBinding } : {}),
          missedRunPolicy: request.missedRunPolicy,
          ...(request.modelId !== undefined
            ? { modelId: request.modelId }
            : {}),
          modelRouteId: request.modelRouteId,
          name: request.name.trim(),
          nextRunAt: nextRun.toISOString(),
          privacyCeiling: request.privacyCeiling,
          prompt: request.prompt.trim(),
          revision: schedule.revision + 1,
          scheduleId: schedule.scheduleId,
          scope: schedule.scope,
          ...(request.skillRef !== undefined
            ? { skillRef: { ...request.skillRef } }
            : {}),
          sourceIds: [...request.sourceIds],
          status: schedule.status,
          taskCapability: request.taskCapability,
          timeZone: request.timeZone,
          updatedAt: now,
        };
      },
    );
  }

  public list(): readonly ScheduleRecordV1[] {
    const catalogue = this.#catalogue();
    for (const schedule of catalogue.schedules)
      assertScheduleRecordV1(schedule);
    return [...catalogue.schedules].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    );
  }

  public get(scheduleId: string): ScheduleRecordV1 {
    return requireSchedule(this.#catalogue(), scheduleId);
  }

  public pause(request: ScheduleMutationRequestV1): ScheduleRecordV1 {
    return this.#changeStatus(request, "paused");
  }

  public resume(request: ScheduleMutationRequestV1): ScheduleRecordV1 {
    return this.#changeStatus(request, "active");
  }

  public delete(request: ScheduleMutationRequestV1): ScheduleRecordV1 {
    return this.#changeStatus(request, "deleted");
  }

  public advance(
    scheduleId: string,
    expectedRevision: number,
    nextRunAt: string | undefined,
  ): ScheduleRecordV1 {
    return this.#internalMutation(
      scheduleId,
      expectedRevision,
      `advance_${sha256(`${scheduleId}:${expectedRevision}:${nextRunAt ?? "complete"}`).slice(0, 32)}`,
      (schedule, now) => ({
        ...schedule,
        ...(nextRunAt ? { nextRunAt } : {}),
        revision: schedule.revision + 1,
        status: nextRunAt ? schedule.status : "paused",
        updatedAt: now,
      }),
    );
  }

  public claimRun(
    schedule: ScheduleRecordV1,
    occurrenceAt: string,
    manualIdempotencyKey?: string,
  ):
    | { readonly claimed: true; readonly run: ScheduleRunRecordV1 }
    | {
        readonly claimed: false;
        readonly run?: ScheduleRunRecordV1;
        readonly stale?: true;
      } {
    assertScheduleRecordV1(schedule);
    const runId = manualIdempotencyKey
      ? `run_${sha256(
          stableJson({
            idempotencyKey: manualIdempotencyKey,
            scheduleId: schedule.scheduleId,
            scope: schedule.scope,
          }),
        ).slice(0, 48)}`
      : scheduleRunId(schedule, occurrenceAt);
    return this.#store.transaction((transaction) => {
      const liveCatalogue = readCatalogue(
        transaction.list<ScheduleMutationState>(
          SCHEDULE_TABLE,
          this.#scope,
          CATALOGUE_RESOURCE,
        ),
      );
      const live = liveCatalogue.schedules.find(
        (entry) => entry.scheduleId === schedule.scheduleId,
      );
      if (
        !live ||
        live.status !== "active" ||
        live.revision !== schedule.revision ||
        (!manualIdempotencyKey && live.nextRunAt !== schedule.nextRunAt)
      ) {
        return { claimed: false, stale: true };
      }
      const rows = transaction.list<ScheduleRunRecordV1>(
        SCHEDULE_TABLE,
        this.#scope,
        runResource(schedule.scheduleId),
      );
      const existing = projectRuns(rows.map((row) => row.payload)).find(
        (run) => run.runId === runId,
      );
      if (existing) {
        if (
          manualIdempotencyKey &&
          existing.scheduleRevision !== schedule.revision
        ) {
          throw new ScheduleConflictError(
            "Manual-run idempotency key was reused after the schedule changed.",
          );
        }
        return { claimed: false, run: existing };
      }
      const run: ScheduleRunRecordV1 = {
        costUsdCents: 0,
        idempotencyKey: runId,
        occurrenceAt,
        runId,
        scheduleId: schedule.scheduleId,
        scheduleRevision: schedule.revision,
        scope: this.#scope,
        startedAt: this.#now().toISOString(),
        status: "running",
      };
      assertScheduleRunRecordV1(run);
      transaction.write({
        idempotencyKey: runId,
        payload: run,
        resourceId: runResource(schedule.scheduleId),
        scope: this.#scope,
        sequence: rows.length + 1,
        table: SCHEDULE_TABLE,
      });
      return { claimed: true, run };
    });
  }

  public finishRun(
    running: ScheduleRunRecordV1,
    result: {
      readonly attemptCount?: number;
      readonly conversationId?: string;
      readonly costUsdCents?: number;
      readonly durationMs?: number;
      readonly errorCode?: string;
      readonly errorMessage?: string;
      readonly outputSummary?: string;
      readonly scheduleName?: string;
      readonly status: "cancelled" | "completed" | "failed" | "skipped";
      readonly taskId?: string;
    },
  ): ScheduleRunRecordV1 {
    assertScheduleRunRecordV1(running);
    return this.#store.transaction((transaction) => {
      const resourceId = runResource(running.scheduleId);
      const rows = transaction.list<ScheduleRunRecordV1>(
        SCHEDULE_TABLE,
        this.#scope,
        resourceId,
      );
      const current = projectRuns(rows.map((row) => row.payload)).find(
        (run) => run.runId === running.runId,
      );
      if (!current)
        throw new ScheduleIntegrityError("Claimed schedule run is missing.");
      if (current.status !== "running") return current;
      const completedAt = this.#now().toISOString();
      const finished: ScheduleRunRecordV1 = {
        ...current,
        completedAt,
        costUsdCents: result.costUsdCents ?? 0,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        status: result.status,
        ...(result.taskId ? { taskId: result.taskId } : {}),
      };
      assertScheduleRunRecordV1(finished);
      transaction.write({
        idempotencyKey: `${running.runId}_terminal`,
        payload: finished,
        resourceId,
        scope: this.#scope,
        sequence: rows.length + 1,
        table: SCHEDULE_TABLE,
      });

      const logResourceId = runLogResource(running.scheduleId);
      const logRows = transaction.list<ScheduleRunLogRecordV1>(
        SCHEDULE_TABLE,
        this.#scope,
        logResourceId,
      );
      const scheduleName =
        result.scheduleName ??
        this.#safeScheduleName(running.scheduleId) ??
        "Scheduled task";
      const durationMs =
        typeof result.durationMs === "number" &&
        Number.isFinite(result.durationMs) &&
        result.durationMs >= 0
          ? Math.round(result.durationMs)
          : Math.max(
              0,
              Date.parse(completedAt) - Date.parse(current.startedAt),
            );
      const attemptCount =
        typeof result.attemptCount === "number" &&
        Number.isSafeInteger(result.attemptCount) &&
        result.attemptCount >= 0
          ? result.attemptCount
          : result.status === "skipped"
            ? 0
            : 1;
      const outputSummary = sanitizeOutputText(result.outputSummary);
      const errorMessage = sanitizeSummaryText(
        result.errorMessage ?? defaultErrorMessage(result.errorCode),
      );
      const conversationId = sanitizeOptionalIdentifier(result.conversationId);
      const logRecord: ScheduleRunLogRecordV1 = {
        attemptCount,
        completedAt,
        ...(conversationId ? { conversationId } : {}),
        costUsdCents: finished.costUsdCents,
        durationMs,
        ...(finished.errorCode ? { errorCode: finished.errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        occurrenceAt: finished.occurrenceAt,
        ...(outputSummary ? { outputSummary } : {}),
        plainEnglishSummary: formatPlainEnglishRunSummary({
          attemptCount,
          durationMs,
          errorCode: finished.errorCode,
          errorMessage,
          outputSummary,
          scheduleName,
          status: finished.status,
        }),
        runId: finished.runId,
        scheduleId: finished.scheduleId,
        scheduleName,
        startedAt: finished.startedAt,
        status: finished.status,
        ...(finished.taskId ? { taskId: finished.taskId } : {}),
      };
      transaction.write({
        idempotencyKey: `${running.runId}_log`,
        payload: logRecord,
        resourceId: logResourceId,
        scope: this.#scope,
        sequence: logRows.length + 1,
        table: SCHEDULE_TABLE,
      });
      return finished;
    });
  }

  public history(scheduleId: string): readonly ScheduleRunRecordV1[] {
    const rows = this.#store.list<ScheduleRunRecordV1>(
      SCHEDULE_TABLE,
      this.#scope,
      runResource(scheduleId),
    );
    return projectRuns(rows.map((row) => row.payload)).sort((left, right) =>
      right.startedAt.localeCompare(left.startedAt),
    );
  }

  public runLogs(
    scheduleId: string,
    limit = 50,
  ): readonly ScheduleRunLogRecordV1[] {
    const boundedLimit =
      Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
    const scheduleName = this.#safeScheduleName(scheduleId) ?? "Scheduled task";
    const storedLogs = new Map<string, ScheduleRunLogRecordV1>();
    const logRows = this.#store.list<ScheduleRunLogRecordV1>(
      SCHEDULE_TABLE,
      this.#scope,
      runLogResource(scheduleId),
    );
    for (const row of logRows) {
      storedLogs.set(row.payload.runId, row.payload);
    }
    return this.history(scheduleId)
      .slice(0, boundedLimit)
      .map(
        (run) =>
          storedLogs.get(run.runId) ?? synthesizeRunLog(run, scheduleName),
      );
  }

  public getRunLog(
    scheduleId: string,
    runId: string,
  ): ScheduleRunLogRecordV1 | undefined {
    const scheduleName = this.#safeScheduleName(scheduleId) ?? "Scheduled task";
    const logRows = this.#store.list<ScheduleRunLogRecordV1>(
      SCHEDULE_TABLE,
      this.#scope,
      runLogResource(scheduleId),
    );
    for (let index = logRows.length - 1; index >= 0; index -= 1) {
      const entry = logRows[index]!.payload;
      if (entry.runId === runId) return entry;
    }
    const run = this.history(scheduleId).find((item) => item.runId === runId);
    return run ? synthesizeRunLog(run, scheduleName) : undefined;
  }

  #safeScheduleName(scheduleId: string): string | undefined {
    return this.#catalogue().schedules.find(
      (schedule) => schedule.scheduleId === scheduleId,
    )?.name;
  }

  public close(): void {
    this.#store.close();
  }

  public runsOnLocalDate(schedule: ScheduleRecordV1, at: Date): number {
    const date = localParts(at, schedule.timeZone);
    return this.history(schedule.scheduleId).filter((run) => {
      const runDate = localParts(new Date(run.startedAt), schedule.timeZone);
      return (
        runDate.year === date.year &&
        runDate.month === date.month &&
        runDate.day === date.day &&
        run.status !== "skipped"
      );
    }).length;
  }

  #changeStatus(
    request: ScheduleMutationRequestV1,
    status: "active" | "deleted" | "paused",
  ): ScheduleRecordV1 {
    assertScheduleMutationRequestV1(request);
    return this.#internalMutation(
      request.scheduleId,
      request.expectedRevision,
      request.idempotencyKey,
      (schedule, now) => {
        if (schedule.status === "deleted" && status !== "deleted") {
          throw new ScheduleConflictError(
            "Deleted schedules cannot be reactivated.",
          );
        }
        const nextRunAt =
          status === "active"
            ? nextScheduleOccurrence(
                schedule.cadence,
                schedule.timeZone,
                this.#now(),
              )?.toISOString()
            : schedule.nextRunAt;
        return {
          ...schedule,
          ...(nextRunAt ? { nextRunAt } : {}),
          revision: schedule.revision + 1,
          status,
          updatedAt: now,
        };
      },
    );
  }

  #internalMutation(
    scheduleId: string,
    expectedRevision: number,
    idempotencyKey: string,
    change: (schedule: ScheduleRecordV1, now: string) => ScheduleRecordV1,
  ): ScheduleRecordV1 {
    const requestHash = sha256(
      stableJson({ expectedRevision, scheduleId, idempotencyKey }),
    );
    return this.#store.transaction((transaction) => {
      const replay = transaction.byIdempotency<ScheduleMutationState>(
        SCHEDULE_TABLE,
        this.#scope,
        CATALOGUE_RESOURCE,
        idempotencyKey,
      );
      if (replay) {
        if (replay.payload.requestHash !== requestHash) {
          throw new ScheduleConflictError(
            "Schedule idempotency key was reused with a changed request.",
          );
        }
        return requireSchedule(replay.payload.catalogue, scheduleId);
      }
      const rows = transaction.list<ScheduleMutationState>(
        SCHEDULE_TABLE,
        this.#scope,
        CATALOGUE_RESOURCE,
      );
      const catalogue = readCatalogue(rows);
      const current = requireSchedule(catalogue, scheduleId);
      if (current.revision !== expectedRevision) {
        throw new ScheduleConflictError(
          "Schedule revision changed. Refresh and retry.",
        );
      }
      const changed = change(current, this.#now().toISOString());
      assertScheduleRecordV1(changed);
      const nextCatalogue = {
        revision: catalogue.revision + 1,
        schedules: catalogue.schedules.map((schedule) =>
          schedule.scheduleId === scheduleId ? changed : schedule,
        ),
      };
      transaction.write({
        idempotencyKey,
        payload: { catalogue: nextCatalogue, requestHash, scheduleId },
        resourceId: CATALOGUE_RESOURCE,
        scope: this.#scope,
        sequence: rows.length + 1,
        table: SCHEDULE_TABLE,
      });
      return changed;
    });
  }

  #catalogue(): ScheduleCatalogueState {
    return readCatalogue(
      this.#store.list<ScheduleMutationState>(
        SCHEDULE_TABLE,
        this.#scope,
        CATALOGUE_RESOURCE,
      ),
    );
  }
}

export class ScheduledTasksEngineV1 {
  readonly #active = new Set<string>();
  readonly #baseRetryDelayMs: number;
  readonly #context: () => ScheduleExecutionContextV1;
  readonly #executor: ScheduledTaskExecutorV1;
  readonly #maxRetries: number;
  readonly #notify?: (notification: ScheduledTaskNotificationV1) => void;
  readonly #now: () => Date;
  readonly #repository: ScheduledTasksRepositoryV1;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  public constructor(options: ScheduledTasksEngineOptionsV1) {
    this.#context = options.executionContext;
    this.#executor = options.executor;
    this.#notify = options.notify;
    this.#now = options.now ?? (() => new Date());
    this.#repository = options.repository;
    const requestedRetries = options.retryPolicy?.maxRetries;
    this.#maxRetries =
      typeof requestedRetries === "number" &&
      Number.isSafeInteger(requestedRetries) &&
      requestedRetries >= 0
        ? Math.min(requestedRetries, HARD_MAX_TRANSIENT_RETRIES)
        : DEFAULT_MAX_TRANSIENT_RETRIES;
    const requestedDelay = options.retryPolicy?.baseDelayMs;
    this.#baseRetryDelayMs =
      typeof requestedDelay === "number" &&
      Number.isFinite(requestedDelay) &&
      requestedDelay >= 0
        ? Math.min(requestedDelay, 30_000)
        : DEFAULT_RETRY_BASE_DELAY_MS;
    this.#sleep = options.retryPolicy?.sleep ?? abortableSleep;
  }

  public async tick(): Promise<void> {
    const candidateIds = this.#repository
      .list()
      .map((entry) => entry.scheduleId);
    for (const scheduleId of candidateIds) {
      let schedule: ScheduleRecordV1;
      try {
        schedule = this.#repository.get(scheduleId);
      } catch {
        continue;
      }
      if (schedule.status !== "active" || !schedule.nextRunAt) continue;
      const now = this.#now();
      if (Date.parse(schedule.nextRunAt) > now.getTime()) continue;
      if (this.#active.has(schedule.scheduleId)) continue;
      await this.#runDue(schedule, now);
    }
  }

  public async runNow(
    scheduleId: string,
    idempotencyKey: string,
  ): Promise<ScheduleRunRecordV1> {
    const schedule = this.#repository.get(scheduleId);
    if (schedule.status !== "active") {
      throw new ScheduleConflictError("Only active schedules can run.");
    }
    const run = await this.#execute(
      schedule,
      this.#now().toISOString(),
      idempotencyKey,
    );
    if (!run) {
      throw new ScheduleConflictError(
        "Schedule changed before the run could start.",
      );
    }
    return run;
  }

  /**
   * Runs an active schedule on demand and returns both the canonical run record
   * and its plain-English structured run log for inspection.
   */
  public async runScheduleNow(
    scheduleId: string,
    idempotencyKey?: string,
  ): Promise<ScheduleRunNowResultV1> {
    const key =
      idempotencyKey && idempotencyKey.trim()
        ? idempotencyKey.trim()
        : `manual_${randomUUID()}`;
    const run = await this.runNow(scheduleId, key);
    const schedule = this.#repository.get(scheduleId);
    const log =
      this.#repository.getRunLog(scheduleId, run.runId) ??
      synthesizeRunLog(run, schedule.name);
    return { log, run };
  }

  /** Returns newest-first structured run logs for one schedule. */
  public getRunLogs(
    scheduleId: string,
    limit = 50,
  ): readonly ScheduleRunLogRecordV1[] {
    return this.#repository.runLogs(scheduleId, limit);
  }

  async #runDue(schedule: ScheduleRecordV1, now: Date): Promise<void> {
    const due = collectDueOccurrences(schedule, now);
    if (due.length === 0) return;
    const occurrence = due[due.length - 1]!;
    const next = nextScheduleOccurrence(
      schedule.cadence,
      schedule.timeZone,
      occurrence,
    );
    const missed = now.getTime() - occurrence.getTime() > 60_000;
    if (missed && schedule.missedRunPolicy === "skip") {
      const claim = this.#repository.claimRun(
        schedule,
        occurrence.toISOString(),
      );
      if (!claim.claimed && claim.stale) return;
      if (claim.claimed) {
        this.#repository.finishRun(claim.run, {
          attemptCount: 0,
          durationMs: 0,
          errorCode: "missed_run_skipped",
          errorMessage: defaultErrorMessage("missed_run_skipped"),
          scheduleName: schedule.name,
          status: "skipped",
        });
      }
      try {
        this.#repository.advance(
          schedule.scheduleId,
          schedule.revision,
          next?.toISOString(),
        );
      } catch (error) {
        if (!(error instanceof ScheduleConflictError)) throw error;
      }
      if (claim.run) {
        this.#notify?.({
          attemptCount: 0,
          durationMs: 0,
          errorMessage: defaultErrorMessage("missed_run_skipped"),
          runId: claim.run.runId,
          scheduleId: schedule.scheduleId,
          scheduleName: schedule.name,
          status: "skipped",
        });
      }
      return;
    }
    const executed = await this.#execute(schedule, occurrence.toISOString());
    if (!executed) return;
    const refreshed = this.#repository.get(schedule.scheduleId);
    if (
      refreshed.status === "active" &&
      refreshed.revision === schedule.revision
    ) {
      try {
        this.#repository.advance(
          schedule.scheduleId,
          schedule.revision,
          next?.toISOString(),
        );
      } catch (error) {
        if (!(error instanceof ScheduleConflictError)) throw error;
      }
    }
  }

  async #execute(
    schedule: ScheduleRecordV1,
    occurrenceAt: string,
    manualIdempotencyKey?: string,
  ): Promise<ScheduleRunRecordV1 | undefined> {
    if (this.#active.has(schedule.scheduleId)) {
      const running = this.#repository
        .history(schedule.scheduleId)
        .find((run) => run.status === "running");
      if (running) return running;
      throw new ScheduleConflictError("Scheduled task is already running.");
    }
    const context = this.#context();
    const claim = this.#repository.claimRun(
      schedule,
      occurrenceAt,
      manualIdempotencyKey,
    );
    if (!claim.claimed) return claim.run;
    const skip = (errorCode: string): ScheduleRunRecordV1 => {
      const errorMessage = defaultErrorMessage(errorCode);
      const result = this.#repository.finishRun(claim.run, {
        attemptCount: 0,
        durationMs: 0,
        errorCode,
        ...(errorMessage ? { errorMessage } : {}),
        scheduleName: schedule.name,
        status: "skipped",
      });
      this.#notify?.({
        attemptCount: 0,
        durationMs: 0,
        ...(errorMessage ? { errorMessage } : {}),
        runId: claim.run.runId,
        scheduleId: schedule.scheduleId,
        scheduleName: schedule.name,
        status: "skipped",
      });
      return result;
    };
    if (
      this.#repository.runsOnLocalDate(schedule, this.#now()) >
      schedule.budget.maxRunsPerDay
    ) {
      return skip("daily_run_limit");
    }
    if (schedule.budget.maxCostUsdCentsPerRun === 0)
      return skip("cost_cap_zero");
    if (schedule.deviceBinding) {
      if (!context.online) return skip("paired_device_offline");
      if (context.deviceId !== schedule.deviceBinding.deviceId) {
        return skip("paired_device_mismatch");
      }
      if (
        Date.parse(schedule.deviceBinding.leaseExpiresAt) <=
        this.#now().getTime()
      ) {
        return skip("paired_device_lease_expired");
      }
    }
    this.#active.add(schedule.scheduleId);
    const startedAtMs = this.#now().getTime();
    const controller = new AbortController();
    const timeout = setTimeout(
      () =>
        controller.abort(
          new Error("Scheduled task exceeded its duration limit."),
        ),
      schedule.budget.maxDurationMs,
    );
    const maxAttempts = 1 + this.#maxRetries;
    let attempt = 0;
    try {
      while (attempt < maxAttempts) {
        attempt += 1;
        const defaultAttemptConversationId =
          attempt > 1
            ? `scheduled_${claim.run.runId}_a${attempt}`
            : `scheduled_${claim.run.runId}`;
        try {
          const result = await this.#executor.execute(
            schedule,
            claim.run,
            controller.signal,
            attempt,
          );
          const durationMs = Math.max(0, this.#now().getTime() - startedAtMs);
          const conversationId =
            result.conversationId ?? defaultAttemptConversationId;
          const outputSummary = sanitizeOutputText(result.outputSummary);
          if (result.costUsdCents > schedule.budget.maxCostUsdCentsPerRun) {
            const errorMessage = defaultErrorMessage("cost_cap_exceeded");
            const capped = this.#repository.finishRun(claim.run, {
              attemptCount: attempt,
              conversationId,
              costUsdCents: result.costUsdCents,
              durationMs,
              errorCode: "cost_cap_exceeded",
              ...(errorMessage ? { errorMessage } : {}),
              ...(outputSummary ? { outputSummary } : {}),
              scheduleName: schedule.name,
              status: "failed",
              taskId: result.taskId,
            });
            this.#notify?.({
              attemptCount: attempt,
              conversationId,
              durationMs,
              ...(errorMessage ? { errorMessage } : {}),
              ...(outputSummary ? { outputSummary } : {}),
              runId: claim.run.runId,
              scheduleId: schedule.scheduleId,
              scheduleName: schedule.name,
              status: "failed",
            });
            return capped;
          }
          const completed = this.#repository.finishRun(claim.run, {
            attemptCount: attempt,
            conversationId,
            costUsdCents: result.costUsdCents,
            durationMs,
            ...(outputSummary ? { outputSummary } : {}),
            scheduleName: schedule.name,
            status: "completed",
            taskId: result.taskId,
          });
          this.#notify?.({
            attemptCount: attempt,
            conversationId,
            durationMs,
            ...(outputSummary ? { outputSummary } : {}),
            runId: claim.run.runId,
            scheduleId: schedule.scheduleId,
            scheduleName: schedule.name,
            status: "completed",
          });
          return completed;
        } catch (error) {
          const classified = classifyScheduledTaskError(
            error,
            controller.signal.aborted,
          );
          const elapsedMs = Math.max(0, this.#now().getTime() - startedAtMs);
          const backoffMs = this.#baseRetryDelayMs * 2 ** (attempt - 1);
          const canRetry =
            classified.retryable &&
            !classified.sideEffectCommitted &&
            attempt < maxAttempts &&
            !controller.signal.aborted &&
            elapsedMs + backoffMs < schedule.budget.maxDurationMs;
          if (canRetry) {
            try {
              await this.#sleep(backoffMs, controller.signal);
            } catch {
              // Fall through to terminal abort/failure recording below.
            }
            if (!controller.signal.aborted) continue;
          }
          const durationMs = Math.max(0, this.#now().getTime() - startedAtMs);
          const aborted = controller.signal.aborted;
          const errorCode = aborted ? "duration_limit" : "execution_failed";
          const errorMessage = aborted
            ? defaultErrorMessage("duration_limit")
            : classified.errorMessage;
          const failed = this.#repository.finishRun(claim.run, {
            attemptCount: attempt,
            conversationId: defaultAttemptConversationId,
            durationMs,
            errorCode,
            ...(errorMessage ? { errorMessage } : {}),
            scheduleName: schedule.name,
            status: aborted ? "cancelled" : "failed",
          });
          this.#notify?.({
            attemptCount: attempt,
            conversationId: defaultAttemptConversationId,
            durationMs,
            ...(errorMessage ? { errorMessage } : {}),
            runId: claim.run.runId,
            scheduleId: schedule.scheduleId,
            scheduleName: schedule.name,
            status: "failed",
          });
          return failed;
        }
      }
      throw new ScheduleIntegrityError("Scheduled task exhausted retry loop.");
    } finally {
      clearTimeout(timeout);
      this.#active.delete(schedule.scheduleId);
    }
  }
}

export function nextScheduleOccurrence(
  cadence: ScheduleCadenceV1,
  timeZone: string,
  afterExclusive: Date,
): Date | undefined {
  if (cadence.kind === "one_off") {
    const occurrence = new Date(cadence.runAt);
    return occurrence.getTime() > afterExclusive.getTime()
      ? occurrence
      : undefined;
  }
  if (cadence.kind === "hourly") {
    return nextHourlyOccurrence(cadence, timeZone, afterExclusive);
  }
  const start = localParts(afterExclusive, timeZone);
  const [hour, minute] = cadence.localTime.split(":").map(Number) as [
    number,
    number,
  ];
  for (let offset = 0; offset <= 370; offset += 1) {
    const date = addCalendarDays(start, offset);
    if (
      cadence.kind === "weekly" &&
      !cadence.daysOfWeek.includes(isoWeekday(date))
    ) {
      continue;
    }
    const occurrence = resolveLocalOccurrence(date, hour, minute, timeZone);
    if (occurrence && occurrence.getTime() > afterExclusive.getTime())
      return occurrence;
  }
  return undefined;
}

function nextHourlyOccurrence(
  cadence: Extract<ScheduleCadenceV1, { readonly kind: "hourly" }>,
  timeZone: string,
  afterExclusive: Date,
): Date | undefined {
  const minuteMs = 60_000;
  const from = (Math.floor(afterExclusive.getTime() / minuteMs) + 1) * minuteMs;
  const local = localParts(new Date(from), timeZone).minute;
  let at = from + ((cadence.minute - local + 60) % 60) * minuteMs;
  // Enough for the longest step and an hour the clocks skip.
  for (let count = 0; count <= 26; count += 1, at += 60 * minuteMs) {
    const occurrence = new Date(at);
    const { hour, minute } = localParts(occurrence, timeZone);
    if (minute === cadence.minute && hour % cadence.everyHours === 0) {
      return occurrence;
    }
  }
  return undefined;
}

export function scheduleRunId(
  schedule: ScheduleRecordV1,
  occurrenceAt: string,
): string {
  return `run_${sha256(
    stableJson({
      occurrenceAt,
      revision: schedule.revision,
      scheduleId: schedule.scheduleId,
      scope: schedule.scope,
    }),
  ).slice(0, 48)}`;
}

function collectDueOccurrences(schedule: ScheduleRecordV1, now: Date): Date[] {
  if (!schedule.nextRunAt) return [];
  const occurrences: Date[] = [];
  let current = new Date(schedule.nextRunAt);
  // After a long time switched off, only the latest hour matters.
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
  if (schedule.cadence.kind === "hourly" && current < dayAgo) {
    current =
      nextScheduleOccurrence(schedule.cadence, schedule.timeZone, dayAgo) ??
      current;
  }
  for (
    let count = 0;
    count < MAX_RECOVERY_OCCURRENCES && current <= now;
    count += 1
  ) {
    occurrences.push(current);
    const next = nextScheduleOccurrence(
      schedule.cadence,
      schedule.timeZone,
      current,
    );
    if (!next) break;
    current = next;
  }
  if (occurrences.length === MAX_RECOVERY_OCCURRENCES && current <= now) {
    throw new ScheduleIntegrityError(
      "Schedule recovery exceeded its bounded horizon.",
    );
  }
  return occurrences;
}

function resolveLocalOccurrence(
  date: { readonly day: number; readonly month: number; readonly year: number },
  hour: number,
  minute: number,
  timeZone: string,
): Date | undefined {
  const approximate = Date.UTC(
    date.year,
    date.month - 1,
    date.day,
    hour,
    minute,
  );
  let firstAfter: Date | undefined;
  for (let delta = -15 * 60; delta <= 15 * 60; delta += 1) {
    const candidate = new Date(approximate + delta * 60_000);
    const local = localParts(candidate, timeZone);
    if (
      local.year !== date.year ||
      local.month !== date.month ||
      local.day !== date.day
    )
      continue;
    const candidateMinutes = local.hour * 60 + local.minute;
    const targetMinutes = hour * 60 + minute;
    if (candidateMinutes === targetMinutes) return candidate;
    if (candidateMinutes > targetMinutes && !firstAfter) firstAfter = candidate;
  }
  return firstAfter;
}

function localParts(
  date: Date,
  timeZone: string,
): {
  day: number;
  hour: number;
  minute: number;
  month: number;
  year: number;
} {
  const parts = new Intl.DateTimeFormat("en-GB-u-ca-iso8601", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    month: value("month"),
    year: value("year"),
  };
}

function addCalendarDays(
  date: { readonly day: number; readonly month: number; readonly year: number },
  days: number,
): { day: number; month: number; year: number } {
  const shifted = new Date(
    Date.UTC(date.year, date.month - 1, date.day + days),
  );
  return {
    day: shifted.getUTCDate(),
    month: shifted.getUTCMonth() + 1,
    year: shifted.getUTCFullYear(),
  };
}

function isoWeekday(date: {
  day: number;
  month: number;
  year: number;
}): number {
  const weekday = new Date(
    Date.UTC(date.year, date.month - 1, date.day),
  ).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

function readCatalogue(
  rows: readonly { readonly payload: ScheduleMutationState }[],
): ScheduleCatalogueState {
  const catalogue = rows.at(-1)?.payload.catalogue ?? {
    revision: 0,
    schedules: [],
  };
  for (const schedule of catalogue.schedules) assertScheduleRecordV1(schedule);
  return catalogue;
}

function requireSchedule(
  catalogue: ScheduleCatalogueState,
  scheduleId: string,
): ScheduleRecordV1 {
  const schedule = catalogue.schedules.find(
    (item) => item.scheduleId === scheduleId,
  );
  if (!schedule) throw new ScheduleConflictError("Schedule is unavailable.");
  assertScheduleRecordV1(schedule);
  return schedule;
}

function projectRuns(
  records: readonly ScheduleRunRecordV1[],
): ScheduleRunRecordV1[] {
  const runs = new Map<string, ScheduleRunRecordV1>();
  for (const record of records) {
    assertScheduleRunRecordV1(record);
    runs.set(record.runId, record);
  }
  return [...runs.values()];
}

function runResource(scheduleId: string): string {
  return `schedule_runs_${scheduleId}`;
}

function runLogResource(scheduleId: string): string {
  return `schedule_run_logs_${scheduleId}`;
}

const TRANSIENT_NETWORK_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "FETCH_FAILED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_HTTP_STATUSES = new Set([400, 401, 403, 404, 409, 422]);

const SIDE_EFFECT_RE =
  /\b(?:reconciliation_required|side_effect_committed|already_executed|duplicate_write|succeeded_unverified|write_already_started)\b/iu;
const NON_RETRYABLE_MESSAGE_RE =
  /\b(?:permission|revoked|unauthori[sz]ed|forbidden|not eligible|policy|invalid|cost_cap|conflict|unapproved|declined|authentication failed|invalid api key)\b/iu;
const TRANSIENT_MESSAGE_RE =
  /\b(?:rate ?limit|too many requests|temporarily unavailable|service unavailable|bad gateway|gateway timeout|overloaded|timed ?out|timeout|network error|socket hang up|fetch failed|econnreset|etimedout|eai_again|502|503|504|429)\b|model (?:route )?failed and no other/iu;

export function classifyScheduledTaskError(
  error: unknown,
  aborted = false,
): ScheduleErrorClassificationV1 {
  if (aborted) {
    return {
      errorCode: "duration_limit",
      errorMessage:
        defaultErrorMessage("duration_limit") ??
        "The scheduled task exceeded its time limit.",
      retryable: false,
      sideEffectCommitted: false,
    };
  }

  const record =
    error && typeof error === "object"
      ? (error as {
          readonly code?: unknown;
          readonly message?: unknown;
          readonly retryable?: unknown;
          readonly sideEffectCommitted?: unknown;
          readonly status?: unknown;
          readonly statusCode?: unknown;
        })
      : undefined;

  const rawMessage =
    error instanceof Error && error.message
      ? error.message
      : typeof record?.message === "string"
        ? record.message
        : "The scheduled task failed to run.";
  const errorMessage =
    sanitizeSummaryText(rawMessage) ?? "The scheduled task failed to run.";
  const code = typeof record?.code === "string" ? record.code : undefined;
  const status =
    typeof record?.status === "number"
      ? record.status
      : typeof record?.statusCode === "number"
        ? record.statusCode
        : undefined;

  const sideEffectCommitted =
    record?.sideEffectCommitted === true ||
    SIDE_EFFECT_RE.test(`${code ?? ""} ${rawMessage}`);
  if (sideEffectCommitted) {
    return {
      errorCode: "execution_failed",
      errorMessage,
      retryable: false,
      sideEffectCommitted: true,
    };
  }

  if (record?.retryable === false) {
    return {
      errorCode: "execution_failed",
      errorMessage,
      retryable: false,
      sideEffectCommitted: false,
    };
  }

  const transient =
    record?.retryable === true ||
    code === "provider_failed" ||
    (status !== undefined && TRANSIENT_HTTP_STATUSES.has(status)) ||
    (code !== undefined && TRANSIENT_NETWORK_CODES.has(code.toUpperCase())) ||
    TRANSIENT_MESSAGE_RE.test(rawMessage);

  if (
    !transient &&
    (error instanceof TypeError ||
      (status !== undefined && NON_RETRYABLE_HTTP_STATUSES.has(status)) ||
      NON_RETRYABLE_MESSAGE_RE.test(rawMessage))
  ) {
    return {
      errorCode: "execution_failed",
      errorMessage,
      retryable: false,
      sideEffectCommitted: false,
    };
  }

  if (
    (status !== undefined && NON_RETRYABLE_HTTP_STATUSES.has(status)) ||
    NON_RETRYABLE_MESSAGE_RE.test(rawMessage)
  ) {
    return {
      errorCode: "execution_failed",
      errorMessage,
      retryable: false,
      sideEffectCommitted: false,
    };
  }

  return {
    errorCode: transient ? "transient_provider_error" : "execution_failed",
    errorMessage,
    retryable: transient,
    sideEffectCommitted: false,
  };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new Error("Scheduled task aborted during retry backoff."),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Scheduled task aborted during retry backoff."),
      );
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function redactSensitiveText(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, "Bearer [redacted]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/gu, "[redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/gu, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, "[redacted]")
    .replace(/\b(?:api[_-]?key|token|secret)\s*[:=]\s*\S+/giu, "[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, "[redacted]")
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/gu, "[redacted]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
      "[redacted]",
    );
}

function sanitizeSummaryText(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = redactSensitiveText(value)
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!redacted) return undefined;
  return redacted.length > MAX_SUMMARY_LENGTH
    ? `${redacted.slice(0, MAX_SUMMARY_LENGTH - 1)}…`
    : redacted;
}

function sanitizeOutputText(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = redactSensitiveText(value)
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) =>
      line
        .replace(/\p{Cc}+/gu, " ")
        .replace(/[ \t]+/gu, " ")
        .trimEnd(),
    )
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (!redacted) return undefined;
  return redacted.length > MAX_OUTPUT_SUMMARY_LENGTH
    ? `${redacted.slice(0, MAX_OUTPUT_SUMMARY_LENGTH - 1)}…`
    : redacted;
}

function sanitizeOptionalIdentifier(
  value: string | undefined,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(trimmed)
    ? trimmed
    : undefined;
}

function defaultErrorMessage(
  errorCode: string | undefined,
): string | undefined {
  switch (errorCode) {
    case "missed_run_skipped":
      return "Skipped because the scheduled time passed while the app was closed.";
    case "daily_run_limit":
      return "Skipped because this schedule already reached its daily run limit.";
    case "cost_cap_zero":
      return "Skipped because this schedule has a $0.00 cost limit.";
    case "cost_cap_exceeded":
      return "Stopped because the run exceeded its configured cost limit.";
    case "paired_device_offline":
      return "Skipped because the paired desktop device is offline.";
    case "paired_device_mismatch":
      return "Skipped because this schedule is bound to a different desktop device.";
    case "paired_device_lease_expired":
      return "Skipped because the desktop device lease expired.";
    case "duration_limit":
      return "Cancelled because the run hit its time limit before finishing.";
    case "execution_failed":
      return "The scheduled task failed to complete.";
    default:
      return undefined;
  }
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) return `${durationMs}ms`;
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

function formatPlainEnglishRunSummary(input: {
  readonly attemptCount: number;
  readonly durationMs: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly outputSummary?: string;
  readonly scheduleName: string;
  readonly status: ScheduleRunRecordV1["status"];
}): string {
  const attemptsNote =
    input.attemptCount > 1 ? ` after ${input.attemptCount} attempts` : "";
  if (input.status === "completed") {
    const base = `${input.scheduleName} completed in ${formatDuration(input.durationMs)}${attemptsNote}.`;
    const preview = sanitizeSummaryText(input.outputSummary);
    return preview ? `${base} ${preview}` : base;
  }
  if (input.status === "skipped") {
    return `${input.scheduleName} was skipped: ${input.errorMessage ?? input.errorCode ?? "policy check skipped this run."}`;
  }
  if (input.status === "cancelled") {
    return `${input.scheduleName} was cancelled after ${formatDuration(input.durationMs)}: ${input.errorMessage ?? "time limit reached."}`;
  }
  if (input.status === "running") {
    return `${input.scheduleName} is currently running.`;
  }
  return `${input.scheduleName} failed${attemptsNote}: ${input.errorMessage ?? input.errorCode ?? "unknown error."}`;
}

function synthesizeRunLog(
  run: ScheduleRunRecordV1,
  scheduleName: string,
): ScheduleRunLogRecordV1 {
  const durationMs =
    run.completedAt !== undefined
      ? Math.max(0, Date.parse(run.completedAt) - Date.parse(run.startedAt))
      : 0;
  const attemptCount = run.status === "skipped" ? 0 : 1;
  const errorMessage = defaultErrorMessage(run.errorCode);
  return {
    attemptCount,
    ...(run.completedAt ? { completedAt: run.completedAt } : {}),
    conversationId: `scheduled_${run.runId}`,
    costUsdCents: run.costUsdCents,
    durationMs,
    ...(run.errorCode ? { errorCode: run.errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    occurrenceAt: run.occurrenceAt,
    plainEnglishSummary: formatPlainEnglishRunSummary({
      attemptCount,
      durationMs,
      errorCode: run.errorCode,
      errorMessage,
      scheduleName,
      status: run.status,
    }),
    runId: run.runId,
    scheduleId: run.scheduleId,
    scheduleName,
    startedAt: run.startedAt,
    status: run.status,
    ...(run.taskId ? { taskId: run.taskId } : {}),
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
