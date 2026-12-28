import assert from "node:assert/strict";
import test from "node:test";

import { connectedServices } from "../src/main/connected-services.js";
import {
  connectorTools,
  serviceCitation,
  serviceForSourceId,
  type ConnectedServicesV1,
  type GoogleServiceV1,
  type MicrosoftServiceV1,
  type ToolWriteGateV1,
  type ToolWriteRequestV1,
} from "../src/main/connector-tools.js";
import type { MicrosoftDesktopRuntime } from "../src/main/microsoft-runtime.js";

function google(overrides: Partial<GoogleServiceV1> = {}): GoogleServiceV1 {
  const unused = async (): Promise<never> => {
    throw new Error("not used");
  };
  return {
    account: "me@example.com",
    createDraft: unused,
    createEvent: unused,
    listEvents: unused,
    readDrive: unused,
    readMail: unused,
    searchDrive: unused,
    searchMail: unused,
    sendMail: unused,
    ...overrides,
  };
}

function gate(decision: "approve" | "decline"): ToolWriteGateV1 & {
  readonly requests: ToolWriteRequestV1[];
} {
  const requests: ToolWriteRequestV1[] = [];
  return {
    requests,
    async run(request, execute) {
      requests.push(request);
      if (decision === "decline") return { status: "declined" };
      const result = await execute();
      return { status: "done", ...result };
    },
  };
}

const names = (services: ConnectedServicesV1) =>
  connectorTools(services, gate("decline"), 24_000).map((tool) => tool.name);

test("only connected services offer tools", () => {
  assert.deepEqual(names({}), []);
  assert.deepEqual(names({ google: google() }), [
    "gmail.search",
    "gmail.read",
    "calendar.list_events",
    "drive.search",
    "drive.read",
    "gmail.create_draft",
    "gmail.send",
    "calendar.create_event",
  ]);
  const writes = connectorTools({ google: google() }, gate("decline"), 24_000)
    .filter((tool) => tool.effectClass === "write")
    .map((tool) => tool.name);
  assert.deepEqual(writes, [
    "gmail.create_draft",
    "gmail.send",
    "calendar.create_event",
  ]);
});

test("tomorrow's calendar and unread mail come back cited and confidential", async () => {
  const windows: unknown[] = [];
  const tools = connectorTools(
    {
      google: google({
        listEvents: async (window) => {
          windows.push(window);
          return [
            {
              attendees: ["sam@example.com"],
              description: "",
              end: "2026-10-23T10:30:00+01:00",
              id: "evt1",
              location: "Leeds office",
              start: "2026-10-23T10:00:00+01:00",
              title: "Site review",
              webUrl: "https://www.google.com/calendar/event?eid=evt1",
            },
          ];
        },
        searchMail: async (query) => {
          assert.equal(query, "is:unread newer_than:3d");
          return [
            {
              date: "2026-10-22T08:00:00.000Z",
              from: "Alex <alex@example.com>",
              id: "m1",
              snippet: "Can you confirm the quote by Friday?",
              subject: "Quote",
              to: "me@example.com",
              unread: true,
              webUrl: "https://mail.google.com/mail/u/0/#all/m1",
            },
          ];
        },
      }),
    },
    gate("decline"),
    24_000,
  );
  const calendar = tools.find((tool) => tool.name === "calendar.list_events")!;
  const events = await calendar.execute(
    { from: "2026-10-23T00:00:00", to: "2026-10-24T00:00:00" },
    undefined,
  );
  assert.deepEqual(windows, [
    { from: "2026-10-23T00:00:00", to: "2026-10-24T00:00:00" },
  ]);
  assert.equal(events.classification, "confidential");
  assert.match(
    events.content,
    /Account: me@example\.com · Calendar: primary · Range: 2026-10-23T00:00:00 to 2026-10-24T00:00:00/u,
  );
  assert.match(
    events.content,
    /\[source:calendar\.[a-f0-9]{16}\] Site review\n2026-10-23T10:00:00\+01:00 to .*\nWhere: Leeds office\nWith: sam@example\.com\n\nDisplayed: 1 of 1\.$/u,
  );
  assert.equal(events.citations?.[0]?.locator.startsWith("https://"), true);

  const mail = await tools
    .find((tool) => tool.name === "gmail.search")!
    .execute({ query: "is:unread newer_than:3d" }, undefined);
  assert.match(mail.content, /Unread\nId: m1\nCan you confirm the quote/u);
  assert.equal(
    serviceForSourceId(mail.citations![0]!.sourceId),
    "Gmail",
    "the source renders with its service name",
  );
});

