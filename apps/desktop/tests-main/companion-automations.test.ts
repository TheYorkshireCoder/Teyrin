import assert from "node:assert/strict";
import test from "node:test";

import type { ScheduleRecordV1 } from "@teyrin/contracts";

import {
  automationTiming,
  companionAutomation,
} from "../src/main/companion-automations.js";

const timeZone = "Europe/London";

test("the phone says when an automation runs in plain words", () => {
  const weekly = (daysOfWeek: readonly number[]) =>
    automationTiming({
      cadence: { daysOfWeek, kind: "weekly", localTime: "08:00" },
      timeZone,
    } as ScheduleRecordV1);
  assert.equal(weekly([1, 2, 3, 4, 5]), "Weekdays at 08:00");
  assert.equal(weekly([0, 6]), "Weekends at 08:00");
  assert.equal(weekly([1, 5]), "Mondays and Fridays at 08:00");
  assert.equal(weekly([1, 3, 5]), "Mon, Wed, Fri at 08:00");
  assert.equal(
    automationTiming({
      cadence: { kind: "one_off", runAt: "2026-12-24T09:30:00.000Z" },
      timeZone,
    } as ScheduleRecordV1),
    "Once, Thu 24 Dec at 09:30",
  );
  const hourly = (everyHours: number) =>
    automationTiming({
      cadence: { everyHours, kind: "hourly", minute: 0 },
      timeZone,
    } as ScheduleRecordV1);
  assert.equal(hourly(1), "Every hour");
  assert.equal(hourly(6), "Every 6 hours");
});

test("the phone is never sent what an automation is told to do", () => {
  const record = {
    cadence: { kind: "daily", localTime: "18:00" },
    name: "Evening round-up",
    nextRunAt: "2026-12-23T18:00:00.000Z",
    prompt: "Read my bank emails",
    scheduleId: "schedule_1",
    status: "paused",
    timeZone,
  } as unknown as ScheduleRecordV1;
  assert.deepEqual(companionAutomation(record), {
    enabled: false,
    name: "Evening round-up",
    scheduleId: "schedule_1",
    when: "Every day at 18:00",
  });
});
