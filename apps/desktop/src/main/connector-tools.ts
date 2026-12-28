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

import type { ApprovalResourceScopeV1 } from "./approval-grants.js";
import type { ApprovalSafetyFloorV1 } from "./approval-safety-floor.js";
import type { CodeGitHubShippingV1 } from "./code-tools.js";
import type { CloudflareDeployServiceV1 } from "./deploy-tools.js";

/*
 * The person's connected services as chat tools. Each tool exists only when
 * its service is connected. Reads run straight away; every write goes
 * through `ToolWriteGateV1`, which shows the exact payload in a main-owned
 * dialog and records the action before anything leaves the machine.
 *
 * Everything a service returns is untrusted content, classified as
 * confidential: it is the person's own mail, calendar and documents.
 */

const SERVICE_CLASSIFICATION: DataClassification = "confidential";
/**
 * The longest text a write may carry: the approval dialog shows it whole,
 * and a native dialog stays readable up to about this size.
 */
export const MAX_WRITE_TEXT = 6_000;
const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

/** A record a tool returned, in the shape needed to cite it. */
export interface ServiceRecordV1 {
  readonly content: string;
  readonly id: string;
  readonly title: string;
  readonly url?: string;
}

export interface GmailMessageSummaryV1 {
  readonly date?: string;
  readonly from: string;
  readonly id: string;
  readonly snippet: string;
  readonly subject: string;
  readonly to: string;
  readonly unread: boolean;
  readonly webUrl: string;
}

export interface CalendarEventV1 {
  readonly attendees: readonly string[];
  readonly description: string;
  readonly end: string;
  readonly id: string;
  readonly location: string;
  readonly start: string;
  readonly title: string;
  readonly webUrl?: string;
}

export interface MailDraftV1 {
  readonly body: string;
  readonly cc?: readonly string[];
  readonly inReplyTo?: string;
  readonly subject: string;
  readonly to: readonly string[];
}

export interface EventDraftV1 {
  readonly attendees?: readonly string[];
  readonly description?: string;
  readonly end: string;
  readonly location?: string;
  readonly start: string;
  readonly title: string;
}

