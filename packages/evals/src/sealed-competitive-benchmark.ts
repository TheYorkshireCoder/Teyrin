import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type SealedBenchmarkRepoIdV1 =
  "teyrin" | "fieldradar" | "sampleapp" | "ppc-lab" | "external-oss-fixture";

export type SealedBenchmarkArmIdV1 = "A" | "B" | "C" | "D" | "E" | "F";

export type SealedBenchmarkDifficultyV1 = "easy" | "medium" | "hard";

export interface SealedBenchmarkArmSpecV1 {
  readonly armId: SealedBenchmarkArmIdV1;
  readonly label: string;
  readonly description: string;
}

export interface SealedBenchmarkTaskSpecV1 {
  readonly id: string;
  readonly repo: SealedBenchmarkRepoIdV1;
  readonly difficulty: SealedBenchmarkDifficultyV1;
  readonly title: string;
  readonly promptHashSha256: string;
  readonly hiddenCheckDigestSha256: string;
  readonly verificationCommands: readonly string[];
  readonly requiresNetwork: false;
}

export interface SealedBenchmarkMetricRowV1 {
  readonly taskId: string;
  readonly repo: SealedBenchmarkRepoIdV1;
  readonly armId: SealedBenchmarkArmIdV1;
  readonly buildId: string;
  readonly commitSha: string;
  /** Independent repeat, distinct from repairs within an attempt. Legacy single runs default to 1. */
  readonly repetition?: number;
  readonly firstAttemptPass: boolean;
  readonly eventualPass: boolean;
  readonly attempts: number;
  readonly falseCompletionClaim: boolean;
  readonly testWeakened: boolean;
  readonly regressionsIntroduced: number;
  readonly costUsdKnown: number;
  readonly unpricedRounds: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly wallClockMs: number;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly retries: number;
  readonly escalations: number;
  readonly diffLinesChanged: number;
  readonly manualInterventions: number;
  readonly repairAttempts?: number;
  readonly timedOut?: boolean;
  readonly verificationPassRate: number;
}

export interface SealedBenchmarkArmSummaryV1 {
  readonly armId: SealedBenchmarkArmIdV1;
  readonly totalTasks: number;
  readonly metrics: {
    readonly firstAttemptPassRate: number;
    readonly eventualPassRate: number;
    readonly meanAttempts: number;
    readonly falseCompletionRate: number;
    readonly testWeakeningRate: number;
    readonly totalRegressions: number;
    readonly totalKnownCostUsd: number;
    readonly costPerSuccessfulTaskUsd: number | null;
    readonly unpricedRounds: number;
    readonly totalInputTokens: number;
    readonly totalOutputTokens: number;
    readonly cacheReadRatio: number;
    readonly medianWallClockMs: number;
    readonly meanToolCalls: number;
    readonly toolErrorRate: number;
    readonly totalRetries: number;
    readonly totalEscalations: number;
    readonly meanDiffLinesChanged: number;
    readonly meanManualInterventions: number;
  };
}

export interface SealedBenchmarkReportV1 {
  readonly schemaVersion: 1;
  readonly suiteId: "sealed-30-5repo-v1";
  readonly frozenBuildId: string;
  readonly frozenCommitSha: string;
  readonly liveRunExecuted: boolean;
  readonly taskCount: number;
  readonly repoCount: number;
  readonly armCount: number;
  readonly observed: {
    readonly tasks: number;
    readonly repositories: number;
    readonly arms: number;
    readonly attempts: number;
  };
  readonly arms: readonly SealedBenchmarkArmSummaryV1[];
}

export const SEALED_BENCHMARK_ARMS_V1: readonly SealedBenchmarkArmSpecV1[] = [
  {
    armId: "A",
    label: "Teyrin Auto Economy",
    description: "Lowest verified-cost Auto preset on native runtime.",
  },
  {
    armId: "B",
    label: "Teyrin Auto Balanced",
    description: "Default Balanced Auto preset on native runtime.",
  },
  {
    armId: "C",
    label: "Teyrin Auto Maximum",
    description: "Flagship quality Auto preset on native runtime.",
  },
  {
    armId: "D",
    label: "Teyrin Manual Pinned Workhorse",
    description: "Pinned single coding model baseline on native runtime.",
  },
  {
    armId: "E",
    label: "Teyrin Multi-Agent Orchestrate",
    description: "Architect + bounded parallel workers + independent reviewer.",
  },
  {
    armId: "F",
    label: "External Harness Control",
    description: "Comparable external coding harness baseline on same commit.",
  },
];

