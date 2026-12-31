import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ScheduleCreateRequestV1 } from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";

import {
  ScheduledTaskError,
  ScheduledTasksEngineV1,
  ScheduledTasksRepositoryV1,
  classifyScheduledTaskError,
  nextScheduleOccurrence,
  redactSensitiveText,
  type ScheduledTaskExecutorV1,
} from "./index.js";

const scope = {
  tenantId: "tenant_local",
  userId: "user_local",
  workspaceId: "workspace_local",
} as const;

test("redactSensitiveText removes GitHub, HuggingFace, and JWT tokens", () => {
  const githubPat = ["github", "pat", "a".repeat(24)].join("_");
  const huggingFaceToken = ["hf", "b".repeat(24)].join("_");
  const jwt = ["ey" + "Jheader0123", "ey" + "Jpayload456", "sig78901234"].join(
    ".",
  );
  const input = `gh=${githubPat} hf=${huggingFaceToken} jwt=${jwt}`;
  const redacted = redactSensitiveText(input);
  assert.ok(!redacted.includes(githubPat));
  assert.ok(!redacted.includes(huggingFaceToken));
  assert.ok(!redacted.includes(jwt));
  assert.equal(redacted, "gh=[redacted] hf=[redacted] jwt=[redacted]");
  assert.equal(
    redactSensitiveText("ordinary text passes through unchanged"),
    "ordinary text passes through unchanged",
  );
});

const baseRequest: ScheduleCreateRequestV1 = {
  budget: {
    maxCostUsdCentsPerRun: 50,
    maxDurationMs: 60_000,
    maxRunsPerDay: 1,
  },
  cadence: { kind: "daily", localTime: "09:00" },
  idempotencyKey: "schedule_create_1",
  missedRunPolicy: "coalesce",
  modelRouteId: "auto",
  name: "Daily catch-up",
  privacyCeiling: "internal",
  prompt: "Summarise approved updates.",
  requiresLocalDevice: false,
  sourceIds: [],
  taskCapability: "analyse",
  timeZone: "Europe/London",
};

function fixture(now: Date) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-scheduler-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: randomBytes(32),
        keyId: "scheduler_test_key",
      }),
    },
    profileId: "scheduler_test",
  });
  let current = now;
  const clock = () => new Date(current);
  return {
    clock,
    close: () => {
      store.close();
      rmSync(directory, { force: true, recursive: true });
    },
    repository: new ScheduledTasksRepositoryV1(store, scope, clock),
    store,
    setNow: (next: Date) => {
      current = next;
    },
  };
}

test("IANA recurrence handles London spring gaps and autumn duplicates deterministically", () => {
  assert.equal(
    nextScheduleOccurrence(
      { kind: "daily", localTime: "01:30" },
      "Europe/London",
      new Date("2026-03-28T23:00:00.000Z"),
    )?.toISOString(),
    "2026-03-29T01:00:00.000Z",
  );
  assert.equal(
    nextScheduleOccurrence(
      { kind: "daily", localTime: "01:30" },
      "Europe/London",
      new Date("2026-10-24T23:00:00.000Z"),
    )?.toISOString(),
    "2026-10-25T00:30:00.000Z",
  );
});

test("hourly recurrence keeps to its hours through clock changes", () => {
  const next = (everyHours: number, after: string, zone = "Europe/London") =>
    nextScheduleOccurrence(
      { everyHours, kind: "hourly", minute: 0 },
      zone,
      new Date(after),
    )?.toISOString();
  assert.equal(next(1, "2026-12-31T10:00:00.000Z"), "2026-12-31T11:00:00.000Z");
  assert.equal(next(6, "2026-12-31T12:30:00.000Z"), "2026-12-31T18:00:00.000Z");
  // 01:00 is skipped in London on this night.
  assert.equal(next(1, "2026-03-29T00:30:00.000Z"), "2026-03-29T01:00:00.000Z");
  assert.equal(
    next(12, "2026-03-28T12:00:00.000Z"),
    "2026-03-29T00:00:00.000Z",
  );
  // India is half an hour out, so its hours start at half past in UTC.
  assert.equal(
    next(1, "2026-12-31T10:00:00.000Z", "Asia/Kolkata"),
    "2026-12-31T10:30:00.000Z",
  );
});

