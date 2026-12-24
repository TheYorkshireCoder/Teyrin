import { createHash } from "node:crypto";

import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type {
  DataClassification,
  JsonObject,
  SourceCitation,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

import {
  assertSafeCalendarUrl,
  redactCalendarSecrets,
  type PersonalCalendarAccountViewV1,
  type PersonalCalendarCredentialsV1,
  type PersonalCalendarStore,
} from "./personal-calendar-store.js";

const CALENDAR_CLASSIFICATION: DataClassification = "confidential";
const DEFAULT_MAX_RESULT_BYTES = 28_000;
const MAX_ICS_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_RRULE_OCCURRENCES = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  FR: 5,
  MO: 1,
  SA: 6,
  SU: 0,
  TH: 4,
  TU: 2,
  WE: 3,
};

export interface ParsedCalendarEventV1 {
  readonly allDay: boolean;
  readonly calendarId?: string;
  readonly calendarLabel?: string;
  readonly description?: string;
  readonly end: string;
  readonly location?: string;
  readonly start: string;
  readonly summary: string;
  readonly uid: string;
}

export interface CalendarConflictV1 {
  readonly first: ParsedCalendarEventV1;
  readonly second: ParsedCalendarEventV1;
}

export interface ParseIcsOptionsV1 {
  readonly calendarId?: string;
  readonly calendarLabel?: string;
  readonly rangeEnd?: Date | string;
  readonly rangeStart?: Date | string;
}

export interface PersonalCalendarToolContextV1 {
  readonly allowPrivateHosts?: boolean;
  readonly fetchImplementation?: typeof fetch;
  readonly maxResultBytes?: number;
  readonly now?: () => Date;
  readonly store: PersonalCalendarStore;
}

/**
 * Zero-dependency RFC 5545 `.ics` parser supporting VEVENTs, folded lines,
 * UTC/local/all-day dates, and basic DAILY/WEEKLY RRULE expansion within a
 * requested date window.
 */
export function parseIcsEvents(
  icsText: string,
  options: ParseIcsOptionsV1 = {},
): readonly ParsedCalendarEventV1[] {
  const rangeStartMs = options.rangeStart
    ? parseRangeBound(options.rangeStart, false)
    : undefined;
  const rangeEndMs = options.rangeEnd
    ? parseRangeBound(options.rangeEnd, true)
    : undefined;

  const rawBlocks = extractIcsTextBlocks(icsText);
  const events: ParsedCalendarEventV1[] = [];

  for (const block of rawBlocks) {
    const lines = unfoldIcsLines(block);
    let inEvent = false;
    let current: Record<string, { params: string; value: string }> = {};

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.toUpperCase() === "BEGIN:VEVENT") {
        inEvent = true;
        current = {};
        continue;
      }
      if (trimmed.toUpperCase() === "END:VEVENT") {
        if (inEvent) {
          const parsed = buildEventsFromProperties(
            current,
            rangeStartMs,
            rangeEndMs,
            options.calendarId,
            options.calendarLabel,
          );
          events.push(...parsed);
        }
        inEvent = false;
        current = {};
        continue;
      }
      if (!inEvent) continue;

      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) continue;
      const head = trimmed.slice(0, colonIdx);
      const value = trimmed.slice(colonIdx + 1);
      const semiIdx = head.indexOf(";");
      const propName = (semiIdx >= 0 ? head.slice(0, semiIdx) : head)
        .trim()
        .toUpperCase();
      const params = semiIdx >= 0 ? head.slice(semiIdx + 1) : "";
      if (!current[propName]) {
        current[propName] = { params, value };
      }
    }
  }

  events.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return events;
}

/**
 * Detects overlapping timed events across one or more calendars.
 */
