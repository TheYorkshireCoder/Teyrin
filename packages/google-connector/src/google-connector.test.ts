import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  type AccountConnectionV2,
  type CanonicalScopeV2,
} from "@teyrin/contracts";
import { runConnectorConformanceV2 } from "@teyrin/connector-fabric";
import type { LocalStateProfileKeyProvider } from "@teyrin/local-state";

import {
  GOOGLE_CONNECTOR_MANIFEST_V2,
  GOOGLE_SCOPES,
  GOOGLE_WRITE_SCOPES,
  GoogleConnectorAdapterV2,
  GoogleConnectorRepositoryV1,
  GoogleLiveClientV1,
  createGoogleAuthorisationUrl,
  createGoogleOAuthClient,
  describeRequestedGoogleScopes,
  summarizeGrantedGoogleCapabilities,
  type GoogleCredentialCustodyV1,
  type GooglePrincipalAccountStoreV1,
  type GoogleReadTransportV1,
} from "./index.js";
import { OAuth2Client } from "google-auth-library";

const NOW = new Date("2031-01-02T03:04:05.000Z");
const SCOPE: CanonicalScopeV2 = {
  tenantId: "local_tenant",
  userId: "founder",
  workspaceId: "workspace_alpha",
};
const keyProvider: LocalStateProfileKeyProvider = {
  getProfileKey: () => ({ key: Buffer.alloc(32, 7), keyId: "google_test_key" }),
};

test("Google manifest is official, read-only and hash bound", () => {
  assert.equal(GOOGLE_CONNECTOR_MANIFEST_V2.transport, "official_sdk");
  assert.deepEqual(GOOGLE_CONNECTOR_MANIFEST_V2.resourceKinds, [
    "google.calendar",
    "google.drive",
    "google.gmail.label",
  ]);
  assert.ok(
    GOOGLE_CONNECTOR_MANIFEST_V2.deniedCapabilities.includes(
      "google.mail.send",
    ),
  );
  assert.ok(
    GOOGLE_CONNECTOR_MANIFEST_V2.deniedCapabilities.includes("secret.read"),
  );
  assert.match(GOOGLE_CONNECTOR_MANIFEST_V2.manifestHash, /^[a-f0-9]{64}$/u);
});

