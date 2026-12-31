import {
  assertExplicitModelIdV1,
  assertModelRouteChoiceV1,
} from "./desktop-chat-v2.js";
import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertPositiveInteger,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const SCHEDULE_V1_CONTRACT_VERSION = "2026-08-13" as const;

export type ScheduledTaskCapabilityV1 =
  "analyse" | "create_artifact" | "read" | "search";
export type ScheduleStatusV1 = "active" | "deleted" | "paused";
export type ScheduleMissedRunPolicyV1 = "coalesce" | "run_on_resume" | "skip";
export type ScheduleRunStatusV1 =
  "cancelled" | "completed" | "failed" | "running" | "skipped";

export interface ScheduleOneOffCadenceV1 {
  readonly kind: "one_off";
  readonly runAt: string;
}

export interface ScheduleDailyCadenceV1 {
  readonly kind: "daily";
  readonly localTime: string;
}

export interface ScheduleWeeklyCadenceV1 {
  readonly daysOfWeek: readonly number[];
  readonly kind: "weekly";
  readonly localTime: string;
}

/** Through the day, on the hours that divide by `everyHours` (0, 3, 6…). */
export interface ScheduleHourlyCadenceV1 {
  readonly everyHours: number;
  readonly kind: "hourly";
  readonly minute: number;
}

export const SCHEDULE_HOURLY_STEPS_V1 = [1, 2, 3, 4, 6, 8, 12] as const;

export type ScheduleCadenceV1 =
  | ScheduleDailyCadenceV1
  | ScheduleHourlyCadenceV1
  | ScheduleOneOffCadenceV1
  | ScheduleWeeklyCadenceV1;

export interface ScheduleBudgetV1 {
  readonly maxCostUsdCentsPerRun: number;
  readonly maxDurationMs: number;
  readonly maxRunsPerDay: number;
}

export interface ScheduleSkillRefV1 {
  readonly skillId: string;
  readonly skillVersion: number;
}

export interface ScheduleCreateRequestV1 {
  readonly budget: ScheduleBudgetV1;
  readonly cadence: ScheduleCadenceV1;
  readonly idempotencyKey: string;
  readonly missedRunPolicy: ScheduleMissedRunPolicyV1;
  readonly modelId?: string;
  readonly modelRouteId: string;
  readonly name: string;
  readonly privacyCeiling: "confidential" | "internal" | "public";
  readonly prompt: string;
  readonly requiresLocalDevice: boolean;
  readonly skillRef?: ScheduleSkillRefV1;
  readonly sourceIds: readonly string[];
  readonly taskCapability: ScheduledTaskCapabilityV1;
  readonly timeZone: string;
}

export interface ScheduleDeviceBindingV1 {
  readonly deviceId: string;
  readonly leaseExpiresAt: string;
}

export interface ScheduleRecordV1 {
  readonly budget: ScheduleBudgetV1;
  readonly cadence: ScheduleCadenceV1;
  readonly contractVersion: typeof SCHEDULE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly deviceBinding?: ScheduleDeviceBindingV1;
  readonly missedRunPolicy: ScheduleMissedRunPolicyV1;
  readonly modelId?: string;
  readonly modelRouteId: string;
  readonly name: string;
  readonly nextRunAt?: string;
  readonly privacyCeiling: "confidential" | "internal" | "public";
  readonly prompt: string;
  readonly revision: number;
  readonly scheduleId: string;
  readonly scope: CanonicalScopeV2;
  readonly skillRef?: ScheduleSkillRefV1;
  readonly sourceIds: readonly string[];
  readonly status: ScheduleStatusV1;
  readonly taskCapability: ScheduledTaskCapabilityV1;
  readonly timeZone: string;
  readonly updatedAt: string;
}

export interface ScheduleMutationRequestV1 {
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly scheduleId: string;
}

export interface ScheduleRunRecordV1 {
  readonly completedAt?: string;
  readonly costUsdCents: number;
  readonly errorCode?: string;
  readonly idempotencyKey: string;
  readonly occurrenceAt: string;
  readonly runId: string;
  readonly scheduleId: string;
  readonly scheduleRevision: number;
  readonly scope: CanonicalScopeV2;
  readonly startedAt: string;
  readonly status: ScheduleRunStatusV1;
  readonly taskId?: string;
}

