import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_SHAREPOINT_DOWNLOAD_BYTES,
  MICROSOFT_LIVE_SCOPES,
  MicrosoftConnectorError,
  MicrosoftLiveClientV1,
  htmlToText,
  validateEmailAddress,
  type FetchImplementation,
} from "./index.js";

const SECRET_ACCESS_TOKEN = ["ms", "live", "secret", "bearer", "998877"].join(
  "-",
);

interface RecordedCall {
  readonly init: RequestInit;
  readonly url: string;
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
    status,
  });
}

function createClient(
  handler: (
    url: URL,
    init: RequestInit,
    calls: RecordedCall[],
  ) => Response | Promise<Response>,
  options: {
    readonly accessToken?: (scopes: readonly string[]) => Promise<string>;
    readonly timeoutMs?: number;
  } = {},
) {
  const calls: RecordedCall[] = [];
  const requestedScopes: (readonly string[])[] = [];
  const fetchImplementation: FetchImplementation = async (input, init) => {
    calls.push({ init, url: input });
    assert.equal(init.redirect, "error", "every live fetch forbids redirects");
    return handler(new URL(input), init, calls);
  };
  const client = new MicrosoftLiveClientV1({
    accessToken:
      options.accessToken ??
      (async (scopes) => {
        requestedScopes.push(scopes);
        return SECRET_ACCESS_TOKEN;
      }),
    fetchImplementation,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  return { calls, client, requestedScopes };
}

test("searchMail and readMail query Microsoft Graph and strip HTML bodies safely", async () => {
  const { calls, client, requestedScopes } = createClient((url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${SECRET_ACCESS_TOKEN}`);
    if (url.pathname === "/v1.0/me/messages") {
      assert.equal(headers.get("consistencylevel"), "eventual");
      assert.match(url.searchParams.get("$search") ?? "", /invoice/u);
      return jsonResponse({
        value: [
          {
            bodyPreview: "Please confirm the Q4 invoice.",
            from: {
              emailAddress: { address: "alex@contoso.com", name: "Alex" },
            },
            id: "msg_1",
            isRead: false,
            receivedDateTime: "2026-11-20T09:30:00Z",
            subject: "Q4 Invoice",
            toRecipients: [
              { emailAddress: { address: "owner@contoso.com", name: "Owner" } },
            ],
            webLink: "https://outlook.office.com/mail/id/msg_1",
          },
        ],
      });
    }
    if (url.pathname === "/v1.0/me/messages/msg_1") {
      return jsonResponse({
        body: {
          content:
            "<html><head><style>body{color:red}</style></head><body><p>Hello&nbsp;Owner,</p><script>alert(1)</script><p>Total is &pound;400 &amp; due Friday.</p></body></html>",
          contentType: "html",
        },
        bodyPreview: "Hello Owner",
        ccRecipients: [
          { emailAddress: { address: "finance@contoso.com", name: "Finance" } },
        ],
        from: { emailAddress: { address: "alex@contoso.com", name: "Alex" } },
        id: "msg_1",
        isRead: true,
        receivedDateTime: "2026-11-20T09:30:00Z",
        subject: "Q4 Invoice",
        toRecipients: [
          { emailAddress: { address: "owner@contoso.com", name: "Owner" } },
        ],
        webLink: "https://outlook.office.com/mail/id/msg_1",
      });
    }
    throw new Error(`Unexpected URL ${url.toString()}`);
  });

  const hits = await client.searchMail({ limit: 5, query: "invoice" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.id, "msg_1");
  assert.equal(hits[0]?.from, "Alex <alex@contoso.com>");
  assert.equal(hits[0]?.unread, true);
  assert.equal(hits[0]?.webUrl, "https://outlook.office.com/mail/id/msg_1");
  assert.equal(JSON.stringify(hits).includes(SECRET_ACCESS_TOKEN), false);

  const full = await client.readMail({ id: "msg_1" });
  assert.equal(full.cc, "Finance <finance@contoso.com>");
  assert.match(full.body, /Hello Owner,/u);
  assert.match(full.body, /due Friday\./u);
  assert.equal(full.body.includes("alert(1)"), false);
  assert.equal(full.body.includes("color:red"), false);
  assert.equal(JSON.stringify(full).includes(SECRET_ACCESS_TOKEN), false);
  assert.deepEqual(requestedScopes, [
    MICROSOFT_LIVE_SCOPES.mailRead,
    MICROSOFT_LIVE_SCOPES.mailRead,
  ]);
  assert.equal(calls.length, 2);
});

test("listEvents queries calendarView, excludes cancelled events, and filters by query", async () => {
  const { client, requestedScopes } = createClient((url) => {
    assert.equal(url.pathname, "/v1.0/me/calendarView");
    assert.equal(
      url.searchParams.get("startDateTime"),
      "2026-11-27T00:00:00.000Z",
    );
    assert.equal(
      url.searchParams.get("endDateTime"),
      "2026-11-28T00:00:00.000Z",
    );
    return jsonResponse({
      value: [
        {
          attendees: [
            { emailAddress: { address: "sam@contoso.com", name: "Sam" } },
          ],
          bodyPreview: "Review milestone 6 deliverables",
          end: { dateTime: "2026-11-27T11:00:00", timeZone: "UTC" },
          id: "evt_1",
          isCancelled: false,
          location: { displayName: "Boardroom A" },
          organizer: {
            emailAddress: { address: "owner@contoso.com", name: "Owner" },
          },
          start: { dateTime: "2026-11-27T10:00:00", timeZone: "UTC" },
          subject: "Site Review",
          webLink: "https://outlook.office.com/calendar/item/evt_1",
        },
        {
          end: { dateTime: "2026-11-27T15:00:00", timeZone: "UTC" },
          id: "evt_cancelled",
          isCancelled: true,
          start: { dateTime: "2026-11-27T14:00:00", timeZone: "UTC" },
          subject: "Site Review Cancelled",
        },
        {
          end: { dateTime: "2026-11-27T16:00:00", timeZone: "UTC" },
          id: "evt_other",
          isCancelled: false,
          start: { dateTime: "2026-11-27T15:00:00", timeZone: "UTC" },
          subject: "Dentist",
        },
      ],
    });
  });

  const events = await client.listEvents({
    from: "2026-11-27T00:00:00Z",
    query: "site",
    to: "2026-11-28T00:00:00Z",
  });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.id, "evt_1");
  assert.equal(events[0]?.title, "Site Review");
  assert.equal(events[0]?.start, "2026-11-27T10:00:00Z");
  assert.equal(events[0]?.location, "Boardroom A");
  assert.deepEqual(events[0]?.attendees, ["Sam <sam@contoso.com>"]);
  assert.deepEqual(requestedScopes, [MICROSOFT_LIVE_SCOPES.calendarRead]);
});

test("searchSharePoint merges OneDrive search and Graph search and skips folders", async () => {
  const { client } = createClient((url, init) => {
    if (url.pathname.includes("/me/drive/root/search")) {
      return jsonResponse({
        value: [
          {
            folder: { childCount: 3 },
            id: "folder_1",
            name: "Reports",
          },
          {
            file: { mimeType: "application/pdf" },
            id: "item_1",
            lastModifiedDateTime: "2026-11-20T10:00:00Z",
            name: "Budget.pdf",
            parentReference: { driveId: "drive_personal" },
            size: 4096,
            webUrl: "https://contoso.sharepoint.com/personal/Budget.pdf",
          },
        ],
      });
    }
    if (url.pathname === "/v1.0/search/query" && init.method === "POST") {
      return jsonResponse({
        value: [
          {
            hitsContainers: [
              {
                hits: [
                  {
                    resource: {
                      file: { mimeType: "application/pdf" },
                      id: "item_1",
                      name: "Budget.pdf",
                      parentReference: { driveId: "drive_personal" },
                    },
                  },
                  {
                    resource: {
                      file: {
                        mimeType:
                          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                      },
                      id: "item_2",
                      name: "BoardPack.docx",
                      parentReference: { driveId: "drive_sp_site" },
                      size: 12_000,
                      webUrl:
                        "https://contoso.sharepoint.com/sites/eng/BoardPack.docx",
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
    }
    throw new Error(`Unexpected URL ${url.toString()}`);
  });

  const files = await client.searchSharePoint({ limit: 10, query: "Budget" });
  assert.equal(files.length, 2);
  assert.deepEqual(
    files.map((item) => ({
      driveId: item.driveId,
      id: item.id,
      name: item.name,
    })),
    [
      { driveId: "drive_personal", id: "item_1", name: "Budget.pdf" },
      { driveId: "drive_sp_site", id: "item_2", name: "BoardPack.docx" },
    ],
  );
});

test("readSharePointItem downloads text and binary bytes without leaking auth to pre-signed CDN URLs and enforces 25 MB cap", async () => {
  const seenAuthByHost: Record<string, string | null> = {};
  const { client } = createClient((url, init) => {
    seenAuthByHost[url.hostname] = new Headers(init.headers).get(
      "authorization",
    );
    if (url.pathname === "/v1.0/drives/drive_sp/items/doc_pdf") {
      return jsonResponse({
        "@microsoft.graph.downloadUrl":
          "https://contoso.sharepoint.com/_layouts/15/download.aspx?tempauth=abc",
        file: { mimeType: "application/pdf" },
        id: "doc_pdf",
        name: "Spec.pdf",
        parentReference: { driveId: "drive_sp" },
        size: 12,
        webUrl: "https://contoso.sharepoint.com/sites/eng/Spec.pdf",
      });
    }
    if (url.hostname === "contoso.sharepoint.com") {
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        headers: { "content-type": "application/pdf" },
        status: 200,
      });
    }
    if (url.pathname === "/v1.0/me/drive/items/notes_md") {
      return jsonResponse({
        file: { mimeType: "text/markdown" },
        id: "notes_md",
        name: "notes.md",
        size: 18,
      });
    }
    if (url.pathname === "/v1.0/me/drive/items/notes_md/content") {
      return new Response("# Project Notes\nOK", {
        headers: { "content-type": "text/markdown" },
        status: 200,
      });
    }
    if (url.pathname === "/v1.0/me/drive/items/huge_file") {
      return jsonResponse({
        file: { mimeType: "application/pdf" },
        id: "huge_file",
        name: "Huge.pdf",
        size: MAX_SHAREPOINT_DOWNLOAD_BYTES + 1,
      });
    }
    throw new Error(`Unexpected URL ${url.toString()}`);
  });

  const pdf = await client.readSharePointItem({
    driveId: "drive_sp",
    id: "doc_pdf",
  });
  assert.equal(pdf.kind, "bytes");
  assert.deepEqual([...pdf.bytes], [0x25, 0x50, 0x44, 0x46]);
  assert.equal(
    seenAuthByHost["contoso.sharepoint.com"],
    null,
    "Bearer token must never be sent to SharePoint download URLs",
  );
  assert.equal(
    seenAuthByHost["graph.microsoft.com"],
    `Bearer ${SECRET_ACCESS_TOKEN}`,
  );

  const md = await client.readSharePointItem({ id: "notes_md" });
  assert.equal(md.kind, "text");
  assert.equal(md.text, "# Project Notes\nOK");

  await assert.rejects(
    client.readSharePointItem({ id: "huge_file" }),
    /too large to read \(over 25 MB\)/u,
  );
});

test("createDraft, sendMail, and createEvent post validated Graph payloads", async () => {
  const bodies: Record<string, unknown> = {};
  const { client, requestedScopes } = createClient((url, init) => {
    assert.equal(init.method, "POST");
    bodies[url.pathname] = JSON.parse(String(init.body));
    if (url.pathname === "/v1.0/me/messages") {
      return jsonResponse({
        id: "draft_42",
        webLink: "https://outlook.office.com/mail/drafts/draft_42",
      });
    }
    if (url.pathname === "/v1.0/me/sendMail") {
      return new Response(null, { status: 202 });
    }
    if (url.pathname === "/v1.0/me/events") {
      return jsonResponse({
        attendees: [
          { emailAddress: { address: "sam@contoso.com", name: "Sam" } },
        ],
        body: { content: "Bring drawings", contentType: "text" },
        end: { dateTime: "2026-11-28T11:00:00.000Z", timeZone: "UTC" },
        id: "evt_99",
        location: { displayName: "Leeds" },
        start: { dateTime: "2026-11-28T10:00:00.000Z", timeZone: "UTC" },
        subject: "Kickoff",
        webLink: "https://outlook.office.com/calendar/item/evt_99",
      });
    }
    throw new Error(`Unexpected URL ${url.toString()}`);
  });

  const draft = await client.createDraft({
    body: "Draft body",
    cc: ["cc@contoso.com"],
    subject: "Proposal",
    to: ["Alex <alex@contoso.com>"],
  });
  assert.equal(draft.id, "draft_42");
  assert.equal(draft.webUrl, "https://outlook.office.com/mail/drafts/draft_42");

  const sent = await client.sendMail({
    body: "Final body",
    subject: "Confirmed",
    to: ["alex@contoso.com"],
  });
  assert.equal(sent.status, "sent");
  assert.match(sent.id, /^sent_[a-f0-9]{16}$/u);

  const event = await client.createEvent({
    attendees: ["sam@contoso.com"],
    end: "2026-11-28T11:00:00Z",
    location: "Leeds",
    notes: "Bring drawings",
    start: "2026-11-28T10:00:00Z",
    title: "Kickoff",
  });
  assert.equal(event.id, "evt_99");
  assert.equal(event.title, "Kickoff");
  assert.deepEqual(requestedScopes, [
    MICROSOFT_LIVE_SCOPES.mailWrite,
    MICROSOFT_LIVE_SCOPES.mailSend,
    MICROSOFT_LIVE_SCOPES.calendarWrite,
  ]);
  assert.deepEqual(bodies["/v1.0/me/sendMail"], {
    message: {
      body: { content: "Final body", contentType: "Text" },
      subject: "Confirmed",
      toRecipients: [{ emailAddress: { address: "alex@contoso.com" } }],
    },
    saveToSentItems: true,
  });
});

test("scrubs access tokens from fetch/HTTP errors and rejects header injection", async () => {
  const { client: failingClient } = createClient(() => {
    throw new Error(
      `network failure with Authorization: Bearer ${SECRET_ACCESS_TOKEN}`,
    );
  });
  await assert.rejects(
    failingClient.searchMail({ query: "budget" }),
    (error: unknown) => {
      assert.ok(error instanceof MicrosoftConnectorError);
      assert.equal(error.message.includes(SECRET_ACCESS_TOKEN), false);
      assert.equal(error.message.includes("Bearer"), false);
      return true;
    },
  );

  const { client: redirectClient } = createClient(() => {
    throw new TypeError("fetch failed: unexpected redirect");
  });
  await assert.rejects(
    redirectClient.searchMail({ query: "budget" }),
    /unexpected redirect/u,
  );

  const { client: authClient } = createClient(
    () => new Response("", { status: 401 }),
  );
  await assert.rejects(
    authClient.readMail({ id: "msg_1" }),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "token_revoked",
  );

  assert.throws(
    () => validateEmailAddress("evil@example.com\r\nBcc: spy@evil.test"),
    TypeError,
  );
  assert.equal(htmlToText("<p>A<br/>B</p><style>.x{}</style>"), "A\nB");
});
