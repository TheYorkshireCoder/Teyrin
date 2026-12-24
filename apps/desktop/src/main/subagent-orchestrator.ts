import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import { classifyUserPrompt } from "./prompt-classification.js";

/**
 * Parallel Sub-Agent Orchestrator for Teyrin.
 *
 * Runs up to 3 bounded, concurrent sub-tasks with:
 * - Strict F01 classification preservation: every sub-task runs at the highest
 *   of parent classification, task classification, and prompt classification,
 *   and the batch result returns the highest classification across all outputs.
 * - Per-task AbortSignal linked to the parent run's AbortSignal so stopping the
 *   parent run immediately aborts every in-flight sub-agent.
 * - Per-task timeout (default 180s) and bounded output bytes.
 * - Live progress callbacks for the renderer WorkingStatusBar.
 */

export const SUBAGENT_MAX_PARALLEL_TASKS = 3;
export const SUBAGENT_DEFAULT_TIMEOUT_MS = 180_000;
export const SUBAGENT_DEFAULT_MAX_OUTPUT_BYTES = 24_000;

const CLASSIFICATION_RANK: Readonly<Record<DataClassification, number>> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

export interface SubagentTaskInputV1 {
  readonly id: string;
  readonly role: string;
  readonly prompt: string;
  readonly focusPaths?: readonly string[];
  readonly classification?: DataClassification;
}

export interface SubagentTaskSpecV1 {
  readonly id: string;
  readonly role: string;
  readonly prompt: string;
  readonly focusPaths?: readonly string[];
  readonly classification: DataClassification;
}

export interface SubagentRunnerResultV1 {
  readonly text: string;
  readonly classification?: DataClassification;
}

export type SubagentRunnerFnV1 = (
  task: SubagentTaskSpecV1,
  signal: AbortSignal,
) => Promise<SubagentRunnerResultV1 | string>;

export interface SubagentProgressEventV1 {
  readonly total: number;
  readonly completed: number;
  readonly running: number;
  readonly failed: number;
  readonly activeRoles: readonly string[];
  readonly label: string;
}

export interface SubagentTaskOutcomeV1 {
  readonly id: string;
  readonly role: string;
  readonly status: "completed" | "failed" | "aborted" | "timed_out";
  readonly summary: string;
  readonly classification: DataClassification;
  readonly elapsedMs: number;
  readonly error?: string;
}

export interface SubagentBatchResultV1 {
  readonly results: readonly SubagentTaskOutcomeV1[];
  readonly highestClassification: DataClassification;
  readonly totalElapsedMs: number;
  readonly succeededCount: number;
  readonly failedCount: number;
}

export interface SubagentOrchestratorOptionsV1 {
  readonly runSubtask: SubagentRunnerFnV1;
  readonly maxParallel?: number;
  readonly timeoutMs?: number;
  readonly maxOutputBytesPerTask?: number;
  readonly onProgress?: (progress: SubagentProgressEventV1) => void;
  readonly now?: () => number;
}

export interface SubagentRunBatchOptionsV1 {
  readonly parentClassification: DataClassification;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: SubagentProgressEventV1) => void;
}

export class SubagentOrchestrator {
  readonly #runSubtask: SubagentRunnerFnV1;
  readonly #maxParallel: number;
  readonly #timeoutMs: number;
  readonly #maxOutputBytesPerTask: number;
  readonly #onProgress?: (progress: SubagentProgressEventV1) => void;
  readonly #now: () => number;