test("an hourly check runs once after months switched off, then carries on", async () => {
  const state = fixture(new Date("2026-08-17T06:10:00.000Z"));
  const calls: string[] = [];
  const engine = new ScheduledTasksEngineV1({
    executionContext: () => ({ deviceId: "device_a", online: true }),
    executor: {
      execute: async (_schedule, run) => {
        calls.push(run.occurrenceAt);
        return { costUsdCents: 1, taskId: `task_${calls.length}` };
      },
    },
    now: state.clock,
    repository: state.repository,
  });
  try {
    state.repository.create({
      ...baseRequest,
      budget: { ...baseRequest.budget, maxRunsPerDay: 24 },
      cadence: { everyHours: 1, kind: "hourly", minute: 0 },
    });
    state.setNow(new Date("2026-11-17T09:05:00.000Z"));
    await engine.tick();
    state.setNow(new Date("2026-11-17T10:00:30.000Z"));
    await engine.tick();
    assert.deepEqual(calls, [
      "2026-11-17T09:00:00.000Z",
      "2026-11-17T10:00:00.000Z",
    ]);
  } finally {
    state.close();
  }
});

test("weekday schedule runs five days without duplicate restart enqueue", async () => {
  const state = fixture(new Date("2026-08-17T06:00:00.000Z"));
  const calls: string[] = [];
  const executor: ScheduledTaskExecutorV1 = {
    execute: async (_schedule, run) => {
      calls.push(run.occurrenceAt);
      return { costUsdCents: 1, taskId: `task_${calls.length}` };
    },
  };
  try {
    state.repository.create({
      ...baseRequest,
      budget: { ...baseRequest.budget, maxRunsPerDay: 2 },
      cadence: {
        daysOfWeek: [1, 2, 3, 4, 5],
        kind: "weekly",
        localTime: "09:00",
      },
    });
    for (let day = 17; day <= 21; day += 1) {
      state.setNow(new Date(`2026-08-${day}T08:00:30.000Z`));
      const engine = new ScheduledTasksEngineV1({
        executionContext: () => ({ deviceId: "device_a", online: true }),
        executor,
        now: state.clock,
        repository: state.repository,
      });
      await Promise.all([engine.tick(), engine.tick()]);
    }
    assert.equal(calls.length, 5);
    assert.equal(new Set(calls).size, 5);
  } finally {
    state.close();
  }
});

test("changing a schedule keeps its history and moves its next run", () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  try {
    const first = state.repository.create({ ...baseRequest });
    const target = {
      expectedRevision: first.revision,
      scheduleId: first.scheduleId,
    };
    const changed = state.repository.update(
      {
        ...baseRequest,
        cadence: { kind: "daily", localTime: "18:30" },
        idempotencyKey: "schedule_update_1",
        name: "Evening brief",
      },
      target,
    );
    assert.equal(changed.scheduleId, first.scheduleId);
    assert.equal(changed.createdAt, first.createdAt);
    assert.equal(changed.name, "Evening brief");
    assert.notEqual(changed.nextRunAt, first.nextRunAt);
    assert.equal(state.repository.list().length, 1);
    assert.throws(
      () =>
        state.repository.update(
          { ...baseRequest, idempotencyKey: "schedule_update_2" },
          target,
        ),
      /revision changed/u,
    );
  } finally {
    state.close();
  }
});

test("pause, delete, cost cap and paired-device policy prevent enqueue", async () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  let calls = 0;
  const executor: ScheduledTaskExecutorV1 = {
    execute: async () => {
      calls += 1;
      return { costUsdCents: 1, taskId: "task_1" };
    },
  };
  try {
    const zeroCost = state.repository.create({
      ...baseRequest,
      budget: { ...baseRequest.budget, maxCostUsdCentsPerRun: 0 },
    });
    state.setNow(new Date("2026-08-13T08:00:30.000Z"));
    await new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor,
      now: state.clock,
      repository: state.repository,
    }).tick();
    assert.equal(calls, 0);
    assert.equal(
      state.repository.history(zeroCost.scheduleId)[0]?.errorCode,
      "cost_cap_zero",
    );

    const paused = state.repository.pause({
      expectedRevision: state.repository.get(zeroCost.scheduleId).revision,
      idempotencyKey: "pause_1",
      scheduleId: zeroCost.scheduleId,
    });
    const deleted = state.repository.delete({
      expectedRevision: paused.revision,
      idempotencyKey: "delete_1",
      scheduleId: paused.scheduleId,
    });
    assert.equal(deleted.status, "deleted");
    await new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor,
      now: state.clock,
      repository: state.repository,
    }).tick();
    assert.equal(calls, 0);
  } finally {
    state.close();
  }
});

