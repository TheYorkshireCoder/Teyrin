import { createHash } from "node:crypto";

import {
  EVAL_TRACE_V2,
  assertEvalTraceV2,
  type EvalTraceEntryV2,
  type EvalTraceV2,
} from "./schema.js";
import { assertNoSecrets, redactTraceValue } from "./redaction.js";
import { stableJson } from "./stable-json.js";

export class EvalTraceCapture {
  readonly #entries: EvalTraceEntryV2[] = [];

  public constructor(
    private readonly scenarioId: string,
    private readonly traceId: string,
  ) {}

  public record(
    type: EvalTraceEntryV2["type"],
    code: string,
    summary: Readonly<Record<string, unknown>>,
  ): void {
    const redacted = redactTraceValue(summary);
    if (!redacted || typeof redacted !== "object" || Array.isArray(redacted)) {
      throw new TypeError("Evaluation trace summary is invalid.");
    }
    const safeSummary = Object.fromEntries(
      Object.entries(redacted).filter(
        ([, summaryValue]) =>
          typeof summaryValue === "boolean" ||
          typeof summaryValue === "number" ||
          typeof summaryValue === "string",
      ),
    ) as Readonly<Record<string, boolean | number | string>>;
    const entry: EvalTraceEntryV2 = {
      code,
      ordinal: this.#entries.length + 1,
      summary: safeSummary,
      type,
    };
    this.#entries.push(entry);
  }

  public finish(): EvalTraceV2 {
    const payload: EvalTracePayloadV2 = {
      contractVersion: EVAL_TRACE_V2,
      entries: this.#entries,
      scenarioId: this.scenarioId,
      traceId: this.traceId,
    };
    assertNoSecrets(payload);
    const trace: EvalTraceV2 = {
      ...payload,
      digest: digestEvalTracePayload(payload),
    };
    assertEvalTraceV2(trace);
    assertTraceDigest(trace);
    assertNoSecrets(trace);
    return trace;
  }
}

export interface EvalTracePayloadV2 {
  readonly contractVersion: typeof EVAL_TRACE_V2;
  readonly entries: readonly EvalTraceEntryV2[];
  readonly scenarioId: string;
  readonly traceId: string;
}

/**
 * Replay is deliberately pure: it parses a redacted trace and never dispatches
 * a provider, connector, Electron API, credential reader, or executor.
 */
export function replayEvalTrace(value: unknown): EvalTraceV2 {
  assertEvalTraceV2(value);
  assertTraceDigest(value);
  assertNoSecrets(value);
  const replayed = JSON.parse(stableJson(redactTraceValue(value))) as unknown;
  assertEvalTraceV2(replayed);
  assertTraceDigest(replayed);
  return replayed;
}

export function assertTraceDigest(trace: EvalTraceV2): void {
  assertNoSecrets(trace);
  const expected = digestEvalTracePayload(tracePayloadFor(trace));
  if (trace.digest !== expected) {
    throw new TypeError("Evaluation trace digest does not match its content.");
  }
}

export function canonicalizeEvalTraces(
  traces: readonly EvalTraceV2[],
): readonly EvalTraceV2[] {
  const canonical = [...traces].sort((left, right) =>
    left.traceId < right.traceId ? -1 : left.traceId > right.traceId ? 1 : 0,
  );
  const ids = new Set<string>();
  for (const trace of canonical) {
    assertEvalTraceV2(trace);
    assertNoSecrets(trace);
    assertTraceDigest(trace);
    if (ids.has(trace.traceId)) {
      throw new TypeError("Evaluation trace identifiers must be unique.");
    }
    ids.add(trace.traceId);
  }
  return canonical;
}

export function digestEvalTraceBundle(traces: readonly EvalTraceV2[]): string {
  return digestStableValue(canonicalizeEvalTraces(traces));
}

export function digestStableValue(value: unknown): string {
  return createHash("sha256").update(stableJson(value), "utf8").digest("hex");
}

function digestEvalTracePayload(payload: EvalTracePayloadV2): string {
  return digestStableValue(payload);
}

function tracePayloadFor(trace: EvalTraceV2): EvalTracePayloadV2 {
  return {
    contractVersion: trace.contractVersion,
    entries: trace.entries,
    scenarioId: trace.scenarioId,
    traceId: trace.traceId,
  };
}
