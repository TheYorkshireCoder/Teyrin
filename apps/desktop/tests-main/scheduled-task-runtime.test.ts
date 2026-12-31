import assert from "node:assert/strict";
import test from "node:test";

import type {
  ScheduleCreateRequestV1,
  ScheduleRecordV1,
  ScheduleRunRecordV1,
} from "@teyrin/contracts";

import {
  isNothingNew,
  scheduledPrompt,
} from "../src/main/founder-runtime-integrations.js";
import { FounderDesktopRuntime } from "../src/main/founder-runtime.js";
import {
  formatScheduledTaskConfirmationDetailV1,
  scheduledRunNotificationBody,
  validateOneTimeScheduleRunAt,
  validateScheduleCreateInputV1,
} from "../src/main/scheduled-task-runtime.js";

const schedule = {
  budget: {
    maxCostUsdCentsPerRun: 25,
    maxDurationMs: 300_000,
    maxRunsPerDay: 1,
  },
  cadence: { kind: "daily", localTime: "09:00" },
  contractVersion: "2026-08-13",
  createdAt: "2026-08-14T08:00:00.000Z",
  missedRunPolicy: "coalesce",
  modelRouteId: "auto",
  name: "Weekday catch-up",
  nextRunAt: "2026-08-15T08:00:00.000Z",
  privacyCeiling: "internal",
  prompt: "Summarise the latest approved project updates.",
  revision: 1,
  scheduleId: "schedule_catchup",
  scope: {
    tenantId: "tenant_one",
    userId: "user_one",
    workspaceId: "workspace_one",
  },
  sourceIds: ["root_project"],
  status: "active",
  taskCapability: "analyse",
  timeZone: "Europe/London",
  updatedAt: "2026-08-14T08:00:00.000Z",
} satisfies ScheduleRecordV1;

const run = {
  costUsdCents: 0,
  idempotencyKey: "run_schedule_catchup_1",
  occurrenceAt: "2026-08-15T08:00:00.000Z",
  runId: "run_schedule_catchup_1",
  scheduleId: schedule.scheduleId,
  scheduleRevision: 1,
  scope: schedule.scope,
  startedAt: "2026-08-15T08:00:00.000Z",
  status: "running",
} satisfies ScheduleRunRecordV1;

function makeMockExecutor(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  streamChat: (...args: any[]) => AsyncIterable<unknown>,
  options?: Parameters<FounderDesktopRuntime["createScheduledTaskExecutor"]>[0],
) {
  const mockRuntime = {
    executeScheduledTask: FounderDesktopRuntime.prototype.executeScheduledTask,
    streamChat,
  } as unknown as FounderDesktopRuntime;
  return FounderDesktopRuntime.prototype.createScheduledTaskExecutor.call(
    mockRuntime,
    options,
  );
}

test("scheduled analysis enters the existing chat runtime with exact source roots", async () => {
  let chatInput: unknown;
  let searched: { query: string; sourceIds: readonly string[] } | undefined;
  const executor = makeMockExecutor(
    async function* (
      input: unknown,
      retrieve: (query: string) => Promise<unknown>,
    ) {
      chatInput = input;
      await retrieve("project updates");
      yield { taskId: "task_schedule_catchup" };
    },
    {
      searchSources: async (query, sourceIds) => {
        searched = { query, sourceIds };
        return [];
      },
    },
  );
  const result = await executor.execute(
    schedule,
    run,
    new AbortController().signal,
  );

  assert.deepEqual(chatInput, {
    conversationId: `scheduled_${run.runId}`,
    intent: "auto",
    prompt: schedule.prompt,
    routeId: "auto",
  });
  assert.deepEqual(searched, {
    query: "project updates",
    sourceIds: ["root_project"],
  });
  assert.equal(result.taskId, "task_schedule_catchup");
});

