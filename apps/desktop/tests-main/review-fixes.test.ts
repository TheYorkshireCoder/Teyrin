import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  detectDefaultVerificationCommands,
  detectPackageScriptRunner,
} from "../src/main/orchestrator-runtime.js";
import {
  dropOversizedLocalCandidates,
  localChatModelBudgetBytes,
} from "../src/main/local-model-budget.js";
import {
  demoteFailedProviders,
  isHeavyAutoLane,
  preferConversationRoute,
  sortClisByChatResponsiveness,
} from "../src/main/founder-runtime-routing-helpers.js";
import { mathFenceExpression } from "../src/renderer/markdown/math-fence.js";
import { formatPersistedRunError } from "../src/renderer/types/run-errors.js";

function withRepo(
  files: Readonly<Record<string, string>>,
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "teyrin-review-fixes-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(root, name), content);
  }
  return run(root).finally(() =>
    rmSync(root, { recursive: true, force: true }),
  );
}

const SCRIPTS = JSON.stringify({
  scripts: { typecheck: "tsc --noEmit", test: "node --test" },
});

test("Swift packages build automatically and run tests when a test directory exists", async () => {
  await withRepo(
    { "Package.swift": "// swift-tools-version: 5.9" },
    async (root) => {
      assert.deepEqual(await detectDefaultVerificationCommands(root), [
        "swift build --disable-sandbox",
      ]);
      mkdirSync(join(root, "Tests"));
      assert.deepEqual(await detectDefaultVerificationCommands(root), [
        "swift build --disable-sandbox",
        "swift test --disable-sandbox",
      ]);
    },
  );
});

test("default verification commands use pnpm when a pnpm lockfile exists", async () => {
  await withRepo(
    { "package.json": SCRIPTS, "pnpm-lock.yaml": "lockfileVersion: 9" },
    async (root) => {
      assert.deepEqual(await detectDefaultVerificationCommands(root), [
        "corepack pnpm run typecheck",
        "corepack pnpm test",
      ]);
    },
  );
});

test("default verification commands follow the packageManager field", async () => {
  await withRepo(
    {
      "package.json": JSON.stringify({
        packageManager: "yarn@4.5.0",
        scripts: { test: "jest" },
      }),
    },
    async (root) => {
      assert.deepEqual(await detectDefaultVerificationCommands(root), [
        "corepack yarn test",
      ]);
    },
  );
});

test("default verification commands fall back to npm", async () => {
  await withRepo({ "package.json": SCRIPTS }, async (root) => {
    assert.deepEqual(await detectDefaultVerificationCommands(root), [
      "npm run typecheck",
      "npm test",
    ]);
    const runner = await detectPackageScriptRunner(root);
    assert.equal(runner.run("lint"), "npm run lint");
  });
});

test("Auto drops local models too large for a CPU-only PC but keeps pinned and last-resort ones", () => {
  const gib = 1024 ** 3;
  const cpuOnly = {
    platform: "win32" as NodeJS.Platform,
    arch: "x64",
    totalMemoryBytes: 32 * gib,
    hasDiscreteGpu: false,
  };
  const budget = localChatModelBudgetBytes(cpuOnly);
  assert.equal(budget, 6 * gib);
  assert.ok(
    localChatModelBudgetBytes({
      ...cpuOnly,
      platform: "darwin",
      arch: "arm64",
    }) >=
      16 * gib,
  );
  const sizes = new Map([
    ["qwen3:8b", 4.9 * gib],
    ["qwen3:30b", 17.3 * gib],
  ]);
  const candidates = [
    { providerId: "claude-cli", model: "default" },
    { providerId: "ollama", model: "qwen3:30b" },
    { providerId: "ollama", model: "qwen3:8b" },
  ];
  assert.deepEqual(
    dropOversizedLocalCandidates(candidates, sizes, {
      budgetBytes: budget,
    }).map((candidate) => candidate.model),
    ["default", "qwen3:8b"],
  );
  assert.equal(
    dropOversizedLocalCandidates(candidates, sizes, {
      budgetBytes: budget,
      pinned: { providerId: "ollama", model: "qwen3:30b" },
    }).length,
    3,
  );
  const onlyBig = [{ providerId: "ollama", model: "qwen3:30b" }];
  assert.equal(
    dropOversizedLocalCandidates(onlyBig, sizes, { budgetBytes: budget })
      .length,
    1,
  );
});

test("stopped replies explain why and name the model", () => {
  assert.match(
    formatPersistedRunError("wall_clock_limit", false, undefined, "qwen3:30b"),
    /^qwen3:30b took too long/u,
  );
  assert.match(
    formatPersistedRunError("something_new", false, undefined, "Gemini 4 Neon"),
    /^Gemini 4 Neon stopped before finishing/u,
  );
  assert.match(
    formatPersistedRunError(undefined, false),
    /^The model stopped before finishing/u,
  );
  assert.equal(
    formatPersistedRunError("wall_clock_limit", false, "Explicit message"),
    "Explicit message",
  );
  assert.match(
    formatPersistedRunError(
      "wall_clock_limit",
      true,
      undefined,
      "DeepSeek Chat",
    ),
    /^Response interrupted: DeepSeek Chat took too long.*Saved partial output is shown above\.$/u,
  );
  assert.match(
    formatPersistedRunError("restart_interrupted", true),
    /^Response interrupted: Teyrin restarted.*Saved partial output is shown above\.$/u,
  );
});

