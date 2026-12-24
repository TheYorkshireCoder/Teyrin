import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAutomationRequest,
  buildAutomationTools,
  parseAutomationDays,
} from "../src/main/automation-tools.js";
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
