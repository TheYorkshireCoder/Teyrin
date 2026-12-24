import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { stableJson } from "@teyrin/local-state";
import {
  assertNonEmptyString,
  assertNonNegativeFiniteNumber,
  isPlainRecord,
} from "./boundary.js";
import { roundUsd } from "./spend-guard.js";
import {
  WRITE_AHEAD_STORE_VERSION,
  type RecordWriteAheadIntentInputV1,
  type RecordWriteAheadIntentResultV1,
  type WriteAheadIntentStageV1,
  type WriteAheadIntentStatusV1,
  type WriteAheadIntentV1,
  type WriteAheadPersistenceAdapterV1,
  type WriteAheadReconciliationResolutionV1,
  type WriteAheadStoreStateV1,
} from "./types.js";

export class WriteAheadIdempotencyConflictError extends Error {
  public readonly idempotencyKey: string;

  public constructor(
    idempotencyKey: string,
    message = `Write-ahead idempotency key "${idempotencyKey}" was reused with a different payloadHash.`,
  ) {
    super(message);
    this.name = "WriteAheadIdempotencyConflictError";
    this.idempotencyKey = idempotencyKey;
  }
}

export class WriteAheadIntentNotFoundError extends Error {
  public readonly intentId: string;

  public constructor(intentId: string) {
    super(`Write-ahead intent "${intentId}" was not found.`);
    this.name = "WriteAheadIntentNotFoundError";
    this.intentId = intentId;
  }
}

export class WriteAheadReconciliationStateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WriteAheadReconciliationStateError";
  }
}

function stripUndefinedForStableJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined ? null : stripUndefinedForStableJson(item),
    );
  }
  if (isPlainRecord(value)) {
    const cleaned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      cleaned[key] = stripUndefinedForStableJson(entry);
    }
    return cleaned;
  }
  return value;
}

export function hashWriteAheadPayload(value: unknown): string {
  return createHash("sha256")
    .update(stableJson(stripUndefinedForStableJson(value)), "utf8")
    .digest("hex");
}

export class InMemoryWriteAheadPersistenceV1 implements WriteAheadPersistenceAdapterV1 {
  #state: WriteAheadStoreStateV1 | undefined;

  public constructor(initialState?: WriteAheadStoreStateV1) {
    this.#state = initialState
      ? {
          version: WRITE_AHEAD_STORE_VERSION,
          intents: initialState.intents.map((intent) => ({ ...intent })),
          ...(initialState.updatedAt !== undefined
            ? { updatedAt: initialState.updatedAt }
            : {}),
        }
      : undefined;
  }

  public load(): WriteAheadStoreStateV1 | undefined {
    if (!this.#state) return undefined;
    return {
      version: WRITE_AHEAD_STORE_VERSION,
      intents: this.#state.intents.map((intent) => ({ ...intent })),
      ...(this.#state.updatedAt !== undefined
        ? { updatedAt: this.#state.updatedAt }
        : {}),
    };
  }

  public save(state: WriteAheadStoreStateV1): void {
    this.#state = {
      version: WRITE_AHEAD_STORE_VERSION,
      intents: state.intents.map((intent) => ({ ...intent })),
      ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
    };
  }
}

export class JsonFileWriteAheadPersistenceV1 implements WriteAheadPersistenceAdapterV1 {
  public constructor(private readonly filePath: string) {}

  public async load(): Promise<WriteAheadStoreStateV1 | undefined> {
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
    return JSON.parse(trimmed) as WriteAheadStoreStateV1;
  }

