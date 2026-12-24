/*
 * Bounded FIFO job queue for document authoring and rendering work. Allows
 * up to `maxConcurrency` (default 2) workers to run in parallel while queuing
 * up to `maxQueued` (default 10) waiting jobs in arrival order. Aborted
 * waiting jobs dequeue immediately without blocking healthy work.
 */

export const DEFAULT_DOCUMENT_JOB_MAX_CONCURRENCY = 2;
export const DEFAULT_DOCUMENT_JOB_MAX_QUEUED = 10;

export type DocumentJobQueueErrorCode = "aborted" | "closed" | "queue_full";

export class DocumentJobQueueError extends Error {
  public constructor(
    message: string,
    public readonly code: DocumentJobQueueErrorCode,
  ) {
    super(message);
    this.name = "DocumentJobQueueError";
  }
}

export interface DocumentJobQueueOptionsV1 {
  readonly maxConcurrency?: number;
  readonly maxQueued?: number;
}

export interface DocumentJobQueueStatsV1 {
  readonly active: number;
  readonly maxConcurrency: number;
  readonly maxQueued: number;
  readonly queued: number;
}

interface QueuedJob {
  readonly cleanupAbort: () => void;
  readonly reject: (error: unknown) => void;
  readonly resolve: (value: unknown) => void;
  readonly run: (slot: number, signal?: AbortSignal) => Promise<unknown>;
  readonly signal: AbortSignal | undefined;
}

export class DocumentJobQueue {
  readonly #maxConcurrency: number;
  readonly #maxQueued: number;
  readonly #freeSlots: number[] = [];
  readonly #queue: QueuedJob[] = [];
  #active = 0;
  #closed = false;

  public constructor(options: DocumentJobQueueOptionsV1 = {}) {
    const maxConcurrency =
      options.maxConcurrency ?? DEFAULT_DOCUMENT_JOB_MAX_CONCURRENCY;
    const maxQueued = options.maxQueued ?? DEFAULT_DOCUMENT_JOB_MAX_QUEUED;
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new TypeError("maxConcurrency must be an integer >= 1.");
    }
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) {
      throw new TypeError("maxQueued must be an integer >= 0.");
    }
    this.#maxConcurrency = maxConcurrency;
    this.#maxQueued = maxQueued;
    for (let slot = 0; slot < maxConcurrency; slot++) {
      this.#freeSlots.push(slot);
    }
  }

  get stats(): DocumentJobQueueStatsV1 {
    return {
      active: this.#active,
      maxConcurrency: this.#maxConcurrency,
      maxQueued: this.#maxQueued,
      queued: this.#queue.length,
    };
  }

  enqueue<T>(
    run: (slot: number, signal?: AbortSignal) => Promise<T>,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(
        new DocumentJobQueueError("Document job queue is closed.", "closed"),
      );
    }
    const { signal } = options;
    if (signal?.aborted) {
      return Promise.reject(
        new DocumentJobQueueError("Document job was cancelled.", "aborted"),
      );
    }

    if (this.#freeSlots.length > 0) {
      const slot = this.#freeSlots.shift()!;
      return this.#executeOnSlot(slot, run, signal);
    }

    if (this.#queue.length >= this.#maxQueued) {
      return Promise.reject(
        new DocumentJobQueueError(
          "Too many document jobs are queued. Wait for one to finish and try again.",
          "queue_full",
        ),
      );
    }

    return new Promise<T>((resolve, reject) => {
      const cleanupAbort = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const entry: QueuedJob = {
        cleanupAbort,
        reject,
        resolve: resolve as (value: unknown) => void,
        run: run as (slot: number, signal?: AbortSignal) => Promise<unknown>,
        signal,
      };
      const onAbort = (): void => {
        const index = this.#queue.indexOf(entry);
        if (index !== -1) {
          this.#queue.splice(index, 1);
          entry.cleanupAbort();
          reject(
            new DocumentJobQueueError("Document job was cancelled.", "aborted"),
          );
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(entry);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#queue.length > 0) {
      const entry = this.#queue.shift()!;
      entry.cleanupAbort();
      entry.reject(
        new DocumentJobQueueError("Document job queue is closed.", "closed"),
      );
    }
  }

  #executeOnSlot<T>(
    slot: number,
    run: (slot: number, signal?: AbortSignal) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    this.#active += 1;
    let settled: Promise<T>;
    try {
      settled = Promise.resolve(run(slot, signal));
    } catch (error) {
      settled = Promise.reject(error);
    }
    return settled.finally(() => {
      this.#active -= 1;
      this.#freeSlots.push(slot);
      this.#drain();
    });
  }

  #drain(): void {
    if (this.#closed) return;
    while (this.#freeSlots.length > 0 && this.#queue.length > 0) {
      const next = this.#queue.shift()!;
      next.cleanupAbort();
      if (next.signal?.aborted) {
        next.reject(
          new DocumentJobQueueError("Document job was cancelled.", "aborted"),
        );
        continue;
      }
      const slot = this.#freeSlots.shift()!;
      void this.#executeOnSlot(slot, next.run, next.signal).then(
        next.resolve,
        next.reject,
      );
    }
  }
}