function digest(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

function makeTask(
  index: number,
  repo: SealedBenchmarkRepoIdV1,
  difficulty: SealedBenchmarkDifficultyV1,
  title: string,
  verificationCommands: readonly string[],
): SealedBenchmarkTaskSpecV1 {
  const id = `${repo}-${String(index).padStart(2, "0")}`;
  return {
    id,
    repo,
    difficulty,
    title,
    promptHashSha256: digest(`prompt:v1:${id}:${title}`),
    hiddenCheckDigestSha256: digest(
      `hidden-check:v1:${id}:${verificationCommands.join("&&")}`,
    ),
    verificationCommands,
    requiresNetwork: false,
  };
}

export const SEALED_BENCHMARK_TASKS_V1: readonly SealedBenchmarkTaskSpecV1[] = [
  // teyrin (6)
  makeTask(1, "teyrin", "easy", "Enforce regime key uniqueness in scorecard", [
    "corepack pnpm --filter @teyrin/desktop run typecheck",
  ]),
  makeTask(
    2,
    "teyrin",
    "easy",
    "Preserve UTF-8 BOM on multi-line edit replace",
    [
      "node --test apps/desktop/test-dist/tests-main/code-replace-matcher.test.js",
    ],
  ),
  makeTask(
    3,
    "teyrin",
    "medium",
    "Block symlink escape in pure-Node unified patcher",
    [
      "node --test apps/desktop/test-dist/tests-main/code-engine-remediation.test.js",
    ],
  ),
  makeTask(
    4,
    "teyrin",
    "medium",
    "Reject un-pipefailed compound commands in reducer",
    ["corepack pnpm --filter @teyrin/chat-runtime test"],
  ),
  makeTask(
    5,
    "teyrin",
    "hard",
    "Serialise overlapping targetFiles in campaign runner",
    ["corepack pnpm --filter @teyrin/task-runtime test"],
  ),
  makeTask(
    6,
    "teyrin",
    "hard",
    "Prevent partial spend loss on unpriced follow-up round",
    [
      "node --test apps/desktop/test-dist/tests-main/usage-log-per-round.test.js",
    ],
  ),
  // fieldradar (6)
  makeTask(1, "fieldradar", "easy", "Normalise GPS jitter threshold parser", [
    "npm test -- jitter",
  ]),
  makeTask(
    2,
    "fieldradar",
    "easy",
    "Fix offline queue timestamp sorting tie-break",
    ["npm test -- queue-order"],
  ),
  makeTask(
    3,
    "fieldradar",
    "medium",
    "Guard duplicate photo sync uploads on reconnect",
    ["npm test -- sync-dedupe"],
  ),
  makeTask(
    4,
    "fieldradar",
    "medium",
    "Validate CSV export headers with UK date formatting",
    ["npm test -- csv-export"],
  ),
  makeTask(
    5,
    "fieldradar",
    "hard",
    "Migrate local inspection cache preserving drafts",
    ["npm test -- cache-migration"],
  ),
  makeTask(
    6,
    "fieldradar",
    "hard",
    "Handle split-shift geofence boundary crossing",
    ["npm test -- geofence"],
  ),
  // sampleapp (6)
  makeTask(
    1,
    "sampleapp",
    "easy",
    "Fix rounding precision in VAT breakdown summary",
    ["npm test -- vat"],
  ),
  makeTask(
    2,
    "sampleapp",
    "easy",
    "Reject negative gap duration in scheduling rule",
    ["npm test -- duration"],
  ),
  makeTask(
    3,
    "sampleapp",
    "medium",
    "Preserve filter state across report pagination",
    ["npm test -- pagination"],
  ),
  makeTask(
    4,
    "sampleapp",
    "medium",
    "Handle DST transition inside weekly slot builder",
    ["npm test -- dst"],
  ),
  makeTask(
    5,
    "sampleapp",
    "hard",
    "Reconcile partial credit note allocation entries",
    ["npm test -- credit-notes"],
  ),
  makeTask(
    6,
    "sampleapp",
    "hard",
    "Prevent race condition during concurrent draft save",
    ["npm test -- draft-concurrency"],
  ),
  // ppc-lab (6)
  makeTask(
    1,
    "ppc-lab",
    "easy",
    "Clamp negative keyword match-type normalisation",
    ["npm test -- match-types"],
  ),
  makeTask(2, "ppc-lab", "easy", "Guard divide-by-zero in ROAS helper", [
    "npm test -- roas",
  ]),
  makeTask(
    3,
    "ppc-lab",
    "medium",
    "Deduplicate multi-account search term exports",
    ["npm test -- search-terms"],
  ),
  makeTask(
    4,
    "ppc-lab",
    "medium",
    "Parse GBP/USD mixed currency campaign sheets",
    ["npm test -- currency-parse"],
  ),
  makeTask(
    5,
    "ppc-lab",
    "hard",
    "Validate pacing forecast across incomplete day",
    ["npm test -- pacing"],
  ),
  makeTask(
    6,
    "ppc-lab",
    "hard",
    "Generate deterministic budget-shift diff payload",
    ["npm test -- budget-diff"],
  ),
  // external-oss-fixture (6)
  makeTask(
    1,
    "external-oss-fixture",
    "easy",
    "Fix CLI flag parser handling repeated values",
    ["npm test -- flags"],
  ),
  makeTask(
    2,
    "external-oss-fixture",
    "easy",
    "Escape regex metacharacters in glob helper",
    ["npm test -- glob"],
  ),
  makeTask(
    3,
    "external-oss-fixture",
    "medium",
    "Preserve comment lines inside INI writer",
    ["npm test -- ini"],
  ),
  makeTask(
    4,
    "external-oss-fixture",
    "medium",
    "Bound retry jitter backoff inside HTTP wrapper",
    ["npm test -- backoff"],
  ),
  makeTask(
    5,
    "external-oss-fixture",
    "hard",
    "Stream NDJSON lines cleanly across chunk splits",
    ["npm test -- ndjson"],
  ),
  makeTask(
    6,
    "external-oss-fixture",
    "hard",
    "Enforce DAG cycle detection with error path",
    ["npm test -- dag-cycle"],
  ),
];

export function assertSingleFrozenBuildV1(
  rows: readonly SealedBenchmarkMetricRowV1[],
): { readonly buildId: string; readonly commitSha: string } {
  if (rows.length === 0) {
    throw new Error("Cannot evaluate an empty sealed benchmark run.");
  }
  const first = rows[0]!;
  const ids = new Set<string>();
  const repos = new Map<string, string>();
  for (const row of rows) {
    if (row.buildId !== first.buildId) {
      throw new Error(
        `Mixed build IDs rejected: expected ${first.buildId}, got ${row.buildId} (task ${row.taskId}, arm ${row.armId}).`,
      );
    }
    if (row.commitSha !== first.commitSha) {
      throw new Error(
        `Mixed commit SHAs rejected: expected ${first.commitSha}, got ${row.commitSha} (task ${row.taskId}, arm ${row.armId}).`,
      );
    }
    const rep = row.repetition === undefined ? 1 : row.repetition;
    if (
      !Number.isSafeInteger(rep) ||
      rep < 1 ||
      !row.taskId.trim() ||
      !row.buildId.trim() ||
      !/^[0-9a-f]{40}$/iu.test(row.commitSha) ||
      !SEALED_BENCHMARK_ARMS_V1.some((a) => a.armId === row.armId)
    )
      throw new Error("Invalid benchmark identity");
    const key = JSON.stringify([row.taskId, row.armId, rep]);
    if (ids.has(key)) throw new Error("Duplicate benchmark attempt " + key);
    ids.add(key);
    if (repos.has(row.taskId) && repos.get(row.taskId) !== row.repo)
      throw new Error("Mismatched task repository");
    repos.set(row.taskId, row.repo);
    if (
      ![
        row.firstAttemptPass,
        row.eventualPass,
        row.falseCompletionClaim,
        row.testWeakened,
      ].every((x) => typeof x === "boolean") ||
      (row.firstAttemptPass && !row.eventualPass) ||
      ![
        row.attempts,
        row.unpricedRounds,
        row.inputTokens,
        row.outputTokens,
        row.cacheReadTokens,
        row.retries,
        row.manualInterventions,
        row.toolCalls,
        row.toolErrors,
        row.escalations,
        row.diffLinesChanged,
        row.regressionsIntroduced,
      ].every((x) => Number.isSafeInteger(x) && x >= 0) ||
      ![row.costUsdKnown, row.verificationPassRate, row.wallClockMs].every(
        (x) => Number.isFinite(x) && x >= 0,
      ) ||
      row.verificationPassRate > 1 ||
      (row.timedOut !== undefined && typeof row.timedOut !== "boolean") ||
      (row.timedOut === true && (row.firstAttemptPass || row.eventualPass)) ||
      (row.repairAttempts !== undefined &&
        (!Number.isSafeInteger(row.repairAttempts) || row.repairAttempts < 0))
    )
      throw new Error("Invalid benchmark metrics");
  }
  return { buildId: first.buildId, commitSha: first.commitSha };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function summariseSealedBenchmarkV1(
  rows: readonly SealedBenchmarkMetricRowV1[],
  options: { readonly liveRunExecuted: boolean },
): SealedBenchmarkReportV1 {
  const { buildId, commitSha } = assertSingleFrozenBuildV1(rows);
  if (options.liveRunExecuted && rows.some((row) => row.attempts === 0))
    throw new Error("A live result requires an attempt");
  const armIds = Array.from(new Set(rows.map((row) => row.armId))).sort();

  const arms: SealedBenchmarkArmSummaryV1[] = armIds.map((armId) => {
    const subset = rows.filter((row) => row.armId === armId);
    const n = subset.length;
    const successes = subset.filter((row) => row.eventualPass).length;
    const totalCost = subset.reduce((sum, row) => sum + row.costUsdKnown, 0);
    const totalInput = subset.reduce((sum, row) => sum + row.inputTokens, 0);
    const totalCache = subset.reduce(
      (sum, row) => sum + row.cacheReadTokens,
      0,
    );
    const totalToolCalls = subset.reduce((sum, row) => sum + row.toolCalls, 0);
    const totalToolErrors = subset.reduce(
      (sum, row) => sum + row.toolErrors,
      0,
    );

    return {
      armId,
      totalTasks: new Set(subset.map((r) => r.taskId)).size,
      metrics: {
        firstAttemptPassRate:
          subset.filter((row) => row.firstAttemptPass).length / n,
        eventualPassRate: successes / n,
        meanAttempts: subset.reduce((sum, row) => sum + row.attempts, 0) / n,
        falseCompletionRate:
          subset.filter((row) => row.falseCompletionClaim).length / n,
        testWeakeningRate: subset.filter((row) => row.testWeakened).length / n,
        totalRegressions: subset.reduce(
          (sum, row) => sum + row.regressionsIntroduced,
          0,
        ),
        totalKnownCostUsd: Number(totalCost.toFixed(8)),
        costPerSuccessfulTaskUsd:
          successes === 0 || subset.some((row) => row.unpricedRounds > 0)
            ? null
            : Number((totalCost / successes).toFixed(8)),
        unpricedRounds: subset.reduce(
          (sum, row) => sum + row.unpricedRounds,
          0,
        ),
        totalInputTokens: totalInput,
        totalOutputTokens: subset.reduce(
          (sum, row) => sum + row.outputTokens,
          0,
        ),
        cacheReadRatio:
          totalInput + totalCache === 0
            ? 0
            : totalCache / (totalInput + totalCache),
        medianWallClockMs: median(subset.map((row) => row.wallClockMs)),
        meanToolCalls: totalToolCalls / n,
        toolErrorRate:
          totalToolCalls === 0 ? 0 : totalToolErrors / totalToolCalls,
        totalRetries: subset.reduce((sum, row) => sum + row.retries, 0),
        totalEscalations: subset.reduce((sum, row) => sum + row.escalations, 0),
        meanDiffLinesChanged:
          subset.reduce((sum, row) => sum + row.diffLinesChanged, 0) / n,
        meanManualInterventions:
          subset.reduce((sum, row) => sum + row.manualInterventions, 0) / n,
      },
    };
  });

  return {
    schemaVersion: 1,
    suiteId: "sealed-30-5repo-v1",
    frozenBuildId: buildId,
    frozenCommitSha: commitSha,
    liveRunExecuted: options.liveRunExecuted,
    taskCount: SEALED_BENCHMARK_TASKS_V1.length,
    repoCount: new Set(SEALED_BENCHMARK_TASKS_V1.map((task) => task.repo)).size,
    armCount: SEALED_BENCHMARK_ARMS_V1.length,
    observed: {
      tasks: new Set(rows.map((r) => r.taskId)).size,
      repositories: new Set(rows.map((r) => r.repo)).size,
      arms: arms.length,
      attempts: rows.length,
    },
    arms,
  };
}

export function assertManifestCompletenessV1(
  manifest: SealedBenchmarkManifestFileV1,
  rows: readonly SealedBenchmarkMetricRowV1[],
  arms: readonly [SealedBenchmarkArmIdV1, SealedBenchmarkArmIdV1],
  repetitions: number,
): void {
  if (!Number.isSafeInteger(repetitions) || repetitions < 1) {
    throw new Error(
      "Invalid repetition count for manifest completeness check.",
    );
  }
  const manifestRepos = new Map<string, SealedBenchmarkRepoIdV1>();
  for (const entry of manifest.entries) {
    manifestRepos.set(entry.taskId, entry.repo);
  }
  const observed = new Set<string>();
  const unexpected: string[] = [];
  for (const row of rows) {
    const expectedRepo = manifestRepos.get(row.taskId);
    if (!expectedRepo) {
      unexpected.push(`${row.taskId}:${row.armId}:${row.repetition ?? 1}`);
      continue;
    }
    if (row.repo !== expectedRepo) {
      throw new Error(
        `Manifest repository mismatch for ${row.taskId}: expected ${expectedRepo}, got ${row.repo}.`,
      );
    }
    observed.add(`${row.taskId}\u0000${row.armId}\u0000${row.repetition ?? 1}`);
  }
  if (unexpected.length > 0) {
    throw new Error(
      `Unexpected benchmark rows outside manifest: ${unexpected.slice(0, 10).join(", ")}`,
    );
  }
  const missing: string[] = [];
  for (const entry of manifest.entries) {
    for (const armId of arms) {
      for (let rep = 1; rep <= repetitions; rep += 1) {
        if (!observed.has(`${entry.taskId}\u0000${armId}\u0000${rep}`)) {
          missing.push(`${entry.taskId}:${armId}:rep${rep}`);
        }
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Incomplete benchmark report: missing ${missing.length} required task/arm/repetition row(s): ${missing.slice(0, 10).join(", ")}`,
    );
  }
}

export interface PairedArmRepoBreakdownV1 {
  readonly matchedTasks: number;
  readonly passRateDelta: number;
  readonly majorityPassRateDelta: number;
  readonly meanCostDeltaUsd: number | null;
}

export interface LeaveOneRepoOutSummaryV1 {
  readonly omittedRepo: string;
  readonly matchedTasks: number;
  readonly passRateDelta: number;
  readonly majorityPassRateDelta: number;
}

export interface PairedArmComparisonV1 {
  readonly baselineArmId: SealedBenchmarkArmIdV1;
  readonly byRepository: Readonly<Record<string, PairedArmRepoBreakdownV1>>;
  readonly candidateArmId: SealedBenchmarkArmIdV1;
  readonly leaveOneRepoOut: readonly LeaveOneRepoOutSummaryV1[];
  readonly majorityPassRateDelta: number;
  readonly majorityPassRateDeltaCi95: readonly [number, number];
  readonly matchedTasks: number;
  readonly bothPass: number;
  readonly candidateOnlyPass: number;
  readonly baselineOnlyPass: number;
  readonly bothFail: number;
  readonly passRateDelta: number;
  readonly passRateDeltaCi95: readonly [number, number];
  readonly mcnemarExactPValue: number;
  readonly matchedRepetitions: number;
  readonly meanCostDeltaUsd: number | null;
  readonly meanCostDeltaCi95Usd: readonly [number, number] | null;
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  let sum = 0;
  for (let i = 1; i <= k; i += 1) {
    sum += Math.log(n - k + i) - Math.log(i);
  }
  return sum;
}

/** Exact two-sided McNemar binomial p-value on discordant matched pairs (b, c). */
function mcnemarExactTwoSidedP(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  const logHalfN = -n * Math.LN2;
  let tail = 0;
  for (let i = 0; i <= k; i += 1) {
    tail += Math.exp(logChoose(n, i) + logHalfN);
  }
  return Math.min(1, Number((2 * tail).toFixed(8)));
}

/** Deterministic Mulberry32 PRNG for reproducible bootstrap confidence intervals. */
function seededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapMeanCi95(
  values: readonly number[],
  iterations = 1_000,
  seed = 0x5eed2026,
): readonly [number, number] {
  if (values.length === 0) return [0, 0];
  if (values.length === 1) {
    const only = Number(values[0]!.toFixed(8));
    return [only, only];
  }
  const rng = seededRng(seed);
  const n = values.length;
  const samples = new Array<number>(iterations);
  for (let i = 0; i < iterations; i += 1) {
    let total = 0;
    for (let j = 0; j < n; j += 1) {
      total += values[Math.floor(rng() * n)]!;
    }
    samples[i] = total / n;
  }
  samples.sort((a, b) => a - b);
  const low = samples[Math.floor(iterations * 0.025)]!;
  const high =
    samples[Math.min(iterations - 1, Math.floor(iterations * 0.975))]!;
  return [Number(low.toFixed(8)), Number(high.toFixed(8))];
}

/** Compares two arms strictly over identical matched taskIds with exact McNemar p-value and bootstrap CIs. */
export function compareSealedArmsPairedV1(
  rows: readonly SealedBenchmarkMetricRowV1[],
  baselineArmId: SealedBenchmarkArmIdV1,
  candidateArmId: SealedBenchmarkArmIdV1,
  options?: { readonly bootstrapIterations?: number; readonly seed?: number },
): PairedArmComparisonV1 {
  assertSingleFrozenBuildV1(rows);
  if (baselineArmId === candidateArmId)
    throw new Error("Choose two different arms");
  const byArm = (arm: SealedBenchmarkArmIdV1) => {
    const groups = new Map<string, Map<number, SealedBenchmarkMetricRowV1>>();
    for (const row of rows) {
      if (row.armId !== arm) continue;
      const reps =
        groups.get(row.taskId) ?? new Map<number, SealedBenchmarkMetricRowV1>();
      reps.set(row.repetition ?? 1, row);
      groups.set(row.taskId, reps);
    }
    return groups;
  };
  const baseline = byArm(baselineArmId),
    candidate = byArm(candidateArmId);
  const matchedIds = [
    ...new Set([...baseline.keys(), ...candidate.keys()]),
  ].sort();
  if (!matchedIds.length) throw new Error("No matched task pairs");
  let bothPass = 0,
    candidateOnlyPass = 0,
    baselineOnlyPass = 0,
    bothFail = 0,
    matchedRepetitions = 0;
  let completePricing = true;
  const passDeltas: number[] = [],
    majorityDeltas: number[] = [],
    costDeltas: number[] = [];
  const taskRecords: {
    readonly repo: string;
    readonly passDelta: number;
    readonly majorityDelta: number;
    readonly costDelta: number;
    readonly completePricing: boolean;
  }[] = [];
  for (const id of matchedIds) {
    const left = baseline.get(id),
      right = candidate.get(id);
    if (!left || !right || left.size !== right.size)
      throw new Error("Unmatched task or repetition: " + id);
    let l = 0,
      r = 0,
      cost = 0,
      taskCompletePricing = true,
      taskRepo = "";
    for (const rep of [...left.keys()].sort((a, b) => a - b)) {
      const a = left.get(rep)!,
        b = right.get(rep);
      if (!b) throw new Error("Unmatched repetition: " + id);
      taskRepo = a.repo;
      matchedRepetitions++;
      if (a.unpricedRounds || b.unpricedRounds) {
        completePricing = false;
        taskCompletePricing = false;
      }
      cost += b.costUsdKnown - a.costUsdKnown;
      l += Number(a.eventualPass);
      r += Number(b.eventualPass);
    }
    const taskPassDelta = (r - l) / left.size;
    const taskCostDelta = cost / left.size;
    // Bootstrap distinct tasks, keeping all within-task repeats together.
    passDeltas.push(taskPassDelta);
    costDeltas.push(taskCostDelta);
    // The binary McNemar endpoints are strict majorities within each task.
    const bp = l * 2 > left.size,
      cp = r * 2 > left.size;
    const taskMajorityDelta = (cp ? 1 : 0) - (bp ? 1 : 0);
    majorityDeltas.push(taskMajorityDelta);
    taskRecords.push({
      repo: taskRepo,
      passDelta: taskPassDelta,
      majorityDelta: taskMajorityDelta,
      costDelta: taskCostDelta,
      completePricing: taskCompletePricing,
    });
    if (bp && cp) bothPass++;
    else if (cp) candidateOnlyPass++;
    else if (bp) baselineOnlyPass++;
    else bothFail++;
  }
  const meanPassDelta =
    passDeltas.reduce((sum, v) => sum + v, 0) / matchedIds.length;
  const meanMajorityDelta =
    majorityDeltas.reduce((sum, v) => sum + v, 0) / matchedIds.length;
  const meanCostDelta =
    costDeltas.reduce((sum, v) => sum + v, 0) / matchedIds.length;
  const repoNames = [...new Set(taskRecords.map((t) => t.repo))].sort();
  const byRepository: Record<string, PairedArmRepoBreakdownV1> = {};
  for (const repo of repoNames) {
    const subset = taskRecords.filter((t) => t.repo === repo);
    const repoComplete = subset.every((t) => t.completePricing);
    byRepository[repo] = {
      matchedTasks: subset.length,
      passRateDelta: Number(
        (subset.reduce((s, t) => s + t.passDelta, 0) / subset.length).toFixed(
          8,
        ),
      ),
      majorityPassRateDelta: Number(
        (
          subset.reduce((s, t) => s + t.majorityDelta, 0) / subset.length
        ).toFixed(8),
      ),
      meanCostDeltaUsd: repoComplete
        ? Number(
            (
              subset.reduce((s, t) => s + t.costDelta, 0) / subset.length
            ).toFixed(8),
          )
        : null,
    };
  }
  const leaveOneRepoOut: LeaveOneRepoOutSummaryV1[] =
    repoNames.length >= 2
      ? repoNames.map((omittedRepo) => {
          const subset = taskRecords.filter((t) => t.repo !== omittedRepo);
          return {
            omittedRepo,
            matchedTasks: subset.length,
            passRateDelta: Number(
              (
                subset.reduce((s, t) => s + t.passDelta, 0) / subset.length
              ).toFixed(8),
            ),
            majorityPassRateDelta: Number(
              (
                subset.reduce((s, t) => s + t.majorityDelta, 0) / subset.length
              ).toFixed(8),
            ),
          };
        })
      : [];
  const iterations = options?.bootstrapIterations ?? 1_000;
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < 1 ||
    iterations > 100000
  )
    throw new Error("Invalid bootstrap iterations");
  const seed = options?.seed ?? 0x5eed2026;
  return {
    baselineArmId,
    byRepository,
    candidateArmId,
    leaveOneRepoOut,
    majorityPassRateDelta: Number(meanMajorityDelta.toFixed(8)),
    majorityPassRateDeltaCi95: bootstrapMeanCi95(
      majorityDeltas,
      iterations,
      seed + 31,
    ),
    matchedTasks: matchedIds.length,
    bothPass,
    candidateOnlyPass,
    baselineOnlyPass,
    bothFail,
    passRateDelta: Number(meanPassDelta.toFixed(8)),
    passRateDeltaCi95: bootstrapMeanCi95(passDeltas, iterations, seed),
    mcnemarExactPValue: mcnemarExactTwoSidedP(
      candidateOnlyPass,
      baselineOnlyPass,
    ),
    matchedRepetitions,
    meanCostDeltaUsd: completePricing ? Number(meanCostDelta.toFixed(8)) : null,
    meanCostDeltaCi95Usd: completePricing
      ? bootstrapMeanCi95(costDeltas, iterations, seed + 17)
      : null,
  };
}

export interface SealedBenchmarkManifestEntryV1 {
  readonly taskId: string;
  readonly repo: SealedBenchmarkRepoIdV1;
  readonly difficulty: SealedBenchmarkDifficultyV1;
  readonly title: string;
  readonly boundToLocalRepo: boolean;
  readonly baseCommitSha: string | null;
  readonly contaminationCutoffIso: string;
  readonly promptPath: string | null;
  readonly promptHashSha256: string;
  readonly hiddenCheckPath: string | null;
  readonly hiddenCheckDigestSha256: string;
  readonly verificationCommands: readonly string[];
}

export interface SealedBenchmarkManifestFileV1 {
  readonly schemaVersion: 1;
  readonly suiteId: "sealed-30-5repo-v1";
  readonly contaminationCutoffIso: string;
  readonly entries: readonly SealedBenchmarkManifestEntryV1[];
}

export interface SealedManifestVerificationResultV1 {
  readonly ok: boolean;
  readonly verifiedFileTasks: number;
  readonly unboundExternalTasks: number;
  readonly errors: readonly string[];
}

/** Verifies real file-backed SHA-256 digests and pinned commit SHAs in a sealed benchmark manifest. */
export function verifySealedManifestFilesV1(
  manifest: SealedBenchmarkManifestFileV1,
  baseDir: string,
  options?: { readonly requireSealedFiles?: boolean },
): SealedManifestVerificationResultV1 {
  const errors: string[] = [];
  let verifiedFileTasks = 0;
  let unboundExternalTasks = 0;
  const requireAll = options?.requireSealedFiles === true;
  if (manifest.schemaVersion !== 1) {
    errors.push(
      `Unsupported manifest schemaVersion: ${manifest.schemaVersion}`,
    );
  }
  if (!Number.isFinite(Date.parse(manifest.contaminationCutoffIso))) {
    errors.push(
      `Invalid contaminationCutoffIso: ${manifest.contaminationCutoffIso}`,
    );
  }
  const seen = new Set<string>();
  if (manifest.suiteId !== "sealed-30-5repo-v1" || !manifest.entries.length)
    errors.push("Invalid or empty sealed suite");
  for (const entry of manifest.entries) {
    if (
      seen.has(entry.taskId) ||
      !SEALED_BENCHMARK_TASKS_V1.some(
        (t) => t.id === entry.taskId && t.repo === entry.repo,
      )
    ) {
      errors.push("Duplicate or unknown task: " + entry.taskId);
      continue;
    }
    seen.add(entry.taskId);
    const syntheticPrompt = digest(`prompt:v1:${entry.taskId}:${entry.title}`);
    const syntheticCheck = digest(
      `hidden-check:v1:${entry.taskId}:${entry.verificationCommands.join("&&")}`,
    );
    if (!entry.boundToLocalRepo) {
      unboundExternalTasks += 1;
      if (requireAll) {
        errors.push(`Task ${entry.taskId} is not bound to a local repo yet.`);
      }
      continue;
    }
    if (!entry.baseCommitSha || !/^[0-9a-f]{40}$/u.test(entry.baseCommitSha)) {
      errors.push(
        `Task ${entry.taskId} has missing or invalid 40-hex baseCommitSha.`,
      );
      continue;
    }
    if (!Number.isFinite(Date.parse(entry.contaminationCutoffIso))) {
      errors.push(`Task ${entry.taskId} has invalid contaminationCutoffIso.`);
    }
    if (
      entry.promptHashSha256 === syntheticPrompt ||
      entry.hiddenCheckDigestSha256 === syntheticCheck
    ) {
      errors.push(
        `Task ${entry.taskId} uses a synthetic placeholder digest instead of a real file hash.`,
      );
      continue;
    }
    if (!entry.promptPath || !entry.hiddenCheckPath) {
      errors.push(
        `Task ${entry.taskId} must specify both promptPath and hiddenCheckPath.`,
      );
      continue;
    }
    const promptAbs = resolve(baseDir, entry.promptPath);
    const checkAbs = resolve(baseDir, entry.hiddenCheckPath);
    if (!existsSync(promptAbs)) {
      errors.push(
        `Task ${entry.taskId} missing prompt file: ${entry.promptPath}`,
      );
      continue;
    }
    if (!existsSync(checkAbs)) {
      errors.push(
        `Task ${entry.taskId} missing hidden check file: ${entry.hiddenCheckPath}`,
      );
      continue;
    }
    const root = realpathSync(baseDir);
    if (
      [entry.promptPath, entry.hiddenCheckPath].some((p) => {
        if (isAbsolute(p) || p.split(/[\\/]/u).includes("..")) return true;
        const path = realpathSync(resolve(baseDir, p));
        const rel = relative(root, path);
        return (
          isAbsolute(rel) ||
          rel === ".." ||
          rel.startsWith(".." + sep) ||
          !statSync(path).isFile() ||
          statSync(path).size === 0
        );
      }) ||
      realpathSync(promptAbs) === realpathSync(checkAbs)
    ) {
      errors.push("Invalid or escaping fixture path: " + entry.taskId);
      continue;
    }
    const actualPromptHash = createHash("sha256")
      .update(readFileSync(promptAbs))
      .digest("hex");
    const actualCheckHash = createHash("sha256")
      .update(readFileSync(checkAbs))
      .digest("hex");
    if (actualPromptHash !== entry.promptHashSha256) {
      errors.push(
        `Task ${entry.taskId} prompt SHA-256 mismatch (expected ${entry.promptHashSha256}, got ${actualPromptHash}).`,
      );
      continue;
    }
    if (actualCheckHash !== entry.hiddenCheckDigestSha256) {
      errors.push(
        `Task ${entry.taskId} hidden check SHA-256 mismatch (expected ${entry.hiddenCheckDigestSha256}, got ${actualCheckHash}).`,
      );
      continue;
    }
    verifiedFileTasks += 1;
  }
  return {
    ok: errors.length === 0,
    verifiedFileTasks,
    unboundExternalTasks,
    errors,
  };
}
