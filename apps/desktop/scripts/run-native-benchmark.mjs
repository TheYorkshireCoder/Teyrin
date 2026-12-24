/* Runs a native-only architect/worker/reviewer benchmark in the installed app.
 *
 * Every arm uses Teyrin's own execution engine. No Antigravity, Codex, Claude
 * Code or OpenCode step is required. Models are the owner's configured
 * economical API routes and local Ollama models.
 *
 * The JSON ledger retains every attempt, including failed and repeated runs.
 * docs/reboot/NATIVE_BENCHMARK.md is rendered from that ledger.
 *
 *   TEYRIN_NATIVE_APP=/Applications/Teyrin.app/Contents/MacOS/Teyrin \
 *   node apps/desktop/scripts/run-native-benchmark.mjs
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURES = (
  process.env.TEYRIN_NATIVE_FIXTURES ?? "fix-add,slugify,retry,merge-prefs"
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const APP =
  process.env.TEYRIN_NATIVE_APP ??
  "/Applications/Teyrin.app/Contents/MacOS/Teyrin";
const DOCS = join(import.meta.dirname, "..", "..", "..", "docs", "reboot");
const LEDGER = join(DOCS, "NATIVE_BENCHMARK_RESULTS.json");
const REPORT = join(DOCS, "NATIVE_BENCHMARK.md");

/* Each arm names the exact native route for every role. A model is never
 * inferred from a name suffix; the live check validates every provider and
 * model against the app's own permitted list before dispatch. */
const ARMS = [
  {
    architect: { model: "deepseek-chat", providerId: "deepseek" },
    id: "native-deepseek-chat-all",
    label: "Native / DeepSeek Chat (all roles)",
    reviewer: { model: "deepseek-chat", providerId: "deepseek" },
    worker: { model: "deepseek-chat", providerId: "deepseek" },
  },
  {
    architect: { model: "deepseek-reasoner", providerId: "deepseek" },
    id: "native-deepseek-reasoner-architect",
    label: "Native / DeepSeek Reasoner architect + Chat worker",
    reviewer: { model: "deepseek-chat", providerId: "deepseek" },
    worker: { model: "deepseek-chat", providerId: "deepseek" },
  },
  {
    architect: { model: "deepseek-chat", providerId: "deepseek" },
    fixtures: ["fix-add"],
    id: "native-ollama-worker",
    label: "Native / local Ollama qwen3:8b worker",
    reviewer: { model: "deepseek-chat", providerId: "deepseek" },
    worker: { model: "qwen3:8b", providerId: "ollama" },
  },
  {
    architect: { model: "deepseek-chat", providerId: "deepseek" },
    fixtures: ["fix-add"],
    id: "native-openrouter-flash-worker",
    label: "Native / OpenRouter DeepSeek Flash worker",
    reviewer: { model: "deepseek-chat", providerId: "deepseek" },
    worker: {
      model: "deepseek/deepseek-v4.1-flash-1017",
      providerId: "openrouter",
    },
  },
];

