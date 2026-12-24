import { createHash } from "node:crypto";

import {
  MicrosoftConnectorError,
  type FetchImplementation,
  validateGraphUrl,
} from "./index.js";

/*
 * Live Microsoft Graph reads and approval-gated writes for a connected
 * Microsoft 365 account. Access tokens are minted per call in the main process
 * via the secret broker and never leave this module, enter logs, appear in
 * thrown error messages, or leak into tool results.
 */

const GRAPH_ORIGIN = "https://graph.microsoft.com";
const GRAPH_PREFIX = "/v1.0/";
const MAX_RESULTS = 25;
const MAX_CALENDAR_RESULTS = 50;
const MAX_BODY_CHARACTERS = 60_000;
const MAX_JSON_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_SHAREPOINT_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export const MICROSOFT_LIVE_SCOPES = Object.freeze({
  calendarRead: ["Calendars.Read"] as readonly string[],
  calendarWrite: ["Calendars.ReadWrite"] as readonly string[],
  filesRead: ["Files.Read"] as readonly string[],
  mailRead: ["Mail.Read"] as readonly string[],
  mailSend: ["Mail.Send"] as readonly string[],
  mailWrite: ["Mail.ReadWrite"] as readonly string[],
  sitesRead: ["Sites.Read.All"] as readonly string[],
});

export type MicrosoftAccessTokenSourceV1 = (
  requestedScopes: readonly string[],
) => Promise<string>;

export interface MicrosoftLiveClientOptionsV1 {
  readonly accessToken: MicrosoftAccessTokenSourceV1;
  readonly fetchImplementation?: FetchImplementation;
  readonly timeoutMs?: number;
}

export interface MicrosoftMailSummaryV1 {
  readonly date?: string;
  readonly from: string;
  readonly id: string;
  readonly snippet: string;
  readonly subject: string;
  readonly to: string;
  readonly unread: boolean;
  readonly webUrl?: string;
}

export interface MicrosoftMailMessageV1 extends MicrosoftMailSummaryV1 {
  readonly body: string;
  readonly cc: string;
}

export interface MicrosoftCalendarEventV1 {
  readonly attendees: readonly string[];
  readonly description: string;
  readonly end: string;
  readonly id: string;
  readonly location: string;
  readonly organizer: string;
  readonly start: string;
  readonly title: string;
  readonly webUrl?: string;
}

export interface MicrosoftDriveFileV1 {
  readonly driveId?: string;
  readonly id: string;
  readonly mimeType: string;
  readonly modifiedAt?: string;
  readonly name: string;
  readonly size?: number;
  readonly webUrl?: string;
}

export type MicrosoftDriveContentV1 =
  | {
      readonly file: MicrosoftDriveFileV1;
      readonly kind: "text";
      readonly text: string;
    }
  | {
      readonly bytes: Uint8Array;
      readonly file: MicrosoftDriveFileV1;
      readonly kind: "bytes";
    };

export interface MicrosoftMailDraftInputV1 {
  readonly body: string;
  readonly cc?: readonly string[];
  readonly signal?: AbortSignal;
  readonly subject: string;
  readonly to: readonly string[];
}

export interface MicrosoftEventDraftInputV1 {
  readonly attendees?: readonly string[];
  readonly end: string;
  readonly location?: string;
  readonly notes?: string;
  readonly signal?: AbortSignal;
  readonly start: string;
  readonly timeZone?: string;
  readonly title: string;
}

export class MicrosoftLiveClientV1 {
  readonly #fetch: FetchImplementation;
  readonly #timeoutMs: number;
  readonly #token: MicrosoftAccessTokenSourceV1;

