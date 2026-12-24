import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AgentHookRegistryV1,
  type StopHookContextV1,
} from "@teyrin/chat-runtime";
import {
  CHAT_LOOP_V1_CONTRACT_VERSION,
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  assertDesktopChatStreamEventV2,
  type AuthenticatedControlPlaneSessionV2,
  type ChatLoopEventV1,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";

import { ApprovalBrokerV1 } from "../src/main/approval-broker.js";
import type {
  CodeSandboxV1,
  SandboxResultV1,
} from "../src/main/code-sandbox.js";
import {
  CODING_EDIT_TOOL_NAMES,
  CodingVerificationTracker,
  classifyCodingScorecardOutcomeV1,
  createCodingStopHook,
  isZeroDiffAllowedPrompt,
  runAuthorisedMissingVerificationV1,
} from "../src/main/coding-verification.js";
import {
  appendVerificationDisclosure,
  buildNeedsVerificationDisclosureNote,
} from "../src/main/founder-runtime-chat.js";
import {
  FounderDesktopRuntime,
  type FounderChatStreamEventV1,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import { createChatOperations } from "../src/main/main-ipc-chat.js";
import {
  ModelScorecardStoreV1,
  createEmptyModelScorecard,
  recordCodingVerificationScorecardOutcome,
  summarizeModelScorecard,
} from "../src/main/model-scorecard.js";

function makeStopContext(
  overrides: Partial<StopHookContextV1> = {},
): StopHookContextV1 {
  return {
    classification: "internal",
    conversationId: "conv_coding_test",
    finalText: "Finished.",
    round: 1,
    runId: "loop_coding_test",
    taskId: "task_coding_test",
    toolCalls: 1,
    usage: { completionTokens: 25, promptTokens: 100, totalTokens: 125 },
    ...overrides,
  };
}

test("isZeroDiffAllowedPrompt classifies ask/plan, read-only, and explicit no-edit prompts as zero-diff allowed", () => {
  assert.equal(
    isZeroDiffAllowedPrompt("Fix the crash in parser.ts", "ask"),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Implement dark mode toggle", "plan"),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Review the recent patch in auth.ts", "build"),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Explain the fix in router.ts", "build"),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt(
      "Analyze why the update slowed down startup",
      "build",
    ),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt(
      "Explain how to implement rate limiting without making edits",
      "build",
    ),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt(
      "Dry-run: update the schema and show what would change",
      "build",
    ),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt(
      "Report-only audit: do not edit any files, just list issues",
      "build",
    ),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Run the test suite and report results", "build"),
    true,
  );
});

test("isZeroDiffAllowedPrompt requires edits for fix/edit/implement/refactor/add/update/patch tasks in build mode", () => {
  assert.equal(
    isZeroDiffAllowedPrompt("Fix the off-by-one error in pager.ts", "build"),
    false,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Edit README.md to document setup", "build"),
    false,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Implement OAuth PKCE verification", "build"),
    false,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Refactor the SQLite query builder", "build"),
    false,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Add unit tests for date formatting", "build"),
    false,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Update timeout defaults to 30 seconds", "build"),
    false,
  );
  assert.equal(
    isZeroDiffAllowedPrompt("Patch the null check in session.ts", "build"),
    false,
  );
  assert.equal(
    isZeroDiffAllowedPrompt(
      "Review auth.ts and fix any race conditions",
      "build",
    ),
    false,
  );
});

