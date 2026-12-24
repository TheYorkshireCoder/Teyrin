import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  assertAuthenticatedControlPlaneSessionV2,
  assertTaskEventAppendInputV2,
  assertTaskEventV2,
  TASK_EVENT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type CanonicalScopeV2,
  type TaskEventAppendInputV2,
  type TaskEventAppendResultV2,
  type TaskEventV2,
} from "@teyrin/contracts";
import {
  stableJson,
  type LocalStateStore,
  type LocalStateTransaction,
} from "@teyrin/local-state";

export const TASK_EVENT_CONTRACT_VERSION = "2026-08-11" as const;
export type TaskStatus = "cancelled" | "completed" | "failed" | "running";
export interface TaskScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
}
export interface TaskCreated {
  readonly type: "task.created";
  readonly goal: string;
}
export interface PlanProposed {
  readonly type: "plan.proposed";
  readonly steps: readonly string[];
}
export interface ToolStarted {
  readonly type: "tool.started";
  readonly toolCallId: string;
  readonly tool: string;
}
export interface ToolCompleted {
  readonly type: "tool.completed";
  readonly toolCallId: string;
  readonly summary: string;
}
export interface ArtifactCreated {
  readonly type: "artifact.created";
  readonly artifactId: string;
  readonly name: string;
}
export interface TaskTerminal {
  readonly type: "task.cancelled" | "task.completed" | "task.failed";
  readonly reason?: string;
}
export type TaskEventInput =
  | ArtifactCreated
  | PlanProposed
  | TaskCreated
  | TaskTerminal
  | ToolCompleted
  | ToolStarted;
export type TaskEvent = TaskEventInput & {
  readonly contractVersion: typeof TASK_EVENT_CONTRACT_VERSION;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly sequence: number;
  readonly taskId: string;
};
export interface TaskProjection {
  readonly artifacts: readonly ArtifactCreated[];
  readonly events: readonly TaskEvent[];
  readonly goal?: string;
  readonly plan: readonly string[];
  readonly scope: TaskScope;
  readonly status: TaskStatus;
  readonly taskId: string;
  readonly timeline: readonly {
    readonly label: string;
    readonly occurredAt: string;
    readonly type: TaskEvent["type"];
  }[];
}

function assertIdentifier(value: string, name: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value))
    throw new TypeError(`${name} must be a safe identifier.`);
}
function terminal(type: TaskEvent["type"]): boolean {
  return (
    type === "task.cancelled" ||
    type === "task.completed" ||
    type === "task.failed"
  );
}
export function verifyTaskEventSequence(events: readonly TaskEvent[]): {
  readonly valid: boolean;
  readonly reason?: string;
} {
  if (events.length === 0) return { valid: true };
  const expectedTaskId = events[0].taskId;
  for (const event of events) {
    if (event.taskId !== expectedTaskId)
      return { valid: false, reason: "mismatched taskId" };
  }
  for (let index = 0; index < events.length; index += 1) {
    if (events[index].sequence !== index + 1)
      return { valid: false, reason: "non-contiguous sequence" };
  }
  const seenKeys = new Set<string>();
  for (const event of events) {
    if (seenKeys.has(event.idempotencyKey))
      return { valid: false, reason: "duplicate idempotencyKey" };
    seenKeys.add(event.idempotencyKey);
  }
  let sawTerminal = false;
  for (const event of events) {
    if (sawTerminal)
      return { valid: false, reason: "event after terminal state" };
    if (terminal(event.type)) sawTerminal = true;
  }
  return { valid: true };
}
function label(event: TaskEvent): string {
  const labels: Record<TaskEvent["type"], string> = {
    "artifact.created": "Created an artifact",
    "plan.proposed": "Prepared a plan",
    "task.cancelled": "Task cancelled",
    "task.completed": "Task completed",
    "task.created": "Understanding the request",
    "task.failed": "Task needs attention",
    "tool.completed": "Completed a tool step",
    "tool.started": "Started a tool step",
  };
  return labels[event.type];
}