test("a write shows the exact email and only acts once approved", async () => {
  let sent = 0;
  const services = {
    google: google({
      sendMail: async () => {
        sent += 1;
        return { id: "m2" };
      },
    }),
  };
  const args = {
    body: "Yes, confirmed.",
    subject: "Re: Quote",
    to: ["alex@example.com"],
  };
  const declined = gate("decline");
  const send = connectorTools(services, declined, 24_000).find(
    (tool) => tool.name === "gmail.send",
  )!;
  const result = await send.execute(args, undefined, { toolCallId: "call_9" });
  assert.equal(result.status, "error");
  assert.match(result.content, /declined/u);
  assert.equal(sent, 0);
  assert.deepEqual(declined.requests[0]?.fields, [
    { label: "To", value: "alex@example.com" },
    { label: "Subject", value: "Re: Quote" },
    { label: "Body", value: "Yes, confirmed." },
  ]);
  assert.equal(declined.requests[0]?.kind, "google.gmail.send");
  assert.equal(declined.requests[0]?.toolCallId, "call_9");

  const approved = connectorTools(services, gate("approve"), 24_000).find(
    (tool) => tool.name === "gmail.send",
  )!;
  const done = await approved.execute(args, undefined, {
    toolCallId: "call_10",
  });
  assert.match(done.content, /^Done\. Sent \(message id m2\)\./u);
  assert.equal(sent, 1);
});

test("malformed write arguments are refused before anything is shown", async () => {
  const shown = gate("approve");
  const tools = connectorTools(
    {
      github: {
        comment: async () => ({ webUrl: "https://github.com/a/b/issues/1" }),
        createIssue: async () => ({ number: 1, webUrl: "https://github.com" }),
        listPullRequests: async () => [],
        readFile: async () => ({ content: "", id: "x", title: "x" }),
        searchCode: async () => [],
      },
      google: google(),
    },
    shown,
    24_000,
  );
  const send = tools.find((tool) => tool.name === "gmail.send")!;
  await assert.rejects(
    send.execute(
      { body: "x", subject: "x", to: "alex@example.com" },
      undefined,
      { toolCallId: "call_1" },
    ),
    /Tool argument to is invalid/u,
  );
  const issue = tools.find((tool) => tool.name === "github.create_issue")!;
  await assert.rejects(
    issue.execute(
      { body: "x", repository: "not a repository", title: "x" },
      undefined,
      { toolCallId: "call_2" },
    ),
    /owner\/name/u,
  );
  assert.equal(shown.requests.length, 0);
});

test("a record without a web link still gets a stable citation", () => {
  const citation = serviceCitation("notion", {
    content: "Body",
    id: "abc",
    title: "Plan",
  });
  assert.equal(citation.locator, "teyrin-service://notion/abc");
  assert.equal(citation.title, "Notion · Plan");
  assert.match(citation.sourceId, /^notion\.[a-f0-9]{16}$/u);
  assert.equal(serviceForSourceId("files.0123456789abcdef"), undefined);
});

function microsoft(
  overrides: Partial<MicrosoftServiceV1> = {},
): MicrosoftServiceV1 {
  const unused = async (): Promise<never> => {
    throw new Error("not used");
  };
  return {
    account: "founder@contoso.com",
    createDraft: unused,
    createEvent: unused,
    listEvents: unused,
    readMail: unused,
    readSharePointItem: unused,
    searchMail: unused,
    searchSharePoint: unused,
    sendMail: unused,
    ...overrides,
  };
}

test("Microsoft 365 exposes 5 automatic read tools and 3 approval-gated write tools", async () => {
  const all = connectorTools(
    { microsoft: microsoft() },
    gate("decline"),
    24_000,
  );
  assert.deepEqual(
    all.map((tool) => tool.name),
    [
      "outlook.search",
      "outlook.read",
      "outlook.calendar_list",
      "sharepoint.search",
      "sharepoint.read",
      "outlook.create_draft",
      "outlook.send_mail",
      "outlook.create_event",
    ],
  );
  assert.deepEqual(
    all.filter((tool) => tool.effectClass === "read").map((tool) => tool.name),
    [
      "outlook.search",
      "outlook.read",
      "outlook.calendar_list",
      "sharepoint.search",
      "sharepoint.read",
    ],
  );
  assert.deepEqual(
    all.filter((tool) => tool.effectClass === "write").map((tool) => tool.name),
    ["outlook.create_draft", "outlook.send_mail", "outlook.create_event"],
  );
});

