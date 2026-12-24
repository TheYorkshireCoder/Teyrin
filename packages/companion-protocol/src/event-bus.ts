import type { CompanionWsEventTypeV1, CompanionWsEventV1 } from "./schemas.js";

export type CompanionEventListenerV1 = (event: CompanionWsEventV1) => void;

export interface CompanionEventReplayResultV1 {
  readonly events: readonly CompanionWsEventV1[];
  readonly gap: boolean;
}

export interface CompanionEventBusOptionsV1 {
  readonly maxBuffer?: number;
  readonly now?: () => Date;
}

/**
 * In-memory monotonic event bus for companion WebSocket streaming with bounded
 * replay for short Wi-Fi / cellular reconnects.
 */
export class CompanionEventBusV1 {
  readonly #buffer: CompanionWsEventV1[] = [];
  readonly #listeners = new Set<CompanionEventListenerV1>();
  readonly #maxBuffer: number;
  readonly #now: () => Date;
  #nextSeq = 1;

  public constructor(options?: CompanionEventBusOptionsV1) {
    const maxBuffer = options?.maxBuffer ?? 512;
    if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 1) {
      throw new RangeError("maxBuffer must be a positive integer.");
    }
    this.#maxBuffer = maxBuffer;
    this.#now = options?.now ?? (() => new Date());
  }

  public get latestSeq(): number {
    return this.#nextSeq - 1;
  }

  public get subscriberCount(): number {
    return this.#listeners.size;
  }

  public publish(
    type: CompanionWsEventTypeV1,
    payload: Record<string, unknown>,
  ): CompanionWsEventV1 {
    const event: CompanionWsEventV1 = {
      seq: this.#nextSeq,
      occurredAt: this.#now().toISOString(),
      type,
      payload,
    };
    this.#nextSeq += 1;
    this.#buffer.push(event);
    if (this.#buffer.length > this.#maxBuffer) {
      this.#buffer.shift();
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so one dropped socket never stalls others.
      }
    }
    return event;
  }

  public subscribe(listener: CompanionEventListenerV1): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  public replaySince(lastSeq: number): CompanionEventReplayResultV1 {
    if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) {
      return { events: [], gap: true };
    }
    if (lastSeq > this.latestSeq) {
      return { events: [], gap: true };
    }
    if (lastSeq === this.latestSeq) {
      return { events: [], gap: false };
    }
    const oldest = this.#buffer[0];
    if (!oldest) {
      return { events: [], gap: lastSeq < this.latestSeq };
    }
    if (lastSeq > 0 && lastSeq + 1 < oldest.seq) {
      return { events: [...this.#buffer], gap: true };
    }
    const events = this.#buffer.filter((event) => event.seq > lastSeq);
    return { events, gap: false };
  }
}