export function detectCalendarConflicts(
  events: readonly ParsedCalendarEventV1[],
): readonly CalendarConflictV1[] {
  const timed = events
    .filter((event) => !event.allDay)
    .map((event) => ({
      endMs: Date.parse(event.end),
      event,
      startMs: Date.parse(event.start),
    }))
    .filter(
      (item) =>
        Number.isFinite(item.startMs) &&
        Number.isFinite(item.endMs) &&
        item.endMs > item.startMs,
    )
    .sort((a, b) => a.startMs - b.startMs);

  const conflicts: CalendarConflictV1[] = [];
  for (let i = 0; i < timed.length; i += 1) {
    const first = timed[i]!;
    for (let j = i + 1; j < timed.length; j += 1) {
      const second = timed[j]!;
      if (second.startMs >= first.endMs) break;
      conflicts.push({ first: first.event, second: second.event });
    }
  }
  return conflicts;
}

/**
 * Builds read-only multi-account personal & work calendar tools.
 * Returns `[]` when no calendars are configured.
 */
export function buildPersonalCalendarTools(
  context: PersonalCalendarToolContextV1,
): readonly TrustedChatToolV1[] {
  if (context.store.list().length === 0) {
    return [];
  }

  const maxResultBytes = context.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
  const fetchFn = context.fetchImplementation ?? fetch;
  const nowFn = context.now ?? (() => new Date());

  const listAccountsTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "List all connected personal and work calendars (id, label, provider, email, and sync status).",
      inputSchema: {
        additionalProperties: false,
        properties: {},
        type: "object",
      },
      name: "calendar.list_accounts",
    },
    deriveResultClassification: (record) =>
      record.classification ?? CALENDAR_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: "Listing connected calendars…",
    maxResultBytes,
    name: "calendar.list_accounts",
    async execute(): Promise<TrustedChatToolResultV1> {
      const accounts = context.store.list();
      if (accounts.length === 0) {
        return {
          classification: CALENDAR_CLASSIFICATION,
          content: "No personal or work calendars are connected.",
          status: "success",
        };
      }
      const lines = accounts.map(
        (acct) =>
          `- [Calendar: ${acct.label}] id=${acct.id} provider=${acct.provider}${acct.email ? ` email=${acct.email}` : ""} status=${acct.status}`,
      );
      return {
        classification: CALENDAR_CLASSIFICATION,
        content: `Connected calendars (${accounts.length}):\n${lines.join("\n")}`,
        status: "success",
      };
    },
  };

  const listAllEventsTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "Fetch and merge calendar events across ALL connected personal and work calendars (or one named calendar) for a date range, sorted chronologically, tagged with [Calendar: <label>], and flagging any overlapping/conflicting events.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          calendar: {
            description:
              "Optional calendar ID, label, or email to filter to a single calendar. Omit to merge all connected calendars.",
            maxLength: 320,
            minLength: 1,
            type: "string",
          },
          end_date: {
            description:
              "End of date range in ISO-8601 format (e.g. 2026-05-07 or 2026-05-07T23:59:59Z). Defaults to 7 days after start_date.",
            maxLength: 64,
            minLength: 8,
            type: "string",
          },
          start_date: {
            description:
              "Start of date range in ISO-8601 format (e.g. 2026-05-01 or 2026-05-01T00:00:00Z). Defaults to start of today UTC.",
            maxLength: 64,
            minLength: 8,
            type: "string",
          },
        },
        type: "object",
      },
      name: "calendar.list_all_events",
    },
    deriveResultClassification: (record) =>
      record.classification ?? CALENDAR_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: "Fetching calendar events…",
    maxResultBytes,
    name: "calendar.list_all_events",
    async execute(args, signal): Promise<TrustedChatToolResultV1> {
      const calendarQuery = optionalStringArg(args, "calendar", 320);
      const startArg = optionalStringArg(args, "start_date", 64);
      const endArg = optionalStringArg(args, "end_date", 64);

      const now = nowFn();
      const defaultStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      );
      const rangeStartMs = startArg
        ? parseRangeBound(startArg, false)
        : defaultStart.getTime();
      if (rangeStartMs === undefined) {
        throw new TypeError(`Invalid start_date: "${startArg}"`);
      }
      const rangeEndMs = endArg
        ? parseRangeBound(endArg, true)
        : rangeStartMs + 7 * DAY_MS - 1;
      if (rangeEndMs === undefined) {
        throw new TypeError(`Invalid end_date: "${endArg}"`);
      }
      if (rangeEndMs < rangeStartMs) {
        throw new TypeError("end_date must be on or after start_date.");
      }

      let targets: readonly PersonalCalendarAccountViewV1[];
      if (calendarQuery) {
        const matched = context.store.findAccount(calendarQuery);
        if (!matched) {
          throw new Error(
            `No connected calendar matched "${calendarQuery}". Use calendar.list_accounts to see connected calendars.`,
          );
        }
        targets = [matched];
      } else {
        targets = context.store.list();
      }

      if (targets.length === 0) {
        return {
          classification: CALENDAR_CLASSIFICATION,
          content: "No personal or work calendars are connected.",
          status: "success",
        };
      }

      const settled = await Promise.allSettled(
        targets.map(async (acct) => {
          const icsText = await context.store.withCredentials(
            acct.id,
            async (creds) =>
              fetchCalendarIcs(creds, fetchFn, {
                allowPrivateHosts: context.allowPrivateHosts,
                signal,
              }),
          );
          const events = parseIcsEvents(icsText, {
            calendarId: acct.id,
            calendarLabel: acct.label,
            rangeEnd: new Date(rangeEndMs),
            rangeStart: new Date(rangeStartMs),
          });
          context.store.markSynced(acct.id, true);
          return { acct, events };
        }),
      );

      const merged: ParsedCalendarEventV1[] = [];
      const errors: string[] = [];

      for (let i = 0; i < settled.length; i += 1) {
        const entry = settled[i]!;
        const acct = targets[i]!;
        if (entry.status === "rejected") {
          const message =
            entry.reason instanceof Error
              ? entry.reason.message
              : "Calendar fetch failed.";
          context.store.markSynced(acct.id, false, message);
          errors.push(`[Calendar: ${acct.label}] Error: ${message}`);
          continue;
        }
        merged.push(...entry.value.events);
      }

      merged.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));

      if (merged.length === 0 && errors.length > 0) {
        return {
          classification: CALENDAR_CLASSIFICATION,
          content: errors.join("\n"),
          status: "error",
        };
      }

      if (merged.length === 0) {
        const startIso = new Date(rangeStartMs).toISOString();
        const endIso = new Date(rangeEndMs).toISOString();
        return {
          classification: CALENDAR_CLASSIFICATION,
          content: `No events found between ${startIso} and ${endIso}.`,
          status: "success",
        };
      }

      const conflicts = detectCalendarConflicts(merged);
      const conflictEventKeys = new Set<string>();
      for (const pair of conflicts) {
        conflictEventKeys.add(eventKey(pair.first));
        conflictEventKeys.add(eventKey(pair.second));
      }

      const blocks: string[] = [];
      const citations: SourceCitation[] = [];

      for (const event of merged) {
        const calLabel = event.calendarLabel ?? "Calendar";
        const citation = calendarCitation(event);
        citations.push(citation);
        const conflictTag = conflictEventKeys.has(eventKey(event))
          ? " [CONFLICT]"
          : "";
        const timeRange = event.allDay
          ? `${event.start.slice(0, 10)} (All day)`
          : `${event.start} → ${event.end}`;
        const lines = [
          `[source:${citation.sourceId}] [Calendar: ${calLabel}]${conflictTag} ${event.summary}`,
          `When: ${timeRange}`,
        ];
        if (event.location) lines.push(`Location: ${event.location}`);
        if (event.description) {
          lines.push(`Notes: ${event.description.slice(0, 400)}`);
        }
        blocks.push(lines.join("\n"));
      }

      const sections: string[] = [blocks.join("\n\n")];
      if (conflicts.length > 0) {
        const conflictLines = conflicts.map(
          (pair) =>
            `- [Calendar: ${pair.first.calendarLabel ?? "Calendar"}] "${pair.first.summary}" (${pair.first.start} → ${pair.first.end}) overlaps with [Calendar: ${pair.second.calendarLabel ?? "Calendar"}] "${pair.second.summary}" (${pair.second.start} → ${pair.second.end})`,
        );
        sections.push(
          `Conflicts detected (${conflicts.length}):\n${conflictLines.join("\n")}`,
        );
      }
      if (errors.length > 0) {
        sections.push(`Warnings:\n${errors.join("\n")}`);
      }

      let content = sections.join("\n\n");
      if (Buffer.byteLength(content, "utf8") > maxResultBytes - 64) {
        content = `${truncateUtf8(content, maxResultBytes - 84)}\n[cut to fit]`;
      }

      return {
        citations,
        classification: CALENDAR_CLASSIFICATION,
        content,
        status: "success",
      };
    },
  };

  return [listAccountsTool, listAllEventsTool];
}

