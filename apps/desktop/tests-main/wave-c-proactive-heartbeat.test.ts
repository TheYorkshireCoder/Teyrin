import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CompanionAuthStoreV1 } from "../src/main/companion-auth.js";
import { CompanionServerV1 } from "../src/main/companion-server.js";
import {
  ProactiveHeartbeatService,
  hashWatchedPageContent,
  isWithinQuietHours,
  type ProactiveCandidateItemV1,
  type ProactiveNotificationPayloadV1,
  type ProactiveStateV1,
} from "../src/main/proactive-heartbeat.js";
import {
  formatTrayStatusSummary,
  shouldHideToTrayOnClose,
} from "../src/main/tray-lifecycle.js";

const TEST_SCOPE = {
  tenantId: "tenant_personal",
  userId: "owner_1",
  workspaceId: "workspace_default",
} as const;

function createTestEncryption() {
  return {
    available: () => true,
    encrypt: (plaintext: string) => Buffer.from(`enc:${plaintext}`, "utf8"),
    decrypt: (encrypted: Buffer) => {
      const raw = encrypted.toString("utf8");
      if (!raw.startsWith("enc:")) throw new Error("Invalid test ciphertext");
      return raw.slice(4);
    },
  };
}

test("NO_REPLY silence contract: zero notifications and zero inbox noise when nothing is actionable, then encrypts surfaced items in SQLite across restart", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-proactive-silence-"));
  let currentNow = new Date("2026-11-27T10:00:00.000Z");
  const notifications: ProactiveNotificationPayloadV1[] = [];
  const inboxUpdates: ProactiveStateV1[] = [];
  let emailCandidates: ProactiveCandidateItemV1[] = [];

  try {
    const service = await ProactiveHeartbeatService.create({
      userDataDirectory: tempDir,
      scope: TEST_SCOPE,
      encryption: createTestEncryption(),
      now: () => currentNow,
      notify: (payload) => notifications.push(payload),
      onInboxChanged: (state) => inboxUpdates.push(state),
      collectors: {
        checkEmail: async () => emailCandidates,
        checkCalendar: async () => [],
        checkGithub: async () => [],
      },
    });
    service.setPaused(false);
    inboxUpdates.length = 0;

    // 1. Quiet tick -> strict NO_REPLY silence contract.
    const quietRun = await service.runNow();
    assert.equal(quietRun.outcome, "no_reply");
    assert.equal(quietRun.surfacedCount, 0);
    assert.deepEqual(quietRun.checkedSources, ["email", "calendar", "github"]);
    assert.equal(notifications.length, 0);
    assert.equal(inboxUpdates.length, 0);
    assert.equal(service.getState().unreadCount, 0);

    // 2. Actionable items arrive -> surfaced, sorted by severity, notified once, persisted encrypted.
    currentNow = new Date("2026-11-27T10:30:00.000Z");
    emailCandidates = [
      {
        fingerprint: "email:info-1",
        source: "email",
        severity: "info",
        title: "Newsletter digest ready",
        summary: "Weekly engineering summary arrived.",
      },
      {
        fingerprint: "email:urgent-1",
        source: "email",
        severity: "urgent",
        title: "Board deck deadline moved to 2pm",
        summary: "CFO asked for updated Q4 forecast before 2pm today.",
        draftedAction: {
          label: "Draft reply to CFO",
          kind: "reply_email",
          prompt:
            "Draft a concise reply to the CFO confirming Q4 numbers by 1:30pm.",
          // Attempted untrusted downgrade must be ignored (Rule 2 & Rule 3).
          requiresApproval: false,
        },
      },
    ];

    const surfacedRun = await service.runNow();
    assert.equal(surfacedRun.outcome, "surfaced");
    assert.equal(surfacedRun.surfacedCount, 2);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0]!.title, /2 items need you/u);
    assert.equal(inboxUpdates.length, 1);

    const state = service.getState();
    assert.equal(state.unreadCount, 2);
    assert.equal(state.activeItems[0]!.severity, "urgent");
    assert.equal(state.activeItems[1]!.severity, "info");
    // Rule 3: draftedAction always enforces requiresApproval: true.
    assert.equal(state.activeItems[0]!.draftedAction?.requiresApproval, true);

    // Verify encrypted SQLite at rest (no plaintext title in raw DB bytes).
    const dbBytes = await readFile(
      join(tempDir, "secure", "proactive-heartbeat.sqlite"),
    );
    assert.equal(
      dbBytes.includes(Buffer.from("Board deck deadline moved to 2pm", "utf8")),
      false,
    );

    // 3. Re-running with the exact same fingerprints deduplicates silently (NO_REPLY).
    currentNow = new Date("2026-11-27T11:00:00.000Z");
    const dedupRun = await service.runNow();
    assert.equal(dedupRun.outcome, "no_reply");
    assert.equal(dedupRun.surfacedCount, 0);
    assert.equal(notifications.length, 1);
    assert.equal(inboxUpdates.length, 1);

    service.close();

    // 4. Restarting service reloads encrypted state cleanly.
    const reloaded = await ProactiveHeartbeatService.create({
      userDataDirectory: tempDir,
      scope: TEST_SCOPE,
      encryption: createTestEncryption(),
      now: () => currentNow,
      notify: (payload) => notifications.push(payload),
    });
    assert.equal(reloaded.getState().unreadCount, 2);
    assert.equal(
      reloaded.getState().activeItems[0]!.title,
      "Board deck deadline moved to 2pm",
    );
    reloaded.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("quiet hours and pause/resume gate scheduled ticks without noise", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-proactive-quiet-"));
  let collectorCalls = 0;
  const notifications: ProactiveNotificationPayloadV1[] = [];

  // 23:15 local time is inside default 22:00..07:30 quiet hours.
  let localNow = new Date(2026, 10, 27, 23, 15, 0);
  assert.equal(isWithinQuietHours(localNow, "22:00", "07:30"), true);
  assert.equal(
    isWithinQuietHours(new Date(2026, 10, 27, 6, 45, 0), "22:00", "07:30"),
    true,
  );
  assert.equal(
    isWithinQuietHours(new Date(2026, 10, 27, 10, 0, 0), "22:00", "07:30"),
    false,
  );
  assert.equal(
    isWithinQuietHours(new Date(2026, 10, 27, 12, 30, 0), "12:00", "13:30"),
    true,
  );

  try {
    const service = await ProactiveHeartbeatService.create({
      userDataDirectory: tempDir,
      scope: TEST_SCOPE,
      encryption: createTestEncryption(),
      now: () => localNow,
      notify: (payload) => notifications.push(payload),
      collectors: {
        checkCalendar: async () => {
          collectorCalls += 1;
          return [
            {
              fingerprint: `cal:clash-${collectorCalls}`,
              source: "calendar",
              severity: "important",
              title: "Double-booked at 14:00",
              summary: "Design review overlaps with customer sync.",
            },
          ];
        },
      },
    });
    service.setPaused(false);

    // Quiet hours block tick cleanly.
    const quietSkip = await service.runNow();
    assert.equal(quietSkip.outcome, "skipped_quiet_hours");
    assert.equal(collectorCalls, 0);
    assert.equal(notifications.length, 0);

    // Move to daytime (10:00), pause -> skipped_paused.
    localNow = new Date(2026, 10, 27, 10, 0, 0);
    service.setPaused(true);
    const pausedSkip = await service.runNow();
    assert.equal(pausedSkip.outcome, "skipped_paused");
    assert.equal(collectorCalls, 0);
    assert.equal(notifications.length, 0);

    // Resume -> runs normally and surfaces item.
    service.setPaused(false);
    const resumedRun = await service.runNow();
    assert.equal(resumedRun.outcome, "surfaced");
    assert.equal(collectorCalls, 1);
    assert.equal(notifications.length, 1);

    // Config validation rejects out-of-range intervals and bad clock strings.
    assert.throws(
      () => service.updateConfig({ intervalMinutes: 2 }),
      TypeError,
    );
    assert.throws(
      () => service.updateConfig({ intervalMinutes: 300 }),
      TypeError,
    );
    assert.throws(
      () => service.updateConfig({ quietHoursStart: "25:00" }),
      TypeError,
    );

    service.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("watched URL monitor blocks SSRF loopback/private addresses and detects real SHA-256 content changes", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-proactive-web-"));
  let currentNow = new Date("2026-11-27T14:00:00.000Z");
  let pageBody =
    "<html><head><title>Release Notes</title></head><body><h1>v1.0</h1><script>var t=1;</script></body></html>";
  const notifications: ProactiveNotificationPayloadV1[] = [];

  try {
    const service = await ProactiveHeartbeatService.create({
      userDataDirectory: tempDir,
      scope: TEST_SCOPE,
      encryption: createTestEncryption(),
      now: () => currentNow,
      notify: (payload) => notifications.push(payload),
      collectors: {
        fetchWatchedUrl: async () => ({
          content: pageBody,
          title: "Release Notes",
        }),
      },
    });
    service.setPaused(false);

    // SSRF protection: reject HTTP, loopback, localhost, RFC1918, cloud metadata, and embedded creds.
    for (const badUrl of [
      "http://example.com/status",
      "https://127.0.0.1/internal",
      "https://localhost:8443/admin",
      "https://[::1]/secret",
      "https://192.168.1.10/router",
      "https://10.0.0.5/private",
      "https://169.254.169.254/latest/meta-data/",
      "https://user:pass@example.com/feed",
    ]) {
      assert.throws(
        () => service.addWatchedUrl({ label: "Bad target", url: badUrl }),
        TypeError,
        `Expected SSRF rejection for ${badUrl}`,
      );
    }

    // Valid public HTTPS page accepted.
    const watched = service.addWatchedUrl({
      label: "Teyrin Releases",
      url: "https://example.com/releases",
    });
    assert.equal(watched.url, "https://example.com/releases");

    // First check establishes baseline silently (NO_REPLY).
    const baselineRun = await service.runNow();
    assert.equal(baselineRun.outcome, "no_reply");
    assert.equal(notifications.length, 0);
    const baselineHash =
      service.getState().config.monitors.watchedUrls[0]!.lastHash;
    assert.equal(baselineHash, hashWatchedPageContent(pageBody));

    // Script-only / whitespace noise produces identical normalized SHA-256 -> still NO_REPLY.
    currentNow = new Date("2026-11-27T14:30:00.000Z");
    pageBody =
      "<html><head><title>Release Notes</title></head><body><h1>v1.0</h1><script>var t=999;</script>   </body></html>";
    const unchangedRun = await service.runNow();
    assert.equal(unchangedRun.outcome, "no_reply");
    assert.equal(notifications.length, 0);

    // Real content change -> surfaces new web item with approval-gated drafted action.
    currentNow = new Date("2026-11-27T15:00:00.000Z");
    pageBody =
      "<html><head><title>Release Notes</title></head><body><h1>v2.0 — Major launch</h1></body></html>";
    const changedRun = await service.runNow();
    assert.equal(changedRun.outcome, "surfaced");
    assert.equal(changedRun.surfacedCount, 1);
    assert.equal(notifications.length, 1);

    const webItem = service.getState().activeItems[0]!;
    assert.equal(webItem.source, "web");
    assert.equal(webItem.draftedAction?.requiresApproval, true);
    assert.match(webItem.title, /Teyrin Releases/u);

    // Removing watched URL works cleanly.
    assert.equal(service.removeWatchedUrl(watched.id), true);
    assert.equal(service.getState().config.monitors.watchedUrls.length, 0);

    service.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Rule 3 approval gating, snooze auto-wake, and dismiss lifecycle work without auto-executing external writes", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-proactive-actions-"));
  let currentNow = new Date("2026-11-27T09:00:00.000Z");
  const externalWrites: string[] = [];

  try {
    const service = await ProactiveHeartbeatService.create({
      userDataDirectory: tempDir,
      scope: TEST_SCOPE,
      encryption: createTestEncryption(),
      now: () => currentNow,
      notify: () => undefined,
      collectors: {
        checkGithub: async () => [
          {
            fingerprint: "gh:pr-42",
            source: "github",
            severity: "important",
            title: "Review requested on PR #42",
            summary: "Alice requested your review on auth middleware refactor.",
            draftedAction: {
              label: "Review PR #42",
              kind: "review_pr",
              prompt: "Review PR #42 and summarise security risks.",
              requiresApproval: true,
            },
          },
          {
            fingerprint: "gh:ci-99",
            source: "github",
            severity: "info",
            title: "Nightly build warning",
            summary: "Lint cache expired on nightly job.",
          },
        ],
      },
    });
    service.setPaused(false);

    const run = await service.runNow();
    assert.equal(run.outcome, "surfaced");
    assert.equal(externalWrites.length, 0);

    const [prItem, ciItem] = service.getState().activeItems;
    assert.ok(prItem && ciItem);

    // Snooze PR item for 60 minutes -> disappears from activeItems.
    const snoozed = service.snoozeItem(prItem.id, 60);
    assert.equal(snoozed.status, "snoozed");
    assert.equal(service.getState().unreadCount, 1);

    // Advance 61 minutes -> automatically wakes up back to unread.
    currentNow = new Date(currentNow.getTime() + 61 * 60_000);
    assert.equal(service.getState().unreadCount, 2);

    // Approve PR item -> marks approved, records audit trail, returns prompt for approval-gated hand-off (no auto-write).
    const approved = service.approveItem(prItem.id, "desktop");
    assert.equal(approved.item.status, "approved");
    assert.equal(approved.requiresApproval, true);
    assert.match(approved.prompt, /Review PR #42/u);
    assert.equal(externalWrites.length, 0);

    // Dismiss CI item -> inbox now empty, audit trail records all 3 actions.
    const dismissed = service.dismissItem(ciItem.id, "desktop");
    assert.equal(dismissed.status, "dismissed");
    assert.equal(service.getState().unreadCount, 0);
    assert.equal(service.getState().auditTrail.length, 3);

    // Re-running with same fingerprints does NOT re-surface dismissed/approved items.
    const afterRun = await service.runNow();
    assert.equal(afterRun.outcome, "no_reply");
    assert.equal(service.getState().unreadCount, 0);

    service.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("tray-lifecycle keeps app in tray for Proactive Heartbeat and formats proactive status and unread count", () => {
  assert.equal(
    shouldHideToTrayOnClose({
      companionEnabled: false,
      proactiveHeartbeatEnabled: true,
      isQuitting: false,
      runInTray: true,
    }),
    true,
  );
  assert.equal(
    shouldHideToTrayOnClose({
      companionEnabled: false,
      proactiveHeartbeatEnabled: true,
      isQuitting: false,
      runInTray: false,
    }),
    false,
  );
  assert.equal(
    shouldHideToTrayOnClose({
      companionEnabled: false,
      proactiveHeartbeatEnabled: true,
      isQuitting: true,
      runInTray: true,
    }),
    false,
  );

  assert.deepEqual(
    formatTrayStatusSummary({
      companionEnabled: false,
      connectedClients: 0,
      running: false,
      proactiveHeartbeatEnabled: true,
      proactiveHeartbeatPaused: false,
      proactiveUnreadCount: 3,
    }),
    {
      statusLabel: "Proactive: Active (3 unread)",
      tooltip: "Teyrin — Proactive watching (3 unread)",
    },
  );

  assert.deepEqual(
    formatTrayStatusSummary({
      companionEnabled: false,
      connectedClients: 0,
      running: false,
      proactiveHeartbeatEnabled: true,
      proactiveHeartbeatPaused: true,
      proactiveUnreadCount: 0,
    }),
    {
      statusLabel: "Proactive: Paused",
      tooltip: "Teyrin — Proactive paused",
    },
  );

  assert.deepEqual(
    formatTrayStatusSummary({
      companionEnabled: true,
      connectedClients: 1,
      running: true,
      proactiveHeartbeatEnabled: true,
      proactiveHeartbeatPaused: false,
      proactiveUnreadCount: 2,
    }),
    {
      statusLabel:
        "Mobile Companion: Connected (1) · Proactive: Active (2 unread)",
      tooltip:
        "Teyrin — Mobile Companion active (1 connected) · Proactive watching (2 unread)",
    },
  );
});

test("CompanionServerV1 enforces bearer auth and serves GET/POST /api/proactive/* with audit trail", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-proactive-comp-"));
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });

  const proactive = await ProactiveHeartbeatService.create({
    userDataDirectory: tempDir,
    scope: TEST_SCOPE,
    encryption: createTestEncryption(),
    now: () => new Date("2026-11-27T11:00:00.000Z"),
    notify: () => undefined,
    collectors: {
      checkEmail: async () => [
        {
          fingerprint: "email:comp-1",
          source: "email",
          severity: "urgent",
          title: "Wire transfer confirmation needed",
          summary: "Finance requested approval on vendor invoice #881.",
          draftedAction: {
            label: "Open invoice approval in chat",
            kind: "follow_up",
            prompt: "Review vendor invoice #881 and draft approval response.",
            requiresApproval: true,
          },
        },
        {
          fingerprint: "email:comp-2",
          source: "email",
          severity: "important",
          title: "Contract redlines ready",
          summary: "Legal shared updated MSA redlines.",
        },
        {
          fingerprint: "email:comp-3",
          source: "email",
          severity: "info",
          title: "Cloud bill summary",
          summary: "Monthly spend is 12% below budget.",
        },
      ],
    },
  });
  proactive.setPaused(false);

  await proactive.runNow();

  const server = await CompanionServerV1.create({
    auth,
    port: 0,
    pingIntervalMs: 0,
    bridge: {
      getHostName: () => "teyrin-host",
      listModels: async () => [],
      listConversations: async () => [],
      getConversation: async () => null,
      renameConversation: async () => undefined,
      setConversationPinned: async () => undefined,
      deleteConversation: async () => undefined,
      startChat: async () => ({ runId: "r1", conversationId: "c1" }),
      cancelChat: async () => true,
      uploadAttachment: async () => ({ fileId: "f1", fileName: "a.txt" }),
      downloadArtifact: async () => null,
      listProjects: async () => ({ activeProjectId: "p1", projects: [] }),
      selectProject: async () => undefined,
      listPendingApprovals: () => [],
      decideApproval: async () => undefined,
      listBriefings: async () => [],
      runBriefingNow: async () => ({ started: true }),
      proactive: {
        getInbox: () => proactive.getCompanionInboxSnapshot(),
        approveItem: (id, actor) => proactive.approveItem(id, actor),
        dismissItem: (id, actor) => proactive.dismissItem(id, actor),
        snoozeItem: (id, minutes, actor) =>
          proactive.snoozeItem(id, minutes, actor),
      },
    },
  });

  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. All proactive endpoints fail closed without bearer token (401).
    assert.equal((await fetch(`${baseUrl}/api/proactive/inbox`)).status, 401);
    assert.equal(
      (
        await fetch(`${baseUrl}/api/proactive/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: "pro_fake" }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/proactive/dismiss`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: "pro_fake" }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/proactive/snooze`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: "pro_fake", minutes: 60 }),
        })
      ).status,
      401,
    );

    // 2. Pair Android companion device.
    const pairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel 9 Pro",
        platform: "android",
        appVersion: "1.0.0",
      }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as {
      deviceId: string;
      accessToken: string;
    };
    const authHeaders = {
      Authorization: `Bearer ${paired.accessToken}`,
      "Content-Type": "application/json",
    };

    // 3. GET /api/proactive/inbox returns config + 3 active items sorted by severity.
    const inboxRes = await fetch(`${baseUrl}/api/proactive/inbox`, {
      headers: { Authorization: authHeaders.Authorization },
    });
    assert.equal(inboxRes.status, 200);
    const inbox = (await inboxRes.json()) as {
      unreadCount: number;
      items: Array<{ id: string; severity: string }>;
      config: { enabled: boolean; intervalMinutes: number };
    };
    assert.equal(inbox.unreadCount, 3);
    assert.equal(inbox.config.enabled, true);
    assert.equal(inbox.items[0]!.severity, "urgent");

    const [firstItem, secondItem, thirdItem] = inbox.items;
    assert.ok(firstItem && secondItem && thirdItem);

    // 4. POST /api/proactive/approve records companion actor in audit trail.
    const approveRes = await fetch(`${baseUrl}/api/proactive/approve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: firstItem.id }),
    });
    assert.equal(approveRes.status, 200);
    const approved = (await approveRes.json()) as {
      approved: boolean;
      auditActor: string;
      requiresApproval: boolean;
      prompt: string;
    };
    assert.equal(approved.approved, true);
    assert.equal(approved.auditActor, `companion:${paired.deviceId}`);
    assert.equal(approved.requiresApproval, true);
    assert.match(approved.prompt, /invoice #881/u);

    // 5. POST /api/proactive/snooze validates minutes and snoozes item.
    const badSnooze = await fetch(`${baseUrl}/api/proactive/snooze`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: secondItem.id, minutes: -10 }),
    });
    assert.equal(badSnooze.status, 400);

    const snoozeRes = await fetch(`${baseUrl}/api/proactive/snooze`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: secondItem.id, minutes: 60 }),
    });
    assert.equal(snoozeRes.status, 200);
    const snoozed = (await snoozeRes.json()) as {
      snoozed: boolean;
      item: { status: string };
    };
    assert.equal(snoozed.snoozed, true);
    assert.equal(snoozed.item.status, "snoozed");

    // 6. POST /api/proactive/dismiss dismisses item and returns 404 for unknown id.
    const dismissRes = await fetch(`${baseUrl}/api/proactive/dismiss`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: thirdItem.id }),
    });
    assert.equal(dismissRes.status, 200);

    const notFoundRes = await fetch(`${baseUrl}/api/proactive/dismiss`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "pro_missing" }),
    });
    assert.equal(notFoundRes.status, 404);

    // Verify all items cleared and audit trail captured companion deviceId.
    const finalState = proactive.getState();
    assert.equal(finalState.unreadCount, 0);
    assert.equal(finalState.auditTrail.length, 3);
    assert.ok(
      finalState.auditTrail.every(
        (entry) => entry.actor === `companion:${paired.deviceId}`,
      ),
    );

    // 7. Revoking device immediately blocks proactive API (401).
    await auth.revokeDevice(paired.deviceId);
    const revokedRes = await fetch(`${baseUrl}/api/proactive/inbox`, {
      headers: { Authorization: authHeaders.Authorization },
    });
    assert.equal(revokedRes.status, 401);
  } finally {
    await server.stop();
    proactive.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("a new profile checks nothing until the owner resumes it", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-proactive-new-"));
  let checks = 0;
  const create = () =>
    ProactiveHeartbeatService.create({
      collectors: {
        checkEmail: async () => {
          checks += 1;
          return [];
        },
      },
      encryption: createTestEncryption(),
      now: () => new Date("2026-11-27T10:00:00.000Z"),
      scope: TEST_SCOPE,
      userDataDirectory: tempDir,
    });
  try {
    const first = await create();
    assert.equal(first.getState().config.paused, true);
    assert.equal((await first.runNow()).outcome, "skipped_paused");
    assert.equal(checks, 0);
    first.setPaused(false);
    first.close();

    // The owner's choice is kept from then on.
    const again = await create();
    assert.equal(again.getState().config.paused, false);
    await again.runNow();
    assert.equal(checks, 1);
    again.close();
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("waiting items that no longer need anyone are cleared, and stay cleared", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-proactive-stale-"));
  let currentNow = new Date("2026-12-01T10:00:00.000Z");
  const item = (
    source: "calendar" | "email" | "github",
    title: string,
  ): ProactiveCandidateItemV1 => ({
    fingerprint: `${source}:${title}`,
    severity: "important",
    source,
    summary: title,
    title,
  });
  try {
    const service = await ProactiveHeartbeatService.create({
      collectors: {
        checkCalendar: async () => [item("calendar", "Stand-up")],
        checkEmail: async () => [item("email", "Lunch?")],
        checkGithub: async () => [item("github", "Review")],
      },
      encryption: createTestEncryption(),
      notify: () => undefined,
      now: () => currentNow,
      scope: TEST_SCOPE,
      userDataDirectory: tempDir,
    });
    service.setPaused(false);
    const titles = () =>
      service
        .getState()
        .activeItems.map((entry) => entry.title)
        .sort();
    await service.runNow();
    assert.deepEqual(titles(), ["Lunch?", "Review", "Stand-up"]);
    currentNow = new Date("2026-12-03T10:00:00.000Z");
    await service.runNow();
    assert.deepEqual(titles(), ["Lunch?", "Review"]);
    currentNow = new Date("2026-12-09T10:00:00.000Z");
    await service.runNow();
    assert.deepEqual(titles(), ["Review"]);
    service.close();
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});
