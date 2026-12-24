/*
 * Low-overhead, redacted coding-run performance telemetry exposing where wall
 * time is actually spent across model wait, tool execution, duplicate reads,
 * verification, browser startup/Playwright, retries, recovery, and finalisation.
 */

export type CodingTelemetryPhaseV1 =
  | "browser"
  | "context"
  | "finalisation"
  | "idle"
  | "model"
  | "recovery"
  | "retry"
  | "tool"
  | "verification";

export interface CodingPerformanceSnapshotV1 {
  readonly completionTokens: number;
  readonly duplicateFileReads: number;
  readonly failedRetries: number;
  readonly phaseMs: Readonly<Record<CodingTelemetryPhaseV1, number>>;
  readonly reasoningTokens: number;
  readonly recoveryAttempts: number;
  readonly repeatedEquivalentCommands: number;
  readonly totalFileReads: number;
  readonly totalToolCalls: number;
  readonly totalWallMs: number;
  readonly verificationMs: number;
  readonly toolMsByName: Readonly<Record<string, number>>;
}

export class CodingPerformanceTelemetryTrackerV1 {
  readonly #startedAtMs: number;
  readonly #phaseMs: Record<CodingTelemetryPhaseV1, number> = {
    browser: 0,
    context: 0,
    finalisation: 0,
    idle: 0,
    model: 0,
    recovery: 0,
    retry: 0,
    tool: 0,
    verification: 0,
  };
  readonly #toolMsByName = new Map<string, number>();
  readonly #readTargets = new Set<string>();
  #totalFileReads = 0;
  #duplicateFileReads = 0;
  #totalToolCalls = 0;
  #failedRetries = 0;
  #recoveryAttempts = 0;
  #repeatedEquivalentCommands = 0;
  #completionTokens = 0;
  #reasoningTokens = 0;
  #verificationMs = 0;

  public constructor(nowMs: number = Date.now()) {
    this.#startedAtMs = nowMs;
  }

  public recordPhase(phase: CodingTelemetryPhaseV1, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    this.#phaseMs[phase] += Math.round(durationMs);
    if (phase === "verification") {
      this.#verificationMs += Math.round(durationMs);
    }
  }

  public recordToolCall(input: {
    readonly durationMs: number;
    readonly isBrowser?: boolean;
    readonly isRead?: boolean;
    readonly isVerification?: boolean;
    readonly readKey?: string;
    readonly toolName: string;
  }): void {
    this.#totalToolCalls += 1;
    const ms =
      Number.isFinite(input.durationMs) && input.durationMs > 0
        ? Math.round(input.durationMs)
        : 0;
    this.#phaseMs.tool += ms;
    this.#toolMsByName.set(
      input.toolName,
      (this.#toolMsByName.get(input.toolName) ?? 0) + ms,
    );
    if (input.isVerification) {
      this.#phaseMs.verification += ms;
      this.#verificationMs += ms;
    }
    if (input.isBrowser) {
      this.#phaseMs.browser += ms;
    }
    if (input.isRead && input.readKey) {
      this.#totalFileReads += 1;
      if (this.#readTargets.has(input.readKey)) {
        this.#duplicateFileReads += 1;
      } else {
        this.#readTargets.add(input.readKey);
      }
    }
  }

  public recordFileMutation(): void {
    this.#readTargets.clear();
  }

  public recordFailedRetry(equivalent = false): void {
    this.#failedRetries += 1;
    if (equivalent) {
      this.#repeatedEquivalentCommands += 1;
    }
  }

  public recordRecoveryAttempt(): void {
    this.#recoveryAttempts += 1;
  }

  public recordTokens(input: {
    readonly completionTokens?: number;
    readonly reasoningTokens?: number;
  }): void {
    if (
      typeof input.completionTokens === "number" &&
      Number.isFinite(input.completionTokens) &&
      input.completionTokens > 0
    ) {
      this.#completionTokens += Math.round(input.completionTokens);
    }
    if (
      typeof input.reasoningTokens === "number" &&
      Number.isFinite(input.reasoningTokens) &&
      input.reasoningTokens > 0
    ) {
      this.#reasoningTokens += Math.round(input.reasoningTokens);
    }
  }

  public snapshot(nowMs: number = Date.now()): CodingPerformanceSnapshotV1 {
    const toolMsByName: Record<string, number> = {};
    for (const [name, ms] of this.#toolMsByName.entries()) {
      toolMsByName[name] = ms;
    }
    return {
      completionTokens: this.#completionTokens,
      duplicateFileReads: this.#duplicateFileReads,
      failedRetries: this.#failedRetries,
      phaseMs: { ...this.#phaseMs },
      reasoningTokens: this.#reasoningTokens,
      recoveryAttempts: this.#recoveryAttempts,
      repeatedEquivalentCommands: this.#repeatedEquivalentCommands,
      toolMsByName,
      totalFileReads: this.#totalFileReads,
      totalToolCalls: this.#totalToolCalls,
      totalWallMs: Math.max(0, Math.round(nowMs - this.#startedAtMs)),
      verificationMs: this.#verificationMs,
    };
  }
}