  constructor(options: MicrosoftLiveClientOptionsV1) {
    this.#token = options.accessToken;
    this.#fetch =
      options.fetchImplementation ??
      ((input, init) => fetch(input, { ...init, redirect: "error" }));
    this.#timeoutMs = validTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  /** Search Outlook messages across the user's mailbox. */
  async searchMail(input: {
    readonly limit?: number;
    readonly query: string;
    readonly signal?: AbortSignal;
  }): Promise<readonly MicrosoftMailSummaryV1[]> {
    const top = boundedLimit(input.limit);
    const query = boundedSearchQuery(input.query, 500);
    const url = buildGraphUrl("/me/messages", {
      $search: `"${query.replace(/["\\]/gu, " ")}"`,
      $select:
        "id,subject,from,toRecipients,receivedDateTime,bodyPreview,isRead,webLink",
      $top: String(top),
    });
    const payload = await this.#graphJson({
      extraHeaders: {
        ConsistencyLevel: "eventual",
        Prefer: 'outlook.body-content-type="text"',
      },
      method: "GET",
      scopes: MICROSOFT_LIVE_SCOPES.mailRead,
      signal: input.signal,
      url,
    });
    const items = Array.isArray(payload.value)
      ? payload.value.filter(isRecord)
      : [];
    return items.slice(0, top).map(toMailSummary);
  }

  /** Read one Outlook message in full by id. */
  async readMail(input: {
    readonly id: string;
    readonly signal?: AbortSignal;
  }): Promise<MicrosoftMailMessageV1> {
    const id = providerId(input.id);
    const url = buildGraphUrl(`/me/messages/${encodeURIComponent(id)}`, {
      $select:
        "id,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,body,isRead,webLink",
    });
    const payload = await this.#graphJson({
      extraHeaders: {
        Prefer: 'outlook.body-content-type="text"',
      },
      method: "GET",
      scopes: MICROSOFT_LIVE_SCOPES.mailRead,
      signal: input.signal,
      url,
    });
    const summary = toMailSummary(payload);
    const bodyObj = isRecord(payload.body) ? payload.body : undefined;
    const rawContent =
      typeof bodyObj?.content === "string" ? bodyObj.content : summary.snippet;
    const contentType =
      typeof bodyObj?.contentType === "string"
        ? bodyObj.contentType.toLowerCase()
        : "text";
    const bodyText =
      contentType === "html" ? htmlToText(rawContent) : rawContent.trim();
    return {
      ...summary,
      body: boundedText(bodyText, MAX_BODY_CHARACTERS),
      cc: formatRecipients(payload.ccRecipients),
    };
  }

  /** List Outlook calendar events in an ISO 8601 time window. */
  async listEvents(input: {
    readonly from: string;
    readonly query?: string;
    readonly signal?: AbortSignal;
    readonly to: string;
  }): Promise<readonly MicrosoftCalendarEventV1[]> {
    const startDateTime = isoTime(input.from);
    const endDateTime = isoTime(input.to);
    const filterQuery = input.query
      ? boundedSearchQuery(input.query, 200).toLowerCase()
      : undefined;
    const url = buildGraphUrl("/me/calendarView", {
      $orderby: "start/dateTime",
      $select:
        "id,subject,start,end,location,organizer,attendees,bodyPreview,body,webLink,isCancelled",
      $top: String(MAX_CALENDAR_RESULTS),
      endDateTime,
      startDateTime,
    });
    const payload = await this.#graphJson({
      extraHeaders: {
        Prefer: 'outlook.body-content-type="text"',
      },
      method: "GET",
      scopes: MICROSOFT_LIVE_SCOPES.calendarRead,
      signal: input.signal,
      url,
    });
    const items = Array.isArray(payload.value)
      ? payload.value.filter(isRecord)
      : [];
    const events = items
      .filter((item) => item.isCancelled !== true)
      .map(toCalendarEvent);
    if (!filterQuery) return events;
    return events.filter((event) =>
      [
        event.title,
        event.location,
        event.description,
        event.organizer,
        ...event.attendees,
      ]
        .join(" ")
        .toLowerCase()
        .includes(filterQuery),
    );
  }

  /** Search OneDrive and SharePoint files via drive search + Graph search. */
  async searchSharePoint(input: {
    readonly limit?: number;
    readonly query: string;
    readonly signal?: AbortSignal;
  }): Promise<readonly MicrosoftDriveFileV1[]> {
    const top = boundedLimit(input.limit);
    const query = boundedSearchQuery(input.query, 256);
    const escaped = query.replaceAll("'", "''");
    const driveUrl = buildGraphUrl(`/me/drive/root/search(q='${escaped}')`, {
      $select:
        "id,name,file,folder,size,lastModifiedDateTime,webUrl,parentReference",
      $top: String(top),
    });

    const seen = new Set<string>();
    const results: MicrosoftDriveFileV1[] = [];
    const pushItem = (file: MicrosoftDriveFileV1) => {
      const key = `${file.driveId ?? "me"}:${file.id}`;
      if (seen.has(key) || results.length >= top) return;
      seen.add(key);
      results.push(file);
    };

    let driveError: unknown;
    try {
      const drivePayload = await this.#graphJson({
        method: "GET",
        scopes: MICROSOFT_LIVE_SCOPES.filesRead,
        signal: input.signal,
        url: driveUrl,
      });
      const driveItems = Array.isArray(drivePayload.value)
        ? drivePayload.value.filter(isRecord)
        : [];
      for (const entry of driveItems) {
        if (!isRecord(entry.file) && isRecord(entry.folder)) continue;
        const mapped = toDriveFile(entry);
        if (mapped) pushItem(mapped);
      }
    } catch (error) {
      if (
        error instanceof MicrosoftConnectorError &&
        error.code === "token_revoked"
      ) {
        throw error;
      }
      driveError = error;
    }

    if (results.length < top) {
      try {
        const searchPayload = await this.#graphJson({
          body: {
            requests: [
              {
                entityTypes: ["driveItem"],
                from: 0,
                query: { queryString: query },
                size: top,
              },
            ],
          },
          method: "POST",
          scopes: MICROSOFT_LIVE_SCOPES.filesRead,
          signal: input.signal,
          url: buildGraphUrl("/search/query", {}),
        });
        for (const entry of extractGraphSearchDriveItems(searchPayload)) {
          if (!isRecord(entry.file) && isRecord(entry.folder)) continue;
          const mapped = toDriveFile(entry);
          if (mapped) pushItem(mapped);
        }
      } catch (error) {
        if (
          error instanceof MicrosoftConnectorError &&
          error.code === "token_revoked"
        ) {
          throw error;
        }
        if (driveError) throw driveError;
      }
    }

    return results;
  }

  /** Download one OneDrive or SharePoint file (capped at 25 MB). */
  async readSharePointItem(input: {
    readonly driveId?: string;
    readonly id: string;
    readonly signal?: AbortSignal;
  }): Promise<MicrosoftDriveContentV1> {
    const id = providerId(input.id);
    const driveId = input.driveId ? providerId(input.driveId) : undefined;
    const itemPath = driveId
      ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(id)}`
      : `/me/drive/items/${encodeURIComponent(id)}`;
    const metadata = await this.#graphJson({
      method: "GET",
      scopes: MICROSOFT_LIVE_SCOPES.filesRead,
      signal: input.signal,
      url: buildGraphUrl(itemPath, {}),
    });
    const file = toDriveFile(metadata, driveId);
    if (!file) {
      throw new MicrosoftConnectorError(
        "Microsoft returned an incomplete file record.",
        "invalid_provider_response",
      );
    }
    if (
      typeof metadata.size === "number" &&
      metadata.size > MAX_SHAREPOINT_DOWNLOAD_BYTES
    ) {
      throw new MicrosoftConnectorError(
        "That SharePoint or OneDrive file is too large to read (over 25 MB).",
        "invalid_provider_response",
      );
    }
    const downloadUrl = optionalMicrosoftDownloadUrl(
      metadata["@microsoft.graph.downloadUrl"],
    );
    const bytes = downloadUrl
      ? await this.#downloadBytes({
          authenticated: false,
          signal: input.signal,
          url: downloadUrl,
        })
      : await this.#downloadBytes({
          authenticated: true,
          scopes: MICROSOFT_LIVE_SCOPES.filesRead,
          signal: input.signal,
          url: buildGraphUrl(`${itemPath}/content`, {}),
        });
    if (isPlainTextMimeType(file.mimeType, file.name)) {
      return {
        file,
        kind: "text",
        text: boundedText(Buffer.from(bytes).toString("utf8"), 1_000_000),
      };
    }
    return { bytes, file, kind: "bytes" };
  }

  /** Save a draft email in Outlook; nothing is sent. */
  async createDraft(
    input: MicrosoftMailDraftInputV1,
  ): Promise<{ readonly id: string; readonly webUrl?: string }> {
    const to = requireRecipients(input.to, "to");
    const cc = input.cc?.length ? requireRecipients(input.cc, "cc") : [];
    const subject = boundedHeaderText(input.subject, 500);
    const body = boundedText(input.body, 100_000);
    const payload = await this.#graphJson({
      body: {
        body: { content: body, contentType: "Text" },
        ...(cc.length
          ? {
              ccRecipients: cc.map((address) => ({
                emailAddress: { address },
              })),
            }
          : {}),
        subject,
        toRecipients: to.map((address) => ({
          emailAddress: { address },
        })),
      },
      method: "POST",
      scopes: MICROSOFT_LIVE_SCOPES.mailWrite,
      signal: input.signal,
      url: buildGraphUrl("/me/messages", {}),
    });
    const id = typeof payload.id === "string" ? payload.id : "";
    if (!id) {
      throw new MicrosoftConnectorError(
        "Outlook did not confirm the saved draft.",
        "invalid_provider_response",
      );
    }
    const webUrl = optionalMicrosoftDeepLink(payload.webLink, "outlook");
    return { id, ...(webUrl ? { webUrl } : {}) };
  }

  /** Send an email via Outlook (called only after owner approval). */
  async sendMail(
    input: MicrosoftMailDraftInputV1,
  ): Promise<{ readonly id: string; readonly status: "sent" }> {
    const to = requireRecipients(input.to, "to");
    const cc = input.cc?.length ? requireRecipients(input.cc, "cc") : [];
    const subject = boundedHeaderText(input.subject, 500);
    const body = boundedText(input.body, 100_000);
    await this.#graphJson({
      allowEmptyResponse: true,
      body: {
        message: {
          body: { content: body, contentType: "Text" },
          ...(cc.length
            ? {
                ccRecipients: cc.map((address) => ({
                  emailAddress: { address },
                })),
              }
            : {}),
          subject,
          toRecipients: to.map((address) => ({
            emailAddress: { address },
          })),
        },
        saveToSentItems: true,
      },
      method: "POST",
      scopes: MICROSOFT_LIVE_SCOPES.mailSend,
      signal: input.signal,
      url: buildGraphUrl("/me/sendMail", {}),
    });
    const receiptId = createHash("sha256")
      .update(`${to.join(",")}:${subject}:${Date.now()}`, "utf8")
      .digest("hex")
      .slice(0, 16);
    return { id: `sent_${receiptId}`, status: "sent" };
  }

  /** Create an Outlook calendar event (called only after owner approval). */
  async createEvent(
    input: MicrosoftEventDraftInputV1,
  ): Promise<MicrosoftCalendarEventV1> {
    const title = boundedHeaderText(input.title, 500);
    const start = isoTime(input.start);
    const end = isoTime(input.end);
    const timeZone = input.timeZone?.trim() || "UTC";
    const attendees = input.attendees?.length
      ? requireRecipients(input.attendees, "attendees")
      : [];
    const location = input.location?.trim()
      ? boundedText(input.location.trim(), 500)
      : undefined;
    const notes = input.notes?.trim()
      ? boundedText(input.notes.trim(), 8_000)
      : undefined;

    const payload = await this.#graphJson({
      body: {
        ...(attendees.length
          ? {
              attendees: attendees.map((address) => ({
                emailAddress: { address },
                type: "required",
              })),
            }
          : {}),
        ...(notes ? { body: { content: notes, contentType: "Text" } } : {}),
        end: { dateTime: end, timeZone },
        ...(location ? { location: { displayName: location } } : {}),
        start: { dateTime: start, timeZone },
        subject: title,
      },
      method: "POST",
      scopes: MICROSOFT_LIVE_SCOPES.calendarWrite,
      signal: input.signal,
      url: buildGraphUrl("/me/events", {}),
    });
    const event = toCalendarEvent(payload);
    if (!event.id) {
      throw new MicrosoftConnectorError(
        "Outlook Calendar did not confirm the event.",
        "invalid_provider_response",
      );
    }
    return event;
  }

  async #issueToken(scopes: readonly string[]): Promise<string> {
    let token: string;
    try {
      token = await this.#token(scopes);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      if (/scope|consent|permission/iu.test(detail)) {
        throw new MicrosoftConnectorError(
          `Microsoft account does not have permission for ${scopes.join(", ")}. Reconnect Microsoft with that access to use this action.`,
          "consent_required",
        );
      }
      throw new MicrosoftConnectorError(
        "Microsoft connection needs reauthorisation.",
        "token_revoked",
      );
    }
    if (!token || token.length > 8_192 || /\s/u.test(token)) {
      throw new MicrosoftConnectorError(
        "Microsoft access token is invalid.",
        "token_revoked",
      );
    }
    return token;
  }

  async #graphJson(input: {
    readonly allowEmptyResponse?: boolean;
    readonly body?: unknown;
    readonly extraHeaders?: Record<string, string>;
    readonly method: "GET" | "POST";
    readonly scopes: readonly string[];
    readonly signal?: AbortSignal;
    readonly url: string;
  }): Promise<Record<string, unknown>> {
    const validatedUrl = validateGraphUrl(input.url);
    const accessToken = await this.#issueToken(input.scopes);
    return this.#withDeadline(input.signal, async (signal) => {
      let response: Response;
      try {
        response = await this.#fetch(validatedUrl, {
          ...(input.body !== undefined
            ? { body: JSON.stringify(input.body) }
            : {}),
          headers: {
            accept: "application/json",
            authorization: `Bearer ${accessToken}`,
            ...(input.body !== undefined
              ? { "content-type": "application/json" }
              : {}),
            ...(input.extraHeaders ?? {}),
          },
          method: input.method,
          redirect: "error",
          signal,
        });
      } catch (error) {
        throw scrubFetchError(error, accessToken, signal);
      }
      if (!response.ok) {
        throw mapGraphHttpError(response.status);
      }
      if (
        input.allowEmptyResponse &&
        (response.status === 202 ||
          response.status === 204 ||
          response.body === null)
      ) {
        return {};
      }
      const bytes = await readBoundedBytes(
        response,
        MAX_JSON_RESPONSE_BYTES,
        signal,
        "Microsoft Graph response exceeds the permitted size.",
      );
      if (bytes.byteLength === 0 && input.allowEmptyResponse) return {};
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
      } catch {
        throw new MicrosoftConnectorError(
          "Microsoft Graph returned invalid JSON.",
          "invalid_provider_response",
        );
      }
      if (!isRecord(parsed)) {
        throw new MicrosoftConnectorError(
          "Microsoft Graph returned an invalid response.",
          "invalid_provider_response",
        );
      }
      return parsed;
    });
  }

  async #downloadBytes(input: {
    readonly authenticated: boolean;
    readonly scopes?: readonly string[];
    readonly signal?: AbortSignal;
    readonly url: string;
  }): Promise<Uint8Array> {
    const validatedUrl = input.authenticated
      ? validateGraphUrl(input.url)
      : optionalMicrosoftDownloadUrl(input.url);
    if (!validatedUrl) {
      throw new MicrosoftConnectorError(
        "Microsoft download URL is outside the approved endpoints.",
        "configuration",
      );
    }
    const accessToken = input.authenticated
      ? await this.#issueToken(input.scopes ?? MICROSOFT_LIVE_SCOPES.filesRead)
      : undefined;
    return this.#withDeadline(input.signal, async (signal) => {
      let response: Response;
      try {
        response = await this.#fetch(validatedUrl, {
          headers: accessToken
            ? { authorization: `Bearer ${accessToken}` }
            : {},
          method: "GET",
          redirect: "error",
          signal,
        });
      } catch (error) {
        throw scrubFetchError(error, accessToken, signal);
      }
      if (!response.ok) {
        throw mapGraphHttpError(response.status);
      }
      return readBoundedBytes(
        response,
        MAX_SHAREPOINT_DOWNLOAD_BYTES,
        signal,
        "That SharePoint or OneDrive file is too large to read (over 25 MB).",
      );
    });
  }

  async #withDeadline<T>(
    callerSignal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) {
        throw new MicrosoftConnectorError(
          "Microsoft request was cancelled.",
          "invalid_provider_response",
        );
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    try {
      return await operation(controller.signal);
    } catch (error) {
      if (timedOut) {
        throw new MicrosoftConnectorError(
          "Microsoft Graph request timed out.",
          "invalid_provider_response",
        );
      }
      if (callerSignal?.aborted) {
        throw new MicrosoftConnectorError(
          "Microsoft request was cancelled.",
          "invalid_provider_response",
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}

function buildGraphUrl(path: string, query: Record<string, string>): string {
  const url = new URL(
    `${GRAPH_ORIGIN}${GRAPH_PREFIX}${path.replace(/^\//u, "")}`,
  );
  const entries = Object.entries(query);
  if (entries.length) {
    url.search = new URLSearchParams(entries).toString();
  }
  return validateGraphUrl(url.toString());
}