test("local-source schedule is bound to the exact online leased device", async () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  let calls = 0;
  try {
    const schedule = state.repository.create(
      {
        ...baseRequest,
        idempotencyKey: "device_schedule",
        requiresLocalDevice: true,
        sourceIds: ["local_source_1"],
      },
      { deviceId: "device_a", leaseExpiresAt: "2026-08-14T00:00:00.000Z" },
    );
    state.setNow(new Date("2026-08-13T08:00:30.000Z"));
    await new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_b", online: true }),
      executor: {
        execute: async () => {
          calls += 1;
          return { costUsdCents: 1, taskId: "task_1" };
        },
      },
      now: state.clock,
      repository: state.repository,
    }).tick();
    assert.equal(calls, 0);
    assert.equal(
      state.repository.history(schedule.scheduleId)[0]?.errorCode,
      "paired_device_mismatch",
    );
  } finally {
    state.close();
  }
});

test("manual run idempotency replays once and changed keys may create later runs", async () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  let calls = 0;
  try {
    const schedule = state.repository.create({
      ...baseRequest,
      idempotencyKey: "manual_schedule",
    });
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async () => {
          calls += 1;
          return { costUsdCents: 1, taskId: `task_${calls}` };
        },
      },
      now: state.clock,
      repository: state.repository,
    });
    const first = await engine.runNow(schedule.scheduleId, "manual_run_1");
    const replay = await engine.runNow(schedule.scheduleId, "manual_run_1");
    assert.equal(first.runId, replay.runId);
    assert.equal(calls, 1);
  } finally {
    state.close();
  }
});

test("repository partitions schedules by exact tenant, user and workspace", () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  try {
    state.repository.create({
      ...baseRequest,
      idempotencyKey: "scope_schedule",
    });
    const otherWorkspace = new ScheduledTasksRepositoryV1(
      state.store,
      { ...scope, workspaceId: "workspace_other" },
      state.clock,
    );
    const otherUser = new ScheduledTasksRepositoryV1(
      state.store,
      { ...scope, userId: "user_other" },
      state.clock,
    );
    assert.equal(otherWorkspace.list().length, 0);
    assert.equal(otherUser.list().length, 0);
  } finally {
    state.close();
  }
});

test("changed payload with the same create idempotency key fails closed", () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  try {
    state.repository.create({
      ...baseRequest,
      idempotencyKey: "stable_create",
    });
    assert.throws(
      () =>
        state.repository.create({
          ...baseRequest,
          idempotencyKey: "stable_create",
          prompt: "Summarise a different approved request.",
        }),
      /changed request/,
    );
  } finally {
    state.close();
  }
});

test("overlapping manual runs execute once and permission loss records failure", async () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  let release: (() => void) | undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  try {
    const schedule = state.repository.create({
      ...baseRequest,
      budget: { ...baseRequest.budget, maxRunsPerDay: 3 },
      idempotencyKey: "overlap_schedule",
    });
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async () => {
          calls += 1;
          await wait;
          return { costUsdCents: 1, taskId: "task_overlap" };
        },
      },
      now: state.clock,
      repository: state.repository,
    });
    const first = engine.runNow(schedule.scheduleId, "overlap_1");
    const second = await engine.runNow(schedule.scheduleId, "overlap_2");
    assert.equal(second.status, "running");
    release?.();
    await first;
    assert.equal(calls, 1);

    const failing = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async () => {
          throw new Error("Source permission was revoked.");
        },
      },
      now: state.clock,
      repository: state.repository,
    });
    const failed = await failing.runNow(schedule.scheduleId, "permission_loss");
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorCode, "execution_failed");
  } finally {
    state.close();
  }
});

