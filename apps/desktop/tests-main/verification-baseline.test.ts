import assert from "node:assert/strict";
import test from "node:test";

import {
  captureVerificationBaseline,
  runIndependentVerifier,
  type TrustedVerifierCommandRunnerV1,
} from "../src/main/orchestrator-runtime.js";
import {
  baselineCheckFromResult,
  extractFailureSignatures,
  goalIsAboutFixingChecks,
  judgeAgainstBaseline,
} from "../src/main/verification-baseline.js";

const LIMIT = 256 * 1024;

test("Swift reports a missing full Xcode toolchain separately from a source failure", () => {
  const check = (stdout: string) =>
    baselineCheckFromResult(
      "swift test --disable-sandbox",
      { stdout, stderr: "", exitCode: 1 },
      LIMIT,
    );
  assert.match(
    check(
      "/Library/Developer/CommandLineTools/usr/bin/swiftc\nerror: unable to resolve module dependency: 'XCTest'",
    ).setupRequired ?? "",
    /full Xcode toolchain/u,
  );
  assert.equal(
    check("error: undefined symbol PantryItem").setupRequired,
    undefined,
  );
});

test("offline package-manager and dependency failures are setup blockers", () => {
  const baseline = (stdout: string) =>
    baselineCheckFromResult(
      "corepack pnpm test",
      { stdout, stderr: "", exitCode: 1 },
      LIMIT,
    );
  assert.match(
    baseline(
      "Usage Error: Network access disabled by the environment; can't reach https://registry.npmjs.org/pnpm",
    ).setupRequired ?? "",
    /Corepack cache/u,
  );
  assert.match(
    baseline(
      "WARN Local package.json exists, but node_modules missing, did you mean to install?",
    ).setupRequired ?? "",
    /dependencies are missing/u,
  );
  assert.equal(
    baseline("not ok 3 - creates a worktree").setupRequired,
    undefined,
  );
  for (const output of [
    "ERR_PNPM_NO_OFFLINE_TARBALL A package is missing from the store.",
    "[WARN] GET https://registry.npmjs.org/dependency/-/dependency.tgz error (ENOTFOUND). Will retry in 1 minute.",
  ]) {
    assert.match(
      baseline(output).setupRequired ?? "",
      /dependencies are missing/u,
    );
  }
  const python = (stdout: string) =>
    baselineCheckFromResult(
      "uv run --offline --no-sync python -m pytest",
      { stdout, stderr: "", exitCode: 2 },
      LIMIT,
    );
  assert.match(
    python("error: No interpreter found for Python ==3.12.*").setupRequired ??
      "",
    /locked Python dependencies/u,
  );
  assert.match(
    python(
      "failed to create directory `/tmp/orch/venv`: Operation not permitted",
    ).setupRequired ?? "",
    /locked Python dependencies/u,
  );
  assert.match(
    python("/bin/bash: uv: command not found").setupRequired ?? "",
    /cannot find uv/u,
  );
  assert.equal(
    python("FAILED tests/test_project.py::test_check").setupRequired,
    undefined,
  );
});

const NODE_SPEC = [
  "\u001b[32m✔ adds (0.4ms)\u001b[39m",
  "✖ buildSafeCliEnv strips keys (0.437375ms)",
  "ℹ tests 2",
  "✖ failing tests:",
  "",
  "✖ buildSafeCliEnv strips keys (0.437375ms)",
].join("\n");

test("failure lines are read from common test runners, without timings or numbering", () => {
  assert.deepEqual(extractFailureSignatures(NODE_SPEC), [
    "✖ buildSafeCliEnv strips keys",
  ]);
  assert.deepEqual(
    extractFailureSignatures(
      "packages/x test: not ok 3 - parses dates\npackages/x test: ok 4 - other",
    ),
    ["packages/x test: not ok - parses dates"],
  );
  assert.equal(
    extractFailureSignatures(" FAIL  src/a.test.ts > maths > adds").length,
    1,
  );
  assert.equal(extractFailureSignatures("  ● Suite › adds").length, 1);
  assert.equal(
    extractFailureSignatures("FAILED tests/test_a.py::test_x").length,
    1,
  );
  assert.equal(
    extractFailureSignatures("test parse::dates ... FAILED").length,
    1,
  );
  assert.equal(
    extractFailureSignatures("--- FAIL: TestDates (0.01s)").length,
    1,
  );
  assert.equal(
    extractFailureSignatures(
      "src/a.ts(3,1): error TS2322: Type 'x' is not assignable",
    ).length,
    1,
  );
  assert.deepEqual(
    extractFailureSignatures("ℹ fail 0\n[ELIFECYCLE] Test failed."),
    [],
  );
});

test("only failures that were all there before count as already failing", () => {
  const baseline = baselineCheckFromResult(
    "pnpm test",
    { exitCode: 1, stderr: "", stdout: NODE_SPEC },
    LIMIT,
  );
  const same = judgeAgainstBaseline(
    baseline,
    { exitCode: 1, stderr: "", stdout: NODE_SPEC.replace("0.437375ms", "2ms") },
    LIMIT,
  );
  assert.equal(same.preExisting, true);

  const fresh = judgeAgainstBaseline(
    baseline,
    {
      exitCode: 1,
      stderr: "",
      stdout: `${NODE_SPEC}\n✖ new thing broke (1ms)`,
    },
    LIMIT,
  );
  assert.equal(fresh.preExisting, false);
  assert.deepEqual(fresh.failures, ["✖ new thing broke"]);

  const noNames = judgeAgainstBaseline(
    baseline,
    { exitCode: 2, stderr: "Segmentation fault", stdout: "" },
    LIMIT,
  );
  assert.equal(noNames.preExisting, false);

  const timedOut = judgeAgainstBaseline(
    baseline,
    { exitCode: 1, stderr: "", stdout: NODE_SPEC, timedOut: true },
    LIMIT,
  );
  assert.equal(timedOut.preExisting, false);

  const cutOff = judgeAgainstBaseline(
    baseline,
    { exitCode: 1, stderr: "", stdout: `${NODE_SPEC}\n${"x".repeat(LIMIT)}` },
    LIMIT,
  );
  assert.equal(cutOff.preExisting, false);

  const passedBefore = judgeAgainstBaseline(
    { command: "pnpm test", failures: [], passed: true, truncated: false },
    { exitCode: 1, stderr: "", stdout: NODE_SPEC },
    LIMIT,
  );
  assert.equal(passedBefore.preExisting, false);
  assert.equal(
    judgeAgainstBaseline(
      undefined,
      { exitCode: 1, stderr: "", stdout: NODE_SPEC },
      LIMIT,
    ).preExisting,
    false,
  );
});