test("Microsoft 365 read tools return confidential cited records for Outlook, Calendar, and SharePoint", async () => {
  const tools = connectorTools(
    {
      microsoft: microsoft({
        listEvents: async (window) => {
          assert.equal(window.query, "board");
          return [
            {
              attendees: ["sam@contoso.com"],
              description: "Quarterly update",
              end: "2026-11-28T11:00:00Z",
              id: "evt_m365",
              location: "Teams",
              start: "2026-11-28T10:00:00Z",
              title: "Board Review",
              webUrl: "https://outlook.office.com/calendar/item/evt_m365",
            },
          ];
        },
        readMail: async (id) => ({
          body: "Full text of the invoice email.",
          cc: "finance@contoso.com",
          date: "2026-11-27T09:00:00Z",
          from: "Alex <alex@contoso.com>",
          id,
          snippet: "Full text",
          subject: "Q4 Invoice",
          to: "founder@contoso.com",
          unread: false,
          webUrl: "https://outlook.office.com/mail/id/msg_m365",
        }),
        readSharePointItem: async ({ driveId, id }) => ({
          content: `Extracted contents of ${driveId}/${id}`,
          id,
          title: "BoardPack.pdf",
          url: "https://contoso.sharepoint.com/sites/eng/BoardPack.pdf",
        }),
        searchMail: async () => [
          {
            date: "2026-11-27T09:00:00Z",
            from: "Alex <alex@contoso.com>",
            id: "msg_m365",
            snippet: "Please confirm Q4 invoice.",
            subject: "Q4 Invoice",
            to: "founder@contoso.com",
            unread: true,
            webUrl: "https://outlook.office.com/mail/id/msg_m365",
          },
        ],
        searchSharePoint: async () => [
          {
            driveId: "drive_sp_1",
            id: "item_sp_1",
            mimeType: "application/pdf",
            modifiedAt: "2026-11-26T12:00:00Z",
            name: "BoardPack.pdf",
            webUrl: "https://contoso.sharepoint.com/sites/eng/BoardPack.pdf",
          },
        ],
      }),
    },
    gate("decline"),
    24_000,
  );

  const searchRes = await tools
    .find((tool) => tool.name === "outlook.search")!
    .execute({ query: "invoice" }, undefined);
  assert.equal(searchRes.classification, "confidential");
  assert.match(searchRes.content, /Q4 Invoice/u);
  assert.equal(
    serviceForSourceId(searchRes.citations![0]!.sourceId),
    "Outlook",
  );

  const readRes = await tools
    .find((tool) => tool.name === "outlook.read")!
    .execute({ id: "msg_m365" }, undefined);
  assert.equal(readRes.classification, "confidential");
  assert.match(readRes.content, /Full text of the invoice email\./u);

  const calRes = await tools
    .find((tool) => tool.name === "outlook.calendar_list")!
    .execute(
      {
        from: "2026-11-28T00:00:00Z",
        query: "board",
        to: "2026-11-29T00:00:00Z",
      },
      undefined,
    );
  assert.equal(calRes.classification, "confidential");
  assert.match(calRes.content, /Board Review/u);
  assert.equal(
    serviceForSourceId(calRes.citations![0]!.sourceId),
    "Outlook Calendar",
  );

  const spSearch = await tools
    .find((tool) => tool.name === "sharepoint.search")!
    .execute({ query: "BoardPack" }, undefined);
  assert.equal(spSearch.classification, "confidential");
  assert.match(spSearch.content, /DriveId: drive_sp_1/u);
  assert.equal(
    serviceForSourceId(spSearch.citations![0]!.sourceId),
    "SharePoint / OneDrive",
  );

  const spRead = await tools
    .find((tool) => tool.name === "sharepoint.read")!
    .execute({ driveId: "drive_sp_1", id: "item_sp_1" }, undefined);
  assert.equal(spRead.classification, "confidential");
  assert.match(spRead.content, /Extracted contents of drive_sp_1\/item_sp_1/u);
});

