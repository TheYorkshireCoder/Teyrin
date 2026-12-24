import assert from "node:assert/strict";
import test from "node:test";

import {
  CHAT_LOOP_V1_CONTRACT_VERSION,
  type ChatLoopEventV1,
} from "@teyrin/contracts";

import { createCodingCompletionStopHookV1 } from "./hooks.js";
import {
  CODING_EDIT_TOOL_NAMES_V1,
  classifyCodingToolCallV1,
  classifyShellCommandV1,
  createCodingVerificationStateV1,
  detectVerificationScopeV1,
  evaluateCodingVerificationStateV1,
  evaluateVerificationOutputV1,
  formatVerificationHandoverEvidenceV1,
  inferRequiredVerificationChecksV1,
  parseVerificationExecutionEvidenceV1,
  reduceCodingVerificationToolEventV1,
} from "./verification-reducer.js";

test("CODING_EDIT_TOOL_NAMES_V1 includes code.move and all edit tools", () => {
  for (const tool of [
    "code.edit",
    "code.replace",
    "code.write",
    "code.delete",
    "code.move",
    "code.patch",
    "code.apply_patch",
  ]) {
    assert.ok(CODING_EDIT_TOOL_NAMES_V1.includes(tool), tool);
    assert.equal(classifyCodingToolCallV1({ toolName: tool }).kind, "edit");
  }
});

test("non-verification shell probes never classify as verification checks", () => {
  for (const probe of [
    "git status",
    "git diff --stat",
    "git log -n 5 --oneline",
    "ls -la src/",
    "cat package.json",
    "rg 'tests' src/",
    "echo 'The tests passed.'",
    "pwd",
    "node --version",
    "pnpm --version",
  ]) {
    const classified = classifyCodingToolCallV1({
      argumentsValue: { command: probe },
      toolName: "code.run",
    });
    assert.equal(
      classified.kind,
      "non_verification_probe",
      `Expected probe for: ${probe}`,
    );
  }
});

test("mutating shell commands advance workspace revision and invalidate prior passes", () => {
  let state = createCodingVerificationStateV1({
    prompt: "Fix parser.ts and run tests.",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.edit",
  });
  assert.equal(state.workspaceRevision, 1);

  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm test" },
    output: "Exit code 0.\nTests 10 passed",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(
    evaluateCodingVerificationStateV1(state).hasPostEditVerification,
    true,
  );

  for (const mutatingCmd of [
    "mv src/a.ts src/b.ts",
    "sed -i 's/foo/bar/g' src/b.ts",
    "echo 'export const x = 1;' > src/c.ts",
    "rm src/c.ts",
  ]) {
    const beforeRev = state.workspaceRevision;
    state = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command: mutatingCmd },
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(
      state.workspaceRevision,
      beforeRev + 1,
      `Expected revision increment for: ${mutatingCmd}`,
    );
    assert.equal(
      evaluateCodingVerificationStateV1(state).hasPostEditVerification,
      false,
      `Expected prior pass invalidated for: ${mutatingCmd}`,
    );
    // Re-pass tests so the next mutating command starts from a verified state.
    state = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command: "pnpm test" },
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(
      evaluateCodingVerificationStateV1(state).hasPostEditVerification,
      true,
    );
  }
});

test("detectVerificationScopeV1 distinguishes full vs targeted checks with target details", () => {
  assert.deepEqual(detectVerificationScopeV1("pnpm test", "tests"), {
    kind: "full",
  });
  assert.deepEqual(detectVerificationScopeV1("vitest run", "tests"), {
    kind: "full",
  });
  assert.deepEqual(
    detectVerificationScopeV1("vitest run src/math.test.ts", "tests"),
    { kind: "targeted", target: "src/math.test.ts" },
  );
  assert.deepEqual(
    detectVerificationScopeV1('pnpm test -t "adds numbers"', "tests"),
    { kind: "targeted", target: "-t adds numbers" },
  );
  assert.deepEqual(
    detectVerificationScopeV1("npx mocha --grep login", "tests"),
    { kind: "targeted", target: "--grep login" },
  );
  assert.deepEqual(
    detectVerificationScopeV1(
      "pnpm --filter @teyrin/chat-runtime test",
      "tests",
    ),
    { kind: "targeted", target: "--filter @teyrin/chat-runtime" },
  );
  assert.deepEqual(detectVerificationScopeV1("eslint .", "lint"), {
    kind: "full",
  });
  assert.deepEqual(detectVerificationScopeV1("eslint src/app.ts", "lint"), {
    kind: "targeted",
    target: "src/app.ts",
  });
  assert.deepEqual(
    detectVerificationScopeV1("tsc -p tsconfig.json --noEmit", "typecheck"),
    { kind: "full" },
  );
});

test("PDF History 1: after edit, tests fail and lint passes (both requested) -> NOT verified", () => {
  const prompt = "Fix src/parser.ts and run tests and lint.";
  assert.deepEqual(inferRequiredVerificationChecksV1(prompt).requiredChecks, [
    "tests",
    "lint",
  ]);
  let state = createCodingVerificationStateV1({ prompt });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { path: "src/parser.ts" },
    status: "success",
    toolName: "code.replace",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm test" },
    output: "Exit code 1.\nTests 1 failed | 11 passed",
    status: "success",
    toolName: "code.run",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm lint" },
    output: "Exit code 0.\n0 problems",
    status: "success",
    toolName: "code.run",
  });

  const evaluation = evaluateCodingVerificationStateV1(state);
  assert.equal(evaluation.hasSuccessfulEdit, true);
  assert.equal(evaluation.hasUnresolvedFailure, true);
  assert.equal(evaluation.hasPostEditVerification, false);
  assert.deepEqual(evaluation.missingRequiredChecks, ["tests"]);
  assert.equal(evaluation.unresolvedFailures.length, 1);
  assert.equal(evaluation.unresolvedFailures[0]?.check, "tests");
});

