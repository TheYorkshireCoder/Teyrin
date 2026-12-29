import { randomUUID } from "node:crypto";

import type {
  CloudAutomationCadenceV1,
  CloudAutomationRecordV1,
  CloudAutomationRunRecordV1,
  SyncStorageAdapterV1,
} from "./store.js";

/**
 * Phase S3 — 24/7 Cloud Automations Runner & Zero-Content Push Wakeups.
 *
 * Executes non-local scheduled briefings and research tasks while the
 * subscriber's computer is switched off. Enforces a strict read-only safety
 * floor (no local file writes, no shell commands, no purchases or unsupervised
 * external sends) and emits zero-content push alerts (no prompt or answer text
 * is ever sent through Apple/Google push servers).
 */

export interface ZeroContentPushWakeupV1 {
  readonly category: "approval_needed" | "automation_ready";
  readonly subscriptionId: string;
  readonly summaryLabel: string;
  readonly timestamp: string;
}

export type CloudAutomationExecutorV1 = (input: {
  readonly model: string;
  readonly prompt: string;
  readonly subscriptionId: string;
}) => Promise<string>;

export type PushWakeupSenderV1 = (
  wakeup: ZeroContentPushWakeupV1,
) => Promise<void>;

const UNSAFE_CLOUD_AUTOMATION_RE =
  /\b(?:run\s+(?:shell|bash|terminal|command)|delete\s+(?:my\s+)?files?|purchase|buy\s+now|transfer\s+money|pay\s+invoice|git\s+push|send\s+(?:an?\s+)?email\s+automatically)\b/iu;

export function assertSafeCloudAutomationInput(input: {
  readonly cadence: string;
  readonly hourUtc: number;
  readonly minuteUtc: number;
  readonly prompt: string;
  readonly title: string;
}): CloudAutomationCadenceV1 {
  const title = input.title.trim();
  const prompt = input.prompt.trim();
  if (!title || title.length > 120) {
    throw new TypeError(
      "Automation title must be between 1 and 120 characters.",
    );
  }
  if (!prompt || prompt.length > 4_000) {
    throw new TypeError(
      "Automation prompt must be between 1 and 4,000 characters.",
    );
  }
  if (UNSAFE_CLOUD_AUTOMATION_RE.test(prompt)) {
    throw new TypeError(
      "24/7 cloud automations are strictly read-only briefings and research. Local commands, deletions, purchases, and automatic sends require your computer and explicit approval.",
    );
  }
  if (!["daily", "hourly", "weekdays", "weekly"].includes(input.cadence)) {
    throw new TypeError("Unsupported cloud automation cadence.");
  }
  if (
    !Number.isInteger(input.hourUtc) ||
    input.hourUtc < 0 ||
    input.hourUtc > 23
  ) {
    throw new TypeError("hourUtc must be an integer between 0 and 23.");
  }
  if (
    !Number.isInteger(input.minuteUtc) ||
    input.minuteUtc < 0 ||
    input.minuteUtc > 59
  ) {
    throw new TypeError("minuteUtc must be an integer between 0 and 59.");
  }
  return input.cadence as CloudAutomationCadenceV1;
}

export function computeNextRunIso(
  cadence: CloudAutomationCadenceV1,
  hourUtc: number,
  minuteUtc: number,
  afterMs: number,
): string {
  const base = new Date(afterMs);
  if (cadence === "hourly") {
    const next = new Date(
      Date.UTC(
        base.getUTCFullYear(),
        base.getUTCMonth(),
        base.getUTCDate(),
        base.getUTCHours(),
        minuteUtc,
        0,
        0,
      ),
    );
    if (next.getTime() <= afterMs) {
      next.setUTCHours(next.getUTCHours() + 1);
    }
    return next.toISOString();
  }

  const next = new Date(
    Date.UTC(
      base.getUTCFullYear(),
      base.getUTCMonth(),
      base.getUTCDate(),
      hourUtc,
      minuteUtc,
      0,
      0,
    ),
  );
  if (next.getTime() <= afterMs) {
    next.setUTCDate(next.getUTCDate() + (cadence === "weekly" ? 7 : 1));
  }
  if (cadence === "weekdays") {
    while (next.getUTCDay() === 0 || next.getUTCDay() === 6) {
      next.setUTCDate(next.getUTCDate() + 1);
    }
  }
  return next.toISOString();
}

export async function runDueCloudAutomations(options: {
  readonly execute: CloudAutomationExecutorV1;
  readonly now?: () => number;
  readonly sendPush?: PushWakeupSenderV1;
  readonly storage: SyncStorageAdapterV1;
}): Promise<readonly CloudAutomationRunRecordV1[]> {
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const due = await options.storage.listDueAutomations(nowIso);
  const results: CloudAutomationRunRecordV1[] = [];

  for (const item of due) {
    const nextRunAt = computeNextRunIso(
      item.cadence,
      item.hourUtc,
      item.minuteUtc,
      nowMs,
    );
    let record: CloudAutomationRunRecordV1;
    try {
      const output = await options.execute({
        model: item.model,
        prompt: item.prompt,
        subscriptionId: item.subscriptionId,
      });
      record = {
        automationId: item.automationId,
        model: item.model,
        ranAt: nowIso,
        runId: `crun_${randomUUID()}`,
        status: "completed",
        subscriptionId: item.subscriptionId,
        summary: output.trim().slice(0, 8_000),
      };
    } catch (error) {
      record = {
        automationId: item.automationId,
        model: item.model,
        ranAt: nowIso,
        runId: `crun_${randomUUID()}`,
        status: "failed",
        subscriptionId: item.subscriptionId,
        summary:
          error instanceof Error ? error.message.slice(0, 400) : "Run failed.",
      };
    }
    await options.storage.recordAutomationRun(record, nextRunAt);
    results.push(record);
    if (record.status === "completed" && options.sendPush) {
      // Strictly zero-content push alert: never sends prompt or output text.
      await options.sendPush({
        category: "automation_ready",
        subscriptionId: item.subscriptionId,
        summaryLabel: "A scheduled Teyrin briefing is ready.",
        timestamp: nowIso,
      });
    }
  }
  return results;
}

export function buildCloudAutomationRecord(input: {
  readonly cadence: string;
  readonly hourUtc: number;
  readonly minuteUtc: number;
  readonly model?: string;
  readonly nowMs: number;
  readonly prompt: string;
  readonly subscriptionId: string;
  readonly title: string;
}): CloudAutomationRecordV1 {
  const cadence = assertSafeCloudAutomationInput(input);
  const nowIso = new Date(input.nowMs).toISOString();
  return {
    automationId: `cauto_${randomUUID()}`,
    cadence,
    createdAt: nowIso,
    enabled: true,
    hourUtc: input.hourUtc,
    minuteUtc: input.minuteUtc,
    model: input.model?.trim() || "deepseek-v4.1-flash",
    nextRunAt: computeNextRunIso(
      cadence,
      input.hourUtc,
      input.minuteUtc,
      input.nowMs,
    ),
    prompt: input.prompt.trim(),
    subscriptionId: input.subscriptionId,
    title: input.title.trim(),
  };
}