test("offline paired desktop never enters the executor", async () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  let calls = 0;
  try {
    const schedule = state.repository.create(
      {
        ...baseRequest,
        idempotencyKey: "offline_schedule",
        requiresLocalDevice: true,
        sourceIds: ["local_source_1"],
      },
      { deviceId: "device_a", leaseExpiresAt: "2026-08-14T00:00:00.000Z" },
    );
    const result = await new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: false }),
      executor: {
        execute: async () => {
          calls += 1;
          return { costUsdCents: 1, taskId: "task_offline" };
        },
      },
      now: state.clock,
      repository: state.repository,
    }).runNow(schedule.scheduleId, "offline_run");
    assert.equal(calls, 0);
    assert.equal(result.errorCode, "paired_device_offline");
  } finally {
    state.close();
  }
});

test("transient network/provider errors retry up to twice with backoff and record structured run logs", async () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  const backoffDelays: number[] = [];
  let attempts = 0;
  try {
    const schedule = state.repository.create({
      ...baseRequest,
      idempotencyKey: "retry_schedule",
    });
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async (_schedule, run) => {
          attempts += 1;
          if (attempts < 3) {
            throw Object.assign(new Error("503 Service Unavailable"), {
              status: 503,
            });
          }
          state.setNow(new Date("2026-08-13T07:00:04.200Z"));
          return {
            conversationId: `scheduled_${run.runId}`,
            costUsdCents: 3,
            outputSummary: "Found 2 urgent updates and summarised them.",
            taskId: "task_retry_ok",
          };
        },
      },
      now: state.clock,
      repository: state.repository,
      retryPolicy: {
        baseDelayMs: 500,
        maxRetries: 2,
        sleep: async (ms) => {
          backoffDelays.push(ms);
        },
      },
    });

    const { log, run } = await engine.runScheduleNow(schedule.scheduleId);
    assert.equal(run.status, "completed");
    assert.equal(attempts, 3);
    assert.deepEqual(backoffDelays, [500, 1_000]);
    assert.equal(log.attemptCount, 3);
    assert.equal(log.durationMs, 4_200);
    assert.equal(log.conversationId, `scheduled_${run.runId}`);
    assert.equal(
      log.outputSummary,
      "Found 2 urgent updates and summarised them.",
    );
    assert.match(
      log.plainEnglishSummary,
      /Daily catch-up completed in 4\.2s after 3 attempts\./u,
    );
    assert.equal(engine.getRunLogs(schedule.scheduleId).length, 1);
  } finally {
    state.close();
  }
});

test("non-retryable errors and committed-write failures never retry and redact accidental secrets from run logs", async () => {
  const state = fixture(new Date("2026-08-13T07:00:00.000Z"));
  let permissionAttempts = 0;
  let writeSideEffectAttempts = 0;
  try {
    const schedule = state.repository.create({
      ...baseRequest,
      budget: { ...baseRequest.budget, maxRunsPerDay: 5 },
      idempotencyKey: "no_retry_schedule",
    });

    const permissionEngine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async () => {
          permissionAttempts += 1;
          throw new Error(
            "401 Unauthorized: Bearer sk-secret-token-should-never-appear",
          );
        },
      },
      now: state.clock,
      repository: state.repository,
      retryPolicy: { baseDelayMs: 10, maxRetries: 2, sleep: async () => {} },
    });
    const first = await permissionEngine.runScheduleNow(
      schedule.scheduleId,
      "perm_fail_1",
    );
    assert.equal(first.run.status, "failed");
    assert.equal(permissionAttempts, 1);
    assert.equal(first.log.attemptCount, 1);
    assert.equal(
      first.log.errorMessage?.includes("sk-secret-token-should-never-appear"),
      false,
    );
    assert.match(first.log.plainEnglishSummary, /Daily catch-up failed:/u);

    const writeEngine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async () => {
          writeSideEffectAttempts += 1;
          throw new ScheduledTaskError(
            "Upstream timed out after write side effect started.",
            {
              code: "reconciliation_required",
              retryable: true,
              sideEffectCommitted: true,
              status: 504,
            },
          );
        },
      },
      now: state.clock,
      repository: state.repository,
      retryPolicy: { baseDelayMs: 10, maxRetries: 2, sleep: async () => {} },
    });
    const second = await writeEngine.runScheduleNow(
      schedule.scheduleId,
      "side_effect_fail_1",
    );
    assert.equal(second.run.status, "failed");
    assert.equal(writeSideEffectAttempts, 1);
    assert.equal(second.log.attemptCount, 1);
    assert.equal(
      classifyScheduledTaskError(
        new ScheduledTaskError("side effect", {
          retryable: true,
          sideEffectCommitted: true,
        }),
      ).retryable,
      false,
    );
  } finally {
    state.close();
  }
});

