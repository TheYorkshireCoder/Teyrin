import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import * as electronRuntime from "electron";
import type {
  AuthenticatedControlPlaneSessionV2,
  ScheduleCreateRequestV1,
  ScheduleMutationRequestV1,
  ScheduleRecordV1,
  ScheduleRunRecordV1,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type { LocalStateStore as LocalStateStoreType } from "@teyrin/local-state" with {
  "resolution-mode": "import",
};
import type {
  ScheduledTasksEngineV1 as ScheduledTasksEngineType,
  ScheduledTasksRepositoryV1 as ScheduledTasksRepositoryType,
} from "@teyrin/scheduler" with { "resolution-mode": "import" };

import type { ConnectedServicesV1 } from "./connector-tools.js";
import type {
  FounderChatEvidenceSource,
  FounderDesktopRuntime,
} from "./founder-runtime.js";
import { isNothingNew } from "./founder-runtime-integrations.js";
import { writePrivateFile } from "./private-files.js";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MAX_CONFIRMATION_INSTRUCTION_PREVIEW_CHARS = 240;

function formatFutureScheduleExample(nowMs: number): string {
  const exampleDate = new Date(nowMs + 24 * 60 * 60 * 1_000);
  const year = exampleDate.getFullYear();
  const month = String(exampleDate.getMonth() + 1).padStart(2, "0");
  const day = String(exampleDate.getDate()).padStart(2, "0");
  return `${year}-${month}-${day} 09:00`;
}

/**
 * Explicitly validates a one-time scheduled task `runAt` timestamp so empty,
 * malformed, or past timestamps fail with a plain-English message instead of
 * a raw JavaScript `Invalid time value` error.
 */
export function validateOneTimeScheduleRunAt(
  runAt: unknown,
  nowMs: number = Date.now(),
): string {
  const example = formatFutureScheduleExample(nowMs);
  if (typeof runAt !== "string" || runAt.trim().length === 0) {
    throw new TypeError(
      `Choose a future date and time (for example, ${example}).`,
    );
  }
  const trimmed = runAt.trim();
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    throw new TypeError(
      `Choose a valid future date and time (for example, ${example}).`,
    );
  }
  const date = new Date(parsedMs);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(
      `Choose a valid future date and time (for example, ${example}).`,
    );
  }
  if (parsedMs <= nowMs) {
    throw new TypeError(
      `Choose a future date and time — the selected time is in the past (for example, ${example}).`,
    );
  }
  return trimmed;
}

/**
 * Validates a scheduled-task creation payload before confirmation or storage,
 * enforcing explicit plain-English validation for one-time `runAt` timestamps.
 */
export async function validateScheduleCreateInputV1(
  input: unknown,
  nowMs: number = Date.now(),
): Promise<ScheduleCreateRequestV1> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const cadence = (input as { readonly cadence?: unknown }).cadence;
    if (
      cadence &&
      typeof cadence === "object" &&
      !Array.isArray(cadence) &&
      (cadence as { readonly kind?: unknown }).kind === "one_off"
    ) {
      validateOneTimeScheduleRunAt(
        (cadence as { readonly runAt?: unknown }).runAt,
        nowMs,
      );
    }
  }
  const assertScheduleCreateRequestV1: (
    value: unknown,
  ) => asserts value is ScheduleCreateRequestV1 = (
    await import("@teyrin/contracts")
  ).assertScheduleCreateRequestV1;
  try {
    assertScheduleCreateRequestV1(input);
  } catch (error) {
    if (error instanceof Error && /invalid time value/iu.test(error.message)) {
      throw new TypeError(
        `Choose a future date and time (for example, ${formatFutureScheduleExample(nowMs)}).`,
        { cause: error },
      );
    }
    throw error;
  }
  return input;
}

function formatShortTimeZoneLabel(
  timeZone: string,
  referenceDate: Date,
  locale?: string,
): string {
  try {
    const parts = new Intl.DateTimeFormat(locale, {
      timeZone,
      timeZoneName: "short",
    }).formatToParts(referenceDate);
    const zonePart = parts.find((part) => part.type === "timeZoneName")?.value;
    if (zonePart && zonePart.trim().length > 0) {
      return zonePart.trim();
    }
  } catch {
    // Fall back to the IANA time zone identifier below.
  }
  return timeZone;
}