const selectedArmIds = new Set(
  (process.env.TEYRIN_NATIVE_ARMS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);
const arms =
  selectedArmIds.size > 0
    ? ARMS.filter((arm) => selectedArmIds.has(arm.id))
    : ARMS;

const scriptPath = join(import.meta.dirname, "live-engine-check.mjs");

function loadLedger() {
  if (process.env.TEYRIN_NATIVE_RESET_LEDGER === "1") return [];
  try {
    return JSON.parse(readFileSync(LEDGER, "utf8"));
  } catch {
    return [];
  }
}

function saveLedger(entries) {
  writeFileSync(LEDGER, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
}

function runOne(arm, fixture) {
  const jsonOut = join(
    mkdtempSync(join(tmpdir(), "teyrin-native-result-")),
    "result.jsonl",
  );
  const env = {
    ...process.env,
    TEYRIN_LIVE_APP: APP,
    TEYRIN_LIVE_ARCHITECT_MODEL: arm.architect.model,
    TEYRIN_LIVE_ARCHITECT_PROVIDER: arm.architect.providerId,
    TEYRIN_LIVE_ENGINE: "native",
    TEYRIN_LIVE_ENGINE_MODE: "native",
    TEYRIN_LIVE_ENGINE_TIMEOUT_MS: "600000",
    TEYRIN_LIVE_FIXTURE: fixture,
    TEYRIN_LIVE_JSON_OUT: jsonOut,
    TEYRIN_LIVE_MODEL: arm.worker.model,
    TEYRIN_LIVE_PROFILE: "owner",
    TEYRIN_LIVE_PROVIDER: arm.worker.providerId,
    TEYRIN_LIVE_REVIEWER_MODEL: arm.reviewer.model,
    TEYRIN_LIVE_REVIEWER_PROVIDER: arm.reviewer.providerId,
  };
  const startedMs = Date.now();
  let stdout;
  let stderr;
  let exitCode;
  try {
    stdout = execFileSync(process.execPath, [scriptPath], {
      cwd: join(import.meta.dirname, ".."),
      encoding: "utf8",
      env,
      timeout: 660_000,
    });
    exitCode = 0;
  } catch (error) {
    exitCode = typeof error.status === "number" ? error.status : 1;
    stdout = typeof error.stdout === "string" ? error.stdout : "";
    stderr = typeof error.stderr === "string" ? error.stderr : String(error);
  }
  let record;
  try {
    const lines = readFileSync(jsonOut, "utf8").split(/\r?\n/u).filter(Boolean);
    record = lines.length > 0 ? JSON.parse(lines.at(-1)) : undefined;
  } catch {
    record = undefined;
  }
  rmSync(join(jsonOut, ".."), { force: true, recursive: true });
  const text = `${stdout}\n${stderr}`;
  const reportedError =
    /"lastError":\s*"([^"]+)"/u.exec(text)?.[1] ??
    /"verificationSummary":\s*"([^"]+)"/u.exec(text)?.[1];
  return {
    ...(record ?? {}),
    armId: arm.id,
    armLabel: arm.label,
    architect: arm.architect,
    reviewer: arm.reviewer,
    worker: arm.worker,
    durationMs: Date.now() - startedMs,
    ...(record
      ? record.error
        ? { error: record.error }
        : {}
      : {
          error: reportedError ?? "native run did not produce a result record",
        }),
    exitCode,
    fixture,
    verified: record?.verified === true,
  };
}

function formatMs(value) {
  return typeof value === "number" ? `${value} ms` : "unavailable";
}

function formatUsd(value) {
  return typeof value === "number" ? `$${value.toFixed(4)}` : "unavailable";
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[middle - 1] + sorted[middle]) / 2)
    : sorted[middle];
}