test("PDF History 2: after edit, only lint passes (both tests and lint requested) -> NOT verified", () => {
  const prompt = "Fix src/parser.ts and run unit tests and eslint.";
  let state = createCodingVerificationStateV1({ prompt });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { path: "src/parser.ts" },
    status: "success",
    toolName: "code.edit",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm lint" },
    output: "Exit code 0.",
    status: "success",
    toolName: "code.run",
  });

  const evaluation = evaluateCodingVerificationStateV1(state);
  assert.equal(evaluation.hasSuccessfulEdit, true);
  assert.equal(evaluation.hasUnresolvedFailure, false);
  assert.equal(evaluation.hasPostEditVerification, false);
  assert.deepEqual(evaluation.missingRequiredChecks, ["tests"]);
});

test("PDF History 3: after edit, only git status succeeds (plain fix request) -> NOT verified", () => {
  const prompt = "Fix the off-by-one bug in src/pager.ts.";
  let state = createCodingVerificationStateV1({ prompt });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { path: "src/pager.ts" },
    status: "success",
    toolName: "code.replace",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "git status" },
    output: "Exit code 0.\nM src/pager.ts",
    status: "success",
    toolName: "code.run",
  });

  const evaluation = evaluateCodingVerificationStateV1(state);
  assert.equal(evaluation.hasSuccessfulEdit, true);
  assert.equal(evaluation.hasPostEditVerification, false);
  assert.equal(evaluation.passedChecksAtCurrentRevision.length, 0);
});

test("PDF History 4: rename via code.move + unit tests pass -> verified", () => {
  const prompt = "Rename src/old.ts to src/new.ts and run unit tests.";
  let state = createCodingVerificationStateV1({ prompt });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { from: "src/old.ts", to: "src/new.ts" },
    output: "Moved src/old.ts -> src/new.ts",
    status: "success",
    toolName: "code.move",
  });
  assert.equal(state.workspaceRevision, 1);
  assert.equal(state.successfulEditCount, 1);

  state = reduceCodingVerificationToolEventV1(state, {
    output: "The tests passed.\n$ pnpm test",
    status: "success",
    toolName: "code.test",
  });

  const evaluation = evaluateCodingVerificationStateV1(state);
  assert.equal(evaluation.hasSuccessfulEdit, true);
  assert.equal(evaluation.hasUnresolvedFailure, false);
  assert.equal(evaluation.hasPostEditVerification, true);
  assert.deepEqual(evaluation.missingRequiredChecks, []);
});

test("targeted pass can NEVER clear a broader full failure of the same check identity", () => {
  const prompt = "Fix src/math.ts and verify tests pass.";
  let state = createCodingVerificationStateV1({ prompt });
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.replace",
  });

  // Full test suite fails at rev 1
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "vitest run" },
    output: "Exit code 1.\nFAIL src/other.test.ts",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(
    evaluateCodingVerificationStateV1(state).hasPostEditVerification,
    false,
  );

  // Targeted single-file test passes at rev 1 -> CANNOT clear full failure
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "vitest run src/math.test.ts" },
    output: "Exit code 0.\nTests 4 passed",
    status: "success",
    toolName: "code.run",
  });
  let eval1 = evaluateCodingVerificationStateV1(state);
  assert.equal(eval1.hasUnresolvedFailure, true);
  assert.equal(eval1.hasPostEditVerification, false);

  // Targeted -t filter after a new edit (rev 2) -> STILL cannot clear prior full failure
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.replace",
  });
  assert.equal(state.workspaceRevision, 2);
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: 'vitest run -t "math"' },
    output: "Exit code 0.\nTests 4 passed",
    status: "success",
    toolName: "code.run",
  });
  eval1 = evaluateCodingVerificationStateV1(state);
  assert.equal(eval1.hasUnresolvedFailure, true);
  assert.equal(eval1.hasPostEditVerification, false);

  // Handover evidence carries forward the unresolved full failure cleanly
  const evidence = formatVerificationHandoverEvidenceV1(eval1);
  assert.ok(
    evidence.failedChecks.some((line) => line.includes("tests (full)")),
  );
  assert.ok(
    evidence.unresolvedRequirements.some((line) => line.includes("tests")),
  );

  // Only a fresh full pass at rev 2 clears the full failure
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "vitest run" },
    output: "Exit code 0.\nTests 20 passed",
    status: "success",
    toolName: "code.run",
  });
  const finalEval = evaluateCodingVerificationStateV1(state);
  assert.equal(finalEval.hasUnresolvedFailure, false);
  assert.equal(finalEval.hasPostEditVerification, true);
});

