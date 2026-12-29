import { randomBytes } from "node:crypto";
import { hostname } from "node:os";

import {
  isGoogleCloudConnectorsEnabled,
  normalizeCloudConnectorId,
  validateCloudOwnerId,
} from "./cloud-connector-promotion.js";

/**
 * Wave 2 Phase D — 24/7 Cloud Briefings Client (`services/sync` wire contracts).
 *
 * Security invariants:
 * - Licence bearer token is attached strictly in the main process and never
 *   exposed to the renderer or error strings.
 * - Matches `services/sync` endpoints byte-for-byte:
 *   - `GET /v1/cloud-briefings` -> `{ briefings }`
 *   - `PUT /v1/cloud-briefings/:id` -> `{ ok: true, briefing }`
 *   - `DELETE /v1/cloud-briefings/:id` -> `{ ok: true, deleted: true }`
 *   - `GET /v1/cloud-briefings/runs?limit=20` -> `{ runs }`
 *   - `POST /v1/cloud-briefings/:id/run-now` -> `{ ok: true, run, push }`
 * - Enforces Google Workspace CASA gate locally before calling the server.
 */

export type CloudBriefingScheduleKindV1 = "daily" | "weekdays" | "weekly";

export interface CloudBriefingRecordV1 {
  readonly createdAt?: string;
  readonly dayOfWeek?: number | null;
  readonly enabled: boolean;
  readonly hourUtc: number;
  readonly id: string;
  readonly includeConnectorIds: readonly string[];
  readonly includeWeather: boolean;
  readonly lastRunAt?: string | null;
  readonly localHour?: number;
  readonly localMinute?: number;
  readonly minuteUtc: number;
  readonly nextRunAt?: string | null;
  readonly pausedReason?: string | null;
  readonly promptTemplate?: string | null;
  readonly scheduleKind: CloudBriefingScheduleKindV1;
  readonly timezone?: string;
  readonly title: string;
  readonly updatedAt?: string;
  readonly weatherLocation?: string | null;
}

export interface CloudBriefingSaveInputV1 {
  readonly dayOfWeek?: number | null;
  readonly enabled?: boolean;
  readonly hourUtc?: number;
  readonly id?: string;
  readonly includeConnectorIds?: readonly string[];
  readonly includeWeather?: boolean;
  readonly localHour?: number;
  readonly localMinute?: number;
  readonly minuteUtc?: number;
  readonly promptTemplate?: string | null;
  readonly scheduleKind: CloudBriefingScheduleKindV1;
  readonly timezone?: string;
  readonly title: string;
  readonly weatherLocation?: string | null;
}

export interface CloudBriefingRunRecordV1 {
  readonly briefingId: string;
  readonly contentMarkdown: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly runId: string;
  readonly status: "completed" | "failed" | "partial" | "skipped";
  readonly title: string;
}

export interface CloudBriefingPushSummaryV1 {
  readonly configured?: boolean;
  readonly failed: number;
  readonly sent: number;
  readonly skippedQuietHours: number;
}

export interface CloudBriefingsAuthV1 {
  readonly deviceName?: string;
  readonly fetcher?: typeof fetch;
  readonly googleCloudConnectorsEnabled?: boolean;
  readonly licenceToken: string;
  readonly ownerId?: string;
  readonly platform?: "linux" | "macos" | "windows";
  readonly serviceUrl: string;
  readonly timeoutMs?: number;
}

export interface ValidatedCloudBriefingSaveV1 {
  readonly body: {
    readonly dayOfWeek?: number;
    readonly enabled: boolean;
    readonly hourUtc: number;
    readonly includeConnectorIds: readonly string[];
    readonly includeWeather: boolean;
    readonly localHour?: number;
    readonly localMinute?: number;
    readonly minuteUtc: number;
    readonly promptTemplate?: string;
    readonly scheduleKind: CloudBriefingScheduleKindV1;
    readonly timezone: string;
    readonly title: string;
    readonly weatherLocation?: string;
  };
  readonly id: string;
}

const VALID_SCHEDULE_KINDS: ReadonlySet<CloudBriefingScheduleKindV1> = new Set([
  "daily",
  "weekdays",
  "weekly",
]);

const VALID_BRIEFING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const DEFAULT_CRUD_TIMEOUT_MS = 15_000;
const DEFAULT_RUN_NOW_TIMEOUT_MS = 30_000;

function normalizeServiceOrigin(serviceUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(serviceUrl.trim());
  } catch {
    throw new TypeError("Teyrin Cloud service URL is invalid.");
  }
  if (parsed.protocol !== "https:") {
    throw new TypeError("Teyrin Cloud service URL must use HTTPS.");
  }
  return parsed.origin;
}

