import assert from "node:assert/strict";
import test from "node:test";

import {
  boundedToolResult,
  buildDeterministicRoundSummary,
  extractFailingAssertionSignatureV1,
  extractOwnerConstraintsV1,
  localTimeLine,
} from "./chat-loop-helpers.js";
import type { RoundTranscript } from "./chat-loop-types.js";

test("boundedToolResult runs in linear time on large multi-byte UTF-8 text and respects code-point boundaries", () => {
  const big = "é".repeat(250_000); // 500 KB UTF-8
  const started = performance.now();
  const out = boundedToolResult(big, 4_096);
  const elapsedMs = performance.now() - started;

  assert.equal(out.truncated, true);
  assert.ok(Buffer.byteLength(out.content, "utf8") <= 4_096);
  assert.ok(out.content.endsWith("…"));
  assert.ok(elapsedMs < 250, `Expected linear truncation, took ${elapsedMs}ms`);
});

test("buildDeterministicRoundSummary pins modified files, verification checks, and errors", () => {
  const rounds: RoundTranscript[] = [
    {
      budget: {
        completionTokens: 50,
        estimatedCostUsdCents: 0,
        modelRounds: 1,
        promptTokens: 100,
        reservedCostUsdCents: 0,
        resultBytes: 64,
        toolCalls: 2,
        totalTokens: 150,
      },
      round: 1,
      messages: [
        {
          classification: "internal",
          message: {
            content: [
              {
                argumentsJson: JSON.stringify({ path: "src/billing.ts" }),
                id: "tc1",
                name: "code.replace",
                type: "tool_call",
              },
              {
                argumentsJson: JSON.stringify({ command: "pnpm test" }),
                id: "tc2",
                name: "code.run",
                type: "tool_call",
              },
            ],
            id: "a1",
            role: "assistant",
            sourceTrust: "external",
          },
        },
        {
          classification: "internal",
          message: {
            content: [
              {
                content: "Assertion failed in billing.test.ts",
                name: "code.run",
                status: "error",
                toolCallId: "tc2",
                truncated: false,
                type: "tool_result",
              },
            ],
            id: "t1",
            role: "tool",
            sourceTrust: "external",
          },
        },
      ],
    },
  ];

  const summary = buildDeterministicRoundSummary(rounds);
  assert.match(summary, /Modified Files:/u);
  assert.match(summary, /src\/billing\.ts/u);
  assert.match(summary, /Verification & Checks:/u);
  assert.match(summary, /code\.run:pnpm test/u);
  assert.match(summary, /Errors & Blockers:/u);
  assert.match(summary, /Assertion failed in billing\.test\.ts/u);
  assert.match(summary, /Round Log:/u);
});

test("localTimeLine pinned to startedAtEpochMs stays byte-identical across midnight boundary", () => {
  const startedAtEpochMs = Date.UTC(2026, 11, 20, 23, 59, 50);
  const round1 = localTimeLine(new Date(startedAtEpochMs));
  // Simulated later clock after midnight must not change a prefix anchored to startedAtEpochMs.
  const round2 = localTimeLine(new Date(startedAtEpochMs));
  const afterMidnight = localTimeLine(new Date(startedAtEpochMs + 30_000));
  assert.equal(round1, round2);
  assert.notEqual(round1, afterMidnight);
});

test("buildDeterministicRoundSummary preserves owner goal, negative constraints, unresolved failures, and unchanged inspected files", () => {
  const prompt =
    "Fix discount rounding in cart.ts.\nDo not edit tests. Must not drop discountCents when no code is passed. Preserve existing GBP totals.";
  const constraints = extractOwnerConstraintsV1(prompt);
  assert.ok(constraints.some((c) => /Do not edit tests/iu.test(c)));
  assert.ok(constraints.some((c) => /Must not drop discountCents/iu.test(c)));
  assert.ok(constraints.some((c) => /Preserve existing GBP totals/iu.test(c)));

  const rounds: RoundTranscript[] = [
    {
      budget: {
        completionTokens: 40,
        estimatedCostUsdCents: 0,
        modelRounds: 1,
        promptTokens: 80,
        reservedCostUsdCents: 0,
        resultBytes: 64,
        toolCalls: 2,
        totalTokens: 120,
      },
      round: 1,
      messages: [
        {
          classification: "internal",
          message: {
            content: [
              {
                argumentsJson: JSON.stringify({ path: "src/types.ts" }),
                id: "tc_read_types",
                name: "code.read",
                type: "tool_call",
              },
              {
                argumentsJson: JSON.stringify({ path: "src/cart.ts" }),
                id: "tc_edit_cart",
                name: "code.replace",
                type: "tool_call",
              },
            ],
            id: "a_r1",
            role: "assistant",
            sourceTrust: "external",
          },
        },
      ],
    },
  ];

  const summary = buildDeterministicRoundSummary(rounds, undefined, {
    ownerPrompt: prompt,
    unresolvedFailures: ["test: AssertionError: expected 0 received undefined"],
  });
  assert.match(summary, /Owner Goal:\nFix discount rounding in cart\.ts\./u);
  assert.match(summary, /Preserved Constraints:/u);
  assert.match(summary, /Do not edit tests/u);
  assert.match(summary, /Must not drop discountCents/u);
  assert.match(summary, /Modified Files:\n- src\/cart\.ts/u);
  assert.match(summary, /Inspected \(Unchanged\):\n- src\/types\.ts/u);
  const inspectedSection =
    summary.split("Inspected (Unchanged):")[1]?.split("\n\n")[0] ?? "";
  assert.equal(inspectedSection.includes("src/cart.ts"), false);
  assert.match(
    summary,
    /Unresolved Verification Failures:\n- test: AssertionError: expected 0 received undefined/u,
  );
});

test("extractFailingAssertionSignatureV1 normalises timings and line numbers and distinguishes assertions", () => {
  const first = extractFailingAssertionSignatureV1(
    "code.run",
    "TAP version 13\nAssertionError: expected 80 to equal 72 at /tmp/run-aaa/cart.test.ts:12:4 (42ms)",
  );
  const second = extractFailingAssertionSignatureV1(
    "code.run",
    "TAP version 13\nAssertionError: expected 80 to equal 72 at /tmp/run-bbb/cart.test.ts:19:8 (118ms)",
  );
  const different = extractFailingAssertionSignatureV1(
    "code.run",
    "error TS2322: Type 'string' is not assignable to type 'number'.",
  );
  const clean = extractFailingAssertionSignatureV1(
    "code.run",
    "All 12 tests passed in 14ms.",
  );

  assert.ok(first);
  assert.ok(second);
  assert.ok(different);
  assert.equal(first.signature, second.signature);
  assert.notEqual(first.signature, different.signature);
  assert.equal(clean, undefined);
});
