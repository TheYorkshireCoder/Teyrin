import assert from "node:assert/strict";
import test from "node:test";

import type { ChatLoopEventV1 } from "@teyrin/contracts";

import { asksForCommitV1, createCodingCompletionStopHookV1 } from "./hooks.js";

test("a request to commit is told apart from talk about commits", () => {
  for (const prompt of [
    "Add a comment to the main file, then commit it",
    "Fix the typo and commit",
    "Commit this please",
    "Rename the button. Commit when done.",
  ])
    assert.equal(asksForCommitV1(prompt), true, prompt);
  for (const prompt of [
    "Fix the typo but don't commit it",
    "Fix the typo, do not commit",
    "Fix it without committing, then commit nothing: never commit",
    "Fix the typo and check with me before you commit",
    "Improve the commit message helper",
    "Show what the last commit changed",
    "Fix the pre-commit hook",
  ])
    assert.equal(asksForCommitV1(prompt), false, prompt);
});

function run(
  calls: readonly {
    args?: object;
    name: string;
    output: string;
  }[],
): readonly ChatLoopEventV1[] {
  return calls.flatMap(({ args = {}, name, output }, index) => {
    const id = `call_${index}`;
    return [
      {
        occurredAt: "2026-12-31T10:00:00.000Z",
        payload: {
          completion: {
            content: [
              {
                argumentsJson: JSON.stringify(args),
                id,
                name,
                type: "tool_call",
              },
            ],
          },
          kind: "round.response_recorded",
        },
      },
      {
        occurredAt: "2026-12-31T10:00:01.000Z",
        payload: {
          kind: "tool.completed",
          result: {
            content: [
              {
                content: output,
                name,
                status: "success",
                toolCallId: id,
                type: "tool_result",
              },
            ],
          },
        },
      },
    ];
  }) as unknown as readonly ChatLoopEventV1[];
}

const edit = {
  args: { path: "src/a.ts" },
  name: "code.edit",
  output: "Wrote src/a.ts",
};
const failed = {
  args: { query: "all" },
  name: "code.test",
  output: "The tests failed (exit code 1).\nAssertionError: expected 1 to be 2",
};
const passed = {
  args: { query: "all" },
  name: "code.test",
  output: "The tests passed (exit code 0).\nℹ tests 4\nℹ pass 4\nℹ fail 0",
};
const commit = {
  args: { message: "Add a comment" },
  name: "git.commit",
  output: "Committed abc1234",
};

function decide(
  prompt: string,
  calls: Parameters<typeof run>[0],
  stopHookContinuations = 0,
) {
  const hook = createCodingCompletionStopHookV1({
    getRunEvents: () => run(calls),
    prompt,
  });
  return hook({
    finalText: "The comment is in place.",
    maxStopHookContinuations: 2,
    runId: "run_1",
    stopHookContinuations,
  } as never) as { action: string; reason?: string };
}

test("a commit that was asked for is not forgotten", () => {
  const asked = "Add a comment to src/a.ts, then commit it";
  const owed = decide(asked, [edit, passed]);
  assert.equal(owed.action, "continue");
  assert.match(owed.reason ?? "", /call git\.commit/u);
  assert.equal(decide(asked, [edit, passed, commit]).action, "allow");
  assert.equal(
    decide("Add a comment to src/a.ts", [edit, passed]).action,
    "allow",
  );
});

test("an old failure is reported, not fixed without asking", () => {
  const asked = "Add a comment to src/a.ts, then commit it";
  const first = decide(asked, [edit, failed]);
  assert.equal(first.action, "continue");
  assert.match(first.reason ?? "", /leave that code alone/u);
  assert.match(first.reason ?? "", /call git\.commit/u);
  // Once committed, it ends honestly unverified instead of editing further.
  assert.equal(decide(asked, [edit, failed, commit]).action, "incomplete");
});