function mapGraphHttpError(status: number): MicrosoftConnectorError {
  if (status === 401) {
    return new MicrosoftConnectorError(
      "Microsoft connection needs reauthorisation.",
      "token_revoked",
    );
  }
  if (status === 403) {
    return new MicrosoftConnectorError(
      "Microsoft denied access to the requested resource. Check that the required permission is granted.",
      "access_denied",
    );
  }
  if (status === 404) {
    return new MicrosoftConnectorError(
      "That Microsoft 365 item could not be found.",
      "invalid_provider_response",
    );
  }
  if (status === 429) {
    return new MicrosoftConnectorError(
      "Microsoft Graph is rate limited.",
      "rate_limited",
    );
  }
  if (status >= 500) {
    return new MicrosoftConnectorError(
      "Microsoft Graph returned a temporary server error.",
      "invalid_provider_response",
    );
  }
  return new MicrosoftConnectorError(
    `Microsoft Graph request failed (HTTP ${status}).`,
    "invalid_provider_response",
  );
}

function scrubFetchError(
  error: unknown,
  accessToken: string | undefined,
  signal: AbortSignal,
): MicrosoftConnectorError {
  if (error instanceof MicrosoftConnectorError) return error;
  if (signal.aborted) {
    return new MicrosoftConnectorError(
      "Microsoft Graph request was aborted.",
      "invalid_provider_response",
    );
  }
  const raw = error instanceof Error ? error.message : "";
  if (/redirect/iu.test(raw)) {
    return new MicrosoftConnectorError(
      "Microsoft Graph returned an unexpected redirect.",
      "invalid_provider_response",
    );
  }
  // Never propagate raw error text that might echo tokens, URLs, or headers.
  if (accessToken && raw.includes(accessToken)) {
    return new MicrosoftConnectorError(
      "Microsoft Graph network request failed.",
      "invalid_provider_response",
    );
  }
  return new MicrosoftConnectorError(
    "Microsoft Graph network request failed.",
    "invalid_provider_response",
  );
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  tooLargeMessage: string,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new MicrosoftConnectorError(
      tooLargeMessage,
      "invalid_provider_response",
    );
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel();
        throw new MicrosoftConnectorError(
          "Microsoft Graph request was aborted.",
          "invalid_provider_response",
        );
      }
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new MicrosoftConnectorError(
          tooLargeMessage,
          "invalid_provider_response",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

function toMailSummary(entry: Record<string, unknown>): MicrosoftMailSummaryV1 {
  const id = typeof entry.id === "string" ? entry.id : "";
  const subject =
    typeof entry.subject === "string" && entry.subject.trim()
      ? boundedText(entry.subject.trim(), 500)
      : "(no subject)";
  const from = formatRecipient(entry.from);
  const to = formatRecipients(entry.toRecipients);
  const date =
    typeof entry.receivedDateTime === "string" && entry.receivedDateTime
      ? entry.receivedDateTime
      : undefined;
  const snippet =
    typeof entry.bodyPreview === "string"
      ? boundedText(entry.bodyPreview.trim(), 500)
      : "";
  const unread = entry.isRead === false;
  const webUrl = optionalMicrosoftDeepLink(entry.webLink, "outlook");
  return {
    ...(date ? { date } : {}),
    from,
    id,
    snippet,
    subject,
    to,
    unread,
    ...(webUrl ? { webUrl } : {}),
  };
}

function toCalendarEvent(
  entry: Record<string, unknown>,
): MicrosoftCalendarEventV1 {
  const id = typeof entry.id === "string" ? entry.id : "";
  const title =
    typeof entry.subject === "string" && entry.subject.trim()
      ? boundedText(entry.subject.trim(), 500)
      : "(no title)";
  const start = extractGraphDateTime(entry.start);
  const end = extractGraphDateTime(entry.end);
  const locationObj = isRecord(entry.location) ? entry.location : undefined;
  const location =
    typeof locationObj?.displayName === "string"
      ? boundedText(locationObj.displayName.trim(), 500)
      : "";
  const organizer = formatRecipient(entry.organizer);
  const attendees = Array.isArray(entry.attendees)
    ? entry.attendees
        .map((attendee) => formatRecipient(attendee))
        .filter(Boolean)
    : [];
  const bodyObj = isRecord(entry.body) ? entry.body : undefined;
  const rawBody =
    typeof bodyObj?.content === "string"
      ? bodyObj.contentType === "html"
        ? htmlToText(bodyObj.content)
        : bodyObj.content.trim()
      : typeof entry.bodyPreview === "string"
        ? entry.bodyPreview.trim()
        : "";
  const webUrl = optionalMicrosoftDeepLink(entry.webLink, "outlook");
  return {
    attendees,
    description: boundedText(rawBody, 4_000),
    end,
    id,
    location,
    organizer,
    start,
    title,
    ...(webUrl ? { webUrl } : {}),
  };
}

function toDriveFile(
  entry: Record<string, unknown>,
  fallbackDriveId?: string,
): MicrosoftDriveFileV1 | undefined {
  const id = typeof entry.id === "string" ? entry.id : "";
  const name =
    typeof entry.name === "string" && entry.name.trim()
      ? boundedText(entry.name.trim(), 500)
      : "";
  if (!id || !name) return undefined;
  const fileObj = isRecord(entry.file) ? entry.file : undefined;
  const parentRef = isRecord(entry.parentReference)
    ? entry.parentReference
    : undefined;
  const driveId =
    typeof parentRef?.driveId === "string" && parentRef.driveId
      ? parentRef.driveId
      : fallbackDriveId;
  const mimeType =
    typeof fileObj?.mimeType === "string" && fileObj.mimeType
      ? fileObj.mimeType
      : guessMimeType(name);
  const modifiedAt =
    typeof entry.lastModifiedDateTime === "string" && entry.lastModifiedDateTime
      ? entry.lastModifiedDateTime
      : undefined;
  const size = typeof entry.size === "number" ? entry.size : undefined;
  const webUrl = optionalMicrosoftDeepLink(entry.webUrl, "sharepoint");
  return {
    ...(driveId ? { driveId } : {}),
    id,
    mimeType,
    ...(modifiedAt ? { modifiedAt } : {}),
    name,
    ...(size !== undefined ? { size } : {}),
    ...(webUrl ? { webUrl } : {}),
  };
}

function extractGraphSearchDriveItems(
  payload: Record<string, unknown>,
): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  const sets = Array.isArray(payload.value) ? payload.value : [];
  for (const set of sets) {
    if (!isRecord(set) || !Array.isArray(set.hitsContainers)) continue;
    for (const container of set.hitsContainers) {
      if (!isRecord(container) || !Array.isArray(container.hits)) continue;
      for (const hit of container.hits) {
        if (isRecord(hit) && isRecord(hit.resource)) {
          items.push(hit.resource);
        }
      }
    }
  }
  return items;
}