test("Finding 5: pausing, deleting, or rescheduling a queued job during an earlier run prevents it from starting", async () => {
  const state = fixture(new Date("2026-12-01T08:55:00.000Z"));
  try {
    const job1 = state.repository.create({
      ...baseRequest,
      cadence: { kind: "daily", localTime: "09:00" },
      idempotencyKey: "f5_job1",
      name: "Job 1",
      timeZone: "UTC",
    });
    const job2 = state.repository.create({
      ...baseRequest,
      cadence: { kind: "daily", localTime: "09:00" },
      idempotencyKey: "f5_job2",
      name: "Job 2 (paused mid-tick)",
      timeZone: "UTC",
    });
    const job3 = state.repository.create({
      ...baseRequest,
      cadence: { kind: "daily", localTime: "09:00" },
      idempotencyKey: "f5_job3",
      name: "Job 3 (deleted mid-tick)",
      timeZone: "UTC",
    });
    const job4 = state.repository.create({
      ...baseRequest,
      cadence: { kind: "daily", localTime: "09:00" },
      idempotencyKey: "f5_job4",
      name: "Job 4 (rescheduled mid-tick)",
      timeZone: "UTC",
    });

    state.setNow(new Date("2026-12-01T09:00:00.000Z"));

    const started: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const waitForFirstStart = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async (schedule) => {
          started.push(schedule.scheduleId);
          if (started.length === 1) {
            firstStarted();
            await firstBlocked;
          }
          return { costUsdCents: 1, outputSummary: "ok", taskId: "task_f5" };
        },
      },
      now: state.clock,
      repository: state.repository,
    });

    const tickPromise = engine.tick();
    await waitForFirstStart;

    // Mutate all other queued jobs while the first job is running.
    const firstId = started[0]!;
    for (const candidate of [job1, job2, job3, job4]) {
      if (candidate.scheduleId === firstId) continue;
      if (candidate.scheduleId === job2.scheduleId) {
        state.repository.pause({
          expectedRevision: candidate.revision,
          idempotencyKey: "f5_pause_2",
          scheduleId: candidate.scheduleId,
        });
      } else if (candidate.scheduleId === job3.scheduleId) {
        state.repository.delete({
          expectedRevision: candidate.revision,
          idempotencyKey: "f5_del_3",
          scheduleId: candidate.scheduleId,
        });
      } else if (candidate.scheduleId === job4.scheduleId) {
        state.repository.update(
          {
            ...baseRequest,
            cadence: { kind: "daily", localTime: "18:30" },
            idempotencyKey: "f5_resched_4",
            name: candidate.name,
            timeZone: "UTC",
          },
          {
            expectedRevision: candidate.revision,
            scheduleId: candidate.scheduleId,
          },
        );
      } else {
        state.repository.pause({
          expectedRevision: candidate.revision,
          idempotencyKey: "f5_pause_1",
          scheduleId: candidate.scheduleId,
        });
      }
    }

    releaseFirst();
    await tickPromise;

    assert.deepEqual(started, [firstId]);
    assert.equal(state.repository.get(job2.scheduleId).status, "paused");
    assert.equal(state.repository.get(job3.scheduleId).status, "deleted");
    assert.equal(
      state.repository.get(job4.scheduleId).nextRunAt,
      "2026-12-01T18:30:00.000Z",
    );
    // Direct claimRun with a stale revision must also fail closed.
    const staleClaim = state.repository.claimRun(
      job2,
      "2026-12-01T09:00:00.000Z",
    );
    assert.equal(staleClaim.claimed, false);
  } finally {
    state.close();
  }
});