  public constructor(options: SubagentOrchestratorOptionsV1) {
    this.#runSubtask = options.runSubtask;
    this.#maxParallel = Math.max(
      1,
      Math.min(
        SUBAGENT_MAX_PARALLEL_TASKS,
        Math.floor(options.maxParallel ?? SUBAGENT_MAX_PARALLEL_TASKS),
      ),
    );
    this.#timeoutMs = Math.max(
      50,
      Math.floor(options.timeoutMs ?? SUBAGENT_DEFAULT_TIMEOUT_MS),
    );
    this.#maxOutputBytesPerTask = Math.max(
      512,
      Math.floor(
        options.maxOutputBytesPerTask ?? SUBAGENT_DEFAULT_MAX_OUTPUT_BYTES,
      ),
    );
    this.#onProgress = options.onProgress;
    this.#now = options.now ?? (() => Date.now());
  }

  public async runParallel(
    rawTasks: readonly SubagentTaskInputV1[],
    options: SubagentRunBatchOptionsV1,
  ): Promise<SubagentBatchResultV1> {
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw new TypeError("Provide at least 1 sub-agent task.");
    }
    if (rawTasks.length > SUBAGENT_MAX_PARALLEL_TASKS) {
      throw new TypeError(
        `At most ${SUBAGENT_MAX_PARALLEL_TASKS} parallel sub-agents can run at once (requested ${rawTasks.length}).`,
      );
    }

    const seenIds = new Set<string>();
    const tasks: SubagentTaskSpecV1[] = rawTasks.map((raw) => {
      const id = raw.id.trim();
      const role = raw.role.trim();
      const prompt = raw.prompt.trim();
      if (!id || !role || !prompt) {
        throw new TypeError(
          "Each sub-agent task requires id, role, and prompt.",
        );
      }
      if (seenIds.has(id)) {
        throw new TypeError(`Duplicate sub-agent task id "${id}".`);
      }
      seenIds.add(id);

      // F01: sub-agent classification can never be lower than parent run or prompt content.
      const promptClass = classifyUserPrompt(prompt).classification;
      const effectiveClassification = highestClassification([
        options.parentClassification,
        raw.classification ?? "internal",
        promptClass,
      ]);

      return {
        classification: effectiveClassification,
        ...(raw.focusPaths?.length ? { focusPaths: [...raw.focusPaths] } : {}),
        id,
        prompt,
        role,
      };
    });

    const batchStart = this.#now();
    const total = tasks.length;
    let completed = 0;
    let failed = 0;
    const runningRoles = new Set<string>();

    const emitProgress = (): void => {
      const activeRoles = [...runningRoles];
      const running = activeRoles.length;
      const label =
        running > 0
          ? `Running ${running} parallel ${running === 1 ? "agent" : "agents"}…`
          : `Finished ${total} parallel ${total === 1 ? "agent" : "agents"}`;
      const event: SubagentProgressEventV1 = {
        activeRoles,
        completed,
        failed,
        label,
        running,
        total,
      };
      this.#onProgress?.(event);
      options.onProgress?.(event);
    };

    const outcomes = new Array<SubagentTaskOutcomeV1>(tasks.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (nextIndex < tasks.length) {
        const index = nextIndex;
        nextIndex += 1;
        const task = tasks[index]!;
        runningRoles.add(task.role);
        emitProgress();

        const outcome = await this.#executeSingleTask(task, options.signal);
        outcomes[index] = outcome;
        runningRoles.delete(task.role);
        if (outcome.status === "completed") {
          completed += 1;
        } else {
          failed += 1;
        }
        emitProgress();
      }
    };

    const concurrency = Math.min(this.#maxParallel, tasks.length);
    const workers = Array.from({ length: concurrency }, () => worker());
    await Promise.allSettled(workers);

    const highest = highestClassification([
      options.parentClassification,
      ...outcomes.map((o) => o.classification),
    ]);

    return {
      failedCount: failed,
      highestClassification: highest,
      results: outcomes,
      succeededCount: completed,
      totalElapsedMs: Math.max(0, this.#now() - batchStart),
    };
  }

  async #executeSingleTask(
    task: SubagentTaskSpecV1,
    parentSignal: AbortSignal | undefined,
  ): Promise<SubagentTaskOutcomeV1> {
    const start = this.#now();
    if (parentSignal?.aborted) {
      return {
        classification: task.classification,
        elapsedMs: 0,
        error: "Cancelled by parent run.",
        id: task.id,
        role: task.role,
        status: "aborted",
        summary: "",
      };
    }

    const controller = new AbortController();
    let timedOut = false;

    const onParentAbort = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(
          parentSignal?.reason ?? new Error("Parent run aborted."),
        );
      }
    };
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      if (!controller.signal.aborted) {
        controller.abort(
          new Error(
            `Sub-agent "${task.role}" timed out after ${this.#timeoutMs}ms.`,
          ),
        );
      }
    }, this.#timeoutMs);

    try {
      const rawResult = await raceAbort(
        this.#runSubtask(task, controller.signal),
        controller.signal,
      );
      const text =
        typeof rawResult === "string" ? rawResult : (rawResult.text ?? "");
      const returnedClass =
        typeof rawResult === "string" ? undefined : rawResult.classification;
      const bounded = truncateUtf8(text.trim(), this.#maxOutputBytesPerTask);
      const finalClass = highestClassification([
        task.classification,
        returnedClass ?? "internal",
        classifyUserPrompt(bounded).classification,
      ]);

      return {
        classification: finalClass,
        elapsedMs: Math.max(0, this.#now() - start),
        id: task.id,
        role: task.role,
        status: "completed",
        summary: bounded,
      };
    } catch (error) {
      const elapsedMs = Math.max(0, this.#now() - start);
      const message =
        error instanceof Error && error.message
          ? error.message
          : "Sub-agent failed.";
      if (timedOut) {
        return {
          classification: task.classification,
          elapsedMs,
          error: message,
          id: task.id,
          role: task.role,
          status: "timed_out",
          summary: "",
        };
      }
      if (parentSignal?.aborted || controller.signal.aborted) {
        return {
          classification: task.classification,
          elapsedMs,
          error: "Cancelled by parent run.",
          id: task.id,
          role: task.role,
          status: "aborted",
          summary: "",
        };
      }
      return {
        classification: task.classification,
        elapsedMs,
        error: message.slice(0, 500),
        id: task.id,
        role: task.role,
        status: "failed",
        summary: "",
      };
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }
}

/* ---------------------------------------------------------------------- */
/* Helpers                                                                 */
/* ---------------------------------------------------------------------- */

export function highestClassification(
  classifications: readonly DataClassification[],
): DataClassification {
  let highest: DataClassification = "public";
  for (const item of classifications) {
    if (CLASSIFICATION_RANK[item] > CLASSIFICATION_RANK[highest]) {
      highest = item;
    }
  }
  return highest;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (
    end > 0 &&
    Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes - 4
  ) {
    end -= 64;
  }
  return `${text.slice(0, Math.max(0, end)).trimEnd()}…`;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new Error("Sub-agent aborted."),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Sub-agent aborted."),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