function defaultPlatform(): "linux" | "macos" | "windows" {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function defaultDeviceName(): string {
  const raw = hostname()
    .trim()
    .replace(/\.local$/iu, "");
  return (raw || "My computer").slice(0, 60);
}

function buildAuthHeaders(auth: CloudBriefingsAuthV1): Record<string, string> {
  const token = auth.licenceToken.trim();
  if (!token) {
    throw new Error("Sign in to Teyrin Cloud to manage 24/7 cloud briefings.");
  }
  const ownerId =
    auth.ownerId !== undefined ? validateCloudOwnerId(auth.ownerId) : undefined;
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-Teyrin-Device-Name": (
      auth.deviceName?.trim() || defaultDeviceName()
    ).slice(0, 60),
    ...(ownerId ? { "X-Teyrin-Owner-Id": ownerId } : {}),
    "X-Teyrin-Platform": auth.platform ?? defaultPlatform(),
  };
}

function validateIanaTimezone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) {
    throw new TypeError("Timezone must be between 1 and 80 characters.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
  } catch {
    throw new TypeError("Timezone must be a valid IANA timezone identifier.");
  }
  return trimmed;
}

/**
 * Computes approximate UTC hour/minute for a local wall-clock time in an IANA
 * timezone on the current date so legacy consumers always receive valid
 * `hourUtc`/`minuteUtc` alongside DST-safe `localHour`/`localMinute`/`timezone`.
 */
function approximateUtcFromLocalTime(
  localHour: number,
  localMinute: number,
  timezone: string,
): { readonly hourUtc: number; readonly minuteUtc: number } {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      hour12: false,
      minute: "2-digit",
      timeZone: timezone,
      timeZoneName: "shortOffset",
    }).formatToParts(now);
    const tzName = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT";
    const match = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/u.exec(tzName);
    let offsetMinutes = 0;
    if (match) {
      const sign = match[1] === "-" ? -1 : 1;
      const hrs = Number(match[2] ?? "0");
      const mins = Number(match[3] ?? "0");
      offsetMinutes = sign * (hrs * 60 + mins);
    }
    const totalMinutes =
      (((localHour * 60 + localMinute - offsetMinutes) % 1_440) + 1_440) %
      1_440;
    return {
      hourUtc: Math.floor(totalMinutes / 60),
      minuteUtc: totalMinutes % 60,
    };
  } catch {
    return { hourUtc: localHour, minuteUtc: localMinute };
  }
}

export function normalizeCloudBriefingId(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new TypeError("Cloud briefing identifier must be a string.");
  }
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === "runs" || !VALID_BRIEFING_ID_RE.test(trimmed)) {
    throw new TypeError("Cloud briefing identifier is invalid.");
  }
  return trimmed;
}

export function clampCloudBriefingRunsLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return 20;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new TypeError("Briefing runs limit must be a number.");
  }
  return Math.min(50, Math.max(1, Math.floor(raw)));
}

