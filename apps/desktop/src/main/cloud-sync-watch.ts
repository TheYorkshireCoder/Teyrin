/** How often to ask whether another device has sent something. */
const IN_USE_MS = 20_000;
const IN_BACKGROUND_MS = 60_000;
/** After a failure, such as being offline. */
const RETRY_MS = 30_000;
/** A sync may use at most about this share of the time. */
const REST_PER_SYNC = 20;
const LONGEST_REST_MS = 60_000;

export interface CloudSyncWatchOptionsV1 {
  /** Syncs if there is anything to do. False means it could not. */
  readonly catchUp: (changedHere: boolean) => Promise<boolean>;
  /** Something that differs whenever a synced thing here has changed. */
  readonly contentMark: () => string;
  readonly inUse: () => boolean;
  readonly now?: () => number;
}

/**
 * Keeps this computer in step with the owner's other devices without being
 * asked. Changes made here leave within seconds, and changes made elsewhere are
 * looked for often while Teyrin is in use.
 */
export class CloudSyncWatchV1 {
  readonly #now: () => number;
  #askedAt = -Infinity;
  #busy = false;
  #restUntil = -Infinity;
  #sent: string | undefined;

  public constructor(private readonly options: CloudSyncWatchOptionsV1) {
    this.#now = options.now ?? Date.now;
  }

  public async tick(): Promise<void> {
    const startedAt = this.#now();
    if (this.#busy || startedAt < this.#restUntil) return;
    this.#busy = true;
    try {
      const mark = this.options.contentMark();
      const changedHere = mark !== this.#sent;
      const wait = this.options.inUse() ? IN_USE_MS : IN_BACKGROUND_MS;
      if (!changedHere && startedAt - this.#askedAt < wait) return;
      this.#askedAt = startedAt;
      const done = await this.options.catchUp(changedHere);
      // Taken before the sync, so a change made during it is sent next time.
      if (done) this.#sent = mark;
      const took = this.#now() - startedAt;
      this.#restUntil =
        this.#now() +
        (done ? Math.min(took * REST_PER_SYNC, LONGEST_REST_MS) : RETRY_MS);
    } catch {
      this.#restUntil = this.#now() + RETRY_MS;
    } finally {
      this.#busy = false;
    }
  }

  /** The owner has come back to Teyrin, or the computer has woken up. */
  public wake(): Promise<void> {
    this.#askedAt = -Infinity;
    this.#restUntil = -Infinity;
    return this.tick();
  }
}