test("Microsoft 365 write tools require ToolWriteGateV1 approval and show exact payloads", async () => {
  let draftCount = 0;
  let sendCount = 0;
  let eventCount = 0;
  const services: ConnectedServicesV1 = {
    microsoft: microsoft({
      createDraft: async () => {
        draftCount += 1;
        return {
          id: "draft_1",
          webUrl: "https://outlook.office.com/mail/drafts/draft_1",
        };
      },
      createEvent: async (input) => {
        eventCount += 1;
        return {
          attendees: input.attendees ?? [],
          description: input.notes ?? "",
          end: input.end,
          id: "evt_1",
          location: input.location ?? "",
          start: input.start,
          title: input.title,
          webUrl: "https://outlook.office.com/calendar/item/evt_1",
        };
      },
      sendMail: async () => {
        sendCount += 1;
        return { id: "sent_1" };
      },
    }),
  };

  const declined = gate("decline");
  const declinedTools = connectorTools(services, declined, 24_000);
  const sendDeclined = await declinedTools
    .find((tool) => tool.name === "outlook.send_mail")!
    .execute(
      {
        body: "Please proceed.",
        subject: "Approval",
        to: ["alex@contoso.com"],
      },
      undefined,
      { toolCallId: "call_ms_1" },
    );
  assert.equal(sendDeclined.status, "error");
  assert.match(sendDeclined.content, /declined/u);
  assert.equal(sendCount, 0);
  assert.equal(declined.requests[0]?.kind, "microsoft.outlook.send");
  assert.equal(
    declined.requests[0]?.destination,
    "Outlook · founder@contoso.com",
  );

  const approved = gate("approve");
  const approvedTools = connectorTools(services, approved, 24_000);

  const draftOk = await approvedTools
    .find((tool) => tool.name === "outlook.create_draft")!
    .execute(
      {
        body: "Draft text",
        subject: "Draft subject",
        to: ["alex@contoso.com"],
      },
      undefined,
      { toolCallId: "call_ms_2" },
    );
  assert.equal(draftOk.status, "success");
  assert.equal(draftCount, 1);
  assert.equal(approved.requests[0]?.kind, "microsoft.outlook.draft");

  const sendOk = await approvedTools
    .find((tool) => tool.name === "outlook.send_mail")!
    .execute(
      {
        body: "Final text",
        subject: "Final subject",
        to: ["alex@contoso.com"],
      },
      undefined,
      { toolCallId: "call_ms_3" },
    );
  assert.equal(sendOk.status, "success");
  assert.equal(sendCount, 1);

  const eventOk = await approvedTools
    .find((tool) => tool.name === "outlook.create_event")!
    .execute(
      {
        attendees: ["sam@contoso.com"],
        end: "2026-11-28T11:00:00Z",
        location: "Leeds",
        notes: "Bring slides",
        start: "2026-11-28T10:00:00Z",
        title: "Design sync",
      },
      undefined,
      { toolCallId: "call_ms_4" },
    );
  assert.equal(eventOk.status, "success");
  assert.equal(eventCount, 1);
  assert.equal(approved.requests[2]?.kind, "microsoft.calendar.create");
});

test("connectedServices wires MicrosoftDesktopRuntime.liveAccount and skips disconnected accounts", async () => {
  const disconnected = await connectedServices({
    microsoft: {
      liveAccount: () => undefined,
    } as unknown as MicrosoftDesktopRuntime,
  });
  assert.equal(disconnected.microsoft, undefined);

  const connected = await connectedServices({
    microsoft: {
      liveAccount: () => ({
        accountId: "conn_ms_1",
        client: {
          createDraft: async () => ({ id: "d1" }),
          createEvent: async () => ({
            attendees: [],
            description: "",
            end: "2026-11-28T11:00:00Z",
            id: "e1",
            location: "",
            organizer: "",
            start: "2026-11-28T10:00:00Z",
            title: "Sync",
          }),
          listEvents: async () => [],
          readMail: async () => ({
            body: "Hi",
            cc: "",
            from: "a@b.com",
            id: "m1",
            snippet: "Hi",
            subject: "Hi",
            to: "c@d.com",
            unread: false,
          }),
          readSharePointItem: async () => ({
            file: {
              id: "f1",
              mimeType: "text/plain",
              name: "readme.txt",
              webUrl: "https://contoso.sharepoint.com/readme.txt",
            },
            kind: "text" as const,
            text: "Hello from SharePoint",
          }),
          searchMail: async () => [],
          searchSharePoint: async () => [],
          sendMail: async () => ({ id: "s1", status: "sent" as const }),
        },
        displayIdentity: "founder@contoso.com",
      }),
    } as unknown as MicrosoftDesktopRuntime,
  });
  assert.equal(connected.microsoft?.account, "founder@contoso.com");
  const item = await connected.microsoft!.readSharePointItem({ id: "f1" });
  assert.equal(item.title, "readme.txt");
  assert.equal(item.content, "Hello from SharePoint");
  assert.equal(item.url, "https://contoso.sharepoint.com/readme.txt");
});
