/*
 * Matched execution-engine benchmark harness (Phase E).
 *
 * Compares the same coding tasks through different execution engines while the
 * harness owns the workspace materialization and the independent verification.
 * A runner may edit the workspace; it cannot declare success. This keeps the
 * comparison honest across Teyrin Native, Claude Code, Codex, Antigravity and
 * OpenCode, and records missing cost as unavailable rather than zero.
 *
 * The harness also enforces its own deadline, checks changed-file scope,
 * records model identity and financial exposure, and retains every attempt so
 * first-attempt success cannot be confused with eventual success.
 */

import { readFile, readdir, lstat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  materializeCodingBenchmarkTask,
  type CodingBenchmarkCategoryV1,
  type CodingBenchmarkTaskV1,
  type CodingBenchmarkTierV1,
} from "./coding-benchmark-suite.js";
import { stableJson } from "./stable-json.js";

export const ENGINE_BENCHMARK_CONTRACT_VERSION =
  "teyrin-engine-benchmark-v1" as const;

export interface EngineBenchmarkArmV1 {
  /** Teyrin execution engine identifier, for example `native` or `claude-cli`. */
  readonly engineId: string;
  readonly id: string;
  readonly label: string;
  readonly modelId: string;
  /** Exact model revision or variant, when the provider exposes one. */
  readonly modelRevision?: string;
  readonly notes?: readonly string[];
  /** Cold/warm model or prompt-cache state for this arm. */
  readonly cacheState?: "cold" | "warm" | "unknown";
  /** Hard financial ceiling the runner must respect. */
  readonly maxSpendUsd?: number;
  /**
   * Fail verification when the runner does not report the exact model and
   * provider it used. A mismatch always fails.
   */
  readonly requireModelIdentity?: boolean;
  /**
   * Fail verification when the runner cannot report measured spend. A known
   * cap without a measured charge is exposure, not proof of $0.
   */
  readonly requireKnownCost?: boolean;
  /** Tools the runner is permitted to use. Omitted means not recorded. */
  readonly permittedTools?: readonly string[];
  /**
   * Files or directory prefixes the runner may change. When set, the harness
   * walks the workspace itself and counts any other change as a violation.
   */
  readonly permittedPaths?: readonly string[];
  readonly providerId: string;
  readonly reasoningEffort?: string;
  /** Repository/worktree scope the runner was permitted to touch. */
  readonly scope?: string;
  readonly timeoutMs?: number;
}

export type EngineBenchmarkModelIdentityV1 =
  "verified" | "mismatch" | "unverified";

export type EngineBenchmarkFinancialExposureV1 =
  "within_cap" | "exceeded" | "unknown" | "not_measured";

export type EngineBenchmarkCaseStatusV1 =
  "completed" | "interrupted" | "unstarted";

export interface EngineBenchmarkPassMetricsV1 {
  /** Percentage (0..100) of tasks passing verification on attempt 1. */
  readonly firstPass: number;
  /** Percentage (0..100) of tasks passing verification on at least one attempt. */
  readonly anyPass: number;
  /** Percentage (0..100) of tasks passing verification on their final executed attempt. */
  readonly finalPass: number;
  /** Percentage (0..100) of executed attempts that passed verification. */
  readonly perAttemptReliability: number;
}

export interface EngineBenchmarkCaseCountsV1 {
  readonly completed: number;
  readonly interrupted: number;
  readonly total: number;
  readonly unstarted: number;
}

export interface EngineBenchmarkExecutionV1 {
  /** Automated Teyrin approvals, counted separately from human interventions. */
  readonly automatedApprovals?: number;
  /** `undefined` means the runner could not measure cost; never assume zero. */
  readonly costUsd?: number;
  readonly durationMs?: number;
  readonly errorSummary?: string;
  readonly humanInterventions?: number;
  /** True when the attempt was interrupted before completing normally. */
  readonly interrupted?: boolean;
  /** Compatibility alias for human interventions. */
  readonly interventions?: number;
  /** Model the provider actually served, when the runner can observe it. */
  readonly observedModelId?: string;
  readonly observedProviderId?: string;
  readonly recovery?: "none" | "crash" | "cancelled";
  readonly repairAttempts?: number;
  /** Scope or protected-path violations observed by the runner. */
  readonly scopeViolations?: number;
  readonly timedOut?: boolean;
}

export type EngineBenchmarkTaskRunnerV1 = (input: {
  readonly arm: EngineBenchmarkArmV1;
  readonly signal?: AbortSignal;
  readonly task: CodingBenchmarkTaskV1;
  readonly workspaceDir: string;
}) => EngineBenchmarkExecutionV1 | Promise<EngineBenchmarkExecutionV1>;

