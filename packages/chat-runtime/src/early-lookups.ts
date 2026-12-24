import {
  parseModelToolArguments,
  type DataClassification,
  type ModelToolCallContentBlock,
} from "@teyrin/contracts";

import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "./chat-loop-types.js";

/**
 * The only tools that may start while the model is still replying. They are
 * slow, change nothing, never ask the owner for approval, and give the same
 * answer whatever order they run in. Workspace reads are left out on purpose:
 * an edit earlier in the same reply has to land before them.
 */
export const EARLY_LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "web.fetch",
  "web.search",
]);

/** A reply that turns out to be unusable never costs more than this many. */
export const MAX_EARLY_LOOKUPS_PER_ROUND = 4;

interface EarlyLookup {
  readonly argumentsJson: string;
  readonly controller: AbortController;
  readonly name: string;
  readonly outcome: Promise<TrustedChatToolResultV1>;
}

/**
 * Lookups begun for one model reply. Each is held only in memory: the ledger,
 * budgets and results are still recorded by the normal tool batch, which
 * claims a lookup only when the finished call is identical to the one started.
 */
export class EarlyLookupsV1 {
  readonly #lookups = new Map<string, EarlyLookup>();
  readonly #signal: AbortSignal | undefined;
  readonly #abortAll = () => this.discard();

  public constructor(signal?: AbortSignal) {
    this.#signal = signal;
    signal?.addEventListener("abort", this.#abortAll, { once: true });
  }

  /** Starts a lookup if it is one of the safe kinds and its input is valid. */
  public begin(
    call: ModelToolCallContentBlock,
    tool: TrustedChatToolV1 | undefined,
    classification: DataClassification,
  ): boolean {
    if (
      !tool ||
      tool.name !== call.name ||
      tool.effectClass !== "read" ||
      !EARLY_LOOKUP_TOOLS.has(tool.name) ||
      this.#signal?.aborted === true ||
      this.#lookups.has(call.id) ||
      this.#lookups.size >= MAX_EARLY_LOOKUPS_PER_ROUND
    ) {
      return false;
    }
    let argumentsValue;
    try {
      argumentsValue = parseModelToolArguments(
        call.argumentsJson,
        tool.definition.inputSchema,
      );
    } catch {
      return false;
    }
    const controller = new AbortController();
    // `async` turns a tool that throws straight away into a rejected promise.
    const outcome = (async () =>
      tool.execute(argumentsValue, controller.signal, {
        currentClassification: classification,
        toolCallId: call.id,
      }))();
    // The batch may never claim it, so a failure must not go unhandled.
    void outcome.catch(() => undefined);
    this.#lookups.set(call.id, {
      argumentsJson: call.argumentsJson,
      controller,
      name: call.name,
      outcome,
    });
    return true;
  }

  /** Hands over a lookup for exactly this call, or undefined to run it now. */
  public claim(
    call: ModelToolCallContentBlock,
    signal: AbortSignal,
  ): Promise<TrustedChatToolResultV1> | undefined {
    const lookup = this.#lookups.get(call.id);
    if (
      !lookup ||
      lookup.name !== call.name ||
      lookup.argumentsJson !== call.argumentsJson ||
      lookup.controller.signal.aborted
    ) {
      return undefined;
    }
    this.#lookups.delete(call.id);
    if (signal.aborted) lookup.controller.abort();
    else {
      signal.addEventListener("abort", () => lookup.controller.abort(), {
        once: true,
      });
    }
    return lookup.outcome;
  }

  /** Stops everything nobody claimed. */
  public discard(): void {
    this.#signal?.removeEventListener("abort", this.#abortAll);
    for (const lookup of this.#lookups.values()) lookup.controller.abort();
    this.#lookups.clear();
  }
}
