import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAutomationRequest,
  buildAutomationTools,
  parseAutomationDays,
} from "../src/main/automation-tools.js";
import { SCHEDULE_INTENT_RE } from "../src/main/founder-runtime-chat-tools.js";
import type {
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "../src/main/connector-tools.js";

const NOW = new Date("2026-12-03T10:00:00Z");

test("chat scheduling turns plain repeats into a schedule request", () => {
  assert.deepEqual(parseAutomationDays(["weekdays"]), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseAutomationDays(["Fri", "monday", 3]), [1, 3, 5]);
  assert.throws(() => parseAutomationDays(["someday"]), /not a day/);

  const weekly = buildAutomationRequest(
    {
      days: ["mon", "thu"],
      instructions: "Brief me on my inbox.",
      name: "Inbox brief",
      repeat: "weekly",
      time: "08:00",
    },
    { idempotencyKey: "schedule_chat_1", now: NOW, timeZone: "Europe/London" },
  );
  assert.deepEqual(weekly.request["cadence"], {
    daysOfWeek: [1, 4],
    kind: "weekly",
    localTime: "08:00",
  });
  assert.equal(weekly.request["missedRunPolicy"], "coalesce");
  assert.equal(weekly.request["taskCapability"], "analyse");
  assert.match(weekly.when, /Mon, Thu at 08:00 \(Europe\/London\)/);

  assert.throws(
    () =>
      buildAutomationRequest(
        { instructions: "x", name: "x", repeat: "daily", time: "25:00" },
        { idempotencyKey: "k", now: NOW, timeZone: "UTC" },
      ),
    /HH:MM/,
  );
  assert.throws(
    () =>
      buildAutomationRequest(
        {
          instructions: "x",
          name: "x",
          repeat: "once",
          runAt: "2020-01-01T09:00",
        },
        { idempotencyKey: "k", now: NOW, timeZone: "UTC" },
      ),
    /future/,
  );
});

test("Sunday is a day the scheduler accepts", () => {
  assert.deepEqual(parseAutomationDays(["sunday", 0]), [7]);
  assert.deepEqual(parseAutomationDays(["weekends"]), [6, 7]);
  assert.deepEqual(parseAutomationDays(["every day"]), [1, 2, 3, 4, 5, 6, 7]);
});

test("an always-on helper checks every hour, with the day's cost shown", () => {
  const build = (everyHours?: number) =>
    buildAutomationRequest(
      {
        ...(everyHours === undefined ? {} : { everyHours }),
        instructions: "Check example.com and say if it has changed.",
        name: "Page watch",
        repeat: "hourly",
      },
      { idempotencyKey: "k", now: NOW, timeZone: "UTC" },
    );
  const hourly = build();
  assert.deepEqual(hourly.request["cadence"], {
    everyHours: 1,
    kind: "hourly",
    minute: 0,
  });
  assert.deepEqual(hourly.request["budget"], {
    maxCostUsdCentsPerRun: 10,
    maxDurationMs: 300_000,
    maxRunsPerDay: 24,
  });
  assert.equal(hourly.costCap, "$0.10 per run, $2.40 a day at most");
  assert.match(hourly.when, /^Every hour/);
  assert.match(build(6).when, /^Every 6 hours/);
  assert.throws(() => build(5), /everyHours/);
});

test("asking for a watcher offers scheduling, and ordinary questions do not", () => {
  for (const prompt of [
    "Set up an always-on helper that checks example.com every hour and tells me if it changes",
    "Keep an eye on this page for me",
    "Let me know when the price drops",
    "Check my inbox every 3 hours",
    "Every Sunday, plan my meals",
  ]) {
    assert.match(prompt, SCHEDULE_INTENT_RE);
  }
  for (const prompt of [
    "Tell me if this sentence reads well",
    "What is the best 27 inch monitor?",
    "Let me know what you think of my poem",
  ]) {
    assert.doesNotMatch(prompt, SCHEDULE_INTENT_RE);
  }
});

test("a scheduled task is only created after the owner approves the card", async () => {
  const asked: ToolWriteRequestV1[] = [];
  const created: unknown[] = [];
  let approve = false;
  const gate: ToolWriteGateV1 = {
    async run(request, execute) {
      asked.push(request);
      if (!approve) return { status: "declined" };
      const result = await execute();
      return { message: result.message, status: "done" };
    },
  };
  const [tool] = buildAutomationTools({
    create: async (request) => {
      created.push(request);
      return {
        name: String(request["name"]),
        nextRunAt: "2026-12-04T08:00:00Z",
      };
    },
    gate,
    now: () => NOW,
    timeZone: "UTC",
  });
  assert.ok(tool);
  assert.equal(tool.effectClass, "write");
  const args = {
    instructions: "Summarise the week.",
    name: "Weekly review",
    repeat: "daily",
    time: "17:00",
  };
  const declined = await tool.execute(args, new AbortController().signal, {
    toolCallId: "call_1",
  } as never);
  assert.equal(declined.status, "error");
  assert.equal(created.length, 0);
  assert.equal(asked[0]?.kind, "automation.schedule");
  assert.ok(
    asked[0]?.fields.some(
      (field) => field.label === "Cost cap" && field.value === "$0.25 per run",
    ),
  );

  approve = true;
  const done = await tool.execute(args, new AbortController().signal, {
    toolCallId: "call_2",
  } as never);
  assert.equal(done.status, "success");
  assert.equal(created.length, 1);
  assert.match(String(done.content), /Scheduled "Weekly review"/);
});

test("a schedule made in chat says up front when it waits for the owner's plan", async () => {
  const seen: ToolWriteRequestV1[] = [];
  const run = async (blockedBy?: "claude_only" | "plan_not_allowed") => {
    const [tool] = buildAutomationTools({
      create: async () => ({ name: "Inbox brief" }),
      gate: {
        run: async (request, execute) => {
          seen.push(request);
          const { message } = await execute();
          return { message, status: "done" };
        },
      },
      now: () => NOW,
      timeZone: "Europe/London",
      blockedBy: async () => blockedBy,
    });
    assert.ok(tool);
    return tool.execute(
      {
        instructions: "Brief me.",
        name: "Inbox brief",
        repeat: "daily",
        time: "08:00",
      },
      new AbortController().signal,
      { toolCallId: "call_1" } as never,
    );
  };
  const waiting = await run("plan_not_allowed");
  assert.match(waiting.content, /press Allow my plan/u);
  assert.ok(seen[0]?.fields.some(({ label }) => label === "Before it can run"));
  const ready = await run();
  assert.doesNotMatch(ready.content, /cannot run yet/u);
  assert.ok(
    !seen[1]?.fields.some(({ label }) => label === "Before it can run"),
  );
  // Nothing to allow when the only model is a Claude plan.
  const claudeOnly = await run("claude_only");
  assert.match(claudeOnly.content, /never used in automations/u);
  assert.doesNotMatch(claudeOnly.content, /Allow my plan/u);
});