test("goals about making checks pass are recognised", () => {
  for (const goal of [
    "Fix the failing tests in model-fabric",
    "Make the build green",
    "Get typecheck passing again",
    "resolve the lint errors",
    "Fix add() in src/math.mjs so it adds instead of subtracts",
    "Repair the broken date parser",
  ]) {
    assert.equal(goalIsAboutFixingChecks(goal), true, goal);
  }
  for (const goal of [
    "Inventory desktop app, e2e scaffolding, and existing test harnesses",
    "Add a greet() helper to src/greet.mjs",
    "Write the README",
  ]) {
    assert.equal(goalIsAboutFixingChecks(goal), false, goal);
  }
});

function workPackage(goal: string) {
  return {
    authority: {
      allowedTools: [],
      mergePolicy: "owner_approval_required",
      verifierProtectedPaths: [],
      workerWritablePaths: ["src/**"],
    },
    context: { worktreePath: "/tmp/wt" },
    intent: { goal },
    verification: { commands: ["pnpm test", "pnpm typecheck"] },
  } as unknown as Parameters<typeof runIndependentVerifier>[0]["workPackage"];
}

test("the verifier passes a step whose only failures were already there, and says so", async () => {
  const outputs: Record<string, { exitCode: number; stdout: string }> = {
    "pnpm test": { exitCode: 1, stdout: NODE_SPEC },
    "pnpm typecheck": { exitCode: 0, stdout: "" },
  };
  const calls: string[] = [];
  const runner: TrustedVerifierCommandRunnerV1 = async (command) => {
    calls.push(command);
    return { ...outputs[command]!, durationMs: 1, stderr: "" };
  };
  const baseline = await captureVerificationBaseline({
    commandRunner: runner,
    commands: ["pnpm test", "pnpm typecheck"],
    cwd: "/tmp/wt",
  });
  assert.equal(baseline.get("pnpm test")?.passed, false);
  assert.equal(baseline.get("pnpm typecheck")?.passed, true);

  // Already recorded commands are not run again.
  await captureVerificationBaseline({
    commandRunner: runner,
    commands: ["pnpm test"],
    cwd: "/tmp/wt",
    existing: baseline,
  });
  assert.equal(calls.length, 2);

  const excused = await runIndependentVerifier({
    baseline,
    changedFiles: ["src/a.ts"],
    commandRunner: runner,
    workPackage: workPackage("Add a greet() helper"),
  });
  assert.equal(excused.passed, true);
  assert.match(excused.summary, /already failing before this run/u);
  assert.match(excused.summary, /buildSafeCliEnv strips keys/u);

  const fixing = await runIndependentVerifier({
    baseline,
    changedFiles: ["src/a.ts"],
    commandRunner: runner,
    workPackage: workPackage("Fix the failing buildSafeCliEnv test"),
  });
  assert.equal(fixing.passed, false);

  outputs["pnpm test"] = {
    exitCode: 1,
    stdout: `${NODE_SPEC}\n✖ greet says hello (1ms)`,
  };
  const broken = await runIndependentVerifier({
    baseline,
    changedFiles: ["src/a.ts"],
    commandRunner: runner,
    workPackage: workPackage("Add a greet() helper"),
  });
  assert.equal(broken.passed, false);
  assert.doesNotMatch(broken.summary, /already failing/u);
});

test("goal run summaries say which try this is at the current step", async () => {
  const { mapGoalRunToSummaryViewV1 } =
    await import("../src/main/orchestrator-runtime.js");
  const state = {
    baseBranch: "main",
    baseHeadSha: "a".repeat(40),
    consecutiveFailures: 2,
    createdAt: "2026-12-03T12:00:00.000Z",
    currentStepIndex: 0,
    elapsedMs: 1,
    goal: "Self-test harness",
    goalRunId: "goal-1",
    maxConsecutiveFailures: 3,
    maxSpendUsd: 1,
    runUntilComplete: true,
    schemaVersion: 1,
    spentUsd: 0,
    status: "running",
    steps: [{ id: "step-1", status: "running", title: "Inventory" }],
    updatedAt: "2026-12-03T12:00:00.000Z",
    workspaceId: "ws",
    worktreeBranch: "orch-goal-1",
    worktreePath: "/tmp/wt",
  } as unknown as Parameters<typeof mapGoalRunToSummaryViewV1>[0];
  const running = mapGoalRunToSummaryViewV1(state);
  assert.equal(running.stepAttempt, 3);
  assert.equal(running.maxStepAttempts, 3);
  const stalled = mapGoalRunToSummaryViewV1({
    ...state,
    consecutiveFailures: 3,
    status: "stalled",
  } as typeof state);
  assert.equal(stalled.stepAttempt, 3);
});