test("compound shell commands preserve ordering of probes, edits, and checks", () => {
  const actions = classifyShellCommandV1(
    "git status && pnpm lint && pnpm test",
  );
  assert.equal(actions.length, 3);
  assert.equal(actions[0]?.kind, "non_verification_probe");
  assert.equal(actions[1]?.kind, "verification");
  if (actions[1]?.kind === "verification") {
    assert.equal(actions[1].check, "lint");
  }
  assert.equal(actions[2]?.kind, "verification");
  if (actions[2]?.kind === "verification") {
    assert.equal(actions[2].check, "tests");
  }

  // Passing `pnpm lint && pnpm test` satisfies both required checks at once
  let state = createCodingVerificationStateV1({
    prompt: "Update app.ts and run lint and tests.",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.edit",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm lint && pnpm test" },
    output: "Exit code 0.\nAll green",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(
    evaluateCodingVerificationStateV1(state).hasPostEditVerification,
    true,
  );
});

test("detectVerificationScopeV1 classifies targeted vs full Playwright/E2E commands accurately", () => {
  const targetedCases: readonly {
    readonly cmd: string;
    readonly label: string;
  }[] = [
    {
      cmd: "pnpm test:e2e tests/e2e/p5-01-parity.spec.ts",
      label: "pnpm test:e2e single spec",
    },
    {
      cmd: "pnpm test:e2e -- tests/e2e/p5-01-parity.spec.ts",
      label: "pnpm test:e2e -- single spec",
    },
    {
      cmd: "npx playwright test e2e/ai-lab.spec.ts",
      label: "npx playwright test single spec",
    },
    {
      cmd: "npx playwright test tests/e2e/ai-lab.spec.ts:42",
      label: "playwright spec with line number",
    },
    {
      cmd: "npx playwright test tests/e2e/ai-lab",
      label: "playwright directory/path subset",
    },
    {
      cmd: "npx playwright test e2e/smoke",
      label: "playwright e2e/ path subset",
    },
    {
      cmd: "pnpm test:e2e ai-lab",
      label: "pnpm test:e2e substring filter",
    },
    {
      cmd: 'npx playwright test -g "parity"',
      label: "playwright -g filter",
    },
    {
      cmd: 'npx playwright test --grep "parity"',
      label: "playwright --grep filter",
    },
    {
      cmd: 'npx playwright test --grep-invert "slow"',
      label: "playwright --grep-invert filter",
    },
    {
      cmd: "npx playwright test --grep-invert=slow",
      label: "playwright --grep-invert= filter",
    },
    {
      cmd: 'pnpm test:e2e -t "parity"',
      label: "pnpm test:e2e -t filter",
    },
    {
      cmd: "npx playwright test --project chromium",
      label: "playwright --project subset",
    },
    {
      cmd: "npx playwright test --project=chromium",
      label: "playwright --project= subset",
    },
    {
      cmd: "pnpm --filter @teyrin/desktop test:e2e",
      label: "pnpm --filter test:e2e",
    },
  ];

  for (const { cmd, label } of targetedCases) {
    const classified = classifyCodingToolCallV1({
      argumentsValue: { command: cmd },
      toolName: "code.run",
    });
    assert.equal(classified.kind, "verification", label);
    if (classified.kind === "verification") {
      assert.equal(classified.check, "e2e", label);
      assert.equal(classified.scope.kind, "targeted", label);
    }
  }

  // `code.test` running a targeted Playwright command also classifies as e2e + targeted.
  const codeTestTargeted = classifyCodingToolCallV1({
    argumentsValue: { command: "npx playwright test --project=chromium" },
    toolName: "code.test",
  });
  assert.equal(codeTestTargeted.kind, "verification");
  if (codeTestTargeted.kind === "verification") {
    assert.equal(codeTestTargeted.check, "e2e");
    assert.equal(codeTestTargeted.scope.kind, "targeted");
  }

  for (const fullCmd of [
    "pnpm test:e2e",
    "pnpm run test:e2e",
    "npm run test:e2e",
    "npx playwright test",
    "pnpm exec playwright test",
    "npx playwright test --reporter=list --workers 2",
    "npx playwright test -c playwright.config.ts",
    "pnpm test:e2e -- --reporter=line",
  ]) {
    const classified = classifyCodingToolCallV1({
      argumentsValue: { command: fullCmd },
      toolName: "code.run",
    });
    assert.equal(classified.kind, "verification", fullCmd);
    if (classified.kind === "verification") {
      assert.equal(classified.check, "e2e", fullCmd);
      assert.deepEqual(classified.scope, { kind: "full" }, fullCmd);
    }
  }
});

test("inferRequiredVerificationChecksV1 requires full e2e by default unless prompt explicitly asks only for one spec file", () => {
  const fullPrompt = inferRequiredVerificationChecksV1(
    "Implement P5-01 and add tests/e2e/p5-01-parity.spec.ts. Verify everything passes with typecheck, lint, unit tests, build, and Playwright E2E tests.",
  );
  assert.ok(fullPrompt.requiredChecks.includes("e2e"));
  assert.ok(fullPrompt.requiredFullChecks.includes("e2e"));
  assert.ok(fullPrompt.requiredChecks.includes("tests"));
  assert.ok(fullPrompt.requiredChecks.includes("typecheck"));
  assert.ok(fullPrompt.requiredChecks.includes("lint"));
  assert.ok(fullPrompt.requiredChecks.includes("build"));

  for (const prompt of [
    "Fix modal focus and run E2E tests.",
    "Fix modal focus and run pnpm test:e2e.",
    "Fix modal focus and run browser tests.",
  ]) {
    const inferred = inferRequiredVerificationChecksV1(prompt);
    assert.deepEqual(inferred.requiredChecks, ["e2e"], prompt);
    assert.deepEqual(inferred.requiredFullChecks, ["e2e"], prompt);
  }

  for (const targetedOnlyPrompt of [
    "Fix AI Lab tab and run only tests/e2e/ai-lab.spec.ts.",
    "Fix AI Lab tab and only run pnpm test:e2e tests/e2e/ai-lab.spec.ts.",
    "Fix AI Lab tab and run e2e/ai-lab.spec.ts only.",
  ]) {
    const inferred = inferRequiredVerificationChecksV1(targetedOnlyPrompt);
    assert.ok(inferred.requiredChecks.includes("e2e"), targetedOnlyPrompt);
    assert.equal(
      inferred.requiredFullChecks.includes("e2e"),
      false,
      targetedOnlyPrompt,
    );
  }
});

test("createCodingCompletionStopHookV1 rejects targeted-only E2E runs and allows once full E2E suite passes", async () => {
  const prompt =
    "Implement parity checks and verify everything passes with typecheck, lint, unit tests, build, and Playwright E2E tests.";
  const budget = {
    completionTokens: 20,
    estimatedCostUsdCents: 1,
    modelRounds: 1,
    promptTokens: 80,
    reservedCostUsdCents: 1,
    resultBytes: 0,
    toolCalls: 1,
    totalTokens: 100,
    wallClockMs: 50,
  };
  const scope = { tenantId: "t1", userId: "u1", workspaceId: "w1" };
  let seq = 0;

  function makeToolEvents(
    id: string,
    toolName: string,
    args: Record<string, unknown>,
    output: string,
  ): readonly ChatLoopEventV1[] {
    const callSeq = ++seq;
    const resSeq = ++seq;
    return [
      {
        budget,
        contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
        conversationId: "conv_e2e_hook",
        eventHash: `h_${callSeq}`,
        id: `ev_${callSeq}`,
        occurredAt: "2026-12-15T18:00:00.000Z",
        payload: {
          completion: {
            content: [
              {
                argumentsJson: JSON.stringify(args),
                id,
                name: toolName,
                type: "tool_call",
              },
            ],
            id: `resp_${callSeq}`,
            role: "assistant",
            sourceTrust: "verified",
          },
          kind: "round.response_recorded",
          responseClassification: "internal",
          responseHash: `rh_${callSeq}`,
          usage: { completionTokens: 10, promptTokens: 20, totalTokens: 30 },
        },
        round: 1,
        runId: "run_e2e_hook",
        scope,
        sequence: callSeq,
        state: "tool_execution",
        taskId: "task_e2e_hook",
        type: "round.response_recorded",
      },
      {
        budget,
        contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
        conversationId: "conv_e2e_hook",
        eventHash: `h_${resSeq}`,
        id: `ev_${resSeq}`,
        occurredAt: "2026-12-15T18:00:01.000Z",
        payload: {
          durationMs: 10,
          kind: "tool.completed",
          result: {
            content: [
              {
                content: output,
                name: toolName,
                status: "success",
                toolCallId: id,
                truncated: false,
                type: "tool_result",
              },
            ],
            id: `msg_${resSeq}`,
            role: "tool",
            sourceTrust: "verified",
          },
          resultClassification: "internal",
          resultHash: `resh_${resSeq}`,
        },
        round: 1,
        runId: "run_e2e_hook",
        scope,
        sequence: resSeq,
        state: "tool_results_ready",
        taskId: "task_e2e_hook",
        type: "tool.completed",
      },
    ];
  }

  const events: ChatLoopEventV1[] = [
    ...makeToolEvents(
      "c_edit",
      "code.replace",
      { path: "src/app.ts" },
      "Updated src/app.ts",
    ),
    ...makeToolEvents(
      "c_tc",
      "code.run",
      { command: "pnpm typecheck" },
      "Exit code 0.",
    ),
    ...makeToolEvents(
      "c_lint",
      "code.run",
      { command: "pnpm lint" },
      "Exit code 0.",
    ),
    ...makeToolEvents(
      "c_unit",
      "code.run",
      { command: "pnpm test" },
      "Exit code 0.\nTests 20 passed",
    ),
    ...makeToolEvents(
      "c_build",
      "code.run",
      { command: "pnpm build" },
      "Exit code 0.",
    ),
    ...makeToolEvents(
      "c_e2e_targeted_1",
      "code.run",
      { command: "pnpm test:e2e tests/e2e/p5-01-parity.spec.ts" },
      "Exit code 0.\n3 passed",
    ),
    ...makeToolEvents(
      "c_e2e_targeted_2",
      "code.run",
      { command: "npx playwright test e2e/ai-lab.spec.ts" },
      "Exit code 0.\n2 passed",
    ),
  ];

  const hook = createCodingCompletionStopHookV1({
    getRunEvents: () => events,
    prompt,
  });
  const stopContext = {
    classification: "internal" as const,
    conversationId: "conv_e2e_hook",
    finalText: "All checks passed.",
    maxStopHookContinuations: 2,
    round: 3,
    runId: "run_e2e_hook",
    stopHookContinuations: 0,
    taskId: "task_e2e_hook",
    toolCalls: 7,
    usage: { completionTokens: 50, promptTokens: 200, totalTokens: 250 },
  };

  // Targeted-only E2E runs MUST NOT satisfy full E2E -> Continue!
  const targetedDecision = await hook(stopContext);
  assert.ok(targetedDecision);
  assert.equal(targetedDecision.action, "continue");
  if (targetedDecision.action === "continue") {
    assert.equal(targetedDecision.verificationStatus, "needs_verification");
    assert.match(targetedDecision.reason, /full unfiltered E2E suite/i);
    assert.match(targetedDecision.reason, /pnpm test:e2e/i);
  }

  // Once the full unfiltered E2E suite runs and passes -> Allow!
  events.push(
    ...makeToolEvents(
      "c_e2e_full",
      "code.run",
      { command: "pnpm test:e2e" },
      "Exit code 0.\n25 passed",
    ),
  );
  const fullDecision = await hook(stopContext);
  assert.deepEqual(fullDecision, { action: "allow" });
});

test("IR-414-01 negative: discovery, help, partial --only-changed=main, compound ||/;/&, piped, zero-test, skipped, and empty runs never satisfy verification", () => {
  const discoveryCommands = [
    "pnpm exec playwright test --list",
    "pnpm exec playwright test --help",
    "pnpm exec playwright test --only-changed=main",
    "pnpm exec playwright test --only-changed",
    "pnpm exec playwright test --grep hello",
    "pytest --collect-only",
    "vitest list",
    "jest --listTests",
    "cargo test -- --list",
    "go test -list .",
    "pnpm test --dry-run",
    "! pnpm test",
    "playwright help",
  ];

  for (const cmd of discoveryCommands) {
    const prompt = "Edit app.ts and run unit tests and Playwright E2E tests.";
    let state = createCodingVerificationStateV1({ prompt });
    state = reduceCodingVerificationToolEventV1(state, {
      status: "success",
      toolName: "code.edit",
    });
    state = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command: cmd },
      output: "Exit code: 0\nListing tests:\n  e2e/app.spec.ts",
      status: "success",
      toolName: "code.run",
    });
    const ev = evaluateCodingVerificationStateV1(state, { prompt });
    assert.equal(
      ev.hasPostEditVerification,
      false,
      `Command "${cmd}" must NOT verify`,
    );
    assert.ok(
      ev.missingRequiredChecks.length > 0,
      `Command "${cmd}" must leave required checks missing`,
    );
  }

  // Compound commands using ||, ;, &, or un-pipefail'ed pipes must never credit checks
  for (const compoundCmd of [
    "pnpm test || pnpm lint",
    "pnpm test || true",
    "pnpm test; pnpm lint",
    "pnpm lint && pnpm test || echo ok",
    "pnpm test & pnpm lint",
    "pnpm test | head -n 5",
  ]) {
    const prompt = "Edit app.ts and run tests and lint.";
    let state = createCodingVerificationStateV1({ prompt });
    state = reduceCodingVerificationToolEventV1(state, {
      status: "success",
      toolName: "code.edit",
    });
    state = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command: compoundCmd },
      output: "Exit code: 0",
      status: "success",
      toolName: "code.run",
    });
    const ev = evaluateCodingVerificationStateV1(state, { prompt });
    assert.equal(
      ev.hasPostEditVerification,
      false,
      `Compound "${compoundCmd}" must NOT satisfy verification`,
    );
    assert.ok(
      ev.ambiguousChecksAtCurrentRevision.length > 0,
      `Compound "${compoundCmd}" must record ambiguous check(s)`,
    );
  }

  // Zero-test, skipped-only, discovery output, and empty test outputs must fail
  for (const badOutput of [
    "Exit code 0.\n0 passed",
    "Exit code 0.\nTests 0 passed",
    "Exit code 0.\nNo tests found",
    "Exit code 0.\ncollected 0 items",
    "Exit code 0.\n# tests 0\n# pass 0",
    "Exit code 0.\ntest result: ok. 0 passed; 0 failed; 0 ignored",
    "Exit code 0.\n? pkg/foo [no test files]",
    "Exit code 0.\n0 passed, 8 skipped",
    "Exit code 0.\nVerification skipped",
    "Listing tests:\n  tests/a.spec.ts",
    "Usage: playwright test [options]",
    "",
  ]) {
    const prompt = "Edit app.ts and run unit tests.";
    let state = createCodingVerificationStateV1({ prompt });
    state = reduceCodingVerificationToolEventV1(state, {
      status: "success",
      toolName: "code.edit",
    });
    state = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command: "pnpm test" },
      output: badOutput,
      status: "success",
      toolName: "code.run",
    });
    const ev = evaluateCodingVerificationStateV1(state, { prompt });
    assert.equal(
      ev.hasPostEditVerification,
      false,
      `Output ${JSON.stringify(badOutput)} must NOT satisfy verification`,
    );
    assert.equal(
      ev.hasUnresolvedFailure,
      true,
      `Output ${JSON.stringify(badOutput)} must record unresolved failure`,
    );
  }
});