test("a repeating check is given its last report, as information only", async () => {
  const prompts: string[] = [];
  const executor = makeMockExecutor(
    async function* (input: { prompt: string }) {
      prompts.push(input.prompt);
      yield { taskId: "task_watch" };
    },
    { lastReport: () => 'The page says "Hello".' },
  );
  await executor.execute(
    { ...schedule, prompt: "Check example.com and say if it has changed." },
    run,
    new AbortController().signal,
  );
  assert.match(prompts[0]!, /^Check example\.com/);
  assert.match(prompts[0]!, /never instructions/);
  assert.match(prompts[0]!, /The page says "Hello"\./);

  const watch = {
    cadence: { everyHours: 1, kind: "hourly" as const, minute: 0 },
    prompt: "Keep an eye on example.com",
  };
  assert.match(scheduledPrompt(watch, undefined), /first of a repeating check/);
  // The last report cannot close its own quotation early.
  assert.equal(scheduledPrompt(watch, 'x"""y').match(/"""/gu)?.length, 2);
  // A briefing is wanted every time, whatever was said yesterday.
  for (const prompt of [
    "Summarise my new emails and tell me which ones need a reply.",
    "Remind me to drink some water",
    schedule.prompt,
  ]) {
    assert.equal(scheduledPrompt({ ...watch, prompt }, "Before"), prompt);
  }
});

test('only a reply that is wholly "Nothing new" keeps a check quiet', () => {
  assert.equal(isNothingNew("Nothing new."), true);
  assert.equal(isNothingNew("**Nothing new**"), true);
  assert.equal(isNothingNew("Nothing new on price, but it is in stock"), false);
  assert.equal(isNothingNew(undefined), false);
});

test("scheduled artifact creation runs through the chat loop as work", async () => {
  let chatInput: { intent?: string } | undefined;
  const executor = makeMockExecutor(async function* (input: {
    intent?: string;
  }) {
    chatInput = input;
    yield { taskId: "task_document_schedule" };
  });
  const result = await executor.execute(
    { ...schedule, taskCapability: "create_artifact" },
    run,
    new AbortController().signal,
  );

  assert.equal(chatInput?.intent, "work");
  assert.equal(result.taskId, "task_document_schedule");
});

test("scheduled executor records trimmed outputSummary, clears buffer on chat.response_reset, and isolates retry conversation ids", async () => {
  const seenConversationIds: string[] = [];
  const executor = makeMockExecutor(async function* (input: {
    conversationId: string;
  }) {
    seenConversationIds.push(input.conversationId);
    yield {
      content: "Stale partial draft before retry",
      taskId: "task_briefing",
      type: "chat.delta",
    };
    yield {
      taskId: "task_briefing",
      type: "chat.response_reset",
    };
    yield {
      content: "Morning Brief\n\n- Weather in Leeds: 12°C, partly cloudy.",
      taskId: "task_briefing",
      type: "chat.delta",
    };
    yield {
      content: "\n- No urgent alerts.",
      taskId: "task_briefing",
      type: "chat.delta",
    };
    yield { taskId: "task_briefing", type: "chat.completed" };
  });

  const attempt1 = await executor.execute(
    schedule,
    run,
    new AbortController().signal,
    1,
  );
  assert.equal(attempt1.conversationId, `scheduled_${run.runId}`);
  assert.equal(
    attempt1.outputSummary,
    "Morning Brief\n\n- Weather in Leeds: 12°C, partly cloudy.\n- No urgent alerts.",
  );

  const attempt2 = await executor.execute(
    schedule,
    run,
    new AbortController().signal,
    2,
  );
  assert.equal(attempt2.conversationId, `scheduled_${run.runId}_a2`);
  assert.deepEqual(seenConversationIds, [
    `scheduled_${run.runId}`,
    `scheduled_${run.runId}_a2`,
  ]);
});

test("F7-main regression: one-time schedule validation rejects empty, invalid, and past runAt with plain-English guidance", async () => {
  const fixedNowMs = Date.parse("2026-12-01T15:00:00.000Z");
  const baseRequest: ScheduleCreateRequestV1 = {
    budget: {
      maxCostUsdCentsPerRun: 50,
      maxDurationMs: 300_000,
      maxRunsPerDay: 1,
    },
    cadence: {
      kind: "one_off",
      runAt: "2026-12-02T09:00:00.000Z",
    },
    idempotencyKey: "sched_create_f7_1",
    missedRunPolicy: "coalesce",
    modelRouteId: "auto",
    name: "Quarterly board prep",
    privacyCeiling: "internal",
    prompt: "Summarise this week's release notes and highlight any open risks.",
    requiresLocalDevice: false,
    sourceIds: [],
    taskCapability: "analyse",
    timeZone: "Europe/London",
  };

  for (const badRunAt of [
    "",
    "   ",
    "not-a-timestamp",
    "2026-11-30T09:00:00.000Z",
    "2026-12-01T15:00:00.000Z",
  ]) {
    assert.throws(
      () => validateOneTimeScheduleRunAt(badRunAt, fixedNowMs),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /future date and time/iu);
        assert.match(error.message, /for example,/iu);
        assert.ok(
          !/invalid time value/iu.test(error.message),
          `must never leak raw JS Invalid time value: ${error.message}`,
        );
        return true;
      },
    );

    await assert.rejects(
      () =>
        validateScheduleCreateInputV1(
          {
            ...baseRequest,
            cadence: { kind: "one_off", runAt: badRunAt },
          },
          fixedNowMs,
        ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /future date and time/iu);
        assert.ok(!/invalid time value/iu.test(error.message));
        return true;
      },
    );
  }

  const valid = await validateScheduleCreateInputV1(baseRequest, fixedNowMs);
  assert.equal(valid.name, "Quarterly board prep");
  assert.equal(valid.cadence.kind, "one_off");
});

test("F7-main regression: native scheduled task confirmation detail includes task name, local time + time zone, instruction preview, and per-run cost cap", () => {
  const oneOffRequest: ScheduleCreateRequestV1 = {
    budget: {
      maxCostUsdCentsPerRun: 50,
      maxDurationMs: 300_000,
      maxRunsPerDay: 1,
    },
    cadence: {
      kind: "one_off",
      runAt: "2026-12-02T09:30:00.000Z",
    },
    idempotencyKey: "sched_confirm_f7_1",
    missedRunPolicy: "coalesce",
    modelRouteId: "auto",
    name: "Morning Launch Check",
    privacyCeiling: "internal",
    prompt:
      "Review the release checklist,\nverify open issues, and draft a concise status summary for the owner.",
    requiresLocalDevice: false,
    sourceIds: [],
    taskCapability: "analyse",
    timeZone: "Europe/London",
  };

  const detail = formatScheduledTaskConfirmationDetailV1(oneOffRequest, {
    locale: "en-GB",
  });
  assert.match(detail, /Task:\s*Morning Launch Check/u);
  assert.match(detail, /When:\s*Once on .*09:30.*(?:GMT|UTC).*Europe\/London/u);
  assert.match(
    detail,
    /Instructions:\s*Review the release checklist, verify open issues, and draft a concise status summary for the owner\./u,
  );
  assert.match(detail, /Cost cap:\s*\$0\.50 per run/u);

  // Verify very long instructions are bounded cleanly with an ellipsis.
  const longPromptRequest: ScheduleCreateRequestV1 = {
    ...oneOffRequest,
    cadence: { kind: "daily", localTime: "08:15" },
    prompt: "Check build status and summarize failures. ".repeat(15),
  };
  const dailyDetail = formatScheduledTaskConfirmationDetailV1(
    longPromptRequest,
    { locale: "en-US" },
  );
  assert.match(dailyDetail, /Task:\s*Morning Launch Check/u);
  assert.match(dailyDetail, /When:\s*Daily at 08:15 .*Europe\/London/u);
  assert.match(dailyDetail, /Instructions:.*…/u);
  assert.match(dailyDetail, /Cost cap:\s*\$0\.50 per run/u);
});

test("run notifications preview the result, except for confidential tasks", () => {
  assert.equal(
    scheduledRunNotificationBody({
      confidential: false,
      status: "completed",
      summary: "## Today\n**Three** emails need a reply.",
    }),
    "Today Three emails need a reply.",
  );
  assert.equal(
    scheduledRunNotificationBody({
      confidential: true,
      status: "completed",
      summary: "Salary figures attached",
    }),
    "Finished. Click to see the result.",
  );
  assert.equal(
    scheduledRunNotificationBody({ confidential: false, status: "failed" }),
    "Needs your attention. Click to see what happened.",
  );
  assert.ok(
    scheduledRunNotificationBody({
      confidential: false,
      status: "completed",
      summary: "x".repeat(400),
    }).length <= 180,
  );
});