export function assertScheduleModelRouteIdV1(
  value: unknown,
  label = "Schedule model route",
): asserts value is string {
  assertModelRouteChoiceV1(value, label);
}

function assertScheduleSkillRefV1(
  value: unknown,
): asserts value is ScheduleSkillRefV1 {
  if (!isRecord(value)) {
    throw new TypeError("Schedule skill reference must be an object.");
  }
  assertExactKeys(
    value,
    ["skillId", "skillVersion"],
    "Schedule skill reference",
  );
  assertIdentifier(value.skillId, "Schedule skill id");
  assertPositiveInteger(value.skillVersion, "Schedule skill version");
}

export function assertScheduleCreateRequestV1(
  value: unknown,
): asserts value is ScheduleCreateRequestV1 {
  if (!isRecord(value)) throw new TypeError("Schedule request is required.");
  assertExactKeys(
    value,
    [
      "budget",
      "cadence",
      "idempotencyKey",
      "missedRunPolicy",
      "modelId",
      "modelRouteId",
      "name",
      "privacyCeiling",
      "prompt",
      "requiresLocalDevice",
      "skillRef",
      "sourceIds",
      "taskCapability",
      "timeZone",
    ],
    "Schedule request",
  );
  assertIdentifier(value.idempotencyKey, "Schedule idempotencyKey");
  assertScheduleModelRouteIdV1(value.modelRouteId, "Schedule model route");
  if (value.modelId !== undefined) {
    assertExplicitModelIdV1(value.modelId, "Schedule model identifier");
  }
  if (value.skillRef !== undefined) {
    assertScheduleSkillRefV1(value.skillRef);
  }
  assertBoundedText(value.name, "Schedule name", 80);
  assertBoundedText(value.prompt, "Schedule prompt", 8_000);
  assertSchedulePromptAllowedV1(value.prompt);
  assertScheduleBudgetV1(value.budget);
  assertScheduleCadenceV1(value.cadence);
  assertScheduleMissedRunPolicy(value.missedRunPolicy);
  assertScheduleTaskCapability(value.taskCapability);
  assertPrivacyCeiling(value.privacyCeiling);
  assertTimeZoneV1(value.timeZone);
  if (typeof value.requiresLocalDevice !== "boolean") {
    throw new TypeError("Schedule local-device requirement must be boolean.");
  }
  assertSourceIds(value.sourceIds);
}

export function assertScheduleRecordV1(
  value: unknown,
): asserts value is ScheduleRecordV1 {
  if (!isRecord(value)) throw new TypeError("Schedule record is required.");
  assertExactKeys(
    value,
    [
      "budget",
      "cadence",
      "contractVersion",
      "createdAt",
      "deviceBinding",
      "missedRunPolicy",
      "modelId",
      "modelRouteId",
      "name",
      "nextRunAt",
      "privacyCeiling",
      "prompt",
      "revision",
      "scheduleId",
      "scope",
      "skillRef",
      "sourceIds",
      "status",
      "taskCapability",
      "timeZone",
      "updatedAt",
    ],
    "Schedule record",
  );
  if (value.contractVersion !== SCHEDULE_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported schedule contract.");
  }
  assertCanonicalScopeV2(value.scope, "Schedule scope");
  assertIdentifier(value.scheduleId, "Schedule id");
  assertPositiveInteger(value.revision, "Schedule revision");
  assertTimestamp(value.createdAt, "Schedule createdAt");
  assertTimestamp(value.updatedAt, "Schedule updatedAt");
  if (value.nextRunAt !== undefined) {
    assertTimestamp(value.nextRunAt, "Schedule nextRunAt");
  }
  assertScheduleCreateRequestV1({
    budget: value.budget,
    cadence: value.cadence,
    idempotencyKey: "stored_schedule",
    missedRunPolicy: value.missedRunPolicy,
    ...(value.modelId !== undefined ? { modelId: value.modelId } : {}),
    modelRouteId: value.modelRouteId,
    name: value.name,
    privacyCeiling: value.privacyCeiling,
    prompt: value.prompt,
    requiresLocalDevice: value.deviceBinding !== undefined,
    ...(value.skillRef !== undefined ? { skillRef: value.skillRef } : {}),
    sourceIds: value.sourceIds,
    taskCapability: value.taskCapability,
    timeZone: value.timeZone,
  });
  if (!["active", "deleted", "paused"].includes(String(value.status))) {
    throw new TypeError("Schedule status is unsupported.");
  }
  if (value.deviceBinding !== undefined) {
    assertScheduleDeviceBinding(value.deviceBinding);
  }
}