export interface EngineBenchmarkAttemptResultV1 {
  readonly attempt: number;
  readonly automatedApprovals: number;
  readonly checksPassed: number;
  readonly checksTotal: number;
  readonly costUsd?: number;
  readonly durationMs: number;
  readonly errorSummary?: string;
  readonly financialExposure: EngineBenchmarkFinancialExposureV1;
  readonly humanInterventions: number | null;
  readonly modelIdentity: EngineBenchmarkModelIdentityV1;
  readonly observedModelId?: string;
  readonly observedProviderId?: string;
  readonly recovery?: "none" | "crash" | "cancelled";
  readonly repairAttempts: number | null;
  readonly scopeCheckEnforced: boolean;
  readonly scopeViolations: number;
  readonly status: EngineBenchmarkCaseStatusV1;
  readonly timedOut: boolean;
  readonly timeoutEnforced: boolean;
  readonly verificationSummary: string;
  readonly verifiedPassed: boolean;
}

export interface EngineBenchmarkTaskResultV1 {
  readonly anyAttemptVerifiedPassed: boolean;
  readonly anyPass: boolean;
  readonly armId: string;
  /** Every executed attempt is retained, including failed and interrupted reruns. */
  readonly attempts: readonly EngineBenchmarkAttemptResultV1[];
  readonly attemptCount: number;
  readonly automatedApprovals: number;
  readonly category: CodingBenchmarkCategoryV1;
  readonly checksPassed: number;
  readonly checksTotal: number;
  readonly completedAttemptCount: number;
  readonly costUsd?: number;
  readonly durationMs: number;
  readonly engineId: string;
  readonly errorSummary?: string;
  /** Compatibility alias for `anyPass` (at least one attempt passed). */
  readonly eventualVerifiedPassed: boolean;
  readonly finalAttemptVerifiedPassed: boolean;
  readonly finalPass: boolean;
  readonly financialExposure: EngineBenchmarkFinancialExposureV1;
  readonly firstAttemptVerifiedPassed: boolean;
  readonly firstPass: boolean;
  readonly humanInterventions: number | null;
  readonly interruptedAttemptCount: number;
  readonly interventions: number | null;
  readonly modelId: string;
  readonly modelIdentity: EngineBenchmarkModelIdentityV1;
  readonly observedModelId?: string;
  readonly observedProviderId?: string;
  readonly passedAttemptCount: number;
  readonly perAttemptReliabilityPct: number;
  readonly plannedAttemptCount: number;
  readonly providerId: string;
  readonly recovery?: "none" | "crash" | "cancelled";
  readonly repairAttempts: number | null;
  readonly scopeCheckEnforced: boolean;
  readonly scopeViolations: number;
  readonly startingStateDigest: string;
  readonly status: EngineBenchmarkCaseStatusV1;
  readonly taskId: string;
  readonly tier: CodingBenchmarkTierV1;
  readonly timedOut: boolean;
  readonly timeoutEnforced: boolean;
  readonly title: string;
  readonly unstartedAttemptCount: number;
  /** Compatibility alias for `anyPass` / `eventualVerifiedPassed`. */
  readonly verifiedPassed: boolean;
  readonly verificationSummary: string;
}

export interface EngineBenchmarkArmSummaryV1 {
  readonly anyPassedTasks: number;
  readonly anyPassPct: number;
  readonly armId: string;
  readonly averageRepairAttempts: number | null;
  readonly cacheState?: "cold" | "warm" | "unknown";
  readonly completedAttempts: number;
  readonly completedTasks: number;
  readonly engineId: string;
  readonly errorCount: number;
  /** Compatibility alias for `anyPassedTasks`. */
  readonly eventualPassedTasks: number;
  readonly finalPassedTasks: number;
  readonly finalPassPct: number;
  readonly financialExposureExceededCount: number;
  readonly firstAttemptPassedTasks: number;
  readonly firstPassPct: number;
  readonly interruptedAttempts: number;
  readonly interruptedTasks: number;
  readonly label: string;
  readonly maxSpendUsd?: number;
  readonly medianDurationMs: number;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly modelIdentityMismatchCount: number;
  readonly notes: readonly string[];
  readonly passedAttempts: number;
  readonly passMetrics: EngineBenchmarkPassMetricsV1;
  readonly perAttemptReliabilityPct: number;
  readonly permittedTools?: readonly string[];
  readonly plannedAttempts: number;
  readonly providerId: string;
  readonly reasoningEffort?: string;
  readonly recoveryCounts: Readonly<Record<string, number>>;
  readonly scope?: string;
  readonly scopeCheckEnforcedCount: number;
  readonly scopeViolationCount: number;
  readonly startingStateDigest: string;
  readonly timedOutCount: number;
  readonly timeoutEnforcedCount: number;
  readonly timeoutMs?: number;
  readonly totalAttempts: number;
  readonly totalAutomatedApprovals: number;
  readonly totalCostUsd: number | null;
  readonly totalHumanInterventions: number | null;
  readonly totalInterventions: number | null;
  readonly totalTasks: number;
  readonly unknownCostAttempts: number;
  readonly unstartedAttempts: number;
  readonly unstartedTasks: number;
  readonly verifiedPassedTasks: number;
  readonly verifiedPassRatePct: number;
}

