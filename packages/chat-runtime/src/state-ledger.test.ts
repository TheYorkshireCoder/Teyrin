import assert from "node:assert/strict";
import test from "node:test";

import {
  extractStructuredStateLedgerV1,
  formatStructuredStateLedgerV1,
} from "./state-ledger.js";
import type { RoundTranscript } from "./chat-loop-types.js";

test("extractStructuredStateLedgerV1 preserves modified targets, negative memory, verified checks, and plan steps", () => {
  const rounds: Pick<RoundTranscript, "messages" | "round">[] = [
    {
      messages: [
        {
          classification: "internal",
          message: {
            content: [
              {
                argumentsJson: JSON.stringify({
                  steps: [
                    { status: "done", title: "Inspect auth middleware" },
                    { status: "in_progress", title: "Patch token parser" },
                  ],
                }),
                id: "call_plan",
                name: "plan.update",
                type: "tool_call",
              },
              {
                argumentsJson: JSON.stringify({ path: "src/auth/token.ts" }),
                id: "call_edit",
                name: "code.edit",
                type: "tool_call",
              },
              {
                argumentsJson: JSON.stringify({ command: "pnpm test auth" }),
                id: "call_test_fail",
                name: "code.test",
                type: "tool_call",
              },
            ],
            id: "assistant_1",
            role: "assistant",
            sourceTrust: "system",
          },
        },
        {
          classification: "internal",
          message: {
            content: [
              {
                content: "Edited src/auth/token.ts successfully.",
                name: "code.edit",
                status: "success",
                toolCallId: "call_edit",
                truncated: false,
                type: "tool_result",
              },
              {
                content:
                  "FAIL src/auth/token.test.ts: expected expiry in seconds, received ms",
                name: "code.test",
                status: "error",
                toolCallId: "call_test_fail",
                truncated: false,
                type: "tool_result",
              },
            ],
            id: "tool_1",
            role: "tool",
            sourceTrust: "external",
          },
        },
      ],
      round: 1,
    },
    {
      messages: [
        {
          classification: "internal",
          message: {
            content: [
              {
                argumentsJson: JSON.stringify({ command: "pnpm test auth" }),
                id: "call_test_pass",
                name: "code.test",
                type: "tool_call",
              },
            ],
            id: "assistant_2",
            role: "assistant",
            sourceTrust: "system",
          },
        },
        {
          classification: "internal",
          message: {
            content: [
              {
                content: "PASS src/auth/token.test.ts (14 tests passed)",
                name: "code.test",
                status: "success",
                toolCallId: "call_test_pass",
                truncated: false,
                type: "tool_result",
              },
            ],
            id: "tool_2",
            role: "tool",
            sourceTrust: "external",
          },
        },
      ],
      round: 2,
    },
  ];

  const ledger = extractStructuredStateLedgerV1(rounds);
  assert.equal(ledger.version, 1);
  assert.equal(ledger.throughRound, 2);
  assert.deepEqual(ledger.modifiedTargets, ["src/auth/token.ts"]);
  assert.equal(ledger.rejectedHypotheses.length, 1);
  assert.match(ledger.rejectedHypotheses[0]!.attempt, /code\.test/);
  assert.match(
    ledger.rejectedHypotheses[0]!.reason,
    /expected expiry in seconds/,
  );
  assert.equal(ledger.verifiedChecks.length, 1);
  assert.match(ledger.verifiedChecks[0]!, /pnpm test auth/);
  assert.equal(ledger.activePlanSteps.length, 2);
  assert.equal(ledger.activePlanSteps[1]!.title, "Patch token parser");

  const formatted = formatStructuredStateLedgerV1(ledger);
  assert.match(formatted, /Structured State Ledger/);
  assert.match(formatted, /src\/auth\/token\.ts/);
  assert.match(formatted, /rejected_hypotheses/);
  assert.match(formatted, /Patch token parser/);
});

test("formatStructuredStateLedgerV1 returns empty string when nothing structured occurred", () => {
  const ledger = extractStructuredStateLedgerV1([]);
  assert.equal(formatStructuredStateLedgerV1(ledger), "");
});

test("extractStructuredStateLedgerV1 ignores failed edits and git status probes, tracks code.write, and invalidates stale checks after edits", () => {
  const ledger = extractStructuredStateLedgerV1([
    {
      messages: [
        {
          classification: "internal",
          message: {
            content: [
              {
                argumentsJson: JSON.stringify({ path: "failed.ts" }),
                id: "c1",
                name: "code.edit",
                type: "tool_call",
              },
              {
                argumentsJson: JSON.stringify({ command: "pnpm test" }),
                id: "c2",
                name: "code.test",
                type: "tool_call",
              },
              {
                argumentsJson: JSON.stringify({ path: "saved.ts" }),
                id: "c3",
                name: "code.write",
                type: "tool_call",
              },
              {
                argumentsJson: JSON.stringify({ command: "git status" }),
                id: "c4",
                name: "code.run",
                type: "tool_call",
              },
            ],
            id: "a1",
            role: "assistant",
            sourceTrust: "system",
          },
        },
        {
          classification: "internal",
          message: {
            content: [
              {
                content: "Edit failed",
                name: "code.edit",
                status: "error",
                toolCallId: "c1",
                truncated: false,
                type: "tool_result",
              },
              {
                content: "All tests passed",
                name: "code.test",
                status: "success",
                toolCallId: "c2",
                truncated: false,
                type: "tool_result",
              },
              {
                content: "Wrote saved.ts",
                name: "code.write",
                status: "success",
                toolCallId: "c3",
                truncated: false,
                type: "tool_result",
              },
              {
                content: "On branch main",
                name: "code.run",
                status: "success",
                toolCallId: "c4",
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
      round: 1,
    },
  ]);

  assert.deepEqual(ledger.modifiedTargets, ["saved.ts"]);
  assert.deepEqual(ledger.verifiedChecks, []);
  assert.equal(ledger.rejectedHypotheses.length, 1);
  assert.match(ledger.rejectedHypotheses[0]!.attempt, /failed\.ts/u);
});
