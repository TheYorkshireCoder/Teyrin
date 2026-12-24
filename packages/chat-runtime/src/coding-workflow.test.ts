import assert from "node:assert/strict";
import test from "node:test";

import { wantsLighterReasoning } from "./chat-loop-context.js";
import {
  classifyCommandFailureV1,
  evaluateTaskAcceptanceCompletenessV1,
  resolveAdaptiveReasoningEffortV1,
} from "./coding-workflow.js";

test("resolveAdaptiveReasoningEffortV1 respects manual locks and scales effort by complexity", () => {
  assert.equal(
    resolveAdaptiveReasoningEffortV1({
      manualEffortLocked: true,
      prompt: "Fix typo in README",
    }),
    undefined,
  );
  assert.equal(
    resolveAdaptiveReasoningEffortV1({
      manualModelLocked: true,
      prompt: "Cross-package security migration",
    }),
    undefined,
  );
  assert.equal(
    resolveAdaptiveReasoningEffortV1({
      estimatedFiles: 1,
      prompt: "Fix typo in heading",
    }),
    "low",
  );
  assert.equal(
    resolveAdaptiveReasoningEffortV1({
      estimatedFiles: 2,
      prompt: "Add export button to the report panel",
    }),
    "medium",
  );
  assert.equal(
    resolveAdaptiveReasoningEffortV1({
      hasFailedVerification: true,
      prompt: "Update dialog",
    }),
    "high",
  );
});

test("DeepSeek's own service is asked for lighter reasoning on ordinary coding only", () => {
  const tools = [{ name: "code.edit" }];
  const deepseek = { profileId: "deepseek" };
  const chosen = {
    modelRoute: "deepseek:deepseek-flash",
    prompt: "Build the CSV parser in TASK.md and test it",
  };
  const toolResult = (
    content: string,
    status: "error" | "success" = "success",
  ) => [
    {
      content: [
        {
          content,
          name: "code.test",
          status,
          toolCallId: "call_1",
          truncated: false,
          type: "tool_result" as const,
        },
      ],
      id: "tool_1",
      role: "tool" as const,
      sourceTrust: "external" as const,
    },
  ];
  assert.equal(wantsLighterReasoning(chosen, [], tools, deepseek), true);
  // Full reasoning returns after a failed check, however it is worded.
  assert.equal(
    wantsLighterReasoning(chosen, toolResult("Stopped.", "error"), tools, {
      profileId: "deepseek",
    }),
    false,
  );
  // A passing test's name is not a failure, and a fixed failure is over.
  const passed = toolResult(
    "The tests passed.\n\u2714 prints the error with exit code 1",
  );
  for (const messages of [
    passed,
    [...toolResult("The tests failed (exit code 1).", "error"), ...passed],
  ])
    assert.equal(
      wantsLighterReasoning(chosen, messages, tools, deepseek),
      true,
    );
  for (const failure of [
    "The tests failed (exit code 1).",
    "Ran on this computer in zsh, in /work.\nExit code 2.",
    "Structured verification (coding-guidance/1): NOT PASSED",
  ])
    assert.equal(
      wantsLighterReasoning(chosen, toolResult(failure), tools, deepseek),
      false,
      failure,
    );
  assert.equal(
    wantsLighterReasoning(
      { ...chosen, prompt: "Fix the security hole in the login form" },
      [],
      tools,
      deepseek,
    ),
    false,
  );
  // Not outside coding, and never for another provider's chosen model.
  assert.equal(
    wantsLighterReasoning(
      chosen,
      [],
      [{ name: "web.search_public" }],
      deepseek,
    ),
    false,
  );
  assert.equal(
    wantsLighterReasoning(chosen, [], tools, { profileId: "openrouter" }),
    false,
  );
  assert.equal(
    wantsLighterReasoning(
      { modelRoute: "auto", prompt: "Fix a typo in the heading" },
      [],
      tools,
      { profileId: "openrouter" },
    ),
    true,
  );
});

test("evaluateTaskAcceptanceCompletenessV1 catches backend-only edits when UI control was requested", () => {
  const missingUi = evaluateTaskAcceptanceCompletenessV1({
    changedPaths: ["packages/scheduler/src/dates.ts"],
    prompt:
      "Add an Actual Dates option to the Planner dialog and verify with tests.",
    verifiedChecks: ["tests"],
  });
  assert.equal(missingUi.readyToFinish, false);
  assert.ok(
    missingUi.missingIntegrationWarnings.some((w) => /non-UI files/iu.test(w)),
  );

  const uiWithoutBrowser = evaluateTaskAcceptanceCompletenessV1({
    changedPaths: [
      "packages/scheduler/src/dates.ts",
      "apps/desktop/src/renderer/PlannerDialog.tsx",
    ],
    prompt:
      "Add an Actual Dates option to the Planner dialog and verify with tests.",
    verifiedChecks: ["tests"],
  });
  assert.equal(uiWithoutBrowser.readyToFinish, false);
  assert.ok(
    uiWithoutBrowser.missingIntegrationWarnings.some((w) =>
      /browser\/E2E/iu.test(w),
    ),
  );

  const complete = evaluateTaskAcceptanceCompletenessV1({
    changedPaths: [
      "packages/scheduler/src/dates.ts",
      "apps/desktop/src/renderer/PlannerDialog.tsx",
      "apps/desktop/tests/e2e/planner.spec.ts",
    ],
    prompt:
      "Add an Actual Dates option to the Planner dialog and verify with tests.",
    verifiedChecks: ["tests", "e2e"],
  });
  assert.equal(complete.readyToFinish, true);
  assert.equal(complete.missingIntegrationWarnings.length, 0);
});

test("classifyCommandFailureV1 distinguishes key failure classes accurately", () => {
  assert.equal(
    classifyCommandFailureV1({
      command: "pnpm test:e2e",
      exitCode: 1,
      output: "Error: http://127.0.0.1:4173 is already used",
    }).classification,
    "browser_readiness",
  );
  assert.equal(
    classifyCommandFailureV1({
      command: "playwright test a.spec.ts",
      exitCode: 1,
      output:
        "TimeoutError: locator.click: Timeout 30000ms exceeded. waiting for getByTestId('nav-simulator')",
    }).classification,
    "incorrect_selector",
  );
  assert.equal(
    classifyCommandFailureV1({
      command: "pnpm typecheck",
      exitCode: 2,
      output:
        "src/app.ts(10,5): error TS2339: Property 'disabled' does not exist on type 'Element'.",
    }).classification,
    "type_error",
  );
  assert.equal(
    classifyCommandFailureV1({
      command: "pnpm test:e2e",
      exitCode: 124,
      output: "Command produced no output for 180 seconds",
      timedOut: true,
      timeoutReason: "idle",
    }).classification,
    "timeout",
  );
  assert.equal(
    classifyCommandFailureV1({
      command: "pnpm test",
      consecutiveSameFailures: 2,
      exitCode: 1,
      output:
        "FAIL tests/schema.test.ts\nAssertionError: Expected: 1 Received: 2",
    }).classification,
    "test_expectation_review",
  );
  assert.equal(
    classifyCommandFailureV1({
      command: "cat /private/secret",
      exitCode: 1,
      output: "EPERM: operation not permitted",
    }).classification,
    "permission_restriction",
  );
  assert.equal(
    classifyCommandFailureV1({
      command: "pnpm test",
      exitCode: 1,
      output: "Error: Cannot find module '@teyrin/contracts'",
    }).classification,
    "dependency_problem",
  );
});