function formatRecipient(value: unknown): string {
  if (!isRecord(value)) return "";
  const email = isRecord(value.emailAddress) ? value.emailAddress : undefined;
  if (!email) return "";
  const name = typeof email.name === "string" ? email.name.trim() : "";
  const address = typeof email.address === "string" ? email.address.trim() : "";
  if (name && address && name.toLowerCase() !== address.toLowerCase()) {
    return boundedText(`${name} <${address}>`, 500);
  }
  return boundedText(address || name, 500);
}

function formatRecipients(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return boundedText(
    value.map(formatRecipient).filter(Boolean).join(", "),
    1_000,
  );
}

function extractGraphDateTime(value: unknown): string {
  if (!isRecord(value)) return "";
  const dateTime = typeof value.dateTime === "string" ? value.dateTime : "";
  const timeZone = typeof value.timeZone === "string" ? value.timeZone : "";
  if (!dateTime) return "";
  if (
    timeZone &&
    timeZone.toUpperCase() === "UTC" &&
    !/[Zz]|[+-]\d{2}:\d{2}$/u.test(dateTime)
  ) {
    return `${dateTime}Z`;
  }
  return dateTime;
}

export function htmlToText(html: string): string {
  return decodeHtmlEntities(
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

function decodeHtmlEntities(text: string): string {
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

function optionalMicrosoftDeepLink(
  value: unknown,
  family: "outlook" | "sharepoint",
): string | undefined {
  if (typeof value !== "string" || value.length > 2_048) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) {
      return undefined;
    }
    const host = url.hostname.toLowerCase();
    const approved =
      family === "outlook"
        ? [
            "outlook.cloud.microsoft",
            "outlook.office.com",
            "outlook.office365.com",
            "outlook.live.com",
          ].includes(host)
        : host === "sharepoint.com" ||
          host.endsWith(".sharepoint.com") ||
          host === "onedrive.live.com" ||
          host === "1drv.ms";
    return approved ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function optionalMicrosoftDownloadUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4_096) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) {
      return undefined;
    }
    const host = url.hostname.toLowerCase();
    const approved =
      host === "graph.microsoft.com" ||
      host.endsWith(".sharepoint.com") ||
      host.endsWith(".1drv.com") ||
      host.endsWith(".onedrive.com") ||
      host.endsWith(".livefilestore.com") ||
      host.endsWith(".svc.ms") ||
      host.endsWith(".microsoftusercontent.com");
    return approved ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function isPlainTextMimeType(mimeType: string, name: string): boolean {
  const lowerMime = mimeType.toLowerCase();
  if (
    lowerMime.startsWith("text/") ||
    lowerMime === "application/json" ||
    lowerMime === "application/xml" ||
    lowerMime === "application/javascript"
  ) {
    return true;
  }
  const lowerName = name.toLowerCase();
  return (
    lowerName.endsWith(".txt") ||
    lowerName.endsWith(".md") ||
    lowerName.endsWith(".csv") ||
    lowerName.endsWith(".json") ||
    lowerName.endsWith(".log")
  );
}

function guessMimeType(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".docx"))
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (lower.endsWith(".xlsx"))
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (lower.endsWith(".pptx"))
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".md")) return "text/markdown";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function requireRecipients(
  values: readonly string[],
  field: string,
): readonly string[] {
  if (!Array.isArray(values) || values.length === 0 || values.length > 50) {
    throw new TypeError(`Microsoft mail ${field} list is invalid.`);
  }
  return values.map((entry) => validateEmailAddress(entry));
}