export function assertScheduleMutationRequestV1(
  value: unknown,
): asserts value is ScheduleMutationRequestV1 {
  if (!isRecord(value)) throw new TypeError("Schedule mutation is required.");
  assertExactKeys(
    value,
    ["expectedRevision", "idempotencyKey", "scheduleId"],
    "Schedule mutation",
  );
  assertPositiveInteger(value.expectedRevision, "Schedule expected revision");
  assertIdentifier(value.idempotencyKey, "Schedule mutation idempotencyKey");
  assertIdentifier(value.scheduleId, "Schedule mutation id");
}

export function assertScheduleRunRecordV1(
  value: unknown,
): asserts value is ScheduleRunRecordV1 {
  if (!isRecord(value)) throw new TypeError("Schedule run is required.");
  assertExactKeys(
    value,
    [
      "completedAt",
      "costUsdCents",
      "errorCode",
      "idempotencyKey",
      "occurrenceAt",
      "runId",
      "scheduleId",
      "scheduleRevision",
      "scope",
      "startedAt",
      "status",
      "taskId",
    ],
    "Schedule run",
  );
  for (const key of ["idempotencyKey", "runId", "scheduleId"] as const) {
    assertIdentifier(value[key], `Schedule run ${key}`);
  }
  assertPositiveInteger(value.scheduleRevision, "Schedule run revision");
  assertCanonicalScopeV2(value.scope, "Schedule run scope");
  assertTimestamp(value.occurrenceAt, "Schedule run occurrenceAt");
  assertTimestamp(value.startedAt, "Schedule run startedAt");
  if (value.completedAt !== undefined) {
    assertTimestamp(value.completedAt, "Schedule run completedAt");
  }
  if (value.taskId !== undefined) assertIdentifier(value.taskId, "Task id");
  if (value.errorCode !== undefined) {
    assertIdentifier(value.errorCode, "Schedule run error code");
  }
  if (
    typeof value.costUsdCents !== "number" ||
    !Number.isSafeInteger(value.costUsdCents) ||
    value.costUsdCents < 0
  ) {
    throw new TypeError("Schedule run cost must be a non-negative integer.");
  }
  if (
    !["cancelled", "completed", "failed", "running", "skipped"].includes(
      String(value.status),
    )
  ) {
    throw new TypeError("Schedule run status is unsupported.");
  }
}

export function assertSchedulePromptAllowedV1(value: unknown): void {
  assertBoundedText(value, "Schedule prompt", 8_000);
  const prompt = String(value).toLowerCase();
  const prohibited = [
    /\b(send|forward|reply to)\b.{0,24}\b(email|message|mail)\b/,
    /\b(upload|publish|post)\b/,
    /\b(delete|remove)\b.{0,24}\b(file|email|message|record|account)\b/,
    /\b(click|submit|fill)\b.{0,24}\b(browser|website|form|button)\b/,
    /\b(run|execute|open)\b.{0,24}\b(shell|command|powershell|terminal)\b/,
    /\b(change|edit|update)\b.{0,24}\b(calendar|crm|database|website)\b/,
  ];
  if (prohibited.some((pattern) => pattern.test(prompt))) {
    throw new TypeError(
      "Scheduled Tasks Lite cannot perform external or privileged writes.",
    );
  }
}

export function assertTimeZoneV1(value: unknown): asserts value is string {
  assertNonEmptyString(value, "Schedule time zone");
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: String(value) }).format();
  } catch {
    throw new TypeError("Schedule time zone must be a supported IANA zone.");
  }
}