test("Google V2 adapter passes shared conformance and survives restart", async () => {
  const fixture = createFixture();
  try {
    const result = await runConnectorConformanceV2({
      adapter: fixture.adapter,
      classificationCeiling: "confidential",
      connectRequest: {
        contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
        idempotencyKey: "google_connect",
        requestId: "request_google_connect",
      },
      grantRequestId: "request_google_grant",
      syncRequestId: "request_google_sync",
    });
    assert.equal(result.options[0]?.displayName, "My Drive");
    assert.equal(result.generation.componentIds.length, 1);
    assert.equal(result.health.lifecycle, "ready");
    const opened = await fixture.adapter.openSource({
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      locatorId: result.generation.componentIds[0]!,
      requestId: "request_google_open",
    });
    assert.equal(opened.displayTitle, "Project brief.docx");
    assert.equal(opened.classification, "confidential");

    fixture.repository.close();
    const restarted = repository(fixture.directory, SCOPE);
    assert.equal(fixture.accounts.list().length, 1);
    assert.equal(restarted.state().grants.length, 1);
    assert.equal(restarted.state().evidence.length, 1);
    restarted.close();
  } finally {
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("changed idempotent request, foreign workspace and revoked grant fail before sync", async () => {
  const fixture = createFixture();
  try {
    const connection = await fixture.adapter.connect({
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      idempotencyKey: "google_connect_once",
      requestId: "request_google_connect_once",
    });
    await assert.rejects(
      fixture.adapter.connect({
        contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
        idempotencyKey: "google_connect_once",
        requestId: "request_google_connect_changed",
      }),
      /changed request/u,
    );
    const option = (
      await fixture.adapter.discoverResources({
        connectionId: connection.id,
        contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
        requestId: "request_google_discover",
      })
    )[0]!;
    const grant = await fixture.adapter.grantResource({
      classificationCeiling: "internal",
      connectionId: connection.id,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      idempotencyKey: "google_grant_once",
      requestId: "request_google_grant_once",
      resourceOptionId: option.id,
    });
    await fixture.adapter.revoke({
      connectionId: connection.id,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      grantId: grant.id,
      requestId: "request_google_revoke",
      target: "grant",
    });
    const before = fixture.transport.syncCalls;
    await assert.rejects(
      fixture.adapter.sync({
        connectionId: connection.id,
        contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
        grantId: grant.id,
        idempotencyKey: "google_sync_revoked",
        requestId: "request_google_sync_revoked",
      }),
      /unavailable/u,
    );
    assert.equal(fixture.transport.syncCalls, before);

    const foreign = repository(fixture.directory, {
      ...SCOPE,
      workspaceId: "workspace_beta",
    });
    assert.equal(fixture.accounts.list().length, 1);
    assert.deepEqual(foreign.state().grants, []);
    foreign.close();
  } finally {
    fixture.repository.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("Google OAuth helper allows only approved scopes and exact loopback redirects", () => {
  const client = createGoogleOAuthClient({
    clientId: "public-client.apps.googleusercontent.com",
    redirectUri: "http://127.0.0.1:43127/oauth/callback",
  });
  const url = createGoogleAuthorisationUrl({
    client,
    codeChallenge: "a".repeat(43),
    scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    state: "b".repeat(32),
  });
  assert.equal(new URL(url).hostname, "accounts.google.com");
  assert.throws(
    () =>
      createGoogleAuthorisationUrl({
        client,
        codeChallenge: "a".repeat(43),
        scopes: ["https://www.googleapis.com/auth/drive"],
        state: "b".repeat(32),
      }),
    /not approved/u,
  );
  assert.throws(
    () =>
      createGoogleOAuthClient({
        clientId: "public-client.apps.googleusercontent.com",
        redirectUri: "https://evil.example/oauth/callback",
      }),
    /loopback/u,
  );
});

test("Google OAuth helper accepts optional clientSecret and refresh-only clients", () => {
  const secretValue = ["GOCSPX", "testsecret123456"].join("-");
  const desktopClient = createGoogleOAuthClient({
    clientId: "123456-abc.apps.googleusercontent.com",
    clientSecret: secretValue,
    redirectUri: "http://127.0.0.1:43127/google/callback",
  });
  assert.equal(
    desktopClient._clientId,
    "123456-abc.apps.googleusercontent.com",
  );
  assert.equal(desktopClient._clientSecret, secretValue);

  const authUrl = createGoogleAuthorisationUrl({
    client: desktopClient,
    codeChallenge: "a".repeat(43),
    scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    state: "b".repeat(32),
  });
  assert.doesNotMatch(
    authUrl,
    new RegExp(secretValue),
    "client secret must never appear in the browser authorisation URL",
  );

  const refreshClient = createGoogleOAuthClient({
    clientId: "123456-abc.apps.googleusercontent.com",
    clientSecret: secretValue,
  });
  assert.equal(refreshClient._clientSecret, secretValue);

  const publicClient = createGoogleOAuthClient({
    clientId: "123456-abc.apps.googleusercontent.com",
    clientSecret: "   ",
    redirectUri: "http://127.0.0.1:43127/google/callback",
  });
  assert.equal(publicClient._clientSecret, undefined);

  assert.throws(
    () =>
      createGoogleOAuthClient({
        clientId: "123456-abc.apps.googleusercontent.com",
        clientSecret: "bad space",
      }),
    /client secret/u,
  );
});

test("Google OAuth URL disables include_granted_scopes and builds accurate consent copy", () => {
  const client = createGoogleOAuthClient({
    clientId: "public-client.apps.googleusercontent.com",
    redirectUri: "http://127.0.0.1:43127/oauth/callback",
  });
  const allScopes = [
    GOOGLE_SCOPES.gmail,
    GOOGLE_SCOPES.drive,
    GOOGLE_SCOPES.calendar,
    GOOGLE_WRITE_SCOPES.gmailCompose,
    GOOGLE_WRITE_SCOPES.calendarEvents,
  ];
  const url = new URL(
    createGoogleAuthorisationUrl({
      client,
      codeChallenge: "a".repeat(43),
      scopes: allScopes,
      state: "b".repeat(32),
    }),
  );
  assert.equal(url.searchParams.get("include_granted_scopes"), "false");

  const fullCopy = describeRequestedGoogleScopes(allScopes);
  assert.match(fullCopy, /read Gmail, Drive and Calendar/u);
  assert.match(fullCopy, /manage drafts/u);
  assert.match(fullCopy, /send mail/u);
  assert.match(fullCopy, /edit calendar events/u);

  const readOnlyCopy = describeRequestedGoogleScopes([GOOGLE_SCOPES.gmail]);
  assert.match(readOnlyCopy, /read Gmail/u);
  assert.doesNotMatch(readOnlyCopy, /send mail/u);
  assert.doesNotMatch(readOnlyCopy, /edit calendar events/u);

  const partialCopy = describeRequestedGoogleScopes([
    GOOGLE_SCOPES.calendar,
    GOOGLE_WRITE_SCOPES.calendarEvents,
  ]);
  assert.match(partialCopy, /read Calendar and edit calendar events/u);
  assert.doesNotMatch(partialCopy, /send mail/u);

  const fullCap = summarizeGrantedGoogleCapabilities(allScopes);
  assert.equal(fullCap.canReadGmail, true);
  assert.equal(fullCap.canComposeGmail, true);
  assert.equal(fullCap.canReadDrive, true);
  assert.equal(fullCap.canReadCalendar, true);
  assert.equal(fullCap.canEditCalendarEvents, true);
  assert.deepEqual(fullCap.missingLabels, []);

  const partialCap = summarizeGrantedGoogleCapabilities([
    GOOGLE_SCOPES.gmail,
    GOOGLE_SCOPES.calendar,
  ]);
  assert.equal(partialCap.canReadGmail, true);
  assert.equal(partialCap.canComposeGmail, false);
  assert.equal(partialCap.canReadDrive, false);
  assert.equal(partialCap.canReadCalendar, true);
  assert.equal(partialCap.canEditCalendarEvents, false);
  assert.ok(partialCap.missingLabels.includes("read Google Drive"));
  assert.ok(partialCap.missingLabels.includes("manage drafts, send mail"));
  assert.ok(partialCap.missingLabels.includes("edit calendar events"));
});

test("GoogleLiveClientV1.listEventsDetailed paginates 0, 1, 50, 51, 251 events, cancelled-only page, recurring, DST and secondary calendar", async () => {
  const originalRequest = OAuth2Client.prototype.request;
  const makeClient = () =>
    new GoogleLiveClientV1({
      accessToken: async () => "test-access-token",
    });

  const makeEvent = (
    index: number,
    overrides: Record<string, unknown> = {},
  ) => ({
    end: { dateTime: "2027-03-28T02:30:00+01:00" },
    id: `evt_${index}`,
    start: { dateTime: "2027-03-28T00:30:00+00:00" },
    status: "confirmed",
    summary: `Event ${index}`,
    ...overrides,
  });

  const scenarios: {
    readonly calendarId?: string;
    readonly expectedCount: number;
    readonly expectedPages: number;
    readonly expectedTruncated: boolean;
    readonly name: string;
    readonly pages: readonly Record<string, unknown>[][];
  }[] = [
    {
      expectedCount: 0,
      expectedPages: 1,
      expectedTruncated: false,
      name: "0 events",
      pages: [[]],
    },
    {
      expectedCount: 1,
      expectedPages: 1,
      expectedTruncated: false,
      name: "1 event",
      pages: [[makeEvent(1)]],
    },
    {
      expectedCount: 50,
      expectedPages: 1,
      expectedTruncated: false,
      name: "50 events",
      pages: [Array.from({ length: 50 }, (_, i) => makeEvent(i + 1))],
    },
    {
      expectedCount: 51,
      expectedPages: 2,
      expectedTruncated: false,
      name: "51 events across two pages",
      pages: [
        Array.from({ length: 50 }, (_, i) => makeEvent(i + 1)),
        [makeEvent(51)],
      ],
    },
    {
      expectedCount: 250,
      expectedPages: 1,
      expectedTruncated: true,
      name: "251 events truncated at 250",
      pages: [
        Array.from({ length: 250 }, (_, i) => makeEvent(i + 1)),
        [makeEvent(251)],
      ],
    },
    {
      expectedCount: 1,
      expectedPages: 2,
      expectedTruncated: false,
      name: "cancelled-only first page continues to page 2",
      pages: [
        [makeEvent(1, { status: "cancelled" })],
        [
          makeEvent(2, {
            end: { dateTime: "2027-03-28T03:00:00+01:00" },
            recurringEventId: "series_1",
            start: { dateTime: "2027-03-28T00:45:00Z" },
            summary: "UK DST recurring check-in",
          }),
        ],
      ],
    },
    {
      calendarId: "team-calendar@group.calendar.google.com",
      expectedCount: 1,
      expectedPages: 1,
      expectedTruncated: false,
      name: "secondary calendarId",
      pages: [[makeEvent(1, { summary: "Secondary calendar meeting" })]],
    },
  ];

  for (const scenario of scenarios) {
    let callIndex = 0;
    const seenRequests: {
      readonly params?: Record<string, unknown>;
      readonly url: string;
    }[] = [];
    OAuth2Client.prototype.request = (async (opts: {
      params?: Record<string, unknown>;
      url?: string | URL;
    }) => {
      const url = String(opts.url ?? "");
      seenRequests.push({
        ...(opts.params ? { params: opts.params } : {}),
        url,
      });
      const items = scenario.pages[callIndex] ?? [];
      const hasMore = callIndex < scenario.pages.length - 1;
      callIndex += 1;
      return {
        data: {
          items,
          timeZone: "Europe/London",
          ...(hasMore ? { nextPageToken: `token_${callIndex}` } : {}),
        },
        status: 200,
      };
    }) as typeof OAuth2Client.prototype.request;

    try {
      const result = await makeClient().listEventsDetailed({
        ...(scenario.calendarId ? { calendarId: scenario.calendarId } : {}),
        connectionId: "conn_1",
        timeMax: "2027-03-29T00:00:00.000Z",
        timeMin: "2027-03-27T00:00:00.000Z",
      });
      assert.equal(result.events.length, scenario.expectedCount, scenario.name);
      assert.equal(result.pagesFetched, scenario.expectedPages, scenario.name);
      assert.equal(result.truncated, scenario.expectedTruncated, scenario.name);
      assert.equal(result.timeZone, "Europe/London", scenario.name);
      assert.equal(
        result.calendarId,
        scenario.calendarId ?? "primary",
        scenario.name,
      );
      if (scenario.expectedTruncated) {
        assert.ok(result.coveredUntil, scenario.name);
      }
      if (scenario.calendarId) {
        assert.ok(
          seenRequests.every((req) =>
            req.url.includes(encodeURIComponent(scenario.calendarId!)),
          ),
          scenario.name,
        );
      }
      assert.ok(
        seenRequests.every(
          (req) =>
            req.params?.["singleEvents"] === true ||
            req.url.includes("singleEvents=true"),
        ),
        scenario.name,
      );
    } finally {
      OAuth2Client.prototype.request = originalRequest;
    }
  }
});

function createFixture() {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-google-"));
  const googleRepository = repository(directory, SCOPE);
  const transport = new FixtureTransport();
  const custody = new FixtureCustody();
  const accounts = new MemoryPrincipalAccountStore();
  return {
    adapter: new GoogleConnectorAdapterV2({
      connectAccount: async () => ({
        displayIdentity: "alex@example.com",
        providerPrincipalId: "google-principal-123",
      }),
      custody,
      now: () => NOW,
      principalAccounts: accounts,
      repository: googleRepository,
      scope: SCOPE,
      transport,
    }),
    accounts,
    custody,
    directory,
    repository: googleRepository,
    transport,
  };
}

function repository(directory: string, scope: CanonicalScopeV2) {
  return GoogleConnectorRepositoryV1.create({
    databasePath: join(directory, "google.sqlite"),
    keyProvider,
    profileId: `google-${scope.workspaceId}`,
    scope,
  });
}

class FixtureTransport implements GoogleReadTransportV1 {
  syncCalls = 0;

  async discoverResources() {
    return [
      {
        displayName: "My Drive",
        kind: "google.drive" as const,
        providerResourceId: "root",
      },
    ];
  }

  async syncResource() {
    this.syncCalls += 1;
    return [
      {
        content: "Project brief fixture",
        id: "file-123",
        mimeType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        safeUrl: "https://drive.google.com/file/d/file-123/view",
        title: "Project brief.docx",
        version: "version-1",
      },
    ];
  }
}

class FixtureCustody implements GoogleCredentialCustodyV1 {
  async grantWorkspaceCredential() {}
  async revokeAccountCredential() {}
  async revokeWorkspaceCredential() {}
}

class MemoryPrincipalAccountStore implements GooglePrincipalAccountStoreV1 {
  #accounts: readonly AccountConnectionV2[] = [];
  readonly #replays = new Map<string, string>();

  list() {
    return structuredClone(this.#accounts);
  }

  mutate(
    idempotencyKey: string,
    request: unknown,
    update: (
      accounts: readonly AccountConnectionV2[],
    ) => readonly AccountConnectionV2[],
  ) {
    const requestHash = JSON.stringify(request);
    const replay = this.#replays.get(idempotencyKey);
    if (replay !== undefined) {
      if (replay !== requestHash) {
        throw new TypeError(
          "Google idempotency key was reused with a changed request.",
        );
      }
      return this.list();
    }
    this.#accounts = structuredClone(update(this.#accounts));
    this.#replays.set(idempotencyKey, requestHash);
    return this.list();
  }
}