export function validateCloudBriefingSaveInput(
  raw: unknown,
  options?: { readonly googleCloudConnectorsEnabled?: boolean },
): ValidatedCloudBriefingSaveV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("Cloud briefing details are required.");
  }
  const input = raw as Record<string, unknown>;

  const id =
    input["id"] !== undefined && input["id"] !== null && input["id"] !== ""
      ? normalizeCloudBriefingId(input["id"])
      : `brief_${randomBytes(8).toString("hex")}`;

  const rawTitle =
    typeof input["title"] === "string" ? input["title"].trim() : "";
  if (!rawTitle || rawTitle.length > 120) {
    throw new TypeError(
      "Give your cloud briefing a title between 1 and 120 characters.",
    );
  }

  const scheduleKind = input["scheduleKind"];
  if (
    typeof scheduleKind !== "string" ||
    !VALID_SCHEDULE_KINDS.has(scheduleKind as CloudBriefingScheduleKindV1)
  ) {
    throw new TypeError("Schedule cadence must be daily, weekdays, or weekly.");
  }

  const hasLocalHour =
    input["localHour"] !== undefined && input["localHour"] !== null;
  const hasLocalMinute =
    input["localMinute"] !== undefined && input["localMinute"] !== null;
  const hasHourUtc =
    input["hourUtc"] !== undefined && input["hourUtc"] !== null;
  const hasMinuteUtc =
    input["minuteUtc"] !== undefined && input["minuteUtc"] !== null;

  let localHour: number | undefined;
  let localMinute: number | undefined;
  if (hasLocalHour || hasLocalMinute) {
    const rawLocalHour = input["localHour"];
    if (
      typeof rawLocalHour !== "number" ||
      !Number.isInteger(rawLocalHour) ||
      rawLocalHour < 0 ||
      rawLocalHour > 23
    ) {
      throw new TypeError(
        "Briefing local hour must be a whole number from 0 to 23.",
      );
    }
    const rawLocalMinute = input["localMinute"];
    if (
      typeof rawLocalMinute !== "number" ||
      !Number.isInteger(rawLocalMinute) ||
      rawLocalMinute < 0 ||
      rawLocalMinute > 59
    ) {
      throw new TypeError(
        "Briefing local minute must be a whole number from 0 to 59.",
      );
    }
    localHour = rawLocalHour;
    localMinute = rawLocalMinute;
  }

  let hourUtc: number | undefined;
  let minuteUtc: number | undefined;
  if (hasHourUtc || hasMinuteUtc) {
    const rawHourUtc = input["hourUtc"];
    if (
      typeof rawHourUtc !== "number" ||
      !Number.isInteger(rawHourUtc) ||
      rawHourUtc < 0 ||
      rawHourUtc > 23
    ) {
      throw new TypeError(
        "Briefing UTC hour must be a whole number from 0 to 23.",
      );
    }
    const rawMinuteUtc = input["minuteUtc"];
    if (
      typeof rawMinuteUtc !== "number" ||
      !Number.isInteger(rawMinuteUtc) ||
      rawMinuteUtc < 0 ||
      rawMinuteUtc > 59
    ) {
      throw new TypeError(
        "Briefing UTC minute must be a whole number from 0 to 59.",
      );
    }
    hourUtc = rawHourUtc;
    minuteUtc = rawMinuteUtc;
  }

  if (
    (localHour === undefined || localMinute === undefined) &&
    (hourUtc === undefined || minuteUtc === undefined)
  ) {
    throw new TypeError(
      "Briefing schedule requires localHour/localMinute or hourUtc/minuteUtc.",
    );
  }

  let dayOfWeek: number | undefined;
  if (input["dayOfWeek"] !== undefined && input["dayOfWeek"] !== null) {
    const rawDay = input["dayOfWeek"];
    if (
      typeof rawDay !== "number" ||
      !Number.isInteger(rawDay) ||
      rawDay < 0 ||
      rawDay > 6
    ) {
      throw new TypeError("Day of week must be a whole number from 0 to 6.");
    }
    dayOfWeek = rawDay;
  } else if (scheduleKind === "weekly") {
    dayOfWeek = 1;
  }

  let timezone = "UTC";
  if (input["timezone"] !== undefined && input["timezone"] !== null) {
    if (typeof input["timezone"] !== "string") {
      throw new TypeError("Timezone must be a string.");
    }
    if (input["timezone"].trim()) {
      timezone = validateIanaTimezone(input["timezone"]);
    }
  }

  if (
    localHour !== undefined &&
    localMinute !== undefined &&
    (hourUtc === undefined || minuteUtc === undefined)
  ) {
    const approx = approximateUtcFromLocalTime(
      localHour,
      localMinute,
      timezone,
    );
    hourUtc = approx.hourUtc;
    minuteUtc = approx.minuteUtc;
  }

  const resolvedHourUtc = hourUtc ?? localHour ?? 8;
  const resolvedMinuteUtc = minuteUtc ?? localMinute ?? 0;

  const enabled =
    input["enabled"] === undefined ? true : input["enabled"] === true;
  const includeWeather = input["includeWeather"] === true;

  let weatherLocation: string | undefined;
  if (
    input["weatherLocation"] !== undefined &&
    input["weatherLocation"] !== null
  ) {
    if (typeof input["weatherLocation"] !== "string") {
      throw new TypeError("Weather location must be a string.");
    }
    const trimmedLoc = input["weatherLocation"].trim();
    if (trimmedLoc.length > 120) {
      throw new TypeError("Weather location must be at most 120 characters.");
    }
    if (trimmedLoc) weatherLocation = trimmedLoc;
  }

  const includeConnectorIds: string[] = [];
  if (
    input["includeConnectorIds"] !== undefined &&
    input["includeConnectorIds"] !== null
  ) {
    if (
      !Array.isArray(input["includeConnectorIds"]) ||
      input["includeConnectorIds"].length > 20
    ) {
      throw new TypeError(
        "Connector selection must contain at most 20 connectors.",
      );
    }
    const seen = new Set<string>();
    const googleAllowed = isGoogleCloudConnectorsEnabled(
      options?.googleCloudConnectorsEnabled,
    );
    for (const rawConnector of input["includeConnectorIds"]) {
      if (typeof rawConnector !== "string" || !rawConnector.trim()) {
        throw new TypeError("Connector identifiers must be non-empty strings.");
      }
      const normalized = normalizeCloudConnectorId(rawConnector);
      if (normalized === "google_workspace" && !googleAllowed) {
        throw new Error(
          "Google Workspace stays desktop-only until Google Cloud (CASA) verification is enabled.",
        );
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        includeConnectorIds.push(normalized);
      }
    }
  }

  let promptTemplate: string | undefined;
  if (
    input["promptTemplate"] !== undefined &&
    input["promptTemplate"] !== null
  ) {
    if (typeof input["promptTemplate"] !== "string") {
      throw new TypeError("Briefing instructions must be a string.");
    }
    const trimmedPrompt = input["promptTemplate"].trim();
    if (trimmedPrompt.length > 1_000) {
      throw new TypeError(
        "Briefing instructions must be at most 1000 characters.",
      );
    }
    if (trimmedPrompt) promptTemplate = trimmedPrompt;
  }

  return {
    body: {
      ...(dayOfWeek !== undefined ? { dayOfWeek } : {}),
      enabled,
      hourUtc: resolvedHourUtc,
      includeConnectorIds,
      includeWeather,
      ...(localHour !== undefined ? { localHour } : {}),
      ...(localMinute !== undefined ? { localMinute } : {}),
      minuteUtc: resolvedMinuteUtc,
      ...(promptTemplate !== undefined ? { promptTemplate } : {}),
      scheduleKind: scheduleKind as CloudBriefingScheduleKindV1,
      timezone,
      title: rawTitle,
      ...(weatherLocation !== undefined ? { weatherLocation } : {}),
    },
    id,
  };
}