test("IR-414-01 positive: genuine unfiltered checks, fail-fast && chains, cd;check, and pipefail pass with structured evidence", () => {
  const prompt = "Edit app.ts, run lint, unit tests, and Playwright E2E tests.";
  let state = createCodingVerificationStateV1({ prompt });
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.edit",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm lint && pnpm test" },
    output: "Exit code 0.\nTests 14 passed",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(
    evaluateCodingVerificationStateV1(state, { prompt })
      .hasPostEditVerification,
    false,
  );

  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm test:e2e" },
    output: "Exit code: 0\n25 passed",
    status: "success",
    toolName: "code.run",
  });
  const ev = evaluateCodingVerificationStateV1(state, { prompt });
  assert.equal(ev.hasPostEditVerification, true);
  assert.deepEqual(ev.missingRequiredChecks, []);
  assert.deepEqual(ev.ambiguousChecksAtCurrentRevision, []);

  const e2ePass = ev.passedChecksAtCurrentRevision.find(
    (p) => p.check === "e2e",
  );
  assert.equal(e2ePass?.evidence?.executionEstablished, true);
  assert.equal(e2ePass?.evidence?.exitCode, 0);
  assert.equal(e2ePass?.evidence?.passedCount, 25);

  const evidence = parseVerificationExecutionEvidenceV1({
    check: "tests",
    command: "pnpm test",
    output: "Exit code 0.\nTests 14 passed",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(evidence.executionEstablished, true);
  assert.equal(evidence.passedCount, 14);

  // `cd app && pnpm test` and `set -o pipefail && pnpm test | head -n 5` with pass count verify cleanly
  for (const cmd of [
    "cd app && pnpm test",
    "cd app; pnpm test",
    "set -o pipefail && pnpm test | head -n 5",
  ]) {
    let s = createCodingVerificationStateV1({
      prompt: "Edit file and run tests.",
    });
    s = reduceCodingVerificationToolEventV1(s, {
      status: "success",
      toolName: "code.edit",
    });
    s = reduceCodingVerificationToolEventV1(s, {
      argumentsValue: { command: cmd },
      output: "Exit code 0.\nTests 5 passed",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(
      evaluateCodingVerificationStateV1(s, {
        prompt: "Edit file and run tests.",
      }).hasPostEditVerification,
      true,
      `Valid command "${cmd}" should pass verification`,
    );
  }
});

test("detectVerificationScopeV1 treats E2E shell redirections as full scope and keeps file filters targeted", () => {
  for (const fullCmd of [
    "corepack pnpm test:e2e 2>&1",
    "CI=true corepack pnpm test:e2e 2>&1",
    "npx playwright test 2>&1",
    "pnpm test:e2e 2>/dev/null",
    "pnpm test:e2e 2> /dev/null",
    "corepack pnpm test:e2e --pass-with-no-tests >/dev/null 2>&1",
  ]) {
    const classified = classifyShellCommandV1(fullCmd);
    const e2eAction = classified.find(
      (action) => action.kind === "verification" && action.check === "e2e",
    );
    assert.ok(e2eAction && e2eAction.kind === "verification", fullCmd);
    assert.deepEqual(
      e2eAction.scope,
      { kind: "full" },
      `Expected full scope for "${fullCmd}", got ${JSON.stringify(e2eAction.scope)}`,
    );
  }

  const targeted = classifyShellCommandV1(
    "pnpm test:e2e apps/desktop/tests/e2e/p6-06-packs-and-seminar.spec.ts 2>&1",
  );
  const targetedAction = targeted.find(
    (action) => action.kind === "verification" && action.check === "e2e",
  );
  assert.ok(targetedAction && targetedAction.kind === "verification");
  assert.deepEqual(targetedAction.scope, {
    kind: "targeted",
    target: "apps/desktop/tests/e2e/p6-06-packs-and-seminar.spec.ts",
  });
});

test("reduceCodingVerificationToolEventV1 ignores pre-execution invalid-argument errors so valid reruns clear cleanly", () => {
  const prompt =
    "Edit files and verify with typecheck, lint, test, build, and test:e2e.";
  let state = createCodingVerificationStateV1({ prompt });
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.edit",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm test:e2e", timeout_seconds: 601 },
    output:
      'The requested tool arguments are invalid: "timeout_seconds" must be at most 600. Nothing was run. Retry code.run with arguments that match its schema.',
    status: "error",
    toolName: "code.run",
  });
  assert.equal(state.unresolvedFailures.length, 0);

  for (const [command, output] of [
    ["corepack pnpm typecheck", "Exit code 0."],
    ["corepack pnpm lint", "Exit code 0."],
    ["corepack pnpm test", "Exit code 0.\nTests 50 passed"],
    ["corepack pnpm build", "Exit code 0."],
    ["corepack pnpm test:e2e 2>&1", "Exit code 0.\n68 passed"],
  ] as const) {
    state = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command, timeout_seconds: 600 },
      output,
      status: "success",
      toolName: "code.run",
    });
  }
  const ev = evaluateCodingVerificationStateV1(state, { prompt });
  assert.equal(ev.hasPostEditVerification, true);
  assert.equal(ev.hasUnresolvedFailure, false);
  assert.deepEqual(ev.missingRequiredChecks, []);
});

