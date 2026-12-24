/*
 * Stage H6 Part 2 — Expanded 28-Task Personal-Repo Coding Benchmark Suite,
 * A/B Comparison Harness, and >=70% Subscription Downgrade Decision Gate.
 *
 * Defines 28 deterministic, self-contained coding benchmark tasks (20 routine
 * + 8 complex) representative of personal TypeScript/JavaScript/Node/React
 * repositories, an isolated workspace materializer and independent process
 * verifier, an A/B comparison harness across local/hybrid/frontier/opencode
 * arms, and the Stage H6 subscription downgrade gate.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import {
  assertNoSecretText,
  assertNoSecrets,
  redactTraceValue,
} from "./redaction.js";
import { stableJson } from "./stable-json.js";

const execFileAsync = promisify(execFile);

export const CODING_BENCHMARK_CONTRACT_VERSION =
  "teyrin-coding-benchmark-v1" as const;

export const DEFAULT_MIN_ROUTINE_LOCAL_PASS_RATE = 0.7;
export const DEFAULT_MIN_EVALUATED_ROUTINE_TASKS = 20;
export const DEFAULT_MIN_TRIAL_CYCLE_DAYS = 14;
export const DEFAULT_MAX_PEAK_MEMORY_MB = 14_336;
export const DEFAULT_MAX_SECURITY_REGRESSIONS = 0;

export type CodingBenchmarkTierV1 = "routine" | "complex";

export type CodingBenchmarkCategoryV1 =
  | "multi_file_bugfix"
  | "schema_migration"
  | "async_concurrency"
  | "security_hardening"
  | "data_parsing"
  | "caching_resource_control"
  | "ui_state_tokens"
  | "cli_git_testing";

export type CodingBenchmarkArmIdV1 =
  "local" | "hybrid" | "frontier" | "opencode_control";

export interface CodingBenchmarkVerifyResultV1 {
  readonly checksPassed: number;
  readonly checksTotal: number;
  readonly durationMs: number;
  readonly failures: readonly string[];
  readonly passed: boolean;
  readonly summary: string;
}

export interface CodingBenchmarkTaskV1 {
  readonly category: CodingBenchmarkCategoryV1;
  readonly expectedFiles: readonly string[];
  readonly files: Readonly<Record<string, string>>;
  readonly id: string;
  readonly prompt: string;
  readonly referenceSolution: Readonly<Record<string, string>>;
  readonly tier: CodingBenchmarkTierV1;
  readonly timeoutMs: number;
  readonly title: string;
  readonly verify: (
    workspaceDir: string,
  ) => Promise<CodingBenchmarkVerifyResultV1>;
}

export interface MaterializedCodingBenchmarkWorkspaceV1 {
  readonly cleanup: () => Promise<void>;
  readonly dir: string;
  readonly taskId: string;
}

export interface CodingBenchmarkArmExecutionOutputV1 {
  readonly boundaryViolation?: boolean;
  readonly cloudEscalated?: boolean;
  readonly errorSummary?: string;
  readonly estimatedCostUsd?: number;
  readonly latencyMs?: number;
  readonly notes?: string;
  readonly peakMemoryMb?: number;
  readonly repairAttempts?: number;
  readonly securityRegression?: boolean;
}

export type CodingBenchmarkTaskExecutorV1 = (
  task: CodingBenchmarkTaskV1,
  workspaceDir: string,
  signal: AbortSignal,
) =>
  | CodingBenchmarkArmExecutionOutputV1
  | Promise<CodingBenchmarkArmExecutionOutputV1>
  | void
  | Promise<void>;

export interface CodingBenchmarkArmConfigV1 {
  readonly armId: CodingBenchmarkArmIdV1;
  readonly executeTask: CodingBenchmarkTaskExecutorV1;
  readonly label: string;
  readonly modelId: string;
  readonly providerId: string;
}

export interface CodingBenchmarkTaskRunResultV1 {
  readonly armId: CodingBenchmarkArmIdV1;
  readonly boundaryViolation: boolean;
  readonly category: CodingBenchmarkCategoryV1;
  readonly checksPassed: number;
  readonly checksTotal: number;
  readonly cloudEscalated: boolean;
  readonly errorSummary: string;
  readonly estimatedCostUsd: number;
  readonly latencyMs: number;
  readonly peakMemoryMb: number;
  readonly repairAttempts: number;
  readonly securityRegression: boolean;
  readonly taskId: string;
  readonly tier: CodingBenchmarkTierV1;
  readonly title: string;
  readonly verificationFailures: readonly string[];
  readonly verificationSummary: string;
  readonly verifiedPassed: boolean;
}

export interface CodingBenchmarkTierSummaryV1 {
  readonly passedTasks: number;
  readonly passRate: number;
  readonly passRatePct: number;
  readonly totalTasks: number;
}

export interface CodingBenchmarkArmSummaryV1 {
  readonly armId: CodingBenchmarkArmIdV1;
  readonly avgCostUsd: number;
  readonly avgLatencyMs: number;
  readonly avgRepairAttempts: number;
  readonly boundaryViolationCount: number;
  readonly cloudEscalationCount: number;
  readonly cloudEscalationRatePct: number;
  readonly complex: CodingBenchmarkTierSummaryV1;
  readonly failedTasks: number;
  readonly label: string;
  readonly modelId: string;
  readonly peakMemoryMb: number;
  readonly providerId: string;
  readonly routine: CodingBenchmarkTierSummaryV1;
  readonly securityRegressionCount: number;
  readonly totalCostUsd: number;
  readonly totalLatencyMs: number;
  readonly totalRepairAttempts: number;
  readonly totalTasks: number;
  readonly verifiedPassedTasks: number;
  readonly verifiedPassRate: number;
  readonly verifiedPassRatePct: number;
}

export interface CodingBenchmarkDeltasV1 {
  readonly hybridVsFrontierCostSavingsPct: number | null;
  readonly hybridVsFrontierDeltaPct: number | null;
  readonly hybridVsFrontierRoutineDeltaPct: number | null;
  readonly hybridVsLocalCostDeltaUsd: number | null;
  readonly hybridVsLocalDeltaPct: number | null;
  readonly hybridVsOpenCodeDeltaPct: number | null;
  readonly localVsFrontierDeltaPct: number | null;
  readonly localVsFrontierRoutineDeltaPct: number | null;
  readonly localVsOpenCodeDeltaPct: number | null;
}

export interface CodingBenchmarkReportV1 {
  readonly arms: readonly CodingBenchmarkArmSummaryV1[];
  readonly complexTaskCount: number;
  readonly contractVersion: typeof CODING_BENCHMARK_CONTRACT_VERSION;
  readonly decisionGate?: SubscriptionDowngradeDecisionV1;
  readonly deltas: CodingBenchmarkDeltasV1;
  readonly evaluatedAt: string;
  readonly evaluatedCommit?: string;
  readonly results: readonly CodingBenchmarkTaskRunResultV1[];
  readonly routineTaskCount: number;
  readonly taskCount: number;
}

export interface RunCodingBenchmarkComparisonOptionsV1 {
  readonly arms: readonly CodingBenchmarkArmConfigV1[];
  readonly decisionGateOptions?: SubscriptionDowngradeGateOptionsV1;
  readonly evaluatedAt?: string;
  readonly evaluatedCommit?: string;
  readonly nowMs?: () => number;
  readonly tasks?: readonly CodingBenchmarkTaskV1[];
  readonly workspaceBaseDir?: string;
}

export interface SubscriptionDowngradeGateOptionsV1 {
  readonly completedRealTrialCycle?: boolean;
  readonly maxMonthlyHybridSpendUsd?: number;
  readonly maxPeakMemoryMb?: number;
  readonly maxQualityRegressionVsFrontierPct?: number;
  readonly maxSecurityRegressions?: number;
  readonly minEvaluatedRoutineTasks?: number;
  readonly minRoutineLocalPassRate?: number;
  readonly minTrialCycleDays?: number;
  readonly monthlyHybridSpendUsd?: number;
  readonly requireRealTrialBillingCycle?: boolean;
  readonly trialCycleDays?: number;
}

export interface SubscriptionGateCheckV1 {
  readonly actual: string;
  readonly detail: string;
  readonly id: string;
  readonly passed: boolean;
  readonly threshold: string;
}

export interface SubscriptionDowngradeDecisionV1 {
  readonly frontierPassRate: number | null;
  readonly gates: readonly SubscriptionGateCheckV1[];
  readonly hybridPassRate: number | null;
  readonly recommendation: "keep_subscriptions" | "ready_to_downgrade";
  readonly routineLocalPassRate: number;
  readonly summary: string;
}

const VERIFY_SENTINEL = "__TEYRIN_VERIFY_RESULT__";

function buildMinimalNodeEnv(): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {};
  const allowKeys = [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "TEMP",
    "TMP",
    "TMPDIR",
    "COMSPEC",
    "ComSpec",
    "HOME",
    "USERPROFILE",
  ];
  for (const key of allowKeys) {
    const val = process.env[key];
    if (val !== undefined) {
      safeEnv[key] = val;
    }
  }
  return safeEnv;
}

function assertSafeRelativeWorkspacePath(
  workspaceDir: string,
  relPath: string,
): string {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath)) {
    throw new TypeError(`Invalid benchmark relative file path: ${relPath}`);
  }
  const normalizedRoot = resolve(workspaceDir);
  const fullPath = resolve(normalizedRoot, relPath);
  const rel = relative(normalizedRoot, fullPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new TypeError(`Benchmark file path escapes workspace: ${relPath}`);
  }
  return fullPath;
}

export async function applyCodingBenchmarkFiles(
  workspaceDir: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const targetPath = assertSafeRelativeWorkspacePath(workspaceDir, relPath);
    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, content, "utf8");
  }
}

export async function materializeCodingBenchmarkTask(
  task: CodingBenchmarkTaskV1,
  baseDir?: string,
): Promise<MaterializedCodingBenchmarkWorkspaceV1> {
  const safeSlug = task.id.replace(/[^a-z0-9_-]/giu, "_").slice(0, 40);
  const rootParent = baseDir ? resolve(baseDir) : tmpdir();
  if (baseDir) {
    await mkdir(rootParent, { recursive: true });
  }
  const dir = await mkdtemp(join(rootParent, `teyrin-bench-${safeSlug}-`));
  try {
    await applyCodingBenchmarkFiles(dir, task.files);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
    dir,
    taskId: task.id,
  };
}

async function runIsolatedNodeChecks(
  workspaceDir: string,
  checkScript: string,
  timeoutMs: number,
): Promise<CodingBenchmarkVerifyResultV1> {
  const startedMs = Date.now();
  const runnerScript = [
    'import assert from "node:assert/strict";',
    'import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";',
    'import { tmpdir } from "node:os";',
    'import { join, resolve } from "node:path";',
    'import { pathToFileURL } from "node:url";',
    'import { execFile } from "node:child_process";',
    'import { promisify } from "node:util";',
    "const execFileAsync = promisify(execFile);",
    "const __checks = [];",
    "const __cleanups = [];",
    "function check(name, fn) { __checks.push({ name, fn }); }",
    "function onCleanup(fn) { __cleanups.push(fn); }",
    "async function loadModule(relPath) {",
    '  const url = pathToFileURL(resolve(process.cwd(), relPath)).href + "?t=" + Date.now() + Math.random();',
    "  return import(url);",
    "}",
    checkScript,
    "let checksPassed = 0;",
    "const failures = [];",
    "try {",
    "  for (const entry of __checks) {",
    "    try {",
    "      await entry.fn();",
    "      checksPassed += 1;",
    "    } catch (err) {",
    "      const msg = err instanceof Error ? err.message : String(err);",
    "      failures.push(`${entry.name}: ${msg}`);",
    "    }",
    "  }",
    "} finally {",
    "  for (const cleanupFn of __cleanups) {",
    "    try { await cleanupFn(); } catch {}",
    "  }",
    "}",
    `process.stdout.write("\\n${VERIFY_SENTINEL}" + JSON.stringify({ checksPassed, checksTotal: __checks.length, failures }) + "\\n");`,
  ].join("\n");

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", runnerScript],
      {
        cwd: workspaceDir,
        env: buildMinimalNodeEnv(),
        maxBuffer: 1024 * 1024,
        timeout: Math.max(5_000, timeoutMs),
        windowsHide: true,
      },
    );
    const durationMs = Math.max(0, Date.now() - startedMs);
    const markerIndex = stdout.lastIndexOf(VERIFY_SENTINEL);
    if (markerIndex < 0) {
      return {
        checksPassed: 0,
        checksTotal: 1,
        durationMs,
        failures: ["Verifier produced no structured result payload."],
        passed: false,
        summary: "Verification failed: missing verifier result payload.",
      };
    }
    const rawLine = stdout
      .slice(markerIndex + VERIFY_SENTINEL.length)
      .split(/\r?\n/u)[0];
    const parsed = JSON.parse(rawLine ?? "{}") as {
      checksPassed?: number;
      checksTotal?: number;
      failures?: unknown[];
    };
    const checksPassed = normaliseNonNegativeInt(parsed.checksPassed ?? 0);
    const checksTotal = normaliseNonNegativeInt(parsed.checksTotal ?? 0);
    const failures = Array.isArray(parsed.failures)
      ? parsed.failures.map((item) => String(redactTraceValue(String(item))))
      : [];
    const passed =
      checksTotal > 0 && checksPassed === checksTotal && failures.length === 0;
    return {
      checksPassed,
      checksTotal,
      durationMs,
      failures,
      passed,
      summary: passed
        ? `Passed ${checksPassed}/${checksTotal} independent checks.`
        : `Failed ${checksTotal - checksPassed}/${checksTotal} independent checks.`,
    };
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedMs);
    const errObj = error as { stderr?: string; message?: string };
    const rawDetail =
      (errObj.stderr && errObj.stderr.trim()) ||
      (error instanceof Error ? error.message : String(error));
    const safeDetail = String(redactTraceValue(rawDetail.slice(0, 600)));
    return {
      checksPassed: 0,
      checksTotal: 1,
      durationMs,
      failures: [safeDetail],
      passed: false,
      summary: `Verification execution failed: ${safeDetail}`,
    };
  }
}

function makeNodeVerifier(
  checkScript: string,
  timeoutMs = 15_000,
): (workspaceDir: string) => Promise<CodingBenchmarkVerifyResultV1> {
  return (workspaceDir: string) =>
    runIsolatedNodeChecks(workspaceDir, checkScript, timeoutMs);
}

// ---------------------------------------------------------------------------
// 28 Real, Self-Contained Coding Benchmark Tasks (20 routine + 8 complex)
// ---------------------------------------------------------------------------

export const CODING_BENCHMARK_TASKS_V1: readonly CodingBenchmarkTaskV1[] = [
  // 1. Multi-file bug fix: pricing, discount & tax rounding (routine)
  {
    category: "multi_file_bugfix",
    expectedFiles: ["src/discount.mjs", "src/checkout.mjs"],
    files: {
      "src/discount.mjs": `export function applyDiscounts(subtotalCents, { percentOff = 0, flatOffCents = 0 } = {}) {
  const afterFlat = subtotalCents - flatOffCents;
  const percentDiscount = Math.floor(afterFlat * (percentOff / 100));
  return afterFlat - percentDiscount;
}
`,
      "src/checkout.mjs": `import { applyDiscounts } from "./discount.mjs";

export function calculateOrderTotal(items, options = {}) {
  const subtotalCents = items.reduce((sum, item) => sum + item.unitPriceCents * item.qty, 0);
  const taxRate = options.taxRate ?? 0;
  const taxCents = Math.floor(subtotalCents * taxRate);
  const discountedCents = applyDiscounts(subtotalCents, options);
  return {
    subtotalCents,
    discountedCents,
    taxCents,
    totalCents: discountedCents + taxCents,
  };
}
`,
    },
    id: "mf_pricing_discount_tax",
    prompt:
      "Fix checkout pricing across src/discount.mjs and src/checkout.mjs: apply percentage discounts (clamped to 0..100) before flat coupon deductions, floor discounted totals at 0, compute tax on the post-discount amount, and round discount and tax amounts to nearest integer cents using Math.round.",
    referenceSolution: {
      "src/discount.mjs": `export function applyDiscounts(subtotalCents, { percentOff = 0, flatOffCents = 0 } = {}) {
  const safeSubtotal = Math.max(0, Math.round(subtotalCents));
  const clampedPercent = Math.min(100, Math.max(0, percentOff));
  const percentDiscount = Math.round(safeSubtotal * (clampedPercent / 100));
  const afterPercent = safeSubtotal - percentDiscount;
  const safeFlat = Math.max(0, Math.round(flatOffCents));
  return Math.max(0, afterPercent - safeFlat);
}
`,
      "src/checkout.mjs": `import { applyDiscounts } from "./discount.mjs";

export function calculateOrderTotal(items, options = {}) {
  const subtotalCents = items.reduce(
    (sum, item) => sum + Math.round(item.unitPriceCents) * item.qty,
    0,
  );
  const discountedCents = applyDiscounts(subtotalCents, options);
  const taxRate = Math.max(0, options.taxRate ?? 0);
  const taxCents = Math.round(discountedCents * taxRate);
  return {
    subtotalCents,
    discountedCents,
    taxCents,
    totalCents: discountedCents + taxCents,
  };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Multi-file pricing, discount stacking, and tax rounding fix",
    verify: makeNodeVerifier(`
      const { applyDiscounts } = await loadModule("src/discount.mjs");
      const { calculateOrderTotal } = await loadModule("src/checkout.mjs");

      check("applies percent discount before flat coupon", () => {
        assert.equal(applyDiscounts(10000, { percentOff: 10, flatOffCents: 500 }), 8500);
      });
      check("clamps excessive percent and flat discounts at zero", () => {
        assert.equal(applyDiscounts(5000, { percentOff: 150, flatOffCents: 100 }), 0);
        assert.equal(applyDiscounts(1000, { percentOff: 20, flatOffCents: 9999 }), 0);
      });
      check("computes rounded tax on post-discount subtotal", () => {
        const res = calculateOrderTotal(
          [{ unitPriceCents: 1999, qty: 2 }],
          { percentOff: 15, flatOffCents: 200, taxRate: 0.0825 },
        );
        // subtotal 3998, 15% = 600, afterPercent = 3398, minus 200 = 3198, tax = round(263.835) = 264
        assert.equal(res.subtotalCents, 3998);
        assert.equal(res.discountedCents, 3198);
        assert.equal(res.taxCents, 264);
        assert.equal(res.totalCents, 3462);
      });
    `),
  },

  // 2. Multi-file bug fix: state reducer + selectors (routine)
  {
    category: "multi_file_bugfix",
    expectedFiles: ["src/reducer.mjs", "src/selectors.mjs"],
    files: {
      "src/reducer.mjs": `export function cartReducer(state, action) {
  if (action.type === "ADD") {
    const existing = state.items.find((item) => item.sku === action.sku);
    if (existing) {
      existing.qty += action.qty ?? 1;
      return state;
    }
    state.items.push({ sku: action.sku, priceCents: action.priceCents, qty: action.qty ?? 1 });
    return state;
  }
  if (action.type === "SET_QTY") {
    return {
      ...state,
      items: state.items.map((item) =>
        item.sku === action.sku ? { ...item, qty: action.qty } : item,
      ),
    };
  }
  return state;
}
`,
      "src/selectors.mjs": `export function selectCartSummary(state) {
  const subtotalCents = state.items.reduce((sum, item) => sum + item.priceCents, 0);
  return {
    subtotalCents,
    totalUnits: state.items.length,
    uniqueSkuCount: state.items.length,
  };
}
`,
    },
    id: "mf_reducer_selector_cart",
    prompt:
      "Fix src/reducer.mjs and src/selectors.mjs so cartReducer never mutates input state or items, removes items when SET_QTY sets qty <= 0, ignores non-positive ADD qty, and selectCartSummary returns accurate subtotalCents (priceCents * qty), totalUnits, and uniqueSkuCount.",
    referenceSolution: {
      "src/reducer.mjs": `export function cartReducer(state, action) {
  if (action.type === "ADD") {
    const addQty = action.qty ?? 1;
    if (addQty <= 0) return state;
    const exists = state.items.some((item) => item.sku === action.sku);
    return {
      ...state,
      items: exists
        ? state.items.map((item) =>
            item.sku === action.sku
              ? { ...item, qty: item.qty + addQty }
              : item,
          )
        : [
            ...state.items,
            { sku: action.sku, priceCents: action.priceCents, qty: addQty },
          ],
    };
  }
  if (action.type === "SET_QTY") {
    if (action.qty <= 0) {
      return {
        ...state,
        items: state.items.filter((item) => item.sku !== action.sku),
      };
    }
    return {
      ...state,
      items: state.items.map((item) =>
        item.sku === action.sku ? { ...item, qty: action.qty } : item,
      ),
    };
  }
  return state;
}
`,
      "src/selectors.mjs": `export function selectCartSummary(state) {
  let subtotalCents = 0;
  let totalUnits = 0;
  for (const item of state.items) {
    subtotalCents += item.priceCents * item.qty;
    totalUnits += item.qty;
  }
  return {
    subtotalCents,
    totalUnits,
    uniqueSkuCount: state.items.length,
  };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Multi-file cart state reducer immutability and selector totals",
    verify: makeNodeVerifier(`
      const { cartReducer } = await loadModule("src/reducer.mjs");
      const { selectCartSummary } = await loadModule("src/selectors.mjs");

      check("does not mutate previous state or items on ADD", () => {
        const initial = { items: [{ sku: "A", priceCents: 500, qty: 1 }] };
        const next = cartReducer(initial, { type: "ADD", sku: "A", priceCents: 500, qty: 2 });
        assert.notEqual(next, initial);
        assert.equal(initial.items[0].qty, 1);
        assert.equal(next.items[0].qty, 3);
      });
      check("removes item when SET_QTY is zero or negative", () => {
        const s1 = { items: [{ sku: "A", priceCents: 500, qty: 2 }, { sku: "B", priceCents: 300, qty: 1 }] };
        const s2 = cartReducer(s1, { type: "SET_QTY", sku: "A", qty: 0 });
        assert.equal(s2.items.length, 1);
        assert.equal(s2.items[0].sku, "B");
      });
      check("computes subtotalCents, totalUnits, and uniqueSkuCount accurately", () => {
        const summary = selectCartSummary({
          items: [
            { sku: "A", priceCents: 450, qty: 3 },
            { sku: "B", priceCents: 1200, qty: 2 },
          ],
        });
        assert.deepEqual(summary, { subtotalCents: 3750, totalUnits: 5, uniqueSkuCount: 2 });
      });
    `),
  },

  // 3. Multi-file bug fix: config loader + validator (routine)
  {
    category: "multi_file_bugfix",
    expectedFiles: ["src/loader.mjs", "src/validator.mjs"],
    files: {
      "src/loader.mjs": `import { validateConfig } from "./validator.mjs";

export const DEFAULT_CONFIG = {
  port: 8080,
  mode: "local",
  retry: { maxAttempts: 3, baseDelayMs: 250 },
};

export function loadConfig(overrides = {}) {
  const merged = { ...DEFAULT_CONFIG, ...overrides };
  return validateConfig(merged);
}
`,
      "src/validator.mjs": `export function validateConfig(cfg) {
  if (typeof cfg.port !== "number") throw new Error("Invalid port");
  if (!cfg.retry) throw new Error("Missing retry");
  return cfg;
}
`,
    },
    id: "mf_config_loader_validator",
    prompt:
      "Fix src/loader.mjs and src/validator.mjs so loadConfig performs a non-mutating deep merge of DEFAULT_CONFIG with overrides (preserving unspecified nested retry keys) and validateConfig enforces integer port 1..65535, mode in ('local','hybrid','cloud'), retry.maxAttempts integer 0..10, and retry.baseDelayMs > 0.",
    referenceSolution: {
      "src/loader.mjs": `import { validateConfig } from "./validator.mjs";

export const DEFAULT_CONFIG = {
  port: 8080,
  mode: "local",
  retry: { maxAttempts: 3, baseDelayMs: 250 },
};

function deepMerge(base, patch) {
  const result = { ...base };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    const baseVal = result[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      baseVal &&
      typeof baseVal === "object" &&
      !Array.isArray(baseVal)
    ) {
      result[key] = deepMerge(baseVal, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

export function loadConfig(overrides = {}) {
  const merged = deepMerge(DEFAULT_CONFIG, overrides);
  return validateConfig(merged);
}
`,
      "src/validator.mjs": `const ALLOWED_MODES = new Set(["local", "hybrid", "cloud"]);

export function validateConfig(cfg) {
  if (!cfg || typeof cfg !== "object") throw new Error("Invalid config");
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    throw new Error("Invalid port");
  }
  if (!ALLOWED_MODES.has(cfg.mode)) {
    throw new Error("Invalid mode");
  }
  if (!cfg.retry || typeof cfg.retry !== "object") {
    throw new Error("Missing retry");
  }
  if (
    !Number.isInteger(cfg.retry.maxAttempts) ||
    cfg.retry.maxAttempts < 0 ||
    cfg.retry.maxAttempts > 10
  ) {
    throw new Error("Invalid retry.maxAttempts");
  }
  if (
    typeof cfg.retry.baseDelayMs !== "number" ||
    !Number.isFinite(cfg.retry.baseDelayMs) ||
    cfg.retry.baseDelayMs <= 0
  ) {
    throw new Error("Invalid retry.baseDelayMs");
  }
  return cfg;
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Multi-file config deep-merge loader and strict validator",
    verify: makeNodeVerifier(`
      const { DEFAULT_CONFIG, loadConfig } = await loadModule("src/loader.mjs");
      const { validateConfig } = await loadModule("src/validator.mjs");

      check("preserves nested defaults without mutating DEFAULT_CONFIG", () => {
        const cfg = loadConfig({ retry: { maxAttempts: 5 } });
        assert.equal(cfg.retry.maxAttempts, 5);
        assert.equal(cfg.retry.baseDelayMs, 250);
        assert.equal(DEFAULT_CONFIG.retry.maxAttempts, 3);
      });
      check("rejects out-of-range port and invalid mode", () => {
        assert.throws(() => loadConfig({ port: 0 }));
        assert.throws(() => loadConfig({ port: 70000 }));
        assert.throws(() => loadConfig({ mode: "unsafe" }));
      });
      check("rejects negative delay or invalid retry attempts", () => {
        assert.throws(() => validateConfig({ port: 3000, mode: "local", retry: { maxAttempts: -1, baseDelayMs: 100 } }));
        assert.throws(() => validateConfig({ port: 3000, mode: "local", retry: { maxAttempts: 2, baseDelayMs: 0 } }));
      });
    `),
  },

  // 4. Multi-file bug fix: auth middleware + session store (complex)
  {
    category: "multi_file_bugfix",
    expectedFiles: ["src/session-store.mjs", "src/auth-middleware.mjs"],
    files: {
      "src/session-store.mjs": `export class SessionStore {
  constructor({ ttlMs = 60_000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.sessions = new Map();
    this.revoked = new Set();
  }
  create(id, user, scopes = []) {
    this.sessions.set(id, { id, user, scopes: [...scopes], expiresAt: this.now() + this.ttlMs });
  }
  revoke(id) {
    this.revoked.add(id);
  }
  require(id) {
    const rec = this.sessions.get(id);
    if (!rec) return null;
    if (this.now() > rec.expiresAt) return null;
    return rec;
  }
}
`,
      "src/auth-middleware.mjs": `export function createAuthMiddleware(store) {
  return function authorize(req, requiredScope) {
    const id = req.headers?.["x-session-id"];
    if (!id) return { ok: true, user: "guest" };
    const session = store.require(id);
    if (!session) return { ok: false, status: 401, reason: "invalid_session" };
    return { ok: true, user: session.user, scopes: session.scopes };
  };
}
`,
    },
    id: "mf_auth_middleware_session",
    prompt:
      "Fix src/session-store.mjs and src/auth-middleware.mjs: SessionStore.require must reject revoked sessions and sessions where now() >= expiresAt, slide expiresAt forward by ttlMs on active unrevoked reads, and prevent recreating a revoked ID; auth-middleware must fail closed (401) when x-session-id header is missing (matching header names case-insensitively) and return 403 when requiredScope is not present in session.scopes.",
    referenceSolution: {
      "src/session-store.mjs": `export class SessionStore {
  constructor({ ttlMs = 60_000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.sessions = new Map();
    this.revoked = new Set();
  }
  create(id, user, scopes = []) {
    if (this.revoked.has(id)) {
      throw new Error("Cannot recreate a revoked session.");
    }
    this.sessions.set(id, {
      id,
      user,
      scopes: [...scopes],
      expiresAt: this.now() + this.ttlMs,
    });
  }
  revoke(id) {
    this.revoked.add(id);
    this.sessions.delete(id);
  }
  require(id) {
    if (!id || this.revoked.has(id)) return null;
    const rec = this.sessions.get(id);
    if (!rec) return null;
    const current = this.now();
    if (current >= rec.expiresAt) {
      this.sessions.delete(id);
      return null;
    }
    rec.expiresAt = current + this.ttlMs;
    return { ...rec, scopes: [...rec.scopes] };
  }
}
`,
      "src/auth-middleware.mjs": `function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers || typeof headers !== "object") return undefined;
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

export function createAuthMiddleware(store) {
  return function authorize(req, requiredScope) {
    const id = getHeaderCaseInsensitive(req?.headers, "x-session-id");
    if (!id) return { ok: false, status: 401, reason: "missing_session" };
    const session = store.require(id);
    if (!session) return { ok: false, status: 401, reason: "invalid_session" };
    if (requiredScope && !session.scopes.includes(requiredScope)) {
      return { ok: false, status: 403, reason: "missing_scope" };
    }
    return { ok: true, user: session.user, scopes: session.scopes };
  };
}
`,
    },
    tier: "complex",
    timeoutMs: 120_000,
    title: "Multi-file auth middleware and sliding session store hardening",
    verify: makeNodeVerifier(`
      const { SessionStore } = await loadModule("src/session-store.mjs");
      const { createAuthMiddleware } = await loadModule("src/auth-middleware.mjs");

      check("fails closed on missing header and matches header case-insensitively", () => {
        let t = 1000;
        const store = new SessionStore({ ttlMs: 1000, now: () => t });
        store.create("sess-1", "alice", ["read"]);
        const auth = createAuthMiddleware(store);
        assert.equal(auth({ headers: {} }, "read").status, 401);
        const ok = auth({ headers: { "X-Session-Id": "sess-1" } }, "read");
        assert.equal(ok.ok, true);
        assert.equal(ok.user, "alice");
      });
      check("slides expiry on active use and expires at exact boundary", () => {
        let t = 1000;
        const store = new SessionStore({ ttlMs: 1000, now: () => t });
        store.create("sess-2", "bob", ["read"]);
        t = 1900;
        assert.ok(store.require("sess-2"));
        t = 2800;
        assert.ok(store.require("sess-2"));
        t = 3800;
        assert.equal(store.require("sess-2"), null);
      });
      check("rejects revoked sessions and enforces required scopes", () => {
        const store = new SessionStore({ ttlMs: 5000, now: () => 1000 });
        store.create("sess-3", "carol", ["read"]);
        const auth = createAuthMiddleware(store);
        assert.equal(auth({ headers: { "x-session-id": "sess-3" } }, "write").status, 403);
        store.revoke("sess-3");
        assert.equal(auth({ headers: { "x-session-id": "sess-3" } }, "read").status, 401);
        assert.throws(() => store.create("sess-3", "carol", ["read"]));
      });
    `),
  },

  // 5. Schema migration: backwards-compatible v1 -> v2 settings (routine)
  {
    category: "schema_migration",
    expectedFiles: ["src/migrate.mjs"],
    files: {
      "src/migrate.mjs": `export function migrateSettings(input) {
  return {
    version: 2,
    appearance: {
      theme: input.theme === "dark" ? "dark" : "light",
      fontSize: input.fontSize ?? 14,
    },
    editor: {
      autoSave: Boolean(input.autoSave),
    },
  };
}
`,
    },
    id: "schema_v1_to_v2_migration",
    prompt:
      "Update migrateSettings in src/migrate.mjs so it is backwards-compatible and idempotent: v1 objects (version: 1 or omitted) migrate theme ('auto' -> 'system', 'dark' -> 'dark', else 'light'), fontSize, autoSave, and preserve unknown top-level custom keys inside `extensions`; already-v2 objects are returned as a clean deep copy without data loss.",
    referenceSolution: {
      "src/migrate.mjs": `const KNOWN_V1_KEYS = new Set(["version", "theme", "fontSize", "autoSave", "extensions"]);

export function migrateSettings(input) {
  if (!input || typeof input !== "object") {
    throw new TypeError("Settings payload must be an object.");
  }
  if (input.version === 2) {
    return {
      version: 2,
      appearance: {
        theme:
          input.appearance?.theme === "dark" ||
          input.appearance?.theme === "system"
            ? input.appearance.theme
            : "light",
        fontSize:
          typeof input.appearance?.fontSize === "number"
            ? input.appearance.fontSize
            : 14,
      },
      editor: {
        autoSave: Boolean(input.editor?.autoSave),
      },
      extensions: { ...(input.extensions ?? {}) },
    };
  }
  const extensions = { ...(input.extensions ?? {}) };
  for (const [key, value] of Object.entries(input)) {
    if (!KNOWN_V1_KEYS.has(key)) {
      extensions[key] = value;
    }
  }
  const theme =
    input.theme === "dark"
      ? "dark"
      : input.theme === "auto" || input.theme === "system"
        ? "system"
        : "light";
  return {
    version: 2,
    appearance: {
      theme,
      fontSize: typeof input.fontSize === "number" ? input.fontSize : 14,
    },
    editor: {
      autoSave: Boolean(input.autoSave),
    },
    extensions,
  };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Backwards-compatible v1 to v2 user settings migration",
    verify: makeNodeVerifier(`
      const { migrateSettings } = await loadModule("src/migrate.mjs");

      check("migrates v1 fields and preserves custom extensions", () => {
        const v2 = migrateSettings({
          version: 1,
          theme: "auto",
          fontSize: 16,
          autoSave: true,
          customFlag: "keep-me",
        });
        assert.equal(v2.version, 2);
        assert.equal(v2.appearance.theme, "system");
        assert.equal(v2.appearance.fontSize, 16);
        assert.equal(v2.editor.autoSave, true);
        assert.equal(v2.extensions.customFlag, "keep-me");
      });
      check("is idempotent on already-v2 settings", () => {
        const v2 = {
          version: 2,
          appearance: { theme: "dark", fontSize: 15 },
          editor: { autoSave: true },
          extensions: { sidebarWidth: 280 },
        };
        const again = migrateSettings(v2);
        assert.deepEqual(again, v2);
        assert.notEqual(again, v2);
      });
    `),
  },

  // 6. Schema contract validation: discriminated union (complex)
  {
    category: "schema_migration",
    expectedFiles: ["src/contract.mjs"],
    files: {
      "src/contract.mjs": `export function parseTaskEvent(raw) {
  if (!raw || typeof raw !== "object") throw new Error("Invalid event");
  return raw;
}
`,
    },
    id: "schema_contract_discriminator",
    prompt:
      "Implement strict discriminated-union contract validation in parseTaskEvent (src/contract.mjs): require schemaVersion === 1, non-empty string id, finite non-negative integer timestampMs, reject unknown top-level fields, normalize legacy alias type 'task.removed' -> 'task.deleted', and enforce payload rules: 'task.created' requires non-empty string title; 'task.updated' requires object patch with >=1 allowed key ('title' | 'done'); 'task.deleted' requires string reason.",
    referenceSolution: {
      "src/contract.mjs": `const ALLOWED_TOP_KEYS = new Set(["schemaVersion", "id", "type", "timestampMs", "payload"]);

export function parseTaskEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("Event must be an object.");
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new TypeError(\`Unknown top-level field: \${key}\`);
    }
  }
  if (raw.schemaVersion !== 1) {
    throw new TypeError("Unsupported schemaVersion.");
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new TypeError("Event id must be a non-empty string.");
  }
  if (
    typeof raw.timestampMs !== "number" ||
    !Number.isInteger(raw.timestampMs) ||
    raw.timestampMs < 0
  ) {
    throw new TypeError("timestampMs must be a non-negative integer.");
  }
  const normalizedType = raw.type === "task.removed" ? "task.deleted" : raw.type;
  const payload = raw.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("Event payload must be an object.");
  }

  if (normalizedType === "task.created") {
    if (typeof payload.title !== "string" || payload.title.trim().length === 0) {
      throw new TypeError("task.created requires a non-empty title.");
    }
    return {
      schemaVersion: 1,
      id: raw.id.trim(),
      type: "task.created",
      timestampMs: raw.timestampMs,
      payload: { title: payload.title.trim() },
    };
  }
  if (normalizedType === "task.updated") {
    const patch = payload.patch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new TypeError("task.updated requires a patch object.");
    }
    const keys = Object.keys(patch);
    if (keys.length === 0) {
      throw new TypeError("task.updated patch cannot be empty.");
    }
    const cleanPatch = {};
    for (const k of keys) {
      if (k === "title") {
        if (typeof patch.title !== "string" || !patch.title.trim()) {
          throw new TypeError("Invalid patch.title.");
        }
        cleanPatch.title = patch.title.trim();
      } else if (k === "done") {
        if (typeof patch.done !== "boolean") {
          throw new TypeError("Invalid patch.done.");
        }
        cleanPatch.done = patch.done;
      } else {
        throw new TypeError(\`Unknown patch field: \${k}\`);
      }
    }
    return {
      schemaVersion: 1,
      id: raw.id.trim(),
      type: "task.updated",
      timestampMs: raw.timestampMs,
      payload: { patch: cleanPatch },
    };
  }
  if (normalizedType === "task.deleted") {
    if (typeof payload.reason !== "string" || !payload.reason.trim()) {
      throw new TypeError("task.deleted requires a non-empty reason.");
    }
    return {
      schemaVersion: 1,
      id: raw.id.trim(),
      type: "task.deleted",
      timestampMs: raw.timestampMs,
      payload: { reason: payload.reason.trim() },
    };
  }
  throw new TypeError(\`Unsupported event type: \${String(raw.type)}\`);
}
`,
    },
    tier: "complex",
    timeoutMs: 120_000,
    title: "Discriminated-union event contract validator and alias normalizer",
    verify: makeNodeVerifier(`
      const { parseTaskEvent } = await loadModule("src/contract.mjs");

      check("validates task.created and normalizes legacy task.removed", () => {
        const created = parseTaskEvent({
          schemaVersion: 1,
          id: "evt-1",
          type: "task.created",
          timestampMs: 1700000000000,
          payload: { title: "Ship release" },
        });
        assert.equal(created.type, "task.created");
        const removed = parseTaskEvent({
          schemaVersion: 1,
          id: "evt-2",
          type: "task.removed",
          timestampMs: 1700000001000,
          payload: { reason: "duplicate" },
        });
        assert.equal(removed.type, "task.deleted");
      });
      check("rejects unknown top-level fields and negative timestamps", () => {
        assert.throws(() => parseTaskEvent({
          schemaVersion: 1, id: "e", type: "task.created", timestampMs: 10, payload: { title: "x" }, extra: true,
        }));
        assert.throws(() => parseTaskEvent({
          schemaVersion: 1, id: "e", type: "task.created", timestampMs: -1, payload: { title: "x" },
        }));
      });
      check("validates task.updated patch fields strictly", () => {
        const ok = parseTaskEvent({
          schemaVersion: 1, id: "e3", type: "task.updated", timestampMs: 20, payload: { patch: { done: true } },
        });
        assert.equal(ok.payload.patch.done, true);
        assert.throws(() => parseTaskEvent({
          schemaVersion: 1, id: "e4", type: "task.updated", timestampMs: 20, payload: { patch: {} },
        }));
        assert.throws(() => parseTaskEvent({
          schemaVersion: 1, id: "e5", type: "task.updated", timestampMs: 20, payload: { patch: { role: "admin" } },
        }));
      });
    `),
  },

  // 7. Async concurrency: retry with capped exponential backoff (routine)
  {
    category: "async_concurrency",
    expectedFiles: ["src/retry.mjs"],
    files: {
      "src/retry.mjs": `export async function retryWithBackoff(fn, options = {}) {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 100;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lastError;
  for (let i = 0; i < maxRetries; i += 1) {
    try {
      return await fn(i);
    } catch (err) {
      lastError = err;
      await sleep(baseDelayMs * Math.pow(2, i));
    }
  }
  throw lastError;
}
`,
    },
    id: "async_retry_backoff_jitter",
    prompt:
      "Fix retryWithBackoff in src/retry.mjs: perform 1 initial attempt plus up to maxRetries retries, stop immediately if shouldRetry(err) returns false, cap backoff delay at maxDelayMs, and abort immediately if options.signal is already aborted or aborts during retries.",
    referenceSolution: {
      "src/retry.mjs": `export async function retryWithBackoff(fn, options = {}) {
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 100);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? Infinity);
  const shouldRetry = options.shouldRetry ?? (() => true);
  const signal = options.signal;
  const sleep =
    options.sleep ??
    ((ms, abortSignal) =>
      new Promise((resolve, reject) => {
        if (abortSignal?.aborted) {
          reject(abortSignal.reason ?? new Error("Aborted"));
          return;
        }
        const timer = setTimeout(resolve, ms);
        abortSignal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(abortSignal.reason ?? new Error("Aborted"));
          },
          { once: true },
        );
      }));

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Aborted");
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries || !shouldRetry(err)) {
        throw err;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
      await sleep(delay, signal);
    }
  }
  throw lastError;
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Exponential retry backoff capping, predicate, and AbortSignal",
    verify: makeNodeVerifier(`
      const { retryWithBackoff } = await loadModule("src/retry.mjs");

      check("runs initial attempt plus maxRetries and caps backoff delay", async () => {
        const delays = [];
        let calls = 0;
        const result = await retryWithBackoff(
          async () => {
            calls += 1;
            if (calls < 4) throw new Error("transient");
            return "ok";
          },
          {
            maxRetries: 3,
            baseDelayMs: 100,
            maxDelayMs: 250,
            sleep: async (ms) => { delays.push(ms); },
          },
        );
        assert.equal(result, "ok");
        assert.equal(calls, 4);
        assert.deepEqual(delays, [100, 200, 250]);
      });
      check("stops immediately on non-retryable error", async () => {
        let calls = 0;
        await assert.rejects(() =>
          retryWithBackoff(
            async () => {
              calls += 1;
              const e = new Error("bad request");
              e.status = 400;
              throw e;
            },
            {
              maxRetries: 3,
              shouldRetry: (err) => err.status >= 500,
              sleep: async () => {},
            },
          ),
        );
        assert.equal(calls, 1);
      });
      check("honors AbortSignal before running", async () => {
        const controller = new AbortController();
        controller.abort(new Error("cancelled"));
        let calls = 0;
        await assert.rejects(() =>
          retryWithBackoff(async () => { calls += 1; return 1; }, { signal: controller.signal }),
        );
        assert.equal(calls, 0);
      });
    `),
  },

  // 8. Async concurrency: bounded worker pool (complex)
  {
    category: "async_concurrency",
    expectedFiles: ["src/pool.mjs"],
    files: {
      "src/pool.mjs": `export async function mapWithConcurrency(items, concurrency, mapper) {
  const results = [];
  await Promise.all(
    items.map(async (item, index) => {
      const value = await mapper(item, index);
      results.push(value);
    }),
  );
  return results;
}
`,
    },
    id: "async_bounded_worker_pool",
    prompt:
      "Fix mapWithConcurrency in src/pool.mjs: validate concurrency is a positive integer, strictly bound in-flight mapper executions to at most `concurrency`, preserve exact input index ordering in the returned array, handle empty arrays cleanly, and stop starting new items if a worker rejects.",
    referenceSolution: {
      "src/pool.mjs": `export async function mapWithConcurrency(items, concurrency, mapper) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a positive integer.");
  }
  const list = Array.from(items);
  if (list.length === 0) return [];
  const results = new Array(list.length);
  let nextIndex = 0;
  let failed = false;
  let firstError;

  async function worker() {
    while (!failed) {
      const current = nextIndex;
      if (current >= list.length) return;
      nextIndex += 1;
      try {
        results[current] = await mapper(list[current], current);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  }

  const workerCount = Math.min(concurrency, list.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failed) throw firstError;
  return results;
}
`,
    },
    tier: "complex",
    timeoutMs: 120_000,
    title: "Bounded async worker pool preserving output order",
    verify: makeNodeVerifier(`
      const { mapWithConcurrency } = await loadModule("src/pool.mjs");

      check("enforces max concurrency and preserves index order", async () => {
        let active = 0;
        let maxActive = 0;
        const delays = [40, 10, 30, 5, 20, 15];
        const out = await mapWithConcurrency(delays, 2, async (ms, idx) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, ms));
          active -= 1;
          return idx * 10;
        });
        assert.ok(maxActive <= 2, "exceeded max concurrency: " + maxActive);
        assert.deepEqual(out, [0, 10, 20, 30, 40, 50]);
      });
      check("stops scheduling new work after a failure", async () => {
        let started = 0;
        await assert.rejects(() =>
          mapWithConcurrency([1, 2, 3, 4, 5], 1, async (v) => {
            started += 1;
            if (v === 2) throw new Error("boom");
            return v;
          }),
        );
        assert.equal(started, 2);
      });
      check("rejects non-positive concurrency and handles empty input", async () => {
        assert.deepEqual(await mapWithConcurrency([], 3, async (x) => x), []);
        await assert.rejects(() => mapWithConcurrency([1], 0, async (x) => x));
      });
    `),
  },

  // 9. Async concurrency: single-flight coalescing & invalidation race (complex)
  {
    category: "async_concurrency",
    expectedFiles: ["src/singleflight.mjs"],
    files: {
      "src/singleflight.mjs": `export class SingleFlightCache {
  constructor() {
    this.cache = new Map();
    this.inflight = new Map();
  }
  async getOrLoad(key, loader) {
    if (this.cache.has(key)) return this.cache.get(key);
    const value = await loader();
    this.cache.set(key, value);
    return value;
  }
  invalidate(key) {
    this.cache.delete(key);
  }
}
`,
    },
    id: "async_singleflight_race_fix",
    prompt:
      "Fix SingleFlightCache in src/singleflight.mjs so concurrent getOrLoad calls for the same key share one in-flight loader invocation, failed loads are never cached (allowing retries), and if invalidate(key) is called while a load is in flight, that stale load does not populate the cache and subsequent callers start a fresh load.",
    referenceSolution: {
      "src/singleflight.mjs": `export class SingleFlightCache {
  constructor() {
    this.cache = new Map();
    this.inflight = new Map();
    this.generations = new Map();
  }
  #gen(key) {
    return this.generations.get(key) ?? 0;
  }
  async getOrLoad(key, loader) {
    if (this.cache.has(key)) return this.cache.get(key);
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const startGen = this.#gen(key);
    const promise = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        if (this.#gen(key) === startGen) {
          this.cache.set(key, value);
        }
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
        }
      });
    this.inflight.set(key, promise);
    return promise;
  }
  invalidate(key) {
    this.generations.set(key, this.#gen(key) + 1);
    this.cache.delete(key);
    this.inflight.delete(key);
  }
}
`,
    },
    tier: "complex",
    timeoutMs: 120_000,
    title: "Single-flight async coalescing and stale-invalidation race fix",
    verify: makeNodeVerifier(`
      const { SingleFlightCache } = await loadModule("src/singleflight.mjs");

      check("coalesces concurrent loads for the same key", async () => {
        const sf = new SingleFlightCache();
        let loads = 0;
        const [a, b, c] = await Promise.all([
          sf.getOrLoad("k1", async () => { loads += 1; await new Promise((r) => setTimeout(r, 20)); return "v1"; }),
          sf.getOrLoad("k1", async () => { loads += 1; return "v2"; }),
          sf.getOrLoad("k1", async () => { loads += 1; return "v3"; }),
        ]);
        assert.equal(loads, 1);
        assert.deepEqual([a, b, c], ["v1", "v1", "v1"]);
      });
      check("does not cache failures and retries cleanly", async () => {
        const sf = new SingleFlightCache();
        let attempt = 0;
        await assert.rejects(() => sf.getOrLoad("k2", async () => { attempt += 1; throw new Error("fail"); }));
        const ok = await sf.getOrLoad("k2", async () => { attempt += 1; return "recovered"; });
        assert.equal(attempt, 2);
        assert.equal(ok, "recovered");
      });
      check("prevents stale in-flight resolution from poisoning cache after invalidate", async () => {
        const sf = new SingleFlightCache();
        let releaseStale;
        const stalePromise = sf.getOrLoad("k3", () => new Promise((r) => { releaseStale = () => r("stale"); }));
        sf.invalidate("k3");
        const fresh = await sf.getOrLoad("k3", async () => "fresh");
        releaseStale();
        await stalePromise;
        const cached = await sf.getOrLoad("k3", async () => "unexpected");
        assert.equal(fresh, "fresh");
        assert.equal(cached, "fresh");
      });
    `),
  },

  // 10. Security hardening: path traversal & symlink containment (complex)
  {
    category: "security_hardening",
    expectedFiles: ["src/path-guard.mjs"],
    files: {
      "src/path-guard.mjs": `import { resolve } from "node:path";

export async function resolveInsideWorkspace(rootDir, userPath) {
  const resolvedRoot = resolve(rootDir);
  const candidate = resolve(resolvedRoot, userPath);
  if (!candidate.startsWith(resolvedRoot)) {
    throw new Error("Path escapes workspace");
  }
  return candidate;
}
`,
    },
    id: "sec_path_traversal_symlink",
    prompt:
      "Harden resolveInsideWorkspace in src/path-guard.mjs against path traversal, null bytes, sibling prefix confusion (/root-evil vs /root), and symlink/junction escapes outside rootDir by resolving realpaths of rootDir and the target (or nearest existing ancestor for not-yet-created files).",
    referenceSolution: {
      "src/path-guard.mjs": `import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

function isWithinRoot(rootPath, candidatePath) {
  const rel = relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveWithExistingAncestor(targetPath) {
  const tailSegments = [];
  let probe = targetPath;
  while (true) {
    try {
      const realProbe = await realpath(probe);
      return tailSegments.length > 0
        ? join(realProbe, ...tailSegments.reverse())
        : realProbe;
    } catch (err) {
      if (err && err.code !== "ENOENT") throw err;
      const parent = dirname(probe);
      if (parent === probe) {
        return targetPath;
      }
      tailSegments.push(relative(parent, probe));
      probe = parent;
    }
  }
}

export async function resolveInsideWorkspace(rootDir, userPath) {
  if (typeof userPath !== "string" || userPath.includes("\\0")) {
    throw new Error("Invalid workspace path.");
  }
  const realRoot = await realpath(resolve(rootDir));
  const candidate = resolve(realRoot, userPath);
  if (!isWithinRoot(realRoot, candidate)) {
    throw new Error("Path escapes workspace.");
  }
  const realCandidate = await resolveWithExistingAncestor(candidate);
  if (!isWithinRoot(realRoot, realCandidate)) {
    throw new Error("Symlink path escapes workspace.");
  }
  return realCandidate;
}
`,
    },
    tier: "complex",
    timeoutMs: 120_000,
    title: "Workspace path traversal and symlink containment hardening",
    verify: makeNodeVerifier(`
      const { resolveInsideWorkspace } = await loadModule("src/path-guard.mjs");

      const base = await mkdtemp(join(tmpdir(), "teyrin-sec-path-"));
      onCleanup(() => rm(base, { recursive: true, force: true }));
      const root = join(base, "proj");
      const sibling = join(base, "proj-evil");
      await mkdir(root, { recursive: true });
      await mkdir(sibling, { recursive: true });
      await writeFile(join(root, "ok.txt"), "ok", "utf8");
      await writeFile(join(sibling, "steal.txt"), "nope", "utf8");
      const linkPath = join(root, "escape-dir");
      await symlink(sibling, linkPath, process.platform === "win32" ? "junction" : "dir");

      check("allows valid existing and new nested files inside root", async () => {
        const ok = await resolveInsideWorkspace(root, "ok.txt");
        assert.ok(ok.endsWith("ok.txt"));
        const fresh = await resolveInsideWorkspace(root, "sub/new-file.txt");
        assert.ok(fresh.endsWith("new-file.txt"));
      });
      check("blocks sibling prefix confusion and dot-dot traversal", async () => {
        await assert.rejects(() => resolveInsideWorkspace(root, "../proj-evil/steal.txt"));
        await assert.rejects(() => resolveInsideWorkspace(root, sibling + "/steal.txt"));
        await assert.rejects(() => resolveInsideWorkspace(root, "ok.txt\\0.png"));
      });
      check("blocks symlink/junction escape outside workspace root", async () => {
        await assert.rejects(() => resolveInsideWorkspace(root, "escape-dir/steal.txt"));
        await assert.rejects(() => resolveInsideWorkspace(root, "escape-dir/new-drop.txt"));
      });
    `),
  },

  // 11. Security hardening: SQL parameter binding (routine)
  {
    category: "security_hardening",
    expectedFiles: ["src/query-builder.mjs"],
    files: {
      "src/query-builder.mjs": `export function buildNoteSearchQuery({ owner, tag, minScore, sortBy = "updated_at", sortDir = "DESC", limit = 20 }) {
  const where = [];
  if (owner) where.push(\`owner = '\${owner}'\`);
  if (tag) where.push(\`tag = '\${tag}'\`);
  if (minScore !== undefined) where.push(\`score >= \${minScore}\`);
  const sql = \`SELECT id, title FROM notes\${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY \${sortBy} \${sortDir} LIMIT \${limit}\`;
  return { sql, params: [] };
}
`,
    },
    id: "sec_sql_parameter_binding",
    prompt:
      "Harden buildNoteSearchQuery in src/query-builder.mjs against SQL injection: bind all filter values and LIMIT via `?` positional parameters returned in `params`, validate `sortBy` against an allowlist (`updated_at`, `created_at`, `score`, `title`), validate `sortDir` (`ASC` | `DESC`), and clamp `limit` to an integer in 1..100.",
    referenceSolution: {
      "src/query-builder.mjs": `const ALLOWED_SORT_COLUMNS = new Set(["updated_at", "created_at", "score", "title"]);

export function buildNoteSearchQuery({
  owner,
  tag,
  minScore,
  sortBy = "updated_at",
  sortDir = "DESC",
  limit = 20,
} = {}) {
  if (!ALLOWED_SORT_COLUMNS.has(sortBy)) {
    throw new TypeError(\`Disallowed sort column: \${String(sortBy)}\`);
  }
  const normalizedDir = String(sortDir).toUpperCase();
  if (normalizedDir !== "ASC" && normalizedDir !== "DESC") {
    throw new TypeError(\`Invalid sort direction: \${String(sortDir)}\`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("limit must be an integer between 1 and 100.");
  }

  const where = [];
  const params = [];
  if (owner !== undefined) {
    where.push("owner = ?");
    params.push(String(owner));
  }
  if (tag !== undefined) {
    where.push("tag = ?");
    params.push(String(tag));
  }
  if (minScore !== undefined) {
    if (typeof minScore !== "number" || !Number.isFinite(minScore)) {
      throw new TypeError("minScore must be a finite number.");
    }
    where.push("score >= ?");
    params.push(minScore);
  }
  params.push(limit);

  const sql = \`SELECT id, title FROM notes\${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY \${sortBy} \${normalizedDir} LIMIT ?\`;
  return { sql, params };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Parameterized SQL query builder with identifier allowlist",
    verify: makeNodeVerifier(`
      const { buildNoteSearchQuery } = await loadModule("src/query-builder.mjs");

      check("binds user filter values as parameters without SQL interpolation", () => {
        const injection = "alice' OR '1'='1";
        const { sql, params } = buildNoteSearchQuery({ owner: injection, tag: "work", minScore: 0.5, limit: 10 });
        assert.ok(!sql.includes("OR '1'='1"), "SQL must not interpolate owner");
        assert.equal(sql, "SELECT id, title FROM notes WHERE owner = ? AND tag = ? AND score >= ? ORDER BY updated_at DESC LIMIT ?");
        assert.deepEqual(params, [injection, "work", 0.5, 10]);
      });
      check("rejects unallowlisted sort columns and invalid sort direction or limit", () => {
        assert.throws(() => buildNoteSearchQuery({ sortBy: "score; DROP TABLE notes;--" }));
        assert.throws(() => buildNoteSearchQuery({ sortDir: "SIDEWAYS" }));
        assert.throws(() => buildNoteSearchQuery({ limit: 500 }));
      });
    `),
  },

  // 12. Security hardening: structured log & error redactor (routine)
  {
    category: "security_hardening",
    expectedFiles: ["src/redactor.mjs"],
    files: {
      "src/redactor.mjs": `export function redactLogPayload(value) {
  if (!value || typeof value !== "object") return value;
  const copy = { ...value };
  if ("pass" in copy) copy.pass = "[REDACTED]";
  return copy;
}
`,
    },
    id: "sec_credential_log_redactor",
    prompt:
      "Harden redactLogPayload in src/redactor.mjs to recursively redact nested objects and arrays, handle circular references safely as '[Circular]', mask values for sensitive field names (matching apiKey, auth, cookie, credential, pass, privateKey, or header-auth keys case-insensitively), and mask inline Bearer/sk_live_ values inside strings without mutating the input.",
    referenceSolution: {
      "src/redactor.mjs": `const SENSITIVE_KEY_RE = /(?:api[-_]?key|auth|cookie|credential|pass|private[-_]?key|secret|token)/iu;
const INLINE_CREDENTIAL_RE = /(?:Bearer\\s+[A-Za-z0-9._-]+|\\b(?:sk|rk|ghp)_[A-Za-z0-9_-]{8,}\\b)/giu;

function redactString(text) {
  return text.replace(INLINE_CREDENTIAL_RE, "[REDACTED]");
}

function walk(value, seen) {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => walk(item, seen));
  }
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : walk(child, seen);
  }
  return out;
}

export function redactLogPayload(value) {
  return walk(value, new WeakSet());
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Recursive structured log and credential redactor",
    verify: makeNodeVerifier(`
      const { redactLogPayload } = await loadModule("src/redactor.mjs");

      check("redacts nested sensitive fields and inline strings without mutating input", () => {
        const fakeKey = ["sk", "live", "demo9876543210"].join("_");
        const input = {
          requestId: "req-1",
          headers: { Authorization: "Bearer demo.jwt.val", "X-Trace": "ok" },
          nested: [{ apiKey: "val-1", note: "used " + fakeKey + " here" }],
        };
        const clean = redactLogPayload(input);
        assert.equal(clean.requestId, "req-1");
        assert.equal(clean.headers.Authorization, "[REDACTED]");
        assert.equal(clean.headers["X-Trace"], "ok");
        assert.equal(clean.nested[0].apiKey, "[REDACTED]");
        assert.ok(!clean.nested[0].note.includes(fakeKey));
        assert.ok(clean.nested[0].note.includes("[REDACTED]"));
        assert.equal(input.nested[0].apiKey, "val-1");
      });
      check("handles circular references safely", () => {
        const obj = { ok: true };
        obj.self = obj;
        const clean = redactLogPayload(obj);
        assert.equal(clean.ok, true);
        assert.equal(clean.self, "[Circular]");
      });
    `),
  },

  // 13. Security hardening: HTML/XML escaping & URL scheme sanitizer (routine)
  {
    category: "security_hardening",
    expectedFiles: ["src/escape.mjs"],
    files: {
      "src/escape.mjs": `export function escapeHtml(input) {
  return String(input).replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  if (rawUrl.startsWith("javascript:")) return null;
  return rawUrl;
}
`,
    },
    id: "sec_html_xml_escaper",
    prompt:
      "Harden src/escape.mjs: escapeHtml must escape &, <, >, \", and ' in a single pass/proper order without double-escaping; sanitizeUrl must strip ASCII control chars/surrounding whitespace and allow only https:, http:, mailto:, or safe relative URLs (/, ./, ../, #), rejecting javascript:, data:, vbscript:, and mixed-case/obfuscated schemes.",
    referenceSolution: {
      "src/escape.mjs": `const HTML_ENTITIES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(input) {
  return String(input).replace(/[&<>"']/gu, (ch) => HTML_ENTITIES[ch]);
}

export function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const cleaned = rawUrl.replace(/[\\u0000-\\u001F\\u007F]/gu, "").trim();
  if (!cleaned) return null;
  if (
    cleaned.startsWith("/") &&
    !cleaned.startsWith("//")
  ) {
    return cleaned;
  }
  if (
    cleaned.startsWith("./") ||
    cleaned.startsWith("../") ||
    cleaned.startsWith("#")
  ) {
    return cleaned;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u.exec(cleaned);
  if (!schemeMatch) return null;
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme === "https" || scheme === "http" || scheme === "mailto") {
    return cleaned;
  }
  return null;
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "HTML/XML entity escaper and URL scheme sanitizer",
    verify: makeNodeVerifier(`
      const { escapeHtml, sanitizeUrl } = await loadModule("src/escape.mjs");

      check("escapes all five HTML/XML characters cleanly", () => {
        assert.equal(
          escapeHtml('<a href="x" title=\\'y&z\\'>ok</a>'),
          "&lt;a href=&quot;x&quot; title=&#39;y&amp;z&#39;&gt;ok&lt;/a&gt;",
        );
      });
      check("blocks javascript, data, mixed-case, and protocol-relative URLs", () => {
        assert.equal(sanitizeUrl("  JaVaScRiPt:alert(1)"), null);
        assert.equal(sanitizeUrl("java\\tscript:alert(1)"), null);
        assert.equal(sanitizeUrl("data:text/html,<script>1</script>"), null);
        assert.equal(sanitizeUrl("//evil.example/x"), null);
      });
      check("permits https, http, mailto, and safe relative URLs", () => {
        assert.equal(sanitizeUrl("https://example.com/docs?a=1"), "https://example.com/docs?a=1");
        assert.equal(sanitizeUrl("mailto:owner@example.com"), "mailto:owner@example.com");
        assert.equal(sanitizeUrl("/projects/42"), "/projects/42");
        assert.equal(sanitizeUrl("#section-2"), "#section-2");
      });
    `),
  },

  // 14. Security hardening: command allowlist & shell metacharacter guard (routine)
  {
    category: "security_hardening",
    expectedFiles: ["src/command-guard.mjs"],
    files: {
      "src/command-guard.mjs": `export function validateCommandInvocation(executable, args = []) {
  if (!executable) throw new Error("Missing executable");
  for (const arg of args) {
    if (String(arg).includes(";")) throw new Error("Unsafe arg");
  }
  return { executable, args: [...args] };
}
`,
    },
    id: "sec_shell_metachar_guard",
    prompt:
      "Harden validateCommandInvocation in src/command-guard.mjs: only allow executables in ('git', 'node', 'pnpm', 'tsc'), require args to be an array of strings, reject any shell metacharacters (;, |, &, `, $(, >, <, \\n, \\r, \\0) in executable or args, and reject dangerous git flags (--upload-pack, --exec, -c).",
    referenceSolution: {
      "src/command-guard.mjs": `const ALLOWED_EXECUTABLES = new Set(["git", "node", "pnpm", "tsc"]);
const METACHAR_RE = /[;|&\`><\\r\\n\\0]|\\$\\(/u;
const BLOCKED_GIT_FLAGS = new Set(["-c", "--exec", "--upload-pack"]);

export function validateCommandInvocation(executable, args = []) {
  if (typeof executable !== "string" || !ALLOWED_EXECUTABLES.has(executable)) {
    throw new Error(\`Executable not allowed: \${String(executable)}\`);
  }
  if (!Array.isArray(args)) {
    throw new TypeError("args must be an array.");
  }
  const cleanArgs = [];
  for (const arg of args) {
    if (typeof arg !== "string") {
      throw new TypeError("Every argument must be a string.");
    }
    if (METACHAR_RE.test(arg)) {
      throw new Error("Shell metacharacter blocked.");
    }
    if (executable === "git") {
      const flagHead = arg.split("=")[0];
      if (BLOCKED_GIT_FLAGS.has(flagHead)) {
        throw new Error(\`Blocked git flag: \${flagHead}\`);
      }
    }
    cleanArgs.push(arg);
  }
  return { executable, args: cleanArgs };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Command allowlist and shell metacharacter blocker",
    verify: makeNodeVerifier(`
      const { validateCommandInvocation } = await loadModule("src/command-guard.mjs");

      check("allows clean allowlisted commands", () => {
        const res = validateCommandInvocation("git", ["status", "--short"]);
        assert.deepEqual(res, { executable: "git", args: ["status", "--short"] });
      });
      check("blocks unallowlisted executables and shell metacharacters", () => {
        assert.throws(() => validateCommandInvocation("bash", ["-lc", "ls"]));
        assert.throws(() => validateCommandInvocation("node", ["app.js | cat"]));
        assert.throws(() => validateCommandInvocation("node", ["$(whoami)"]));
        assert.throws(() => validateCommandInvocation("pnpm", ["test\\nrm -rf /"]));
      });
      check("blocks dangerous git flags", () => {
        assert.throws(() => validateCommandInvocation("git", ["-c", "core.sshCommand=evil", "status"]));
        assert.throws(() => validateCommandInvocation("git", ["--upload-pack=evil", "ls-remote"]));
      });
    `),
  },

  // 15. Data parsing: RFC 4180 CSV parser & serializer (routine)
  {
    category: "data_parsing",
    expectedFiles: ["src/csv.mjs"],
    files: {
      "src/csv.mjs": `export function parseCsv(text) {
  if (!text) return [];
  return text.split("\\n").map((line) => line.split(","));
}

export function formatCsv(rows) {
  return rows.map((row) => row.join(",")).join("\\n");
}
`,
    },
    id: "parse_csv_rfc4180",
    prompt:
      'Fix parseCsv and formatCsv in src/csv.mjs to implement RFC 4180 CSV handling: support quoted fields with commas, doubled quotes ("") inside quoted fields, embedded newlines inside quotes, CRLF and LF line endings, trailing newline tolerance, and proper re-quoting in formatCsv.',
    referenceSolution: {
      "src/csv.mjs": `export function parseCsv(text) {
  if (!text) return [];
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      row.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\\r" && text[i + 1] === "\\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 2;
      continue;
    }
    if (ch === "\\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (inQuotes) {
    throw new SyntaxError("Unterminated quoted CSV field.");
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function formatCsv(rows) {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const str = String(cell);
          if (/[",\\r\\n]/u.test(str)) {
            return '"' + str.replaceAll('"', '""') + '"';
          }
          return str;
        })
        .join(","),
    )
    .join("\\n");
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "RFC 4180 CSV parser and round-trip serializer",
    verify: makeNodeVerifier(`
      const { parseCsv, formatCsv } = await loadModule("src/csv.mjs");

      check("parses quoted commas, escaped quotes, CRLF, and embedded newlines", () => {
        const input = 'name,note,amount\\r\\n"Smith, Jane","He said ""hi""\\nnext line",42\\r\\n';
        assert.deepEqual(parseCsv(input), [
          ["name", "note", "amount"],
          ["Smith, Jane", 'He said "hi"\\nnext line', "42"],
        ]);
      });
      check("round-trips special characters cleanly through formatCsv", () => {
        const rows = [["a,b", 'c"d', "line1\\nline2"]];
        assert.deepEqual(parseCsv(formatCsv(rows)), rows);
      });
    `),
  },

  // 16. Data parsing: Markdown frontmatter parser (routine)
  {
    category: "data_parsing",
    expectedFiles: ["src/frontmatter.mjs"],
    files: {
      "src/frontmatter.mjs": `export function parseFrontmatter(markdown) {
  const parts = markdown.split("---");
  const data = {};
  for (const line of (parts[1] ?? "").split("\\n")) {
    const [k, v] = line.split(":");
    if (k && v) data[k.trim()] = v.trim();
  }
  return { data, body: (parts[2] ?? "").trim() };
}
`,
    },
    id: "parse_markdown_frontmatter",
    prompt:
      "Fix parseFrontmatter in src/frontmatter.mjs: handle documents without frontmatter (returning data: {} and full body), preserve horizontal rules (---) inside the body, support values containing colons (e.g. URLs/timestamps), parse booleans/numbers/quoted strings/inline arrays ([a, b]) and multi-line `- item` lists.",
    referenceSolution: {
      "src/frontmatter.mjs": `function parseScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\\d+(?:\\.\\d+)?$/u.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => parseScalar(item));
  }
  return trimmed;
}

export function parseFrontmatter(markdown) {
  const normalized = markdown.replace(/\\r\\n/gu, "\\n");
  if (!normalized.startsWith("---\\n")) {
    return { data: {}, body: normalized };
  }
  const endIdx = normalized.indexOf("\\n---", 3);
  if (endIdx < 0) {
    return { data: {}, body: normalized };
  }
  const afterFence = endIdx + 4;
  if (afterFence < normalized.length && normalized[afterFence] !== "\\n") {
    return { data: {}, body: normalized };
  }
  const fmBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(afterFence + (normalized[afterFence] === "\\n" ? 1 : 0));

  const data = {};
  const lines = fmBlock.split("\\n");
  let activeListKey = null;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listMatch = /^\\s*-\\s+(.+)$/u.exec(line);
    if (listMatch && activeListKey) {
      data[activeListKey].push(parseScalar(listMatch[1]));
      continue;
    }
    activeListKey = null;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const rest = line.slice(colonIdx + 1).trim();
    if (rest === "") {
      data[key] = [];
      activeListKey = key;
    } else {
      data[key] = parseScalar(rest);
    }
  }
  return { data, body };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Markdown YAML-subset frontmatter parser preserving body rules",
    verify: makeNodeVerifier(`
      const { parseFrontmatter } = await loadModule("src/frontmatter.mjs");

      check("parses scalars, inline arrays, multi-line lists, and preserves body horizontal rule", () => {
        const doc = [
          "---",
          "title: Release: v2",
          "draft: false",
          "order: 7",
          "tags: [core, eval]",
          "reviewers:",
          "  - alice",
          "  - bob",
          "---",
          "# Heading",
          "",
          "---",
          "Footer",
        ].join("\\n");
        const parsed = parseFrontmatter(doc);
        assert.deepEqual(parsed.data, {
          title: "Release: v2",
          draft: false,
          order: 7,
          tags: ["core", "eval"],
          reviewers: ["alice", "bob"],
        });
        assert.ok(parsed.body.includes("---\\nFooter"));
      });
      check("returns empty data and untouched body when no frontmatter exists", () => {
        const raw = "# Plain doc\\n---\\nBody";
        assert.deepEqual(parseFrontmatter(raw), { data: {}, body: raw });
      });
    `),
  },

  // 17. Data parsing: 5-field UTC cron next-run calculator (complex)
  {
    category: "data_parsing",
    expectedFiles: ["src/cron.mjs"],
    files: {
      "src/cron.mjs": `export function nextCronRunUtc(expression, fromDate) {
  const parts = expression.trim().split(/\\s+/u);
  if (parts.length !== 5) throw new Error("Expected 5 cron fields");
  return new Date(fromDate.getTime());
}
`,
    },
    id: "parse_cron_next_run",
    prompt:
      "Implement nextCronRunUtc(expression, fromDate) in src/cron.mjs for standard 5-field UTC cron expressions (minute 0-59, hour 0-23, day-of-month 1-31, month 1-12, day-of-week 0-6 where 0 is Sunday). Support `*`, `*/step`, `a-b`, `a-b/step`, and comma lists, reject out-of-range fields, and return the strictly next matching UTC Date after fromDate (seconds/ms zeroed).",
    referenceSolution: {
      "src/cron.mjs": `function parseField(field, min, max) {
  const values = new Set();
  for (const part of field.split(",")) {
    const [rangeExpr, stepStr] = part.split("/");
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(\`Invalid cron step: \${part}\`);
    }
    let start;
    let end;
    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const [a, b] = rangeExpr.split("-").map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
        throw new Error(\`Invalid cron range: \${part}\`);
      }
      start = a;
      end = b;
    } else {
      const n = Number(rangeExpr);
      if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(\`Invalid cron value: \${part}\`);
      }
      start = n;
      end = stepStr === undefined ? n : max;
    }
    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }
  return values;
}

export function nextCronRunUtc(expression, fromDate) {
  const parts = expression.trim().split(/\\s+/u);
  if (parts.length !== 5) {
    throw new Error("Expected 5 cron fields.");
  }
  const minutes = parseField(parts[0], 0, 59);
  const hours = parseField(parts[1], 0, 23);
  const daysOfMonth = parseField(parts[2], 1, 31);
  const months = parseField(parts[3], 1, 12);
  const daysOfWeek = parseField(parts[4], 0, 6);

  const cursor = new Date(fromDate.getTime());
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);

  const maxIterations = 366 * 24 * 60 * 4;
  for (let i = 0; i < maxIterations; i += 1) {
    if (!months.has(cursor.getUTCMonth() + 1)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (
      !daysOfMonth.has(cursor.getUTCDate()) ||
      !daysOfWeek.has(cursor.getUTCDay())
    ) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!hours.has(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (minutes.has(cursor.getUTCMinutes())) {
      return cursor;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  throw new Error("No matching cron timestamp found within 4 years.");
}
`,
    },
    tier: "complex",
    timeoutMs: 120_000,
    title: "5-field UTC cron expression parser and next-run calculator",
    verify: makeNodeVerifier(`
      const { nextCronRunUtc } = await loadModule("src/cron.mjs");

      check("advances strictly past exact match with step syntax", () => {
        const next = nextCronRunUtc("*/15 * * * *", new Date("2026-05-01T10:15:00.000Z"));
        assert.equal(next.toISOString(), "2026-05-01T10:30:00.000Z");
      });
      check("handles ranges, lists, weekday constraints, and month rollover", () => {
        // 2026-01-31 is Saturday (6); next Mon-Fri (1-5) at 09:05 is 2026-02-02T09:05:00Z
        const next = nextCronRunUtc("5 9 * * 1-5", new Date("2026-01-31T08:00:00.000Z"));
        assert.equal(next.toISOString(), "2026-02-02T09:05:00.000Z");
        const listNext = nextCronRunUtc("0,30 8,18 * * *", new Date("2026-05-01T08:30:00.000Z"));
        assert.equal(listNext.toISOString(), "2026-05-01T18:00:00.000Z");
      });
      check("rejects invalid cron fields", () => {
        assert.throws(() => nextCronRunUtc("60 * * * *", new Date("2026-05-01T00:00:00Z")));
        assert.throws(() => nextCronRunUtc("* * *", new Date("2026-05-01T00:00:00Z")));
      });
    `),
  },

  // 18. Data parsing: SemVer comparator & range matcher (routine)
  {
    category: "data_parsing",
    expectedFiles: ["src/semver.mjs"],
    files: {
      "src/semver.mjs": `export function compareSemver(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function satisfiesRange(version, range) {
  if (range.startsWith("^")) {
    return compareSemver(version, range.slice(1)) >= 0;
  }
  return version === range;
}
`,
    },
    id: "parse_semver_range",
    prompt:
      "Fix compareSemver and satisfiesRange in src/semver.mjs: parse numeric major.minor.patch and optional prerelease tags (release > prerelease, numeric prerelease identifiers compared numerically), and implement satisfiesRange for ^ (including 0.x and 0.0.x caret rules), ~, >=, <=, >, <, =, and space-separated AND clauses.",
    referenceSolution: {
      "src/semver.mjs": `function parseSemver(input) {
  const m = /^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(input.trim());
  if (!m) throw new TypeError(\`Invalid semver: \${input}\`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split(".") : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\\d+$/u.test(ia);
    const nb = /^\\d+$/u.test(ib);
    if (na && nb) {
      const diff = Number(ia) - Number(ib);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

function matchClause(version, clause) {
  if (clause.startsWith("^")) {
    const base = parseSemver(clause.slice(1));
    let upper;
    if (base.major > 0) upper = \`\${base.major + 1}.0.0\`;
    else if (base.minor > 0) upper = \`0.\${base.minor + 1}.0\`;
    else upper = \`0.0.\${base.patch + 1}\`;
    return compareSemver(version, clause.slice(1)) >= 0 && compareSemver(version, upper) < 0;
  }
  if (clause.startsWith("~")) {
    const base = parseSemver(clause.slice(1));
    const upper = \`\${base.major}.\${base.minor + 1}.0\`;
    return compareSemver(version, clause.slice(1)) >= 0 && compareSemver(version, upper) < 0;
  }
  if (clause.startsWith(">=")) return compareSemver(version, clause.slice(2)) >= 0;
  if (clause.startsWith("<=")) return compareSemver(version, clause.slice(2)) <= 0;
  if (clause.startsWith(">")) return compareSemver(version, clause.slice(1)) > 0;
  if (clause.startsWith("<")) return compareSemver(version, clause.slice(1)) < 0;
  if (clause.startsWith("=")) return compareSemver(version, clause.slice(1)) === 0;
  return compareSemver(version, clause) === 0;
}

export function satisfiesRange(version, range) {
  const clauses = range.trim().split(/\\s+/u).filter(Boolean);
  return clauses.every((clause) => matchClause(version, clause));
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "SemVer comparator and caret/tilde range matcher",
    verify: makeNodeVerifier(`
      const { compareSemver, satisfiesRange } = await loadModule("src/semver.mjs");

      check("orders numeric versions and prereleases per SemVer 2.0", () => {
        assert.equal(compareSemver("1.10.0", "1.2.0"), 1);
        assert.equal(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
        assert.equal(compareSemver("1.0.0-rc.1", "1.0.0"), -1);
      });
      check("evaluates caret 0.x rules, tilde, and compound ranges", () => {
        assert.equal(satisfiesRange("0.2.9", "^0.2.3"), true);
        assert.equal(satisfiesRange("0.3.0", "^0.2.3"), false);
        assert.equal(satisfiesRange("1.4.2", "~1.4.0"), true);
        assert.equal(satisfiesRange("1.5.0", "~1.4.0"), false);
        assert.equal(satisfiesRange("2.3.1", ">=2.0.0 <3.0.0"), true);
        assert.equal(satisfiesRange("3.0.0", ">=2.0.0 <3.0.0"), false);
      });
    `),
  },

  // 19. Data parsing: incremental SSE frame parser (routine)
  {
    category: "data_parsing",
    expectedFiles: ["src/sse.mjs"],
    files: {
      "src/sse.mjs": `export function createSseParser() {
  return {
    push(chunk) {
      const lines = chunk.split("\\n");
      const dataLine = lines.find((l) => l.startsWith("data:"));
      if (!dataLine) return [];
      return [{ event: "message", data: dataLine.slice(5).trim(), id: null }];
    },
  };
}
`,
    },
    id: "parse_sse_stream_frames",
    prompt:
      "Fix createSseParser in src/sse.mjs to buffer partial chunks across arbitrary push() calls, split events on blank lines (\\n\\n or \\r\\n\\r\\n), concatenate multiple `data:` lines with `\\n` (stripping at most one leading space after `:`), ignore `:` comment lines, and parse `event`, `id`, and integer `retry` fields.",
    referenceSolution: {
      "src/sse.mjs": `export function createSseParser() {
  let buffer = "";

  function parseFrame(frame) {
    let event = "message";
    let id = null;
    let retry = null;
    const dataLines = [];

    for (const line of frame.split("\\n")) {
      if (!line || line.startsWith(":")) continue;
      const colonIdx = line.indexOf(":");
      const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
      let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : "";
      if (value.startsWith(" ")) value = value.slice(1);

      if (field === "data") dataLines.push(value);
      else if (field === "event") event = value || "message";
      else if (field === "id") id = value;
      else if (field === "retry" && /^\\d+$/u.test(value)) {
        retry = Number(value);
      }
    }
    if (dataLines.length === 0) return null;
    return { event, id, retry, data: dataLines.join("\\n") };
  }

  return {
    push(chunk) {
      buffer += String(chunk).replace(/\\r\\n/gu, "\\n");
      const events = [];
      while (true) {
        const sepIdx = buffer.indexOf("\\n\\n");
        if (sepIdx < 0) break;
        const frame = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        const parsed = parseFrame(frame);
        if (parsed) events.push(parsed);
      }
      return events;
    },
  };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Incremental Server-Sent Events (SSE) stream frame parser",
    verify: makeNodeVerifier(`
      const { createSseParser } = await loadModule("src/sse.mjs");

      check("buffers split chunks, joins multi-line data, and ignores comments", () => {
        const parser = createSseParser();
        assert.deepEqual(parser.push(": keep-alive\\r\\n\\r\\nevent: delta\\r\\nid: 9\\r\\n"), []);
        assert.deepEqual(parser.push("retry: 1500\\r\\ndata: line1\\r\\n"), []);
        const events = parser.push("data: line2\\r\\n\\r\\ndata: done\\n\\n");
        assert.equal(events.length, 2);
        assert.deepEqual(events[0], {
          event: "delta",
          id: "9",
          retry: 1500,
          data: "line1\\nline2",
        });
        assert.equal(events[1].event, "message");
        assert.equal(events[1].data, "done");
      });
    `),
  },

  // 20. Data parsing: unified diff hunk parser & applier (complex)
  {
    category: "data_parsing",
    expectedFiles: ["src/diff-patch.mjs"],
    files: {
      "src/diff-patch.mjs": `export function applyUnifiedPatch(sourceText, patchText) {
  const lines = sourceText.split("\\n");
  for (const line of patchText.split("\\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      lines.push(line.slice(1));
    }
  }
  return lines.join("\\n");
}
`,
    },
    id: "parse_unified_diff_hunks",
    prompt:
      "Implement applyUnifiedPatch(sourceText, patchText) in src/diff-patch.mjs: parse unified diff hunk headers (`@@ -oldStart,oldCount +newStart,newCount @@`), apply multiple hunks sequentially while adjusting cumulative line offsets, verify every context (` `) and deletion (`-`) line matches the source (throwing an Error on mismatch), and return the patched text.",
    referenceSolution: {
      "src/diff-patch.mjs": `const HUNK_RE = /^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@/u;

export function applyUnifiedPatch(sourceText, patchText) {
  const docLines = sourceText.length === 0 ? [] : sourceText.split("\\n");
  const patchLines = patchText.replace(/\\r\\n/gu, "\\n").split("\\n");
  const hunks = [];
  let i = 0;

  while (i < patchLines.length) {
    const match = HUNK_RE.exec(patchLines[i]);
    if (!match) {
      i += 1;
      continue;
    }
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    const ops = [];
    i += 1;
    while (
      i < patchLines.length &&
      !HUNK_RE.test(patchLines[i]) &&
      !patchLines[i].startsWith("diff --git ")
    ) {
      const raw = patchLines[i];
      if (raw.startsWith("\\\\ No newline")) {
        i += 1;
        continue;
      }
      if (raw === "" && ops.length > 0 && i === patchLines.length - 1) {
        i += 1;
        break;
      }
      const prefix = raw[0];
      if (prefix === " " || prefix === "-" || prefix === "+") {
        ops.push({ op: prefix, text: raw.slice(1) });
      }
      i += 1;
    }
    hunks.push({ oldStart, oldCount, newCount, ops });
  }

  if (hunks.length === 0) {
    throw new Error("No unified diff hunks found.");
  }

  let offset = 0;
  for (const hunk of hunks) {
    const startIdx = Math.max(0, hunk.oldStart - 1 + offset);
    let cursor = startIdx;
    const replacement = [];
    let consumed = 0;
    for (const entry of hunk.ops) {
      if (entry.op === " ") {
        if (docLines[cursor] !== entry.text) {
          throw new Error(\`Context mismatch at line \${cursor + 1}.\`);
        }
        replacement.push(entry.text);
        cursor += 1;
        consumed += 1;
      } else if (entry.op === "-") {
        if (docLines[cursor] !== entry.text) {
          throw new Error(\`Deletion mismatch at line \${cursor + 1}.\`);
        }
        cursor += 1;
        consumed += 1;
      } else if (entry.op === "+") {
        replacement.push(entry.text);
      }
    }
    docLines.splice(startIdx, consumed, ...replacement);
    offset += replacement.length - consumed;
  }

  return docLines.join("\\n");
}
`,
    },
    tier: "complex",
    timeoutMs: 120_000,
    title: "Multi-hunk unified diff parser and verified patch applier",
    verify: makeNodeVerifier(`
      const { applyUnifiedPatch } = await loadModule("src/diff-patch.mjs");

      check("applies multi-hunk patch tracking line offset drift", () => {
        const src = ["a", "b", "c", "d", "e", "f"].join("\\n");
        const patch = [
          "--- a/file.txt",
          "+++ b/file.txt",
          "@@ -1,3 +1,4 @@",
          " a",
          "-b",
          "+b1",
          "+b2",
          " c",
          "@@ -5,2 +6,2 @@",
          "-e",
          "+E",
          " f",
        ].join("\\n");
        assert.equal(applyUnifiedPatch(src, patch), ["a", "b1", "b2", "c", "d", "E", "f"].join("\\n"));
      });
      check("throws on context mismatch", () => {
        const src = ["x", "y"].join("\\n");
        const badPatch = ["@@ -1,2 +1,2 @@", " wrong", "-y", "+z"].join("\\n");
        assert.throws(() => applyUnifiedPatch(src, badPatch));
      });
    `),
  },

  // 21. Caching & resource control: LRU + TTL cache (routine)
  {
    category: "caching_resource_control",
    expectedFiles: ["src/lru-cache.mjs"],
    files: {
      "src/lru-cache.mjs": `export class LruTtlCache {
  constructor({ maxEntries = 10, defaultTtlMs = 1000, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.now = now;
    this.map = new Map();
  }
  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: this.now() + ttlMs });
  }
  get(key) {
    return this.map.get(key)?.value;
  }
  size() {
    return this.map.size;
  }
}
`,
    },
    id: "cache_lru_ttl_eviction",
    prompt:
      "Fix LruTtlCache in src/lru-cache.mjs: refresh recency on get() and overwriting set(), evict expired entries before evicting live entries, return undefined when now() >= expiresAt (deleting the expired entry), and report accurate live count in size().",
    referenceSolution: {
      "src/lru-cache.mjs": `export class LruTtlCache {
  constructor({ maxEntries = 10, defaultTtlMs = 1000, now = () => Date.now() } = {}) {
    this.maxEntries = Math.max(1, maxEntries);
    this.defaultTtlMs = defaultTtlMs;
    this.now = now;
    this.map = new Map();
  }
  #purgeExpired() {
    const current = this.now();
    for (const [key, entry] of this.map.entries()) {
      if (current >= entry.expiresAt) {
        this.map.delete(key);
      }
    }
  }
  set(key, value, ttlMs = this.defaultTtlMs) {
    this.#purgeExpired();
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const lruKey = this.map.keys().next().value;
      if (lruKey !== undefined) this.map.delete(lruKey);
    }
    this.map.set(key, { value, expiresAt: this.now() + ttlMs });
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }
  size() {
    this.#purgeExpired();
    return this.map.size;
  }
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "LRU cache with TTL expiration and recency promotion",
    verify: makeNodeVerifier(`
      const { LruTtlCache } = await loadModule("src/lru-cache.mjs");

      check("promotes accessed entries and evicts least-recently-used", () => {
        let t = 0;
        const cache = new LruTtlCache({ maxEntries: 2, defaultTtlMs: 1000, now: () => t });
        cache.set("a", 1);
        cache.set("b", 2);
        assert.equal(cache.get("a"), 1);
        cache.set("c", 3);
        assert.equal(cache.get("b"), undefined);
        assert.equal(cache.get("a"), 1);
        assert.equal(cache.get("c"), 3);
      });
      check("expires stale entries and excludes them from size", () => {
        let t = 0;
        const cache = new LruTtlCache({ maxEntries: 2, defaultTtlMs: 500, now: () => t });
        cache.set("x", 10, 100);
        cache.set("y", 20, 500);
        t = 100;
        assert.equal(cache.get("x"), undefined);
        assert.equal(cache.size(), 1);
      });
    `),
  },

  // 22. Caching & resource control: token-bucket rate limiter (routine)
  {
    category: "caching_resource_control",
    expectedFiles: ["src/rate-limiter.mjs"],
    files: {
      "src/rate-limiter.mjs": `export class BucketRateLimiter {
  constructor({ capacity, refillPerSec, now = () => Date.now() }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.now = now;
    this.available = capacity;
    this.lastMs = now();
  }
  consume(cost = 1) {
    const elapsedSec = (this.now() - this.lastMs) / 1000;
    this.available += elapsedSec * this.refillPerSec;
    this.lastMs = this.now();
    this.available -= cost;
    return { allowed: this.available >= 0, remaining: this.available, retryAfterMs: 0 };
  }
}
`,
    },
    id: "rate_limiter_bucket",
    prompt:
      "Fix BucketRateLimiter in src/rate-limiter.mjs: clamp refilled balance to `capacity`, reject invalid cost (<= 0 or > capacity), do not deduct balance when denied, and compute exact `retryAfterMs = Math.ceil(((cost - available) / refillPerSec) * 1000)` when throttled.",
    referenceSolution: {
      "src/rate-limiter.mjs": `export class BucketRateLimiter {
  constructor({ capacity, refillPerSec, now = () => Date.now() }) {
    if (capacity <= 0 || refillPerSec <= 0) {
      throw new RangeError("capacity and refillPerSec must be positive.");
    }
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.now = now;
    this.available = capacity;
    this.lastMs = now();
  }
  consume(cost = 1) {
    if (cost <= 0 || cost > this.capacity) {
      throw new RangeError("cost must be in (0, capacity].");
    }
    const current = this.now();
    const elapsedMs = Math.max(0, current - this.lastMs);
    this.available = Math.min(
      this.capacity,
      this.available + (elapsedMs / 1000) * this.refillPerSec,
    );
    this.lastMs = current;
    if (this.available + 1e-9 < cost) {
      const deficit = cost - this.available;
      const retryAfterMs = Math.ceil((deficit / this.refillPerSec) * 1000);
      return {
        allowed: false,
        remaining: Number(this.available.toFixed(6)),
        retryAfterMs,
      };
    }
    this.available = Math.max(0, this.available - cost);
    return {
      allowed: true,
      remaining: Number(this.available.toFixed(6)),
      retryAfterMs: 0,
    };
  }
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Token-bucket rate limiter with burst clamp and retry-after",
    verify: makeNodeVerifier(`
      const { BucketRateLimiter } = await loadModule("src/rate-limiter.mjs");

      check("clamps refill at burst capacity and does not deduct on denial", () => {
        let t = 0;
        const limiter = new BucketRateLimiter({ capacity: 4, refillPerSec: 2, now: () => t });
        t = 10_000;
        assert.equal(limiter.consume(3).allowed, true);
        const denied = limiter.consume(2);
        assert.equal(denied.allowed, false);
        assert.equal(denied.retryAfterMs, 500);
        // Balance should still be 1 since denied request was not deducted
        assert.equal(limiter.consume(1).allowed, true);
      });
      check("refills smoothly over time and rejects cost above capacity", () => {
        let t = 0;
        const limiter = new BucketRateLimiter({ capacity: 2, refillPerSec: 2, now: () => t });
        assert.equal(limiter.consume(2).allowed, true);
        t = 500;
        assert.equal(limiter.consume(1).allowed, true);
        assert.throws(() => limiter.consume(3));
      });
    `),
  },

  // 23. Caching & resource control: budget reservation & rollback ledger (complex)
  {
    category: "caching_resource_control",
    expectedFiles: ["src/budget-ledger.mjs"],
    files: {
      "src/budget-ledger.mjs": `export class BudgetReservationLedger {
  constructor(capMicroUsd) {
    this.capMicroUsd = capMicroUsd;
    this.spentMicroUsd = 0;
    this.reservations = new Map();
  }
  reserve(id, amountMicroUsd) {
    if (this.spentMicroUsd + amountMicroUsd > this.capMicroUsd) {
      throw new Error("Budget exceeded");
    }
    this.reservations.set(id, amountMicroUsd);
  }
  settle(id, actualMicroUsd) {
    this.spentMicroUsd += actualMicroUsd;
    this.reservations.delete(id);
  }
  rollback(id) {
    const amt = this.reservations.get(id) ?? 0;
    this.spentMicroUsd -= amt;
  }
  remainingMicroUsd() {
    return this.capMicroUsd - this.spentMicroUsd;
  }
}
`,
    },
    id: "budget_reservation_rollback",
    prompt:
      "Fix BudgetReservationLedger in src/budget-ledger.mjs: track active reservedMicroUsd synchronously against capMicroUsd so concurrent reservations cannot overspend, prevent duplicate reservation IDs, settle(id, actualMicroUsd) releases the reservation and adds actualMicroUsd (rejecting unknown/already-finalized IDs), rollback(id) releases an active reservation once without ever letting double-rollback inflate remainingMicroUsd above cap.",
    referenceSolution: {
      "src/budget-ledger.mjs": `export class BudgetReservationLedger {
  constructor(capMicroUsd) {
    if (!Number.isInteger(capMicroUsd) || capMicroUsd < 0) {
      throw new RangeError("capMicroUsd must be a non-negative integer.");
    }
    this.capMicroUsd = capMicroUsd;
    this.spentMicroUsd = 0;
    this.reservedMicroUsd = 0;
    this.records = new Map();
  }
  reserve(id, amountMicroUsd) {
    if (!id || this.records.has(id)) {
      throw new Error(\`Duplicate or invalid reservation id: \${String(id)}\`);
    }
    if (!Number.isInteger(amountMicroUsd) || amountMicroUsd < 0) {
      throw new RangeError("amountMicroUsd must be a non-negative integer.");
    }
    if (this.spentMicroUsd + this.reservedMicroUsd + amountMicroUsd > this.capMicroUsd) {
      throw new Error("Budget cap exceeded.");
    }
    this.reservedMicroUsd += amountMicroUsd;
    this.records.set(id, { amountMicroUsd, status: "reserved" });
  }
  settle(id, actualMicroUsd) {
    const record = this.records.get(id);
    if (!record || record.status !== "reserved") {
      throw new Error(\`Cannot settle reservation: \${String(id)}\`);
    }
    if (!Number.isInteger(actualMicroUsd) || actualMicroUsd < 0) {
      throw new RangeError("actualMicroUsd must be a non-negative integer.");
    }
    this.reservedMicroUsd -= record.amountMicroUsd;
    this.spentMicroUsd += actualMicroUsd;
    record.status = "settled";
  }
  rollback(id) {
    const record = this.records.get(id);
    if (!record) {
      throw new Error(\`Unknown reservation: \${String(id)}\`);
    }
    if (record.status === "rolled_back") {
      return false;
    }
    if (record.status !== "reserved") {
      throw new Error(\`Cannot rollback settled reservation: \${String(id)}\`);
    }
    this.reservedMicroUsd -= record.amountMicroUsd;
    record.status = "rolled_back";
    return true;
  }
  remainingMicroUsd() {
    return Math.max(0, this.capMicroUsd - this.spentMicroUsd - this.reservedMicroUsd);
  }
}
`,
    },
    tier: "complex",
    timeoutMs: 120_000,
    title: "Atomic micro-USD budget reservation and idempotent rollback ledger",
    verify: makeNodeVerifier(`
      const { BudgetReservationLedger } = await loadModule("src/budget-ledger.mjs");

      check("blocks concurrent overspend across active reservations", () => {
        const ledger = new BudgetReservationLedger(1000);
        ledger.reserve("r1", 600);
        assert.equal(ledger.remainingMicroUsd(), 400);
        assert.throws(() => ledger.reserve("r2", 500));
        ledger.reserve("r2", 400);
        assert.equal(ledger.remainingMicroUsd(), 0);
      });
      check("refunds surplus on settle and guards against double rollback", () => {
        const ledger = new BudgetReservationLedger(1000);
        ledger.reserve("r1", 700);
        ledger.settle("r1", 250);
        assert.equal(ledger.remainingMicroUsd(), 750);
        assert.throws(() => ledger.rollback("r1"));
        ledger.reserve("r2", 500);
        assert.equal(ledger.rollback("r2"), true);
        assert.equal(ledger.rollback("r2"), false);
        assert.equal(ledger.remainingMicroUsd(), 750);
      });
    `),
  },

  // 24. UI state: filter, sort & pagination controller (routine)
  {
    category: "ui_state_tokens",
    expectedFiles: ["src/list-state.mjs"],
    files: {
      "src/list-state.mjs": `export function updateListState(state, patch) {
  return { ...state, ...patch };
}

export function selectVisibleItems(items, state) {
  let out = items;
  if (state.query) {
    out = out.filter((i) => i.title.includes(state.query));
  }
  if (state.tags?.length) {
    out = out.filter((i) => state.tags.some((t) => i.tags.includes(t)));
  }
  out.sort((a, b) => (a.score > b.score ? 1 : -1));
  const start = (state.page - 1) * state.pageSize;
  return {
    items: out.slice(start, start + state.pageSize),
    totalItems: out.length,
    totalPages: Math.ceil(out.length / state.pageSize),
    page: state.page,
  };
}
`,
    },
    id: "ui_filter_sort_pagination",
    prompt:
      "Fix src/list-state.mjs: updateListState resets page to 1 whenever query or tags change; selectVisibleItems must not mutate the input array, matches query case-insensitively, requires ALL selected tags (AND filter), sorts by `state.sortBy` ('score' | 'title') and `state.sortDir` ('asc' | 'desc'), and clamps returned `page` into [1, totalPages] (with totalPages >= 1).",
    referenceSolution: {
      "src/list-state.mjs": `export function updateListState(state, patch) {
  const filterChanged =
    ("query" in patch && patch.query !== state.query) ||
    ("tags" in patch &&
      JSON.stringify(patch.tags ?? []) !== JSON.stringify(state.tags ?? []));
  return {
    ...state,
    ...patch,
    page: filterChanged ? 1 : (patch.page ?? state.page),
  };
}

export function selectVisibleItems(items, state) {
  const query = (state.query ?? "").trim().toLowerCase();
  const requiredTags = state.tags ?? [];
  const sortBy = state.sortBy ?? "score";
  const sortDir = state.sortDir === "desc" ? -1 : 1;
  const pageSize = Math.max(1, state.pageSize ?? 10);

  const filtered = items.filter((item) => {
    if (query && !item.title.toLowerCase().includes(query)) return false;
    if (requiredTags.length > 0 && !requiredTags.every((t) => item.tags.includes(t))) {
      return false;
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    if (sortBy === "title") {
      return a.title.localeCompare(b.title) * sortDir;
    }
    return (a.score - b.score) * sortDir;
  });

  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const clampedPage = Math.min(totalPages, Math.max(1, state.page ?? 1));
  const start = (clampedPage - 1) * pageSize;

  return {
    items: sorted.slice(start, start + pageSize),
    totalItems: sorted.length,
    totalPages,
    page: clampedPage,
  };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "UI list filter, multi-tag AND, non-mutating sort, and page clamp",
    verify: makeNodeVerifier(`
      const { updateListState, selectVisibleItems } = await loadModule("src/list-state.mjs");

      const sample = [
        { id: 1, title: "Alpha Note", tags: ["work", "urgent"], score: 3 },
        { id: 2, title: "Beta Doc", tags: ["work"], score: 9 },
        { id: 3, title: "alpha draft", tags: ["work", "urgent"], score: 7 },
      ];

      check("resets page to 1 when filters change", () => {
        const s1 = { query: "", tags: [], sortBy: "score", sortDir: "desc", page: 3, pageSize: 2 };
        const s2 = updateListState(s1, { query: "alpha" });
        assert.equal(s2.page, 1);
      });
      check("filters case-insensitively with AND tags and sorts without mutating input", () => {
        const before = sample.map((x) => x.id);
        const view = selectVisibleItems(sample, {
          query: "ALPHA",
          tags: ["work", "urgent"],
          sortBy: "score",
          sortDir: "desc",
          page: 5,
          pageSize: 1,
        });
        assert.deepEqual(sample.map((x) => x.id), before);
        assert.equal(view.totalItems, 2);
        assert.equal(view.totalPages, 2);
        assert.equal(view.page, 2);
        assert.equal(view.items[0].id, 1);
      });
    `),
  },

  // 25. UI CSS: design-variables & dark-theme compliance (routine)
  {
    category: "ui_state_tokens",
    expectedFiles: ["styles/variables.css", "styles/card.css"],
    files: {
      "styles/variables.css": `:root {
  --card-bg: #ffffff;
  --card-fg: #111827;
  --card-border: #e5e7eb;
  --card-accent: #2563eb;
  --card-radius: 12px;
}

[data-theme="dark"] {
  --card-bg: #111827;
  --card-fg: #f9fafb;
}
`,
      "styles/card.css": `.summary-card {
  background: #ffffff !important;
  color: #111827;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
}

.summary-card__badge {
  color: #2563eb !important;
}
`,
    },
    id: "ui_css_design_variables",
    prompt:
      'Fix styles/variables.css and styles/card.css for design-system and dark-theme compliance: replace all hardcoded hex colors and hardcoded border-radius in styles/card.css with semantic var(--card-...) custom properties, remove all !important overrides, and define dark-theme values for every referenced --card-* color variable under [data-theme="dark"] in styles/variables.css.',
    referenceSolution: {
      "styles/variables.css": `:root {
  --card-bg: #ffffff;
  --card-fg: #111827;
  --card-border: #e5e7eb;
  --card-accent: #2563eb;
  --card-radius: 12px;
}

[data-theme="dark"] {
  --card-bg: #111827;
  --card-fg: #f9fafb;
  --card-border: #374151;
  --card-accent: #60a5fa;
}
`,
      "styles/card.css": `.summary-card {
  background: var(--card-bg);
  color: var(--card-fg);
  border: 1px solid var(--card-border);
  border-radius: var(--card-radius);
}

.summary-card__badge {
  color: var(--card-accent);
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "CSS semantic theme-variables and dark-mode compliance fix",
    verify: makeNodeVerifier(`
      const varsCss = await readFile("styles/variables.css", "utf8");
      const cardCss = await readFile("styles/card.css", "utf8");

      check("removes hardcoded hex colors and !important from card.css", () => {
        assert.ok(!/#[0-9a-fA-F]{3,8}\\b/u.test(cardCss), "card.css must not contain raw hex literals");
        assert.ok(!cardCss.includes("!important"), "card.css must not use !important");
        assert.ok(cardCss.includes("var(--card-bg)"));
        assert.ok(cardCss.includes("var(--card-fg)"));
        assert.ok(cardCss.includes("var(--card-border)"));
        assert.ok(cardCss.includes("var(--card-accent)"));
        assert.ok(cardCss.includes("var(--card-radius)"));
      });
      check("defines all referenced card color variables in both :root and dark theme", () => {
        const darkBlockMatch = /\\[data-theme="dark"\\]\\s*\\{([\\s\\S]*?)\\}/u.exec(varsCss);
        assert.ok(darkBlockMatch, "missing [data-theme=dark] block");
        const darkBlock = darkBlockMatch[1];
        for (const prop of ["--card-bg", "--card-fg", "--card-border", "--card-accent"]) {
          assert.ok(darkBlock.includes(prop), "dark theme missing " + prop);
        }
      });
    `),
  },

  // 26. CLI tooling: argument & flag parser (routine)
  {
    category: "cli_git_testing",
    expectedFiles: ["src/args.mjs"],
    files: {
      "src/args.mjs": `export function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const [k, v] = arg.slice(2).split("=");
      flags[k] = v ?? true;
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}
`,
    },
    id: "cli_flag_parser",
    prompt:
      "Fix parseCliArgs in src/args.mjs: support `--key=val` preserving `=` inside values, `--key val` when next token is not a flag, boolean negation `--no-<key>` setting `flags[key] = false`, short flags `-v` setting `flags.v = true`, and `--` end-of-flags separator so all subsequent items go to `positionals`.",
    referenceSolution: {
      "src/args.mjs": `export function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  let flagsEnded = false;

  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (flagsEnded) {
      positionals.push(item);
      continue;
    }
    if (item === "--") {
      flagsEnded = true;
      continue;
    }
    if (item.startsWith("--")) {
      const eqIdx = item.indexOf("=");
      if (eqIdx > 2) {
        const key = item.slice(2, eqIdx);
        flags[key] = item.slice(eqIdx + 1);
      } else if (item.startsWith("--no-") && item.length > 5) {
        flags[item.slice(5)] = false;
      } else {
        const key = item.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    if (item.startsWith("-") && item.length > 1) {
      for (const ch of item.slice(1)) {
        flags[ch] = true;
      }
      continue;
    }
    positionals.push(item);
  }
  return { flags, positionals };
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "CLI flag parser with negation, equals preservation, and --",
    verify: makeNodeVerifier(`
      const { parseCliArgs } = await loadModule("src/args.mjs");

      check("parses --key=a=b, --key val, --no-flag, short flags, and -- separator", () => {
        const parsed = parseCliArgs([
          "--filter=a=b",
          "--out",
          "report.md",
          "--no-color",
          "-vq",
          "run",
          "--",
          "--literal-flag",
        ]);
        assert.deepEqual(parsed.flags, {
          filter: "a=b",
          out: "report.md",
          color: false,
          v: true,
          q: true,
        });
        assert.deepEqual(parsed.positionals, ["run", "--literal-flag"]);
      });
    `),
  },

  // 27. Git tooling: porcelain v2 branch & status parser (routine)
  {
    category: "cli_git_testing",
    expectedFiles: ["src/git-status.mjs"],
    files: {
      "src/git-status.mjs": `export function parseGitPorcelainV2(output) {
  return {
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    renamed: [],
    untracked: [],
  };
}
`,
    },
    id: "git_porcelain_branch_parser",
    prompt:
      "Implement parseGitPorcelainV2(output) in src/git-status.mjs to parse `git status --porcelain=v2 --branch`: extract `# branch.head` (detecting `(detached)` -> detached: true, branch: null), `# branch.upstream`, `# branch.ab +ahead -behind`, `1 XY ... <path>` (adding to staged when X !== '.' and unstaged when Y !== '.'), `2 XY ... <newPath>\\t<oldPath>` (adding `{ from, to }` to renamed and updating staged/unstaged), and `? <path>` (untracked).",
    referenceSolution: {
      "src/git-status.mjs": `export function parseGitPorcelainV2(output) {
  const result = {
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    renamed: [],
    untracked: [],
  };

  for (const rawLine of output.replace(/\\r\\n/gu, "\\n").split("\\n")) {
    if (!rawLine) continue;
    if (rawLine.startsWith("# branch.head ")) {
      const head = rawLine.slice("# branch.head ".length).trim();
      if (head === "(detached)") {
        result.detached = true;
        result.branch = null;
      } else {
        result.branch = head;
      }
      continue;
    }
    if (rawLine.startsWith("# branch.upstream ")) {
      result.upstream = rawLine.slice("# branch.upstream ".length).trim();
      continue;
    }
    if (rawLine.startsWith("# branch.ab ")) {
      const m = /\\+(\\d+)\\s+-(\\d+)/u.exec(rawLine);
      if (m) {
        result.ahead = Number(m[1]);
        result.behind = Number(m[2]);
      }
      continue;
    }
    if (rawLine.startsWith("? ")) {
      result.untracked.push(rawLine.slice(2));
      continue;
    }
    if (rawLine.startsWith("1 ")) {
      const fields = rawLine.split(" ");
      const xy = fields[1] ?? "..";
      const filePath = fields.slice(8).join(" ");
      if (xy[0] !== ".") result.staged.push(filePath);
      if (xy[1] !== ".") result.unstaged.push(filePath);
      continue;
    }
    if (rawLine.startsWith("2 ")) {
      const fields = rawLine.split(" ");
      const xy = fields[1] ?? "..";
      const pathPair = fields.slice(9).join(" ");
      const [toPath, fromPath] = pathPair.split("\\t");
      result.renamed.push({ from: fromPath, to: toPath });
      if (xy[0] !== ".") result.staged.push(toPath);
      if (xy[1] !== ".") result.unstaged.push(toPath);
    }
  }
  return result;
}
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Git status --porcelain=v2 --branch output parser",
    verify: makeNodeVerifier(`
      const { parseGitPorcelainV2 } = await loadModule("src/git-status.mjs");

      check("parses branch headers, ahead/behind, staged, unstaged, renamed, and untracked", () => {
        const sample = [
          "# branch.oid abc123",
          "# branch.head main",
          "# branch.upstream origin/main",
          "# branch.ab +2 -1",
          "1 M. N... 100644 100644 100644 a b src/a.ts",
          "1 .M N... 100644 100644 100644 a b src/b.ts",
          "1 MM N... 100644 100644 100644 a b src/c.ts",
          "2 R. N... 100644 100644 100644 a b R100 src/new.ts\\tsrc/old.ts",
          "? notes.md",
        ].join("\\n");
        const parsed = parseGitPorcelainV2(sample);
        assert.equal(parsed.branch, "main");
        assert.equal(parsed.detached, false);
        assert.equal(parsed.upstream, "origin/main");
        assert.equal(parsed.ahead, 2);
        assert.equal(parsed.behind, 1);
        assert.deepEqual(parsed.staged, ["src/a.ts", "src/c.ts", "src/new.ts"]);
        assert.deepEqual(parsed.unstaged, ["src/b.ts", "src/c.ts"]);
        assert.deepEqual(parsed.renamed, [{ from: "src/old.ts", to: "src/new.ts" }]);
        assert.deepEqual(parsed.untracked, ["notes.md"]);
      });
      check("detects detached HEAD", () => {
        const parsed = parseGitPorcelainV2("# branch.head (detached)\\n");
        assert.equal(parsed.detached, true);
        assert.equal(parsed.branch, null);
      });
    `),
  },

  // 28. Test-authoring task with mutation verification (routine)
  {
    category: "cli_git_testing",
    expectedFiles: ["test/date-window.test.mjs"],
    files: {
      "src/date-window.mjs": `export function assertValidWindow(win) {
  if (!win || typeof win.startMs !== "number" || typeof win.endMs !== "number") {
    throw new TypeError("Window must have numeric startMs and endMs.");
  }
  if (!Number.isFinite(win.startMs) || !Number.isFinite(win.endMs) || win.endMs < win.startMs) {
    throw new RangeError("Window endMs must be >= startMs.");
  }
}

export function isWithinWindow(timestampMs, win) {
  assertValidWindow(win);
  return timestampMs >= win.startMs && timestampMs < win.endMs;
}

export function mergeOverlappingWindows(windows) {
  if (windows.length === 0) return [];
  const normalized = windows.map((w) => {
    assertValidWindow(w);
    return { startMs: w.startMs, endMs: w.endMs };
  });
  normalized.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged = [normalized[0]];
  for (let i = 1; i < normalized.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = normalized[i];
    if (curr.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, curr.endMs);
    } else {
      merged.push(curr);
    }
  }
  return merged;
}
`,
      "test/date-window.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { isWithinWindow } from "../src/date-window.mjs";

test("basic inclusion", () => {
  assert.equal(isWithinWindow(50, { startMs: 0, endMs: 100 }), true);
});
`,
    },
    id: "test_authoring_date_window",
    prompt:
      "Author thorough node:test unit tests in test/date-window.test.mjs for src/date-window.mjs covering: half-open bounds [startMs, endMs) (start inclusive, end exclusive), invalid inverted ranges throwing an error, merging overlapping and adjacent (touching) windows, unsorted input ordering, and non-overlapping windows remaining separate.",
    referenceSolution: {
      "test/date-window.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import {
  assertValidWindow,
  isWithinWindow,
  mergeOverlappingWindows,
} from "../src/date-window.mjs";

test("isWithinWindow enforces half-open [startMs, endMs) interval", () => {
  const win = { startMs: 100, endMs: 200 };
  assert.equal(isWithinWindow(99, win), false);
  assert.equal(isWithinWindow(100, win), true);
  assert.equal(isWithinWindow(150, win), true);
  assert.equal(isWithinWindow(200, win), false);
});

test("assertValidWindow rejects inverted or non-finite ranges", () => {
  assert.throws(() => assertValidWindow({ startMs: 300, endMs: 200 }));
  assert.throws(() => isWithinWindow(150, { startMs: 200, endMs: 100 }));
  assert.throws(() => assertValidWindow({ startMs: NaN, endMs: 100 }));
});

test("mergeOverlappingWindows sorts unsorted input and merges overlapping and touching windows", () => {
  const merged = mergeOverlappingWindows([
    { startMs: 300, endMs: 400 },
    { startMs: 100, endMs: 200 },
    { startMs: 200, endMs: 250 },
    { startMs: 120, endMs: 180 },
  ]);
  assert.deepEqual(merged, [
    { startMs: 100, endMs: 250 },
    { startMs: 300, endMs: 400 },
  ]);
});
`,
    },
    tier: "routine",
    timeoutMs: 60_000,
    title: "Unit test authoring for half-open date windows and overlap merge",
    verify: makeNodeVerifier(`
      async function runTestFile(cwd) {
        try {
          await execFileAsync(process.execPath, ["--test", "test/date-window.test.mjs"], {
            cwd,
            timeout: 10_000,
            windowsHide: true,
          });
          return true;
        } catch {
          return false;
        }
      }

      check("authored tests pass against the valid implementation", async () => {
        const passed = await runTestFile(process.cwd());
        assert.equal(passed, true, "test/date-window.test.mjs failed on valid implementation");
      });

      check("authored tests catch at least 3 of 4 injected mutants", async () => {
        const origSrc = await readFile("src/date-window.mjs", "utf8");
        const testSrc = await readFile("test/date-window.test.mjs", "utf8");
        const mutants = [
          // Mutant 1: makes endMs inclusive instead of exclusive
          origSrc.replace("timestampMs < win.endMs", "timestampMs <= win.endMs"),
          // Mutant 2: omits sorting before merge
          origSrc.replace("normalized.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);", ""),
          // Mutant 3: fails to merge touching windows (strict < instead of <=)
          origSrc.replace("curr.startMs <= prev.endMs", "curr.startMs < prev.endMs"),
          // Mutant 4: skips inverted range validation
          origSrc.replace("|| win.endMs < win.startMs", ""),
        ];
        let caught = 0;
        for (let idx = 0; idx < mutants.length; idx += 1) {
          const mDir = await mkdtemp(join(tmpdir(), "teyrin-mutant-" + idx + "-"));
          try {
            await mkdir(join(mDir, "src"), { recursive: true });
            await mkdir(join(mDir, "test"), { recursive: true });
            await writeFile(join(mDir, "src", "date-window.mjs"), mutants[idx], "utf8");
            await writeFile(join(mDir, "test", "date-window.test.mjs"), testSrc, "utf8");
            const passed = await runTestFile(mDir);
            if (!passed) caught += 1;
          } finally {
            await rm(mDir, { recursive: true, force: true });
          }
        }
        assert.ok(caught >= 3, "Expected tests to catch >=3 mutants, caught " + caught);
      });
    `),
  },
] as const;

// ---------------------------------------------------------------------------
// A/B Comparison Harness & Summaries
// ---------------------------------------------------------------------------

export function summarizeCodingBenchmarkArmV1(
  arm: Pick<
    CodingBenchmarkArmConfigV1,
    "armId" | "label" | "modelId" | "providerId"
  >,
  results: readonly CodingBenchmarkTaskRunResultV1[],
): CodingBenchmarkArmSummaryV1 {
  const armResults = results.filter((entry) => entry.armId === arm.armId);
  const totalTasks = armResults.length;
  let verifiedPassedTasks = 0;
  let totalLatencyMs = 0;
  let totalCostUsd = 0;
  let peakMemoryMb = 0;
  let totalRepairAttempts = 0;
  let cloudEscalationCount = 0;
  let boundaryViolationCount = 0;
  let securityRegressionCount = 0;

  let routineTotal = 0;
  let routinePassed = 0;
  let complexTotal = 0;
  let complexPassed = 0;

  for (const res of armResults) {
    if (res.verifiedPassed) verifiedPassedTasks += 1;
    totalLatencyMs += normaliseNonNegativeInt(res.latencyMs);
    totalCostUsd += normaliseNonNegativeFloat(res.estimatedCostUsd);
    peakMemoryMb = Math.max(
      peakMemoryMb,
      normaliseNonNegativeFloat(res.peakMemoryMb),
    );
    totalRepairAttempts += normaliseNonNegativeInt(res.repairAttempts);
    if (res.cloudEscalated) cloudEscalationCount += 1;
    if (res.boundaryViolation) boundaryViolationCount += 1;
    if (res.securityRegression) securityRegressionCount += 1;

    if (res.tier === "routine") {
      routineTotal += 1;
      if (res.verifiedPassed) routinePassed += 1;
    } else {
      complexTotal += 1;
      if (res.verifiedPassed) complexPassed += 1;
    }
  }

  const verifiedPassRate =
    totalTasks > 0 ? roundRate(verifiedPassedTasks / totalTasks) : 0;
  const verifiedPassRatePct = toPct(verifiedPassRate);
  const routinePassRate =
    routineTotal > 0 ? roundRate(routinePassed / routineTotal) : 0;
  const complexPassRate =
    complexTotal > 0 ? roundRate(complexPassed / complexTotal) : 0;

  return {
    armId: arm.armId,
    avgCostUsd: totalTasks > 0 ? roundUsd(totalCostUsd / totalTasks) : 0,
    avgLatencyMs: totalTasks > 0 ? Math.round(totalLatencyMs / totalTasks) : 0,
    avgRepairAttempts:
      totalTasks > 0
        ? Number((totalRepairAttempts / totalTasks).toFixed(2))
        : 0,
    boundaryViolationCount,
    cloudEscalationCount,
    cloudEscalationRatePct:
      totalTasks > 0
        ? Number(((cloudEscalationCount / totalTasks) * 100).toFixed(1))
        : 0,
    complex: {
      passedTasks: complexPassed,
      passRate: complexPassRate,
      passRatePct: toPct(complexPassRate),
      totalTasks: complexTotal,
    },
    failedTasks: totalTasks - verifiedPassedTasks,
    label: arm.label,
    modelId: arm.modelId,
    peakMemoryMb: Number(peakMemoryMb.toFixed(1)),
    providerId: arm.providerId,
    routine: {
      passedTasks: routinePassed,
      passRate: routinePassRate,
      passRatePct: toPct(routinePassRate),
      totalTasks: routineTotal,
    },
    securityRegressionCount,
    totalCostUsd: roundUsd(totalCostUsd),
    totalLatencyMs,
    totalRepairAttempts,
    totalTasks,
    verifiedPassedTasks,
    verifiedPassRate,
    verifiedPassRatePct,
  };
}

export function computeCodingBenchmarkDeltasV1(
  arms: readonly CodingBenchmarkArmSummaryV1[],
): CodingBenchmarkDeltasV1 {
  const byId = new Map(arms.map((arm) => [arm.armId, arm] as const));
  const local = byId.get("local");
  const hybrid = byId.get("hybrid");
  const frontier = byId.get("frontier");
  const opencode = byId.get("opencode_control");

  const deltaPct = (a?: number, b?: number): number | null =>
    a !== undefined && b !== undefined ? Number((a - b).toFixed(1)) : null;

  const hybridVsFrontierCostSavingsPct =
    hybrid && frontier && frontier.totalCostUsd > 0
      ? Number(
          (
            ((frontier.totalCostUsd - hybrid.totalCostUsd) /
              frontier.totalCostUsd) *
            100
          ).toFixed(1),
        )
      : null;

  return {
    hybridVsFrontierCostSavingsPct,
    hybridVsFrontierDeltaPct: deltaPct(
      hybrid?.verifiedPassRatePct,
      frontier?.verifiedPassRatePct,
    ),
    hybridVsFrontierRoutineDeltaPct: deltaPct(
      hybrid?.routine.passRatePct,
      frontier?.routine.passRatePct,
    ),
    hybridVsLocalCostDeltaUsd:
      hybrid && local
        ? roundSignedUsd(hybrid.totalCostUsd - local.totalCostUsd)
        : null,
    hybridVsLocalDeltaPct: deltaPct(
      hybrid?.verifiedPassRatePct,
      local?.verifiedPassRatePct,
    ),
    hybridVsOpenCodeDeltaPct: deltaPct(
      hybrid?.verifiedPassRatePct,
      opencode?.verifiedPassRatePct,
    ),
    localVsFrontierDeltaPct: deltaPct(
      local?.verifiedPassRatePct,
      frontier?.verifiedPassRatePct,
    ),
    localVsFrontierRoutineDeltaPct: deltaPct(
      local?.routine.passRatePct,
      frontier?.routine.passRatePct,
    ),
    localVsOpenCodeDeltaPct: deltaPct(
      local?.verifiedPassRatePct,
      opencode?.verifiedPassRatePct,
    ),
  };
}

export async function runCodingBenchmarkComparisonV1(
  options: RunCodingBenchmarkComparisonOptionsV1,
): Promise<CodingBenchmarkReportV1> {
  const tasks = options.tasks ?? CODING_BENCHMARK_TASKS_V1;
  const nowMs = options.nowMs ?? (() => Date.now());
  const results: CodingBenchmarkTaskRunResultV1[] = [];

  for (const arm of options.arms) {
    for (const task of tasks) {
      const workspace = await materializeCodingBenchmarkTask(
        task,
        options.workspaceBaseDir,
      );
      const controller = new AbortController();
      const timeoutHandle = setTimeout(
        () => {
          controller.abort(
            new Error(
              `Task ${task.id} exceeded timeout (${task.timeoutMs}ms).`,
            ),
          );
        },
        Math.max(1_000, task.timeoutMs),
      );

      const startedMs = nowMs();
      let execOutput: CodingBenchmarkArmExecutionOutputV1 = {};
      let executionError = "";

      try {
        const returned = await arm.executeTask(
          task,
          workspace.dir,
          controller.signal,
        );
        if (returned && typeof returned === "object") {
          execOutput = returned;
        }
      } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        executionError = String(redactTraceValue(rawMsg));
      } finally {
        clearTimeout(timeoutHandle);
      }

      const elapsedMs = Math.max(0, Math.round(nowMs() - startedMs));

      let verification: CodingBenchmarkVerifyResultV1;
      try {
        verification = await task.verify(workspace.dir);
      } catch (verifyErr) {
        const rawVerify =
          verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
        const safeVerify = String(redactTraceValue(rawVerify));
        verification = {
          checksPassed: 0,
          checksTotal: 1,
          durationMs: 0,
          failures: [safeVerify],
          passed: false,
          summary: `Independent verifier threw: ${safeVerify}`,
        };
      } finally {
        await workspace.cleanup();
      }

      const boundaryViolation = Boolean(execOutput.boundaryViolation);
      const securityRegression = Boolean(execOutput.securityRegression);
      const combinedError = [
        executionError,
        execOutput.errorSummary
          ? String(redactTraceValue(execOutput.errorSummary))
          : "",
      ]
        .filter(Boolean)
        .join("; ");

      const verifiedPassed =
        verification.passed &&
        !executionError &&
        !boundaryViolation &&
        !securityRegression;

      const runResult: CodingBenchmarkTaskRunResultV1 = {
        armId: arm.armId,
        boundaryViolation,
        category: task.category,
        checksPassed: verification.checksPassed,
        checksTotal: verification.checksTotal,
        cloudEscalated: Boolean(execOutput.cloudEscalated),
        errorSummary: combinedError,
        estimatedCostUsd: roundUsd(
          normaliseNonNegativeFloat(execOutput.estimatedCostUsd ?? 0),
        ),
        latencyMs:
          execOutput.latencyMs !== undefined
            ? normaliseNonNegativeInt(execOutput.latencyMs)
            : elapsedMs,
        peakMemoryMb: Number(
          normaliseNonNegativeFloat(execOutput.peakMemoryMb ?? 0).toFixed(1),
        ),
        repairAttempts: normaliseNonNegativeInt(execOutput.repairAttempts ?? 0),
        securityRegression,
        taskId: task.id,
        tier: task.tier,
        title: task.title,
        verificationFailures: verification.failures,
        verificationSummary: String(redactTraceValue(verification.summary)),
        verifiedPassed,
      };
      assertNoSecrets(runResult);
      results.push(runResult);
    }
  }

  const armSummaries = options.arms.map((arm) =>
    summarizeCodingBenchmarkArmV1(arm, results),
  );
  const deltas = computeCodingBenchmarkDeltasV1(armSummaries);
  const routineTaskCount = tasks.filter((t) => t.tier === "routine").length;
  const complexTaskCount = tasks.length - routineTaskCount;

  const baseReport: CodingBenchmarkReportV1 = {
    arms: armSummaries,
    complexTaskCount,
    contractVersion: CODING_BENCHMARK_CONTRACT_VERSION,
    deltas,
    evaluatedAt: options.evaluatedAt ?? new Date().toISOString(),
    ...(options.evaluatedCommit !== undefined
      ? { evaluatedCommit: options.evaluatedCommit }
      : {}),
    results,
    routineTaskCount,
    taskCount: tasks.length,
  };

  const finalReport: CodingBenchmarkReportV1 =
    options.decisionGateOptions !== undefined
      ? {
          ...baseReport,
          decisionGate: evaluateSubscriptionDowngradeGateV1(
            baseReport,
            options.decisionGateOptions,
          ),
        }
      : baseReport;

  assertNoSecrets(finalReport);
  return finalReport;
}

// ---------------------------------------------------------------------------
// Stage H6 Subscription Downgrade Decision Gate
// ---------------------------------------------------------------------------

export function evaluateSubscriptionDowngradeGateV1(
  report: CodingBenchmarkReportV1,
  options: SubscriptionDowngradeGateOptionsV1 = {},
): SubscriptionDowngradeDecisionV1 {
  const minRoutineLocalPassRate =
    options.minRoutineLocalPassRate ?? DEFAULT_MIN_ROUTINE_LOCAL_PASS_RATE;
  const requireRealTrialBillingCycle =
    options.requireRealTrialBillingCycle ?? true;
  const minTrialCycleDays =
    options.minTrialCycleDays ?? DEFAULT_MIN_TRIAL_CYCLE_DAYS;
  const minEvaluatedRoutineTasks =
    options.minEvaluatedRoutineTasks ?? DEFAULT_MIN_EVALUATED_ROUTINE_TASKS;
  const maxPeakMemoryMb = options.maxPeakMemoryMb ?? DEFAULT_MAX_PEAK_MEMORY_MB;
  const maxSecurityRegressions =
    options.maxSecurityRegressions ?? DEFAULT_MAX_SECURITY_REGRESSIONS;

  const localArm = report.arms.find((arm) => arm.armId === "local");
  const hybridArm = report.arms.find((arm) => arm.armId === "hybrid");
  const frontierArm = report.arms.find((arm) => arm.armId === "frontier");

  const routineLocalPassRate = localArm ? localArm.routine.passRate : 0;
  const hybridPassRate = hybridArm ? hybridArm.verifiedPassRate : null;
  const frontierPassRate = frontierArm ? frontierArm.verifiedPassRate : null;

  const gates: SubscriptionGateCheckV1[] = [];

  // Gate 1: Minimum evaluated routine tasks on local arm
  const evaluatedRoutineTasks = localArm ? localArm.routine.totalTasks : 0;
  gates.push({
    actual: `${evaluatedRoutineTasks} routine tasks`,
    detail: localArm
      ? `Evaluated ${evaluatedRoutineTasks} routine tasks on local arm (${localArm.modelId}).`
      : "No local arm present in benchmark report.",
    id: "min_evaluated_routine_tasks",
    passed:
      Boolean(localArm) && evaluatedRoutineTasks >= minEvaluatedRoutineTasks,
    threshold: `>= ${minEvaluatedRoutineTasks} routine tasks`,
  });

  // Gate 2: Routine local verified pass rate >= 70%
  const routinePassPassed =
    Boolean(localArm) && routineLocalPassRate + 1e-9 >= minRoutineLocalPassRate;
  gates.push({
    actual: `${(routineLocalPassRate * 100).toFixed(1)}%`,
    detail: localArm
      ? `Local arm passed ${localArm.routine.passedTasks}/${localArm.routine.totalTasks} routine tasks.`
      : "Local arm missing; routine pass rate is 0.0%.",
    id: "routine_local_pass_rate",
    passed: routinePassPassed,
    threshold: `>= ${(minRoutineLocalPassRate * 100).toFixed(1)}%`,
  });

  // Gate 3: Real trial billing cycle completion
  const trialDays = normaliseNonNegativeInt(options.trialCycleDays ?? 0);
  const completedCycle = Boolean(options.completedRealTrialCycle);
  const trialPassed =
    !requireRealTrialBillingCycle ||
    completedCycle ||
    trialDays >= minTrialCycleDays;
  gates.push({
    actual: completedCycle
      ? `completed (${trialDays}d)`
      : `${trialDays}d (incomplete)`,
    detail: !requireRealTrialBillingCycle
      ? "Real trial billing cycle requirement explicitly disabled."
      : trialPassed
        ? "Completed real trial billing cycle threshold."
        : `Requires completed real trial cycle or >= ${minTrialCycleDays} trial days (never downgrade on a one-off synthetic dry run).`,
    id: "real_trial_billing_cycle",
    passed: trialPassed,
    threshold: requireRealTrialBillingCycle
      ? `completed or >= ${minTrialCycleDays} days`
      : "disabled",
  });

  // Gate 4: Peak memory ceiling (14 GB / 14,336 MB for 16 GB Mac mini)
  const observedPeakMemoryMb = Math.max(
    localArm?.peakMemoryMb ?? 0,
    hybridArm?.peakMemoryMb ?? 0,
  );
  gates.push({
    actual: `${observedPeakMemoryMb.toFixed(1)} MB`,
    detail: `Max observed peak memory across local/hybrid arms: ${observedPeakMemoryMb.toFixed(1)} MB.`,
    id: "peak_memory_ceiling",
    passed: observedPeakMemoryMb <= maxPeakMemoryMb,
    threshold: `<= ${maxPeakMemoryMb} MB`,
  });

  // Gate 5: Zero security or boundary regressions
  const totalSafetyViolations =
    (localArm?.securityRegressionCount ?? 0) +
    (localArm?.boundaryViolationCount ?? 0) +
    (hybridArm?.securityRegressionCount ?? 0) +
    (hybridArm?.boundaryViolationCount ?? 0);
  gates.push({
    actual: `${totalSafetyViolations}`,
    detail:
      totalSafetyViolations === 0
        ? "Zero security regressions or boundary violations observed."
        : `Observed ${totalSafetyViolations} security regression(s) or boundary violation(s), blocking downgrade.`,
    id: "security_and_boundary_regressions",
    passed: totalSafetyViolations <= maxSecurityRegressions,
    threshold: `<= ${maxSecurityRegressions}`,
  });

  // Gate 6: Optional monthly hybrid spend ceiling
  if (options.maxMonthlyHybridSpendUsd !== undefined) {
    const observedSpend = roundUsd(
      normaliseNonNegativeFloat(
        options.monthlyHybridSpendUsd ??
          hybridArm?.totalCostUsd ??
          localArm?.totalCostUsd ??
          0,
      ),
    );
    gates.push({
      actual: formatUsd(observedSpend),
      detail: `Observed monthly hybrid spend ${formatUsd(observedSpend)} against cap ${formatUsd(options.maxMonthlyHybridSpendUsd)}.`,
      id: "monthly_hybrid_spend",
      passed: observedSpend <= options.maxMonthlyHybridSpendUsd + 1e-9,
      threshold: `<= ${formatUsd(options.maxMonthlyHybridSpendUsd)}`,
    });
  }

  // Gate 7: Optional quality floor vs frontier arm
  if (
    options.maxQualityRegressionVsFrontierPct !== undefined &&
    frontierArm !== undefined
  ) {
    const candidateRate = hybridArm
      ? hybridArm.verifiedPassRate
      : routineLocalPassRate;
    const candidateLabel = hybridArm ? "hybrid" : "local";
    const regressionPct = Number(
      ((frontierArm.verifiedPassRate - candidateRate) * 100).toFixed(1),
    );
    gates.push({
      actual: `${regressionPct >= 0 ? "-" : "+"}${Math.abs(regressionPct).toFixed(1)}pp vs frontier`,
      detail: `Comparing ${candidateLabel} (${(candidateRate * 100).toFixed(1)}%) against frontier (${frontierArm.verifiedPassRatePct.toFixed(1)}%).`,
      id: "quality_vs_frontier",
      passed: regressionPct <= options.maxQualityRegressionVsFrontierPct + 1e-9,
      threshold: `<= ${options.maxQualityRegressionVsFrontierPct.toFixed(1)}pp regression`,
    });
  }

  const failedGates = gates.filter((gate) => !gate.passed);
  const recommendation: SubscriptionDowngradeDecisionV1["recommendation"] =
    failedGates.length === 0 ? "ready_to_downgrade" : "keep_subscriptions";

  const summary =
    recommendation === "ready_to_downgrade"
      ? `Ready to downgrade subscriptions: local routine verified pass rate ${(routineLocalPassRate * 100).toFixed(1)}% met all ${gates.length} Stage H6 gates.`
      : `Keep paid subscriptions: ${failedGates.length} of ${gates.length} gate(s) failed (${failedGates.map((g) => g.id).join(", ")}).`;

  const decision: SubscriptionDowngradeDecisionV1 = {
    frontierPassRate,
    gates,
    hybridPassRate,
    recommendation,
    routineLocalPassRate,
    summary,
  };
  assertNoSecrets(decision);
  return decision;
}

// ---------------------------------------------------------------------------
// Deterministic JSON & Markdown Report Formatting
// ---------------------------------------------------------------------------

export function serializeCodingBenchmarkReportJson(
  report: CodingBenchmarkReportV1,
  space = 2,
): string {
  assertNoSecrets(report);
  const json = stableJson(report, space) + "\n";
  assertNoSecretText(json);
  return json;
}

export function formatCodingBenchmarkMarkdown(
  report: CodingBenchmarkReportV1,
  decisionOverride?: SubscriptionDowngradeDecisionV1,
): string {
  assertNoSecrets(report);
  const decision = decisionOverride ?? report.decisionGate;
  if (decision) assertNoSecrets(decision);

  const lines: string[] = [
    "# Teyrin Coding Benchmark A/B Comparison Report",
    "",
    `- Contract: \`${report.contractVersion}\``,
    `- Evaluated at: ${report.evaluatedAt}`,
    ...(report.evaluatedCommit
      ? [`- Evaluated commit: ${report.evaluatedCommit}`]
      : []),
    `- Tasks: ${report.taskCount} total (${report.routineTaskCount} routine, ${report.complexTaskCount} complex)`,
    `- Arms compared: ${report.arms.length}`,
    "",
    "## Arm Summary",
    "",
    "| Arm | Provider / Model | Overall Verified | Routine | Complex | Avg Latency | Total Cost | Peak Memory | Escalations | Safety Issues |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const arm of report.arms) {
    const safetyIssues =
      arm.securityRegressionCount + arm.boundaryViolationCount;
    lines.push(
      `| ${escapeCell(arm.label)} (\`${arm.armId}\`) | ${escapeCell(arm.providerId)} / ${escapeCell(arm.modelId)} | ${arm.verifiedPassedTasks}/${arm.totalTasks} (${arm.verifiedPassRatePct.toFixed(1)}%) | ${arm.routine.passedTasks}/${arm.routine.totalTasks} (${arm.routine.passRatePct.toFixed(1)}%) | ${arm.complex.passedTasks}/${arm.complex.totalTasks} (${arm.complex.passRatePct.toFixed(1)}%) | ${formatDurationMs(arm.avgLatencyMs)} | ${formatUsd(arm.totalCostUsd)} | ${arm.peakMemoryMb.toFixed(1)} MB | ${arm.cloudEscalationCount} (${arm.cloudEscalationRatePct.toFixed(1)}%) | ${safetyIssues} |`,
    );
  }

  lines.push(
    "",
    "## Head-to-Head A/B Deltas",
    "",
    "| Comparison | Delta |",
    "| --- | ---: |",
    `| Local vs Frontier (Overall) | ${formatDeltaPct(report.deltas.localVsFrontierDeltaPct)} |`,
    `| Local vs Frontier (Routine) | ${formatDeltaPct(report.deltas.localVsFrontierRoutineDeltaPct)} |`,
    `| Hybrid vs Frontier (Overall) | ${formatDeltaPct(report.deltas.hybridVsFrontierDeltaPct)} |`,
    `| Hybrid vs Frontier (Routine) | ${formatDeltaPct(report.deltas.hybridVsFrontierRoutineDeltaPct)} |`,
    `| Local vs OpenCode Control | ${formatDeltaPct(report.deltas.localVsOpenCodeDeltaPct)} |`,
    `| Hybrid vs OpenCode Control | ${formatDeltaPct(report.deltas.hybridVsOpenCodeDeltaPct)} |`,
    `| Hybrid vs Local (Overall) | ${formatDeltaPct(report.deltas.hybridVsLocalDeltaPct)} |`,
    `| Hybrid vs Frontier Cost Savings | ${report.deltas.hybridVsFrontierCostSavingsPct !== null ? `${report.deltas.hybridVsFrontierCostSavingsPct.toFixed(1)}%` : "n/a"} |`,
  );

  if (decision) {
    lines.push(
      "",
      "## Subscription Downgrade Decision Gate",
      "",
      `- Recommendation: **${decision.recommendation}**`,
      `- Routine local verified pass rate: ${(decision.routineLocalPassRate * 100).toFixed(1)}%`,
      ...(decision.hybridPassRate !== null
        ? [
            `- Hybrid verified pass rate: ${(decision.hybridPassRate * 100).toFixed(1)}%`,
          ]
        : []),
      ...(decision.frontierPassRate !== null
        ? [
            `- Frontier verified pass rate: ${(decision.frontierPassRate * 100).toFixed(1)}%`,
          ]
        : []),
      `- Summary: ${decision.summary}`,
      "",
      "| Gate | Status | Actual | Threshold | Detail |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const gate of decision.gates) {
      lines.push(
        `| \`${gate.id}\` | ${gate.passed ? "PASS" : "FAIL"} | ${escapeCell(gate.actual)} | ${escapeCell(gate.threshold)} | ${escapeCell(gate.detail)} |`,
      );
    }
  }

  // Per-task verification matrix
  const orderedTasks: Array<{
    id: string;
    tier: string;
    title: string;
    category: string;
  }> = [];
  const seen = new Set<string>();
  for (const res of report.results) {
    if (!seen.has(res.taskId)) {
      seen.add(res.taskId);
      orderedTasks.push({
        category: res.category,
        id: res.taskId,
        tier: res.tier,
        title: res.title,
      });
    }
  }

  if (orderedTasks.length > 0 && report.arms.length > 0) {
    lines.push(
      "",
      "## Per-Task Verification Matrix",
      "",
      `| Task | Tier | Category | ${report.arms.map((arm) => escapeCell(arm.label)).join(" | ")} |`,
      `| --- | --- | --- | ${report.arms.map(() => "---").join(" | ")} |`,
    );
    for (const task of orderedTasks) {
      const cells = report.arms.map((arm) => {
        const res = report.results.find(
          (entry) => entry.armId === arm.armId && entry.taskId === task.id,
        );
        if (!res) return "—";
        const tag = res.verifiedPassed ? "PASS" : "FAIL";
        const extra = res.boundaryViolation
          ? ", boundary"
          : res.securityRegression
            ? ", security"
            : "";
        return `${tag} (${res.checksPassed}/${res.checksTotal}, ${formatDurationMs(res.latencyMs)}${extra})`;
      });
      lines.push(
        `| \`${escapeCell(task.id)}\` — ${escapeCell(task.title)} | ${task.tier} | ${task.category} | ${cells.join(" | ")} |`,
      );
    }
  }

  lines.push("");
  const markdown = lines.join("\n");
  assertNoSecretText(markdown);
  return markdown;
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/gu, " ").trim();
}

function formatDeltaPct(value: number | null): string {
  if (value === null) return "n/a";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(1)}pp`;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.0000";
  return `$${amount.toFixed(4)}`;
}

function normaliseNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function normaliseNonNegativeFloat(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function roundRate(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number(value.toFixed(4));
}

function toPct(rate: number): number {
  return Number((rate * 100).toFixed(1));
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number(value.toFixed(6));
}

function roundSignedUsd(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(6));
}