export function projectTask(
  scope: TaskScope,
  taskId: string,
  events: readonly TaskEvent[],
): TaskProjection {
  let status: TaskStatus = "running";
  let goal: string | undefined;
  let plan: readonly string[] = [];
  const artifacts: ArtifactCreated[] = [];
  const activeTools = new Set<string>();
  for (const event of events) {
    if (terminal(event.type)) status = event.type.slice(5) as TaskStatus;
    if (event.type === "task.created") goal = event.goal;
    if (event.type === "plan.proposed") plan = event.steps;
    if (event.type === "tool.started") activeTools.add(event.toolCallId);
    if (event.type === "tool.completed") activeTools.delete(event.toolCallId);
    if (event.type === "artifact.created") artifacts.push(event);
  }
  return {
    artifacts,
    events,
    goal,
    plan,
    scope,
    status,
    taskId,
    timeline: events.map((event) => ({
      label: label(event),
      occurredAt: event.occurredAt,
      type: event.type,
    })),
  };
}

/**
 * @deprecated Founder-alpha compatibility only. New work must use
 * TransactionalTaskEventStoreV2; this store has no canonical scope binding or
 * crash-consistent append guarantee.
 */
export class FileTaskEventStore {
  public constructor(private readonly directory: string) {}
  private path(taskId: string): string {
    assertIdentifier(taskId, "taskId");
    return join(this.directory, `${taskId}.ndjson`);
  }
  public async events(taskId: string): Promise<TaskEvent[]> {
    const contents = await readFile(this.path(taskId), "utf8").catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw error;
      },
    );
    return contents.trim()
      ? contents
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as TaskEvent)
      : [];
  }
  public async append(
    scope: TaskScope,
    taskId: string,
    input: TaskEventInput,
    idempotencyKey: string,
  ): Promise<TaskEvent> {
    assertIdentifier(taskId, "taskId");
    assertIdentifier(idempotencyKey, "idempotencyKey");
    for (const value of Object.values(scope))
      assertIdentifier(value, "scope identifier");
    const existing = await this.events(taskId);
    const replay = projectTask(scope, taskId, existing);
    const duplicate = existing.find(
      (event) => event.idempotencyKey === idempotencyKey,
    );
    if (duplicate) return duplicate;
    if (existing.length === 0 && input.type !== "task.created")
      throw new Error("A task must begin with task.created.");
    if (existing.length > 0 && input.type === "task.created")
      throw new Error("A task can only be created once.");
    if (replay.status !== "running")
      throw new Error("Terminal tasks cannot accept further events.");
    if (
      input.type === "tool.completed" &&
      !existing.some(
        (event) =>
          event.type === "tool.started" &&
          event.toolCallId === input.toolCallId,
      )
    )
      throw new Error(
        "A tool completion requires a matching tool.started event.",
      );
    const event = {
      ...input,
      contractVersion: TASK_EVENT_CONTRACT_VERSION,
      id: randomUUID(),
      idempotencyKey,
      occurredAt: new Date().toISOString(),
      sequence: existing.length + 1,
      taskId,
    } as TaskEvent;
    await mkdir(this.directory, { recursive: true });
    await appendFile(this.path(taskId), `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }
  public async replay(
    scope: TaskScope,
    taskId: string,
  ): Promise<TaskProjection> {
    return projectTask(scope, taskId, await this.events(taskId));
  }
}

const TASK_EVENT_TABLE_V2 = "task_events";
const TASK_INDEX_TABLE_V2 = "task_index_v2";
const TASK_INDEX_RESOURCE_V2 = "tasks";

export class TaskEventIdempotencyConflictError extends Error {
  public constructor(
    message = "Idempotency key was reused with a changed request.",
  ) {
    super(message);
    this.name = "TaskEventIdempotencyConflictError";
  }
}

export class TaskEventIntegrityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "TaskEventIntegrityError";
  }
}

/**
 * v2 task ledger. Scope is taken only from an authenticated control-plane
 * session and is encrypted together with every immutable event payload.
 */
export class TransactionalTaskEventStoreV2 {
  public constructor(private readonly localState: LocalStateStore) {}

  public async append(
    session: AuthenticatedControlPlaneSessionV2,
    input: TaskEventAppendInputV2,
  ): Promise<TaskEventAppendResultV2> {
    return this.localState.transaction((transaction) =>
      this.appendInTransaction(transaction, session, input),
    );
  }
  public appendInTransaction(
    transaction: LocalStateTransaction,
    session: AuthenticatedControlPlaneSessionV2,
    input: TaskEventAppendInputV2,
  ): TaskEventAppendResultV2 {
    assertActiveSession(session);
    assertTaskEventAppendInputV2(input);
    const scope = session.scope;
    const requestHash = taskRequestHash(scope, input);

    const prior = transaction
      .list<TaskEventV2>(TASK_EVENT_TABLE_V2, scope, input.taskId)
      .map((row) => row.payload);
    assertValidTaskChain(scope, input.taskId, prior);
    const idempotent = transaction.byIdempotency<TaskEventV2>(
      TASK_EVENT_TABLE_V2,
      scope,
      input.taskId,
      input.idempotencyKey,
    );
    if (idempotent) {
      assertTaskEventV2(idempotent.payload);
      if (idempotent.payload.requestHash !== requestHash) {
        throw new TaskEventIdempotencyConflictError();
      }
      return {
        appended: false,
        event: idempotent.payload,
        idempotency: "replayed",
      };
    }
    assertAppendLifecycle(prior, input);
    const previous = prior.at(-1);
    const sequence = prior.length + 1;
    const withoutHash = {
      contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
      id: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      occurredAt: input.occurredAt,
      payload: input.payload,
      ...(previous ? { previousHash: previous.eventHash } : {}),
      requestHash,
      scope: { ...scope },
      sequence,
      taskId: input.taskId,
      type: input.type,
    };
    const event: TaskEventV2 = {
      ...withoutHash,
      eventHash: sha256(stableJson(withoutHash)),
    };
    assertTaskEventV2(event);
    transaction.write({
      idempotencyKey: input.idempotencyKey,
      payload: event,
      resourceId: input.taskId,
      scope,
      sequence,
      table: TASK_EVENT_TABLE_V2,
    });
    const indexRows = transaction.latestHistory<readonly string[]>(
      TASK_INDEX_TABLE_V2,
      scope,
      TASK_INDEX_RESOURCE_V2,
    );
    const indexed = indexRows?.payload ?? [];
    if (!indexed.includes(input.taskId)) {
      transaction.write({
        payload: [...indexed, input.taskId],
        resourceId: TASK_INDEX_RESOURCE_V2,
        scope,
        sequence: (indexRows?.sequence ?? 0) + 1,
        table: TASK_INDEX_TABLE_V2,
      });
    }
    return { appended: true, event, idempotency: "created" };
  }
  public listTaskIds(
    session: AuthenticatedControlPlaneSessionV2,
  ): readonly string[] {
    assertActiveSession(session);
    return [
      ...(this.localState.latestHistory<readonly string[]>(
        TASK_INDEX_TABLE_V2,
        session.scope,
        TASK_INDEX_RESOURCE_V2,
      )?.payload ?? []),
    ];
  }
  public async events(
    session: AuthenticatedControlPlaneSessionV2,
    taskId: string,
  ): Promise<readonly TaskEventV2[]> {
    assertActiveSession(session);
    assertIdentifierV2(taskId, "taskId");
    const events = this.localState
      .list<TaskEventV2>(TASK_EVENT_TABLE_V2, session.scope, taskId)
      .map((row) => row.payload);
    assertValidTaskChain(session.scope, taskId, events);
    return events;
  }

  public async replay(
    session: AuthenticatedControlPlaneSessionV2,
    taskId: string,
  ): Promise<TaskProjectionV2> {
    const events = await this.events(session, taskId);
    const terminal = events.find((event) => isTerminalV2(event.type));
    return {
      events,
      scope: { ...session.scope },
      status: terminal ? (terminal.type.slice(5) as TaskStatus) : "running",
      taskId,
    };
  }
}

export interface TaskProjectionV2 {
  readonly events: readonly TaskEventV2[];
  readonly scope: CanonicalScopeV2;
  readonly status: TaskStatus;
  readonly taskId: string;
}

/** The explicit manifest is the only permitted authority for legacy scope association. */
export interface TrustedLegacyTaskManifestV2 {
  readonly scope: CanonicalScopeV2;
  readonly taskId: string;
}

export interface LegacyTaskReadResultV2 {
  readonly events: readonly TaskEvent[];
  readonly quarantinedFinalRecord?: string;
}

/**
 * Reads a legacy ledger for an explicit, trusted migration manifest. It never
 * imports or relabels events, so callers must obtain a new authenticated
 * session and append through the v2 store in a separately approved migration.
 */
export async function readLegacyTaskNdjsonV2(
  path: string,
  manifest: TrustedLegacyTaskManifestV2,
): Promise<LegacyTaskReadResultV2> {
  assertScopeV2(manifest.scope);
  assertIdentifierV2(manifest.taskId, "legacy taskId");
  const contents = await readFile(path, "utf8");
  const lines = contents.split("\n");
  const hasIncompleteFinalRecord = !contents.endsWith("\n") && lines.length > 0;
  const finalLine = hasIncompleteFinalRecord ? (lines.pop() ?? "") : undefined;
  if (contents.endsWith("\n")) lines.pop();
  const events: TaskEvent[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line) {
      throw new TaskEventIntegrityError(
        `Legacy task record ${index + 1} is empty and must be quarantined.`,
      );
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      throw new TaskEventIntegrityError(
        `Legacy task record ${index + 1} is invalid and must be quarantined.`,
      );
    }
    assertLegacyEvent(event, manifest.taskId, events.length + 1);
    events.push(event);
  }
  if (finalLine === undefined) return { events };
  try {
    const event = JSON.parse(finalLine);
    assertLegacyEvent(event, manifest.taskId, events.length + 1);
    events.push(event);
    return { events };
  } catch {
    return { events, quarantinedFinalRecord: finalLine };
  }
}

function taskRequestHash(
  scope: CanonicalScopeV2,
  input: TaskEventAppendInputV2,
): string {
  return sha256(
    stableJson({
      contractVersion: input.contractVersion,
      idempotencyKey: input.idempotencyKey,
      occurredAt: input.occurredAt,
      payload: input.payload,
      scope,
      taskId: input.taskId,
      type: input.type,
    }),
  );
}

function assertValidTaskChain(
  scope: CanonicalScopeV2,
  taskId: string,
  events: readonly TaskEventV2[],
): void {
  let previousHash: string | undefined;
  for (const [index, event] of events.entries()) {
    try {
      assertTaskEventV2(event);
    } catch (error) {
      throw new TaskEventIntegrityError(
        `Task event ${index + 1} does not match the v2 contract: ${String(error)}`,
      );
    }
    if (event.taskId !== taskId || !sameScope(event.scope, scope)) {
      throw new TaskEventIntegrityError(
        "Task event scope or task partition does not match the authenticated lookup.",
      );
    }
    if (event.sequence !== index + 1 || event.previousHash !== previousHash) {
      throw new TaskEventIntegrityError(
        "Task event chain has a sequence gap or mixed predecessor hash.",
      );
    }
    if (
      event.requestHash !==
      taskRequestHash(scope, {
        contractVersion: event.contractVersion,
        idempotencyKey: event.idempotencyKey,
        occurredAt: event.occurredAt,
        payload: event.payload,
        taskId: event.taskId,
        type: event.type,
      })
    ) {
      throw new TaskEventIntegrityError(
        "Task event request hash does not match its immutable request.",
      );
    }
    const { eventHash, ...withoutHash } = event;
    if (eventHash !== sha256(stableJson(withoutHash))) {
      throw new TaskEventIntegrityError(
        "Task event hash chain integrity verification failed.",
      );
    }
    previousHash = eventHash;
  }
}

function assertAppendLifecycle(
  events: readonly TaskEventV2[],
  input: TaskEventAppendInputV2,
): void {
  if (events.length === 0 && input.type !== "task.created") {
    throw new TaskEventIntegrityError("A task must begin with task.created.");
  }
  if (events.length > 0 && input.type === "task.created") {
    throw new TaskEventIntegrityError("A task can only be created once.");
  }
  if (events.some((event) => isTerminalV2(event.type))) {
    throw new TaskEventIntegrityError(
      "Terminal tasks cannot accept further events.",
    );
  }
  if (input.type === "task.completed" && activeToolCallIds(events).size > 0) {
    throw new TaskEventIntegrityError(
      "A task cannot complete while a tool call is active.",
    );
  }
  if (input.type === "tool.started") {
    const callId = toolCallId(input);
    if (callId && events.some((event) => toolCallId(event) === callId)) {
      throw new TaskEventIntegrityError(
        "A tool call identifier may only be started once per task.",
      );
    }
  }
  if (input.type === "tool.completed" || input.type === "tool.failed") {
    const callId = toolCallId(input);
    if (!callId || !activeToolCallIds(events).has(callId)) {
      throw new TaskEventIntegrityError(
        "A tool terminal event requires one active matching tool.started event.",
      );
    }
  }
}

function activeToolCallIds(events: readonly TaskEventV2[]): Set<string> {
  const active = new Set<string>();
  for (const event of events) {
    const callId = toolCallId(event);
    if (event.type === "tool.started" && callId) active.add(callId);
    if (event.type === "tool.completed" || event.type === "tool.failed") {
      if (callId) active.delete(callId);
    }
  }
  return active;
}

function toolCallId(
  event: Pick<TaskEventV2, "payload" | "type"> | TaskEventAppendInputV2,
): string | undefined {
  return "toolCallId" in event.payload ? event.payload.toolCallId : undefined;
}

function assertActiveSession(
  session: AuthenticatedControlPlaneSessionV2,
): void {
  assertAuthenticatedControlPlaneSessionV2(session);
  if (Date.parse(session.expiresAt) <= Date.now()) {
    throw new TaskEventIntegrityError(
      "Authenticated control-plane session has expired.",
    );
  }
}

function assertScopeV2(scope: CanonicalScopeV2): void {
  for (const value of Object.values(scope))
    assertIdentifierV2(value, "legacy trusted scope identifier");
}

function assertIdentifierV2(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new TypeError(`${label} must be a safe identifier.`);
  }
}

function sameScope(left: CanonicalScopeV2, right: CanonicalScopeV2): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function isTerminalV2(type: TaskEventV2["type"]): boolean {
  return (
    type === "task.cancelled" ||
    type === "task.completed" ||
    type === "task.failed"
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function assertLegacyEvent(
  value: unknown,
  taskId: string,
  sequence: number,
): asserts value is TaskEvent {
  if (typeof value !== "object" || value === null) {
    throw new TaskEventIntegrityError("Legacy task record must be an object.");
  }
  const event = value as Partial<TaskEvent>;
  if (
    event.contractVersion !== TASK_EVENT_CONTRACT_VERSION ||
    event.taskId !== taskId ||
    event.sequence !== sequence ||
    typeof event.idempotencyKey !== "string" ||
    typeof event.id !== "string" ||
    typeof event.occurredAt !== "string" ||
    !isLegacyEventType(event.type)
  ) {
    throw new TaskEventIntegrityError(
      "Legacy task record does not match its trusted manifest.",
    );
  }
}

function isLegacyEventType(value: unknown): value is TaskEvent["type"] {
  return (
    value === "artifact.created" ||
    value === "plan.proposed" ||
    value === "task.cancelled" ||
    value === "task.completed" ||
    value === "task.created" ||
    value === "task.failed" ||
    value === "tool.completed" ||
    value === "tool.started"
  );
}

export * from "./orchestrator.js";
export * from "./parallel-campaign.js";