test("everyday chat tries the most responsive subscription CLI first", () => {
  const clis = [
    { providerId: "codex-cli", model: "gpt-6-terra" },
    { providerId: "antigravity-cli", model: "gemini-4-neon" },
    { providerId: "claude-cli", model: "claude-opus" },
  ];
  assert.deepEqual(
    sortClisByChatResponsiveness(clis).map((cli) => cli.providerId),
    ["claude-cli", "codex-cli", "antigravity-cli"],
  );
  const measured = new Map([
    ["antigravity-cli::gemini-4-neon", 4_000],
    ["claude-cli::claude-opus", 9_000],
  ]);
  assert.deepEqual(
    sortClisByChatResponsiveness(clis, measured).map((cli) => cli.providerId),
    ["antigravity-cli", "claude-cli", "codex-cli"],
  );
  // A failing model fails over to a different CLI before the same CLI's
  // other models.
  assert.deepEqual(
    sortClisByChatResponsiveness([
      { providerId: "claude-cli", model: "haiku" },
      { providerId: "claude-cli", model: "sonnet" },
      { providerId: "codex-cli", model: "gpt-6-terra" },
    ]).map((cli) => `${cli.providerId}::${cli.model}`),
    ["claude-cli::haiku", "codex-cli::gpt-6-terra", "claude-cli::sonnet"],
  );
});

test("a conversation keeps the model that answered it while the lane stays the same", () => {
  const candidates = [
    { providerId: "claude-cli", model: "opus" },
    { providerId: "codex-cli", model: "gpt-6-terra" },
    { providerId: "deepseek", model: "deepseek-reasoner" },
  ];
  const remembered = {
    providerId: "codex-cli",
    model: "gpt-6-terra",
    heavyLane: false,
  };
  assert.equal(
    preferConversationRoute(candidates, remembered, false)[0]?.providerId,
    "codex-cli",
  );
  assert.equal(
    preferConversationRoute(candidates, remembered, true)[0]?.providerId,
    "claude-cli",
  );
  assert.equal(
    preferConversationRoute(
      candidates,
      remembered,
      false,
      new Set(["codex-cli::gpt-6-terra"]),
    )[0]?.providerId,
    "claude-cli",
  );
  assert.equal(isHeavyAutoLane("general", false), false);
  assert.equal(isHeavyAutoLane("coding", false), true);
});

test("latex and math code fences render as maths unless they hold a document", () => {
  assert.equal(mathFenceExpression("latex", "E = mc^2"), "E = mc^2");
  assert.equal(mathFenceExpression("Math", "$$ a^2 + b^2 $$"), "a^2 + b^2");
  assert.equal(
    mathFenceExpression("tex", "\\[ \\frac{1}{2} \\]"),
    "\\frac{1}{2}",
  );
  assert.equal(mathFenceExpression("python", "x = 1"), null);
  assert.equal(
    mathFenceExpression(
      "latex",
      "\\documentclass{article}\n\\begin{document}Hi\\end{document}",
    ),
    null,
  );
  assert.equal(mathFenceExpression("latex", "   "), null);
});

test("after a provider fails, other providers are tried before its other models", () => {
  const candidates = [
    { providerId: "claude-cli", model: "sonnet" },
    { providerId: "claude-cli", model: "opus" },
    { providerId: "codex-cli", model: "gpt-6-terra" },
  ];
  assert.deepEqual(
    demoteFailedProviders(candidates, [{ providerId: "claude-cli" }]).map(
      (c) => `${c.providerId}::${c.model}`,
    ),
    ["codex-cli::gpt-6-terra", "claude-cli::sonnet", "claude-cli::opus"],
  );
  assert.equal(demoteFailedProviders(candidates, []), candidates);
});

test("dropOversizedLocalCandidates keeps an oversized local model when no other classification-eligible candidate exists on low-RAM hosts", () => {
  const gib = 1024 ** 3;
  const budget7GbCpuOnly = localChatModelBudgetBytes({
    platform: "win32",
    arch: "x64",
    totalMemoryBytes: 7 * gib,
    hasDiscreteGpu: false,
  });
  assert.ok(budget7GbCpuOnly < 2 * gib);
  const sizes = new Map([
    ["qwen3:latest", 4 * gib],
    ["qwen3:1.7b", 1.2 * gib],
  ]);

  // Cloud provider is NOT eligible for Confidential data; only Ollama is eligible.
  const confidentialCandidates = [
    { providerId: "openai", model: "gpt-5.2" },
    { providerId: "ollama", model: "qwen3:latest" },
  ];
  const keptConfidential = dropOversizedLocalCandidates(
    confidentialCandidates,
    sizes,
    {
      budgetBytes: budget7GbCpuOnly,
      isEligible: (candidate) => candidate.providerId === "ollama",
    },
  );
  assert.ok(
    keptConfidential.some(
      (c) => c.providerId === "ollama" && c.model === "qwen3:latest",
    ),
    "Oversized local Ollama model must be kept when no other eligible candidate exists",
  );

  // When a smaller eligible local model also exists, the oversized one is still dropped.
  const withSmallLocal = [
    { providerId: "openai", model: "gpt-5.2" },
    { providerId: "ollama", model: "qwen3:latest" },
    { providerId: "ollama", model: "qwen3:1.7b" },
  ];
  assert.deepEqual(
    dropOversizedLocalCandidates(withSmallLocal, sizes, {
      budgetBytes: budget7GbCpuOnly,
      isEligible: (candidate) => candidate.providerId === "ollama",
    }).map((c) => c.model),
    ["gpt-5.2", "qwen3:1.7b"],
  );
});
