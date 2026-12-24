/* global setTimeout, structuredClone, window */
/* Live Electron acceptance check for Phase C (parallel multi-agent
 * orchestration) and Phase D (intelligent model fabric) using local Ollama
 * (qwen3:8b, $0 cost, loopback http://127.0.0.1:11434).
 *
 * Not part of `pnpm test` because it invokes a real local model in the live
 * Electron app. Run explicitly:
 *
 *   corepack pnpm --filter @teyrin/desktop run check:live-cd
 *   corepack pnpm --filter @teyrin/desktop run check:live-cd -- --setup-only
 *   corepack pnpm --filter @teyrin/desktop run check:live-cd -- --compare-sequential
 *   corepack pnpm --filter @teyrin/desktop run check:live-cd -- --json-out /tmp/live-cd.json
 *
 * Prefers the packaged macOS app (`release/mac-arm64/Teyrin.app`) when built,
 * falling back to `electron` + `apps/desktop`. Always uses a fresh disposable
 * `--user-data-dir` and a fresh temporary Git repository in `os.tmpdir()`,
 * leaving the owner's live profile untouched.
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
import { dirname, join, resolve } from "node:path";

import { _electron as electron } from "@playwright/test";
import electronPath from "electron";

function parseCliArgs(argv) {
  let compareSequential = process.env.TEYRIN_LIVE_CD_COMPARE_SEQUENTIAL === "1";
  let jsonOut = process.env.TEYRIN_LIVE_CD_JSON_OUT?.trim() || null;
  let model = process.env.TEYRIN_LIVE_CD_MODEL?.trim() || "qwen3:8b";
  let requireConcurrency2 =
    process.env.TEYRIN_LIVE_CD_REQUIRE_CONCURRENCY_2 === "1";
  let timeoutMs = Number(process.env.TEYRIN_LIVE_CD_TIMEOUT_MS ?? 10 * 60_000);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--compare-sequential") {
      compareSequential = true;
    } else if (arg === "--require-overlap") {
      requireConcurrency2 = true;
    } else if (arg === "--json-out" && argv[i + 1]) {
      jsonOut = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith("--json-out=")) {
      jsonOut = arg.slice("--json-out=".length);
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Number(argv[i + 1]);
      i += 1;
    } else if (arg?.startsWith("--timeout-ms=")) {
      timeoutMs = Number(arg.slice("--timeout-ms=".length));
    }
  }

  return {
    setupOnly: argv.includes("--setup-only"),
    compareSequential,
    jsonOut: jsonOut ? resolve(jsonOut) : null,
    model,
    requireConcurrency2,
    timeoutMs:
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10 * 60_000,
  };
}

const CLI = parseCliArgs(process.argv.slice(2));
const MODEL = CLI.model;
const TIMEOUT_MS = CLI.timeoutMs;
const APP_DIR = join(import.meta.dirname, "..");
const PACKAGED_MAC_BINARY = join(
  APP_DIR,
  "release",
  "mac-arm64",
  "Teyrin.app",
  "Contents",
  "MacOS",
  "Teyrin",
);
const AUTHOR = {
  email: "live-cd-check@teyrin.local",
  name: "Teyrin Live C/D Check",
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
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function createThreeStepRepository() {
  const repoPath = mkdtempSync(join(tmpdir(), "teyrin-live-cd-repo-"));
  git(repoPath, "init", "-q", "--initial-branch=main");
  git(repoPath, "config", "user.email", AUTHOR.email);
  git(repoPath, "config", "user.name", AUTHOR.name);
  mkdirSync(join(repoPath, "src"), { recursive: true });
  mkdirSync(join(repoPath, "test"), { recursive: true });

  writeFileSync(
    join(repoPath, "package.json"),
    JSON.stringify(
      {
        name: "teyrin-live-cd-check",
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
    ["export function add(a, b) {", "  return a - b;", "}", ""].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(repoPath, "src", "beta.mjs"),
    ["export function doubleValue(x) {", "  return x * 3;", "}", ""].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(repoPath, "src", "combined.mjs"),
    [
      'import { add } from "./alpha.mjs";',
      'import { doubleValue } from "./beta.mjs";',
      "",
      "export function doubleSum(a, b) {",
      "  return add(a, b) + doubleValue(0);",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(repoPath, "test", "alpha.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { add } from "../src/alpha.mjs";',
      "",
      'test("add sums two numbers", () => {',
      "  assert.equal(add(2, 3), 5);",
      "  assert.equal(add(10, 4), 14);",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(repoPath, "test", "beta.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { doubleValue } from "../src/beta.mjs";',
      "",
      'test("doubleValue multiplies by 2", () => {',
      "  assert.equal(doubleValue(4), 8);",
      "  assert.equal(doubleValue(7), 14);",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(repoPath, "test", "combined.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { doubleSum } from "../src/combined.mjs";',
      "",
      'test("doubleSum doubles the sum of a and b using add and doubleValue", () => {',
      "  assert.equal(doubleSum(2, 3), 10);",
      "  assert.equal(doubleSum(4, 5), 18);",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  git(repoPath, "add", ".");
  git(
    repoPath,
    "commit",
    "-q",
    "-m",
    "fixture: two independent failing tests plus dependent combined test",
  );

  const initialTest = spawnSync(process.execPath, ["--test"], {
    cwd: repoPath,
    encoding: "utf8",
  });
  assert.notEqual(
    initialTest.status,
    0,
    "Fixture repository tests must fail before orchestration runs.",
  );

  return {
    baseSha: git(repoPath, "rev-parse", "main"),
    repoPath,
  };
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

function parseIsoMs(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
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
  for (const worker of workers) {
    if (
      typeof worker.startedAtMs === "number" &&
      typeof worker.completedAtMs === "number" &&
      worker.completedAtMs >= worker.startedAtMs
    ) {
      edges.push({ delta: 1, ts: worker.startedAtMs });
      edges.push({ delta: -1, ts: worker.completedAtMs });
    }
  }
  // End events (-1) before start events (+1) at identical timestamps so back-to-back
  // serial steps do not inflate peak concurrency.
  edges.sort((left, right) => left.ts - right.ts || left.delta - right.delta);
  let active = 0;
  let peak = 0;
  for (const edge of edges) {
    active += edge.delta;
    if (active > peak) peak = active;
  }
  return peak;
}

function extractWorkerRecords(run, observedStepTelemetry) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  return steps.map((step) => {
    const observed = observedStepTelemetry.get(step.id) ?? {};
    const startedAtMs =
      parseIsoMs(step.startedAt) ?? observed.firstRunningAtMs ?? null;
    const completedAtMs =
      parseIsoMs(step.finishedAt) ?? observed.lastRunningAtMs ?? null;
    const durationMs =
      startedAtMs !== null && completedAtMs !== null
        ? Math.max(0, completedAtMs - startedAtMs)
        : null;
    return {
      commitSha: step.commitSha ?? null,
      completedAtMs,
      dependencies: Array.isArray(step.dependencies)
        ? [...step.dependencies]
        : [],
      durationMs,
      engine: step.engine ?? step.route?.engineId ?? "native",
      id: step.id,
      modelId: step.route?.modelId ?? observed.modelId ?? null,
      providerId: step.route?.providerId ?? observed.providerId ?? null,
      startedAtMs,
      status: step.status,
      title: step.title,
      workerRole: step.workerRole ?? observed.workerRole ?? null,
      worktreePath: step.worktreePath ?? observed.worktreePath ?? null,
    };
  });
}

function evaluateResourceSerialisation(
  resourceSnapshots,
  observedMaxEffective,
) {
  const reasons = [];
  for (const snap of resourceSnapshots) {
    if (!snap) continue;
    if (snap.pressureLevel && snap.pressureLevel !== "normal") {
      reasons.push(`memory pressure=${snap.pressureLevel}`);
    }
    if (snap.highSwap) {
      reasons.push(`highSwap=true (${snap.swapUsedMb ?? "?"} MB)`);
    }
    if (snap.heavyBuildActive) {
      reasons.push("heavyBuildActive=true");
    }
    if (
      typeof snap.totalMemoryMb === "number" &&
      snap.totalMemoryMb > 0 &&
      snap.totalMemoryMb <= 18_432
    ) {
      reasons.push(
        `totalMemoryMb=${Math.round(snap.totalMemoryMb)} (<=18 GB local cap=1)`,
      );
    }
  }
  if (
    typeof observedMaxEffective === "number" &&
    observedMaxEffective <= 1 &&
    reasons.length > 0
  ) {
    reasons.push(`effectiveMaxConcurrency=${observedMaxEffective}`);
  }
  const uniqueReasons = [...new Set(reasons)];
  return {
    constrained: uniqueReasons.length > 0,
    reason:
      uniqueReasons.length > 0
        ? `Host resource pressure constrained local Ollama concurrency to 1 (${uniqueReasons.join(", ")})`
        : null,
  };
}

async function waitForMainWindow(app) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const main = app
      .windows()
      .find((candidate) => candidate.url().endsWith("index.html"));
    if (main) return main;
    await sleep(200);
  }
  throw new Error("Timed out waiting for the main Teyrin window.");
}

async function installMainProcessTelemetryObserver(app) {
  await app.evaluate(({ BrowserWindow }) => {
    const globalState =
      globalThis.__teyrinLiveCdTelemetry ??
      (globalThis.__teyrinLiveCdTelemetry = {
        goalChangedEvents: [],
        installedWindowIds: new Set(),
        orchestrationEvents: [],
      });
    globalState.orchestrationEvents = [];
    globalState.goalChangedEvents = [];

    for (const win of BrowserWindow.getAllWindows()) {
      if (globalState.installedWindowIds.has(win.id)) continue;
      globalState.installedWindowIds.add(win.id);
      const originalSend = win.webContents.send.bind(win.webContents);
      win.webContents.send = (channel, ...args) => {
        try {
          if (channel === "teyrin:chat:event") {
            const payload = args[0];
            const chatEvent = payload?.chatEvent;
            if (chatEvent?.type === "orchestration.updated") {
              globalState.orchestrationEvents.push({
                capturedAtMs: Date.now(),
                occurredAt: chatEvent.occurredAt ?? null,
                orchestration: structuredClone(chatEvent.orchestration),
              });
            }
          } else if (channel === "teyrin:orchestrate:goal-changed") {
            globalState.goalChangedEvents.push({
              capturedAtMs: Date.now(),
              payload: structuredClone(args[0]),
            });
          }
        } catch {
          // Read-only instrumentation must never disrupt IPC delivery.
        }
        return originalSend(channel, ...args);
      };
    }
  });
}

async function readMainProcessTelemetry(app) {
  return app.evaluate(() => {
    const state = globalThis.__teyrinLiveCdTelemetry;
    return {
      goalChangedEvents: state?.goalChangedEvents ?? [],
      orchestrationEvents: state?.orchestrationEvents ?? [],
    };
  });
}

async function approvePending(page) {
  const pending = await page.evaluate(() => window.teyrin.approvals.list());
  for (const approval of pending) {
    await page.evaluate(
      ({ approvalId, nonce }) =>
        window.teyrin.approvals.decide({
          approvalId,
          decision: "allow_once",
          nonce,
        }),
      { approvalId: approval.approvalId, nonce: approval.nonce },
    );
  }
  return pending.length;
}

async function readCardSnapshot(page) {
  const card = page.getByTestId("orchestration-card").last();
  const visible = await card.isVisible().catch(() => false);
  if (!visible) return { visible: false };
  const readTestId = async (id) => {
    const el = card.getByTestId(id).first();
    if (!(await el.isVisible().catch(() => false))) return null;
    return (await el.textContent())?.trim() ?? null;
  };
  const stepRows = await card
    .getByTestId("orchestration-goal-steps")
    .locator("li")
    .count()
    .catch(() => 0);
  const mergeButtonVisible = await card
    .getByTestId("orchestration-goal-merge-btn")
    .isVisible()
    .catch(() => false);
  return {
    concurrencyPill: await readTestId("orchestration-concurrency-pill"),
    mergeButtonVisible,
    statusBadge: await readTestId("orchestration-status-badge"),
    stepCounter: await readTestId("orchestration-step-counter"),
    stepRows,
    visible: true,
  };
}

function recordObservedStepTelemetry(observedStepTelemetry, goalRun, nowMs) {
  if (!Array.isArray(goalRun?.steps)) return;
  for (const step of goalRun.steps) {
    const existing = observedStepTelemetry.get(step.id) ?? {};
    if (step.status === "running") {
      if (existing.firstRunningAtMs === undefined) {
        existing.firstRunningAtMs = nowMs;
      }
      existing.lastRunningAtMs = nowMs;
    } else if (
      step.status === "completed" &&
      existing.firstRunningAtMs !== undefined &&
      existing.lastRunningAtMs === undefined
    ) {
      existing.lastRunningAtMs = nowMs;
    }
    if (step.worktreePath) existing.worktreePath = step.worktreePath;
    if (step.route?.providerId) existing.providerId = step.route.providerId;
    if (step.route?.modelId) existing.modelId = step.route.modelId;
    if (step.workerRole) existing.workerRole = step.workerRole;
    observedStepTelemetry.set(step.id, existing);
  }
}

async function runSingleLiveTrial({
  concurrency,
  label,
  requireOverlapAssertion,
  usePackaged,
}) {
  const trialStartedAtMs = Date.now();
  const { baseSha, repoPath } = createThreeStepRepository();
  const profile = mkdtempSync(join(tmpdir(), `teyrin-live-cd-${label}-`));
  const launchExecutable = usePackaged ? PACKAGED_MAC_BINARY : electronPath;
  // Main puts the test copy beside userData. Keep both paths in the
  // disposable root and avoid accessing the owner's macOS keychain.
  const launchArgs = [
    ...(usePackaged ? [] : [APP_DIR]),
    `--user-data-dir=${join(profile, "launch")}`,
    "--teyrin-test-copy",
    "--disable-gpu",
  ];
  const launchEnv = { ...process.env };
  delete launchEnv.VITE_DEV_SERVER_URL;
  for (const key of Object.keys(launchEnv)) {
    if (
      /^TEYRIN_|TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL|PRIVATE_KEY/iu.test(
        key,
      )
    )
      delete launchEnv[key];
  }

  console.log(
    `[live-cd:${label}] launching ${usePackaged ? "packaged Teyrin.app" : "dev Electron"} (model=${MODEL}, concurrency=${concurrency}, baseSha=${baseSha.slice(0, 7)})`,
  );

  let app;
  try {
    app = await electron.launch({
      args: launchArgs,
      env: launchEnv,
      executablePath: launchExecutable,
    });
    const mainProcess = app.process();
    mainProcess.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) console.error(`[main:${label}] ${text}`);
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

    const page = await waitForMainWindow(app);
    page.on("pageerror", (error) => {
      console.error(`[renderer:${label} pageerror] ${error.message}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        console.error(`[renderer:${label} console.error] ${msg.text()}`);
      }
    });
    await page.waitForFunction(() => Boolean(window.teyrin?.chat), null, {
      timeout: 30_000,
    });

    // ------------------------------------------------------------------
    // A disposable profile can discover signed-in subscriptions. Dismiss
    // onboarding through the UI without enabling any of those providers.
    if (
      await page.evaluate(
        async () => (await window.teyrin.onboarding.getState()).shouldPrompt,
      )
    ) {
      const dialog = page.getByRole("dialog", {
        name: "Ready with your existing AI subscriptions",
      });
      await dialog
        .getByRole("button", { name: "Set up later", exact: true })
        .click({ timeout: 20000 });
      await dialog.waitFor({ state: "hidden" });
      assert.equal(
        await page.evaluate(
          async () => (await window.teyrin.onboarding.getState()).shouldPrompt,
        ),
        false,
      );
    }
    // Phase D live verification: Ollama discovery, preset, 8-role routes,
    // requested concurrency, fail-closed unknown-price provider controls.
    // ------------------------------------------------------------------
    const discovery = await page.evaluate(async () => {
      const local = await window.teyrin.models.discoverLocalModels(true);
      await window.teyrin.models.refreshProvider("ollama");
      const providerState = await window.teyrin.provider.getState();
      const resourceStatus = await window.teyrin.localResources
        .status()
        .catch(() => null);
      return { local, providerState, resourceStatus };
    });
    const hasModel =
      discovery.local?.models?.some(
        (entry) => entry.id === MODEL && entry.running !== false,
      ) ||
      discovery.providerState?.ollama?.models?.includes(MODEL) ||
      discovery.providerState?.ollama?.model === MODEL;
    assert.ok(
      hasModel,
      `Local Ollama model "${MODEL}" was not detected on http://127.0.0.1:11434. Provider state: ${JSON.stringify(discovery.providerState?.ollama)}`,
    );

    const phaseDState = await page.evaluate(
      async ({ concurrencyTarget, model, roleKeys }) => {
        await window.teyrin.models.setProviderDefaultModel({
          model,
          providerId: "ollama",
        });
        await window.teyrin.models.setRoutingPreset("local_only");
        await window.teyrin.orchestrate.setConcurrency(concurrencyTarget);

        const roleRoute = {
          engineId: "native",
          model,
          providerId: "ollama",
        };
        const routePatch = {};
        for (const key of roleKeys) {
          routePatch[key] = roleRoute;
        }
        await window.teyrin.orchestrate.setRoutes(routePatch);

        const initialRoutes = await window.teyrin.orchestrate.getRoutes();
        const toggledOn =
          await window.teyrin.orchestrate.setUnknownPriceProviders([
            "openrouter",
          ]);
        const toggledOff =
          await window.teyrin.orchestrate.setUnknownPriceProviders([]);
        const finalRoutes = await window.teyrin.orchestrate.getRoutes();

        return { finalRoutes, initialRoutes, toggledOff, toggledOn };
      },
      { concurrencyTarget: concurrency, model: MODEL, roleKeys: ROLE_KEYS },
    );

    assert.equal(
      phaseDState.initialRoutes.concurrency,
      concurrency,
      `Expected orchestration concurrency=${concurrency} to persist.`,
    );
    assert.equal(
      phaseDState.initialRoutes.allowUnknownPricedModels,
      true,
      "Expected allowUnknownPricedModels to default enabled (true).",
    );
    assert.deepEqual(
      phaseDState.initialRoutes.allowUnknownPricedProviders,
      [],
      "Expected allowUnknownPricedProviders to default fail-closed ([]).",
    );
    assert.deepEqual(
      phaseDState.toggledOn.allowUnknownPricedProviders,
      ["openrouter"],
      "Expected per-provider unknown-price toggle to persist ['openrouter'].",
    );
    assert.deepEqual(
      phaseDState.toggledOff.allowUnknownPricedProviders,
      [],
      "Expected per-provider unknown-price toggle to clear back to [].",
    );
    for (const key of ROLE_KEYS) {
      const saved = phaseDState.finalRoutes.routes?.[key];
      assert.ok(saved, `Expected role route "${key}" to persist.`);
      assert.equal(saved.providerId, "ollama", `Role "${key}" providerId`);
      assert.equal(saved.model, MODEL, `Role "${key}" model`);
      assert.equal(saved.engineId, "native", `Role "${key}" engineId`);
    }
    console.log(
      `[live-cd:${label}] Phase D PASS: Ollama ${MODEL}, preset=local_only, concurrency=${concurrency}, ${ROLE_KEYS.length} roles persisted (engineId=native), fail-closed unknown-price controls verified.`,
    );

    // Reload to prove Phase D persistence across renderer reload.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.teyrin?.chat), null, {
      timeout: 30_000,
    });
    await installMainProcessTelemetryObserver(app);

    const persistedAfterReload = await page.evaluate(() =>
      window.teyrin.orchestrate.getRoutes(),
    );
    assert.equal(
      persistedAfterReload.concurrency,
      concurrency,
      `Expected concurrency=${concurrency} to persist across renderer reload.`,
    );
    assert.equal(
      git(repoPath, "rev-parse", "main"),
      baseSha,
      "Base main SHA changed unexpectedly before starting run.",
    );

    // Link temporary Git repository via real Composer UI.
    await page.getByTestId("composer-tools-btn").click();
    await page
      .getByRole("button", { name: /Link folder|Change working folder/iu })
      .click();
    await page
      .getByLabel("Active repository context")
      .waitFor({ state: "visible", timeout: 15_000 });
    const workContextText = (
      await page.getByLabel("Active repository context").textContent()
    )?.trim();
    console.log(
      `[live-cd:${label}] linked folder in Composer: ${workContextText}`,
    );

    // Switch Composer to Orchestrate mode and submit the 3-step DAG task.
    await page.getByTestId("composer-tools-btn").click();
    const manual = page.getByTestId("composer-manual-modes");
    await manual.waitFor({ state: "attached" });
    if ((await manual.getAttribute("open")) === null)
      await manual.locator("summary").click();
    await manual.locator('button[data-mode="orchestrate"]').click();

    const textarea = page.locator(".composer-textarea");
    await textarea.waitFor({ state: "visible", timeout: 15_000 });
    await page
      .getByPlaceholder(/Describe a larger task/u)
      .waitFor({ state: "visible", timeout: 10000 });
    if (CLI.setupOnly) {
      assert.equal(git(repoPath, "rev-parse", "main"), baseSha);
      console.log(
        "[live-cd] Setup passed. Linked disposable repository and selected Orchestrate. No task submitted.",
      );
      return;
    }
    await textarea.fill(buildOrchestratePrompt());
    const sendButton = page.locator(".composer-send-btn");
    await sendButton.waitFor({ state: "visible", timeout: 10_000 });

    const orchestrationSubmittedAtMs = Date.now();
    await sendButton.click();
    console.log(
      `[live-cd:${label}] Orchestrate 3-step DAG submitted via live Electron Composer UI.`,
    );

    const deadline = Date.now() + TIMEOUT_MS;
    let run;
    let approvals = 0;
    let observedCardRunning = false;
    let lastLoggedSignature = "";
    let cardAtApproval = null;
    let pollPeakActiveConcurrency = 0;
    const observedStepTelemetry = new Map();
    const resourceSnapshots = discovery.resourceStatus
      ? [discovery.resourceStatus]
      : [];

    while (Date.now() < deadline) {
      approvals += await approvePending(page);
      const { goalRuns, resourceStatus } = await page.evaluate(async () => ({
        goalRuns: await window.teyrin.orchestrate.listGoalRuns(),
        resourceStatus: await window.teyrin.localResources
          .status()
          .catch(() => null),
      }));
      if (resourceStatus) {
        resourceSnapshots.push(resourceStatus);
      }

      const cardSnap = await readCardSnapshot(page);
      if (cardSnap.visible) {
        observedCardRunning = true;
      }

      const prereqVisible = await page
        .getByTestId("orchestration-prerequisite-callout")
        .first()
        .isVisible()
        .catch(() => false);
      if (prereqVisible) {
        const prereqText = (
          await page
            .getByTestId("orchestration-prerequisite-callout")
            .first()
            .textContent()
        )?.trim();
        throw new Error(`Orchestration prerequisite blocked: ${prereqText}`);
      }

      const activeOrFinished = goalRuns[0];
      if (activeOrFinished) {
        const nowMs = Date.now();
        recordObservedStepTelemetry(
          observedStepTelemetry,
          activeOrFinished,
          nowMs,
        );
        const runningNow = activeOrFinished.steps.filter(
          (step) => step.status === "running",
        ).length;
        if (runningNow > pollPeakActiveConcurrency) {
          pollPeakActiveConcurrency = runningNow;
        }

        const sig = `${activeOrFinished.status}:${activeOrFinished.steps
          .map((s) => `${s.id}=${s.status}`)
          .join(
            ",",
          )}:card=${cardSnap.visible ? cardSnap.statusBadge : "hidden"}`;
        if (sig !== lastLoggedSignature) {
          lastLoggedSignature = sig;
          console.log(
            `[live-cd:${label}] state ${sig} (steps=${activeOrFinished.steps.length}, running=${runningNow}, cardSteps=${cardSnap.stepRows ?? 0}, concurrency=${cardSnap.concurrencyPill ?? "n/a"})`,
          );
        }

        if (
          [
            "awaiting_merge_approval",
            "completed",
            "failed",
            "cancelled",
          ].includes(activeOrFinished.status)
        ) {
          run = activeOrFinished;
          break;
        }
      } else if (cardSnap.visible) {
        const sig = `card-only:${cardSnap.statusBadge}:${cardSnap.stepCounter ?? ""}`;
        if (sig !== lastLoggedSignature) {
          lastLoggedSignature = sig;
          console.log(`[live-cd:${label}] ${sig}`);
        }
      }
      await sleep(400);
    }

    assert.ok(run, `Live Phase C orchestration trial (${label}) timed out.`);
    assert.equal(
      run.status,
      "awaiting_merge_approval",
      `Expected awaiting_merge_approval, got ${run.status}: ${run.lastError ?? run.pausedReason ?? ""}`,
    );
    assert.ok(
      run.steps.length >= 2,
      `Expected at least 2 planned steps, got ${run.steps.length}: ${JSON.stringify(run.steps)}`,
    );
    assert.ok(
      run.finalVerification?.passed === true &&
        typeof run.finalVerification?.commitSha === "string" &&
        /^[0-9a-f]{40}$/u.test(run.finalVerification.commitSha),
      `Expected verified integration commit SHA, got ${JSON.stringify(run.finalVerification)}`,
    );

    const verifiedCommitSha = run.finalVerification.commitSha;
    const telemetry = await readMainProcessTelemetry(app);

    // Merge live `orchestration.updated` step observations into worker records.
    let eventPeakActiveConcurrency = 0;
    let observedMaxEffectiveConcurrency = null;
    let integrationFailures = 0;
    for (const entry of telemetry.orchestrationEvents) {
      const orch = entry.orchestration;
      if (!orch) continue;
      const reportedActive =
        typeof orch.activeConcurrency === "number" ? orch.activeConcurrency : 0;
      const runningSteps = Array.isArray(orch.goalSteps)
        ? orch.goalSteps.filter((step) => step.status === "running").length
        : 0;
      const runningAgents = Array.isArray(orch.agents)
        ? orch.agents.filter((agent) => agent.status === "running").length
        : 0;
      const sampleActive = Math.max(
        reportedActive,
        runningSteps,
        runningAgents,
      );
      if (sampleActive > eventPeakActiveConcurrency) {
        eventPeakActiveConcurrency = sampleActive;
      }
      if (typeof orch.maxConcurrency === "number") {
        observedMaxEffectiveConcurrency =
          observedMaxEffectiveConcurrency === null
            ? orch.maxConcurrency
            : Math.max(observedMaxEffectiveConcurrency, orch.maxConcurrency);
      }
      if (orch.integrationStage === "failed") {
        integrationFailures += 1;
      }
      if (Array.isArray(orch.goalSteps)) {
        for (const step of orch.goalSteps) {
          const existing = observedStepTelemetry.get(step.id) ?? {};
          const ts = parseIsoMs(entry.occurredAt) ?? entry.capturedAtMs;
          if (step.status === "running") {
            if (existing.firstRunningAtMs === undefined) {
              existing.firstRunningAtMs = ts;
            }
            existing.lastRunningAtMs = ts;
          }
          if (step.providerId && !existing.providerId) {
            existing.providerId = step.providerId;
          }
          if (step.modelId && !existing.modelId) {
            existing.modelId = step.modelId;
          }
          if (step.workerRole && !existing.workerRole) {
            existing.workerRole = step.workerRole;
          }
          observedStepTelemetry.set(step.id, existing);
        }
      }
    }

    const workers = extractWorkerRecords(run, observedStepTelemetry);
    const sweepLinePeak = computeSweepLinePeakConcurrency(workers);
    const peakActiveConcurrency = Math.max(
      pollPeakActiveConcurrency,
      eventPeakActiveConcurrency,
      sweepLinePeak,
    );

    const independentWorkers = workers.filter(
      (worker) => worker.dependencies.length === 0,
    );
    assert.ok(
      independentWorkers.length >= 2,
      `Expected at least 2 independent steps with empty dependencies, got ${JSON.stringify(workers)}`,
    );

    const stepA = independentWorkers[0];
    const stepB = independentWorkers[1];
    assert.ok(
      stepA.worktreePath && stepB.worktreePath,
      `Expected isolated worktree paths for independent steps, got A=${stepA.worktreePath}, B=${stepB.worktreePath}`,
    );
    assert.notEqual(
      stepA.worktreePath,
      stepB.worktreePath,
      "Independent workers must execute in separate Git worktrees.",
    );
    assert.notEqual(
      resolve(stepA.worktreePath),
      resolve(repoPath),
      "Worker A must not run directly in the main repository root.",
    );
    assert.notEqual(
      resolve(stepB.worktreePath),
      resolve(repoPath),
      "Worker B must not run directly in the main repository root.",
    );

    const overlapMs = computeIntervalOverlapMs(stepA, stepB);
    const hasTimestampOverlap =
      typeof stepA.startedAtMs === "number" &&
      typeof stepA.completedAtMs === "number" &&
      typeof stepB.startedAtMs === "number" &&
      typeof stepB.completedAtMs === "number" &&
      stepA.startedAtMs < stepB.completedAtMs &&
      stepB.startedAtMs < stepA.completedAtMs;

    const resourceSerialisation = evaluateResourceSerialisation(
      resourceSnapshots,
      observedMaxEffectiveConcurrency,
    );

    if (concurrency >= 2 && requireOverlapAssertion) {
      if (hasTimestampOverlap && peakActiveConcurrency >= 2) {
        // Genuine overlapping concurrency proved!
      } else if (
        resourceSerialisation.constrained &&
        !CLI.requireConcurrency2
      ) {
        console.log(
          `[live-cd:${label}] NOTE: resource-constrained serialisation detected (${resourceSerialisation.reason}); recorded explicitly in JSON report.`,
        );
      } else {
        assert.fail(
          `Expected genuine overlapping execution for concurrency=${concurrency} (hasTimestampOverlap=${hasTimestampOverlap}, overlapMs=${overlapMs}, peakActiveConcurrency=${peakActiveConcurrency}, resourceConstrained=${resourceSerialisation.constrained}, reason=${resourceSerialisation.reason ?? "none"}). Workers=${JSON.stringify(workers)}`,
        );
      }
    }

    // Verify dependent step-c (depending on both independent steps) when planned.
    const dependentWorker =
      workers.find(
        (worker) =>
          worker.dependencies.includes(stepA.id) &&
          worker.dependencies.includes(stepB.id),
      ) ??
      workers.find((worker) => worker.dependencies.length >= 2) ??
      null;

    let dependentStepReport = null;
    if (dependentWorker) {
      const predecessorMaxCompletedMs = Math.max(
        ...dependentWorker.dependencies
          .map((depId) => workers.find((w) => w.id === depId)?.completedAtMs)
          .filter((ms) => typeof ms === "number"),
      );
      const startedStrictlyAfterPredecessors =
        typeof dependentWorker.startedAtMs === "number" &&
        Number.isFinite(predecessorMaxCompletedMs) &&
        dependentWorker.startedAtMs >= predecessorMaxCompletedMs;
      assert.ok(
        startedStrictlyAfterPredecessors,
        `Expected dependent step ${dependentWorker.id} to start strictly after predecessors (${predecessorMaxCompletedMs}), got startedAtMs=${dependentWorker.startedAtMs}`,
      );
      assert.ok(
        dependentWorker.worktreePath &&
          dependentWorker.worktreePath !== stepA.worktreePath &&
          dependentWorker.worktreePath !== stepB.worktreePath &&
          resolve(dependentWorker.worktreePath) !== resolve(repoPath),
        `Dependent step ${dependentWorker.id} must run in its own isolated worktree, got ${dependentWorker.worktreePath}`,
      );
      dependentStepReport = {
        commitSha: dependentWorker.commitSha,
        completedAtMs: dependentWorker.completedAtMs,
        dependencies: dependentWorker.dependencies,
        id: dependentWorker.id,
        predecessorMaxCompletedMs,
        startedAtMs: dependentWorker.startedAtMs,
        startedStrictlyAfterPredecessors,
        worktreePath: dependentWorker.worktreePath,
      };
    } else if (workers.length >= 3) {
      assert.fail(
        `Expected a dependent third step referencing ${stepA.id} and ${stepB.id}, got ${JSON.stringify(workers)}`,
      );
    }

    // Verify OrchestrationCard renders awaiting_merge_approval and Approve merge button.
    const mergeButton = page
      .getByTestId("orchestration-card")
      .last()
      .getByTestId("orchestration-goal-merge-btn");
    await mergeButton.waitFor({ state: "visible", timeout: 20_000 });
    cardAtApproval = await readCardSnapshot(page);
    assert.ok(
      observedCardRunning || cardAtApproval.visible,
      "Expected OrchestrationCard to render in the live Electron DOM.",
    );
    assert.ok(
      cardAtApproval.mergeButtonVisible,
      "Expected Approve merge button to be visible on OrchestrationCard.",
    );

    const mainShaBeforeApproval = git(repoPath, "rev-parse", "main");
    assert.equal(
      mainShaBeforeApproval,
      baseSha,
      "Base branch main changed before owner approved the merge.",
    );

    console.log(
      `[live-cd:${label}] awaiting_merge_approval verified (steps=${run.steps.length}, peakConcurrency=${peakActiveConcurrency}, overlapMs=${overlapMs}, verifiedSha=${verifiedCommitSha.slice(0, 7)}, main still ${baseSha.slice(0, 7)}). Clicking Approve merge…`,
    );

    await mergeButton.click();

    const mergeDeadline = Date.now() + 60_000;
    let mergedRun;
    while (Date.now() < mergeDeadline) {
      const runs = await page.evaluate(() =>
        window.teyrin.orchestrate.listGoalRuns(),
      );
      const current = runs.find((entry) => entry.goalRunId === run.goalRunId);
      if (current?.status === "completed") {
        mergedRun = current;
        break;
      }
      await sleep(400);
    }
    assert.ok(
      mergedRun,
      "Goal run did not transition to completed after clicking Approve merge.",
    );

    const mergedHeadSha = git(repoPath, "rev-parse", "main");
    assert.notEqual(
      mergedHeadSha,
      baseSha,
      "Base branch main did not advance after Approve merge.",
    );
    assert.equal(
      mergedHeadSha,
      verifiedCommitSha,
      `Expected main HEAD (${mergedHeadSha}) to match exact verified commit SHA (${verifiedCommitSha}).`,
    );

    const alphaSource = execFileSync(
      "git",
      ["-C", repoPath, "show", "main:src/alpha.mjs"],
      { encoding: "utf8" },
    );
    const betaSource = execFileSync(
      "git",
      ["-C", repoPath, "show", "main:src/beta.mjs"],
      { encoding: "utf8" },
    );
    const combinedSource = execFileSync(
      "git",
      ["-C", repoPath, "show", "main:src/combined.mjs"],
      { encoding: "utf8" },
    );
    assert.match(alphaSource, /a\s*\+\s*b/u, "src/alpha.mjs was not fixed.");
    assert.match(betaSource, /x\s*\*\s*2/u, "src/beta.mjs was not fixed.");
    assert.match(
      combinedSource,
      /doubleValue\s*\(\s*add\s*\(/u,
      "src/combined.mjs was not fixed using both add and doubleValue.",
    );

    const finalTest = spawnSync(process.execPath, ["--test"], {
      cwd: repoPath,
      encoding: "utf8",
    });
    assert.equal(
      finalTest.status,
      0,
      `node --test failed on merged main:\n${finalTest.stdout}\n${finalTest.stderr}`,
    );

    const scorecard = await page.evaluate(() =>
      window.teyrin.models.scorecard(),
    );
    const nativeEntry = scorecard.find(
      (row) =>
        row.providerId === "ollama" &&
        row.modelId === MODEL &&
        row.engineId === "native" &&
        row.verifiedPasses >= 1,
    );
    assert.ok(
      nativeEntry,
      `Expected passive model-scorecard entry for ollama/${MODEL} (engineId=native, verifiedPasses>=1). Got: ${JSON.stringify(scorecard)}`,
    );

    const orchestrationWallClockMs = Date.now() - orchestrationSubmittedAtMs;
    const totalWallClockMs = Date.now() - trialStartedAtMs;
    const distinctWorktrees = [
      ...new Set(workers.map((w) => w.worktreePath).filter(Boolean)),
    ];

    return {
      approvals,
      baseSha,
      binary: usePackaged ? "packaged-Teyrin.app" : "dev-electron",
      cardAtApproval,
      concurrency,
      costUsd: mergedRun.spentUsd ?? run.spentUsd ?? 0,
      dependentStep: dependentStepReport,
      goalRunId: run.goalRunId,
      integrationFailures,
      label,
      liveEventCount: telemetry.orchestrationEvents.length,
      mergeApproval: {
        exactShaMatched: mergedHeadSha === verifiedCommitSha,
        mainAfterApproval: mergedHeadSha,
        mainBeforeApproval: mainShaBeforeApproval,
        nodeTestPassed: finalTest.status === 0,
        verifiedCommitSha,
      },
      model: MODEL,
      orchestrationWallClockMs,
      overlap: {
        hasTimestampOverlap,
        independentStepIds: [stepA.id, stepB.id],
        overlapMs,
        peakActiveConcurrency,
        peakSources: {
          liveOrchestrationEvents: eventPeakActiveConcurrency,
          pollingSnapshots: pollPeakActiveConcurrency,
          workerIntervalSweepLine: sweepLinePeak,
        },
        resourceConstrainedSerialisation: resourceSerialisation.constrained,
        resourceSerialisationReason: resourceSerialisation.reason,
      },
      resourceSnapshot: resourceSnapshots[resourceSnapshots.length - 1] ?? null,
      scorecard: {
        engineId: nativeEntry.engineId,
        modelId: nativeEntry.modelId,
        providerId: nativeEntry.providerId,
        requests: nativeEntry.requests,
        verifiedPasses: nativeEntry.verifiedPasses,
      },
      stepCount: workers.length,
      totalWallClockMs,
      verifiedSuccess: true,
      workers,
      worktreeIsolation: {
        allDistinctFromRepoRoot: distinctWorktrees.every(
          (wt) => resolve(wt) !== resolve(repoPath),
        ),
        distinctWorktreeCount: distinctWorktrees.length,
        repoPath,
        worktrees: distinctWorktrees,
      },
    };
  } finally {
    await app?.close().catch(() => undefined);
    if (process.env.TEYRIN_KEEP_LIVE_PROFILE !== "1") {
      rmSync(profile, { force: true, recursive: true });
    } else {
      console.log(`[live-cd:${label}] kept profile: ${profile}`);
    }
    if (process.env.TEYRIN_KEEP_LIVE_REPO !== "1") {
      rmSync(repoPath, { force: true, recursive: true });
    } else {
      console.log(`[live-cd:${label}] kept repository: ${repoPath}`);
    }
  }
}

async function main() {
  const startedAt = Date.now();
  const usePackaged =
    process.env.TEYRIN_LIVE_USE_DEV !== "1" && existsSync(PACKAGED_MAC_BINARY);

  const parallelTrial = await runSingleLiveTrial({
    concurrency: 2,
    label: "parallel-c2",
    requireOverlapAssertion: true,
    usePackaged,
  });

  if (CLI.setupOnly) return;
  let sequentialTrial = null;
  let comparison = null;
  if (CLI.compareSequential) {
    sequentialTrial = await runSingleLiveTrial({
      concurrency: 1,
      label: "sequential-c1",
      requireOverlapAssertion: false,
      usePackaged,
    });
    const seqMs = sequentialTrial.orchestrationWallClockMs;
    const parMs = parallelTrial.orchestrationWallClockMs;
    comparison = {
      delta: {
        parallelFasterThanSequential: parMs < seqMs,
        speedupRatio: parMs > 0 ? Number((seqMs / parMs).toFixed(2)) : null,
        wallClockSavedMs: seqMs - parMs,
      },
      parallel: {
        concurrency: parallelTrial.concurrency,
        costUsd: parallelTrial.costUsd,
        integrationFailures: parallelTrial.integrationFailures,
        overlapMs: parallelTrial.overlap.overlapMs,
        peakActiveConcurrency: parallelTrial.overlap.peakActiveConcurrency,
        verifiedSuccess: parallelTrial.verifiedSuccess,
        wallClockMs: parMs,
      },
      sequential: {
        concurrency: sequentialTrial.concurrency,
        costUsd: sequentialTrial.costUsd,
        integrationFailures: sequentialTrial.integrationFailures,
        overlapMs: sequentialTrial.overlap.overlapMs,
        peakActiveConcurrency: sequentialTrial.overlap.peakActiveConcurrency,
        verifiedSuccess: sequentialTrial.verifiedSuccess,
        wallClockMs: seqMs,
      },
    };
  }

  const report = {
    checkedAt: new Date().toISOString(),
    comparison,
    parallelTrial,
    schemaVersion: "live-parallel-cd-report-v2",
    sequentialTrial,
    totalDurationMs: Date.now() - startedAt,
  };

  if (CLI.jsonOut) {
    mkdirSync(dirname(CLI.jsonOut), { recursive: true });
    writeFileSync(CLI.jsonOut, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`[live-cd] wrote structured JSON report: ${CLI.jsonOut}`);
  }

  const wallTimeSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `[live-cd] PASS (${wallTimeSec}s): binary=${parallelTrial.binary}, baseSha=${parallelTrial.baseSha.slice(0, 7)}, verifiedMergedSha=${parallelTrial.mergeApproval.mainAfterApproval.slice(0, 7)}, steps=${parallelTrial.stepCount}, peakConcurrency=${parallelTrial.overlap.peakActiveConcurrency}, overlapMs=${parallelTrial.overlap.overlapMs}, resourceConstrained=${parallelTrial.overlap.resourceConstrainedSerialisation}, dependentStep=${parallelTrial.dependentStep?.id ?? "none"}, scorecard={engineId:${parallelTrial.scorecard.engineId},verifiedPasses:${parallelTrial.scorecard.verifiedPasses}}, main node --test passed.`,
  );
  console.log(`[live-cd] REPORT_JSON=${JSON.stringify(report)}`);
}

await main();