export interface GoogleServiceV1 {
  readonly account: string;
  readonly createDraft: (
    draft: MailDraftV1,
    signal?: AbortSignal,
  ) => Promise<{ readonly id: string }>;
  readonly createEvent: (
    event: EventDraftV1,
    signal?: AbortSignal,
  ) => Promise<CalendarEventV1>;
  readonly listEvents: (
    input: {
      readonly calendarId?: string;
      readonly from: string;
      readonly query?: string;
      readonly to: string;
    },
    signal?: AbortSignal,
  ) => Promise<readonly CalendarEventV1[]>;
  readonly listEventsDetailed?: (
    input: {
      readonly calendarId?: string;
      readonly from: string;
      readonly query?: string;
      readonly to: string;
    },
    signal?: AbortSignal,
  ) => Promise<{
    readonly calendarId: string;
    readonly coveredUntil?: string;
    readonly events: readonly CalendarEventV1[];
    readonly pagesFetched: number;
    readonly timeZone?: string;
    readonly truncated: boolean;
  }>;
  readonly readDrive: (
    id: string,
    signal?: AbortSignal,
  ) => Promise<ServiceRecordV1>;
  readonly readMail: (
    id: string,
    signal?: AbortSignal,
  ) => Promise<
    GmailMessageSummaryV1 & { readonly body: string; readonly cc: string }
  >;
  readonly searchDrive: (
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<
    readonly {
      readonly id: string;
      readonly mimeType: string;
      readonly modifiedAt?: string;
      readonly name: string;
      readonly webUrl?: string;
    }[]
  >;
  readonly searchMail: (
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<readonly GmailMessageSummaryV1[]>;
  readonly sendMail: (
    draft: MailDraftV1,
    signal?: AbortSignal,
  ) => Promise<{ readonly id: string }>;
}

export interface GitHubServiceV1 extends CodeGitHubShippingV1 {
  readonly findRepositories?: (
    query: string,
    signal?: AbortSignal,
  ) => Promise<readonly ServiceRecordV1[]>;
  readonly comment: (
    input: {
      readonly body: string;
      readonly number: number;
      readonly repository: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ readonly webUrl: string }>;
  readonly createIssue: (
    input: {
      readonly body: string;
      readonly repository: string;
      readonly title: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ readonly number: number; readonly webUrl: string }>;
  /** Used by the coding agent's approved pull request tool. */
  readonly createPullRequest?: (
    input: {
      readonly base: string;
      readonly body: string;
      readonly draft: boolean;
      readonly head: string;
      readonly repository: string;
      readonly title: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ readonly number: number; readonly webUrl: string }>;
  /**
   * Runs a main-process git step with the account token (see host-git.ts).
   * Never exposed to a tool result, the renderer or the sandbox.
   */
  readonly withGitToken?: <T>(
    operation: (token: string) => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  readonly listPullRequests: (
    input: {
      readonly repository: string;
      readonly state: "all" | "closed" | "open";
    },
    signal?: AbortSignal,
  ) => Promise<
    readonly {
      readonly author: string;
      readonly body: string;
      readonly number: number;
      readonly state: string;
      readonly title: string;
      readonly updatedAt: string;
      readonly webUrl: string;
    }[]
  >;
  readonly readFile: (
    input: {
      readonly path: string;
      readonly ref?: string;
      readonly repository: string;
    },
    signal?: AbortSignal,
  ) => Promise<ServiceRecordV1>;
  readonly searchCode: (
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<
    readonly {
      readonly fragments: readonly string[];
      readonly path: string;
      readonly repository: string;
      readonly webUrl: string;
    }[]
  >;
}

export interface NotionServiceV1 {
  readonly createPage: (page: {
    readonly content: string;
    readonly parentPageId?: string;
    readonly title: string;
  }) => Promise<{ readonly url: string }>;
  readonly read: (idOrUrl: string) => Promise<ServiceRecordV1>;
  readonly search: (
    query: string,
    limit: number,
  ) => Promise<
    readonly {
      readonly id: string;
      readonly snippet: string;
      readonly title: string;
      readonly url: string;
    }[]
  >;
}

export interface SentryServiceV1 {
  readonly listIssues: (input: {
    readonly limit: number;
    readonly organisation?: string;
    readonly project?: string;
    readonly query?: string;
  }) => Promise<readonly Record<string, unknown>[]>;
  readonly organisations: readonly string[];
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

export interface MicrosoftEventDraftV1 {
  readonly attendees?: readonly string[];
  readonly end: string;
  readonly location?: string;
  readonly notes?: string;
  readonly start: string;
  readonly title: string;
}

export interface MicrosoftServiceV1 {
  readonly account: string;
  readonly createDraft: (
    draft: MailDraftV1,
    signal?: AbortSignal,
  ) => Promise<{ readonly id: string; readonly webUrl?: string }>;
  readonly createEvent: (
    event: MicrosoftEventDraftV1,
    signal?: AbortSignal,
  ) => Promise<CalendarEventV1>;
  readonly listEvents: (
    input: {
      readonly from: string;
      readonly query?: string;
      readonly to: string;
    },
    signal?: AbortSignal,
  ) => Promise<readonly CalendarEventV1[]>;
  readonly readMail: (
    id: string,
    signal?: AbortSignal,
  ) => Promise<
    MicrosoftMailSummaryV1 & { readonly body: string; readonly cc: string }
  >;
  readonly readSharePointItem: (
    input: { readonly driveId?: string; readonly id: string },
    signal?: AbortSignal,
  ) => Promise<ServiceRecordV1>;
  readonly searchMail: (
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<readonly MicrosoftMailSummaryV1[]>;
  readonly searchSharePoint: (
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<
    readonly {
      readonly driveId?: string;
      readonly id: string;
      readonly mimeType: string;
      readonly modifiedAt?: string;
      readonly name: string;
      readonly size?: number;
      readonly webUrl?: string;
    }[]
  >;
  readonly sendMail: (
    draft: MailDraftV1,
    signal?: AbortSignal,
  ) => Promise<{ readonly id: string }>;
}

export interface ConnectedServicesV1 {
  readonly cloudflare?: CloudflareDeployServiceV1;
  readonly github?: GitHubServiceV1;
  readonly google?: GoogleServiceV1;
  readonly microsoft?: MicrosoftServiceV1;
  readonly notion?: NotionServiceV1;
  readonly sentry?: SentryServiceV1;
}

/** One field of an approval card, shown exactly as it will be sent. */
export interface ApprovalFieldV1 {
  readonly label: string;
  readonly value: string;
}

export interface ToolWriteRequestV1 {
  /** Where it goes, for example "Gmail · me@example.com". */
  readonly destination: string;
  /** Optional expected git HEAD SHA captured when approval is requested. */
  readonly expectedHeadSha?: string;
  readonly fields: readonly ApprovalFieldV1[];
  /** The ledger's action kind. */
  readonly kind: string;
  readonly payload: JsonObject;
  /** "Send this email?" */
  readonly question: string;
  /** Optional async resolver for current git HEAD SHA immediately before execution. */
  readonly resolveCurrentHeadSha?: () => Promise<string | undefined>;
  /** Optional async revalidator; returns an error reason if stale/invalid, undefined if valid. */
  readonly revalidateBeforeExecute?: () => Promise<string | undefined>;
  /** Trusted tool policy. The request must be individually approved. */
  readonly requiresOneTimeApproval?: boolean;
  /**
   * Set by a trusted tool adapter when this spends money or deletes the
   * owner's data. Nothing automatic, Bypass included, may approve it.
   */
  readonly safetyFloor?: ApprovalSafetyFloorV1;
  /** Optional explicit resource scope for scoped approval grant evaluation. */
  readonly scope?: ApprovalResourceScopeV1;
  /** Connected account supplied by the tool adapter, never by tool arguments. */
  readonly standingPermissionAccount?: string;
  readonly toolCallId: string;
  readonly toolName: string;
}

export type ToolWriteOutcomeV1 =
  | { readonly status: "declined" }
  | { readonly reason: string; readonly status: "not_repeated" }
  | { readonly message: string; readonly status: "done"; readonly url?: string }
  | { readonly message: string; readonly status: "failed" };

/** Asks, records and runs one write; see `tool-approval.ts`. */
export interface ToolWriteGateV1 {
  run(
    request: ToolWriteRequestV1,
    execute: () => Promise<{ readonly message: string; readonly url?: string }>,
    signal?: AbortSignal,
  ): Promise<ToolWriteOutcomeV1>;
}

/** Every tool the connected services offer, reads and approved writes. */
export function connectorTools(
  services: ConnectedServicesV1,
  gate: ToolWriteGateV1,
  maxResultBytes: number,
): readonly TrustedChatToolV1[] {
  const tools: TrustedChatToolV1[] = [];
  const { github, google, microsoft, notion, sentry } = services;
  const read = readTool(maxResultBytes);
  const write = writeTool(gate, maxResultBytes);
  if (google) {
    tools.push(
      read({
        description:
          "Search the person's Gmail with Gmail search syntax, for example 'is:unread newer_than:3d' or 'from:alex invoice'. Returns senders, subjects, dates and snippets with message ids for gmail.read.",
        label: "Searching Gmail…",
        name: "gmail.search",
        properties: {
          limit: { maximum: 25, minimum: 1, type: "integer" },
          query: { maxLength: 500, minLength: 1, type: "string" },
        },
        required: ["query"],
        async run(args, signal) {
          const messages = await google.searchMail(
            stringArgument(args, "query", 500),
            integerArgument(args, "limit", 1, 25) ?? 10,
            signal,
          );
          return records(
            "gmail",
            messages.map((message) => ({
              content: `From: ${message.from}\nTo: ${message.to}\nDate: ${message.date ?? "unknown"}${message.unread ? "\nUnread" : ""}\nId: ${message.id}\n${message.snippet}`,
              id: message.id,
              title: message.subject,
              url: message.webUrl,
            })),
            "No emails matched.",
          );
        },
      }),
      read({
        description:
          "Read one Gmail message in full by its id from gmail.search.",
        label: "Reading the email…",
        name: "gmail.read",
        properties: { id: { maxLength: 200, minLength: 1, type: "string" } },
        required: ["id"],
        async run(args, signal) {
          const message = await google.readMail(
            stringArgument(args, "id", 200),
            signal,
          );
          return records("gmail", [
            {
              content: `From: ${message.from}\nTo: ${message.to}${message.cc ? `\nCc: ${message.cc}` : ""}\nDate: ${message.date ?? "unknown"}\nId: ${message.id}\n\n${message.body}`,
              id: message.id,
              title: message.subject,
              url: message.webUrl,
            },
          ]);
        },
      }),
      read({
        description:
          "List the person's Google Calendar events between two times (ISO 8601, for example 2026-10-23T00:00:00). Follows pagination automatically and warns if results are truncated. Defaults to the primary calendar; pass calendarId for a secondary calendar.",
        label: "Checking the calendar…",
        name: "calendar.list_events",
        properties: {
          calendarId: { maxLength: 200, minLength: 1, type: "string" },
          from: { maxLength: 40, minLength: 10, type: "string" },
          query: { maxLength: 200, minLength: 1, type: "string" },
          to: { maxLength: 40, minLength: 10, type: "string" },
        },
        required: ["from", "to"],
        async run(args, signal) {
          const query = optionalStringArgument(args, "query", 200);
          const calendarId = optionalStringArgument(args, "calendarId", 200);
          const from = stringArgument(args, "from", 40);
          const to = stringArgument(args, "to", 40);
          const req = {
            ...(calendarId ? { calendarId } : {}),
            from,
            ...(query ? { query } : {}),
            to,
          };
          const detailed = google.listEventsDetailed
            ? await google.listEventsDetailed(req, signal)
            : {
                calendarId: calendarId ?? "primary",
                events: await google.listEvents(req, signal),
                pagesFetched: 1,
                truncated: false,
              };
          const metaParts = [
            `Account: ${google.account}`,
            `Calendar: ${detailed.calendarId}`,
            ...(detailed.timeZone ? [`Timezone: ${detailed.timeZone}`] : []),
            `Range: ${from} to ${to}`,
            ...(query ? [`Filter: ${query}`] : []),
            `Fetched: ${detailed.events.length} event(s)`,
            ...(detailed.pagesFetched > 1
              ? [`Pages read: ${detailed.pagesFetched}`]
              : []),
          ];
          const warning = detailed.truncated
            ? `Partial result: reached the lookup limit${detailed.coveredUntil ? ` (covered through ${detailed.coveredUntil})` : ""}. Narrow the date range or add a query filter to see remaining events.`
            : undefined;
          const clipEventDescription = (desc: string): string => {
            const clean = desc.trim();
            return clean.length <= 240 ? clean : `${clean.slice(0, 239)}…`;
          };
          const items = detailed.events.map((event) => ({
            content: `${event.start} to ${event.end}${event.location ? `\nWhere: ${event.location}` : ""}${event.attendees.length ? `\nWith: ${event.attendees.join(", ")}` : ""}${event.description ? `\n${clipEventDescription(event.description)}` : ""}`,
            id: event.id,
            title: event.title,
            ...(event.webUrl ? { url: event.webUrl } : {}),
          }));
          const headerNote = [
            metaParts.join(" · "),
            ...(warning ? [warning] : []),
          ].join("\n");
          const out = records(
            "calendar",
            items,
            `There are no events in that window.\n${headerNote}`,
          );
          if (items.length === 0) return out;
          return {
            ...out,
            note: headerNote,
          };
        },
      }),
      read({
        description:
          "Search the person's Google Drive by file name and content. Returns file ids for drive.read.",
        label: "Searching Google Drive…",
        name: "drive.search",
        properties: {
          limit: { maximum: 25, minimum: 1, type: "integer" },
          query: { maxLength: 200, minLength: 1, type: "string" },
        },
        required: ["query"],
        async run(args, signal) {
          const files = await google.searchDrive(
            stringArgument(args, "query", 200),
            integerArgument(args, "limit", 1, 25) ?? 10,
            signal,
          );
          return records(
            "drive",
            files.map((file) => ({
              content: `Id: ${file.id}\nType: ${file.mimeType}${file.modifiedAt ? `\nModified: ${file.modifiedAt}` : ""}`,
              id: file.id,
              title: file.name,
              ...(file.webUrl ? { url: file.webUrl } : {}),
            })),
            "No Drive files matched.",
          );
        },
      }),
      read({
        description:
          "Read one Google Drive file's text by its id from drive.search (Docs, Sheets, Slides, PDFs, Office files and text).",
        label: "Reading the Drive file…",
        name: "drive.read",
        properties: { id: { maxLength: 200, minLength: 1, type: "string" } },
        required: ["id"],
        async run(args, signal) {
          return records("drive", [
            await google.readDrive(stringArgument(args, "id", 200), signal),
          ]);
        },
      }),
      write({
        description:
          "Save an email as a Gmail draft for the person to review and send themselves. The person is asked to approve the exact draft first. Use inReplyTo with a message id to reply in its thread.",
        label: "Saving the draft…",
        name: "gmail.create_draft",
        properties: mailProperties(),
        required: ["to", "subject", "body"],
        request(args, toolCallId) {
          const draft = mailDraft(args);
          return {
            destination: `Gmail drafts · ${google.account}`,
            fields: mailFields(draft),
            kind: "google.gmail.draft",
            payload: asJson(draft),
            question: "Save this email as a Gmail draft?",
            standingPermissionAccount: google.account,
            toolCallId,
            toolName: "gmail.create_draft",
          };
        },
        async act(args, signal) {
          const created = await google.createDraft(mailDraft(args), signal);
          return { message: `Saved as a draft (id ${created.id}).` };
        },
      }),
      write({
        description:
          "Send an email from the person's Gmail. The person is shown the exact email and must approve it before it is sent. Prefer gmail.create_draft unless they asked you to send.",
        label: "Sending the email…",
        name: "gmail.send",
        properties: mailProperties(),
        required: ["to", "subject", "body"],
        request(args, toolCallId) {
          const draft = mailDraft(args);
          return {
            destination: `Gmail · ${google.account}`,
            fields: mailFields(draft),
            kind: "google.gmail.send",
            payload: asJson(draft),
            question: "Send this email?",
            toolCallId,
            toolName: "gmail.send",
          };
        },
        async act(args, signal) {
          const sent = await google.sendMail(mailDraft(args), signal);
          return { message: `Sent (message id ${sent.id}).` };
        },
      }),
      write({
        description:
          "Create a Google Calendar event. Attendees, if any, are emailed an invitation. The person approves the exact event first.",
        label: "Creating the event…",
        name: "calendar.create_event",
        properties: {
          attendees: emailList(),
          description: { maxLength: 4_000, minLength: 1, type: "string" },
          end: { maxLength: 40, minLength: 10, type: "string" },
          location: { maxLength: 500, minLength: 1, type: "string" },
          start: { maxLength: 40, minLength: 10, type: "string" },
          title: { maxLength: 500, minLength: 1, type: "string" },
        },
        required: ["title", "start", "end"],
        request(args, toolCallId) {
          const event = eventDraft(args);
          return {
            destination: `Google Calendar · ${google.account}`,
            fields: [
              { label: "Title", value: event.title },
              { label: "Starts", value: event.start },
              { label: "Ends", value: event.end },
              ...(event.location
                ? [{ label: "Where", value: event.location }]
                : []),
              ...(event.attendees?.length
                ? [
                    {
                      label: "Invites",
                      value: `${event.attendees.join(", ")} (they will be emailed)`,
                    },
                  ]
                : []),
              ...(event.description
                ? [{ label: "Description", value: event.description }]
                : []),
            ],
            kind: "google.calendar.create",
            payload: asJson(event),
            question: "Create this calendar event?",
            toolCallId,
            toolName: "calendar.create_event",
          };
        },
        async act(args, signal) {
          const event = await google.createEvent(eventDraft(args), signal);
          return {
            message: `Created "${event.title}" from ${event.start} to ${event.end}.`,
            ...(event.webUrl ? { url: event.webUrl } : {}),
          };
        },
      }),
    );
  }
  if (microsoft) {
    tools.push(
      read({
        description:
          "Search the person's Outlook email with keywords or Outlook search syntax (for example 'from:alex invoice' or 'budget Q4'). Returns senders, subjects, dates and snippets with message ids for outlook.read.",
        label: "Searching Outlook…",
        name: "outlook.search",
        properties: {
          limit: { maximum: 25, minimum: 1, type: "integer" },
          query: { maxLength: 500, minLength: 1, type: "string" },
        },
        required: ["query"],
        async run(args, signal) {
          const messages = await microsoft.searchMail(
            stringArgument(args, "query", 500),
            integerArgument(args, "limit", 1, 25) ?? 10,
            signal,
          );
          return records(
            "outlook",
            messages.map((message) => ({
              content: `From: ${message.from}\nTo: ${message.to}\nDate: ${message.date ?? "unknown"}${message.unread ? "\nUnread" : ""}\nId: ${message.id}\n${message.snippet}`,
              id: message.id,
              title: message.subject,
              ...(message.webUrl ? { url: message.webUrl } : {}),
            })),
            "No Outlook emails matched.",
          );
        },
      }),
      read({
        description:
          "Read one Outlook email in full by its id from outlook.search.",
        label: "Reading the Outlook email…",
        name: "outlook.read",
        properties: { id: { maxLength: 512, minLength: 1, type: "string" } },
        required: ["id"],
        async run(args, signal) {
          const message = await microsoft.readMail(
            stringArgument(args, "id", 512),
            signal,
          );
          return records("outlook", [
            {
              content: `From: ${message.from}\nTo: ${message.to}${message.cc ? `\nCc: ${message.cc}` : ""}\nDate: ${message.date ?? "unknown"}\nId: ${message.id}\n\n${message.body}`,
              id: message.id,
              title: message.subject,
              ...(message.webUrl ? { url: message.webUrl } : {}),
            },
          ]);
        },
      }),
      read({
        description:
          "List the person's Outlook Calendar events between two times (ISO 8601, for example 2026-10-23T00:00:00Z). Use their local date and time to work out 'today', 'tomorrow' or 'this week'.",
        label: "Checking Outlook Calendar…",
        name: "outlook.calendar_list",
        properties: {
          from: { maxLength: 40, minLength: 10, type: "string" },
          query: { maxLength: 200, minLength: 1, type: "string" },
          to: { maxLength: 40, minLength: 10, type: "string" },
        },
        required: ["from", "to"],
        async run(args, signal) {
          const query = optionalStringArgument(args, "query", 200);
          const events = await microsoft.listEvents(
            {
              from: stringArgument(args, "from", 40),
              ...(query ? { query } : {}),
              to: stringArgument(args, "to", 40),
            },
            signal,
          );
          return records(
            "outlookcalendar",
            events.map((event) => ({
              content: `${event.start} to ${event.end}${event.location ? `\nWhere: ${event.location}` : ""}${event.attendees.length ? `\nWith: ${event.attendees.join(", ")}` : ""}${event.description ? `\n${event.description}` : ""}`,
              id: event.id,
              title: event.title,
              ...(event.webUrl ? { url: event.webUrl } : {}),
            })),
            "There are no Outlook calendar events in that window.",
          );
        },
      }),
      read({
        description:
          "Search the person's OneDrive and SharePoint files by name and content. Returns item ids and drive ids for sharepoint.read.",
        label: "Searching SharePoint & OneDrive…",
        name: "sharepoint.search",
        properties: {
          limit: { maximum: 25, minimum: 1, type: "integer" },
          query: { maxLength: 256, minLength: 1, type: "string" },
        },
        required: ["query"],
        async run(args, signal) {
          const files = await microsoft.searchSharePoint(
            stringArgument(args, "query", 256),
            integerArgument(args, "limit", 1, 25) ?? 10,
            signal,
          );
          return records(
            "sharepoint",
            files.map((file) => ({
              content: `Id: ${file.id}${file.driveId ? `\nDriveId: ${file.driveId}` : ""}\nType: ${file.mimeType}${file.modifiedAt ? `\nModified: ${file.modifiedAt}` : ""}`,
              id: file.driveId ? `${file.driveId}:${file.id}` : file.id,
              title: file.name,
              ...(file.webUrl ? { url: file.webUrl } : {}),
            })),
            "No SharePoint or OneDrive files matched.",
          );
        },
      }),
      read({
        description:
          "Read one OneDrive or SharePoint file's text by its id (and optional driveId) from sharepoint.search (PDFs, Word, Excel, PowerPoint, and text files up to 25 MB).",
        label: "Reading the SharePoint file…",
        name: "sharepoint.read",
        properties: {
          driveId: { maxLength: 512, minLength: 1, type: "string" },
          id: { maxLength: 512, minLength: 1, type: "string" },
        },
        required: ["id"],
        async run(args, signal) {
          const driveId = optionalStringArgument(args, "driveId", 512);
          return records("sharepoint", [
            await microsoft.readSharePointItem(
              {
                ...(driveId ? { driveId } : {}),
                id: stringArgument(args, "id", 512),
              },
              signal,
            ),
          ]);
        },
      }),
      write({
        description:
          "Save an email as an Outlook draft for the person to review and send themselves. The person is asked to approve the exact draft first.",
        label: "Saving the Outlook draft…",
        name: "outlook.create_draft",
        properties: outlookMailProperties(),
        required: ["to", "subject", "body"],
        request(args, toolCallId) {
          const draft = outlookMailDraft(args);
          return {
            destination: `Outlook drafts · ${microsoft.account}`,
            fields: mailFields(draft),
            kind: "microsoft.outlook.draft",
            payload: asJson(draft),
            question: "Save this email as an Outlook draft?",
            standingPermissionAccount: microsoft.account,
            toolCallId,
            toolName: "outlook.create_draft",
          };
        },
        async act(args, signal) {
          const created = await microsoft.createDraft(
            outlookMailDraft(args),
            signal,
          );
          return {
            message: `Saved as an Outlook draft (id ${created.id}).`,
            ...(created.webUrl ? { url: created.webUrl } : {}),
          };
        },
      }),
      write({
        description:
          "Send an email from the person's Outlook account. The person is shown the exact email and must approve it before it is sent. Prefer outlook.create_draft unless they asked you to send.",
        label: "Sending the Outlook email…",
        name: "outlook.send_mail",
        properties: outlookMailProperties(),
        required: ["to", "subject", "body"],
        request(args, toolCallId) {
          const draft = outlookMailDraft(args);
          return {
            destination: `Outlook · ${microsoft.account}`,
            fields: mailFields(draft),
            kind: "microsoft.outlook.send",
            payload: asJson(draft),
            question: "Send this email via Outlook?",
            toolCallId,
            toolName: "outlook.send_mail",
          };
        },
        async act(args, signal) {
          const sent = await microsoft.sendMail(outlookMailDraft(args), signal);
          return { message: `Sent via Outlook (id ${sent.id}).` };
        },
      }),
      write({
        description:
          "Create an Outlook Calendar event. Attendees, if any, are emailed an invitation. The person approves the exact event first.",
        label: "Creating the Outlook event…",
        name: "outlook.create_event",
        properties: {
          attendees: emailList(),
          end: { maxLength: 40, minLength: 10, type: "string" },
          location: { maxLength: 500, minLength: 1, type: "string" },
          notes: { maxLength: 4_000, minLength: 1, type: "string" },
          start: { maxLength: 40, minLength: 10, type: "string" },
          title: { maxLength: 500, minLength: 1, type: "string" },
        },
        required: ["title", "start", "end"],
        request(args, toolCallId) {
          const event = microsoftEventDraft(args);
          return {
            destination: `Outlook Calendar · ${microsoft.account}`,
            fields: [
              { label: "Title", value: event.title },
              { label: "Starts", value: event.start },
              { label: "Ends", value: event.end },
              ...(event.location
                ? [{ label: "Where", value: event.location }]
                : []),
              ...(event.attendees?.length
                ? [
                    {
                      label: "Invites",
                      value: `${event.attendees.join(", ")} (they will be emailed)`,
                    },
                  ]
                : []),
              ...(event.notes ? [{ label: "Notes", value: event.notes }] : []),
            ],
            kind: "microsoft.calendar.create",
            payload: asJson(event),
            question: "Create this Outlook calendar event?",
            toolCallId,
            toolName: "outlook.create_event",
          };
        },
        async act(args, signal) {
          const event = await microsoft.createEvent(
            microsoftEventDraft(args),
            signal,
          );
          return {
            message: `Created "${event.title}" from ${event.start} to ${event.end}.`,
            ...(event.webUrl ? { url: event.webUrl } : {}),
          };
        },
      }),
    );
  }
  if (github) {
    if (github.findRepositories) {
      const findRepositories = github.findRepositories;
      tools.push(
        read({
          name: "github.find_repositories",
          label: "Finding connected GitHub repositories…",
          description:
            "Find repositories granted to the connected GitHub app by project or repository name. Use the returned owner/name with github.read_file.",
          properties: {
            query: { type: "string", minLength: 1, maxLength: 100 },
          },
          required: ["query"],
          async run(args, signal) {
            return records(
              "github",
              await findRepositories(
                stringArgument(args, "query", 100),
                signal,
              ),
              "No connected repository matched.",
            );
          },
        }),
      );
    }
    tools.push(
      read({
        description:
          "Search code in the person's connected GitHub repositories with GitHub code search syntax, for example 'parseConfig repo:owner/name' or 'TODO language:ts'.",
        label: "Searching GitHub code…",
        name: "github.search_code",
        properties: {
          limit: { maximum: 20, minimum: 1, type: "integer" },
          query: { maxLength: 300, minLength: 1, type: "string" },
        },
        required: ["query"],
        async run(args, signal) {
          const hits = await github.searchCode(
            stringArgument(args, "query", 300),
            integerArgument(args, "limit", 1, 20) ?? 10,
            signal,
          );
          return records(
            "github",
            hits.map((hit) => ({
              content: `${hit.repository}: ${hit.path}\n${hit.fragments.join("\n…\n")}`,
              id: `${hit.repository}/${hit.path}`,
              title: `${hit.repository} ${hit.path}`,
              url: hit.webUrl,
            })),
            "No code matched.",
          );
        },
      }),
      read({
        description:
          "Read one file (or list one directory) from a connected GitHub repository, at a branch, tag or commit (default branch when omitted).",
        label: "Reading from GitHub…",
        name: "github.read_file",
        properties: {
          path: { maxLength: 500, minLength: 1, type: "string" },
          ref: { maxLength: 200, minLength: 1, type: "string" },
          repository: repositoryProperty(),
        },
        required: ["repository", "path"],
        async run(args, signal) {
          const ref = optionalStringArgument(args, "ref", 200);
          return records("github", [
            await github.readFile(
              {
                path: stringArgument(args, "path", 500),
                ...(ref ? { ref } : {}),
                repository: repositoryArgument(args),
              },
              signal,
            ),
          ]);
        },
      }),
      read({
        description:
          "List pull requests in a connected GitHub repository, most recently updated first.",
        label: "Listing pull requests…",
        name: "github.list_prs",
        properties: {
          repository: repositoryProperty(),
          state: { enum: ["open", "closed", "all"], type: "string" },
        },
        required: ["repository"],
        async run(args, signal) {
          const state = optionalStringArgument(args, "state", 10) ?? "open";
          if (state !== "open" && state !== "closed" && state !== "all")
            throw new TypeError("Tool argument state is invalid.");
          const repository = repositoryArgument(args);
          const pulls = await github.listPullRequests(
            { repository, state },
            signal,
          );
          return records(
            "github",
            pulls.map((pull) => ({
              content: `#${pull.number} ${pull.state} by ${pull.author}, updated ${pull.updatedAt}\n${pull.body.slice(0, 1_500)}`,
              id: `${repository}#${pull.number}`,
              title: `${repository}#${pull.number} ${pull.title}`,
              url: pull.webUrl,
            })),
            "There are no pull requests in that state.",
          );
        },
      }),
      write({
        description:
          "Open an issue in a connected GitHub repository. The person approves the exact title and body first.",
        label: "Opening the issue…",
        name: "github.create_issue",
        properties: {
          body: { maxLength: MAX_WRITE_TEXT, minLength: 1, type: "string" },
          repository: repositoryProperty(),
          title: { maxLength: 256, minLength: 1, type: "string" },
        },
        required: ["repository", "title", "body"],
        request(args, toolCallId) {
          const issue = {
            body: stringArgument(args, "body", MAX_WRITE_TEXT),
            repository: repositoryArgument(args),
            title: stringArgument(args, "title", 256),
          };
          return {
            destination: `GitHub · ${issue.repository}`,
            fields: [
              { label: "Repository", value: issue.repository },
              { label: "Title", value: issue.title },
              { label: "Body", value: issue.body },
            ],
            kind: "github.issue.create",
            payload: issue,
            question: "Open this GitHub issue?",
            toolCallId,
            toolName: "github.create_issue",
          };
        },
        async act(args, signal) {
          const created = await github.createIssue(
            {
              body: stringArgument(args, "body", MAX_WRITE_TEXT),
              repository: repositoryArgument(args),
              title: stringArgument(args, "title", 256),
            },
            signal,
          );
          return {
            message: `Opened issue #${created.number}.`,
            url: created.webUrl,
          };
        },
      }),
      write({
        description:
          "Comment on an issue or pull request in a connected GitHub repository. The person approves the exact comment first.",
        label: "Posting the comment…",
        name: "github.comment",
        properties: {
          body: { maxLength: MAX_WRITE_TEXT, minLength: 1, type: "string" },
          number: { maximum: 10_000_000, minimum: 1, type: "integer" },
          repository: repositoryProperty(),
        },
        required: ["repository", "number", "body"],
        request(args, toolCallId) {
          const comment = {
            body: stringArgument(args, "body", MAX_WRITE_TEXT),
            number: integerArgument(args, "number", 1, 10_000_000)!,
            repository: repositoryArgument(args),
          };
          return {
            destination: `GitHub · ${comment.repository}#${comment.number}`,
            fields: [
              {
                label: "On",
                value: `${comment.repository}#${comment.number}`,
              },
              { label: "Comment", value: comment.body },
            ],
            kind: "github.comment.create",
            payload: comment,
            question: "Post this GitHub comment?",
            toolCallId,
            toolName: "github.comment",
          };
        },
        async act(args, signal) {
          const posted = await github.comment(
            {
              body: stringArgument(args, "body", MAX_WRITE_TEXT),
              number: integerArgument(args, "number", 1, 10_000_000)!,
              repository: repositoryArgument(args),
            },
            signal,
          );
          return { message: "Comment posted.", url: posted.webUrl };
        },
      }),
    );
  }
  if (notion) {
    tools.push(
      read({
        description:
          "Search the Notion pages the person shared with Teyrin. Returns page ids and URLs for notion.read.",
        label: "Searching Notion…",
        name: "notion.search",
        properties: {
          limit: { maximum: 25, minimum: 1, type: "integer" },
          query: { maxLength: 500, minLength: 1, type: "string" },
        },
        required: ["query"],
        async run(args) {
          const hits = await notion.search(
            stringArgument(args, "query", 500),
            integerArgument(args, "limit", 1, 25) ?? 10,
          );
          return records(
            "notion",
            hits.map((hit) => ({
              content: `Id: ${hit.id}\n${hit.snippet}`,
              id: hit.id,
              title: hit.title,
              url: hit.url,
            })),
            "No Notion pages matched.",
          );
        },
      }),
      read({
        description: "Read one Notion page by its id or URL.",
        label: "Reading the Notion page…",
        name: "notion.read",
        properties: { id: { maxLength: 500, minLength: 1, type: "string" } },
        required: ["id"],
        async run(args) {
          return records("notion", [
            await notion.read(stringArgument(args, "id", 500)),
          ]);
        },
      }),
      write({
        description:
          "Create a Notion page with a title and Markdown content, optionally under a parent page. The person approves the exact page first.",
        label: "Creating the Notion page…",
        name: "notion.create_page",
        properties: {
          content: { maxLength: MAX_WRITE_TEXT, minLength: 1, type: "string" },
          parentPageId: { maxLength: 200, minLength: 1, type: "string" },
          title: { maxLength: 500, minLength: 1, type: "string" },
        },
        required: ["title", "content"],
        request(args, toolCallId) {
          const page = notionPage(args);
          return {
            destination: "Notion",
            fields: [
              { label: "Title", value: page.title },
              ...(page.parentPageId
                ? [{ label: "Under page", value: page.parentPageId }]
                : []),
              { label: "Content", value: page.content },
            ],
            kind: "notion.page.create",
            payload: asJson(page),
            question: "Create this Notion page?",
            toolCallId,
            toolName: "notion.create_page",
          };
        },
        async act(args) {
          const created = await notion.createPage(notionPage(args));
          return {
            message: "Page created.",
            ...(created.url ? { url: created.url } : {}),
          };
        },
      }),
    );
  }
  if (sentry) {
    tools.push(
      read({
        description: `List Sentry issues with Sentry search syntax (default 'is:unresolved'). Organisations: ${sentry.organisations.join(", ")}.`,
        label: "Checking Sentry…",
        name: "sentry.list_issues",
        properties: {
          limit: { maximum: 50, minimum: 1, type: "integer" },
          organisation: { maxLength: 100, minLength: 1, type: "string" },
          project: { maxLength: 100, minLength: 1, type: "string" },
          query: { maxLength: 300, minLength: 1, type: "string" },
        },
        required: [],
        async run(args) {
          const organisation = optionalStringArgument(
            args,
            "organisation",
            100,
          );
          const project = optionalStringArgument(args, "project", 100);
          const query = optionalStringArgument(args, "query", 300);
          const issues = await sentry.listIssues({
            limit: integerArgument(args, "limit", 1, 50) ?? 20,
            ...(organisation ? { organisation } : {}),
            ...(project ? { project } : {}),
            ...(query ? { query } : {}),
          });
          return records(
            "sentry",
            issues.map((issue) => ({
              content: `${String(issue["shortId"] ?? "")} ${String(issue["level"] ?? "")} in ${String(issue["project"] ?? "")}: ${String(issue["count"] ?? "?")} events, ${String(issue["userCount"] ?? "?")} users, last seen ${String(issue["lastSeen"] ?? "")}\n${String(issue["culprit"] ?? "")}`,
              id: String(issue["id"] ?? ""),
              title: String(issue["title"] ?? "Sentry issue"),
              ...(typeof issue["permalink"] === "string" && issue["permalink"]
                ? { url: issue["permalink"] }
                : {}),
            })),
            "No issues matched.",
          );
        },
      }),
    );
  }
  return tools;
}

type ToolProperties = Record<string, JsonObject>;

function readTool(maxResultBytes: number) {
  return (spec: {
    readonly description: string;
    readonly label: string;
    readonly name: string;
    readonly properties: ToolProperties;
    readonly required: readonly string[];
    run(
      args: JsonObject,
      signal: AbortSignal | undefined,
    ): Promise<RenderedRecords>;
  }): TrustedChatToolV1 => ({
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition(spec),
    deriveResultClassification: (record) =>
      record.classification ?? SERVICE_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: spec.label,
    maxResultBytes,
    name: spec.name,
    async execute(args, signal) {
      return render(await spec.run(args, signal), maxResultBytes);
    },
  });
}

function writeTool(gate: ToolWriteGateV1, maxResultBytes: number) {
  return (spec: {
    readonly description: string;
    readonly label: string;
    readonly name: string;
    readonly properties: ToolProperties;
    readonly required: readonly string[];
    request(args: JsonObject, toolCallId: string): ToolWriteRequestV1;
    act(
      args: JsonObject,
      signal: AbortSignal | undefined,
    ): Promise<{ readonly message: string; readonly url?: string }>;
  }): TrustedChatToolV1 => ({
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition(spec),
    deriveResultClassification: (record) =>
      record.classification ?? SERVICE_CLASSIFICATION,
    effectClass: "write",
    isEligible: () => true,
    label: spec.label,
    maxResultBytes,
    name: spec.name,
    async execute(args, signal, metadata) {
      // Arguments are validated before anything is shown or recorded.
      const request = spec.request(args, metadata?.toolCallId ?? "");
      if (!request.toolCallId)
        throw new TypeError("A write needs its tool call id.");
      const outcome = await gate.run(
        request,
        () => spec.act(args, signal),
        signal,
      );
      return writeResult(outcome);
    },
  });
}

/** What the model is told about a write, in words it can relay honestly. */
export function writeResult(
  outcome: ToolWriteOutcomeV1,
): TrustedChatToolResultV1 {
  switch (outcome.status) {
    case "declined":
      return {
        classification: "internal",
        content:
          "The person declined this. Nothing was done. Do not try again unless they ask.",
        status: "error",
      };
    case "not_repeated":
      return {
        classification: "internal",
        content: `This was not repeated: ${outcome.reason}`,
        status: "error",
      };
    case "failed":
      return {
        classification: "internal",
        content: `It failed: ${outcome.message} It may or may not have happened; tell the person and let them check before trying again.`,
        status: "error",
      };
    case "done":
      return {
        classification: SERVICE_CLASSIFICATION,
        content: `Done. ${outcome.message}${outcome.url ? ` Link: ${outcome.url}` : ""}`,
        status: "success",
      };
  }
}

function definition(spec: {
  readonly description: string;
  readonly name: string;
  readonly properties: ToolProperties;
  readonly required: readonly string[];
}) {
  return {
    description: spec.description,
    inputSchema: {
      additionalProperties: false,
      properties: spec.properties,
      ...(spec.required.length ? { required: [...spec.required] } : {}),
      type: "object",
    },
    name: spec.name,
  };
}

interface RenderedRecords {
  readonly empty?: string;
  readonly note?: string;
  readonly records: readonly {
    readonly citation: SourceCitation;
    readonly record: ServiceRecordV1;
  }[];
}

const SERVICE_LABELS = {
  calendar: "Google Calendar",
  drive: "Google Drive",
  github: "GitHub",
  gmail: "Gmail",
  notion: "Notion",
  outlook: "Outlook",
  outlookcalendar: "Outlook Calendar",
  sentry: "Sentry",
  sharepoint: "SharePoint / OneDrive",
} as const;

export type ServiceNameV1 = keyof typeof SERVICE_LABELS;

function records(
  service: ServiceNameV1,
  items: readonly ServiceRecordV1[],
  empty?: string,
): RenderedRecords {
  return {
    ...(empty ? { empty } : {}),
    records: items.map((record) => ({
      citation: serviceCitation(service, record),
      record,
    })),
  };
}

function render(
  rendered: RenderedRecords,
  maxResultBytes: number,
): TrustedChatToolResultV1 {
  if (rendered.records.length === 0) {
    return {
      classification: "internal",
      content: rendered.empty ?? "Nothing was found.",
      status: "success",
    };
  }
  const totalCount = rendered.records.length;
  const headerPrefix = rendered.note ? `${rendered.note}\n\n` : "";
  const footerReserveBytes = 220;
  const headerBytes = Buffer.byteLength(headerPrefix, "utf8");
  const blocks: string[] = [];
  const citations: SourceCitation[] = [];
  let bodyBytes = 0;
  const budget = Math.max(0, maxResultBytes - headerBytes - footerReserveBytes);
  for (const { citation, record } of rendered.records) {
    let block = `[source:${citation.sourceId}] ${record.title}\n${record.content}`;
    const separator = blocks.length > 0 ? 2 : 0;
    const remaining = budget - bodyBytes - separator;
    if (remaining < 120) break;
    if (Buffer.byteLength(block, "utf8") > remaining) {
      block = `${truncateUtf8(block, Math.max(1, remaining - 20))}\n[cut to fit]`;
    }
    blocks.push(block);
    citations.push(citation);
    bodyBytes += separator + Buffer.byteLength(block, "utf8");
  }
  const buildFooter = (displayed: number): string => {
    const omitted = totalCount - displayed;
    if (omitted > 0) {
      return `\n\nDisplayed: ${displayed} of ${totalCount} (omitted ${omitted} due to output size limit; narrow the date range or query to see remaining items).`;
    }
    if (rendered.note) {
      return `\n\nDisplayed: ${displayed} of ${totalCount}.`;
    }
    return "";
  };
  let footer = buildFooter(blocks.length);
  let content = `${headerPrefix}${blocks.join("\n\n")}${footer}`;
  while (
    blocks.length > 0 &&
    Buffer.byteLength(content, "utf8") > maxResultBytes
  ) {
    blocks.pop();
    citations.pop();
    footer = buildFooter(blocks.length);
    content = `${headerPrefix}${blocks.join("\n\n")}${footer}`;
  }
  if (Buffer.byteLength(content, "utf8") > maxResultBytes) {
    content = truncateUtf8(content, maxResultBytes);
  }
  return {
    citations,
    classification: SERVICE_CLASSIFICATION,
    content,
    status: "success",
  };
}

/** A citation for a service record: its web link, and hashes of what was read. */
export function serviceCitation(
  service: ServiceNameV1,
  record: ServiceRecordV1,
): SourceCitation {
  const digest = (value: string) =>
    createHash("sha256").update(value, "utf8").digest("hex");
  const url =
    record.url && /^https:\/\/[^\s]+$/u.test(record.url)
      ? record.url
      : undefined;
  return {
    checksum: digest(record.content),
    classification: SERVICE_CLASSIFICATION,
    locator:
      url ?? `teyrin-service://${service}/${encodeURIComponent(record.id)}`,
    permissionStatus: "active",
    sourceId: `${service}.${digest(`${service}:${record.id}`).slice(0, 16)}`,
    title: `${SERVICE_LABELS[service]} · ${record.title}`.slice(0, 500),
    versionId: `v.${digest(record.content).slice(0, 16)}`,
  };
}

/** The service a cited source came from, by its source id. */
export function serviceForSourceId(sourceId: string): string | undefined {
  const prefix = /^([a-z]+)\.[a-f0-9]{16}$/u.exec(sourceId)?.[1];
  return prefix && prefix in SERVICE_LABELS
    ? SERVICE_LABELS[prefix as ServiceNameV1]
    : undefined;
}

/** A plain record as the ledger's JSON payload. */
function asJson(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function mailProperties(): ToolProperties {
  return {
    body: { maxLength: MAX_WRITE_TEXT, minLength: 1, type: "string" },
    cc: emailList(),
    inReplyTo: { maxLength: 200, minLength: 1, type: "string" },
    subject: { maxLength: 500, minLength: 1, type: "string" },
    to: emailList(),
  };
}

function outlookMailProperties(): ToolProperties {
  return {
    body: { maxLength: MAX_WRITE_TEXT, minLength: 1, type: "string" },
    cc: emailList(),
    subject: { maxLength: 500, minLength: 1, type: "string" },
    to: emailList(),
  };
}

function outlookMailDraft(args: JsonObject): MailDraftV1 {
  const cc = optionalStringList(args, "cc");
  return {
    body: stringArgument(args, "body", MAX_WRITE_TEXT),
    ...(cc ? { cc } : {}),
    subject: stringArgument(args, "subject", 500),
    to: stringList(args, "to"),
  };
}

function microsoftEventDraft(args: JsonObject): MicrosoftEventDraftV1 {
  const attendees = optionalStringList(args, "attendees");
  const location = optionalStringArgument(args, "location", 500);
  const notes = optionalStringArgument(args, "notes", 4_000);
  return {
    ...(attendees ? { attendees } : {}),
    end: stringArgument(args, "end", 40),
    ...(location ? { location } : {}),
    ...(notes ? { notes } : {}),
    start: stringArgument(args, "start", 40),
    title: stringArgument(args, "title", 500),
  };
}

function emailList(): JsonObject {
  return {
    items: { maxLength: 320, minLength: 3, type: "string" },
    maxItems: 50,
    minItems: 1,
    type: "array",
  };
}

function repositoryProperty(): JsonObject {
  return {
    description: "owner/name",
    maxLength: 200,
    minLength: 3,
    type: "string",
  };
}

function mailDraft(args: JsonObject): MailDraftV1 {
  const cc = optionalStringList(args, "cc");
  const inReplyTo = optionalStringArgument(args, "inReplyTo", 200);
  return {
    body: stringArgument(args, "body", MAX_WRITE_TEXT),
    ...(cc ? { cc } : {}),
    ...(inReplyTo ? { inReplyTo } : {}),
    subject: stringArgument(args, "subject", 500),
    to: stringList(args, "to"),
  };
}

function mailFields(draft: MailDraftV1): ApprovalFieldV1[] {
  return [
    { label: "To", value: draft.to.join(", ") },
    ...(draft.cc?.length ? [{ label: "Cc", value: draft.cc.join(", ") }] : []),
    ...(draft.inReplyTo
      ? [{ label: "In reply to", value: `message ${draft.inReplyTo}` }]
      : []),
    { label: "Subject", value: draft.subject },
    { label: "Body", value: draft.body },
  ];
}

function eventDraft(args: JsonObject): EventDraftV1 {
  const attendees = optionalStringList(args, "attendees");
  const description = optionalStringArgument(args, "description", 4_000);
  const location = optionalStringArgument(args, "location", 500);
  return {
    ...(attendees ? { attendees } : {}),
    ...(description ? { description } : {}),
    end: stringArgument(args, "end", 40),
    ...(location ? { location } : {}),
    start: stringArgument(args, "start", 40),
    title: stringArgument(args, "title", 500),
  };
}

function notionPage(args: JsonObject) {
  const parentPageId = optionalStringArgument(args, "parentPageId", 200);
  return {
    content: stringArgument(args, "content", MAX_WRITE_TEXT),
    ...(parentPageId ? { parentPageId } : {}),
    title: stringArgument(args, "title", 500),
  };
}

function repositoryArgument(args: JsonObject): string {
  const value = stringArgument(args, "repository", 200);
  if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/u.test(value))
    throw new TypeError("Name the repository as owner/name.");
  return value;
}

function stringArgument(
  value: JsonObject,
  key: string,
  maxLength: number,
): string {
  const candidate = value[key];
  if (
    typeof candidate !== "string" ||
    !candidate.trim() ||
    candidate.length > maxLength
  ) {
    throw new TypeError(`Tool argument ${key} is invalid.`);
  }
  return candidate.trim();
}

function optionalStringArgument(
  value: JsonObject,
  key: string,
  maxLength: number,
): string | undefined {
  return value[key] === undefined
    ? undefined
    : stringArgument(value, key, maxLength);
}

function stringList(value: JsonObject, key: string): string[] {
  const candidate = value[key];
  if (
    !Array.isArray(candidate) ||
    candidate.length === 0 ||
    candidate.length > 50 ||
    candidate.some(
      (item) => typeof item !== "string" || !item.trim() || item.length > 320,
    )
  )
    throw new TypeError(`Tool argument ${key} is invalid.`);
  return candidate.map((item) => (item as string).trim());
}

function optionalStringList(
  value: JsonObject,
  key: string,
): string[] | undefined {
  return value[key] === undefined ? undefined : stringList(value, key);
}

function integerArgument(
  value: JsonObject,
  key: string,
  minimum: number,
  maximum: number,
): number | undefined {
  const candidate = value[key];
  if (candidate === undefined) return undefined;
  if (
    typeof candidate !== "number" ||
    !Number.isSafeInteger(candidate) ||
    candidate < minimum ||
    candidate > maximum
  ) {
    throw new TypeError(`Tool argument ${key} is invalid.`);
  }
  return candidate;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes)
    end -= 64;
  return text.slice(0, Math.max(0, end));
}