test("explicit code.test commands credit only the checks that actually ran", () => {
  const commandResult = (command: string) => {
    const initial = createCodingVerificationStateV1({
      requiredChecks: ["typecheck", "lint", "tests", "build", "e2e"],
    });
    const edited = reduceCodingVerificationToolEventV1(initial, {
      toolName: "code.replace",
      status: "success",
      output: "Edited app.ts",
    });
    return evaluateCodingVerificationStateV1(
      reduceCodingVerificationToolEventV1(edited, {
        toolName: "code.test",
        status: "success",
        argumentsValue: { command },
        output: "The tests passed. 48 passed",
      }),
    );
  };
  assert.deepEqual(
    commandResult("git status").passedChecksAtCurrentRevision,
    [],
  );
  assert.deepEqual(
    commandResult("pnpm lint").passedChecksAtCurrentRevision.map(
      (c) => c.check,
    ),
    ["lint"],
  );
  assert.equal(
    commandResult("pnpm test || pnpm lint").passedChecksAtCurrentRevision
      .length,
    0,
  );
  const full = commandResult(
    "pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm test:e2e",
  );
  assert.deepEqual(full.missingRequiredChecks, []);
  assert.equal(full.hasPostEditVerification, true);
});

test("git checkout, restore, switch, pull and global git flags invalidate prior passes", () => {
  const mutatingGitCommands = [
    "git checkout -- src/parser.ts",
    "git checkout HEAD -- src/parser.ts",
    "git checkout -q HEAD -- 'src/my parser.ts'",
    "git --no-pager checkout -- src/parser.ts",
    "git -C packages/core checkout HEAD -- src/parser.ts",
    "git checkout other-branch",
    "git restore src/parser.ts",
    "git -C . restore --worktree src/parser.ts",
    "git switch feature/next",
    "git pull --ff-only",
    "git reset --hard HEAD",
  ];

  for (const cmd of mutatingGitCommands) {
    let state = createCodingVerificationStateV1({
      prompt: "Fix parser.ts and run tests.",
    });
    state = reduceCodingVerificationToolEventV1(state, {
      status: "success",
      toolName: "code.edit",
    });
    state = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command: "pnpm test" },
      output: "Exit code 0.\nTests 10 passed",
      status: "success",
      toolName: "code.run",
    });
    const revBefore = state.workspaceRevision;
    assert.equal(
      evaluateCodingVerificationStateV1(state).hasPostEditVerification,
      true,
      `Setup pass failed for ${cmd}`,
    );

    const after = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command: cmd },
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(
      after.workspaceRevision,
      revBefore + 1,
      `Expected revision bump for: ${cmd}`,
    );
    assert.equal(
      evaluateCodingVerificationStateV1(after).hasPostEditVerification,
      false,
      `Expected pass invalidation for: ${cmd}`,
    );
  }
});