export function validateEmailAddress(value: string): string {
  const trimmed = value.trim();
  const angleMatch = /<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>$/u.exec(trimmed);
  const candidate = angleMatch ? angleMatch[1]! : trimmed;
  if (
    trimmed.length > 320 ||
    /[\r\n\0]/u.test(trimmed) ||
    !/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/u.test(candidate)
  ) {
    throw new TypeError(`"${value.slice(0, 80)}" is not an email address.`);
  }
  return candidate;
}

function boundedHeaderText(value: string, maximum: number): string {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/u.test(trimmed)) {
    throw new TypeError("Text cannot be empty or contain line breaks.");
  }
  return boundedText(trimmed, maximum);
}

function providerId(value: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 512 ||
    /[\0\r\n/\\?#]/u.test(value)
  ) {
    throw new TypeError("Microsoft identifier is invalid.");
  }
  return value;
}

function boundedSearchQuery(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\0\r\n]/u.test(trimmed)) {
    throw new TypeError("Microsoft search query is invalid.");
  }
  return trimmed;
}

function isoTime(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new TypeError(`"${value}" is not a valid ISO 8601 time.`);
  }
  return new Date(parsed).toISOString();
}

function boundedLimit(value: number | undefined): number {
  return Math.max(1, Math.min(MAX_RESULTS, Math.trunc(value ?? 10)));
}

function boundedText(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum)}…`;
}

function validTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) {
    throw new TypeError("Microsoft live request timeout is invalid.");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