async function readSafeErrorMessage(
  response: Response,
  fallback: string,
): Promise<{ readonly code?: string; readonly message: string }> {
  try {
    const parsed = (await response.json()) as {
      readonly error?: unknown;
      readonly message?: unknown;
    };
    const code = typeof parsed.error === "string" ? parsed.error : undefined;
    const message =
      typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message.trim().slice(0, 240)
        : undefined;
    return {
      ...(code ? { code } : {}),
      message: message ?? `${fallback} (HTTP ${response.status}).`,
    };
  } catch {
    return { message: `${fallback} (HTTP ${response.status}).` };
  }
}

async function fetchWithTimeout(
  auth: CloudBriefingsAuthV1,
  url: string,
  init: RequestInit,
  defaultTimeoutMs: number,
): Promise<Response> {
  const timeoutMs =
    typeof auth.timeoutMs === "number" &&
    Number.isFinite(auth.timeoutMs) &&
    auth.timeoutMs > 0
      ? Math.min(60_000, Math.max(500, Math.floor(auth.timeoutMs)))
      : defaultTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const fetcher = auth.fetcher ?? fetch;
    return await fetcher(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** `GET /v1/cloud-briefings` -> `{ briefings }` */
export async function listCloudBriefings(
  auth: CloudBriefingsAuthV1,
): Promise<{ readonly briefings: readonly CloudBriefingRecordV1[] }> {
  const origin = normalizeServiceOrigin(auth.serviceUrl);
  const response = await fetchWithTimeout(
    auth,
    `${origin}/v1/cloud-briefings`,
    {
      headers: buildAuthHeaders(auth),
      method: "GET",
    },
    DEFAULT_CRUD_TIMEOUT_MS,
  );
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not load cloud briefings",
    );
    throw new Error(err.message);
  }
  const parsed = (await response.json()) as {
    readonly briefings?: readonly CloudBriefingRecordV1[];
  };
  return {
    briefings: Array.isArray(parsed.briefings) ? parsed.briefings : [],
  };
}