function assertScheduleCadenceV1(
  value: unknown,
): asserts value is ScheduleCadenceV1 {
  if (!isRecord(value)) throw new TypeError("Schedule cadence is required.");
  if (value.kind === "one_off") {
    assertExactKeys(value, ["kind", "runAt"], "One-off cadence");
    assertTimestamp(value.runAt, "One-off runAt");
    return;
  }
  if (value.kind === "daily") {
    assertExactKeys(value, ["kind", "localTime"], "Daily cadence");
    assertLocalTime(value.localTime);
    return;
  }
  if (value.kind === "hourly") {
    assertExactKeys(value, ["everyHours", "kind", "minute"], "Hourly cadence");
    if (
      !(SCHEDULE_HOURLY_STEPS_V1 as readonly unknown[]).includes(
        value.everyHours,
      )
    ) {
      throw new TypeError(
        "Hourly cadence must be every 1, 2, 3, 4, 6, 8 or 12 hours.",
      );
    }
    assertBoundedInteger(value.minute, "Hourly cadence minute", 0, 59);
    return;
  }
  if (value.kind === "weekly") {
    assertExactKeys(
      value,
      ["daysOfWeek", "kind", "localTime"],
      "Weekly cadence",
    );
    assertLocalTime(value.localTime);
    if (
      !Array.isArray(value.daysOfWeek) ||
      value.daysOfWeek.length < 1 ||
      value.daysOfWeek.length > 7 ||
      new Set(value.daysOfWeek).size !== value.daysOfWeek.length ||
      value.daysOfWeek.some(
        (day) => !Number.isSafeInteger(day) || day < 1 || day > 7,
      )
    ) {
      throw new TypeError("Weekly cadence days must be unique ISO weekdays.");
    }
    return;
  }
  throw new TypeError("Schedule cadence is unsupported.");
}

function assertScheduleBudgetV1(
  value: unknown,
): asserts value is ScheduleBudgetV1 {
  if (!isRecord(value)) throw new TypeError("Schedule budget is required.");
  assertExactKeys(
    value,
    ["maxCostUsdCentsPerRun", "maxDurationMs", "maxRunsPerDay"],
    "Schedule budget",
  );
  assertBoundedInteger(
    value.maxCostUsdCentsPerRun,
    "Schedule cost limit",
    0,
    100_000,
  );
  assertBoundedInteger(
    value.maxDurationMs,
    "Schedule duration limit",
    1_000,
    3_600_000,
  );
  assertBoundedInteger(value.maxRunsPerDay, "Schedule daily run limit", 1, 24);
}

function assertScheduleDeviceBinding(
  value: unknown,
): asserts value is ScheduleDeviceBindingV1 {
  if (!isRecord(value))
    throw new TypeError("Schedule device binding is invalid.");
  assertExactKeys(
    value,
    ["deviceId", "leaseExpiresAt"],
    "Schedule device binding",
  );
  assertIdentifier(value.deviceId, "Schedule device id");
  assertTimestamp(value.leaseExpiresAt, "Schedule device lease");
}

function assertScheduleMissedRunPolicy(value: unknown): void {
  if (!["coalesce", "run_on_resume", "skip"].includes(String(value))) {
    throw new TypeError("Schedule missed-run policy is unsupported.");
  }
}

function assertScheduleTaskCapability(value: unknown): void {
  if (
    !["analyse", "create_artifact", "read", "search"].includes(String(value))
  ) {
    throw new TypeError("Schedule task capability is not allowed.");
  }
}

function assertPrivacyCeiling(value: unknown): void {
  if (!["confidential", "internal", "public"].includes(String(value))) {
    throw new TypeError("Schedule privacy ceiling is unsupported.");
  }
}

function assertLocalTime(value: unknown): void {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new TypeError("Schedule local time must use HH:mm.");
  }
}

function assertSourceIds(value: unknown): void {
  if (
    !Array.isArray(value) ||
    value.length > 32 ||
    new Set(value).size !== value.length
  ) {
    throw new TypeError("Schedule source ids must be a unique bounded list.");
  }
  for (const sourceId of value)
    assertIdentifier(sourceId, "Schedule source id");
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
): void {
  assertNonEmptyString(value, label);
  if (String(value).trim().length > maximum || /\p{C}/u.test(String(value))) {
    throw new TypeError(`${label} exceeds the approved text boundary.`);
  }
}

function assertBoundedInteger(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): void {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new TypeError(`${label} is outside the approved range.`);
  }
}
