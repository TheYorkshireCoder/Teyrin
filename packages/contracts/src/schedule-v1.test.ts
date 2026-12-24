import assert from "node:assert/strict";
import test from "node:test";

import {
  assertScheduleCreateRequestV1,
  assertSchedulePromptAllowedV1,
  assertScheduleRecordV1,
} from "./schedule-v1.js";

const base = {
  budget: {
    maxCostUsdCentsPerRun: 25,
    maxDurationMs: 300_000,
    maxRunsPerDay: 1,
  },
  cadence: { kind: "daily", localTime: "08:30" },
  idempotencyKey: "schedule_create_1",
  missedRunPolicy: "coalesce",
  modelRouteId: "auto",
  name: "Weekday catch-up",
  privacyCeiling: "internal",
  prompt: "Summarise approved workspace updates and create a briefing.",
  requiresLocalDevice: false,
  sourceIds: ["approved_source_1"],
  taskCapability: "create_artifact",
  timeZone: "Europe/London",
} as const;

test("schedule create accepts bounded read-only work and rejects scope spoofing", () => {
  assert.doesNotThrow(() => assertScheduleCreateRequestV1(base));
  assert.throws(
    () => assertScheduleCreateRequestV1({ ...base, tenantId: "spoofed" }),
    /must not contain tenantId/,
  );
  assert.throws(
    () => assertScheduleCreateRequestV1({ ...base, timeZone: "London-ish" }),
    /IANA zone/,
  );
});

test("schedule contract rejects external writes and privileged commands", () => {
  for (const prompt of [
    "Send an email with the report",
    "Upload and publish the document",
    "Delete the source file",
    "Click the website submit button",
    "Run a PowerShell command",
  ]) {
    assert.throws(
      () => assertSchedulePromptAllowedV1(prompt),
      /cannot perform external or privileged writes/,
    );
  }
});

test("stored schedules require canonical immutable scope and valid device lease", () => {
  const { idempotencyKey, requiresLocalDevice, ...stored } = base;
  assert.equal(idempotencyKey, "schedule_create_1");
  assert.equal(requiresLocalDevice, false);
  assert.doesNotThrow(() =>
    assertScheduleRecordV1({
      ...stored,
      contractVersion: "2026-08-13",
      createdAt: "2026-08-13T08:00:00.000Z",
      nextRunAt: "2026-08-14T07:30:00.000Z",
      revision: 1,
      scheduleId: "schedule_1",
      scope: {
        tenantId: "tenant_local",
        userId: "user_local",
        workspaceId: "workspace_local",
      },
      status: "active",
      updatedAt: "2026-08-13T08:00:00.000Z",
    }),
  );
});
