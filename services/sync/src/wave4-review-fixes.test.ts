import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  deriveSyncKeys,
  generateSyncRecoveryKey,
  SyncClientV1,
} from "@teyrin/cloud-sync";
import { signLicence } from "@teyrin/licensing";

import {
  BRIEFING_RENEWAL_GRACE_MS,
  CONNECTOR_DEMOTE_TOKEN_TTL_MS,
  createSyncHandler,
  D1SyncStorageV1,
  InMemorySyncStorageV1,
  type SyncD1Database,
  type SyncD1Statement,
} from "./index.js";
import { buildBillingEntitlementChecker } from "./worker.js";

const TEST_MASTER_KEY = "wave4-sync-master-key-at-least-32-chars-0123456789";
const TEST_INTERNAL_SECRET = ["shared", "internal", "test", "val"].join("_");

function createTransactionalSqliteD1Adapter(): {
  readonly db: DatabaseSync;
  readonly d1: SyncD1Database;
} {
  const db = new DatabaseSync(":memory:");
  const schemaSql = readFileSync(
    new URL("../schema.sql", import.meta.url),
    "utf8",
  );
  db.exec(schemaSql);

  interface InternalD1Stmt extends SyncD1Statement {
    readonly _executeSync: () => {
      readonly meta: { readonly changes: number };
    };
  }

  const d1: SyncD1Database = {
    async batch(statements: readonly SyncD1Statement[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results: unknown[] = [];
        for (const stmt of statements) {
          results.push((stmt as InternalD1Stmt)._executeSync());
        }
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    prepare(sql: string): SyncD1Statement {
      let bound: (number | string | null)[] = [];
      const stmt: InternalD1Stmt = {
        _executeSync() {
          const info = db.prepare(sql).run(...bound);
          return { meta: { changes: Number(info.changes ?? 0) } };
        },
        async all<T>() {
          const rows = db.prepare(sql).all(...bound) as T[];
          return { results: rows };
        },
        bind(...values) {
          bound = [...values];
          return stmt;
        },
        async first<T>() {
          const row = db.prepare(sql).get(...bound) as T | undefined;
          return row ?? null;
        },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { meta: { changes: Number(info.changes ?? 0) } };
        },
      };
      return stmt;
    },
  };
  return { db, d1 };
}

function makeHeaders(input: {
  readonly deviceId: string;
  readonly nowMs: number;
  readonly ownerId?: string;
  readonly paidThroughMs?: number;
  readonly plan?: "business" | "pro" | "professional";
  readonly platform?: string;
  readonly privateKey: KeyObject;
  readonly seats?: number;
  readonly subscriptionId: string;
}): Record<string, string> {
  const licence = signLicence(
    {
      deviceId: input.deviceId,
      expiresAt: input.nowMs + 60 * 86_400_000,
      issuedAt: input.nowMs,
      paidThrough: input.paidThroughMs ?? input.nowMs + 30 * 86_400_000,
      plan: input.plan ?? "pro",
      seats: input.seats ?? 1,
      subscriptionId: input.subscriptionId,
      v: 1,
    },
    input.privateKey,
  );
  return {
    Authorization: `Bearer ${licence}`,
    "Content-Type": "application/json",
    ...(input.ownerId ? { "X-Teyrin-Owner-Id": input.ownerId } : {}),
    "X-Teyrin-Platform": input.platform ?? "macos",
  };
}

test("Finding 2: POST /v1/cloud-owner/migrate atomically re-encrypts & migrates connectors, approvals, briefings, briefing runs & push devices, and DELETE /v1/cloud-connectors/:id truthfully returns 404 { deleted: false } when missing (InMemory & Real SQLite D1)", async () => {
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite =
      mode === "sqlite-d1" ? createTransactionalSqliteD1Adapter() : undefined;
    try {
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const nowMs = Date.UTC(2026, 11, 29, 9, 0, 0);

      const preSyncOwnerRaw = "pre_sync_local_secret_owner_0001";
      const syncKeyOwnerRaw = "sync_recovery_key_owner_id_0002";
      const colleagueOwnerRaw = "colleague_owner_scope_isolated_03";

      const pushedPayloads: {
        readonly token: string;
        readonly url: string;
      }[] = [];

      const handler = createSyncHandler({
        apnsConfig: {
          keyId: "KEY1234567",
          privateKeyPem: generateKeyPairSync("ec", {
            namedCurve: "prime256v1",
          }).privateKey.export({ format: "pem", type: "pkcs8" }) as string,
          teamId: "TEAM123456",
          topic: "com.teyrin.companion",
        },
        cloudConnectorMasterKey: TEST_MASTER_KEY,
        fetcher: async (input, init) => {
          const url = String(input);
          if (url.startsWith("https://graph.microsoft.com/v1.0/me/messages")) {
            return Response.json({
              value: [
                {
                  from: { emailAddress: { address: "ops@example.com" } },
                  subject: "Quarterly report",
                },
              ],
            });
          }
          if (
            url.startsWith("https://graph.microsoft.com/v1.0/me/calendarView")
          ) {
            return Response.json({ value: [] });
          }
          if (url.startsWith("https://graph.microsoft.com/v1.0/me/sendMail")) {
            return new Response(null, { status: 202 });
          }
          if (url.startsWith("https://api.push.apple.com/")) {
            const parts = url.split("/");
            pushedPayloads.push({ token: parts.at(-1) ?? "", url });
            return new Response(null, { status: 200 });
          }
          void init;
          return Response.json({ ok: true });
        },
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });

      const subId = "sub_migrate_team_1";
      const headersPre = makeHeaders({
        deviceId: "11111111-1111-4111-8111-111111111111",
        nowMs,
        ownerId: preSyncOwnerRaw,
        plan: "business",
        platform: "macos",
        privateKey,
        seats: 5,
        subscriptionId: subId,
      });
      const headersPost = makeHeaders({
        deviceId: "11111111-1111-4111-8111-111111111111",
        nowMs,
        ownerId: syncKeyOwnerRaw,
        plan: "business",
        platform: "macos",
        privateKey,
        seats: 5,
        subscriptionId: subId,
      });
      const headersColleague = makeHeaders({
        deviceId: "22222222-2222-4222-8222-222222222222",
        nowMs,
        ownerId: colleagueOwnerRaw,
        plan: "business",
        platform: "macos",
        privateKey,
        seats: 5,
        subscriptionId: subId,
      });

      // 1. Seed ALL 5 resource types under preSyncOwnerRaw + colleague's own connector:
      const m365Access = ["ms", "access", "tok", "v1"].join("_");
      const m365Refresh = ["ms", "refresh", "tok", "v1"].join("_");
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/promote",
              {
                body: JSON.stringify({
                  displayName: "Work Microsoft 365",
                  explicitOptIn: true,
                  oauthBundle: {
                    accessToken: m365Access,
                    clientId: "client-ms-1",
                    expiresAt: new Date(nowMs + 3_600_000).toISOString(),
                    refreshToken: m365Refresh,
                    scope: "Mail.Read Mail.Send Calendars.Read",
                  },
                  providerKind: "microsoft_365",
                }),
                headers: headersPre,
                method: "POST",
              },
            ),
          )
        ).status,
        200,
      );

      // Colleague also promotes microsoft_365 on same Team subscription (must remain untouched!):
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/promote",
              {
                body: JSON.stringify({
                  displayName: "Colleague M365",
                  explicitOptIn: true,
                  oauthBundle: {
                    accessToken: ["colleague", "ms", "tok"].join("_"),
                    expiresAt: new Date(nowMs + 3_600_000).toISOString(),
                    refreshToken: ["colleague", "ms", "ref"].join("_"),
                  },
                  providerKind: "microsoft_365",
                }),
                headers: headersColleague,
                method: "POST",
              },
            ),
          )
        ).status,
        200,
      );

      // Create a pending approval under preSyncOwnerRaw:
      const invokeWrite = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/invoke",
          {
            body: JSON.stringify({
              args: {
                body: "Please find the quarterly pack attached.",
                subject: "Quarterly pack",
                to: "finance@example.com",
              },
              toolName: "send_mail",
            }),
            headers: headersPre,
            method: "POST",
          },
        ),
      );
      assert.equal(invokeWrite.status, 202);
      const createdApproval = (
        (await invokeWrite.json()) as {
          readonly approval: {
            readonly approvalId: string;
            readonly argsDigest: string;
          };
        }
      ).approval;

      // Register push device under preSyncOwnerRaw:
      const rawPushToken = "abcdef01".repeat(4);
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/push/devices/iphone-1", {
              body: JSON.stringify({
                platform: "ios",
                pushToken: rawPushToken,
                timezone: "Europe/London",
              }),
              headers: headersPre,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );

      // Create briefing + execute run-now under preSyncOwnerRaw:
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-briefings/morning-brief",
              {
                body: JSON.stringify({
                  enabled: true,
                  includeConnectorIds: ["microsoft_365"],
                  localHour: 8,
                  localMinute: 0,
                  promptTemplate: "Focus on finance updates",
                  scheduleKind: "daily",
                  timezone: "Europe/London",
                  title: "Executive Morning Brief",
                }),
                headers: headersPre,
                method: "PUT",
              },
            ),
          )
        ).status,
        200,
      );
      const runNowBefore = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/morning-brief/run-now",
          { headers: headersPre, method: "POST" },
        ),
      );
      assert.equal(runNowBefore.status, 200);

      // Invalid targetOwnerId is rejected cleanly with 400:
      const badTarget = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-owner/migrate", {
          body: JSON.stringify({ targetOwnerId: "short" }),
          headers: headersPre,
          method: "POST",
        }),
      );
      assert.equal(badTarget.status, 400);

      // 2. Migrate ALL 5 tables atomically from preSyncOwnerRaw -> syncKeyOwnerRaw:
      const migrateRes = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-owner/migrate", {
          body: JSON.stringify({ targetOwnerId: syncKeyOwnerRaw }),
          headers: headersPre,
          method: "POST",
        }),
      );
      assert.equal(migrateRes.status, 200);
      const migrateJson = (await migrateRes.json()) as {
        readonly migrated: {
          readonly approvals: number;
          readonly briefingRuns: number;
          readonly briefings: number;
          readonly connectors: number;
          readonly pushDevices: number;
        };
        readonly ok: boolean;
      };
      assert.equal(migrateJson.ok, true);
      assert.deepEqual(migrateJson.migrated, {
        approvals: 1,
        briefingRuns: 1,
        briefings: 1,
        connectors: 1,
        pushDevices: 1,
      });

      // 3. Old owner now has ZERO rows across all 5 endpoints:
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-connectors", {
                headers: headersPre,
                method: "GET",
              }),
            )
          ).json()) as { connectors: unknown[] }
        ).connectors.length,
        0,
      );
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-briefings", {
                headers: headersPre,
                method: "GET",
              }),
            )
          ).json()) as { briefings: unknown[] }
        ).briefings.length,
        0,
      );
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/push/devices", {
                headers: headersPre,
                method: "GET",
              }),
            )
          ).json()) as { devices: unknown[] }
        ).devices.length,
        0,
      );

      // 4. Truthful DELETE under OLD owner returns 404 { error: "connector_not_found", deleted: false }!
      const deleteOldRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365",
          { headers: headersPre, method: "DELETE" },
        ),
      );
      assert.equal(deleteOldRes.status, 404);
      const deleteOldJson = (await deleteOldRes.json()) as {
        readonly deleted: boolean;
        readonly error: string;
      };
      assert.equal(deleteOldJson.error, "connector_not_found");
      assert.equal(deleteOldJson.deleted, false);

      // 5. NEW owner decrypts & uses EVERY migrated blob seamlessly!
      // 5a. Connector access-token decrypts under new ownerId:
      const tokenRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/access-token",
          { body: "{}", headers: headersPost, method: "POST" },
        ),
      );
      assert.equal(tokenRes.status, 200);
      const tokenJson = (await tokenRes.json()) as {
        readonly accessToken: string;
      };
      assert.equal(tokenJson.accessToken, m365Access);

      // 5b. Pending approval decrypts & resolves cleanly under new ownerId:
      const approvalsPost = (await (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/approvals", {
            headers: headersPost,
            method: "GET",
          }),
        )
      ).json()) as {
        readonly approvals: readonly {
          readonly approvalId: string;
          readonly args: { readonly to?: string };
        }[];
      };
      assert.equal(approvalsPost.approvals.length, 1);
      assert.equal(approvalsPost.approvals[0]?.args.to, "finance@example.com");

      const resolvePost = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/cloud-connectors/approvals/${createdApproval.approvalId}/resolve`,
          {
            body: JSON.stringify({
              argsDigest: createdApproval.argsDigest,
              decision: "approve",
            }),
            headers: headersPost,
            method: "POST",
          },
        ),
      );
      assert.equal(resolvePost.status, 200);

      // 5c. Briefing config decrypts cleanly under new ownerId:
      const briefingsPost = (await (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-briefings", {
            headers: headersPost,
            method: "GET",
          }),
        )
      ).json()) as {
        readonly briefings: readonly {
          readonly id: string;
          readonly promptTemplate: string | null;
          readonly title: string;
        }[];
      };
      assert.equal(briefingsPost.briefings.length, 1);
      assert.equal(
        briefingsPost.briefings[0]?.title,
        "Executive Morning Brief",
      );
      assert.equal(
        briefingsPost.briefings[0]?.promptTemplate,
        "Focus on finance updates",
      );

      // 5d. Briefing run decrypts cleanly under new ownerId:
      const runsPost = (await (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-briefings/runs", {
            headers: headersPost,
            method: "GET",
          }),
        )
      ).json()) as {
        readonly runs: readonly {
          readonly contentMarkdown: string;
          readonly title: string;
        }[];
      };
      assert.equal(runsPost.runs.length, 1);
      assert.equal(runsPost.runs[0]?.title, "Executive Morning Brief");
      assert.match(runsPost.runs[0]?.contentMarkdown ?? "", /Quarterly report/);

      // 5e. Push device decrypts & dispatches under new ownerId:
      pushedPayloads.length = 0;
      const notifyPost = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/push/notify", {
          body: JSON.stringify({ kind: "briefing_ready" }),
          headers: headersPost,
          method: "POST",
        }),
      );
      assert.equal(notifyPost.status, 200);
      const notifyJson = (await notifyPost.json()) as { readonly sent: number };
      assert.equal(notifyJson.sent, 1);
      assert.equal(pushedPayloads[0]?.token, rawPushToken);

      // 6. Colleague's connector is completely unaffected:
      const colleagueTokenRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/access-token",
          { body: "{}", headers: headersColleague, method: "POST" },
        ),
      );
      assert.equal(colleagueTokenRes.status, 200);
      assert.equal(
        ((await colleagueTokenRes.json()) as { accessToken: string })
          .accessToken,
        ["colleague", "ms", "tok"].join("_"),
      );

      // 7. Truthful DELETE under NEW owner succeeds once, then returns 404 { deleted: false }:
      const deleteNew1 = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365",
          { headers: headersPost, method: "DELETE" },
        ),
      );
      assert.equal(deleteNew1.status, 200);
      assert.deepEqual(await deleteNew1.json(), { deleted: true, ok: true });

      const deleteNew2 = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365",
          { headers: headersPost, method: "DELETE" },
        ),
      );
      assert.equal(deleteNew2.status, 404);
      assert.deepEqual(await deleteNew2.json(), {
        deleted: false,
        error: "connector_not_found",
      });

      // 8. Single-seat migration from default sub:<id> (no X-Teyrin-Owner-Id) -> explicit targetOwnerId
      //    AND atomicity check (corrupted blob leaves source rows untouched):
      const singleSubId = "sub_single_migrate";
      const singleNoHeader = makeHeaders({
        deviceId: "33333333-3333-4333-8333-333333333333",
        nowMs,
        plan: "pro",
        platform: "macos",
        privateKey,
        seats: 1,
        subscriptionId: singleSubId,
      });
      const singleTargetRaw = "single_seat_recovery_owner_id_01";
      const singleWithTarget = makeHeaders({
        deviceId: "33333333-3333-4333-8333-333333333333",
        nowMs,
        ownerId: singleTargetRaw,
        plan: "pro",
        platform: "macos",
        privateKey,
        seats: 1,
        subscriptionId: singleSubId,
      });
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/cloud-connectors/github", {
              body: JSON.stringify({
                displayName: "Single GH",
                explicitOptIn: true,
                providerKind: "github",
                secret: ["gh", "single", "secret"].join("_"),
              }),
              headers: singleNoHeader,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/push/devices/single-dev", {
              body: JSON.stringify({
                platform: "ios",
                pushToken: "01234567".repeat(4),
                timezone: "UTC",
              }),
              headers: singleNoHeader,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );

      // Corrupt the push device ciphertext to prove failure leaves ALL source rows untouched:
      const badDev = await storage.getPushDevice(singleSubId, "single-dev");
      assert.ok(badDev);
      await storage.upsertPushDevice({
        ...badDev,
        pushTokenEncrypted: JSON.stringify({
          ciphertextBase64: "AAAA",
          ivBase64: "AAAAAAAAAAAAAAAA",
          schemaVersion: 1,
          tagBase64: "AAAAAAAAAAAAAAAAAAAAAA==",
        }),
      });
      const failedMig = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-owner/migrate", {
          body: JSON.stringify({ targetOwnerId: singleTargetRaw }),
          headers: singleNoHeader,
          method: "POST",
        }),
      );
      assert.equal(failedMig.status, 500);
      // Original connector MUST remain intact under sub:<id>, with ZERO rows under targetOwnerId:
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-connectors", {
                headers: singleNoHeader,
                method: "GET",
              }),
            )
          ).json()) as { connectors: unknown[] }
        ).connectors.length,
        1,
      );
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-connectors", {
                headers: singleWithTarget,
                method: "GET",
              }),
            )
          ).json()) as { connectors: unknown[] }
        ).connectors.length,
        0,
      );

      // Restore valid push device and migrate cleanly from sub:<id> -> owner:<hash>:
      await storage.upsertPushDevice(badDev);
      const okSingleMig = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-owner/migrate", {
          body: JSON.stringify({ targetOwnerId: singleTargetRaw }),
          headers: singleNoHeader,
          method: "POST",
        }),
      );
      assert.equal(okSingleMig.status, 200);
      assert.deepEqual(
        (
          (await okSingleMig.json()) as {
            migrated: Record<string, number>;
          }
        ).migrated,
        {
          approvals: 0,
          briefingRuns: 0,
          briefings: 0,
          connectors: 1,
          pushDevices: 1,
        },
      );
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-connectors", {
                headers: singleWithTarget,
                method: "GET",
              }),
            )
          ).json()) as { connectors: unknown[] }
        ).connectors.length,
        1,
      );
    } finally {
      sqlite?.db.close();
    }
  }
});

test("Smaller Point #1: Two-phase safe /demote (commitAfterSave: true) + /demote-confirm keeps cloud copy until local save confirms, rejects invalid/expired/stale-revision tokens, and never exports static API keys (InMemory & Real SQLite D1)", async () => {
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite =
      mode === "sqlite-d1" ? createTransactionalSqliteD1Adapter() : undefined;
    try {
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      let nowMs = Date.UTC(2026, 11, 29, 10, 0, 0);

      let refreshCount = 0;
      const handler = createSyncHandler({
        cloudConnectorMasterKey: TEST_MASTER_KEY,
        fetcher: async (input) => {
          const url = String(input);
          if (url.includes("login.microsoftonline.com")) {
            refreshCount += 1;
            return Response.json({
              access_token: `rotated_access_${refreshCount}`,
              expires_in: 3600,
              refresh_token: `rotated_refresh_${refreshCount}`,
              scope: "Mail.Read",
              token_type: "Bearer",
            });
          }
          return Response.json({ ok: true });
        },
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });

      const ownerRaw = "owner_demote_two_phase_00001";
      const desktopHeaders = makeHeaders({
        deviceId: "11111111-1111-4111-8111-111111111111",
        nowMs,
        ownerId: ownerRaw,
        platform: "macos",
        privateKey,
        subscriptionId: "sub_demote_2phase",
      });
      const mobileHeaders = makeHeaders({
        deviceId: "22222222-2222-4222-8222-222222222222",
        nowMs,
        ownerId: ownerRaw,
        platform: "ios",
        privateKey,
        subscriptionId: "sub_demote_2phase",
      });

      // Promote OAuth Microsoft 365 connector + static Stripe key connector:
      const oauthAccess = ["ms", "phase1", "access"].join("_");
      const oauthRefresh = ["ms", "phase1", "refresh"].join("_");
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/promote",
              {
                body: JSON.stringify({
                  displayName: "M365",
                  explicitOptIn: true,
                  oauthBundle: {
                    accessToken: oauthAccess,
                    clientId: "ms-client",
                    expiresAt: new Date(nowMs + 3_600_000).toISOString(),
                    refreshToken: oauthRefresh,
                  },
                  providerKind: "microsoft_365",
                }),
                headers: desktopHeaders,
                method: "POST",
              },
            ),
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-connectors/stripe/promote",
              {
                body: JSON.stringify({
                  displayName: "Stripe",
                  explicitOptIn: true,
                  providerKind: "stripe",
                  secret: ["stripe", "static", "key", "value"].join("_"),
                }),
                headers: desktopHeaders,
                method: "POST",
              },
            ),
          )
        ).status,
        200,
      );

      // Create a pending approval on microsoft_365 to verify demote-confirm wipes it:
      const pendingRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/invoke",
          {
            body: JSON.stringify({
              args: {
                body: "Hello",
                subject: "Check",
                to: "alice@example.com",
              },
              toolName: "send_mail",
            }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(pendingRes.status, 202);

      // Phase 1: Desktop requests /demote with commitAfterSave: true -> returns bundle + commitToken, deleted: false!
      const demote1 = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote",
          {
            body: JSON.stringify({ commitAfterSave: true }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(demote1.status, 200);
      const demote1Json = (await demote1.json()) as {
        readonly commitToken?: string;
        readonly deleted: boolean;
        readonly oauthBundle?: {
          readonly accessToken: string;
          readonly refreshToken?: string;
        };
        readonly ok: boolean;
      };
      assert.equal(demote1Json.ok, true);
      assert.equal(demote1Json.deleted, false);
      assert.ok(demote1Json.commitToken && demote1Json.commitToken.length > 20);
      assert.equal(demote1Json.oauthBundle?.accessToken, oauthAccess);
      assert.equal(demote1Json.oauthBundle?.refreshToken, oauthRefresh);

      // Cloud copy MUST STILL EXIST if Desktop fails to save locally!
      const stillPresent = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/access-token",
          { body: "{}", headers: desktopHeaders, method: "POST" },
        ),
      );
      assert.equal(stillPresent.status, 200);

      // Mobile CANNOT call /demote-confirm (desktop-only 403):
      const mobileConfirm = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote-confirm",
          {
            body: JSON.stringify({ commitToken: demote1Json.commitToken }),
            headers: mobileHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(mobileConfirm.status, 403);

      // Wrong commitToken returns 409 invalid_demote_token and does NOT delete cloud copy!
      const wrongConfirm = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote-confirm",
          {
            body: JSON.stringify({
              commitToken: ["wrong", "demote", "val"].join("_"),
            }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(wrongConfirm.status, 409);
      assert.equal(
        ((await wrongConfirm.json()) as { error: string }).error,
        "invalid_demote_token",
      );

      // Expired commitToken (> 5 min) returns 409 invalid_demote_token and does NOT delete cloud copy!
      nowMs += CONNECTOR_DEMOTE_TOKEN_TTL_MS + 1_000;
      const expiredConfirm = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote-confirm",
          {
            body: JSON.stringify({ commitToken: demote1Json.commitToken }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(expiredConfirm.status, 409);

      // Re-issue commitToken, then simulate a forceRefresh rotating secretRevision in between!
      const demote2 = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote",
          {
            body: JSON.stringify({ commitAfterSave: true }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(demote2.status, 200);
      const staleCommitToken = (
        (await demote2.json()) as { readonly commitToken: string }
      ).commitToken;

      const rotatedRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/access-token",
          {
            body: JSON.stringify({ forceRefresh: true }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(rotatedRes.status, 200);

      // Confirming with pre-rotation commitToken MUST fail with 409 so rotated token is NOT lost!
      const staleConfirm = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote-confirm",
          {
            body: JSON.stringify({ commitToken: staleCommitToken }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(staleConfirm.status, 409);

      // Fresh Phase 1 now returns the newly rotated bundle, and Phase 2 deletes atomically!
      const demote3 = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote",
          {
            body: JSON.stringify({ commitAfterSave: true }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(demote3.status, 200);
      const demote3Json = (await demote3.json()) as {
        readonly commitToken: string;
        readonly oauthBundle?: {
          readonly accessToken: string;
          readonly refreshToken?: string;
        };
      };
      assert.equal(demote3Json.oauthBundle?.accessToken, "rotated_access_1");
      assert.equal(demote3Json.oauthBundle?.refreshToken, "rotated_refresh_1");

      const confirmOk = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote-confirm",
          {
            body: JSON.stringify({ commitToken: demote3Json.commitToken }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(confirmOk.status, 200);
      assert.deepEqual(await confirmOk.json(), { deleted: true, ok: true });

      // Pending approvals were wiped and connector is gone:
      const approvalsAfter = (await (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/approvals", {
            headers: desktopHeaders,
            method: "GET",
          }),
        )
      ).json()) as { readonly approvals: readonly unknown[] };
      assert.equal(approvalsAfter.approvals.length, 0);

      // Replaying demote-confirm returns 404 { deleted: false, error: "connector_not_found" }:
      const replayConfirm = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote-confirm",
          {
            body: JSON.stringify({ commitToken: demote3Json.commitToken }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(replayConfirm.status, 404);
      assert.deepEqual(await replayConfirm.json(), {
        deleted: false,
        error: "connector_not_found",
      });

      // Static API key connector with commitAfterSave: true NEVER exports oauthBundle,
      // stays intact until demote-confirm, then deletes cleanly!
      const stripeDemote = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/stripe/demote",
          {
            body: JSON.stringify({ commitAfterSave: true }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(stripeDemote.status, 200);
      const stripeDemoteJson = (await stripeDemote.json()) as {
        readonly commitToken: string;
        readonly deleted: boolean;
        readonly oauthBundle?: unknown;
      };
      assert.equal(stripeDemoteJson.deleted, false);
      assert.equal(stripeDemoteJson.oauthBundle, undefined);

      const stripeConfirm = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/stripe/demote-confirm",
          {
            body: JSON.stringify({ commitToken: stripeDemoteJson.commitToken }),
            headers: desktopHeaders,
            method: "POST",
          },
        ),
      );
      assert.equal(stripeConfirm.status, 200);
      assert.deepEqual(await stripeConfirm.json(), { deleted: true, ok: true });
    } finally {
      sqlite?.db.close();
    }
  }
});

test("Finding 3 (CRITICAL): DELETE /v1/sync/data on a 5-seat Team plan deletes ONLY the calling member's chat envelopes, backup snapshot, connector, push device & briefing — keeping colleague's 5 items & device untouched, and refusing team-wide wipe without plan-owner authority (InMemory & Real SQLite D1)", async () => {
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite =
      mode === "sqlite-d1" ? createTransactionalSqliteD1Adapter() : undefined;
    try {
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const nowMs = Date.UTC(2026, 11, 29, 11, 0, 0);

      const handler = createSyncHandler({
        cloudConnectorMasterKey: TEST_MASTER_KEY,
        fetcher: async () => Response.json([]),
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });

      const localFetch: typeof fetch = async (input, init) =>
        handler.fetch(new Request(String(input), init));

      const subId = "sub_team_5seats";
      const memberAOwner = "team_member_alice_owner_id_00001";
      const memberBOwner = "team_member_bob_owner_id_0000002";
      const deviceA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const deviceB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

      const licenceA = signLicence(
        {
          deviceId: deviceA,
          expiresAt: nowMs + 60 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "business",
          seats: 5,
          subscriptionId: subId,
          v: 1,
        },
        privateKey,
      );
      const licenceB = signLicence(
        {
          deviceId: deviceB,
          expiresAt: nowMs + 60 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "business",
          seats: 5,
          subscriptionId: subId,
          v: 1,
        },
        privateKey,
      );

      const headersA = {
        Authorization: `Bearer ${licenceA}`,
        "Content-Type": "application/json",
        "X-Teyrin-Owner-Id": memberAOwner,
        "X-Teyrin-Platform": "macos",
      };
      const headersB = {
        Authorization: `Bearer ${licenceB}`,
        "Content-Type": "application/json",
        "X-Teyrin-Owner-Id": memberBOwner,
        "X-Teyrin-Platform": "macos",
      };

      const keysA = deriveSyncKeys(generateSyncRecoveryKey());
      const keysB = deriveSyncKeys(generateSyncRecoveryKey());
      const clientA = new SyncClientV1({
        baseUrl: "https://sync.teyrin.app",
        deviceName: "Alice Mac",
        fetcher: localFetch,
        keys: keysA,
        licenceToken: licenceA,
        platform: "macos",
      });
      const clientB = new SyncClientV1({
        baseUrl: "https://sync.teyrin.app",
        deviceName: "Bob Mac",
        fetcher: localFetch,
        keys: keysB,
        licenceToken: licenceB,
        platform: "macos",
      });

      // 1. Both Member A and Member B create all 5 cloud items:
      //    (a) chat envelope, (b) snapshot backup, (c) connector, (d) push device, (e) briefing.
      await clientA.push([
        {
          id: "chat_alice_1",
          kind: "conversation_delta",
          payload: { text: "Alice private chat" },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      await clientA.createSnapshot("Alice backup", [
        {
          id: "chat_alice_1",
          kind: "conversation_delta",
          payload: { text: "Alice backup copy" },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);

      await clientB.push([
        {
          id: "chat_bob_1",
          kind: "conversation_delta",
          payload: { text: "Bob private chat" },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      const bobSnap = await clientB.createSnapshot("Bob backup", [
        {
          id: "chat_bob_1",
          kind: "conversation_delta",
          payload: { text: "Bob backup copy" },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);

      for (const [label, hdrs, devId] of [
        ["Alice", headersA, "push-alice-1"],
        ["Bob", headersB, "push-bob-1"],
      ] as const) {
        assert.equal(
          (
            await handler.fetch(
              new Request(
                "https://sync.teyrin.app/v1/cloud-connectors/github",
                {
                  body: JSON.stringify({
                    displayName: `${label} GitHub`,
                    explicitOptIn: true,
                    providerKind: "github",
                    secret: ["gh", label.toLowerCase(), "cred"].join("_"),
                  }),
                  headers: hdrs,
                  method: "PUT",
                },
              ),
            )
          ).status,
          200,
        );
        assert.equal(
          (
            await handler.fetch(
              new Request(`https://sync.teyrin.app/v1/push/devices/${devId}`, {
                body: JSON.stringify({
                  platform: "ios",
                  pushToken: `${label.toLowerCase()}_apns_token_0123456789`,
                  timezone: "Europe/London",
                }),
                headers: hdrs,
                method: "PUT",
              }),
            )
          ).status,
          200,
        );
        assert.equal(
          (
            await handler.fetch(
              new Request(
                "https://sync.teyrin.app/v1/cloud-briefings/daily-brief",
                {
                  body: JSON.stringify({
                    enabled: true,
                    includeConnectorIds: ["github"],
                    localHour: 8,
                    localMinute: 0,
                    scheduleKind: "daily",
                    timezone: "Europe/London",
                    title: `${label} Daily Brief`,
                  }),
                  headers: hdrs,
                  method: "PUT",
                },
              ),
            )
          ).status,
          200,
        );
      }

      // 2. Team-wide delete attempt MUST be refused with 403 team_owner_required (no plan-owner claim in licence):
      const teamWipeAttempt = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/sync/data", {
          body: JSON.stringify({
            confirmTeamWideDelete: true,
            scope: "team",
          }),
          headers: headersA,
          method: "DELETE",
        }),
      );
      assert.equal(teamWipeAttempt.status, 403);
      assert.equal(
        ((await teamWipeAttempt.json()) as { error: string }).error,
        "team_owner_required",
      );

      // 3. Missing X-Teyrin-Owner-Id on Team DELETE MUST be refused with 403 owner_scope_required:
      const missingOwnerDelete = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/sync/data?namespaceId=${keysA.namespaceId}`,
          {
            headers: { Authorization: `Bearer ${licenceA}` },
            method: "DELETE",
          },
        ),
      );
      assert.equal(missingOwnerDelete.status, 403);
      assert.equal(
        ((await missingOwnerDelete.json()) as { error: string }).error,
        "owner_scope_required",
      );

      // 4. Member A deletes their own cloud data with ?namespaceId=<nsA>:
      const deleteARes = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/sync/data?namespaceId=${keysA.namespaceId}`,
          { headers: headersA, method: "DELETE" },
        ),
      );
      assert.equal(deleteARes.status, 200);
      const deleteAJson = (await deleteARes.json()) as {
        readonly deleted: boolean;
        readonly namespaceDeleted: boolean;
        readonly ok: boolean;
        readonly scope: string;
      };
      assert.equal(deleteAJson.ok, true);
      assert.equal(deleteAJson.deleted, true);
      assert.equal(deleteAJson.scope, "member");
      assert.equal(deleteAJson.namespaceDeleted, true);

      // 5. Verify ALL 5 of Member A's items are deleted:
      assert.equal((await clientA.pull(0)).records.length, 0);
      assert.equal((await clientA.listSnapshots()).length, 0);
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-connectors", {
                headers: headersA,
                method: "GET",
              }),
            )
          ).json()) as { connectors: unknown[] }
        ).connectors.length,
        0,
      );
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/push/devices", {
                headers: headersA,
                method: "GET",
              }),
            )
          ).json()) as { devices: unknown[] }
        ).devices.length,
        0,
      );
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-briefings", {
                headers: headersA,
                method: "GET",
              }),
            )
          ).json()) as { briefings: unknown[] }
        ).briefings.length,
        0,
      );

      // 6. Verify ALL 5 of Member B's items + device are 100% UNTOUCHED!
      const bobPulled = await clientB.pull(0);
      assert.equal(bobPulled.records.length, 1);
      assert.equal(bobPulled.records[0]?.id, "chat_bob_1");
      const bobSnaps = await clientB.listSnapshots();
      assert.equal(bobSnaps.length, 1);
      assert.equal(bobSnaps[0]?.snapshotId, bobSnap.snapshotId);
      const bobRestored = await clientB.restoreSnapshot(bobSnap.snapshotId);
      assert.equal(bobRestored.length, 1);
      assert.equal(bobRestored[0]?.id, "chat_bob_1");
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-connectors", {
                headers: headersB,
                method: "GET",
              }),
            )
          ).json()) as { connectors: unknown[] }
        ).connectors.length,
        1,
      );
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/push/devices", {
                headers: headersB,
                method: "GET",
              }),
            )
          ).json()) as { devices: unknown[] }
        ).devices.length,
        1,
      );
      assert.equal(
        (
          (await (
            await handler.fetch(
              new Request("https://sync.teyrin.app/v1/cloud-briefings", {
                headers: headersB,
                method: "GET",
              }),
            )
          ).json()) as { briefings: unknown[] }
        ).briefings.length,
        1,
      );
      assert.equal(await storage.isDeviceRevoked(subId, deviceB), false);

      // 7. Calling DELETE /v1/sync/data on Team WITHOUT namespaceId does NOT wipe Bob's envelopes/snapshots!
      const deleteNoNs = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/sync/data", {
          headers: headersA,
          method: "DELETE",
        }),
      );
      assert.equal(deleteNoNs.status, 200);
      assert.equal(
        ((await deleteNoNs.json()) as { namespaceDeleted: boolean })
          .namespaceDeleted,
        false,
      );
      assert.equal((await clientB.pull(0)).records.length, 1);
      assert.equal((await clientB.listSnapshots()).length, 1);
    } finally {
      sqlite?.db.close();
    }
  }
});