  public async save(state: WriteAheadStoreStateV1): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

const VALID_INTENT_STATUSES = new Set<string>([
  "pending",
  "committed",
  "failed",
  "needs_reconciliation",
]);

const VALID_INTENT_STAGES = new Set<string>([
  "architect",
  "local_worker",
  "local_repair",
  "cloud_escalation",
  "merge",
  "external_write",
]);

function normalizePersistedIntent(value: unknown): WriteAheadIntentV1 | null {
  if (!isPlainRecord(value)) return null;
  if (
    typeof value["intentId"] !== "string" ||
    value["intentId"].trim().length === 0 ||
    typeof value["idempotencyKey"] !== "string" ||
    value["idempotencyKey"].trim().length === 0 ||
    typeof value["workPackageId"] !== "string" ||
    value["workPackageId"].trim().length === 0 ||
    typeof value["stage"] !== "string" ||
    !VALID_INTENT_STAGES.has(value["stage"]) ||
    typeof value["attemptNumber"] !== "number" ||
    !Number.isInteger(value["attemptNumber"]) ||
    value["attemptNumber"] < 1 ||
    typeof value["payloadHash"] !== "string" ||
    value["payloadHash"].trim().length === 0 ||
    typeof value["estimatedSpendUsd"] !== "number" ||
    !Number.isFinite(value["estimatedSpendUsd"]) ||
    value["estimatedSpendUsd"] < 0 ||
    typeof value["status"] !== "string" ||
    !VALID_INTENT_STATUSES.has(value["status"]) ||
    typeof value["createdAt"] !== "string" ||
    typeof value["updatedAt"] !== "string"
  ) {
    return null;
  }
  const actualSpendUsd =
    typeof value["actualSpendUsd"] === "number" &&
    Number.isFinite(value["actualSpendUsd"]) &&
    value["actualSpendUsd"] >= 0
      ? value["actualSpendUsd"]
      : undefined;
  const note = typeof value["note"] === "string" ? value["note"] : undefined;
  return {
    intentId: value["intentId"],
    idempotencyKey: value["idempotencyKey"],
    workPackageId: value["workPackageId"],
    stage: value["stage"] as WriteAheadIntentStageV1,
    attemptNumber: value["attemptNumber"],
    payloadHash: value["payloadHash"],
    estimatedSpendUsd: roundUsd(value["estimatedSpendUsd"]),
    ...(actualSpendUsd !== undefined
      ? { actualSpendUsd: roundUsd(actualSpendUsd) }
      : {}),
    status: value["status"] as WriteAheadIntentStatusV1,
    createdAt: value["createdAt"],
    updatedAt: value["updatedAt"],
    ...(note !== undefined ? { note } : {}),
  };
}

export class OrchestrationWriteAheadStoreV1 {
  readonly #adapter: WriteAheadPersistenceAdapterV1;
  readonly #now: () => string;
  #loaded = false;
  #intentsById = new Map<string, WriteAheadIntentV1>();
  #idByIdempotencyKey = new Map<string, string>();
  #queue: Promise<unknown> = Promise.resolve();

  public constructor(
    adapter: WriteAheadPersistenceAdapterV1 = new InMemoryWriteAheadPersistenceV1(),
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
    this.#intentsById.clear();
    this.#idByIdempotencyKey.clear();
    if (loaded && Array.isArray(loaded.intents)) {
      for (const raw of loaded.intents) {
        const intent = normalizePersistedIntent(raw);
        if (!intent) continue;
        this.#intentsById.set(intent.intentId, intent);
        this.#idByIdempotencyKey.set(intent.idempotencyKey, intent.intentId);
      }
    }
    this.#loaded = true;
  }

  async #persist(): Promise<void> {
    const state: WriteAheadStoreStateV1 = {
      version: WRITE_AHEAD_STORE_VERSION,
      intents: Array.from(this.#intentsById.values()),
      updatedAt: this.#now(),
    };
    await this.#adapter.save(state);
  }

  public async recordIntent(
    input: RecordWriteAheadIntentInputV1,
  ): Promise<RecordWriteAheadIntentResultV1> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      assertNonEmptyString(input.idempotencyKey, "idempotencyKey");
      assertNonEmptyString(input.workPackageId, "workPackageId");
      assertNonEmptyString(input.payloadHash, "payloadHash");
      if (!VALID_INTENT_STAGES.has(input.stage)) {
        throw new TypeError(`Invalid write-ahead stage "${input.stage}".`);
      }
      if (!Number.isInteger(input.attemptNumber) || input.attemptNumber < 1) {
        throw new TypeError("attemptNumber must be an integer >= 1.");
      }
      assertNonNegativeFiniteNumber(
        input.estimatedSpendUsd,
        "estimatedSpendUsd",
      );

      const existingId = this.#idByIdempotencyKey.get(input.idempotencyKey);
      if (existingId) {
        const existing = this.#intentsById.get(existingId);
        if (existing) {
          if (existing.payloadHash !== input.payloadHash) {
            throw new WriteAheadIdempotencyConflictError(input.idempotencyKey);
          }
          return { intent: existing, created: false };
        }
      }

