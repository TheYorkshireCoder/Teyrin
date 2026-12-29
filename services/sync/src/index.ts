import { randomUUID, type KeyObject } from "node:crypto";

import type {
  EncryptedSyncEnvelopeV1,
  SyncSnapshotKindV1,
} from "@teyrin/cloud-sync";
import { PLANS, verifyLicence, type LicenceV1 } from "@teyrin/licensing";

import {
  runDueCloudAutomations,
  type CloudAutomationExecutorV1,
  type PushWakeupSenderV1,
} from "./cloud-automations.js";
import type { SyncStorageAdapterV1 } from "./store.js";

export * from "./cloud-automations.js";
export * from "./d1-store.js";
export * from "./store.js";

const DAY_MS = 24 * 60 * 60 * 1_000;
const LAPSED_ACCOUNT_RETENTION_DAYS = 30;
const MAX_ENVELOPES_PER_PUSH = 50;
const MAX_ENVELOPE_BYTES = 262_144;
const MAX_REQUEST_BYTES = 1_048_576;
const MAX_SNAPSHOT_CHUNK_REQUEST_BYTES = 2 * 1_048_576;
const MAX_SNAPSHOT_REQUEST_BYTES = 8 * 1_048_576;
const MAX_PULL_LIMIT = 200;
const MAX_NAMESPACES_PER_SUBSCRIPTION = 16;
const MAX_TOTAL_BYTES_PER_SUBSCRIPTION = 250 * 1_048_576;
const MOBILE_DEVICES_PER_SEAT = 2;

function isMobilePlatform(platform: string): boolean {
  const normalized = platform.trim().toLowerCase();
  return normalized === "android" || normalized === "ios";
}

export interface SyncSnapshotPolicyV1 {
  readonly dailyAutoLimit: number;
  readonly manualLimit: number;
  readonly maxTotalSnapshots: number;
  readonly monthlyAutoLimit: number;
  readonly retentionDays: number;
}

export function snapshotPolicyForPlan(
  plan: LicenceV1["plan"],
): SyncSnapshotPolicyV1 {
  if (plan === "pro" || plan === "business") {
    // 30 daily + 12 monthly anchors (up to 42 auto) + 10 manual + staging headroom
    // so replacement snapshots always commit & verify before any older copy is pruned.
    return {
      dailyAutoLimit: 30,
      manualLimit: 10,
      maxTotalSnapshots: 56,
      monthlyAutoLimit: 12,
      retentionDays: 365,
    };
  }
  // 30 daily auto + 5 manual + staging headroom for commit-before-prune.
  return {
    dailyAutoLimit: 30,
    manualLimit: 5,
    maxTotalSnapshots: 38,
    monthlyAutoLimit: 0,
    retentionDays: 30,
  };
}

async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly response: Response }
> {
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return {
      ok: false,
      response: jsonResponse({ error: "payload_too_large" }, 413),
    };
  }
  const reader = request.body?.getReader();
  if (!reader) {
    return {
      ok: false,
      response: jsonResponse({ error: "invalid_json" }, 400),
    };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return {
        ok: false,
        response: jsonResponse({ error: "payload_too_large" }, 413),
      };
    }
    chunks.push(value);
  }
  try {
    return {
      ok: true,
      value: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ error: "invalid_json" }, 400),
    };
  }
}

export interface SyncHandlerOptionsV1 {
  readonly executeCloudAutomation?: CloudAutomationExecutorV1;
  readonly licencePublicKey: KeyObject;
  readonly now?: () => number;
  readonly sendPush?: PushWakeupSenderV1;
  readonly storage: SyncStorageAdapterV1;
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, {
    headers: { "Cache-Control": "no-store" },
    status,
  });
}

function isValidEnvelope(value: unknown): value is EncryptedSyncEnvelopeV1 {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    r["schemaVersion"] === 1 &&
    typeof r["id"] === "string" &&
    typeof r["kind"] === "string" &&
    typeof r["namespaceId"] === "string" &&
    typeof r["ivBase64"] === "string" &&
    typeof r["ciphertextBase64"] === "string" &&
    typeof r["tagBase64"] === "string" &&
    typeof r["revision"] === "number" &&
    typeof r["updatedAt"] === "string"
  );
}

