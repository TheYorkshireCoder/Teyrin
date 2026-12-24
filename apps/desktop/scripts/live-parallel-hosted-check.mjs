/* global setTimeout, structuredClone, window */
/* Live Electron acceptance check proving genuine simultaneous hosted-worker
 * execution (`concurrency = 2`, `peakActiveConcurrency >= 2`, `overlapMs > 0`)
 * using economical hosted inference without local Ollama.
 *
 * Launches the installed `/Applications/Teyrin.app` using the owner's active
 * profile (without reading any secret files), snapshots and temporarily sets
 * hosted routes + concurrency=2 for the 3-step DAG trial, restores the owner's
 * original routing configuration on exit, and prints verified overlap + spend.
 *
 * Run explicitly:
 *   node apps/desktop/scripts/live-parallel-hosted-check.mjs
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { _electron as electron } from "@playwright/test";

const INSTALLED_APP_BINARY = "/Applications/Teyrin.app/Contents/MacOS/Teyrin";
const RELEASE_APP_BINARY = join(
  import.meta.dirname,
  "..",
  "release",
  "mac-arm64",
  "Teyrin.app",
  "Contents",
  "MacOS",
  "Teyrin",
);
const BINARY = existsSync(INSTALLED_APP_BINARY)
  ? INSTALLED_APP_BINARY
  : RELEASE_APP_BINARY;

const AUTHOR = {
  email: "live-hosted-parallel@teyrin.local",
  name: "Teyrin Live Hosted Check",
};

const ROLE_KEYS = [
  "architect",
  "localWorker",
  "reviewer",
  "research",
  "repair",
  "specialist",
  "background",
  "cloudEscalation",
];

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createThreeStepRepository() {
  const repoPath = mkdtempSync(join(tmpdir(), "teyrin-live-hosted-par-"));
  git(repoPath, "init", "-q", "--initial-branch=main");
  git(repoPath, "config", "user.email", AUTHOR.email);
  git(repoPath, "config", "user.name", AUTHOR.name);
  mkdirSync(join(repoPath, "src"), { recursive: true });
  mkdirSync(join(repoPath, "test"), { recursive: true });

  writeFileSync(
    join(repoPath, "package.json"),
    JSON.stringify(
      {
        name: "teyrin-live-hosted-parallel-check",
        private: true,
        scripts: { test: "node --test" },
        type: "module",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(repoPath, "src", "alpha.mjs"),
    "export function add(a, b) {\n  return a - b;\n}\n",
    "utf8",
  );
  writeFileSync(
    join(repoPath, "src", "beta.mjs"),
    "export function doubleValue(x) {\n  return x * 3;\n}\n",
    "utf8",
  );
  writeFileSync(
    join(repoPath, "src", "combined.mjs"),
    'import { add } from "./alpha.mjs";\nimport { doubleValue } from "./beta.mjs";\n\nexport function doubleSum(a, b) {\n  return add(a, b) + doubleValue(0);\n}\n',
    "utf8",
  );
  writeFileSync(
    join(repoPath, "test", "alpha.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "../src/alpha.mjs";\n\ntest("add sums two numbers", () => {\n  assert.equal(add(2, 3), 5);\n  assert.equal(add(10, 4), 14);\n});\n',
    "utf8",
  );
  writeFileSync(
    join(repoPath, "test", "beta.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { doubleValue } from "../src/beta.mjs";\n\ntest("doubleValue multiplies by 2", () => {\n  assert.equal(doubleValue(4), 8);\n  assert.equal(doubleValue(7), 14);\n});\n',
    "utf8",
  );
  writeFileSync(
    join(repoPath, "test", "combined.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { doubleSum } from "../src/combined.mjs";\n\ntest("doubleSum doubles the sum", () => {\n  assert.equal(doubleSum(2, 3), 10);\n  assert.equal(doubleSum(4, 5), 18);\n});\n',
    "utf8",
  );

  git(repoPath, "add", ".");
  git(repoPath, "commit", "-q", "-m", "fixture: initial failing repo");
  const initialTest = spawnSync(process.execPath, ["--test"], {
    cwd: repoPath,
    encoding: "utf8",
  });
  assert.notEqual(initialTest.status, 0);
  return { baseSha: git(repoPath, "rev-parse", "main"), repoPath };
}

function buildOrchestratePrompt() {
  return [
    "Fix three bugs using a 3-step DAG so `npm test` passes without editing any files under `test/`:",
    "1. `step-a` (independent, no dependencies): In `src/alpha.mjs`, fix `add(a, b)` to return `a + b` instead of `a - b`.",
    "2. `step-b` (independent, no dependencies): In `src/beta.mjs`, fix `doubleValue(x)` to return `x * 2` instead of `x * 3`.",
    "3. `step-c` (depends on BOTH `step-a` and `step-b`): In `src/combined.mjs`, fix `doubleSum(a, b)` to return `doubleValue(add(a, b))`.",
    'Plan `step-a` and `step-b` as two independent parallel steps with no dependencies, and `step-c` with `dependencies: ["step-a", "step-b"]`, then run `npm test` to verify.',
  ].join("\n");
}

function parseIsoMs(v) {
  if (typeof v !== "string" || !v) return null;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
}

function computeIntervalOverlapMs(a, b) {
  if (
    typeof a?.startedAtMs !== "number" ||
    typeof a?.completedAtMs !== "number" ||
    typeof b?.startedAtMs !== "number" ||
    typeof b?.completedAtMs !== "number"
  ) {
    return 0;
  }
  return Math.max(
    0,
    Math.min(a.completedAtMs, b.completedAtMs) -
      Math.max(a.startedAtMs, b.startedAtMs),
  );
}

function computeSweepLinePeakConcurrency(workers) {
  const edges = [];
  for (const w of workers) {
    if (
      typeof w.startedAtMs === "number" &&
      typeof w.completedAtMs === "number" &&
      w.completedAtMs >= w.startedAtMs
    ) {
      edges.push({ delta: 1, ts: w.startedAtMs });
      edges.push({ delta: -1, ts: w.completedAtMs });
    }
  }
  edges.sort((l, r) => l.ts - r.ts || l.delta - r.delta);
  let active = 0;
  let peak = 0;
  for (const edge of edges) {
    active += edge.delta;
    if (active > peak) peak = active;
  }
  return peak;
}

async function waitForMainWindow(app) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const win of app.windows()) {
      const url = win.url();
      if (!url.includes("view=quick-capture") && url !== "about:blank") {
        await win.waitForLoadState("domcontentloaded");
        return win;
      }
    }
    await sleep(200);
  }
  throw new Error("Timed out waiting for Teyrin main window.");
}

async function main() {
  assert.ok(existsSync(BINARY), `Expected packaged app binary at ${BINARY}.`);
  const { baseSha, repoPath } = createThreeStepRepository();
  const launchEnv = { ...process.env };
  delete launchEnv.VITE_DEV_SERVER_URL;

  let app;
  let page;
  let savedSnapshot = null;

  try {
    app = await electron.launch({
      args: ["--disable-gpu"],
      env: launchEnv,
      executablePath: BINARY,
    });
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [folder],
      });
      dialog.showMessageBox = async () => ({
        checkboxChecked: false,
        response: 0,
      });
    }, repoPath);

    page = await waitForMainWindow(app);
    await page.waitForFunction(
      () => Boolean(window.teyrin?.orchestrate),
      null,
      {
        timeout: 30_000,
      },
    );

    await app.evaluate(({ BrowserWindow }) => {
      const state = (globalThis.__teyrinHostedTel = { events: [] });
      for (const win of BrowserWindow.getAllWindows()) {
        const orig = win.webContents.send.bind(win.webContents);
        win.webContents.send = (ch, ...args) => {
          try {
            if (
              ch === "teyrin:chat:event" &&
              args[0]?.chatEvent?.type === "orchestration.updated"
            ) {
              state.events.push({
                capturedAtMs: Date.now(),
                occurredAt: args[0].chatEvent.occurredAt ?? null,
                orchestration: structuredClone(args[0].chatEvent.orchestration),
              });
            }
          } catch {
            // Non-fatal telemetry error.
          }
          return orig(ch, ...args);
        };
      }
    });

    // Clean up only stale disposable test workspaces created by live harnesses
    // in temp directories so we don't hit the 30-workspace cap on the owner profile.
    await page.evaluate(async () => {
      const state = await window.teyrin.code.state();
      const targets = (state.workspaces ?? []).filter((workspace) => {
        const hostPath = workspace.source?.hostPath ?? "";
        const name = workspace.name ?? "";
        return (
          /^(?:teyrin-live-(?:engine|selfdev|hosted-par)|teyrin-hosted-par|teyrin-selfdev|teyrin-cd-parallel)-/u.test(
            name,
          ) ||
          /\/(?:teyrin-live-(?:engine|selfdev|hosted-par)|teyrin-hosted-par|teyrin-selfdev-(?:base|slice)|teyrin-cd-parallel)-/u.test(
            hostPath,
          )
        );
      });
      for (const workspace of targets) {
        await window.teyrin.code.remove(workspace.id).catch(() => undefined);
      }
    });

    const initial = await page.evaluate(async () => {
      const [
        providerState,
        orchestrate,
        routes,
        usage,
        confidentialAccess,
        codeState,
        goalRuns,
      ] = await Promise.all([
        window.teyrin.provider.getState(),
        window.teyrin.orchestrate.getRoutes(),
        window.teyrin.routes.get(),
        window.teyrin.usage.summary(),
        window.teyrin.models.confidentialAccess.get(),
        window.teyrin.code.state(),
        window.teyrin.orchestrate.listGoalRuns(),
      ]);
      return {
        codeState,
        confidentialAccess,
        goalRuns,
        orchestrate,
        providerState,
        routes,
        usage,
      };
    });

    const existingGoalRunIds = new Set(
      initial.goalRuns.map((g) => g.goalRunId),
    );
    savedSnapshot = {
      confidentialAccess: initial.confidentialAccess,
      confidentialProviderId: null,
      concurrency: initial.orchestrate.concurrency,
      createdWorkspaceId: null,
      routes: initial.orchestrate.routes,
      routingPreset: initial.routes.routingPreset,
      selectedWorkspaceId:
        initial.codeState.activeWorkspaceId ??
        initial.codeState.selectedWorkspaceId ??
        null,
    };

    const deepseek = initial.providerState.profiles.find(
      (p) => p.id === "deepseek" && p.configured,
    );
    const openrouter = initial.providerState.profiles.find(
      (p) => p.id === "openrouter" && p.configured,
    );
    const chosenHosted = deepseek
      ? {
          architectModel: deepseek.models.includes("deepseek-reasoner")
            ? "deepseek-reasoner"
            : "deepseek-chat",
          providerId: "deepseek",
          workerModel: "deepseek-chat",
        }
      : openrouter
        ? {
            architectModel:
              openrouter.configuredDefaultModel || openrouter.models[0],
            providerId: "openrouter",
            workerModel:
              openrouter.configuredDefaultModel || openrouter.models[0],
          }
        : null;
    assert.ok(
      chosenHosted,
      "Expected at least one economical hosted API provider (DeepSeek or OpenRouter) configured on the owner profile.",
    );

    savedSnapshot.confidentialProviderId = chosenHosted.providerId;
    const startUsageCostUsd = initial.usage.today.costUsd ?? 0;

    await page.evaluate(
      async ({ chosenHosted, roleKeys }) => {
        await window.teyrin.models.confidentialAccess.set({
          allowed: true,
          providerId: chosenHosted.providerId,
        });
        await window.teyrin.models.setRoutingPreset("autonomous_value");
        await window.teyrin.orchestrate.setConcurrency(2);
        const patch = {};
        for (const role of roleKeys) {
          patch[role] = {
            engineId: "native",
            model:
              role === "architect" || role === "cloudEscalation"
                ? chosenHosted.architectModel
                : chosenHosted.workerModel,
            providerId: chosenHosted.providerId,
          };
        }
        await window.teyrin.orchestrate.setRoutes(patch);
      },
      { chosenHosted, roleKeys: ROLE_KEYS },
    );

    const workspace = await page.evaluate(() =>
      window.teyrin.code.openFolder(),
    );
    assert.ok(
      workspace?.id,
      "Temporary 3-step hosted repository did not open.",
    );
    savedSnapshot.createdWorkspaceId = workspace.id;
    await page.evaluate((id) => window.teyrin.code.select(id), workspace.id);

    console.log(
      `[live-hosted-par] Configured hosted parallel routes provider=${chosenHosted.providerId} worker=${chosenHosted.workerModel} concurrency=2 workspace=${workspace.id} (zero Ollama).`,
    );

    const startedAtMs = Date.now();
    await page.evaluate(async (prompt) => {
      window.__teyrinHostedEvents = [];
      await window.teyrin.chat.start(
        {
          chatMode: "orchestrate",
          intent: "work",
          prompt,
          runUntilComplete: true,
        },
        (event) => window.__teyrinHostedEvents.push(event),
      );
    }, buildOrchestratePrompt());

    const deadline = startedAtMs + 8 * 60_000;
    let run;
    let pollPeak = 0;
    const stepTel = new Map();

    while (Date.now() < deadline) {
      const pending = await page.evaluate(() => window.teyrin.approvals.list());
      for (const item of pending) {
        await page.evaluate(
          ({ approvalId, nonce }) =>
            window.teyrin.approvals.decide({
              approvalId,
              decision: "allow_once",
              nonce,
            }),
          { approvalId: item.approvalId, nonce: item.nonce },
        );
      }

      const goalRuns = await page.evaluate(() =>
        window.teyrin.orchestrate.listGoalRuns(),
      );
      const active = goalRuns.find((g) => !existingGoalRunIds.has(g.goalRunId));
      if (active) {
        const runningNow = active.steps.filter(
          (s) => s.status === "running",
        ).length;
        if (runningNow > pollPeak) pollPeak = runningNow;
        for (const step of active.steps) {
          const ex = stepTel.get(step.id) ?? {};
          const now = Date.now();
          if (step.status === "running") {
            ex.firstRunningAtMs ??= now;
            ex.lastRunningAtMs = now;
          }
          stepTel.set(step.id, ex);
        }
        if (
          [
            "awaiting_merge_approval",
            "completed",
            "failed",
            "cancelled",
          ].includes(active.status)
        ) {
          run = active;
          break;
        }
      }
      await sleep(300);
    }

    assert.ok(run, "Timed out waiting for hosted parallel orchestration.");
    assert.equal(
      run.status,
      "awaiting_merge_approval",
      `Expected awaiting_merge_approval, got ${run.status}: ${run.lastError ?? ""}`,
    );

    const tel = await app.evaluate(
      () => globalThis.__teyrinHostedTel?.events ?? [],
    );
    let eventPeak = 0;
    for (const entry of tel) {
      const orch = entry.orchestration;
      const sample = Math.max(
        orch?.activeConcurrency ?? 0,
        Array.isArray(orch?.goalSteps)
          ? orch.goalSteps.filter((s) => s.status === "running").length
          : 0,
      );
      if (sample > eventPeak) eventPeak = sample;
    }

    const workers = run.steps.map((s) => {
      const ob = stepTel.get(s.id) ?? {};
      const sMs = parseIsoMs(s.startedAt) ?? ob.firstRunningAtMs ?? null;
      const eMs = parseIsoMs(s.finishedAt) ?? ob.lastRunningAtMs ?? null;
      return {
        dependencies: s.dependencies ?? [],
        id: s.id,
        modelId: s.route?.modelId ?? null,
        providerId: s.route?.providerId ?? null,
        startedAtMs: sMs,
        completedAtMs: eMs,
        worktreePath: s.worktreePath ?? null,
      };
    });

    const indep = workers.filter((w) => w.dependencies.length === 0);
    assert.ok(
      indep.length >= 2,
      `Expected >=2 independent workers: ${JSON.stringify(workers)}`,
    );
    assert.notEqual(indep[0].worktreePath, indep[1].worktreePath);
    assert.ok(
      indep[0].providerId !== "ollama" && indep[1].providerId !== "ollama",
    );

    const overlapMs = computeIntervalOverlapMs(indep[0], indep[1]);
    const sweepPeak = computeSweepLinePeakConcurrency(workers);
    const peakActiveConcurrency = Math.max(pollPeak, eventPeak, sweepPeak);

    assert.ok(
      peakActiveConcurrency >= 2 && overlapMs > 0,
      `Expected genuine simultaneous hosted execution (peakActiveConcurrency=${peakActiveConcurrency}, overlapMs=${overlapMs}): ${JSON.stringify(workers)}`,
    );

    await page.evaluate(
      (goalRunId) => window.teyrin.orchestrate.mergeVerifiedGoal(goalRunId),
      run.goalRunId,
    );

    const mergeDeadline = Date.now() + 60_000;
    let merged = false;
    while (Date.now() < mergeDeadline) {
      const runs = await page.evaluate(() =>
        window.teyrin.orchestrate.listGoalRuns(),
      );
      const cur = runs.find((r) => r.goalRunId === run.goalRunId);
      if (cur?.status === "completed") {
        merged = true;
        break;
      }
      await sleep(300);
    }
    assert.ok(merged, "Goal run did not complete merge cleanly.");

    const verifiedSha = run.finalVerification?.commitSha;
    const headSha = git(repoPath, "rev-parse", "main");
    assert.equal(headSha, verifiedSha);
    assert.notEqual(headSha, baseSha);

    const testResult = spawnSync(process.execPath, ["--test"], {
      cwd: repoPath,
      encoding: "utf8",
    });
    assert.equal(testResult.status, 0, testResult.stderr);

    const endUsage = await page.evaluate(() => window.teyrin.usage.summary());
    const spendUsd = Number(
      Math.max(0, (endUsage.today.costUsd ?? 0) - startUsageCostUsd).toFixed(6),
    );
    const elapsedMs = Date.now() - startedAtMs;

    const report = {
      elapsedMs,
      mergedSha: headSha,
      overlapMs,
      peakActiveConcurrency,
      providerId: chosenHosted.providerId,
      spendUsd,
      stepCount: workers.length,
      workers,
    };
    console.log(`[live-hosted-par] PASS REPORT_JSON=${JSON.stringify(report)}`);
  } finally {
    if (page && savedSnapshot) {
      await page
        .evaluate(async (snap) => {
          if (snap.createdWorkspaceId) {
            await window.teyrin.code
              .remove(snap.createdWorkspaceId)
              .catch(() => undefined);
          }
          if (snap.selectedWorkspaceId) {
            await window.teyrin.code
              .select(snap.selectedWorkspaceId)
              .catch(() => undefined);
          }
          const caList = snap.confidentialAccess?.allowedProviders;
          if (Array.isArray(caList) && snap.confidentialProviderId) {
            await window.teyrin.models.confidentialAccess
              .set({
                allowed: caList.includes(snap.confidentialProviderId),
                providerId: snap.confidentialProviderId,
              })
              .catch(() => undefined);
          }
          if (snap.routingPreset) {
            await window.teyrin.models.setRoutingPreset(snap.routingPreset);
          }
          if (typeof snap.concurrency === "number") {
            await window.teyrin.orchestrate.setConcurrency(snap.concurrency);
          }
          if (snap.routes) {
            await window.teyrin.orchestrate.setRoutes(snap.routes);
          }
        }, savedSnapshot)
        .catch(() => undefined);
    }
    await app?.close().catch(() => undefined);
    rmSync(repoPath, { force: true, recursive: true });
  }
}

await main();