test("Finding 6: editing a running job's cadence preserves the new schedule after completion and restart", async () => {
  const state = fixture(new Date("2026-12-01T08:55:00.000Z"));
  try {
    const daily = state.repository.create({
      ...baseRequest,
      cadence: { kind: "daily", localTime: "09:00" },
      idempotencyKey: "f6_daily",
      name: "Morning briefing",
      timeZone: "UTC",
    });
    const oneOff = state.repository.create({
      ...baseRequest,
      cadence: { kind: "one_off", runAt: "2026-12-01T09:00:00.000Z" },
      idempotencyKey: "f6_once",
      name: "One-off turned recurring",
      timeZone: "UTC",
    });

    state.setNow(new Date("2026-12-01T09:00:00.000Z"));
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async (schedule) => {
          if (schedule.scheduleId === daily.scheduleId) {
            state.repository.update(
              {
                ...baseRequest,
                cadence: { kind: "daily", localTime: "18:30" },
                idempotencyKey: "f6_daily_edit",
                name: "Evening briefing",
                timeZone: "UTC",
              },
              {
                expectedRevision: daily.revision,
                scheduleId: daily.scheduleId,
              },
            );
          } else if (schedule.scheduleId === oneOff.scheduleId) {
            state.repository.update(
              {
                ...baseRequest,
                cadence: { kind: "daily", localTime: "14:00" },
                idempotencyKey: "f6_once_to_daily",
                name: "Now recurring",
                timeZone: "UTC",
              },
              {
                expectedRevision: oneOff.revision,
                scheduleId: oneOff.scheduleId,
              },
            );
          }
          return { costUsdCents: 1, outputSummary: "done", taskId: "task_f6" };
        },
      },
      now: state.clock,
      repository: state.repository,
    });

    await engine.tick();

    const dailyAfter = state.repository.get(daily.scheduleId);
    assert.equal(dailyAfter.status, "active");
    assert.equal(dailyAfter.nextRunAt, "2026-12-01T18:30:00.000Z");

    const oneOffAfter = state.repository.get(oneOff.scheduleId);
    assert.equal(oneOffAfter.status, "active");
    assert.equal(oneOffAfter.nextRunAt, "2026-12-01T14:00:00.000Z");
  } finally {
    state.close();
  }
});

test("E05: concurrent overlapping tick calls execute a valid due job exactly once and skip mutated siblings", async () => {
  const state = fixture(new Date("2026-12-01T08:55:00.000Z"));
  try {
    const valid = state.repository.create({
      ...baseRequest,
      cadence: { kind: "daily", localTime: "09:00" },
      idempotencyKey: "e05_valid",
      name: "Valid job",
      timeZone: "UTC",
    });
    const toPause = state.repository.create({
      ...baseRequest,
      cadence: { kind: "daily", localTime: "09:00" },
      idempotencyKey: "e05_pause",
      name: "Paused sibling",
      timeZone: "UTC",
    });
    state.setNow(new Date("2026-12-01T09:00:00.000Z"));

    const executed: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const waitStart = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async (schedule) => {
          executed.push(schedule.scheduleId);
          if (executed.length === 1) {
            firstStarted();
            await firstBlocked;
          }
          return { costUsdCents: 1, outputSummary: "ok", taskId: "task_e05" };
        },
      },
      now: state.clock,
      repository: state.repository,
    });

    const t1 = engine.tick();
    await waitStart;
    // Pause the unstarted sibling while the first is still running, then fire a second tick concurrently.
    const startedId = executed[0]!;
    const other = startedId === valid.scheduleId ? toPause : valid;
    state.repository.pause({
      expectedRevision: other.revision,
      idempotencyKey: "e05_pause_now",
      scheduleId: other.scheduleId,
    });
    const t2 = engine.tick();
    releaseFirst();
    await Promise.all([t1, t2]);

    assert.deepEqual(executed, [startedId]);
    assert.equal(state.repository.history(startedId).length, 1);
    assert.equal(state.repository.history(other.scheduleId).length, 0);
  } finally {
    state.close();
  }
});