function swapUsage() {
  try {
    return execFileSync("sysctl", ["-n", "vm.swapusage"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "unavailable";
  }
}

function routeLabel(route) {
  return `${route.providerId}/${route.model}`;
}

function render(entries) {
  const lines = [
    "# Native-only architect / worker / reviewer benchmark",
    "",
    "Generated by `apps/desktop/scripts/run-native-benchmark.mjs` against the",
    "installed Teyrin app. Every arm runs through Teyrin's native engine only;",
    "no Antigravity, Codex, Claude Code or OpenCode step is required.",
    "",
    `Host memory at last render: \`${swapUsage()}\`.`,
    "",
    "The JSON ledger `NATIVE_BENCHMARK_RESULTS.json` retains every attempt,",
    "including failed and repeated runs. This report is rendered from it.",
    "",
    "| Fixture | Arm | Architect | Worker | Reviewer | Attempt | Verified | Worker step | Goal time | Spent | Approvals |",
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const result of entries) {
    lines.push(
      `| ${result.fixture} | ${result.armLabel} | ${routeLabel(result.architect)} | ${routeLabel(result.worker)} | ${routeLabel(result.reviewer)} | ${result.attempt} | ${result.verified ? "Yes" : "No"} | ${formatMs(result.stepMs)} | ${formatMs(result.goalMs)} | ${formatUsd(result.spentUsd)} | ${result.approvals ?? "unavailable"} |`,
    );
  }

  lines.push("", "## First attempt versus eventual success", "");
  lines.push(
    "| Arm | Fixture | Attempts | First attempt | Eventual | Median worker step | Median goal time | Total known spend | Unknown cost attempts |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  const groups = new Map();
  for (const result of entries) {
    const key = `${result.armId}\u0000${result.fixture}`;
    const group = groups.get(key) ?? [];
    group.push(result);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const sorted = [...group].sort((a, b) => a.attempt - b.attempt);
    const arm = sorted[0];
    const knownSpend = sorted.filter(
      (result) => typeof result.spentUsd === "number",
    );
    const unknownCost = sorted.length - knownSpend.length;
    const medianStep = median(
      sorted
        .map((result) => result.stepMs)
        .filter((value) => typeof value === "number"),
    );
    const medianGoal = median(
      sorted
        .map((result) => result.goalMs)
        .filter((value) => typeof value === "number"),
    );
    lines.push(
      `| ${arm.armLabel} | ${arm.fixture} | ${sorted.length} | ${sorted[0].verified ? "Yes" : "No"} | ${sorted.some((result) => result.verified) ? "Yes" : "No"} | ${medianStep === null ? "unavailable" : `${medianStep} ms`} | ${medianGoal === null ? "unavailable" : `${medianGoal} ms`} | ${knownSpend.length === 0 ? "unavailable" : `$${knownSpend.reduce((total, result) => total + result.spentUsd, 0).toFixed(4)}`} | ${unknownCost} |`,
    );
  }

  const failures = entries.filter((result) => !result.verified);
  if (failures.length > 0) {
    lines.push("", "## Failed attempts", "");
    for (const failure of failures) {
      lines.push(
        `- **Attempt ${failure.attempt} — ${failure.fixture} / ${failure.armLabel}:** ${(failure.error ?? "verification failed").replace(/\.$/u, "")}. Cost ${formatUsd(failure.spentUsd)}, goal ${formatMs(failure.goalMs)}, worker step ${formatMs(failure.stepMs)}.`,
      );
    }
  }
  lines.push(
    "",
    "Cost is the goal run's recorded `spentUsd`, not an estimate. Where a run",
    "did not record spend, cost is reported as unavailable rather than zero.",
    "Model identity is read from the persisted worker step route and must equal",
    "the arm's explicit provider/model. Local-model failures under host memory",
    "pressure are unavailable, not zero-quality results.",
    "",
    "Do not generalise single attempts; repeat cold and warm runs before drawing",
    "broader conclusions.",
    "",
  );
  return lines.join("\n");
}

const entries = loadLedger();
for (const arm of arms) {
  const armFixtures = arm.fixtures
    ? FIXTURES.filter((fixture) => arm.fixtures.includes(fixture))
    : FIXTURES;
  for (const fixture of armFixtures) {
    console.log(`[native-benchmark] ${arm.id} / ${fixture}`);
    const result = runOne(arm, fixture);
    const attempt =
      entries.filter(
        (entry) => entry.armId === arm.id && entry.fixture === fixture,
      ).length + 1;
    entries.push({
      ...result,
      attempt,
      timestamp: new Date().toISOString(),
    });
    saveLedger(entries);
    console.log(
      `[native-benchmark] ${result.verified ? "PASS" : "FAIL"} ${arm.id}/${fixture} attempt=${attempt} step=${formatMs(result.stepMs)} goal=${formatMs(result.goalMs)} spend=${formatUsd(result.spentUsd)}`,
    );
  }
}

writeFileSync(REPORT, render(entries), "utf8");
console.log(`[native-benchmark] wrote ${REPORT}`);
