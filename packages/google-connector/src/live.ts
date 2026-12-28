import { calendar_v3 } from "@googleapis/calendar";
import { drive_v3 } from "@googleapis/drive";
import { gmail_v1 } from "@googleapis/gmail";
import { OAuth2Client } from "google-auth-library";

import { GOOGLE_SCOPES } from "./scopes.js";

/*
 * Live reads (and, behind the desktop's approval step, a few writes) for a
 * connected Google account. Every response is reduced to the plain records
 * below before it leaves this file, and every one of them is untrusted
 * content: nothing here is followed, executed or used as an instruction.
 */

/** Scopes for the writes below; asked for at sign-in, each one optional. */
export const GOOGLE_WRITE_SCOPES = Object.freeze({
  calendarEvents: "https://www.googleapis.com/auth/calendar.events",
  gmailCompose: "https://www.googleapis.com/auth/gmail.compose",
});

const MAX_RESULTS = 25;
const MAX_BODY_CHARACTERS = 60_000;
const MAX_DRIVE_DOWNLOAD_BYTES = 10 * 1024 * 1024;

export type GoogleAccessTokenSourceV1 = (
  connectionId: string,
  scopes: readonly string[],
) => Promise<string>;

export interface GoogleMailSummaryV1 {
  readonly date?: string;
  readonly from: string;
  readonly id: string;
  readonly snippet: string;
  readonly subject: string;
  readonly threadId: string;
  readonly to: string;
  readonly unread: boolean;
  readonly webUrl: string;
}

export interface GoogleMailMessageV1 extends GoogleMailSummaryV1 {
  readonly body: string;
  readonly cc: string;
  readonly messageIdHeader?: string;
}

export interface GoogleCalendarEventV1 {
  readonly attendees: readonly string[];
  readonly description: string;
  readonly end: string;
  readonly id: string;
  readonly location: string;
  readonly organizer: string;
  readonly start: string;
  readonly status: string;
  readonly title: string;
  readonly webUrl?: string;
}

export interface GoogleDriveFileV1 {
  readonly id: string;
  readonly mimeType: string;
  readonly modifiedAt?: string;
  readonly name: string;
  readonly webUrl?: string;
}

export type GoogleDriveContentV1 =
  | {
      readonly file: GoogleDriveFileV1;
      readonly kind: "text";
      readonly text: string;
    }
  | {
      readonly bytes: Uint8Array;
      readonly file: GoogleDriveFileV1;
      readonly kind: "bytes";
    };

export interface GoogleMailDraftV1 {
  readonly body: string;
  readonly cc?: readonly string[];
  /** Gmail message id this replies to; the thread and headers follow it. */
  readonly inReplyTo?: string;
  readonly subject: string;
  readonly to: readonly string[];
}

export interface GoogleEventDraftV1 {
  readonly attendees?: readonly string[];
  readonly calendarId?: string;
  readonly description?: string;
  /** RFC 3339 date-time, or YYYY-MM-DD for an all-day event. */
  readonly end: string;
  readonly location?: string;
  readonly start: string;
  readonly timeZone?: string;
  readonly title: string;
}

export interface GoogleCalendarListResultV1 {
  readonly calendarId: string;
  readonly coveredUntil?: string;
  readonly events: readonly GoogleCalendarEventV1[];
  readonly pagesFetched: number;
  readonly timeZone?: string;
  readonly truncated: boolean;
}

const MAX_CALENDAR_LIST_LIMIT = 250;
const MAX_CALENDAR_PAGES = 10;

export class GoogleLiveClientV1 {
  readonly #token: GoogleAccessTokenSourceV1;
  readonly #timeoutMs: number;