test("E06: failed run during cadence edit preserves new schedule across restart and fake clock advance", async () => {
  const state = fixture(new Date("2026-12-01T08:55:00.000Z"));
  try {
    const oneOff = state.repository.create({
      ...baseRequest,
      budget: { ...baseRequest.budget, maxRunsPerDay: 3 },
      cadence: { kind: "one_off", runAt: "2026-12-01T09:00:00.000Z" },
      idempotencyKey: "e06_once",
      name: "One-off failing edit",
      timeZone: "UTC",
    });
    const daily = state.repository.create({
      ...baseRequest,
      budget: { ...baseRequest.budget, maxRunsPerDay: 3 },
      cadence: { kind: "daily", localTime: "09:00" },
      idempotencyKey: "e06_daily",
      name: "Daily failing edit",
      timeZone: "UTC",
    });

    state.setNow(new Date("2026-12-01T09:00:00.000Z"));
    const firstEngine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async (schedule) => {
          if (schedule.scheduleId === oneOff.scheduleId) {
            state.repository.update(
              {
                ...baseRequest,
                budget: { ...baseRequest.budget, maxRunsPerDay: 3 },
                cadence: { kind: "daily", localTime: "14:00" },
                idempotencyKey: "e06_once_to_daily",
                name: "Recurring now",
                timeZone: "UTC",
              },
              {
                expectedRevision: oneOff.revision,
                scheduleId: oneOff.scheduleId,
              },
            );
          } else {
            state.repository.update(
              {
                ...baseRequest,
                budget: { ...baseRequest.budget, maxRunsPerDay: 3 },
                cadence: { kind: "daily", localTime: "18:30" },
                idempotencyKey: "e06_daily_new_time",
                name: "Moved evening",
                timeZone: "UTC",
              },
              {
                expectedRevision: daily.revision,
                scheduleId: daily.scheduleId,
              },
            );
          }
          throw new Error("Simulated transient failure");
        },
      },
      now: state.clock,
      repository: state.repository,
    });
    await firstEngine.tick();

    // Simulate restart with a fresh repository + engine over the same store.
    const reopenedRepo = new ScheduledTasksRepositoryV1(
      state.store,
      scope,
      state.clock,
    );
    assert.equal(reopenedRepo.get(oneOff.scheduleId).status, "active");
    assert.equal(
      reopenedRepo.get(oneOff.scheduleId).nextRunAt,
      "2026-12-01T14:00:00.000Z",
    );
    assert.equal(
      reopenedRepo.get(daily.scheduleId).nextRunAt,
      "2026-12-01T18:30:00.000Z",
    );

    const laterRuns: string[] = [];
    const restartedEngine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: "device_a", online: true }),
      executor: {
        execute: async (schedule) => {
          laterRuns.push(schedule.scheduleId);
          return { costUsdCents: 1, outputSummary: "ok", taskId: "task_e06" };
        },
      },
      now: state.clock,
      repository: reopenedRepo,
    });

    // Advance past 14:00 -> only oneOff fires; daily stays waiting for 18:30.
    state.setNow(new Date("2026-12-01T14:05:00.000Z"));
    await restartedEngine.tick();
    assert.deepEqual(laterRuns, [oneOff.scheduleId]);

    // Advance past 18:30 -> daily fires once; oneOff does not re-fire.
    state.setNow(new Date("2026-12-01T18:35:00.000Z"));
    await restartedEngine.tick();
    assert.deepEqual(laterRuns, [oneOff.scheduleId, daily.scheduleId]);

    // Original failed run history is preserved on both schedules.
    assert.equal(reopenedRepo.history(oneOff.scheduleId).length, 2);
    assert.equal(reopenedRepo.history(daily.scheduleId).length, 2);
    assert.ok(
      reopenedRepo
        .history(oneOff.scheduleId)
        .some((r) => r.status === "failed"),
    );
    assert.ok(
      reopenedRepo.history(daily.scheduleId).some((r) => r.status === "failed"),
    );
  } finally {
    state.close();
  }
});