function formatScheduledTimingForConfirmation(
  request: ScheduleCreateRequestV1,
  locale?: string,
): string {
  if (request.cadence.kind === "one_off") {
    const parsedMs = Date.parse(request.cadence.runAt);
    const runDate = Number.isFinite(parsedMs) ? new Date(parsedMs) : undefined;
    if (runDate) {
      try {
        const formatted = new Intl.DateTimeFormat(locale, {
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          month: "short",
          timeZone: request.timeZone,
          timeZoneName: "short",
          year: "numeric",
        }).format(runDate);
        return formatted.includes(request.timeZone)
          ? `Once on ${formatted}`
          : `Once on ${formatted} (${request.timeZone})`;
      } catch {
        const fallback = new Intl.DateTimeFormat(locale, {
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          month: "short",
          timeZoneName: "short",
          year: "numeric",
        }).format(runDate);
        return `Once on ${fallback} (${request.timeZone})`;
      }
    }
    return `Once at ${request.cadence.runAt} (${request.timeZone})`;
  }

  const tzShort = formatShortTimeZoneLabel(
    request.timeZone,
    new Date(),
    locale,
  );
  const tzSuffix =
    tzShort === request.timeZone
      ? request.timeZone
      : `${tzShort} (${request.timeZone})`;
  if (request.cadence.kind === "hourly") {
    const { everyHours } = request.cadence;
    return everyHours === 1 ? "Every hour" : `Every ${everyHours} hours`;
  }
  if (request.cadence.kind === "daily") {
    return `Daily at ${request.cadence.localTime} ${tzSuffix}`;
  }
  const days = request.cadence.daysOfWeek
    .map((day) => DAY_NAMES[day % 7] ?? String(day))
    .join(", ");
  return `Weekly (${days}) at ${request.cadence.localTime} ${tzSuffix}`;
}

function formatInstructionPreview(prompt: string): string {
  const collapsed = prompt
    .replace(/\s+/gu, " ")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gu,
      "[redacted]",
    )
    .trim();
  if (collapsed.length <= MAX_CONFIRMATION_INSTRUCTION_PREVIEW_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_CONFIRMATION_INSTRUCTION_PREVIEW_CHARS - 1).trimEnd()}…`;
}

/**
 * Formats the native confirmation dialog body for activating a scheduled task,
 * showing the task name, formatted local time and time zone, bounded
 * instruction preview, and per-run cost cap.
 */
export function formatScheduledTaskConfirmationDetailV1(
  request: ScheduleCreateRequestV1,
  options?: { readonly locale?: string },
): string {
  const taskName = request.name.trim();
  const timing = formatScheduledTimingForConfirmation(request, options?.locale);
  const instructions = formatInstructionPreview(request.prompt);
  const costCap = `$${(request.budget.maxCostUsdCentsPerRun / 100).toFixed(2)} per run`;
  return [
    `Task: ${taskName}`,
    `When: ${timing}`,
    `Instructions: ${instructions}`,
    `Cost cap: ${costCap}`,
    "Allow this task to run unattended with these limits? Automations cannot send, upload, publish, delete or control other apps.",
  ].join("\n\n");
}

const SECURE_STORAGE_UNAVAILABLE =
  "This computer's secure storage (Keychain on macOS, Windows data protection on Windows) is unavailable, so scheduled tasks cannot be stored safely.";

/**
 * The notification text for a finished run. Confidential tasks never put
 * their results on the lock screen; others show a short preview.
 */
export function scheduledRunNotificationBody(input: {
  readonly confidential: boolean;
  readonly status: string;
  readonly summary?: string;
}): string {
  const fallback =
    input.status === "completed"
      ? "Finished. Click to see the result."
      : "Needs your attention. Click to see what happened.";
  if (input.confidential || !input.summary) return fallback;
  const preview = input.summary
    .replace(/[#*_`>[\]]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!preview) return fallback;
  return preview.length > 180 ? `${preview.slice(0, 179).trimEnd()}…` : preview;
}

function requireSafeStorage(): typeof electronRuntime.safeStorage {
  const runtime = electronRuntime as unknown as {
    readonly safeStorage?: typeof electronRuntime.safeStorage;
  };
  if (!runtime.safeStorage) {
    throw new Error(SECURE_STORAGE_UNAVAILABLE);
  }
  return runtime.safeStorage;
}