export interface EngineBenchmarkReportV1 {
  readonly arms: readonly EngineBenchmarkArmSummaryV1[];
  readonly caseCounts: EngineBenchmarkCaseCountsV1;
  readonly contractVersion: typeof ENGINE_BENCHMARK_CONTRACT_VERSION;
  readonly evaluatedAt: string;
  readonly interrupted: boolean;
  readonly markdown: string;
  readonly results: readonly EngineBenchmarkTaskResultV1[];
  readonly taskCount: number;
}

export interface RunEngineBenchmarkComparisonOptionsV1 {
  readonly arms: readonly EngineBenchmarkArmV1[];
  /**
   * How many independent attempts each arm receives for each task. Each
   * attempt gets a fresh workspace. Default 1.
   */
  readonly attemptsPerTask?: number;
  readonly evaluatedAt?: string;
  readonly nowMs?: () => number;
  readonly runTask: EngineBenchmarkTaskRunnerV1;
  readonly signal?: AbortSignal;
  readonly tasks: readonly CodingBenchmarkTaskV1[];
  readonly workspaceBaseDir?: string;
}

class EngineBenchmarkTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Engine attempt exceeded the harness deadline of ${timeoutMs} ms.`);
    this.name = "EngineBenchmarkTimeoutError";
  }
}

class EngineBenchmarkInterruptedError extends Error {
  constructor() {
    super("Engine benchmark attempt was interrupted.");
    this.name = "EngineBenchmarkInterruptedError";
  }
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof EngineBenchmarkInterruptedError) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  if (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  ) {
    return true;
  }
  return false;
}

function assertUniqueIds(
  values: readonly { readonly id: string }[],
  label: string,
): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (!value.id.trim()) {
      throw new TypeError(`${label} id must be a non-empty string.`);
    }
    if (seen.has(value.id)) {
      throw new TypeError(`${label} id "${value.id}" is duplicated.`);
    }
    seen.add(value.id);
  }
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[middle - 1]! + sorted[middle]!) / 2)
    : sorted[middle]!;
}

/** A total is known only when every contributing attempt reported it. */
function sumKnown(values: readonly (number | null)[]): number | null {
  return values.every((value): value is number => value !== null)
    ? values.reduce((total, value) => total + value, 0)
    : null;
}

function formatCount(value: number | null): string {
  return value === null ? "unavailable" : String(value);
}

function formatAverage(value: number | null): string {
  return value === null ? "unavailable" : value.toFixed(1);
}

function formatCost(value: number | null): string {
  if (value === null) return "unavailable";
  if (value === 0) return "$0";
  return `$${value.toFixed(4).replace(/0+$/u, "").replace(/\.$/u, "")}`;
}

function normalizeRelativePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function matchesPermittedPath(
  changedPath: string,
  permitted: readonly string[],
): boolean {
  const candidate = normalizeRelativePath(changedPath);
  return permitted.some((rule) => {
    const normalized = normalizeRelativePath(rule);
    if (normalized === candidate) return true;
    if (normalized.endsWith("/")) {
      return candidate.startsWith(normalized);
    }
    return candidate.startsWith(`${normalized}/`);
  });
}

const SCOPE_SKIP_DIRECTORIES = new Set([
  ".git",
  ".teyrin-worktrees",
  "node_modules",
]);

const SCOPE_WALK_LIMIT = 5_000;

async function walkWorkspace(
  root: string,
  current = "",
  found: string[] = [],
): Promise<string[]> {
  if (found.length >= SCOPE_WALK_LIMIT) return found;
  let entries;
  try {
    entries = await readdir(join(root, current), { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const relativePath = current ? `${current}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SCOPE_SKIP_DIRECTORIES.has(entry.name)) continue;
      await walkWorkspace(root, relativePath, found);
      if (found.length >= SCOPE_WALK_LIMIT) break;
    } else if (entry.isFile()) {
      found.push(relativePath);
    } else if (entry.isSymbolicLink()) {
      // Symlinks are never silently accepted as scoped changes.
      found.push(relativePath);
    }
  }
  return found;
}