test("CodingVerificationTracker tracks edit tools, timestamps/sequences, and post-edit verification checks", () => {
  let clockMs = 1_000;
  const tracker = new CodingVerificationTracker({
    now: () => new Date(clockMs),
  });

  // Verification before any edit does not satisfy post-edit verification.
  tracker.recordToolResult({
    output: "The tests passed.\n$ npm test",
    status: "success",
    toolName: "code.test",
  });
  assert.equal(tracker.hasSuccessfulEdit, false);
  assert.equal(tracker.hasPostEditVerification, false);

  // Failed edit does not mark hasSuccessfulEdit.
  clockMs = 2_000;
  tracker.recordToolResult({
    argumentsValue: { path: "src/a.ts" },
    output: "old_string not found",
    status: "error",
    toolName: "code.replace",
  });
  assert.equal(tracker.hasSuccessfulEdit, false);

  // Successful edit advances edit sequence & timestamp.
  clockMs = 3_000;
  tracker.recordToolResult({
    argumentsValue: { path: "src/a.ts" },
    output: "Updated src/a.ts",
    status: "success",
    toolName: "code.replace",
  });
  assert.equal(tracker.hasSuccessfulEdit, true);
  assert.equal(tracker.latestEditTimestampMs, 3_000);
  assert.equal(tracker.hasPostEditVerification, false);

  // Failing test output (even with tool status === "success") does NOT count.
  clockMs = 4_000;
  tracker.recordToolResult({
    output: "The tests failed (exit code 1).\n$ npm test",
    status: "success",
    toolName: "code.test",
  });
  assert.equal(tracker.hasPostEditVerification, false);
  assert.match(
    tracker.snapshot().lastFailedVerificationReason ?? "",
    /tests failed/i,
  );

  // Diagnostics errors also fail verification.
  clockMs = 4_500;
  tracker.recordToolResult({
    output:
      "Post-edit diagnostics: 1 error (tsc).\n- [error] src/a.ts:3:1 (tsc TS2322): Type error",
    status: "success",
    toolName: "code.diagnostics",
  });
  assert.equal(tracker.hasPostEditVerification, false);

  // Passing code.test after edit clears the tests failure, but does NOT clear
  // the unresolved diagnostics failure at the same revision.
  clockMs = 5_000;
  tracker.recordToolResult({
    output: "The tests passed.\n$ npm test",
    status: "success",
    toolName: "code.test",
  });
  assert.equal(tracker.hasPostEditVerification, false);
  assert.equal(tracker.hasUnresolvedFailure, true);

  // Re-running code.diagnostics cleanly at the same revision resolves it.
  clockMs = 5_200;
  tracker.recordToolResult({
    output: "No issues found (tsc).",
    status: "success",
    toolName: "code.diagnostics",
  });
  assert.equal(tracker.hasPostEditVerification, true);
  assert.equal(tracker.latestVerificationTimestampMs, 5_200);

  // A subsequent edit invalidates prior verification until another check passes.
  clockMs = 6_000;
  tracker.recordToolResult({
    argumentsValue: { path: "src/b.ts" },
    output: "Applied patch",
    status: "success",
    toolName: "code.apply_patch",
  });
  assert.equal(tracker.hasPostEditVerification, false);

  // Non-zero code.run fails; exit 0 code.run passes.
  clockMs = 7_000;
  tracker.recordToolResult({
    argumentsValue: { command: "npm run typecheck" },
    output: "Exit code 2.\nsrc/b.ts: error",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(tracker.hasPostEditVerification, false);

  clockMs = 8_000;
  tracker.recordToolResult({
    argumentsValue: { command: "npm run typecheck" },
    output: "Exit code 0.\nOK",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(tracker.hasPostEditVerification, true);
});

test("CodingVerificationTracker supports all edit (including code.move) and verification tool aliases", () => {
  assert.ok(CODING_EDIT_TOOL_NAMES.includes("code.move"));
  for (const editTool of [
    "code.edit",
    "code.replace",
    "code.write",
    "code.delete",
    "code.move",
    "code.patch",
    "code.apply_patch",
  ]) {
    const tracker = new CodingVerificationTracker();
    tracker.recordToolResult({ status: "success", toolName: editTool });
    assert.equal(tracker.hasSuccessfulEdit, true, editTool);
  }

  for (const entry of [
    { toolName: "code.test" },
    { toolName: "code.diagnostics" },
    { argumentsValue: { command: "pnpm test" }, toolName: "code.run" },
    { argumentsValue: { command: "pnpm test" }, toolName: "code.network_run" },
  ]) {
    const tracker = new CodingVerificationTracker();
    tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    tracker.recordToolResult({
      ...(entry.argumentsValue ? { argumentsValue: entry.argumentsValue } : {}),
      output: "Exit code 0.",
      status: "success",
      toolName: entry.toolName,
    });
    assert.equal(tracker.hasPostEditVerification, true, entry.toolName);
  }
});

test("createCodingStopHook allows zero-diff tasks and enforces edits + post-edit verification on coding tasks", async () => {
  // 1. Read-only / ask mode allows immediately with zero edits.
  const askTracker = new CodingVerificationTracker();
  const askHook = createCodingStopHook({
    chatMode: "ask",
    prompt: "Fix the bug in app.ts",
    tracker: askTracker,
  });
  assert.deepEqual(await askHook(makeStopContext()), { action: "allow" });

  // 2. Coding task with no edits -> continue twice, then incomplete.
  const noEditTracker = new CodingVerificationTracker();
  const noEditHook = createCodingStopHook({
    chatMode: "build",
    maxContinuations: 2,
    prompt: "Fix the bug in app.ts",
    tracker: noEditTracker,
  });
  const r1 = await noEditHook(makeStopContext({ stopHookContinuations: 0 }));
  assert.equal(r1?.action, "continue");
  if (r1?.action === "continue") {
    assert.equal(r1.verificationStatus, "incomplete");
  }
  const r2 = await noEditHook(makeStopContext({ stopHookContinuations: 1 }));
  assert.equal(r2?.action, "continue");
  const r3 = await noEditHook(makeStopContext({ stopHookContinuations: 2 }));
  assert.equal(r3?.action, "incomplete");
  if (r3?.action === "incomplete") {
    assert.equal(r3.verificationStatus, "incomplete");
  }

  // 3. Coding task with edit but no post-edit verification -> continue, then incomplete (needs_verification).
  const unverifiedTracker = new CodingVerificationTracker();
  unverifiedTracker.recordToolResult({
    status: "success",
    toolName: "code.edit",
  });
  const registry = new AgentHookRegistryV1({
    postToolUse: [unverifiedTracker.asPostToolUseHook()],
    stop: [
      createCodingStopHook({
        chatMode: "build",
        maxContinuations: 1,
        prompt: "Update parser logic",
        tracker: unverifiedTracker,
      }),
    ],
  });

  const firstDecision = await registry.runStop(makeStopContext());
  assert.equal(firstDecision.action, "continue");
  if (firstDecision.action === "continue") {
    assert.equal(firstDecision.verificationStatus, "needs_verification");
  }

  const exhaustedDecision = await registry.runStop(makeStopContext());
  assert.equal(exhaustedDecision.action, "incomplete");
  if (exhaustedDecision.action === "incomplete") {
    assert.equal(exhaustedDecision.verificationStatus, "needs_verification");
  }

  // 4. Once a post-edit check passes via PostToolUse hook, Stop hook allows completion.
  await registry.runPostToolUse({
    classification: "internal",
    conversationId: "conv_coding_test",
    durationMs: 12,
    result: {
      classification: "internal",
      content: "No issues found (tsc).",
      status: "success",
    },
    round: 2,
    runId: "loop_coding_test",
    status: "success",
    taskId: "task_coding_test",
    toolCallId: "call_diag_1",
    toolName: "code.diagnostics",
  });
  assert.deepEqual(await registry.runStop(makeStopContext({ round: 2 })), {
    action: "allow",
  });
});

test("a scoped instruction to leave other files alone does not waive verification after an edit", async () => {
  const tracker = new CodingVerificationTracker();
  const hook = createCodingStopHook({
    chatMode: "build",
    prompt:
      "Fix the total in totals.mjs. No edits outside that file. Do not change tests or any other file.",
    tracker,
  });
  const context = makeStopContext({ stopHookContinuations: 0 });
  assert.equal((await hook(context))?.action, "continue");
  tracker.recordToolResult({ status: "success", toolName: "code.replace" });
  const response = await hook(context);
  assert.equal(response?.action, "continue");
  tracker.recordToolResult({
    output: "Tests passed (exit code 0).",
    status: "success",
    toolName: "code.test",
  });
  assert.deepEqual(await hook(context), { action: "allow" });
});

test("orchestrate mode matches build mode strictness for zero-diff detection and Stop hook verification", async () => {
  // Imperative edit tasks require real edits in orchestrate mode.
  assert.equal(
    isZeroDiffAllowedPrompt(
      "Fix the failing parser in src/math.ts",
      "orchestrate",
    ),
    false,
  );
  assert.equal(
    isZeroDiffAllowedPrompt(
      "Implement bounded local repair loop",
      "orchestrate",
    ),
    false,
  );
  // Explicit read-only / no-edit prompts remain zero-diff allowed in orchestrate mode.
  assert.equal(
    isZeroDiffAllowedPrompt("Explain the fix in router.ts", "orchestrate"),
    true,
  );
  assert.equal(
    isZeroDiffAllowedPrompt(
      "Dry-run: update the schema without making edits",
      "orchestrate",
    ),
    true,
  );

  // Stop hook in orchestrate mode refuses zero-edit completion, then marks incomplete.
  const tracker = new CodingVerificationTracker();
  const hook = createCodingStopHook({
    chatMode: "orchestrate",
    maxContinuations: 1,
    prompt: "Implement the work package changes in src/worker.ts",
    tracker,
  });

  const first = await hook(makeStopContext({ stopHookContinuations: 0 }));
  assert.equal(first?.action, "continue");
  if (first?.action === "continue") {
    assert.equal(first.verificationStatus, "incomplete");
  }

  const exhausted = await hook(makeStopContext({ stopHookContinuations: 1 }));
  assert.equal(exhausted?.action, "incomplete");
  if (exhausted?.action === "incomplete") {
    assert.equal(exhausted.verificationStatus, "incomplete");
  }

  // After an edit without verification, Stop hook reports needs_verification.
  tracker.recordToolResult({ status: "success", toolName: "code.replace" });
  const unverified = await hook(makeStopContext({ stopHookContinuations: 1 }));
  assert.equal(unverified?.action, "incomplete");
  if (unverified?.action === "incomplete") {
    assert.equal(unverified.verificationStatus, "needs_verification");
  }

  // Once a post-edit verification check passes, Stop hook allows completion.
  tracker.recordToolResult({
    output: "The tests passed.\n$ pnpm test",
    status: "success",
    toolName: "code.test",
  });
  assert.deepEqual(await hook(makeStopContext({ stopHookContinuations: 1 })), {
    action: "allow",
  });
});

test("a failed exploratory command does not undo a passing test, but a failed check does", () => {
  const tracker = new CodingVerificationTracker();
  tracker.recordToolResult({
    argumentsValue: { path: "src/a.mjs" },
    output: "Updated src/a.mjs",
    status: "success",
    toolName: "code.replace",
  });
  tracker.recordToolResult({
    output: "The tests passed.\n$ npm test",
    status: "success",
    toolName: "code.test",
  });
  assert.equal(tracker.hasPostEditVerification, true);

  // `git log` in the sandbox copy (no .git) and a grep with no match fail,
  // but say nothing about whether the change works.
  tracker.recordToolResult({
    argumentsValue: { command: "git log --oneline -3" },
    output: "fatal: not a git repository\nExit code 128.",
    status: "success",
    toolName: "code.run",
  });
  tracker.recordToolResult({
    argumentsValue: { command: "grep -n TODO src/a.mjs" },
    output: "Exit code 1.",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(tracker.hasPostEditVerification, true);

  // A failing check command still counts.
  tracker.recordToolResult({
    argumentsValue: { command: "node --test test/" },
    output: "not ok 1 - adds\nExit code 1.",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(tracker.hasPostEditVerification, false);

  // A run without a command (older callers) keeps the strict behaviour.
  const strict = new CodingVerificationTracker();
  strict.recordToolResult({
    output: "Updated src/a.mjs",
    status: "success",
    toolName: "code.replace",
  });
  strict.recordToolResult({
    output: "The tests passed.",
    status: "success",
    toolName: "code.test",
  });
  strict.recordToolResult({
    output: "Exit code 1.",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(strict.hasPostEditVerification, false);
});

test("PDF p.2 acceptance histories replay cleanly through desktop CodingVerificationTracker, Stop hook, resume, and ModelScorecard", async () => {
  const baseMetrics = {
    at: "2026-12-15T12:00:00.000Z",
    completionTokens: 200,
    costUsd: 0.002,
    latencyMs: 1_200,
    modelId: "gpt-5.2",
    modelLabel: "GPT-5.2",
    promptTokens: 800,
    providerId: "openai",
    taskKind: "coding",
  };

  // History 1: After edit: tests fail, lint passes (both requested) -> MUST Continue, NOT verified success in scorecard.
  {
    const prompt = "Fix src/parser.ts and run tests and lint.";
    const tracker = new CodingVerificationTracker({ prompt });
    const hook = createCodingStopHook({ chatMode: "build", prompt, tracker });
    tracker.recordToolResult({
      argumentsValue: { path: "src/parser.ts" },
      output: "Updated src/parser.ts",
      status: "success",
      toolName: "code.replace",
    });
    tracker.recordToolResult({
      argumentsValue: { command: "pnpm test" },
      output: "Exit code 1.\nTests 1 failed | 9 passed",
      status: "success",
      toolName: "code.run",
    });
    tracker.recordToolResult({
      argumentsValue: { command: "pnpm lint" },
      output: "Exit code 0.\n0 errors",
      status: "success",
      toolName: "code.run",
    });

    const decision = await hook(makeStopContext({ stopHookContinuations: 0 }));
    assert.equal(decision?.action, "continue");
    assert.equal(tracker.hasPostEditVerification, false);
    assert.equal(tracker.hasUnresolvedFailure, true);

    const evaluation = tracker.evaluate(prompt);
    assert.equal(
      classifyCodingScorecardOutcomeV1({ evaluation }),
      "verified_failure",
    );
    const scorecard = recordCodingVerificationScorecardOutcome(
      createEmptyModelScorecard(),
      { ...baseMetrics, verificationEvaluation: evaluation },
    );
    const row = summarizeModelScorecard(scorecard)[0]!;
    assert.equal(row.verifiedPasses, 0);
    assert.equal(row.verifiedFailures, 1);
    assert.equal(row.verifiedReliabilityPct, 0);
  }

  // History 2: After edit: only lint passes (both requested) -> MUST Continue, NOT verified success in scorecard.
  {
    const prompt = "Fix src/parser.ts and run tests and lint.";
    const tracker = new CodingVerificationTracker({ prompt });
    const hook = createCodingStopHook({ chatMode: "build", prompt, tracker });
    tracker.recordToolResult({
      argumentsValue: { path: "src/parser.ts" },
      output: "Wrote src/parser.ts",
      status: "success",
      toolName: "code.edit",
    });
    tracker.recordToolResult({
      argumentsValue: { command: "pnpm lint" },
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });

    const decision = await hook(makeStopContext({ stopHookContinuations: 0 }));
    assert.equal(decision?.action, "continue");
    assert.equal(tracker.hasPostEditVerification, false);
    assert.deepEqual(tracker.snapshot(prompt).missingRequiredChecks, ["tests"]);

    const evaluation = tracker.evaluate(prompt);
    assert.equal(
      classifyCodingScorecardOutcomeV1({ evaluation }),
      "unverified",
    );
    const scorecard = recordCodingVerificationScorecardOutcome(
      createEmptyModelScorecard(),
      { ...baseMetrics, verificationEvaluation: evaluation },
    );
    const row = summarizeModelScorecard(scorecard)[0]!;
    assert.equal(row.verifiedPasses, 0);
    assert.equal(row.unverifiedCompletions, 1);
    assert.equal(row.verifiedReliabilityPct, undefined);
    assert.equal(row.reliabilityPct, 0);
  }

  // History 3: After edit: only `git status` succeeds (plain fix request) -> MUST Continue, NOT verified success.
  {
    const prompt = "Fix the off-by-one error in src/pager.ts.";
    const tracker = new CodingVerificationTracker({ prompt });
    const hook = createCodingStopHook({ chatMode: "build", prompt, tracker });
    tracker.recordToolResult({
      argumentsValue: { path: "src/pager.ts" },
      output: "Updated src/pager.ts",
      status: "success",
      toolName: "code.replace",
    });
    tracker.recordToolResult({
      argumentsValue: { command: "git status" },
      output: "Exit code 0.\nM src/pager.ts",
      status: "success",
      toolName: "code.run",
    });

    const decision = await hook(makeStopContext({ stopHookContinuations: 0 }));
    assert.equal(decision?.action, "continue");
    assert.equal(tracker.hasPostEditVerification, false);

    const evaluation = tracker.evaluate(prompt);
    assert.equal(
      classifyCodingScorecardOutcomeV1({ evaluation }),
      "unverified",
    );
    const scorecard = recordCodingVerificationScorecardOutcome(
      createEmptyModelScorecard(),
      { ...baseMetrics, verificationEvaluation: evaluation },
    );
    const row = summarizeModelScorecard(scorecard)[0]!;
    assert.equal(row.verifiedPasses, 0);
    assert.equal(row.unverifiedCompletions, 1);
    assert.equal(row.reliabilityPct, 0);
  }

  // History 4: Rename via code.move, unit tests pass -> MUST Allow (no unnecessary edit), verified success in scorecard.
  {
    const prompt = "Rename src/old.ts to src/new.ts and run unit tests.";
    const tracker = new CodingVerificationTracker({ prompt });
    const hook = createCodingStopHook({ chatMode: "build", prompt, tracker });
    tracker.recordToolResult({
      argumentsValue: { from: "src/old.ts", to: "src/new.ts" },
      output: "Moved src/old.ts -> src/new.ts",
      status: "success",
      toolName: "code.move",
    });
    tracker.recordToolResult({
      output: "The tests passed.\n$ pnpm test",
      status: "success",
      toolName: "code.test",
    });

    const decision = await hook(makeStopContext({ stopHookContinuations: 0 }));
    assert.deepEqual(decision, { action: "allow" });
    assert.equal(tracker.hasSuccessfulEdit, true);
    assert.equal(tracker.hasPostEditVerification, true);

    const evaluation = tracker.evaluate(prompt);
    assert.equal(
      classifyCodingScorecardOutcomeV1({ evaluation }),
      "verified_pass",
    );
    const scorecard = recordCodingVerificationScorecardOutcome(
      createEmptyModelScorecard(),
      { ...baseMetrics, verificationEvaluation: evaluation },
    );
    const row = summarizeModelScorecard(scorecard)[0]!;
    assert.equal(row.verifiedPasses, 1);
    assert.equal(row.verifiedFailures, 0);
    assert.equal(row.verifiedReliabilityPct, 100);
    assert.equal(row.reliabilityPct, 100);
  }
});

test("targeted pass cannot clear broader failure, fresh edit invalidates passes, and resume/store guard preserve reducer invariants", async () => {
  const prompt = "Fix src/math.ts and run tests and lint.";
  const tracker = new CodingVerificationTracker({ prompt });
  const hook = createCodingStopHook({ chatMode: "build", prompt, tracker });

  tracker.recordToolResult({
    argumentsValue: { path: "src/math.ts" },
    output: "Updated src/math.ts",
    status: "success",
    toolName: "code.replace",
  });
  // Full test run fails at rev 1
  tracker.recordToolResult({
    argumentsValue: { command: "vitest run" },
    output: "Exit code 1.\nFAIL src/other.test.ts",
    status: "success",
    toolName: "code.run",
  });
  // Targeted test run passes at rev 1 -> MUST NOT clear full failure
  tracker.recordToolResult({
    argumentsValue: { command: "vitest run src/math.test.ts" },
    output: "Exit code 0.\nTests 3 passed",
    status: "success",
    toolName: "code.run",
  });
  tracker.recordToolResult({
    argumentsValue: { command: "pnpm lint" },
    output: "Exit code 0.",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(tracker.hasPostEditVerification, false);
  assert.equal(tracker.hasUnresolvedFailure, true);
  assert.equal(
    (await hook(makeStopContext({ stopHookContinuations: 0 })))?.action,
    "continue",
  );

  // Resume via saved reducerState preserves unresolved failure & requirements cleanly
  const savedState = tracker.snapshot().reducerState;
  const resumedTracker = new CodingVerificationTracker({
    initialState: savedState,
    prompt,
  });
  assert.equal(resumedTracker.workspaceRevision, 1);
  assert.equal(resumedTracker.hasUnresolvedFailure, true);
  assert.equal(resumedTracker.hasPostEditVerification, false);
  assert.deepEqual(resumedTracker.snapshot().missingRequiredChecks, ["tests"]);

  // Resume via durable ledger events also preserves unresolved failure & requirements cleanly
  const budget = {
    completionTokens: 10,
    estimatedCostUsdCents: 0,
    modelRounds: 1,
    promptTokens: 10,
    reservedCostUsdCents: 0,
    resultBytes: 64,
    toolCalls: 2,
    totalTokens: 20,
  };
  const ledgerEvents: readonly ChatLoopEventV1[] = [
    {
      budget,
      contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
      conversationId: "conv_resume",
      eventHash: "hash_1",
      id: "ev_1",
      occurredAt: "2026-12-15T12:00:00.000Z",
      payload: {
        completion: {
          content: [
            {
              argumentsJson: JSON.stringify({ path: "src/math.ts" }),
              id: "c1",
              name: "code.replace",
              type: "tool_call",
            },
            {
              argumentsJson: JSON.stringify({ command: "vitest run" }),
              id: "c2",
              name: "code.run",
              type: "tool_call",
            },
          ],
          id: "resp_1",
          role: "assistant",
          sourceTrust: "verified",
        },
        kind: "round.response_recorded",
        responseClassification: "internal",
        responseHash: "resp_hash_1",
        usage: { completionTokens: 10, promptTokens: 10, totalTokens: 20 },
      },
      round: 1,
      runId: "run_resume",
      scope: { tenantId: "t1", userId: "u1", workspaceId: "w1" },
      sequence: 1,
      state: "tool_execution",
      taskId: "task_resume",
      type: "round.response_recorded",
    },
    {
      budget,
      contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
      conversationId: "conv_resume",
      eventHash: "hash_2",
      id: "ev_2",
      occurredAt: "2026-12-15T12:00:01.000Z",
      payload: {
        durationMs: 5,
        kind: "tool.completed",
        result: {
          content: [
            {
              content: "Updated src/math.ts",
              name: "code.replace",
              status: "success",
              toolCallId: "c1",
              truncated: false,
              type: "tool_result",
            },
          ],
          id: "msg_1",
          role: "tool",
          sourceTrust: "verified",
        },
        resultClassification: "internal",
        resultHash: "res_hash_1",
      },
      round: 1,
      runId: "run_resume",
      scope: { tenantId: "t1", userId: "u1", workspaceId: "w1" },
      sequence: 2,
      state: "tool_execution",
      taskId: "task_resume",
      type: "tool.completed",
    },
    {
      budget,
      contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
      conversationId: "conv_resume",
      eventHash: "hash_3",
      id: "ev_3",
      occurredAt: "2026-12-15T12:00:02.000Z",
      payload: {
        durationMs: 12,
        kind: "tool.completed",
        result: {
          content: [
            {
              content: "Exit code 1.\nTests 1 failed | 4 passed",
              name: "code.run",
              status: "success",
              toolCallId: "c2",
              truncated: false,
              type: "tool_result",
            },
          ],
          id: "msg_2",
          role: "tool",
          sourceTrust: "verified",
        },
        resultClassification: "internal",
        resultHash: "res_hash_2",
      },
      round: 1,
      runId: "run_resume",
      scope: { tenantId: "t1", userId: "u1", workspaceId: "w1" },
      sequence: 3,
      state: "tool_results_ready",
      taskId: "task_resume",
      type: "tool.completed",
    },
  ];
  const hydrated = new CodingVerificationTracker({ prompt });
  hydrated.hydrateFromLedgerEvents(ledgerEvents);
  assert.equal(hydrated.workspaceRevision, 1);
  assert.equal(hydrated.hasUnresolvedFailure, true);
  assert.deepEqual(hydrated.snapshot().missingRequiredChecks, [
    "tests",
    "lint",
  ]);

  // ModelScorecardStoreV1 refuses to record a false-green verified pass when
  // verificationEvaluation shows an unresolved failure.
  const dir = mkdtempSync(join(tmpdir(), "teyrin-verify-scorecard-"));
  try {
    const db = new LocalStateStore({
      databasePath: join(dir, "state.sqlite"),
      keyProvider: {
        getProfileKey: () => ({ key: randomBytes(32), keyId: "k1" }),
      },
      profileId: "verify-test",
    });
    const repo = new FounderStateRepository(db, {
      tenantId: "t1",
      userId: "u1",
      workspaceId: "w1",
    });
    const store = new ModelScorecardStoreV1(
      repo,
      () => new Date("2026-12-15T12:05:00.000Z"),
    );
    store.recordVerifiedTaskOutcome({
      modelId: "gpt-5.2",
      passed: true,
      providerId: "openai",
      taskKind: "coding",
      verificationEvaluation: resumedTracker.evaluate(prompt),
      verificationSource: "coding_verifier",
    });
    const rowAfterFalseGreen = store.summarize()[0]!;
    assert.equal(rowAfterFalseGreen.verifiedPasses, 0);
    assert.equal(rowAfterFalseGreen.verifiedFailures, 1);
    assert.equal(rowAfterFalseGreen.verifiedReliabilityPct, 0);

    // Passing full tests at rev 1 clears the failure, then fresh edit invalidates passes.
    resumedTracker.recordToolResult({
      argumentsValue: { command: "vitest run" },
      output: "Exit code 0.\nTests 10 passed",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(resumedTracker.hasPostEditVerification, true);

    store.recordCodingVerificationOutcome({
      modelId: "gpt-5.2",
      providerId: "openai",
      taskKind: "coding",
      verificationEvaluation: resumedTracker.evaluate(prompt),
    });
    const rowAfterRealPass = store.summarize()[0]!;
    assert.equal(rowAfterRealPass.verifiedPasses, 1);
    assert.equal(rowAfterRealPass.verifiedFailures, 1);
    assert.equal(rowAfterRealPass.verifiedReliabilityPct, 50);

    // Subsequent edit advances revision and invalidates prior passes.
    resumedTracker.recordToolResult({
      argumentsValue: { command: "sed -i 's/1/2/' src/math.ts" },
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(resumedTracker.workspaceRevision, 2);
    assert.equal(resumedTracker.hasPostEditVerification, false);
    db.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("createCodingStopHook rejects targeted-only Playwright E2E runs and allows full unfiltered E2E suite", async () => {
  const prompt =
    "Add tests/e2e/p5-01-parity.spec.ts and verify everything passes with typecheck, lint, unit tests, build, and Playwright E2E tests.";
  const tracker = new CodingVerificationTracker({ prompt });
  const hook = createCodingStopHook({
    chatMode: "build",
    maxContinuations: 2,
    prompt,
    tracker,
  });

  tracker.recordToolResult({
    argumentsValue: { path: "tests/e2e/p5-01-parity.spec.ts" },
    output: "Created tests/e2e/p5-01-parity.spec.ts",
    status: "success",
    toolName: "code.write",
  });
  for (const cmd of [
    "pnpm typecheck",
    "pnpm lint",
    "pnpm test",
    "pnpm build",
    "pnpm test:e2e tests/e2e/p5-01-parity.spec.ts",
    "npx playwright test e2e/ai-lab.spec.ts",
  ]) {
    tracker.recordToolResult({
      argumentsValue: { command: cmd },
      output: "Exit code 0.\nOK",
      status: "success",
      toolName: "code.run",
    });
  }

  // Targeted spec runs must NOT satisfy full E2E requirement -> Continue!
  const targetedDecision = await hook(
    makeStopContext({ stopHookContinuations: 0 }),
  );
  assert.ok(targetedDecision);
  assert.equal(targetedDecision.action, "continue");
  if (targetedDecision.action === "continue") {
    assert.equal(targetedDecision.verificationStatus, "needs_verification");
    assert.match(targetedDecision.reason, /full unfiltered E2E suite/i);
    assert.match(targetedDecision.reason, /pnpm test:e2e/i);
  }

  // Running full unfiltered `pnpm test:e2e` satisfies the requirement -> Allow!
  tracker.recordToolResult({
    argumentsValue: { command: "pnpm test:e2e" },
    output: "Exit code 0.\n25 passed",
    status: "success",
    toolName: "code.run",
  });
  assert.deepEqual(await hook(makeStopContext({ stopHookContinuations: 1 })), {
    action: "allow",
  });

  // Also verify `pnpm run test:e2e` and `npx playwright test` satisfy full E2E after new edits.
  for (const fullCmd of ["pnpm run test:e2e", "npx playwright test"]) {
    const simplePrompt = "Fix button focus and run Playwright E2E tests.";
    const t = new CodingVerificationTracker({ prompt: simplePrompt });
    const h = createCodingStopHook({
      chatMode: "build",
      prompt: simplePrompt,
      tracker: t,
    });
    t.recordToolResult({ status: "success", toolName: "code.replace" });
    t.recordToolResult({
      argumentsValue: { command: "npx playwright test --project=chromium" },
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(
      (await h(makeStopContext({ stopHookContinuations: 0 })))?.action,
      "continue",
      `single --project should not satisfy full E2E before ${fullCmd}`,
    );
    t.recordToolResult({
      argumentsValue: { command: fullCmd },
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.deepEqual(
      await h(makeStopContext({ stopHookContinuations: 1 })),
      { action: "allow" },
      `${fullCmd} should satisfy full E2E`,
    );
  }
});

test("buildNeedsVerificationDisclosureNote names missing/failing checks at latest revision and appendVerificationDisclosure avoids duplicates", () => {
  const prompt = "Fix chart layout and run Playwright E2E tests.";
  const tracker = new CodingVerificationTracker({ prompt });
  tracker.recordToolResult({ status: "success", toolName: "code.replace" });
  tracker.recordToolResult({
    argumentsValue: { command: "pnpm test:e2e tests/e2e/p5-01-parity.spec.ts" },
    output: "Exit code 0.",
    status: "success",
    toolName: "code.run",
  });

  const note = buildNeedsVerificationDisclosureNote({
    evaluation: tracker.evaluate(prompt),
  });
  assert.match(note, /^\[Needs verification:/u);
  assert.match(note, /after the last edit/u);
  assert.doesNotMatch(note, /workspace revision/u);
  assert.match(note, /missing required checks:/u);
  assert.match(note, /e2e/u);
  assert.match(note, /full unfiltered suite required/i);

  const combinedOnce = appendVerificationDisclosure("All checks passed!", note);
  assert.equal(combinedOnce, `All checks passed!\n\n${note}`);
  const combinedTwice = appendVerificationDisclosure(combinedOnce, note);
  assert.equal(combinedTwice, combinedOnce);

  // Failing check at current revision is also clearly disclosed.
  tracker.recordToolResult({
    argumentsValue: { command: "pnpm test:e2e" },
    output: "Exit code 1.\n5 failed in gantt-spike.spec.ts",
    status: "success",
    toolName: "code.run",
  });
  const failingNote = buildNeedsVerificationDisclosureNote({
    evaluation: tracker.evaluate(prompt),
  });
  assert.match(failingNote, /failing checks:/u);
  assert.match(failingNote, /e2e \(full\)/u);
  assert.match(failingNote, /did not pass after the last edit/u);
});

const integrationSession: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-15T18:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_e2e_usage",
  expiresAt: "2099-12-15T18:00:00.000Z",
  processInstanceId: "process_e2e_usage",
  scope: {
    tenantId: "tenant_e2e_usage",
    userId: "user_e2e_usage",
    workspaceId: "workspace_e2e_usage",
  },
  sessionId: "session_e2e_usage",
  transport: "electron-ipc",
};

const integrationEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function makeSseResponse(
  chunks: readonly Record<string, unknown>[],
  usage: Record<string, unknown>,
): Response {
  const lines = [
    ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
    `data: ${JSON.stringify({
      choices: [],
      model: String(chunks[0]?.["model"] ?? "deepseek-chat"),
      usage,
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function makeTextReplyResponse(
  model: string,
  text: string,
  usage: Record<string, unknown> = {
    completion_tokens: 20,
    prompt_tokens: 80,
    total_tokens: 100,
  },
): Response {
  return makeSseResponse(
    [
      {
        choices: [
          { delta: { content: text, role: "assistant" }, finish_reason: null },
        ],
        model,
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        model,
      },
    ],
    usage,
  );
}

function makeToolCallReplyResponse(
  model: string,
  callId: string,
  toolName: string,
  args: Record<string, unknown>,
): Response {
  return makeSseResponse(
    [
      {
        choices: [
          {
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  function: {
                    arguments: JSON.stringify(args),
                    name: toolName,
                  },
                  id: callId,
                  index: 0,
                  type: "function",
                },
              ],
            },
            finish_reason: null,
          },
        ],
        model,
      },
      {
        choices: [{ delta: {}, finish_reason: "tool_calls" }],
        model,
      },
    ],
    {
      completion_tokens: 30,
      prompt_tokens: 120,
      total_tokens: 150,
    },
  );
}

function makeFakeSandbox(
  onRun?: (script: string) => Partial<SandboxResultV1>,
): CodeSandboxV1 {
  return {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_workspaceId, script): Promise<SandboxResultV1> {
      return {
        exitCode: 0,
        output: "",
        timedOut: false,
        truncated: false,
        ...onRun?.(script),
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };
}

test("unverified coding completion appends missing full-E2E disclosure to both persisted message and chat.completed content without duplicates", async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-e2e-disc-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-e2e-disc-repo-"));
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({
      name: "e2e-disclosure-sample",
      private: true,
      scripts: { "test:e2e": "playwright test" },
    }),
    "utf8",
  );
  writeFileSync(
    join(repoDir, "src", "math.ts"),
    "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
    "utf8",
  );

  let callIndex = 0;
  const runtime = await FounderDesktopRuntime.create(
    userDataDir,
    integrationSession,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly model?: string;
            };
            const model = body.model ?? "gpt-5.2";
            const current = callIndex++;
            if (current === 0) {
              return makeToolCallReplyResponse(
                model,
                "call_replace_1",
                "code__replace",
                {
                  new_string: "return a + b;",
                  old_string: "return a - b;",
                  path: "src/math.ts",
                },
              );
            }
            if (current === 1) {
              // Runs ONLY a single targeted E2E spec — does NOT satisfy full E2E.
              return makeToolCallReplyResponse(
                model,
                "call_run_1",
                "code__run",
                {
                  command: "pnpm test:e2e tests/e2e/p5-01-parity.spec.ts",
                },
              );
            }
            return makeTextReplyResponse(
              model,
              "All checks passed and verification is complete!",
            );
          },
          policy,
        }),
      createCodeSandbox: () =>
        makeFakeSandbox(() => ({ exitCode: 0, output: "3 passed\n" })),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: integrationEncryption,
      grantedProjectRoot: repoDir,
    },
  );

  try {
    await runtime.configureProvider("openai", "sk-test-e2e-disclosure-123456");
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    runtime.setAutomaticMemoryPreference("off");
    const opened = await runtime.openCodeFolder(repoDir);
    runtime.setCodeExecutionTarget(opened.id, "sandbox");
    const conversationId = "conv_e2e_unverified_disclosure";
    const events: FounderChatStreamEventV1[] = [];
    let streamedText = "";

    for await (const ev of runtime.streamChat(
      {
        chatMode: "build",
        codeWorkspaceId: opened.id,
        conversationId,
        prompt: "Fix add() in src/math.ts and run Playwright E2E tests.",
        routeId: "openai",
      },
      async () => [],
      {
        approveWrite: async () => ({ alwaysAllow: true, approved: true }),
      },
    )) {
      events.push(ev);
      if (ev.type === "chat.response_reset") streamedText = "";
      if (ev.type === "chat.delta" && typeof ev.content === "string") {
        streamedText += ev.content;
      }
    }

    const completed = events.find((ev) => ev.type === "chat.completed");
    assert.ok(completed && completed.type === "chat.completed");
    assert.equal(completed.verificationStatus, "needs_verification");
    assert.ok(typeof completed.content === "string");
    assert.match(completed.content, /\[Needs verification:/u);
    assert.match(completed.content, /missing required checks:/u);
    assert.match(completed.content, /e2e/u);
    assert.match(completed.content, /after the last edit/u);
    assert.equal(
      completed.content.match(/\[Needs verification:/gu)?.length,
      1,
      "disclosure must not be duplicated on chat.completed content",
    );
    assert.equal(
      streamedText.match(/\[Needs verification:/gu)?.length,
      1,
      "disclosure must not be duplicated in streamed chat.delta text",
    );

    const persisted = await runtime.getConversation(conversationId);
    const assistantMessages = persisted.messages.filter(
      (msg) => msg.role === "assistant",
    );
    assert.equal(assistantMessages.length, 1);
    const persistedText = assistantMessages[0]!.content;
    assert.match(persistedText, /\[Needs verification:/u);
    assert.match(persistedText, /missing required checks:/u);
    assert.match(persistedText, /e2e/u);
    assert.match(persistedText, /after the last edit/u);
    assert.equal(
      persistedText.match(/\[Needs verification:/gu)?.length,
      1,
      "disclosure must not be duplicated in persisted assistant message",
    );
  } finally {
    runtime.close();
    rmSync(userDataDir, { force: true, recursive: true });
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("chat.completed usage exposes cacheReadTokens and cacheCreationTokens across FounderDesktopRuntime and IPC emission", async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-cache-usage-data-"));
  const runtime = await FounderDesktopRuntime.create(
    userDataDir,
    integrationSession,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly model?: string;
            };
            const model = body.model ?? "deepseek-chat";
            return makeTextReplyResponse(model, "Cached answer ready.", {
              cache_creation_input_tokens: 150,
              completion_tokens: 200,
              prompt_cache_hit_tokens: 9_800,
              prompt_tokens: 10_000,
              total_tokens: 10_200,
            });
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: integrationEncryption,
    },
  );

  try {
    await runtime.configureProvider("deepseek", "sk-test-deepseek-cache-12345");
    const sentPayloads: Record<string, unknown>[] = [];
    const activeChatCompletions = new Map<string, Promise<void>>();
    const activeChatOperations = new Map();

    const ops = createChatOperations({
      activeChatCompletions,
      activeChatOperations,
      approvalBroker: new ApprovalBrokerV1(),
      desktopSession: {
        require: () => integrationSession,
      } as never,
      getCompanionServer: () => undefined,
      getDeveloperRuntime: () => undefined,
      getGoogleRuntime: () => undefined,
      getMicrosoftRuntime: () => undefined,
      getPrimaryWindow: () => undefined,
      highRiskAlwaysAllowSet: new Set<string>(),
      isCurrentSession: () => true,
      notifyDesktopConversationsChanged: () => undefined,
      requireFounderRuntime: () => runtime,
      requireMicrosoftRuntime: () => {
        throw new Error("Unused microsoft runtime");
      },
    });

    const input = {
      conversationId: "conv_cache_usage_ipc",
      prompt: "Summarise this cached turn.",
      routeId: "deepseek" as const,
    };
    const execution = runtime.prepareChatExecution(input);
    const fakeSender = {
      id: 42,
      isDestroyed: () => false,
      once: () => undefined,
      removeListener: () => undefined,
      send: (channel: string, payload: Record<string, unknown>) => {
        if (channel === "teyrin:chat:event") {
          sentPayloads.push(payload);
        }
      },
    };

    await ops.launchFounderChatOperation(
      { sender: fakeSender } as never,
      { ...input, conversationId: execution.conversationId },
      execution,
    );
    await Promise.all([...activeChatCompletions.values()]);

    const completedPayload = sentPayloads.find(
      (payload) =>
        typeof payload["chatEvent"] === "object" &&
        payload["chatEvent"] !== null &&
        (payload["chatEvent"] as { readonly type?: unknown }).type ===
          "chat.completed",
    );
    assert.ok(completedPayload, "IPC must emit a chat.completed event");
    const chatEvent = completedPayload["chatEvent"] as {
      readonly contractVersion: string;
      readonly conversationId: string;
      readonly occurredAt: string;
      readonly requestId: string;
      readonly sequence: number;
      readonly taskId: string;
      readonly type: "chat.completed";
      readonly usage?: {
        readonly cacheCreationTokens?: number;
        readonly cacheReadTokens?: number;
        readonly completionTokens: number;
        readonly costUsd?: number;
        readonly model: string;
        readonly promptTokens: number;
        readonly provider: string;
      };
    };

    assert.ok(chatEvent.usage, "chat.completed must include usage");
    assert.equal(chatEvent.usage.promptTokens, 10_000);
    assert.equal(chatEvent.usage.completionTokens, 200);
    assert.equal(chatEvent.usage.cacheReadTokens, 9_800);
    assert.equal(chatEvent.usage.cacheCreationTokens, 150);

    assert.doesNotThrow(() =>
      assertDesktopChatStreamEventV2({
        contractVersion: chatEvent.contractVersion,
        conversationId: chatEvent.conversationId,
        occurredAt: chatEvent.occurredAt,
        requestId: chatEvent.requestId,
        sequence: chatEvent.sequence,
        taskId: chatEvent.taskId,
        type: chatEvent.type,
        usage: chatEvent.usage,
      }),
    );
  } finally {
    runtime.close();
    rmSync(userDataDir, { force: true, recursive: true });
  }
});

test("IR-414-01: stop hook, scorecard, and authorised independent verifier reject ambiguous/discovery runs and recover when authorised", async () => {
  const { execFileSync } = await import("node:child_process");
  const workspaceDir = mkdtempSync(join(tmpdir(), "teyrin-auth-verify-"));
  try {
    writeFileSync(
      join(workspaceDir, "package.json"),
      JSON.stringify({
        name: "verify-fixture",
        scripts: {
          lint: "eslint .",
          test: "vitest run",
        },
      }),
    );
    execFileSync("git", ["init", "-q"], { cwd: workspaceDir });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], {
      cwd: workspaceDir,
    });
    execFileSync("git", ["config", "user.name", "Verify Fixture"], {
      cwd: workspaceDir,
    });
    execFileSync("git", ["add", "."], { cwd: workspaceDir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], {
      cwd: workspaceDir,
    });

    const prompt = "Edit app.ts and run tests and lint.";
    const tracker = new CodingVerificationTracker({
      prompt,
      workspaceRoot: workspaceDir,
    });
    tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    // Compound `||` run must not credit tests or lint!
    tracker.recordToolResult({
      argumentsValue: { command: "pnpm test || pnpm lint" },
      output: "Exit code: 0",
      status: "success",
      toolName: "code.run",
    });

    const evalBefore = tracker.evaluate(prompt);
    assert.equal(evalBefore.hasPostEditVerification, false);
    assert.equal(evalBefore.ambiguousChecksAtCurrentRevision.length, 2);
    assert.equal(
      classifyCodingScorecardOutcomeV1({ evaluation: evalBefore }),
      "unverified",
    );

    const hook = createCodingStopHook({
      chatMode: "build",
      maxContinuations: 1,
      prompt,
      tracker,
    });
    const stopDecision = await hook(
      makeStopContext({ stopHookContinuations: 0 }),
    );
    assert.equal(stopDecision?.action, "continue");
    if (stopDecision?.action === "continue") {
      assert.match(stopDecision.reason, /Do not combine checks with `\|\|`/u);
    }

    // Unauthorised workspace refuses automatic execution (Rule 4)
    const ranWhenUnauthorised: string[] = [];
    const unauthResult = await runAuthorisedMissingVerificationV1({
      evaluation: evalBefore,
      isAuthorisedToRun: false,
      prompt,
      runCheckCommand: async (command) => {
        ranWhenUnauthorised.push(command);
        return { output: "Exit code 0.\nTests 4 passed", status: "success" };
      },
      tracker,
      workspaceRoot: workspaceDir,
    });
    assert.deepEqual(ranWhenUnauthorised, []);
    assert.equal(unauthResult.evaluation.hasPostEditVerification, false);

    // Authorised workspace executes missing checks independently and establishes verification
    const ranWhenAuthorised: string[] = [];
    const authResult = await runAuthorisedMissingVerificationV1({
      evaluation: evalBefore,
      isAuthorisedToRun: true,
      prompt,
      runCheckCommand: async (command) => {
        ranWhenAuthorised.push(command);
        return {
          output: command.includes("test")
            ? "Exit code 0.\nTests 12 passed"
            : "Exit code 0.\n0 errors",
          status: "success",
        };
      },
      tracker,
      workspaceRoot: workspaceDir,
    });
    assert.equal(ranWhenAuthorised.length, 2);
    assert.equal(authResult.evaluation.hasPostEditVerification, true);
    assert.deepEqual(authResult.evaluation.missingRequiredChecks, []);
    assert.deepEqual(
      authResult.evaluation.ambiguousChecksAtCurrentRevision,
      [],
    );
    assert.equal(
      classifyCodingScorecardOutcomeV1({ evaluation: authResult.evaluation }),
      "verified_pass",
    );
  } finally {
    rmSync(workspaceDir, { force: true, recursive: true });
  }
});

test("computeWorkspaceContentFingerprint detects checkout/external byte edits and preserves proven cleanup no-ops", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const {
    computeWorkspaceContentFingerprint,
    findMissingDeliverableObligations,
  } = await import("../src/main/coding-verification.js");

  const repo = mkdtempSync(join(tmpdir(), "teyrin-fp-"));
  try {
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "target"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "target/\n", "utf8");
    writeFileSync(join(repo, "src/parser.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], {
      cwd: repo,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const tracker = new CodingVerificationTracker({
      prompt: "Fix parser.ts and run tests.",
    });
    writeFileSync(join(repo, "src/parser.ts"), "export const v = 2;\n", "utf8");
    const fpEdited = computeWorkspaceContentFingerprint(repo);
    assert.ok(fpEdited?.startsWith("sha256:"));

    tracker.recordToolResult({
      contentFingerprint: fpEdited,
      status: "success",
      toolName: "code.edit",
    });
    tracker.recordToolResult({
      argumentsValue: { command: "pnpm test" },
      contentFingerprint: fpEdited,
      output: "Exit code 0.\nTests 4 passed",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(tracker.hasPostEditVerification, true);
    const revAfterPass = tracker.workspaceRevision;

    // Removing ignored build cache leaves identical content fingerprint -> preserve pass
    rmSync(join(repo, "target"), { force: true, recursive: true });
    const fpAfterCleanup = computeWorkspaceContentFingerprint(repo);
    assert.equal(fpAfterCleanup, fpEdited);
    tracker.recordToolResult({
      argumentsValue: { command: "rm -rf target" },
      contentFingerprint: fpAfterCleanup,
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(tracker.workspaceRevision, revAfterPass);
    assert.equal(tracker.hasPostEditVerification, true);

    // Restoring src/parser.ts via git checkout -- changes bytes -> MUST invalidate!
    execFileSync("git", ["checkout", "--", "src/parser.ts"], { cwd: repo });
    const fpAfterCheckout = computeWorkspaceContentFingerprint(repo);
    assert.notEqual(fpAfterCheckout, fpEdited);
    tracker.recordToolResult({
      argumentsValue: { command: "git checkout -- src/parser.ts" },
      contentFingerprint: fpAfterCheckout,
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(tracker.workspaceRevision, revAfterPass + 1);
    assert.equal(tracker.hasPostEditVerification, false);

    // Missing requested deliverable obligation detection (general, non-PPC paths)
    assert.deepEqual(
      findMissingDeliverableObligations({
        changedRelPaths: ["src/parser.ts"],
        prompt:
          "Fix parser and add tests/e2e/cart-flow.spec.ts covering reload and restore.",
        workspaceRoot: repo,
      }),
      ["tests/e2e/cart-flow.spec.ts"],
    );
    mkdirSync(join(repo, "tests/e2e"), { recursive: true });
    writeFileSync(join(repo, "tests/e2e/cart-flow.spec.ts"), "// ok\n", "utf8");
    assert.deepEqual(
      findMissingDeliverableObligations({
        changedRelPaths: ["src/parser.ts", "tests/e2e/cart-flow.spec.ts"],
        prompt:
          "Fix parser and add tests/e2e/cart-flow.spec.ts covering reload and restore.",
        workspaceRoot: repo,
      }),
      [],
    );
  } finally {
    rmSync(repo, { force: true, recursive: true });
  }
});