async function fetchCalendarIcs(
  creds: PersonalCalendarCredentialsV1,
  fetchFn: typeof fetch,
  options: {
    readonly allowPrivateHosts?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<string> {
  const safeUrl = assertSafeCalendarUrl(creds.url, {
    ...(options.allowPrivateHosts !== undefined
      ? { allowPrivateHosts: options.allowPrivateHosts }
      : {}),
  });

  const headers: Record<string, string> = {
    Accept: "text/calendar, application/xml, text/xml;q=0.9, */*;q=0.1",
  };
  if (creds.username && creds.password) {
    const basic = Buffer.from(
      `${creds.username}:${creds.password}`,
      "utf8",
    ).toString("base64");
    headers["Authorization"] = `Basic ${basic}`;
  }

  let response: Response | undefined;
  let fetchErrorMessage: string | undefined;
  try {
    response = await fetchFn(safeUrl, {
      headers,
      method: "GET",
      redirect: "error",
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Network error";
    fetchErrorMessage = redactCalendarSecrets(msg, [creds.url, creds.password]);
  }
  if (!response) {
    throw new Error(fetchErrorMessage ?? "Network error");
  }

  if (!response.ok) {
    throw new Error(`Calendar server returned HTTP ${response.status}.`);
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_ICS_RESPONSE_BYTES) {
    throw new Error("Calendar feed exceeded 5 MB size limit.");
  }
  return text;
}

function extractIcsTextBlocks(raw: string): readonly string[] {
  // Support CalDAV XML multistatus responses containing <calendar-data> blocks.
  const calDataMatches: string[] = [];
  const regex =
    /<(?:[a-z0-9_-]+:)?calendar-data[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?calendar-data>/giu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    calDataMatches.push(decodeXmlEntities(match[1]!));
  }
  if (calDataMatches.length > 0) {
    return calDataMatches;
  }
  return [raw];
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

function unfoldIcsLines(text: string): readonly string[] {
  const normalized = text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const rawLines = normalized.split("\n");
  const unfolded: string[] = [];
  for (const line of rawLines) {
    if (
      (line.startsWith(" ") || line.startsWith("\t")) &&
      unfolded.length > 0
    ) {
      unfolded[unfolded.length - 1] =
        `${unfolded[unfolded.length - 1]!}${line.slice(1)}`;
    } else {
      unfolded.push(line);
    }
  }
  return unfolded;
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/giu, "\n")
    .replace(/\\,/gu, ",")
    .replace(/\\;/gu, ";")
    .replace(/\\\\/gu, "\\");
}

function parseIcsDate(
  rawValue: string,
  params: string,
): { readonly allDay: boolean; readonly ms: number } | undefined {
  const value = rawValue.trim();
  const isDateOnly = /VALUE=DATE\b/iu.test(params) || /^\d{8}$/u.test(value);
  if (isDateOnly) {
    const match = /^(\d{4})(\d{2})(\d{2})$/u.exec(value);
    if (!match) return undefined;
    const ms = Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      0,
      0,
      0,
    );
    return { allDay: true, ms };
  }

  const dtMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/u.exec(
    value,
  );
  if (!dtMatch) {
    const fallback = Date.parse(value);
    return Number.isFinite(fallback)
      ? { allDay: false, ms: fallback }
      : undefined;
  }

  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]) - 1;
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = Number(dtMatch[6]);
  const isUtc = dtMatch[7] === "Z";

  const ms = isUtc
    ? Date.UTC(year, month, day, hour, minute, second)
    : Date.UTC(year, month, day, hour, minute, second);
  return { allDay: false, ms };
}

function parseRangeBound(
  value: Date | string,
  isEnd: boolean,
): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) {
    const ms = Date.parse(
      isEnd ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`,
    );
    return Number.isFinite(ms) ? ms : undefined;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : undefined;
}

function buildEventsFromProperties(
  props: Record<string, { params: string; value: string }>,
  rangeStartMs: number | undefined,
  rangeEndMs: number | undefined,
  calendarId?: string,
  calendarLabel?: string,
): readonly ParsedCalendarEventV1[] {
  const statusProp = props["STATUS"]?.value.trim().toUpperCase();
  if (statusProp === "CANCELLED") return [];

  const dtStartProp = props["DTSTART"];
  if (!dtStartProp) return [];
  const parsedStart = parseIcsDate(dtStartProp.value, dtStartProp.params);
  if (!parsedStart) return [];

  const dtEndProp = props["DTEND"];
  const parsedEnd = dtEndProp
    ? parseIcsDate(dtEndProp.value, dtEndProp.params)
    : undefined;
  const durationMs = parsedEnd
    ? Math.max(0, parsedEnd.ms - parsedStart.ms)
    : parsedStart.allDay
      ? DAY_MS
      : 60 * 60 * 1000;

  const summary = props["SUMMARY"]
    ? unescapeIcsText(props["SUMMARY"].value.trim())
    : "(Untitled event)";
  const location = props["LOCATION"]
    ? unescapeIcsText(props["LOCATION"].value.trim())
    : undefined;
  const description = props["DESCRIPTION"]
    ? unescapeIcsText(props["DESCRIPTION"].value.trim())
    : undefined;
  const uid =
    props["UID"]?.value.trim() ||
    `${summary}:${new Date(parsedStart.ms).toISOString()}`;

  const rruleProp = props["RRULE"]?.value.trim();
  const occurrenceStarts = rruleProp
    ? expandRrule(parsedStart.ms, rruleProp, rangeStartMs, rangeEndMs)
    : [parsedStart.ms];

  const results: ParsedCalendarEventV1[] = [];
  for (const occStartMs of occurrenceStarts) {
    const occEndMs = occStartMs + durationMs;
    if (rangeStartMs !== undefined && occEndMs <= rangeStartMs) {
      continue;
    }
    if (rangeEndMs !== undefined && occStartMs > rangeEndMs) {
      continue;
    }
    results.push({
      allDay: parsedStart.allDay,
      ...(calendarId !== undefined ? { calendarId } : {}),
      ...(calendarLabel !== undefined ? { calendarLabel } : {}),
      ...(description ? { description } : {}),
      end: new Date(occEndMs).toISOString(),
      ...(location ? { location } : {}),
      start: new Date(occStartMs).toISOString(),
      summary,
      uid,
    });
  }
  return results;
}

function expandRrule(
  dtStartMs: number,
  rruleText: string,
  rangeStartMs: number | undefined,
  rangeEndMs: number | undefined,
): readonly number[] {
  const parts: Record<string, string> = {};
  for (const token of rruleText.split(";")) {
    const eq = token.indexOf("=");
    if (eq <= 0) continue;
    parts[token.slice(0, eq).trim().toUpperCase()] = token
      .slice(eq + 1)
      .trim()
      .toUpperCase();
  }

  const freq = parts["FREQ"];
  if (freq !== "DAILY" && freq !== "WEEKLY") {
    return [dtStartMs];
  }

  const interval = Math.max(
    1,
    Number.parseInt(parts["INTERVAL"] ?? "1", 10) || 1,
  );
  const count = parts["COUNT"]
    ? Math.max(
        1,
        Math.min(
          MAX_RRULE_OCCURRENCES,
          Number.parseInt(parts["COUNT"], 10) || 1,
        ),
      )
    : undefined;
  const untilParsed = parts["UNTIL"]
    ? parseIcsDate(parts["UNTIL"], "")
    : undefined;
  const hardEndMs = Math.min(
    untilParsed?.ms ?? Number.POSITIVE_INFINITY,
    rangeEndMs ?? dtStartMs + 90 * DAY_MS,
  );

  const results: number[] = [];
  let generated = 0;

  if (freq === "DAILY") {
    let cursor = dtStartMs;
    while (cursor <= hardEndMs && generated < MAX_RRULE_OCCURRENCES) {
      if (count !== undefined && generated >= count) break;
      if (rangeStartMs === undefined || cursor >= rangeStartMs - DAY_MS) {
        results.push(cursor);
      }
      generated += 1;
      cursor += interval * DAY_MS;
    }
    return results;
  }

  // WEEKLY recurrence with optional BYDAY (e.g. BYDAY=MO,WE,FR)
  const startDate = new Date(dtStartMs);
  const byDayTokens = parts["BYDAY"]
    ? parts["BYDAY"]
        .split(",")
        .map((d) => WEEKDAY_MAP[d.trim()])
        .filter((d): d is number => d !== undefined)
    : [startDate.getUTCDay()];
  const targetDays = [...new Set(byDayTokens)].sort((a, b) => a - b);

  // Align to the Sunday of the starting week while keeping time-of-day.
  const weekBaseMs = dtStartMs - startDate.getUTCDay() * DAY_MS;
  let weekIndex = 0;

  while (generated < MAX_RRULE_OCCURRENCES) {
    const currentWeekStart = weekBaseMs + weekIndex * interval * 7 * DAY_MS;
    if (currentWeekStart > hardEndMs) break;

    for (const dayOfWeek of targetDays) {
      const candidate = currentWeekStart + dayOfWeek * DAY_MS;
      if (candidate < dtStartMs) continue;
      if (candidate > hardEndMs) break;
      if (count !== undefined && generated >= count) break;
      if (rangeStartMs === undefined || candidate >= rangeStartMs - DAY_MS) {
        results.push(candidate);
      }
      generated += 1;
      if (generated >= MAX_RRULE_OCCURRENCES) break;
    }
    if (count !== undefined && generated >= count) break;
    weekIndex += 1;
    if (weekIndex > 520) break;
  }

  return results;
}

function eventKey(event: ParsedCalendarEventV1): string {
  return `${event.calendarId ?? ""}:${event.uid}:${event.start}`;
}

function calendarCitation(event: ParsedCalendarEventV1): SourceCitation {
  const digest = (value: string) =>
    createHash("sha256").update(value, "utf8").digest("hex");
  const key = eventKey(event);
  const body = `${event.summary}\n${event.start}\n${event.end}\n${event.location ?? ""}`;
  return {
    checksum: digest(body),
    classification: CALENDAR_CLASSIFICATION,
    locator: `teyrin-calendar://${encodeURIComponent(event.calendarId ?? "default")}/${encodeURIComponent(event.uid)}`,
    permissionStatus: "active",
    sourceId: `cal.${digest(key).slice(0, 16)}`,
    title: `${event.calendarLabel ?? "Calendar"} · ${event.summary}`.slice(
      0,
      500,
    ),
    versionId: `v.${digest(body).slice(0, 16)}`,
  };
}

function optionalStringArg(
  value: JsonObject,
  key: string,
  maxLength: number,
): string | undefined {
  const candidate = value[key];
  if (candidate === undefined) return undefined;
  if (
    typeof candidate !== "string" ||
    !candidate.trim() ||
    candidate.length > maxLength
  ) {
    throw new TypeError(`Tool argument ${key} is invalid.`);
  }
  return candidate.trim();
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end -= 64;
  }
  return text.slice(0, Math.max(0, end));
}