function getNotificationConstructor():
  typeof electronRuntime.Notification | undefined {
  const runtime = electronRuntime as unknown as {
    readonly Notification?: typeof electronRuntime.Notification;
  };
  return runtime.Notification;
}

export interface ScheduledTaskViewV1 extends ScheduleRecordV1 {
  readonly history: readonly ScheduleRunRecordV1[];
}

export class DesktopScheduledTaskRuntime {
  readonly #engine: ScheduledTasksEngineType;
  readonly #repository: ScheduledTasksRepositoryType;
  readonly #session: AuthenticatedControlPlaneSessionV2;
  readonly #track: (operation: Promise<unknown>) => void;
  #timer?: NodeJS.Timeout;

  private constructor(
    session: AuthenticatedControlPlaneSessionV2,
    repository: ScheduledTasksRepositoryType,
    engine: ScheduledTasksEngineType,
    track: (operation: Promise<unknown>) => void,
  ) {
    this.#session = session;
    this.#repository = repository;
    this.#engine = engine;
    this.#track = track;
  }

  public static async create(
    userDataDirectory: string,
    session: AuthenticatedControlPlaneSessionV2,
    founderRuntime: FounderDesktopRuntime,
    searchSources: (
      query: string,
      sourceIds: readonly string[],
    ) => Promise<readonly FounderChatEvidenceSource[]>,
    track: (operation: Promise<unknown>) => void,
    services?: () =>
      | Promise<ConnectedServicesV1 | undefined>
      | ConnectedServicesV1
      | undefined,
    onRunCompleted?: (event: {
      readonly scheduleId: string;
      readonly scheduleName: string;
      readonly runId: string;
      readonly status: string;
      readonly summary: string;
      readonly conversationId?: string;
    }) => void,
    onNotificationClick?: (scheduleId: string) => void,
  ): Promise<DesktopScheduledTaskRuntime> {
    const storage = requireSafeStorage();
    if (!storage.isEncryptionAvailable()) {
      throw new Error(SECURE_STORAGE_UNAVAILABLE);
    }
    const [
      { LocalStateStore },
      { ScheduledTasksEngineV1, ScheduledTasksRepositoryV1 },
    ] = await Promise.all([
      import("@teyrin/local-state"),
      import("@teyrin/scheduler"),
    ]);
    const secureDirectory = join(userDataDirectory, "secure");
    const store: LocalStateStoreType = new LocalStateStore({
      databasePath: join(secureDirectory, "scheduled-tasks.sqlite"),
      keyProvider: await createKeyProvider(
        join(secureDirectory, "scheduled-tasks-key.enc"),
      ),
      profileId: "scheduled-tasks-v1",
    });
    const repository = new ScheduledTasksRepositoryV1(store, session.scope);
    const executor = founderRuntime.createScheduledTaskExecutor({
      lastReport: (scheduleId) =>
        repository
          .runLogs(scheduleId, 200)
          .find(
            ({ outputSummary, status }) =>
              status === "completed" &&
              outputSummary &&
              !isNothingNew(outputSummary),
          )?.outputSummary,
      searchSources,
      ...(services ? { services } : {}),
    });
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: session.deviceId, online: true }),
      executor,
      notify: (notification) => {
        const {
          conversationId,
          errorMessage,
          outputSummary,
          runId,
          scheduleId,
          scheduleName,
          status,
        } = notification;
        // A check that found no change stays in the history and says no more.
        if (status === "completed" && isNothingNew(outputSummary)) return;
        onRunCompleted?.({
          scheduleId,
          scheduleName,
          runId: runId ?? "",
          status,
          summary:
            outputSummary ??
            errorMessage ??
            (status === "completed"
              ? "Scheduled work completed."
              : "Scheduled work needs attention."),
          ...(conversationId ? { conversationId } : {}),
        });
        const NotificationCtor = getNotificationConstructor();
        if (!NotificationCtor || !NotificationCtor.isSupported()) return;
        let confidential = true;
        try {
          confidential =
            repository.get(scheduleId).privacyCeiling === "confidential";
        } catch {
          // Unknown schedule: keep the preview off the lock screen.
        }
        const shown = new NotificationCtor({
          body: scheduledRunNotificationBody({
            confidential,
            status,
            ...(outputSummary || errorMessage
              ? { summary: outputSummary ?? errorMessage }
              : {}),
          }),
          title: scheduleName,
        });
        if (onNotificationClick) {
          shown.on("click", () => onNotificationClick(scheduleId));
        }
        shown.show();
      },
      repository,
    });
    founderRuntime.attachScheduledTaskEngine(engine);
    return new DesktopScheduledTaskRuntime(session, repository, engine, track);
  }

  public start(): void {
    if (this.#timer) return;
    this.#tick();
    this.#timer = setInterval(() => this.#tick(), 30_000);
    this.#timer.unref();
  }

  public getRepository(): ScheduledTasksRepositoryType {
    return this.#repository;
  }
  public list(): readonly ScheduledTaskViewV1[] {
    return this.#repository
      .list()
      .filter((schedule) => schedule.status !== "deleted")
      .map((schedule) => ({
        ...schedule,
        history: this.#repository.history(schedule.scheduleId).slice(0, 20),
      }));
  }

  #deviceBinding(request: ScheduleCreateRequestV1) {
    return request.requiresLocalDevice
      ? {
          deviceId: this.#session.deviceId,
          leaseExpiresAt: new Date(
            Date.now() + 30 * 24 * 60 * 60 * 1_000,
          ).toISOString(),
        }
      : undefined;
  }

  public async create(input: unknown): Promise<ScheduleRecordV1> {
    const request = await validateScheduleCreateInputV1(input);
    return this.#repository.create(request, this.#deviceBinding(request));
  }

  public async update(
    input: unknown,
    target: { readonly expectedRevision: number; readonly scheduleId: string },
  ): Promise<ScheduleRecordV1> {
    const request = await validateScheduleCreateInputV1(input);
    return this.#repository.update(
      request,
      target,
      this.#deviceBinding(request),
    );
  }

  public async pause(input: unknown): Promise<ScheduleRecordV1> {
    const assertScheduleMutationRequestV1: (
      value: unknown,
    ) => asserts value is ScheduleMutationRequestV1 = (
      await import("@teyrin/contracts")
    ).assertScheduleMutationRequestV1;
    assertScheduleMutationRequestV1(input);
    return this.#repository.pause(input);
  }

  public async resume(input: unknown): Promise<ScheduleRecordV1> {
    const assertScheduleMutationRequestV1: (
      value: unknown,
    ) => asserts value is ScheduleMutationRequestV1 = (
      await import("@teyrin/contracts")
    ).assertScheduleMutationRequestV1;
    assertScheduleMutationRequestV1(input);
    return this.#repository.resume(input);
  }

  public async delete(input: unknown): Promise<ScheduleRecordV1> {
    const assertScheduleMutationRequestV1: (
      value: unknown,
    ) => asserts value is ScheduleMutationRequestV1 = (
      await import("@teyrin/contracts")
    ).assertScheduleMutationRequestV1;
    assertScheduleMutationRequestV1(input);
    return this.#repository.delete(input);
  }

  public async runNow(input: unknown): Promise<ScheduleRunRecordV1> {
    const assertScheduleMutationRequestV1: (
      value: unknown,
    ) => asserts value is ScheduleMutationRequestV1 = (
      await import("@teyrin/contracts")
    ).assertScheduleMutationRequestV1;
    assertScheduleMutationRequestV1(input);
    const request: ScheduleMutationRequestV1 = input;
    const current = this.#repository.get(request.scheduleId);
    if (current.revision !== request.expectedRevision) {
      throw new Error("Schedule revision changed. Refresh and retry.");
    }
    return await this.#engine.runNow(
      request.scheduleId,
      request.idempotencyKey,
    );
  }

  #tick(): void {
    const operation = this.#engine.tick();
    this.#track(operation);
    void operation.catch(() => undefined);
  }

  public close(): void {
    this.quiesce();
    this.#repository.close();
  }

  public quiesce(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}

async function createKeyProvider(path: string) {
  const storage = requireSafeStorage();
  let key: Buffer;
  try {
    key = Buffer.from(storage.decryptString(await readFile(path)), "base64");
  } catch (error) {
    if (!(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error;
    }
    key = randomBytes(32);
    await mkdir(dirname(path), { recursive: true });
    await writePrivateFile(path, storage.encryptString(key.toString("base64")));
  }
  if (key.byteLength !== 32)
    throw new Error("Stored scheduled-task key is invalid.");
  return { getProfileKey: () => ({ key, keyId: "scheduled-tasks-v1" }) };
}