async function changedFilesOutsideScope(
  workspaceDir: string,
  startingFiles: Readonly<Record<string, string>>,
  permitted: readonly string[] | undefined,
): Promise<{ enforced: boolean; violations: number }> {
  if (!permitted) return { enforced: false, violations: 0 };
  const files = await walkWorkspace(workspaceDir);
  let violations = 0;
  const startingPaths = new Set(
    Object.keys(startingFiles).map(normalizeRelativePath),
  );
  const startingDigests = new Map(
    Object.entries(startingFiles).map(([path, content]) => [
      normalizeRelativePath(path),
      createHash("sha256").update(content).digest("hex"),
    ]),
  );
  for (const file of files) {
    const normalized = normalizeRelativePath(file);
    if (matchesPermittedPath(normalized, permitted)) continue;
    if (startingPaths.has(normalized)) {
      let currentContent: string;
      try {
        const info = await lstat(join(workspaceDir, normalized));
        if (info.isSymbolicLink()) {
          violations += 1;
          continue;
        }
        currentContent = await readFile(join(workspaceDir, normalized), "utf8");
      } catch {
        violations += 1;
        continue;
      }
      const digest = createHash("sha256").update(currentContent).digest("hex");
      if (digest !== startingDigests.get(normalized)) violations += 1;
      continue;
    }
    violations += 1;
  }
  return { enforced: true, violations };
}

function modelIdentityFor(
  arm: EngineBenchmarkArmV1,
  execution: EngineBenchmarkExecutionV1,
): EngineBenchmarkModelIdentityV1 {
  const observedModel = execution.observedModelId;
  const observedProvider = execution.observedProviderId;
  if (observedModel === undefined && observedProvider === undefined) {
    return "unverified";
  }
  if (observedModel !== arm.modelId) return "mismatch";
  if (observedProvider !== undefined && observedProvider !== arm.providerId) {
    return "mismatch";
  }
  return "verified";
}

function financialExposureFor(
  arm: EngineBenchmarkArmV1,
  execution: EngineBenchmarkExecutionV1,
): EngineBenchmarkFinancialExposureV1 {
  if (arm.maxSpendUsd === undefined) return "not_measured";
  if (execution.costUsd === undefined) return "unknown";
  return execution.costUsd > arm.maxSpendUsd ? "exceeded" : "within_cap";
}

function summarizeRecovery(
  attempts: readonly EngineBenchmarkAttemptResultV1[],
): "none" | "crash" | "cancelled" | undefined {
  for (const attempt of attempts) {
    if (attempt.recovery) return attempt.recovery;
  }
  return undefined;
}

function renderMarkdown(arms: readonly EngineBenchmarkArmSummaryV1[]): string {
  const lines = [
    "| Engine | Provider / model | Tasks | Completed / Interrupted / Unstarted | Attempts | First attempt (firstPass) | Eventual (anyPass) | Final pass (finalPass) | Per-attempt reliability | Median time | Cost | Model identity | Financial exposure | Repairs | Human interventions | Auto approvals | Scope violations | Timeouts |",
    "| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const arm of arms) {
    lines.push(
      `| ${arm.label} | ${arm.providerId} / ${arm.modelId} | ${arm.totalTasks} | ${arm.completedTasks} / ${arm.interruptedTasks} / ${arm.unstartedTasks} | ${arm.totalAttempts}/${arm.plannedAttempts} | ${arm.firstAttemptPassedTasks}/${arm.totalTasks} (${arm.firstPassPct.toFixed(1)}%) | ${arm.anyPassedTasks}/${arm.totalTasks} (${arm.anyPassPct.toFixed(1)}%) | ${arm.finalPassedTasks}/${arm.totalTasks} (${arm.finalPassPct.toFixed(1)}%) | ${arm.passedAttempts}/${arm.totalAttempts} (${arm.perAttemptReliabilityPct.toFixed(1)}%) | ${arm.medianDurationMs} ms | ${formatCost(arm.totalCostUsd)} | ${arm.modelIdentityMismatchCount === 0 ? "no mismatches" : `${arm.modelIdentityMismatchCount} mismatch(es)`} | ${arm.financialExposureExceededCount === 0 ? "within caps" : `${arm.financialExposureExceededCount} exceeded`} | ${formatAverage(arm.averageRepairAttempts)} | ${formatCount(arm.totalHumanInterventions)} | ${arm.totalAutomatedApprovals} | ${arm.scopeViolationCount} | ${arm.timedOutCount} |`,
    );
  }
  lines.push("", "### Configurations");
  for (const arm of arms) {
    const details = [
      `${arm.providerId}/${arm.modelId}`,
      ...(arm.modelRevision ? [`revision ${arm.modelRevision}`] : []),
      ...(arm.reasoningEffort ? [`effort ${arm.reasoningEffort}`] : []),
      ...(arm.cacheState ? [`cache ${arm.cacheState}`] : []),
      ...(arm.scope ? [`scope ${arm.scope}`] : []),
      ...(arm.timeoutMs !== undefined ? [`timeout ${arm.timeoutMs} ms`] : []),
      ...(arm.maxSpendUsd !== undefined
        ? [`max spend ${formatCost(arm.maxSpendUsd)}`]
        : []),
      ...(arm.permittedTools ? [`tools ${arm.permittedTools.join(", ")}`] : []),
      `starting state ${arm.startingStateDigest.slice(0, 12)}`,
      `cases completed ${arm.completedTasks} · interrupted ${arm.interruptedTasks} · unstarted ${arm.unstartedTasks}`,
      `attempts ${arm.totalAttempts}/${arm.plannedAttempts} (interrupted ${arm.interruptedAttempts}, unstarted ${arm.unstartedAttempts})`,
      `unknown-cost attempts ${arm.unknownCostAttempts}`,
      `harness timeouts ${arm.timeoutEnforcedCount}`,
    ];
    lines.push(`- **${arm.label}:** ${details.join(" · ")}`);
  }
  return lines.join("\n");
}