test("read-only git commands preserve valid passes and stop hook blocks unverified checkout", async () => {
  let state = createCodingVerificationStateV1({
    prompt: "Fix parser.ts and run tests.",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.edit",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm test" },
    output: "Exit code 0.\nTests 10 passed",
    status: "success",
    toolName: "code.run",
  });
  const revBefore = state.workspaceRevision;
  for (const readOnly of [
    "git status",
    "git diff -- src/parser.ts",
    "git --no-pager log -n 5 --oneline",
    "git show HEAD:src/parser.ts",
    "git restore --staged src/parser.ts",
  ]) {
    state = reduceCodingVerificationToolEventV1(state, {
      argumentsValue: { command: readOnly },
      output: "Exit code 0.",
      status: "success",
      toolName: "code.run",
    });
    assert.equal(
      state.workspaceRevision,
      revBefore,
      `Expected read-only git cmd to preserve revision: ${readOnly}`,
    );
    assert.equal(
      evaluateCodingVerificationStateV1(state).hasPostEditVerification,
      true,
    );
  }

  // Stop hook must block completion after git checkout HEAD -- src/parser.ts
  const budget = {
    completionTokens: 20,
    estimatedCostUsdCents: 1,
    modelRounds: 1,
    promptTokens: 80,
    reservedCostUsdCents: 1,
    resultBytes: 0,
    toolCalls: 1,
    totalTokens: 100,
    wallClockMs: 50,
  };
  const scope = { tenantId: "t1", userId: "u1", workspaceId: "w1" };
  let seq = 0;
  function makePair(
    id: string,
    toolName: string,
    args: Record<string, unknown>,
    output: string,
  ): readonly ChatLoopEventV1[] {
    const callSeq = ++seq;
    const resSeq = ++seq;
    return [
      {
        budget,
        contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
        conversationId: "conv-checkout",
        eventHash: `h_${callSeq}`,
        id: `ev_${callSeq}`,
        occurredAt: "2026-12-18T19:00:00.000Z",
        payload: {
          completion: {
            content: [
              {
                argumentsJson: JSON.stringify(args),
                id,
                name: toolName,
                type: "tool_call",
              },
            ],
            id: `resp_${callSeq}`,
            role: "assistant",
            sourceTrust: "verified",
          },
          kind: "round.response_recorded",
          responseClassification: "internal",
          responseHash: `rh_${callSeq}`,
          usage: { completionTokens: 10, promptTokens: 20, totalTokens: 30 },
        },
        round: 1,
        runId: "run-checkout",
        scope,
        sequence: callSeq,
        state: "tool_execution",
        taskId: "task-checkout",
        type: "round.response_recorded",
      },
      {
        budget,
        contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
        conversationId: "conv-checkout",
        eventHash: `h_${resSeq}`,
        id: `ev_${resSeq}`,
        occurredAt: "2026-12-18T19:00:01.000Z",
        payload: {
          durationMs: 10,
          kind: "tool.completed",
          result: {
            content: [
              {
                content: output,
                name: toolName,
                status: "success",
                toolCallId: id,
                truncated: false,
                type: "tool_result",
              },
            ],
            id: `msg_${resSeq}`,
            role: "tool",
            sourceTrust: "verified",
          },
          resultClassification: "internal",
          resultHash: `resh_${resSeq}`,
        },
        round: 1,
        runId: "run-checkout",
        scope,
        sequence: resSeq,
        state: "tool_results_ready",
        taskId: "task-checkout",
        type: "tool.completed",
      },
    ];
  }
  const events: ChatLoopEventV1[] = [
    ...makePair("c1", "code.edit", { path: "src/parser.ts" }, "Edited."),
    ...makePair(
      "c2",
      "code.run",
      { command: "pnpm test" },
      "Exit code 0.\nTests 10 passed",
    ),
    ...makePair(
      "c3",
      "code.run",
      { command: "git checkout HEAD -- src/parser.ts" },
      "Exit code 0.",
    ),
  ];
  const stopHook = createCodingCompletionStopHookV1({
    getRunEvents: () => events,
    prompt: "Fix parser.ts and run tests.",
  });
  const decision = stopHook({
    classification: "internal",
    conversationId: "conv-checkout",
    finalText: "Done, tests passed.",
    maxStopHookContinuations: 2,
    round: 3,
    runId: "run-checkout",
    stopHookContinuations: 0,
    taskId: "task-checkout",
    toolCalls: 3,
    usage: { completionTokens: 10, promptTokens: 20, totalTokens: 30 },
  });
  const resolved = await Promise.resolve(decision);
  assert.equal(resolved?.action, "continue");
});