  constructor(options: {
    readonly accessToken: GoogleAccessTokenSourceV1;
    readonly timeoutMs?: number;
  }) {
    this.#token = options.accessToken;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Gmail search with Gmail's own query syntax ("is:unread newer_than:2d"). */
  async searchMail(input: {
    readonly connectionId: string;
    readonly limit?: number;
    readonly query: string;
    readonly signal?: AbortSignal;
  }): Promise<readonly GoogleMailSummaryV1[]> {
    const client = await this.#gmail(input.connectionId, GOOGLE_SCOPES.gmail);
    const listed = await client.users.messages.list(
      {
        maxResults: limit(input.limit),
        q: boundedText(input.query, 500),
        userId: "me",
      },
      this.#options(input.signal),
    );
    const messages = await Promise.all(
      (listed.data.messages ?? [])
        .filter((message) => message.id)
        .map((message) =>
          client.users.messages.get(
            {
              format: "metadata",
              id: message.id!,
              metadataHeaders: ["From", "To", "Subject", "Date"],
              userId: "me",
            },
            this.#options(input.signal),
          ),
        ),
    );
    return messages.map(({ data }) => mailSummary(data));
  }

  async readMail(input: {
    readonly connectionId: string;
    readonly id: string;
    readonly signal?: AbortSignal;
  }): Promise<GoogleMailMessageV1> {
    const client = await this.#gmail(input.connectionId, GOOGLE_SCOPES.gmail);
    const { data } = await client.users.messages.get(
      { format: "full", id: providerId(input.id), userId: "me" },
      this.#options(input.signal),
    );
    const headers = headerMap(data.payload?.headers);
    const messageIdHeader = headers.get("message-id");
    return {
      ...mailSummary(data),
      body: boundedText(messageBody(data.payload), MAX_BODY_CHARACTERS),
      cc: headers.get("cc") ?? "",
      ...(messageIdHeader ? { messageIdHeader } : {}),
    };
  }

  /** Events overlapping a window, expanded into single occurrences across pages. */
  async listEvents(input: {
    readonly calendarId?: string;
    readonly connectionId: string;
    readonly limit?: number;
    readonly maxPages?: number;
    readonly query?: string;
    readonly signal?: AbortSignal;
    readonly timeMax: string;
    readonly timeMin: string;
  }): Promise<readonly GoogleCalendarEventV1[]> {
    const detailed = await this.listEventsDetailed(input);
    return detailed.events;
  }

  /**
   * Paginates Google Calendar `events.list` across `nextPageToken` up to an
   * explicit work limit, continuing past cancelled-only pages and reporting
   * when results are truncated.
   */
  async listEventsDetailed(input: {
    readonly calendarId?: string;
    readonly connectionId: string;
    readonly limit?: number;
    readonly maxPages?: number;
    readonly query?: string;
    readonly signal?: AbortSignal;
    readonly timeMax: string;
    readonly timeMin: string;
  }): Promise<GoogleCalendarListResultV1> {
    const calendarId = providerId(input.calendarId ?? "primary");
    const targetLimit = Math.min(
      MAX_CALENDAR_LIST_LIMIT,
      Math.max(1, (input.limit ?? MAX_CALENDAR_LIST_LIMIT) | 0),
    );
    const maxPages = Math.min(
      MAX_CALENDAR_PAGES,
      Math.max(1, (input.maxPages ?? MAX_CALENDAR_PAGES) | 0),
    );
    const timeMin = isoTime(input.timeMin);
    const timeMax = isoTime(input.timeMax);
    const query = input.query ? boundedText(input.query, 200) : undefined;
    const client = new calendar_v3.Calendar({
      auth: withToken(
        await this.#token(input.connectionId, [GOOGLE_SCOPES.calendar]),
      ),
    });

    const events: GoogleCalendarEventV1[] = [];
    let pageToken: string | undefined;
    let pagesFetched = 0;
    let timeZone: string | undefined;
    let truncated = false;

    for (let page = 0; page < maxPages; page += 1) {
      const response = await client.events.list(
        {
          calendarId,
          maxResults: 250,
          orderBy: "startTime",
          singleEvents: true,
          timeMax,
          timeMin,
          ...(query ? { q: query } : {}),
          ...(pageToken ? { pageToken } : {}),
        },
        this.#options(input.signal),
      );
      pagesFetched += 1;
      if (!timeZone && typeof response.data.timeZone === "string") {
        timeZone = response.data.timeZone;
      }
      const items = response.data.items ?? [];
      for (const item of items) {
        if (!item.id || item.status === "cancelled") continue;
        events.push(calendarEvent(item));
        if (events.length >= targetLimit) {
          truncated = Boolean(
            response.data.nextPageToken ||
            items.indexOf(item) < items.length - 1,
          );
          break;
        }
      }
      if (events.length >= targetLimit) {
        break;
      }
      const nextToken =
        typeof response.data.nextPageToken === "string" &&
        response.data.nextPageToken.trim().length > 0
          ? response.data.nextPageToken
          : undefined;
      if (!nextToken) {
        break;
      }
      if (page === maxPages - 1) {
        truncated = true;
        break;
      }
      pageToken = nextToken;
    }

    const lastEvent = events[events.length - 1];
    return {
      calendarId,
      ...(truncated && lastEvent ? { coveredUntil: lastEvent.start } : {}),
      events,
      pagesFetched,
      ...(timeZone ? { timeZone } : {}),
      truncated,
    };
  }

  /** Drive files whose name or content matches the words. */
  async searchDrive(input: {
    readonly connectionId: string;
    readonly limit?: number;
    readonly query: string;
    readonly signal?: AbortSignal;
  }): Promise<readonly GoogleDriveFileV1[]> {
    const client = new drive_v3.Drive({
      auth: withToken(
        await this.#token(input.connectionId, [GOOGLE_SCOPES.drive]),
      ),
    });
    const words = boundedText(input.query, 200).replace(/['\\]/gu, " ");
    const response = await client.files.list(
      {
        corpora: "allDrives",
        fields: "files(id,name,mimeType,modifiedTime,webViewLink)",
        includeItemsFromAllDrives: true,
        orderBy: "modifiedTime desc",
        pageSize: limit(input.limit),
        q: `trashed = false and (name contains '${words}' or fullText contains '${words}')`,
        supportsAllDrives: true,
      },
      this.#options(input.signal),
    );
    return (response.data.files ?? [])
      .filter((file) => file.id && file.name && file.mimeType)
      .map(driveFile);
  }

  /**
   * One Drive file's content. Google Docs, Sheets and Slides are exported as
   * text; other files come back as bytes for the caller to read.
   */
  async readDrive(input: {
    readonly connectionId: string;
    readonly id: string;
    readonly signal?: AbortSignal;
  }): Promise<GoogleDriveContentV1> {
    const client = new drive_v3.Drive({
      auth: withToken(
        await this.#token(input.connectionId, [GOOGLE_SCOPES.drive]),
      ),
    });
    const id = providerId(input.id);
    const { data } = await client.files.get(
      {
        fields: "id,name,mimeType,modifiedTime,webViewLink,size",
        fileId: id,
        supportsAllDrives: true,
      },
      this.#options(input.signal),
    );
    if (!data.id || !data.name || !data.mimeType)
      throw new TypeError("Google Drive returned an incomplete file.");
    const file = driveFile(data);
    const exportAs = GOOGLE_EXPORTS[data.mimeType];
    if (exportAs) {
      const exported = await client.files.export(
        { fileId: id, mimeType: exportAs },
        { ...this.#options(input.signal), responseType: "text" },
      );
      return {
        file,
        kind: "text",
        text: boundedText(String(exported.data ?? ""), 1_000_000),
      };
    }
    if (Number(data.size ?? 0) > MAX_DRIVE_DOWNLOAD_BYTES)
      throw new TypeError("That Drive file is too large to read (over 10 MB).");
    const downloaded = await client.files.get(
      { alt: "media", fileId: id, supportsAllDrives: true },
      { ...this.#options(input.signal), responseType: "arraybuffer" },
    );
    const bytes = new Uint8Array(downloaded.data as ArrayBuffer);
    if (bytes.byteLength > MAX_DRIVE_DOWNLOAD_BYTES)
      throw new TypeError("That Drive file is too large to read (over 10 MB).");
    return { bytes, file, kind: "bytes" };
  }

  /** Saves a draft; nothing is sent. */
  async createDraft(input: {
    readonly connectionId: string;
    readonly draft: GoogleMailDraftV1;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly id: string; readonly messageId: string }> {
    const client = await this.#gmail(
      input.connectionId,
      GOOGLE_WRITE_SCOPES.gmailCompose,
    );
    const message = await this.#composed(client, input.draft, input.signal);
    const { data } = await client.users.drafts.create(
      { requestBody: { message }, userId: "me" },
      this.#options(input.signal),
    );
    if (!data.id || !data.message?.id)
      throw new TypeError("Gmail did not confirm the draft.");
    return { id: data.id, messageId: data.message.id };
  }

  async sendMail(input: {
    readonly connectionId: string;
    readonly draft: GoogleMailDraftV1;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly id: string; readonly threadId: string }> {
    const client = await this.#gmail(
      input.connectionId,
      GOOGLE_WRITE_SCOPES.gmailCompose,
    );
    const message = await this.#composed(client, input.draft, input.signal);
    const { data } = await client.users.messages.send(
      { requestBody: message, userId: "me" },
      this.#options(input.signal),
    );
    if (!data.id || !data.threadId)
      throw new TypeError("Gmail did not confirm the message was sent.");
    return { id: data.id, threadId: data.threadId };
  }

  async createEvent(input: {
    readonly connectionId: string;
    readonly event: GoogleEventDraftV1;
    readonly signal?: AbortSignal;
  }): Promise<GoogleCalendarEventV1> {
    const client = new calendar_v3.Calendar({
      auth: withToken(
        await this.#token(input.connectionId, [
          GOOGLE_WRITE_SCOPES.calendarEvents,
        ]),
      ),
    });
    const event = input.event;
    const when = (value: string) =>
      /^\d{4}-\d{2}-\d{2}$/u.test(value)
        ? { date: value }
        : {
            dateTime: isoTime(value),
            ...(event.timeZone ? { timeZone: event.timeZone } : {}),
          };
    const { data } = await client.events.insert(
      {
        calendarId: providerId(event.calendarId ?? "primary"),
        requestBody: {
          ...(event.attendees?.length
            ? {
                attendees: event.attendees.map((email) => ({
                  email: emailAddress(email),
                })),
              }
            : {}),
          ...(event.description
            ? { description: boundedText(event.description, 8_000) }
            : {}),
          end: when(event.end),
          ...(event.location
            ? { location: boundedText(event.location, 500) }
            : {}),
          start: when(event.start),
          summary: boundedText(event.title, 500),
        },
        // Invitations go only to attendees the person approved.
        sendUpdates: event.attendees?.length ? "all" : "none",
      },
      this.#options(input.signal),
    );
    if (!data.id) throw new TypeError("Calendar did not confirm the event.");
    return calendarEvent(data);
  }

  async #gmail(connectionId: string, scope: string): Promise<gmail_v1.Gmail> {
    return new gmail_v1.Gmail({
      auth: withToken(await this.#token(connectionId, [scope])),
    });
  }

  /** An RFC 5322 message; a reply joins its thread with the right headers. */
  async #composed(
    client: gmail_v1.Gmail,
    draft: GoogleMailDraftV1,
    signal: AbortSignal | undefined,
  ): Promise<gmail_v1.Schema$Message> {
    let threadId: string | undefined;
    let references: string | undefined;
    if (draft.inReplyTo) {
      const { data } = await client.users.messages.get(
        {
          format: "metadata",
          id: providerId(draft.inReplyTo),
          metadataHeaders: ["Message-ID", "References"],
          userId: "me",
        },
        this.#options(signal),
      );
      threadId = data.threadId ?? undefined;
      const headers = headerMap(data.payload?.headers);
      const messageId = headers.get("message-id");
      if (messageId)
        references = [headers.get("references"), messageId]
          .filter(Boolean)
          .join(" ");
    }
    const lines = [
      `To: ${draft.to.map(emailAddress).join(", ")}`,
      ...(draft.cc?.length
        ? [`Cc: ${draft.cc.map(emailAddress).join(", ")}`]
        : []),
      `Subject: ${encodeHeader(headerText(draft.subject))}`,
      ...(references
        ? [
            `In-Reply-To: ${headerText(references.split(" ").at(-1)!)}`,
            `References: ${headerText(references)}`,
          ]
        : []),
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(boundedText(draft.body, 100_000), "utf8")
        .toString("base64")
        .replace(/.{76}/gu, "$&\r\n"),
    ];
    return {
      raw: Buffer.from(lines.join("\r\n"), "utf8").toString("base64url"),
      ...(threadId ? { threadId } : {}),
    };
  }

  #options(signal: AbortSignal | undefined) {
    return { timeout: this.#timeoutMs, ...(signal ? { signal } : {}) };
  }
}

const GOOGLE_EXPORTS: Readonly<Record<string, string>> = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.presentation": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
};

function mailSummary(data: gmail_v1.Schema$Message): GoogleMailSummaryV1 {
  const headers = headerMap(data.payload?.headers);
  const date = data.internalDate
    ? new Date(Number(data.internalDate)).toISOString()
    : undefined;
  return {
    ...(date ? { date } : {}),
    from: boundedText(headers.get("from") ?? "", 500),
    id: data.id ?? "",
    snippet: boundedText(decodeEntities(data.snippet ?? ""), 500),
    subject: boundedText(headers.get("subject") ?? "(no subject)", 500),
    threadId: data.threadId ?? "",
    to: boundedText(headers.get("to") ?? "", 1_000),
    unread: (data.labelIds ?? []).includes("UNREAD"),
    webUrl: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(data.id ?? "")}`,
  };
}

function calendarEvent(event: calendar_v3.Schema$Event): GoogleCalendarEventV1 {
  return {
    attendees: (event.attendees ?? [])
      .map((attendee) => attendee.email ?? "")
      .filter(Boolean),
    description: boundedText(event.description ?? "", 4_000),
    end: event.end?.dateTime ?? event.end?.date ?? "",
    id: event.id ?? "",
    location: boundedText(event.location ?? "", 500),
    organizer: event.organizer?.email ?? "",
    start: event.start?.dateTime ?? event.start?.date ?? "",
    status: event.status ?? "confirmed",
    title: boundedText(event.summary ?? "(no title)", 500),
    ...(event.htmlLink ? { webUrl: event.htmlLink } : {}),
  };
}

function driveFile(file: drive_v3.Schema$File): GoogleDriveFileV1 {
  return {
    id: file.id!,
    mimeType: file.mimeType!,
    ...(file.modifiedTime ? { modifiedAt: file.modifiedTime } : {}),
    name: boundedText(file.name!, 500),
    ...(file.webViewLink ? { webUrl: file.webViewLink } : {}),
  };
}

function headerMap(
  headers: readonly gmail_v1.Schema$MessagePartHeader[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const header of headers ?? []) {
    if (header.name && header.value !== undefined && header.value !== null)
      map.set(header.name.toLowerCase(), header.value);
  }
  return map;
}

/** The message's text: its plain-text part, or its HTML part as text. */
function messageBody(part: gmail_v1.Schema$MessagePart | undefined): string {
  const plain: string[] = [];
  const html: string[] = [];
  const visit = (current: gmail_v1.Schema$MessagePart | undefined) => {
    if (!current) return;
    const data = current.body?.data;
    if (data && !current.filename) {
      const text = Buffer.from(data, "base64url").toString("utf8");
      if (current.mimeType === "text/plain") plain.push(text);
      else if (current.mimeType === "text/html") html.push(text);
    }
    for (const child of current.parts ?? []) visit(child);
  };
  visit(part);
  if (plain.length) return plain.join("\n\n");
  return html.map(htmlToText).join("\n\n");
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/giu, " ")
      .replace(/<br\s*\/?>/giu, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6])>/giu, "\n")
      .replace(/<[^>]+>/gu, " "),
  )
    .replace(/[ \t]+/gu, " ")
    .replace(/\n\s*\n\s*/gu, "\n\n")
    .trim();
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gu, " ")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_, code: string) =>
      String.fromCodePoint(Number(code)),
    )
    .replace(/&amp;/gu, "&");
}

/** A bare address or "Name <address>"; header injection is refused. */
export function emailAddress(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length > 320 ||
    /[\r\n]/u.test(trimmed) ||
    !/^(?:[^<>@,;]*<)?[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+>?$/u.test(trimmed)
  )
    throw new TypeError(`"${value.slice(0, 80)}" is not an email address.`);
  return trimmed;
}

function headerText(value: string): string {
  if (/[\r\n]/u.test(value))
    throw new TypeError("Email headers cannot contain line breaks.");
  return boundedText(value, 998);
}

/** RFC 2047 encoding for a header that is not plain ASCII. */
function encodeHeader(value: string): string {
  return /^[\x20-\x7e]*$/u.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function withToken(accessToken: string): OAuth2Client {
  if (!accessToken || accessToken.length > 8_192 || /\s/u.test(accessToken))
    throw new TypeError("Google access token is invalid.");
  const client = new OAuth2Client();
  client.setCredentials({ access_token: accessToken });
  return client;
}

function providerId(value: string): string {
  if (!/^[A-Za-z0-9@._#:-]{1,512}$/u.test(value))
    throw new TypeError("Google identifier is invalid.");
  return value;
}

function isoTime(value: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new TypeError(`"${value}" is not a time.`);
  return new Date(time).toISOString();
}

function limit(value: number | undefined): number {
  return Math.max(1, Math.min(MAX_RESULTS, Math.trunc(value ?? 10)));
}

function boundedText(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum)}…`;
}