test("Finding 4: worker.ts never treats 401/403/404/5xx/network errors as ended plans, allows 14-day renewal grace, pauses ONLY ended/refunded/past-grace plans, and auto-resumes paused briefings on renewal (InMemory & Real SQLite D1)", async () => {
  // Part A: Direct unit tests for buildBillingEntitlementChecker in worker.ts
  for (const status of [401, 403, 404, 429, 500, 503]) {
    const checker = buildBillingEntitlementChecker(
      {
        BILLING_INTERNAL_URL: "https://billing.teyrin.app",
        DB: {} as SyncD1Database,
        LICENCE_PUBLIC_KEY: "",
        SYNC_BILLING_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
      },
      async () => new Response("err", { status }),
    );
    assert.ok(checker);
    const result = await checker("sub_err_check");
    assert.equal(result.active, false);
    assert.equal(result.indeterminate, true);
    assert.equal(result.status, "unavailable");
    assert.equal(result.reason, `entitlement_http_${status}`);
  }

  const throwingChecker = buildBillingEntitlementChecker(
    {
      BILLING_INTERNAL_URL: "https://billing.teyrin.app",
      DB: {} as SyncD1Database,
      LICENCE_PUBLIC_KEY: "",
      SYNC_BILLING_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
    },
    async () => {
      throw new Error("network timeout");
    },
  );
  assert.ok(throwingChecker);
  const netErr = await throwingChecker("sub_net_err");
  assert.equal(netErr.active, false);
  assert.equal(netErr.indeterminate, true);
  assert.equal(netErr.status, "unavailable");

  // Part B: Full scheduled + run-now lifecycle across InMemory & Real SQLite D1
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite =
      mode === "sqlite-d1" ? createTransactionalSqliteD1Adapter() : undefined;
    try {
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      let nowMs = Date.UTC(2026, 2, 15, 7, 0, 0); // 15 March 2026 07:00Z
      const initialPaidThroughMs = Date.UTC(2026, 2, 16, 7, 40, 0); // 16 March 07:40Z

      let billingHttpStatus = 200;
      let billingPayload: Record<string, unknown> = {
        active: false,
        paidThrough: initialPaidThroughMs,
        status: "active", // 20 minutes past paidThrough during normal renewal gap!
      };
      let externalCalls = 0;

      const checker = buildBillingEntitlementChecker(
        {
          BILLING_INTERNAL_URL: "https://billing.teyrin.app",
          DB: {} as SyncD1Database,
          LICENCE_PUBLIC_KEY: "",
          SYNC_BILLING_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
        },
        async () => {
          if (billingHttpStatus !== 200) {
            return new Response("auth error", { status: billingHttpStatus });
          }
          return Response.json(billingPayload);
        },
      );

      const handler = createSyncHandler({
        checkSubscriptionEntitlement: checker!,
        cloudConnectorMasterKey: TEST_MASTER_KEY,
        fetcher: async () => {
          externalCalls += 1;
          return Response.json([{ number: 1, state: "open", title: "Issue" }]);
        },
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });

      const subId = "sub_f4_renewal";
      const headers = makeHeaders({
        deviceId: "11111111-1111-4111-8111-111111111111",
        nowMs,
        paidThroughMs: initialPaidThroughMs,
        platform: "ios",
        privateKey,
        subscriptionId: subId,
      });

      // Set up connector + 2 briefings (one enabled, one manually disabled by user):
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/cloud-connectors/github", {
              body: JSON.stringify({
                displayName: "GitHub",
                explicitOptIn: true,
                providerKind: "github",
                secret: ["gh", "f4", "tok"].join("_"),
              }),
              headers,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/cloud-briefings/morning", {
              body: JSON.stringify({
                enabled: true,
                includeConnectorIds: ["github"],
                localHour: 8,
                localMinute: 0,
                scheduleKind: "daily",
                timezone: "Europe/London",
                title: "Morning Brief",
              }),
              headers,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-briefings/manual-off",
              {
                body: JSON.stringify({
                  enabled: false,
                  includeConnectorIds: ["github"],
                  localHour: 9,
                  localMinute: 0,
                  scheduleKind: "daily",
                  timezone: "Europe/London",
                  title: "Manually Disabled",
                }),
                headers,
                method: "PUT",
              },
            ),
          )
        ).status,
        200,
      );

      // 1. 20 minutes after paidThrough (16 March 08:00Z): MUST run inside 14-day grace, NOT pause!
      nowMs = Date.UTC(2026, 2, 16, 8, 0, 0);
      await handler.runScheduled();
      assert.equal(externalCalls, 1);
      const afterGrace = await storage.getCloudBriefing(subId, "morning");
      assert.equal(afterGrace?.enabled, true);
      assert.equal(afterGrace?.pausedReason, null);

      // 2. Next day (17 March 08:00Z) billing returns 401 (bad internal secret):
      //    MUST skip cleanly with ZERO external calls and MUST NOT pause!
      billingHttpStatus = 401;
      nowMs = Date.UTC(2026, 2, 17, 8, 0, 0);
      await handler.runScheduled();
      assert.equal(externalCalls, 1);
      const after401 = await storage.getCloudBriefing(subId, "morning");
      assert.equal(after401?.enabled, true);
      assert.equal(after401?.pausedReason, null);

      // run-now under 401 returns 503 and does NOT pause!
      const runNow401 = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/morning/run-now",
          { headers, method: "POST" },
        ),
      );
      assert.equal(runNow401.status, 503);
      assert.equal(
        (await storage.getCloudBriefing(subId, "morning"))?.enabled,
        true,
      );

      // Same for 403 and 503 (after 5-min claim lease expires):
      billingHttpStatus = 403;
      nowMs += 10 * 60_000;
      await handler.runScheduled();
      assert.equal(externalCalls, 1);
      assert.equal(
        (await storage.getCloudBriefing(subId, "morning"))?.enabled,
        true,
      );

      billingHttpStatus = 503;
      nowMs += 10 * 60_000;
      await handler.runScheduled();
      assert.equal(externalCalls, 1);
      assert.equal(
        (await storage.getCloudBriefing(subId, "morning"))?.enabled,
        true,
      );

      // 3. Definitively ended plan (200 active: false, status: "canceled"):
      //    MUST pause with enabled=false, pausedReason="subscription_inactive", zero external calls!
      billingHttpStatus = 200;
      billingPayload = {
        active: false,
        paidThrough: initialPaidThroughMs,
        status: "canceled",
      };
      nowMs += 10 * 60_000;
      await handler.runScheduled();
      assert.equal(externalCalls, 1);
      const afterCanceled = await storage.getCloudBriefing(subId, "morning");
      assert.equal(afterCanceled?.enabled, false);
      assert.equal(afterCanceled?.pausedReason, "subscription_inactive");

      // 4. Auto-resume Trigger A: billing flips back to active: true -> next runScheduled() auto-resumes!
      billingPayload = {
        active: true,
        paidThrough: nowMs + 30 * 86_400_000,
        status: "active",
      };
      nowMs += 60 * 60_000; // 17 March ~09:30Z
      await handler.runScheduled();
      const resumedViaCron = await storage.getCloudBriefing(subId, "morning");
      assert.equal(resumedViaCron?.enabled, true);
      assert.equal(resumedViaCron?.pausedReason, null);
      assert.ok(Date.parse(resumedViaCron!.nextRunAt) > nowMs);
      // Manually disabled briefing MUST stay disabled!
      assert.equal(
        (await storage.getCloudBriefing(subId, "manual-off"))?.enabled,
        false,
      );

      // 5. Refunded plan pauses again, then auto-resume Trigger B via renewed licence (`recordSubscriptionActivity`)!
      billingPayload = {
        active: false,
        revoked: true,
        status: "refunded",
      };
      nowMs = Date.parse(resumedViaCron!.nextRunAt) + 60_000;
      await handler.runScheduled();
      assert.equal(externalCalls, 1);
      const afterRefunded = await storage.getCloudBriefing(subId, "morning");
      assert.equal(afterRefunded?.enabled, false);
      assert.equal(afterRefunded?.pausedReason, "subscription_inactive");

      // Renewed customer opens the app with a new licence (paidThrough advanced beyond old paidThrough & > now):
      const renewedPaidThrough = nowMs + 30 * 86_400_000;
      const renewedHeaders = makeHeaders({
        deviceId: "11111111-1111-4111-8111-111111111111",
        nowMs,
        paidThroughMs: renewedPaidThrough,
        platform: "ios",
        privateKey,
        subscriptionId: subId,
      });
      const listAfterRenew = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings", {
          headers: renewedHeaders,
          method: "GET",
        }),
      );
      assert.equal(listAfterRenew.status, 200);
      const resumedViaActivity = await storage.getCloudBriefing(
        subId,
        "morning",
      );
      assert.equal(resumedViaActivity?.enabled, true);
      assert.equal(resumedViaActivity?.pausedReason, null);
      assert.equal(
        (await storage.getCloudBriefing(subId, "manual-off"))?.enabled,
        false,
      );

      // 6. Local fallback (no remote checker): allows 14-day grace, pauses past 14 days!
      const noRemoteHandler = createSyncHandler({
        cloudConnectorMasterKey: TEST_MASTER_KEY,
        fetcher: async () => {
          externalCalls += 1;
          return Response.json([]);
        },
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });
      // Advance to 20 minutes after renewedPaidThrough (inside 14-day grace): MUST run!
      nowMs = renewedPaidThrough + 20 * 60_000;
      await storage.upsertCloudBriefing({
        ...resumedViaActivity!,
        enabled: true,
        nextRunAt: new Date(nowMs - 60_000).toISOString(),
        pausedReason: null,
      });
      const callsBeforeLocalGrace = externalCalls;
      await noRemoteHandler.runScheduled();
      assert.equal(externalCalls, callsBeforeLocalGrace + 1);
      assert.equal(
        (await storage.getCloudBriefing(subId, "morning"))?.enabled,
        true,
      );

      // Advance past renewedPaidThrough + 14 days: MUST pause with zero external calls!
      nowMs = renewedPaidThrough + BRIEFING_RENEWAL_GRACE_MS + 60_000;
      await storage.upsertCloudBriefing({
        ...(await storage.getCloudBriefing(subId, "morning"))!,
        enabled: true,
        nextRunAt: new Date(nowMs - 60_000).toISOString(),
        pausedReason: null,
      });
      const callsBeforePastGrace = externalCalls;
      await noRemoteHandler.runScheduled();
      assert.equal(externalCalls, callsBeforePastGrace);
      const pausedPastGrace = await storage.getCloudBriefing(subId, "morning");
      assert.equal(pausedPastGrace?.enabled, false);
      assert.equal(pausedPastGrace?.pausedReason, "subscription_inactive");
    } finally {
      sqlite?.db.close();
    }
  }
});