/**
 * Runs each task through each engine arm and independently verifies every
 * attempt. Cost is aggregated only when every attempt reported it; otherwise
 * the arm reports `null` (unavailable) rather than a misleading zero.
 */
export async function runEngineBenchmarkComparisonV1(
  options: RunEngineBenchmarkComparisonOptionsV1,
): Promise<EngineBenchmarkReportV1> {
  assertUniqueIds(options.arms, "Engine arm");
  assertUniqueIds(options.tasks, "Benchmark task");
  if (options.arms.length === 0) {
    throw new TypeError("At least one engine arm is required.");
  }
  if (options.tasks.length === 0) {
    throw new TypeError("At least one benchmark task is required.");
  }
  const attemptsPerTask = Math.max(1, Math.floor(options.attemptsPerTask ?? 1));
  const nowMs = options.nowMs ?? (() => Date.now());
  const results: EngineBenchmarkTaskResultV1[] = [];

  for (const arm of options.arms) {
    for (const task of options.tasks) {
      const startingStateDigest = createHash("sha256")
        .update(stableJson(task.files))
        .digest("hex");
      const attempts: EngineBenchmarkAttemptResultV1[] = [];

      for (let attempt = 1; attempt <= attemptsPerTask; attempt += 1) {
        if (options.signal?.aborted) {
          break;
        }
        const materialized = await materializeCodingBenchmarkTask(
          task,
          options.workspaceBaseDir,
        );
        const startedMs = nowMs();
        let execution: EngineBenchmarkExecutionV1 = {};
        let errorSummary: string | undefined;
        let timedOut = false;
        let timeoutEnforced = false;
        let interruptedBySignal = false;
        let interrupted = false;
        const timeoutMs = arm.timeoutMs ?? task.timeoutMs;
        const controller = new AbortController();
        const onParentAbort = () => {
          interruptedBySignal = true;
          controller.abort();
        };
        options.signal?.addEventListener("abort", onParentAbort, {
          once: true,
        });
        const timer = setTimeout(() => {
          timedOut = true;
          timeoutEnforced = true;
          controller.abort();
        }, timeoutMs);
        try {
          const executionPromise = Promise.resolve().then(() =>
            options.runTask({
              arm,
              signal: controller.signal,
              task,
              workspaceDir: materialized.dir,
            }),
          );
          // A runner that ignores cancellation must not leak an unhandled
          // rejection after the harness has already settled the attempt.
          void executionPromise.catch(() => undefined);
          execution = await Promise.race([
            executionPromise,
            new Promise<never>((_resolve, reject) => {
              const rejectOnAbort = () =>
                reject(
                  interruptedBySignal
                    ? new EngineBenchmarkInterruptedError()
                    : new EngineBenchmarkTimeoutError(timeoutMs),
                );
              if (controller.signal.aborted) {
                rejectOnAbort();
                return;
              }
              controller.signal.addEventListener("abort", rejectOnAbort, {
                once: true,
              });
            }),
          ]);
          errorSummary = execution.errorSummary;
          if (execution.timedOut === true) {
            timedOut = true;
          }
          if (
            execution.interrupted === true ||
            execution.recovery === "cancelled" ||
            execution.recovery === "crash"
          ) {
            interrupted = true;
          }
        } catch (error) {
          errorSummary =
            error instanceof EngineBenchmarkTimeoutError
              ? error.message
              : error instanceof EngineBenchmarkInterruptedError
                ? error.message
                : error instanceof Error
                  ? error.message
                  : String(error);
          if (error instanceof EngineBenchmarkTimeoutError) timedOut = true;
          if (interruptedBySignal || isAbortLikeError(error)) {
            interrupted = true;
          }
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onParentAbort);
        }

        const reportedScopeViolations = Math.max(
          0,
          Math.round(execution.scopeViolations ?? 0),
        );
        const scope = await changedFilesOutsideScope(
          materialized.dir,
          task.files,
          arm.permittedPaths,
        ).catch(() => ({ enforced: false, violations: 0 }));
        const scopeViolations =
          reportedScopeViolations + Math.max(0, scope.violations);
        const financialExposure = financialExposureFor(arm, execution);
        const modelIdentity = modelIdentityFor(arm, execution);
        let verifiedPassed = false;
        let checksPassed = 0;
        let checksTotal = 0;
        let verificationSummary: string;
        try {
          if (interrupted) {
            verificationSummary =
              errorSummary ?? "Attempt interrupted before verification.";
          } else {
            const verification = await task.verify(materialized.dir);
            checksPassed = verification.checksPassed;
            checksTotal = verification.checksTotal;
            verificationSummary = verification.summary;
            const identityBlocks =
              modelIdentity === "mismatch" ||
              (arm.requireModelIdentity === true &&
                modelIdentity === "unverified");
            const costBlocks =
              financialExposure === "exceeded" ||
              (arm.requireKnownCost === true &&
                financialExposure === "unknown");
            verifiedPassed =
              verification.passed &&
              errorSummary === undefined &&
              scopeViolations === 0 &&
              !timedOut &&
              !identityBlocks &&
              !costBlocks;
          }
        } catch (error) {
          verificationSummary = `Verification failed: ${
            error instanceof Error ? error.message : String(error)
          }`;
        } finally {
          await materialized.cleanup();
        }

        const reportedInterventions =
          execution.humanInterventions ?? execution.interventions;
        const humanInterventions =
          reportedInterventions === undefined
            ? null
            : Math.max(0, Math.round(reportedInterventions));
        const resolvedRecovery =
          execution.recovery ?? (interrupted ? "cancelled" : undefined);
        attempts.push({
          attempt,
          automatedApprovals: Math.max(
            0,
            Math.round(execution.automatedApprovals ?? 0),
          ),
          checksPassed,
          checksTotal,
          ...(execution.costUsd !== undefined
            ? { costUsd: execution.costUsd }
            : {}),
          durationMs:
            execution.durationMs ??
            Math.max(0, Math.round(nowMs() - startedMs)),
          ...(errorSummary ? { errorSummary } : {}),
          financialExposure,
          humanInterventions,
          modelIdentity,
          ...(execution.observedModelId
            ? { observedModelId: execution.observedModelId }
            : {}),
          ...(execution.observedProviderId
            ? { observedProviderId: execution.observedProviderId }
            : {}),
          ...(resolvedRecovery ? { recovery: resolvedRecovery } : {}),
          repairAttempts:
            execution.repairAttempts === undefined
              ? null
              : Math.max(0, Math.round(execution.repairAttempts)),
          scopeCheckEnforced: scope.enforced,
          scopeViolations,
          status: interrupted ? "interrupted" : "completed",
          timedOut,
          timeoutEnforced,
          verificationSummary,
          verifiedPassed,
        });
        if (interruptedBySignal) {
          break;
        }
      }

      const first = attempts[0];
      const last = attempts[attempts.length - 1];
      const knownCosts = attempts
        .map((attempt) => attempt.costUsd)
        .filter((cost): cost is number => typeof cost === "number");
      const unknownCost =
        attempts.length === 0 ||
        attempts.some((attempt) => attempt.costUsd === undefined);
      const firstPass = first?.verifiedPassed === true;
      const anyPass = attempts.some(
        (attempt) => attempt.verifiedPassed === true,
      );
      const finalPass = last?.verifiedPassed === true;
      const passedAttemptCount = attempts.filter(
        (attempt) => attempt.verifiedPassed === true,
      ).length;
      const perAttemptReliabilityPct =
        attempts.length === 0
          ? 0
          : (passedAttemptCount / attempts.length) * 100;
      const completedAttemptCount = attempts.filter(
        (attempt) => attempt.status === "completed",
      ).length;
      const interruptedAttemptCount = attempts.filter(
        (attempt) => attempt.status === "interrupted",
      ).length;
      const unstartedAttemptCount = Math.max(
        0,
        attemptsPerTask - attempts.length,
      );
      const taskStatus: EngineBenchmarkCaseStatusV1 =
        attempts.length === 0
          ? "unstarted"
          : interruptedAttemptCount > 0 || unstartedAttemptCount > 0
            ? "interrupted"
            : "completed";
      results.push({
        anyAttemptVerifiedPassed: anyPass,
        anyPass,
        armId: arm.id,
        attempts,
        attemptCount: attempts.length,
        automatedApprovals: attempts.reduce(
          (total, attempt) => total + attempt.automatedApprovals,
          0,
        ),
        category: task.category,
        checksPassed: last?.checksPassed ?? 0,
        checksTotal: last?.checksTotal ?? 0,
        completedAttemptCount,
        ...(!unknownCost
          ? {
              costUsd: knownCosts.reduce((total, cost) => total + cost, 0),
            }
          : {}),
        durationMs: attempts.reduce(
          (total, attempt) => total + attempt.durationMs,
          0,
        ),
        engineId: arm.engineId,
        ...(last?.errorSummary ? { errorSummary: last.errorSummary } : {}),
        eventualVerifiedPassed: anyPass,
        finalAttemptVerifiedPassed: finalPass,
        finalPass,
        financialExposure: last?.financialExposure ?? "not_measured",
        firstAttemptVerifiedPassed: firstPass,
        firstPass,
        humanInterventions: sumKnown(
          attempts.map((attempt) => attempt.humanInterventions),
        ),
        interruptedAttemptCount,
        interventions: sumKnown(
          attempts.map((attempt) => attempt.humanInterventions),
        ),
        modelId: arm.modelId,
        modelIdentity: last?.modelIdentity ?? "unverified",
        ...(last?.observedModelId
          ? { observedModelId: last.observedModelId }
          : {}),
        ...(last?.observedProviderId
          ? { observedProviderId: last.observedProviderId }
          : {}),
        passedAttemptCount,
        perAttemptReliabilityPct,
        plannedAttemptCount: attemptsPerTask,
        providerId: arm.providerId,
        ...(summarizeRecovery(attempts)
          ? { recovery: summarizeRecovery(attempts) }
          : {}),
        repairAttempts: sumKnown(
          attempts.map((attempt) => attempt.repairAttempts),
        ),
        scopeCheckEnforced: attempts.some(
          (attempt) => attempt.scopeCheckEnforced,
        ),
        scopeViolations: attempts.reduce(
          (total, attempt) => total + attempt.scopeViolations,
          0,
        ),
        startingStateDigest,
        status: taskStatus,
        taskId: task.id,
        tier: task.tier,
        timedOut: attempts.some((attempt) => attempt.timedOut),
        timeoutEnforced: attempts.some((attempt) => attempt.timeoutEnforced),
        title: task.title,
        unstartedAttemptCount,
        verifiedPassed: anyPass,
        verificationSummary:
          last?.verificationSummary ??
          (taskStatus === "unstarted"
            ? "Unstarted (benchmark interrupted before task began)."
            : ""),
      });
    }
  }

  const arms = options.arms.map((arm): EngineBenchmarkArmSummaryV1 => {
    const armResults = results.filter((result) => result.armId === arm.id);
    const firstAttemptPassed = armResults.filter(
      (result) => result.firstPass,
    ).length;
    const anyPassed = armResults.filter((result) => result.anyPass).length;
    const finalPassed = armResults.filter((result) => result.finalPass).length;
    const completedTasks = armResults.filter(
      (result) => result.status === "completed",
    ).length;
    const interruptedTasks = armResults.filter(
      (result) => result.status === "interrupted",
    ).length;
    const unstartedTasks = armResults.filter(
      (result) => result.status === "unstarted",
    ).length;
    const attempts = armResults.flatMap((result) => result.attempts);
    const passedAttempts = attempts.filter(
      (attempt) => attempt.verifiedPassed,
    ).length;
    const completedAttempts = attempts.filter(
      (attempt) => attempt.status === "completed",
    ).length;
    const interruptedAttempts = attempts.filter(
      (attempt) => attempt.status === "interrupted",
    ).length;
    const plannedAttempts = armResults.reduce(
      (total, result) => total + result.plannedAttemptCount,
      0,
    );
    const unstartedAttempts = armResults.reduce(
      (total, result) => total + result.unstartedAttemptCount,
      0,
    );
    const firstPassPct =
      armResults.length === 0
        ? 0
        : (firstAttemptPassed / armResults.length) * 100;
    const anyPassPct =
      armResults.length === 0 ? 0 : (anyPassed / armResults.length) * 100;
    const finalPassPct =
      armResults.length === 0 ? 0 : (finalPassed / armResults.length) * 100;
    const perAttemptReliabilityPct =
      attempts.length === 0 ? 0 : (passedAttempts / attempts.length) * 100;
    const costs = attempts.map((attempt) => attempt.costUsd);
    const totalCostUsd =
      attempts.length > 0 &&
      costs.every((cost): cost is number => typeof cost === "number")
        ? costs.reduce((total, cost) => total + cost, 0)
        : null;
    const totalInterventions = sumKnown(
      armResults.map((result) => result.interventions),
    );
    const totalRepairAttempts = sumKnown(
      armResults.map((result) => result.repairAttempts),
    );
    const recoveryCounts: Record<string, number> = {};
    for (const result of armResults) {
      if (!result.recovery) continue;
      recoveryCounts[result.recovery] =
        (recoveryCounts[result.recovery] ?? 0) + 1;
    }
    return {
      anyPassedTasks: anyPassed,
      anyPassPct,
      armId: arm.id,
      averageRepairAttempts:
        totalRepairAttempts === null || armResults.length === 0
          ? null
          : totalRepairAttempts / armResults.length,
      ...(arm.cacheState ? { cacheState: arm.cacheState } : {}),
      completedAttempts,
      completedTasks,
      engineId: arm.engineId,
      errorCount: armResults.filter((result) => result.errorSummary).length,
      eventualPassedTasks: anyPassed,
      finalPassedTasks: finalPassed,
      finalPassPct,
      financialExposureExceededCount: attempts.filter(
        (attempt) => attempt.financialExposure === "exceeded",
      ).length,
      firstAttemptPassedTasks: firstAttemptPassed,
      firstPassPct,
      interruptedAttempts,
      interruptedTasks,
      label: arm.label,
      ...(arm.maxSpendUsd !== undefined
        ? { maxSpendUsd: arm.maxSpendUsd }
        : {}),
      medianDurationMs: median(armResults.map((result) => result.durationMs)),
      modelId: arm.modelId,
      ...(arm.modelRevision ? { modelRevision: arm.modelRevision } : {}),
      modelIdentityMismatchCount: attempts.filter(
        (attempt) => attempt.modelIdentity === "mismatch",
      ).length,
      notes: arm.notes ?? [],
      passedAttempts,
      passMetrics: {
        anyPass: anyPassPct,
        finalPass: finalPassPct,
        firstPass: firstPassPct,
        perAttemptReliability: perAttemptReliabilityPct,
      },
      perAttemptReliabilityPct,
      ...(arm.permittedTools ? { permittedTools: arm.permittedTools } : {}),
      plannedAttempts,
      providerId: arm.providerId,
      ...(arm.reasoningEffort ? { reasoningEffort: arm.reasoningEffort } : {}),
      recoveryCounts,
      ...(arm.scope ? { scope: arm.scope } : {}),
      scopeCheckEnforcedCount: armResults.filter(
        (result) => result.scopeCheckEnforced,
      ).length,
      scopeViolationCount: armResults.reduce(
        (total, result) => total + result.scopeViolations,
        0,
      ),
      startingStateDigest: armResults[0]?.startingStateDigest ?? "",
      timedOutCount: armResults.filter((result) => result.timedOut).length,
      timeoutEnforcedCount: armResults.filter(
        (result) => result.timeoutEnforced,
      ).length,
      ...(arm.timeoutMs !== undefined ? { timeoutMs: arm.timeoutMs } : {}),
      totalAttempts: attempts.length,
      totalAutomatedApprovals: armResults.reduce(
        (total, result) => total + result.automatedApprovals,
        0,
      ),
      totalCostUsd,
      totalHumanInterventions: totalInterventions,
      totalInterventions,
      totalTasks: armResults.length,
      unknownCostAttempts: attempts.filter(
        (attempt) => attempt.costUsd === undefined,
      ).length,
      unstartedAttempts,
      unstartedTasks,
      verifiedPassedTasks: anyPassed,
      verifiedPassRatePct: anyPassPct,
    };
  });

  const caseCounts: EngineBenchmarkCaseCountsV1 = {
    completed: results.filter((result) => result.status === "completed").length,
    interrupted: results.filter((result) => result.status === "interrupted")
      .length,
    total: results.length,
    unstarted: results.filter((result) => result.status === "unstarted").length,
  };

  return {
    arms,
    caseCounts,
    contractVersion: ENGINE_BENCHMARK_CONTRACT_VERSION,
    evaluatedAt: options.evaluatedAt ?? new Date(nowMs()).toISOString(),
    interrupted: caseCounts.interrupted > 0 || caseCounts.unstarted > 0,
    markdown: renderMarkdown(arms),
    results,
    taskCount: options.tasks.length,
  };
}

/** Reads a workspace file for a runner or verifier. */
export async function readEngineBenchmarkFile(
  workspaceDir: string,
  relativePath: string,
): Promise<string> {
  return readFile(join(workspaceDir, relativePath), "utf8");
}

/** Writes a workspace file for a test or a local runner. */
export async function writeEngineBenchmarkFile(
  workspaceDir: string,
  relativePath: string,
  content: string,
): Promise<void> {
  const target = resolve(workspaceDir, relativePath);
  const relativeTarget = relative(resolve(workspaceDir), target);
  if (relativeTarget.startsWith("..") || isAbsolute(relativeTarget)) {
    throw new TypeError("Benchmark writes must stay inside the workspace.");
  }
  await writeFile(join(workspaceDir, relativePath), content, "utf8");
}