test("failing compound shell command after a file edit invalidates prior pass", () => {
  let state = createCodingVerificationStateV1({
    prompt: "Fix parser.ts and run tests.",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.edit",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm test" },
    output: "Exit code 0.\nTests 10 passed",
    status: "success",
    toolName: "code.run",
  });
  const revBefore = state.workspaceRevision;
  const after = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "sed -i 's/a/b/g' src/parser.ts && exit 1" },
    output: "Exit code 1.",
    status: "error",
    toolName: "code.run",
  });
  assert.equal(after.workspaceRevision, revBefore + 1);
  assert.equal(
    evaluateCodingVerificationStateV1(after).hasPostEditVerification,
    false,
  );

  // Single failing mutating shell command conservatively invalidates too
  let state2 = createCodingVerificationStateV1({
    prompt: "Fix parser.ts and run tests.",
  });
  state2 = reduceCodingVerificationToolEventV1(state2, {
    status: "success",
    toolName: "code.edit",
  });
  state2 = reduceCodingVerificationToolEventV1(state2, {
    argumentsValue: { command: "pnpm test" },
    output: "Exit code 0.\nTests 10 passed",
    status: "success",
    toolName: "code.run",
  });
  const after2 = reduceCodingVerificationToolEventV1(state2, {
    argumentsValue: { command: "git checkout -- src/parser.ts" },
    output: "Exit code 1.\nfatal: partial failure",
    status: "error",
    toolName: "code.run",
  });
  assert.equal(after2.workspaceRevision, state2.workspaceRevision + 1);
  assert.equal(
    evaluateCodingVerificationStateV1(after2).hasPostEditVerification,
    false,
  );
});

test("proven no-op shell edit preserves verified revision when contentFingerprint matches", () => {
  let state = createCodingVerificationStateV1({
    prompt: "Fix parser.ts and run tests.",
  });
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    toolName: "code.edit",
    contentFingerprint: "sha256:aaa111",
  } as Parameters<typeof reduceCodingVerificationToolEventV1>[1]);
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "pnpm test" },
    output: "Exit code 0.\nTests 10 passed",
    status: "success",
    toolName: "code.run",
    contentFingerprint: "sha256:aaa111",
  } as Parameters<typeof reduceCodingVerificationToolEventV1>[1]);
  const revBefore = state.workspaceRevision;

  // Cleanup command that leaves identical content fingerprint -> preserve pass
  const afterNoOp = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { command: "rm -rf target" },
    output: "Exit code 0.",
    status: "success",
    toolName: "code.run",
    contentFingerprint: "sha256:aaa111",
  } as Parameters<typeof reduceCodingVerificationToolEventV1>[1]);
  assert.equal(afterNoOp.workspaceRevision, revBefore);
  assert.equal(
    evaluateCodingVerificationStateV1(afterNoOp).hasPostEditVerification,
    true,
  );

  // Changed content fingerprint -> MUST invalidate even on a read-only probe!
  const afterDrift = reduceCodingVerificationToolEventV1(afterNoOp, {
    argumentsValue: { command: "git status" },
    output: "Exit code 0.",
    status: "success",
    toolName: "code.run",
    contentFingerprint: "sha256:bbb222",
  } as Parameters<typeof reduceCodingVerificationToolEventV1>[1]);
  assert.equal(afterDrift.workspaceRevision, revBefore + 1);
  assert.equal(
    evaluateCodingVerificationStateV1(afterDrift).hasPostEditVerification,
    false,
  );
});

test("unwrapSubshellAndShellC does not swallow chained commands after quoted sh -c payload", () => {
  const chained = classifyShellCommandV1('sh -c "echo ok" && echo "bad"');
  assert.ok(!chained.some((action) => action.kind === "verification"));
  assert.ok(chained.length >= 2);
  const singleWrapped = classifyShellCommandV1('sh -c "pnpm test"');
  assert.ok(singleWrapped.some((action) => action.kind === "verification"));
});