function parseRequestedSnapshotKind(
  value: unknown,
): SyncSnapshotKindV1 | undefined {
  return value === "automatic" || value === "manual" ? value : undefined;
}

export function createSyncHandler(options: SyncHandlerOptionsV1) {
  const now = options.now ?? Date.now;

  async function authenticate(
    request: Request,
    authOptions?: { readonly allowExpired?: boolean },
  ): Promise<
    | { readonly licence: LicenceV1; readonly ok: true }
    | { readonly ok: false; readonly response: Response }
  > {
    const auth = request.headers.get("Authorization") ?? "";
    const match = /^Bearer\s+(\S+)$/u.exec(auth.trim());
    if (!match?.[1]) {
      return {
        ok: false,
        response: jsonResponse({ error: "licence_required" }, 401),
      };
    }
    const licence = verifyLicence(match[1], options.licencePublicKey);
    if (!licence) {
      return {
        ok: false,
        response: jsonResponse({ error: "invalid_licence" }, 401),
      };
    }
    if (!authOptions?.allowExpired && licence.expiresAt <= now()) {
      return {
        ok: false,
        response: jsonResponse({ error: "licence_expired" }, 401),
      };
    }
    if (
      await options.storage.isDeviceRevoked(
        licence.subscriptionId,
        licence.deviceId,
      )
    ) {
      return {
        ok: false,
        response: jsonResponse({ error: "device_revoked" }, 403),
      };
    }
    if (authOptions?.allowExpired) {
      return { licence, ok: true };
    }
    const maxComputers = PLANS[licence.plan].computersPerSeat * licence.seats;
    const maxMobileDevices = MOBILE_DEVICES_PER_SEAT * licence.seats;
    const deviceName =
      request.headers.get("X-Teyrin-Device-Name")?.trim().slice(0, 80) ||
      "Teyrin Device";
    const platform =
      request.headers.get("X-Teyrin-Platform")?.trim().slice(0, 24) ||
      "unknown";
    const existingDevices = await options.storage.listDevices(
      licence.subscriptionId,
    );
    const alreadyRegistered = existingDevices.some(
      (d) => d.deviceId === licence.deviceId && !d.revoked,
    );
    const mobile = isMobilePlatform(platform);
    const activeSameClassCount = existingDevices.filter(
      (d) => !d.revoked && isMobilePlatform(d.platform) === mobile,
    ).length;
    const maxForClass = mobile ? maxMobileDevices : maxComputers;
    if (!alreadyRegistered && activeSameClassCount >= maxForClass) {
      return {
        ok: false,
        response: jsonResponse(
          {
            deviceKind: mobile ? "mobile" : "computer",
            error: "device_limit_reached",
            maxDevices: maxForClass,
          },
          403,
        ),
      };
    }
    const nowIso = new Date(now()).toISOString();
    await options.storage.upsertDevice({
      deviceId: licence.deviceId,
      deviceName,
      nowIso,
      platform,
      subscriptionId: licence.subscriptionId,
    });
    await options.storage.recordSubscriptionActivity({
      nowIso,
      paidThroughIso: new Date(licence.paidThrough).toISOString(),
      subscriptionId: licence.subscriptionId,
    });
    return { licence, ok: true };
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/health") {
        return jsonResponse({ ok: true, service: "teyrin-sync" });
      }
      // Allow customers to delete all their online synced data even after a plan ends.
      const isDeleteAllData =
        request.method === "DELETE" && url.pathname === "/v1/sync/data";
      const auth = await authenticate(request, {
        allowExpired: isDeleteAllData,
      });
      if (!auth.ok) return auth.response;
      const { licence } = auth;

      if (request.method === "POST" && url.pathname === "/v1/sync/push") {
        const parsed = await readBoundedJson(request, MAX_REQUEST_BYTES);
        if (!parsed.ok) return parsed.response;
        const body = parsed.value as {
          readonly envelopes?: unknown[];
          readonly namespaceId?: string;
        };
        const namespaceId = body.namespaceId?.trim() ?? "";
        if (!/^[a-f0-9]{16,64}$/u.test(namespaceId)) {
          return jsonResponse({ error: "invalid_namespace" }, 400);
        }
        if (
          !Array.isArray(body.envelopes) ||
          body.envelopes.length > MAX_ENVELOPES_PER_PUSH
        ) {
          return jsonResponse({ error: "invalid_envelopes" }, 400);
        }
        let incomingBytes = 0;
        const validated: EncryptedSyncEnvelopeV1[] = [];
        for (const env of body.envelopes) {
          if (!isValidEnvelope(env) || env.namespaceId !== namespaceId) {
            return jsonResponse({ error: "invalid_envelopes" }, 400);
          }
          const envBytes = Buffer.byteLength(JSON.stringify(env), "utf8");
          if (envBytes > MAX_ENVELOPE_BYTES) {
            return jsonResponse({ error: "envelope_too_large" }, 413);
          }
          incomingBytes += envBytes;
          validated.push(env);
        }
        if (options.storage.getSubscriptionStorageUsage) {
          const usage = await options.storage.getSubscriptionStorageUsage(
            licence.subscriptionId,
          );
          if (
            !usage.namespaces.includes(namespaceId) &&
            usage.namespaces.length >= MAX_NAMESPACES_PER_SUBSCRIPTION
          ) {
            return jsonResponse({ error: "namespace_limit_reached" }, 409);
          }
          if (
            usage.totalBytes + incomingBytes >
            MAX_TOTAL_BYTES_PER_SUBSCRIPTION
          ) {
            return jsonResponse({ error: "storage_quota_exceeded" }, 413);
          }
        }
        const saved = await options.storage.appendEnvelopes({
          deviceId: licence.deviceId,
          envelopes: validated,
          namespaceId,
          subscriptionId: licence.subscriptionId,
        });
        return jsonResponse(saved);
      }

      if (request.method === "GET" && url.pathname === "/v1/sync/pull") {
        const namespaceId = url.searchParams.get("namespaceId")?.trim() ?? "";
        if (!/^[a-f0-9]{16,64}$/u.test(namespaceId)) {
          return jsonResponse({ error: "invalid_namespace" }, 400);
        }
        const cursor = Math.max(
          0,
          Number.parseInt(url.searchParams.get("cursor") ?? "0", 10) || 0,
        );
        const limit = Math.min(
          MAX_PULL_LIMIT,
          Math.max(
            1,
            Number.parseInt(url.searchParams.get("limit") ?? "100", 10) || 100,
          ),
        );
        const pulled = await options.storage.pullEnvelopes({
          cursor,
          limit,
          namespaceId,
          subscriptionId: licence.subscriptionId,
        });
        return jsonResponse(pulled);
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/sync/snapshots/start"
      ) {
        const parsed = await readBoundedJson(request, 16_384);
        if (!parsed.ok) return parsed.response;
        const body = parsed.value as {
          readonly kind?: unknown;
          readonly label?: string;
          readonly namespaceId?: string;
        };
        const namespaceId = body.namespaceId?.trim() ?? "";
        const label = body.label?.trim().slice(0, 100) || "Backup snapshot";
        const kind = parseRequestedSnapshotKind(body.kind);
        if (!/^[a-f0-9]{16,64}$/u.test(namespaceId)) {
          return jsonResponse({ error: "invalid_snapshot" }, 400);
        }
        const policy = snapshotPolicyForPlan(licence.plan);
        const existingSnaps = await options.storage.listSnapshots(
          licence.subscriptionId,
          namespaceId,
          now(),
        );
        if (existingSnaps.length >= policy.maxTotalSnapshots) {
          return jsonResponse({ error: "snapshot_limit_reached", policy }, 409);
        }
        const nowMs = now();
        const retentionDays = policy.retentionDays;
        const started = await options.storage.startChunkedSnapshot({
          createdAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + retentionDays * DAY_MS).toISOString(),
          ...(kind ? { kind } : {}),
          label,
          namespaceId,
          snapshotId: `snap_${randomUUID()}`,
          subscriptionId: licence.subscriptionId,
        });
        return jsonResponse(started, 201);
      }

      const snapChunkMatch = /^\/v1\/sync\/snapshots\/([^/]+)\/chunk$/u.exec(
        url.pathname,
      );
      if (request.method === "POST" && snapChunkMatch?.[1]) {
        const parsed = await readBoundedJson(
          request,
          MAX_SNAPSHOT_CHUNK_REQUEST_BYTES,
        );
        if (!parsed.ok) return parsed.response;
        const body = parsed.value as {
          readonly chunkIndex?: unknown;
          readonly envelopes?: unknown[];
          readonly namespaceId?: string;
        };
        const namespaceId = body.namespaceId?.trim() ?? "";
        const chunkIndex = body.chunkIndex;
        if (
          !/^[a-f0-9]{16,64}$/u.test(namespaceId) ||
          typeof chunkIndex !== "number" ||
          !Number.isSafeInteger(chunkIndex) ||
          chunkIndex < 0 ||
          chunkIndex > 10_000 ||
          !Array.isArray(body.envelopes)
        ) {
          return jsonResponse({ error: "invalid_snapshot" }, 400);
        }
        let snapshotBytes = 0;
        const validated: EncryptedSyncEnvelopeV1[] = [];
        for (const env of body.envelopes) {
          if (
            !isValidEnvelope(env) ||
            env.namespaceId !== namespaceId ||
            env.kind === "provider_key_vault"
          ) {
            return jsonResponse({ error: "invalid_snapshot" }, 400);
          }
          const envBytes = Buffer.byteLength(JSON.stringify(env), "utf8");
          if (envBytes > MAX_ENVELOPE_BYTES) {
            return jsonResponse({ error: "envelope_too_large" }, 413);
          }
          snapshotBytes += envBytes;
          validated.push(env);
        }
        if (options.storage.getSubscriptionStorageUsage) {
          const usage = await options.storage.getSubscriptionStorageUsage(
            licence.subscriptionId,
          );
          if (
            !usage.namespaces.includes(namespaceId) &&
            usage.namespaces.length >= MAX_NAMESPACES_PER_SUBSCRIPTION
          ) {
            return jsonResponse({ error: "namespace_limit_reached" }, 409);
          }
          if (
            usage.totalBytes + snapshotBytes >
            MAX_TOTAL_BYTES_PER_SUBSCRIPTION
          ) {
            return jsonResponse({ error: "storage_quota_exceeded" }, 413);
          }
        }
        const appended = await options.storage.appendSnapshotChunk({
          chunkIndex,
          envelopes: validated,
          namespaceId,
          snapshotId: snapChunkMatch[1],
          subscriptionId: licence.subscriptionId,
        });
        if (!appended) {
          return jsonResponse({ error: "snapshot_not_found" }, 404);
        }
        return jsonResponse({
          accepted: validated.length,
          chunkIndex,
          ok: true,
        });
      }

      const snapCommitMatch = /^\/v1\/sync\/snapshots\/([^/]+)\/commit$/u.exec(
        url.pathname,
      );
      if (request.method === "POST" && snapCommitMatch?.[1]) {
        const parsed = await readBoundedJson(request, 16_384);
        if (!parsed.ok) return parsed.response;
        const body = parsed.value as {
          readonly namespaceId?: string;
          readonly recordCount?: unknown;
        };
        const namespaceId = body.namespaceId?.trim() ?? "";
        const recordCount =
          typeof body.recordCount === "number" &&
          Number.isSafeInteger(body.recordCount) &&
          body.recordCount >= 0
            ? body.recordCount
            : 0;
        if (!/^[a-f0-9]{16,64}$/u.test(namespaceId)) {
          return jsonResponse({ error: "invalid_snapshot" }, 400);
        }
        const summary = await options.storage.commitChunkedSnapshot({
          namespaceId,
          recordCount,
          snapshotId: snapCommitMatch[1],
          subscriptionId: licence.subscriptionId,
        });
        if (!summary) {
          return jsonResponse({ error: "snapshot_not_found" }, 404);
        }
        return jsonResponse(summary, 201);
      }

      if (request.method === "POST" && url.pathname === "/v1/sync/snapshots") {
        const parsed = await readBoundedJson(
          request,
          MAX_SNAPSHOT_REQUEST_BYTES,
        );
        if (!parsed.ok) return parsed.response;
        const body = parsed.value as {
          readonly envelopes?: unknown[];
          readonly kind?: unknown;
          readonly label?: string;
          readonly namespaceId?: string;
          readonly recordCount?: unknown;
        };
        const namespaceId = body.namespaceId?.trim() ?? "";
        const label = body.label?.trim().slice(0, 100) || "Backup snapshot";
        const kind = parseRequestedSnapshotKind(body.kind);
        if (
          !/^[a-f0-9]{16,64}$/u.test(namespaceId) ||
          !Array.isArray(body.envelopes)
        ) {
          return jsonResponse({ error: "invalid_snapshot" }, 400);
        }
        const policy = snapshotPolicyForPlan(licence.plan);
        const existingSnaps = await options.storage.listSnapshots(
          licence.subscriptionId,
          namespaceId,
          now(),
        );
        if (existingSnaps.length >= policy.maxTotalSnapshots) {
          return jsonResponse({ error: "snapshot_limit_reached", policy }, 409);
        }
        let snapshotBytes = 0;
        const validated: EncryptedSyncEnvelopeV1[] = [];
        for (const env of body.envelopes) {
          if (
            !isValidEnvelope(env) ||
            env.namespaceId !== namespaceId ||
            env.kind === "provider_key_vault"
          ) {
            return jsonResponse({ error: "invalid_snapshot" }, 400);
          }
          const envBytes = Buffer.byteLength(JSON.stringify(env), "utf8");
          if (envBytes > MAX_ENVELOPE_BYTES) {
            return jsonResponse({ error: "envelope_too_large" }, 413);
          }
          snapshotBytes += envBytes;
          validated.push(env);
        }
        if (options.storage.getSubscriptionStorageUsage) {
          const usage = await options.storage.getSubscriptionStorageUsage(
            licence.subscriptionId,
          );
          if (
            !usage.namespaces.includes(namespaceId) &&
            usage.namespaces.length >= MAX_NAMESPACES_PER_SUBSCRIPTION
          ) {
            return jsonResponse({ error: "namespace_limit_reached" }, 409);
          }
          if (
            usage.totalBytes + snapshotBytes >
            MAX_TOTAL_BYTES_PER_SUBSCRIPTION
          ) {
            return jsonResponse({ error: "storage_quota_exceeded" }, 413);
          }
        }
        const nowMs = now();
        const retentionDays = policy.retentionDays;
        const recordCount =
          typeof body.recordCount === "number" &&
          Number.isSafeInteger(body.recordCount) &&
          body.recordCount >= 0
            ? body.recordCount
            : validated.length;
        const summary = await options.storage.saveSnapshot({
          createdAt: new Date(nowMs).toISOString(),
          envelopes: validated,
          expiresAt: new Date(nowMs + retentionDays * DAY_MS).toISOString(),
          ...(kind ? { kind } : {}),
          label,
          namespaceId,
          recordCount,
          snapshotId: `snap_${randomUUID()}`,
          subscriptionId: licence.subscriptionId,
        });
        return jsonResponse(summary, 201);
      }

      if (request.method === "GET" && url.pathname === "/v1/sync/snapshots") {
        const namespaceId = url.searchParams.get("namespaceId")?.trim() ?? "";
        if (!/^[a-f0-9]{16,64}$/u.test(namespaceId)) {
          return jsonResponse({ error: "invalid_namespace" }, 400);
        }
        const snapshots = await options.storage.listSnapshots(
          licence.subscriptionId,
          namespaceId,
          now(),
        );
        return jsonResponse({
          policy: snapshotPolicyForPlan(licence.plan),
          snapshots,
        });
      }

      const snapMatch = /^\/v1\/sync\/snapshots\/([^/]+)$/u.exec(url.pathname);
      if (request.method === "GET" && snapMatch?.[1]) {
        const namespaceId = url.searchParams.get("namespaceId")?.trim() ?? "";
        if (url.searchParams.has("chunkIndex")) {
          const chunkIndex = Math.max(
            0,
            Number.parseInt(url.searchParams.get("chunkIndex") ?? "0", 10) || 0,
          );
          const chunk = await options.storage.getSnapshotChunk(
            licence.subscriptionId,
            namespaceId,
            snapMatch[1],
            chunkIndex,
            now(),
          );
          if (!chunk) {
            return jsonResponse({ error: "snapshot_not_found" }, 404);
          }
          return jsonResponse(chunk);
        }
        const envelopes = await options.storage.getSnapshot(
          licence.subscriptionId,
          namespaceId,
          snapMatch[1],
          now(),
        );
        if (!envelopes) {
          return jsonResponse({ error: "snapshot_not_found" }, 404);
        }
        return jsonResponse({ envelopes });
      }

      if (request.method === "DELETE" && snapMatch?.[1]) {
        const namespaceId = url.searchParams.get("namespaceId")?.trim() ?? "";
        if (!/^[a-f0-9]{16,64}$/u.test(namespaceId)) {
          return jsonResponse({ error: "invalid_namespace" }, 400);
        }
        const deleted = await options.storage.deleteSnapshot(
          licence.subscriptionId,
          namespaceId,
          snapMatch[1],
        );
        if (!deleted) {
          return jsonResponse({ error: "snapshot_not_found" }, 404);
        }
        return jsonResponse({ deleted: true, ok: true });
      }

      if (request.method === "GET" && url.pathname === "/v1/sync/devices") {
        const devices = await options.storage.listDevices(
          licence.subscriptionId,
        );
        return jsonResponse({ devices });
      }

      if (request.method === "DELETE" && url.pathname === "/v1/sync/data") {
        await options.storage.deleteAllSubscriptionData(licence.subscriptionId);
        return jsonResponse({ deleted: true, ok: true });
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/sync/devices/revoke"
      ) {
        const parsed = await readBoundedJson(request, 16_384);
        if (!parsed.ok) return parsed.response;
        const body = parsed.value as { readonly deviceId?: string };
        const targetId = body.deviceId?.trim() ?? "";
        if (!targetId) {
          return jsonResponse({ error: "device_id_required" }, 400);
        }
        await options.storage.revokeDevice(licence.subscriptionId, targetId);
        return jsonResponse({ ok: true, revokedDeviceId: targetId });
      }

      // Cloud automations stay disabled until end-to-end encrypted execution ships.
      if (
        url.pathname === "/v1/automations" ||
        url.pathname.startsWith("/v1/automations/")
      ) {
        return jsonResponse({ error: "cloud_automations_not_available" }, 501);
      }

      return jsonResponse({ error: "not_found" }, 404);
    },

    async runScheduled() {
      const nowMs = now();
      await options.storage.purgeExpiredSnapshots(
        new Date(nowMs).toISOString(),
      );
      await options.storage.purgeLapsedSubscriptions(
        new Date(nowMs - LAPSED_ACCOUNT_RETENTION_DAYS * DAY_MS).toISOString(),
      );
      if (!options.executeCloudAutomation) return [];
      return runDueCloudAutomations({
        execute: options.executeCloudAutomation,
        now,
        ...(options.sendPush ? { sendPush: options.sendPush } : {}),
        storage: options.storage,
      });
    },
  };
}