test("Smaller Point #2: Shortened briefing lists append exact '- … and N more.' across GitHub, Stripe, Linear, Microsoft 365 mail & calendar, and omit suffix when nothing is truncated", async () => {
  const storage = new InMemorySyncStorageV1();
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 8, 0, 0);

  let mode: "exact" | "truncated" = "truncated";

  const handler = createSyncHandler({
    cloudConnectorMasterKey: TEST_MASTER_KEY,
    fetcher: async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/")) {
        const count = mode === "truncated" ? 10 : 8;
        return Response.json(
          Array.from({ length: count }, (_, idx) => ({
            number: idx + 1,
            state: "open",
            title: `GH Issue ${idx + 1}`,
          })),
        );
      }
      if (url.startsWith("https://api.stripe.com/")) {
        const count = mode === "truncated" ? 10 : 6;
        return Response.json({
          data: Array.from({ length: count }, (_, idx) => ({
            amount: (idx + 1) * 1000,
            currency: "gbp",
            status: "succeeded",
          })),
        });
      }
      if (url.startsWith("https://api.linear.app/")) {
        const count = mode === "truncated" ? 11 : 8;
        return Response.json({
          data: {
            issues: {
              nodes: Array.from({ length: count }, (_, idx) => ({
                identifier: `ENG-${idx + 1}`,
                state: { name: "In Progress" },
                title: `Linear Task ${idx + 1}`,
              })),
            },
          },
        });
      }
      if (url.startsWith("https://graph.microsoft.com/v1.0/me/messages")) {
        const count = mode === "truncated" ? 9 : 6;
        return Response.json({
          value: Array.from({ length: count }, (_, idx) => ({
            from: { emailAddress: { address: `sender${idx + 1}@example.com` } },
            subject: `Email ${idx + 1}`,
          })),
        });
      }
      if (url.startsWith("https://graph.microsoft.com/v1.0/me/calendarView")) {
        const count = mode === "truncated" ? 10 : 8;
        return Response.json({
          value: Array.from({ length: count }, (_, idx) => ({
            start: {
              dateTime: `2026-12-29T${String(9 + idx).padStart(2, "0")}:00:00Z`,
            },
            subject: `Event ${idx + 1}`,
          })),
        });
      }
      if (url.startsWith("https://api.notion.com/")) {
        const count = mode === "truncated" ? 8 : 6;
        return Response.json({
          results: Array.from({ length: count }, (_, idx) => ({
            id: `page_${idx + 1}`,
            properties: {
              Name: {
                title: [{ plain_text: `Notion Doc ${idx + 1}` }],
              },
            },
          })),
        });
      }
      return Response.json({ ok: true });
    },
    licencePublicKey: publicKey,
    now: () => nowMs,
    storage,
  });

  const headers = makeHeaders({
    deviceId: "11111111-1111-4111-8111-111111111111",
    nowMs,
    platform: "macos",
    privateKey,
    subscriptionId: "sub_trunc_test",
  });

  for (const [id, providerKind] of [
    ["github", "github"],
    ["stripe", "stripe"],
    ["linear", "linear"],
    ["microsoft_365", "microsoft_365"],
    ["notion", "notion"],
  ] as const) {
    assert.equal(
      (
        await handler.fetch(
          new Request(`https://sync.teyrin.app/v1/cloud-connectors/${id}`, {
            body: JSON.stringify({
              displayName: id,
              explicitOptIn: true,
              providerKind,
              secret: ["tok", id, "trunc"].join("_"),
            }),
            headers,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );
  }

  assert.equal(
    (
      await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/all-sources", {
          body: JSON.stringify({
            enabled: true,
            includeConnectorIds: [
              "github",
              "stripe",
              "linear",
              "microsoft_365",
              "notion",
            ],
            localHour: 8,
            localMinute: 0,
            scheduleKind: "daily",
            timezone: "UTC",
            title: "Full Digest",
          }),
          headers,
          method: "PUT",
        }),
      )
    ).status,
    200,
  );

  // 1. Truncated lists show exact omitted counts:
  //    GitHub 10->8 (- … and 2 more.)
  //    Stripe 10->6 (- … and 4 more.)
  //    Linear 11->8 (- … and 3 more.)
  //    M365 mail 9->6 (- … and 3 more.)
  //    M365 calendar 10->8 (- … and 2 more.)
  //    Notion 8->6 (- … and 2 more.)
  const truncRun = (await (
    await handler.fetch(
      new Request(
        "https://sync.teyrin.app/v1/cloud-briefings/all-sources/run-now",
        { headers, method: "POST" },
      ),
    )
  ).json()) as { readonly run: { readonly contentMarkdown: string } };
  const md = truncRun.run.contentMarkdown;
  assert.match(md, /GH Issue 8[\s\S]*?- … and 2 more\./u);
  assert.match(md, /GBP 60\.00 \(succeeded\)\n- … and 4 more\./u);
  assert.match(md, /ENG-8[\s\S]*?- … and 3 more\./u);
  assert.match(md, /Email 6[\s\S]*?- … and 3 more\./u);
  assert.match(md, /Event 8[\s\S]*?- … and 2 more\./u);
  assert.match(md, /Notion Doc 6[\s\S]*?- … and 2 more\./u);

  // 2. Exact-fit lists MUST NOT append "and N more":
  mode = "exact";
  const exactRun = (await (
    await handler.fetch(
      new Request(
        "https://sync.teyrin.app/v1/cloud-briefings/all-sources/run-now",
        { headers, method: "POST" },
      ),
    )
  ).json()) as { readonly run: { readonly contentMarkdown: string } };
  assert.doesNotMatch(exactRun.run.contentMarkdown, /and \d+ more/u);
});