test("code.verify never combines passing gates from different content fingerprints", () => {
  const prompt = "Fix value.js, run npm test and npm run lint.";
  let state = createCodingVerificationStateV1({ prompt });
  state = reduceCodingVerificationToolEventV1(state, {
    argumentsValue: { path: "value.js" },
    status: "success",
    toolName: "code.edit",
  });

  // Gate 1 (tests) passes on snapshot A.
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    structuredEvents: [
      {
        check: "tests",
        command: "npm test",
        elapsedMs: 10,
        executionId: "ver_1",
        exitCode: 0,
        fingerprintAfter: "sha256:snapA",
        fingerprintBefore: "sha256:snapA",
        fingerprintStatus: "available",
        gate: "unit",
        scope: { kind: "full" },
        status: "passed",
      },
    ],
    toolName: "code.verify",
  });
  assert.equal(state.passesAtCurrentRevision.length, 1);
  assert.equal(
    state.passesAtCurrentRevision[0]?.contentFingerprint,
    "sha256:snapA",
  );

  // Gate 2 (lint) passes on snapshot B (external edit occurred between checks).
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    structuredEvents: [
      {
        check: "lint",
        command: "npm run lint",
        elapsedMs: 10,
        executionId: "ver_2",
        exitCode: 0,
        fingerprintAfter: "sha256:snapB",
        fingerprintBefore: "sha256:snapB",
        fingerprintStatus: "available",
        gate: "lint",
        scope: { kind: "full" },
        status: "passed",
      },
    ],
    toolName: "code.verify",
  });

  const evalAfterSplit = evaluateCodingVerificationStateV1(state);
  assert.equal(evalAfterSplit.hasPostEditVerification, false);
  assert.deepEqual(evalAfterSplit.missingRequiredChecks, ["tests"]);
  assert.equal(evalAfterSplit.passedChecksAtCurrentRevision.length, 1);
  assert.equal(evalAfterSplit.passedChecksAtCurrentRevision[0]?.check, "lint");
  assert.equal(state.lastVerifiedContentFingerprint, "sha256:snapB");

  // Same snapshot inside a single batch (tests + lint both on snapC) passes cleanly.
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    structuredEvents: [
      {
        check: "tests",
        command: "npm test",
        elapsedMs: 10,
        executionId: "ver_3",
        exitCode: 0,
        fingerprintAfter: "sha256:snapC",
        fingerprintBefore: "sha256:snapC",
        fingerprintStatus: "available",
        gate: "unit",
        scope: { kind: "full" },
        status: "passed",
      },
      {
        check: "lint",
        command: "npm run lint",
        elapsedMs: 10,
        executionId: "ver_4",
        exitCode: 0,
        fingerprintAfter: "sha256:snapC",
        fingerprintBefore: "sha256:snapC",
        fingerprintStatus: "available",
        gate: "lint",
        scope: { kind: "full" },
        status: "passed",
      },
    ],
    toolName: "code.verify",
  });
  const evalAfterSame = evaluateCodingVerificationStateV1(state);
  assert.equal(evalAfterSame.hasPostEditVerification, true);
  assert.equal(state.lastVerifiedContentFingerprint, "sha256:snapC");

  // Edit occurring BETWEEN gates inside a single batch invalidates earlier gate!
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    structuredEvents: [
      {
        check: "tests",
        command: "npm test",
        elapsedMs: 10,
        executionId: "ver_5",
        exitCode: 0,
        fingerprintAfter: "sha256:snapD",
        fingerprintBefore: "sha256:snapD",
        fingerprintStatus: "available",
        gate: "unit",
        scope: { kind: "full" },
        status: "passed",
      },
      {
        check: "lint",
        command: "npm run lint",
        elapsedMs: 10,
        executionId: "ver_6",
        exitCode: 0,
        fingerprintAfter: "sha256:snapE",
        fingerprintBefore: "sha256:snapE",
        fingerprintStatus: "available",
        gate: "lint",
        scope: { kind: "full" },
        status: "passed",
      },
    ],
    toolName: "code.verify",
  });
  const evalBatchSplit = evaluateCodingVerificationStateV1(state);
  assert.equal(evalBatchSplit.hasPostEditVerification, false);
  assert.deepEqual(evalBatchSplit.missingRequiredChecks, ["tests"]);

  // Gate whose fingerprintBefore !== fingerprintAfter is rejected as stale.
  state = reduceCodingVerificationToolEventV1(state, {
    status: "success",
    structuredEvents: [
      {
        check: "tests",
        command: "npm test",
        elapsedMs: 10,
        executionId: "ver_7",
        exitCode: 0,
        fingerprintAfter: "sha256:snapF",
        fingerprintBefore: "sha256:snapE",
        fingerprintStatus: "available",
        gate: "unit",
        scope: { kind: "full" },
        status: "passed",
      },
    ],
    toolName: "code.verify",
  });
  assert.equal(
    evaluateCodingVerificationStateV1(state).hasPostEditVerification,
    false,
  );
  assert.equal(state.lastVerifiedContentFingerprint, undefined);
});

test("a passing test's name never counts as a failure, and real failures still do", () => {
  const judge = (output: string, tool = "code.verify") =>
    evaluateVerificationOutputV1(tool, "success", output, {
      check: "tests",
      command: "npm test",
    });
  const names = [
    "\u25b6 failure cases, TypeError and FAIL",
    "  \u2714 rejects an empty title with a TypeError (0.2ms)",
    "  \u2714 prints store errors to stderr with exit code 1 (0.3ms)",
    "  \u2713 shows 3 failed when tests 3 failed",
    "ok 4 - says no tests found, 0 tests ran",
  ];
  const summary =
    "\u2139 tests 4\n\u2139 pass 4\n\u2139 fail 0\n\u2139 skipped 0";
  const passed = judge([...names, summary].join("\n"));
  assert.equal(passed.passed, true, passed.failureReason ?? "");
  assert.equal(passed.evidence?.passedCount, 4);
  assert.equal(passed.evidence?.executionEstablished, true);
  assert.equal(
    judge(
      ["The tests passed.", "$ npm test", ...names, summary].join("\n"),
      "code.test",
    ).passed,
    true,
  );
  // Only names of passing tests: something did run, so this is not "empty".
  assert.equal(judge(names.join("\n")).passed, true);

  for (const failure of [
    "\u2716 saves the list\n  TypeError: cannot read 'id'",
    "FAIL src/todo.test.ts",
    "src/a.ts(1,2): error TS2322: wrong type",
    "Command exited with code 1",
    "Tests  1 failed | 3 passed",
  ])
    assert.equal(judge([...names, failure].join("\n")).passed, false, failure);
  // Node's normal report marks its totals with this symbol, not "#".
  assert.equal(
    judge("\u2139 tests 0\n\u2139 pass 0\n\u2139 fail 0").passed,
    false,
  );
});