/** `PUT /v1/cloud-briefings/:id` -> `{ ok: true, briefing }` */
export async function saveCloudBriefing(
  auth: CloudBriefingsAuthV1,
  input: CloudBriefingSaveInputV1,
): Promise<{
  readonly briefing: CloudBriefingRecordV1;
  readonly ok: true;
}> {
  const origin = normalizeServiceOrigin(auth.serviceUrl);
  const validated = validateCloudBriefingSaveInput(input, {
    ...(auth.googleCloudConnectorsEnabled !== undefined
      ? { googleCloudConnectorsEnabled: auth.googleCloudConnectorsEnabled }
      : {}),
  });
  const response = await fetchWithTimeout(
    auth,
    `${origin}/v1/cloud-briefings/${encodeURIComponent(validated.id)}`,
    {
      body: JSON.stringify(validated.body),
      headers: buildAuthHeaders(auth),
      method: "PUT",
    },
    DEFAULT_CRUD_TIMEOUT_MS,
  );
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not save cloud briefing",
    );
    if (err.code === "google_cloud_connectors_disabled") {
      throw new Error(
        "Google Workspace stays desktop-only until Google Cloud (CASA) verification is enabled on Teyrin Cloud.",
      );
    }
    throw new Error(err.message);
  }
  const parsed = (await response.json()) as {
    readonly briefing?: CloudBriefingRecordV1;
    readonly ok?: boolean;
  };
  if (parsed.ok !== true || !parsed.briefing) {
    throw new Error("Teyrin Cloud returned an unexpected briefing response.");
  }
  return {
    briefing: parsed.briefing,
    ok: true,
  };
}

/** `DELETE /v1/cloud-briefings/:id` -> `{ ok: true, deleted: true }` */
export async function deleteCloudBriefing(
  auth: CloudBriefingsAuthV1,
  id: string,
): Promise<{ readonly deleted: true; readonly ok: true }> {
  const origin = normalizeServiceOrigin(auth.serviceUrl);
  const cleanId = normalizeCloudBriefingId(id);
  const response = await fetchWithTimeout(
    auth,
    `${origin}/v1/cloud-briefings/${encodeURIComponent(cleanId)}`,
    {
      headers: buildAuthHeaders(auth),
      method: "DELETE",
    },
    DEFAULT_CRUD_TIMEOUT_MS,
  );
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not delete cloud briefing",
    );
    throw new Error(err.message);
  }
  const parsed = (await response.json()) as {
    readonly deleted?: boolean;
    readonly ok?: boolean;
  };
  if (parsed.ok !== true) {
    throw new Error("Teyrin Cloud could not confirm briefing deletion.");
  }
  return {
    deleted: parsed.deleted !== false ? true : true,
    ok: true,
  };
}

/** `GET /v1/cloud-briefings/runs?limit=20` -> `{ runs }` */
export async function listCloudBriefingRuns(
  auth: CloudBriefingsAuthV1,
  limit = 20,
): Promise<{ readonly runs: readonly CloudBriefingRunRecordV1[] }> {
  const origin = normalizeServiceOrigin(auth.serviceUrl);
  const safeLimit = clampCloudBriefingRunsLimit(limit);
  const response = await fetchWithTimeout(
    auth,
    `${origin}/v1/cloud-briefings/runs?limit=${safeLimit}`,
    {
      headers: buildAuthHeaders(auth),
      method: "GET",
    },
    DEFAULT_CRUD_TIMEOUT_MS,
  );
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not load cloud briefing runs",
    );
    throw new Error(err.message);
  }
  const parsed = (await response.json()) as {
    readonly runs?: readonly CloudBriefingRunRecordV1[];
  };
  return {
    runs: Array.isArray(parsed.runs) ? parsed.runs : [],
  };
}

/** `POST /v1/cloud-briefings/:id/run-now` -> `{ ok: true, run, push }` */
export async function runCloudBriefingNow(
  auth: CloudBriefingsAuthV1,
  id: string,
): Promise<{
  readonly ok: true;
  readonly push: CloudBriefingPushSummaryV1;
  readonly run: CloudBriefingRunRecordV1;
}> {
  const origin = normalizeServiceOrigin(auth.serviceUrl);
  const cleanId = normalizeCloudBriefingId(id);
  const response = await fetchWithTimeout(
    auth,
    `${origin}/v1/cloud-briefings/${encodeURIComponent(cleanId)}/run-now`,
    {
      headers: buildAuthHeaders(auth),
      method: "POST",
    },
    DEFAULT_RUN_NOW_TIMEOUT_MS,
  );
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not run cloud briefing now",
    );
    throw new Error(err.message);
  }
  const parsed = (await response.json()) as {
    readonly ok?: boolean;
    readonly push?: CloudBriefingPushSummaryV1;
    readonly run?: CloudBriefingRunRecordV1;
  };
  if (parsed.ok !== true || !parsed.run) {
    throw new Error(
      "Teyrin Cloud returned an unexpected briefing run response.",
    );
  }
  return {
    ok: true,
    push: parsed.push ?? { failed: 0, sent: 0, skippedQuietHours: 0 },
    run: parsed.run,
  };
}