      const timestamp = this.#now();
      const intentId = input.intentId ?? `intent-${randomUUID()}`;
      if (this.#intentsById.has(intentId)) {
        throw new Error(`Write-ahead intentId "${intentId}" already exists.`);
      }
      const intent: WriteAheadIntentV1 = {
        intentId,
        idempotencyKey: input.idempotencyKey,
        workPackageId: input.workPackageId,
        stage: input.stage,
        attemptNumber: input.attemptNumber,
        payloadHash: input.payloadHash,
        estimatedSpendUsd: roundUsd(input.estimatedSpendUsd),
        status: "pending",
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(input.note !== undefined ? { note: input.note } : {}),
      };
      this.#intentsById.set(intent.intentId, intent);
      this.#idByIdempotencyKey.set(intent.idempotencyKey, intent.intentId);
      await this.#persist();
      return { intent, created: true };
    });
  }

  public async markCommitted(
    intentId: string,
    update: { readonly actualSpendUsd?: number; readonly note?: string } = {},
  ): Promise<WriteAheadIntentV1> {
    return this.#transition(intentId, "committed", update);
  }

  public async markFailed(
    intentId: string,
    update: { readonly actualSpendUsd?: number; readonly note?: string } = {},
  ): Promise<WriteAheadIntentV1> {
    return this.#transition(intentId, "failed", update);
  }

  public async markNeedsReconciliation(
    intentId: string,
    note: string,
    actualSpendUsd?: number,
  ): Promise<WriteAheadIntentV1> {
    return this.#transition(intentId, "needs_reconciliation", {
      note,
      ...(actualSpendUsd !== undefined ? { actualSpendUsd } : {}),
    });
  }

  async #transition(
    intentId: string,
    status: WriteAheadIntentStatusV1,
    update: { readonly actualSpendUsd?: number; readonly note?: string },
  ): Promise<WriteAheadIntentV1> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const existing = this.#intentsById.get(intentId);
      if (!existing) {
        throw new WriteAheadIntentNotFoundError(intentId);
      }
      if (update.actualSpendUsd !== undefined) {
        assertNonNegativeFiniteNumber(update.actualSpendUsd, "actualSpendUsd");
      }
      const updated: WriteAheadIntentV1 = {
        ...existing,
        status,
        updatedAt: this.#now(),
        ...(update.actualSpendUsd !== undefined
          ? { actualSpendUsd: roundUsd(update.actualSpendUsd) }
          : {}),
        ...(update.note !== undefined ? { note: update.note } : {}),
      };
      this.#intentsById.set(intentId, updated);
      await this.#persist();
      return updated;
    });
  }

  public async reconcileUncertainIntents(
    reason = "Process restarted while write-ahead intent was still pending; requires reconciliation.",
  ): Promise<readonly WriteAheadIntentV1[]> {
    return this.#serialize(async () => {
      await this.#ensureLoaded(true);
      const transitioned: WriteAheadIntentV1[] = [];
      const timestamp = this.#now();
      for (const [intentId, intent] of this.#intentsById.entries()) {
        if (intent.status !== "pending") continue;
        const updated: WriteAheadIntentV1 = {
          ...intent,
          status: "needs_reconciliation",
          updatedAt: timestamp,
          note: intent.note ? `${intent.note} | ${reason}` : reason,
        };
        this.#intentsById.set(intentId, updated);
        transitioned.push(updated);
      }
      if (transitioned.length > 0) {
        await this.#persist();
      }
      return transitioned;
    });
  }

  public async listNeedsReconciliation(
    workPackageId?: string,
  ): Promise<readonly WriteAheadIntentV1[]> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const results: WriteAheadIntentV1[] = [];
      for (const intent of this.#intentsById.values()) {
        if (intent.status !== "needs_reconciliation") continue;
        if (
          workPackageId !== undefined &&
          intent.workPackageId !== workPackageId
        ) {
          continue;
        }
        results.push(intent);
      }
      return results;
    });
  }

  public async listIntents(
    workPackageId?: string,
  ): Promise<readonly WriteAheadIntentV1[]> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const results: WriteAheadIntentV1[] = [];
      for (const intent of this.#intentsById.values()) {
        if (
          workPackageId !== undefined &&
          intent.workPackageId !== workPackageId
        ) {
          continue;
        }
        results.push(intent);
      }
      return results;
    });
  }

  public async getIntent(
    intentId: string,
  ): Promise<WriteAheadIntentV1 | undefined> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      return this.#intentsById.get(intentId);
    });
  }

  public async getIntentByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<WriteAheadIntentV1 | undefined> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const id = this.#idByIdempotencyKey.get(idempotencyKey);
      return id ? this.#intentsById.get(id) : undefined;
    });
  }

  public async resolveReconciliation(
    intentId: string,
    resolution: WriteAheadReconciliationResolutionV1,
  ): Promise<WriteAheadIntentV1> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const existing = this.#intentsById.get(intentId);
      if (!existing) {
        throw new WriteAheadIntentNotFoundError(intentId);
      }
      if (existing.status !== "needs_reconciliation") {
        throw new WriteAheadReconciliationStateError(
          `Write-ahead intent "${intentId}" has status "${existing.status}" and is not awaiting reconciliation.`,
        );
      }
      if (resolution.status !== "committed" && resolution.status !== "failed") {
        throw new WriteAheadReconciliationStateError(
          'Reconciliation resolution status must be "committed" or "failed".',
        );
      }
      assertNonEmptyString(resolution.note, "resolution.note");
      if (resolution.actualSpendUsd !== undefined) {
        assertNonNegativeFiniteNumber(
          resolution.actualSpendUsd,
          "resolution.actualSpendUsd",
        );
      }
      const updated: WriteAheadIntentV1 = {
        ...existing,
        status: resolution.status,
        updatedAt: this.#now(),
        note: resolution.note,
        ...(resolution.actualSpendUsd !== undefined
          ? { actualSpendUsd: roundUsd(resolution.actualSpendUsd) }
          : {}),
      };
      this.#intentsById.set(intentId, updated);
      await this.#persist();
      return updated;
    });
  }
}
