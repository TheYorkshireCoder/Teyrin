import {
  createHash,
  randomBytes,
  randomUUID,
  type KeyObject,
} from "node:crypto";

import {
  ALLOWED_SYNC_RECORD_KINDS,
  type EncryptedSyncEnvelopeV1,
  type SyncRecordKindV1,
  type SyncSnapshotKindV1,
} from "@teyrin/cloud-sync";
import { PLANS, verifyLicence, type LicenceV1 } from "@teyrin/licensing";

import {
  createApnsSender,
  type ApnsConfigV1,
  type ApnsSenderV1,
} from "./apns.js";
import {
  runDueCloudAutomations,
  type CloudAutomationExecutorV1,
  type PushWakeupSenderV1,
} from "./cloud-automations.js";
import {
  ENCRYPTED_BRIEFING_PLACEHOLDER_TITLE,
  MAX_CLOUD_BRIEFINGS_PER_SUBSCRIPTION,
  checkBriefingSubscriptionEntitlement,
  computeNextBriefingRunIso,
  decryptBriefingConfig,
  decryptBriefingRunPayload,
  encryptBriefingConfig,
  encryptBriefingRunContent,
  executeCloudBriefing,
  isLikelyGoogleWorkspaceConnectorId,
  isValidBriefingId,
  resolveStoredBriefingMetadata,
  runDueCloudBriefings,
  toPublicCloudBriefingView,
  validateCloudBriefingInput,
  type CloudBriefingSummarizerV1,
  type PublicCloudBriefingRunV1,
  type StoredCloudBriefingRunV1,
  type StoredCloudBriefingV1,
  type SubscriptionEntitlementCheckerV1,
} from "./cloud-briefings.js";
import {
  CLOUD_APPROVAL_TTL_MS,
  CONNECTOR_DEMOTE_TOKEN_TTL_MS,
  CloudConnectorExecutionError,
  CURATED_CLOUD_CONNECTOR_TOOLS,
  MAX_CLOUD_CONNECTORS_PER_SUBSCRIPTION,
  MAX_PENDING_APPROVALS_PER_SUBSCRIPTION,
  computeApprovalArgsDigest,
  containsHeaderBreak,
  decryptCloudApprovalPayload,
  decryptCloudConnectorSecret,
  decryptCloudConnectorSecretPayload,
  defaultSingleSeatOwnerId,
  digestsEqual,
  encryptCloudApprovalPayload,
  encryptCloudConnectorOAuthBundle,
  encryptCloudConnectorSecret,
  encryptedSecretHasRefreshToken,
  ensureFreshConnectorAccessToken,
  executeCloudConnectorTool,
  formatApprovalStorageSummary,
  hashDemoteCommitToken,
  isCloudConnectorToolReadOnly,
  isExportableOAuthSecret,
  isValidConnectorId,
  isValidProviderKind,
  parseOAuthBundleInput,
  resolveConnectorEndpointUrl,
  resolveLinearTeamId,
  testAndDiscoverCloudConnector,
  toPublicCloudConnectorApprovalView,
  toPublicCloudConnectorView,
  validateCloudConnectorEndpointUrl,
  validateCloudConnectorToolArgs,
  withDistributedConnectorRefreshLock,
  type StoredCloudConnectorApprovalV1,
  type StoredCloudConnectorV1,
} from "./cloud-connectors.js";
import {
  createFcmSender,
  parseFcmServiceAccountJson,
  type FcmSenderV1,
} from "./fcm.js";
import {
  MAX_PUSH_DEVICES_PER_SUBSCRIPTION,
  decryptPushToken,
  dispatchZeroContentPush,
  encryptPushToken,
  isValidPushDeviceId,
  toPublicPushDeviceView,
  validatePushDeviceUpsertInput,
  validatePushNotifyInput,
  type PushNotificationKindV1,
  type StoredPushDeviceV1,
} from "./push.js";
import type { SyncStorageAdapterV1 } from "./store.js";

export * from "./apns.js";
export * from "./cloud-automations.js";
export * from "./cloud-briefings.js";
export * from "./cloud-connectors.js";
export * from "./d1-store.js";
export * from "./fcm.js";
export * from "./push.js";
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
const VALID_OWNER_ID_HEADER_RE = /^[A-Za-z0-9._:-]{16,80}$/u;

function isMobilePlatform(platform: string): boolean {
  const normalized = platform.trim().toLowerCase();
  return normalized === "android" || normalized === "ios";
}

function isDesktopPlatform(platform: string): boolean {
  const normalized = platform.trim().toLowerCase();
  return (
    normalized === "macos" || normalized === "windows" || normalized === "linux"
  );
}

function resolveOwnerScope(
  request: Request,
  licence: LicenceV1,
):
  | { readonly ok: true; readonly ownerId: string }
  | { readonly ok: false; readonly response: Response } {
  const rawHeader = request.headers.get("X-Teyrin-Owner-Id")?.trim() ?? "";
  const isTeamPlan = licence.seats > 1 || licence.plan === "business";

  if (rawHeader) {
    if (!VALID_OWNER_ID_HEADER_RE.test(rawHeader)) {
      return {
        ok: false,
        response: jsonResponse(
          isTeamPlan
            ? {
                error: "owner_scope_required",
                message:
                  "A valid personal X-Teyrin-Owner-Id header (16-80 safe characters) is required on Team and multi-seat plans.",
              }
            : {
                error: "invalid_owner_id",
                message:
                  "X-Teyrin-Owner-Id must be 16-80 characters from [A-Za-z0-9._:-].",
              },
          isTeamPlan ? 403 : 400,
        ),
      };
    }
    const digest = createHash("sha256").update(rawHeader, "utf8").digest("hex");
    return { ok: true, ownerId: `owner:${digest}` };
  }

  if (isTeamPlan) {
    return {
      ok: false,
      response: jsonResponse(
        {
          error: "owner_scope_required",
          message:
            "A personal X-Teyrin-Owner-Id header is required on Team and multi-seat plans.",
        },
        403,
      ),
    };
  }

  return {
    ok: true,
    ownerId: defaultSingleSeatOwnerId(licence.subscriptionId),
  };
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

async function readOptionalBoundedJson(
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
    return { ok: true, value: {} };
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
  if (total === 0) {
    return { ok: true, value: {} };
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return { ok: true, value: {} };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ error: "invalid_json" }, 400),
    };
  }
}

function parseConversationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || containsHeaderBreak(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export interface SyncHandlerOptionsV1 {
  /** Optional APNs HTTP/2 configuration for iOS zero-content push alerts. */
  readonly apnsConfig?: ApnsConfigV1;
  /** Optional entitlement checker verifying active subscription status before scheduled/manual briefing runs. */
  readonly checkSubscriptionEntitlement?: SubscriptionEntitlementCheckerV1;
  /** Master key (min 32 chars) used to AES-256-GCM encrypt opt-in cloud connector secrets, push tokens, pending approvals, and briefing configs/runs. */
  readonly cloudConnectorMasterKey?: string;
  readonly executeCloudAutomation?: CloudAutomationExecutorV1;
  /** Optional Google service account JSON string for FCM HTTP v1 Android zero-content push alerts. */
  readonly fcmServiceAccountJson?: string;
  readonly fetcher?: typeof fetch;
  /**
   * Fail-closed gate for Google Workspace cloud connectors. Remains `false`
   * until Google CASA Tier 2 verification covers `sync.teyrin.app`.
   */
  readonly googleCloudConnectorsEnabled?: boolean;
  readonly licencePublicKey: KeyObject;
  /** Optional cap on due briefings drained per cron tick (default 200). */
  readonly maxBriefingsPerCronTick?: number;
  readonly now?: () => number;
  /** Optional separate fetch implementation for APNs/FCM push requests (falls back to `fetcher ?? fetch`). */
  readonly pushFetcher?: typeof fetch;
  readonly sendPush?: PushWakeupSenderV1;
  readonly storage: SyncStorageAdapterV1;
  /** Optional AI Chief of Staff summarizer hook for briefings with a Focus instruction. */
  readonly summarizeBriefing?: CloudBriefingSummarizerV1;
  /** Optional Cloudflare Workers `ctx.waitUntil` hook for non-blocking background push dispatch. */
  readonly waitUntil?: (work: Promise<unknown>) => void;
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
    r["id"].length > 0 &&
    typeof r["kind"] === "string" &&
    ALLOWED_SYNC_RECORD_KINDS.has(r["kind"] as SyncRecordKindV1) &&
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
  const refreshLocks = new Map<string, Promise<void>>();
  const pushFetcher = options.pushFetcher ?? options.fetcher ?? fetch;
  const apnsSender: ApnsSenderV1 | undefined =
    options.apnsConfig?.keyId?.trim() &&
    options.apnsConfig?.privateKeyPem?.trim() &&
    options.apnsConfig?.teamId?.trim()
      ? createApnsSender(options.apnsConfig, { fetcher: pushFetcher, now })
      : undefined;
  const parsedFcmAccount = options.fcmServiceAccountJson
    ? parseFcmServiceAccountJson(options.fcmServiceAccountJson)
    : undefined;
  const fcmSender: FcmSenderV1 | undefined = parsedFcmAccount
    ? createFcmSender(parsedFcmAccount, { fetcher: pushFetcher, now })
    : undefined;

  async function triggerBestEffortPush(input: {
    readonly kind: PushNotificationKindV1;
    readonly ownerId: string;
    readonly subscriptionId: string;
    readonly targetId?: string;
  }): Promise<void> {
    if (!apnsSender && !fcmSender) return;
    const work = dispatchZeroContentPush({
      ...(apnsSender ? { apnsSender } : {}),
      ...(fcmSender ? { fcmSender } : {}),
      kind: input.kind,
      ...(options.cloudConnectorMasterKey
        ? { masterKey: options.cloudConnectorMasterKey.trim() }
        : {}),
      nowMs: now(),
      ownerId: input.ownerId,
      storage: options.storage,
      subscriptionId: input.subscriptionId,
      ...(input.targetId ? { targetId: input.targetId } : {}),
    })
      .then(() => undefined)
      .catch(() => undefined);
    if (options.waitUntil) {
      options.waitUntil(work);
    } else {
      await work;
    }
  }

  async function authenticate(
    request: Request,
    authOptions?: {
      readonly allowExpired?: boolean;
      /** A quick look from a device already known here writes nothing. */
      readonly peek?: boolean;
    },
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
    if (authOptions?.peek && alreadyRegistered) return { licence, ok: true };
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
      // Asked every few seconds by a device in use, so it reads one row and
      // leaves the rest to the full pull that follows when there is news.
      const isPeek =
        request.method === "GET" &&
        url.pathname === "/v1/sync/pull" &&
        url.searchParams.get("peek") === "1";
      const auth = await authenticate(request, {
        allowExpired: isDeleteAllData,
        peek: isPeek,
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
          nowIso: new Date(now()).toISOString(),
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
        if (isPeek) {
          const latest = await options.storage.latestEnvelopeSeq(
            licence.subscriptionId,
            namespaceId,
          );
          return jsonResponse({
            envelopes: [],
            news: latest > cursor,
            nextCursor: cursor,
          });
        }
        const limit = Math.min(
          MAX_PULL_LIMIT,
          Math.max(
            1,
            Number.parseInt(url.searchParams.get("limit") ?? "100", 10) || 100,
          ),
        );
        const pulled = await options.storage.pullEnvelopes({
          cursor,
          deviceId: licence.deviceId,
          limit,
          namespaceId,
          nowIso: new Date(now()).toISOString(),
          subscriptionId: licence.subscriptionId,
        });
        return jsonResponse({
          envelopes: pulled.envelopes,
          nextCursor: pulled.nextCursor,
          otherDevicesPresent: pulled.otherDevicesPresent === true,
          vaultDeviceCount:
            typeof pulled.vaultDeviceCount === "number"
              ? pulled.vaultDeviceCount
              : 0,
        });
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
          deviceId: licence.deviceId,
          namespaceId,
          nowIso: new Date(now()).toISOString(),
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
          deviceId: licence.deviceId,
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
        const parsed = await readOptionalBoundedJson(request, 8_192);
        if (!parsed.ok) return parsed.response;
        const body =
          parsed.value &&
          typeof parsed.value === "object" &&
          !Array.isArray(parsed.value)
            ? (parsed.value as {
                readonly confirmTeamWideDelete?: unknown;
                readonly namespaceId?: unknown;
                readonly scope?: unknown;
              })
            : {};
        const queryNamespace = url.searchParams.get("namespaceId")?.trim();
        const bodyNamespace =
          typeof body.namespaceId === "string"
            ? body.namespaceId.trim()
            : undefined;
        const namespaceId = queryNamespace || bodyNamespace || undefined;
        if (namespaceId && !/^[a-f0-9]{16,64}$/u.test(namespaceId)) {
          return jsonResponse({ error: "invalid_namespace" }, 400);
        }
        const rawScope =
          (typeof body.scope === "string" ? body.scope.trim() : undefined) ??
          url.searchParams.get("scope")?.trim() ??
          undefined;
        if (rawScope && rawScope !== "member" && rawScope !== "team") {
          return jsonResponse({ error: "invalid_scope" }, 400);
        }
        const confirmTeamWideDelete = body.confirmTeamWideDelete === true;
        const isTeamPlan = licence.seats > 1 || licence.plan === "business";

        // Finding 3: On Team / multi-seat plans, default deletion is STRICTLY
        // scoped to the calling member's own ownerId + namespaceId, and never
        // touches colleagues' namespaces, devices, connectors, push devices, or
        // briefings. Team-wide deletion requires verified plan-owner authority
        // (not yet carried in member licences) and is therefore refused.
        if (isTeamPlan) {
          const ownerScope = resolveOwnerScope(request, licence);
          if (!ownerScope.ok) return ownerScope.response;
          if (rawScope === "team" || confirmTeamWideDelete) {
            return jsonResponse(
              {
                error: "team_owner_required",
                message:
                  "Team-wide deletion requires verified plan-owner authority and cannot be invoked from a member device. Omit scope='team' to delete only your own cloud data.",
              },
              403,
            );
          }
          if (!options.storage.deleteMemberSyncData) {
            return jsonResponse({ error: "member_delete_unavailable" }, 501);
          }
          await options.storage.deleteMemberSyncData({
            ...(namespaceId ? { namespaceId } : {}),
            ownerId: ownerScope.ownerId,
            subscriptionId: licence.subscriptionId,
          });
          return jsonResponse({
            deleted: true,
            namespaceDeleted: Boolean(namespaceId),
            ...(namespaceId ? { namespaceId } : {}),
            ok: true,
            scope: "member",
          });
        }

        if (rawScope === "member") {
          const ownerScope = resolveOwnerScope(request, licence);
          if (!ownerScope.ok) return ownerScope.response;
          if (!options.storage.deleteMemberSyncData) {
            return jsonResponse({ error: "member_delete_unavailable" }, 501);
          }
          await options.storage.deleteMemberSyncData({
            ...(namespaceId ? { namespaceId } : {}),
            ownerId: ownerScope.ownerId,
            subscriptionId: licence.subscriptionId,
          });
          return jsonResponse({
            deleted: true,
            namespaceDeleted: Boolean(namespaceId),
            ...(namespaceId ? { namespaceId } : {}),
            ok: true,
            scope: "member",
          });
        }

        await options.storage.deleteAllSubscriptionData(licence.subscriptionId);
        return jsonResponse({
          deleted: true,
          ok: true,
          scope: "subscription",
        });
      }

      // Finding 2: Atomic owner-ID migration re-encrypting every AES-256-GCM
      // blob whose AAD includes ownerId before switching owner rows.
      if (
        request.method === "POST" &&
        url.pathname === "/v1/cloud-owner/migrate"
      ) {
        const ownerScope = resolveOwnerScope(request, licence);
        if (!ownerScope.ok) return ownerScope.response;
        const fromOwnerId = ownerScope.ownerId;

        const parsed = await readBoundedJson(request, 8_192);
        if (!parsed.ok) return parsed.response;
        const body =
          parsed.value &&
          typeof parsed.value === "object" &&
          !Array.isArray(parsed.value)
            ? (parsed.value as { readonly targetOwnerId?: unknown })
            : {};
        const rawTarget =
          typeof body.targetOwnerId === "string"
            ? body.targetOwnerId.trim()
            : "";
        if (!rawTarget || !VALID_OWNER_ID_HEADER_RE.test(rawTarget)) {
          return jsonResponse(
            {
              error: "invalid_target_owner_id",
              message:
                "targetOwnerId must be 16-80 characters from [A-Za-z0-9._:-].",
            },
            400,
          );
        }
        const targetDigest = createHash("sha256")
          .update(rawTarget, "utf8")
          .digest("hex");
        const toOwnerId = `owner:${targetDigest}`;

        if (fromOwnerId === toOwnerId) {
          return jsonResponse({
            migrated: {
              approvals: 0,
              briefingRuns: 0,
              briefings: 0,
              connectors: 0,
              pushDevices: 0,
            },
            ok: true,
          });
        }

        if (
          !options.storage.getOwnerScopeSnapshot ||
          !options.storage.commitOwnerScopeMigration
        ) {
          return jsonResponse(
            { error: "cloud_owner_migration_unavailable" },
            501,
          );
        }

        const migrationMasterKey = options.cloudConnectorMasterKey?.trim();
        const initialSnapshot = await options.storage.getOwnerScopeSnapshot(
          licence.subscriptionId,
          fromOwnerId,
        );
        const connectorIdsToLock = [
          ...new Set(initialSnapshot.connectors.map((c) => c.connectorId)),
        ].sort();

        const runUnderAllConnectorLocks = async <T>(
          connectorIds: readonly string[],
          work: () => Promise<T>,
        ): Promise<T> => {
          if (connectorIds.length === 0) return work();
          const [head, ...rest] = connectorIds;
          return withDistributedConnectorRefreshLock<T>({
            connectorId: head!,
            now,
            onWaitPoll: async () => {
              const stillThere = await options.storage.getCloudConnector?.(
                licence.subscriptionId,
                head!,
                fromOwnerId,
              );
              if (!stillThere) {
                return {
                  done: true,
                  value: await runUnderAllConnectorLocks(rest, work),
                };
              }
              return { done: false };
            },
            ownerId: fromOwnerId,
            refreshLocks,
            storage: options.storage,
            subscriptionId: licence.subscriptionId,
            work: () => runUnderAllConnectorLocks(rest, work),
          });
        };

        try {
          return await runUnderAllConnectorLocks(
            connectorIdsToLock,
            async () => {
              const snapshot = await options.storage.getOwnerScopeSnapshot!(
                licence.subscriptionId,
                fromOwnerId,
              );
              const needsMasterKey =
                snapshot.connectors.some((c) =>
                  Boolean(c.encryptedSecretJson),
                ) ||
                snapshot.approvals.some(
                  (a) =>
                    (a.argsJson !== "{}" && a.argsJson.trim() !== "") ||
                    Boolean(a.resultJson && a.resultJson !== "{}"),
                ) ||
                snapshot.briefings.some((b) =>
                  Boolean(b.encryptedConfigJson),
                ) ||
                snapshot.briefingRuns.length > 0 ||
                snapshot.pushDevices.length > 0;

              if (
                needsMasterKey &&
                (!migrationMasterKey || migrationMasterKey.length < 32)
              ) {
                return jsonResponse(
                  { error: "cloud_connectors_unconfigured" },
                  503,
                );
              }

              const migratedConnectors: StoredCloudConnectorV1[] = [];
              for (const conn of snapshot.connectors) {
                let reencryptedSecret: string | undefined;
                if (conn.encryptedSecretJson) {
                  const plaintext = decryptCloudConnectorSecret({
                    connectorId: conn.connectorId,
                    encryptedSecretJson: conn.encryptedSecretJson,
                    masterKey: migrationMasterKey!,
                    ownerId: fromOwnerId,
                    subscriptionId: licence.subscriptionId,
                  });
                  reencryptedSecret = encryptCloudConnectorSecret({
                    connectorId: conn.connectorId,
                    hasRefreshToken: encryptedSecretHasRefreshToken(
                      conn.encryptedSecretJson,
                    ),
                    masterKey: migrationMasterKey!,
                    ownerId: toOwnerId,
                    secret: plaintext,
                    subscriptionId: licence.subscriptionId,
                  });
                }
                const { encryptedSecretJson: _oldSecret, ...connBase } = conn;
                void _oldSecret;
                migratedConnectors.push({
                  ...connBase,
                  ...(reencryptedSecret
                    ? { encryptedSecretJson: reencryptedSecret }
                    : {}),
                  ownerId: toOwnerId,
                });
              }

              const migratedApprovals: StoredCloudConnectorApprovalV1[] = [];
              for (const appr of snapshot.approvals) {
                let nextArgsJson = appr.argsJson;
                if (appr.argsJson && appr.argsJson !== "{}") {
                  const argsPayload = decryptCloudApprovalPayload<unknown>({
                    approvalId: appr.approvalId,
                    encryptedPayloadJson: appr.argsJson,
                    masterKey: migrationMasterKey!,
                    ownerId: fromOwnerId,
                    subscriptionId: licence.subscriptionId,
                  });
                  nextArgsJson = encryptCloudApprovalPayload({
                    approvalId: appr.approvalId,
                    masterKey: migrationMasterKey!,
                    ownerId: toOwnerId,
                    payload: argsPayload,
                    subscriptionId: licence.subscriptionId,
                  });
                }
                let nextResultJson = appr.resultJson;
                if (appr.resultJson && appr.resultJson !== "{}") {
                  const resPayload = decryptCloudApprovalPayload<unknown>({
                    approvalId: appr.approvalId,
                    encryptedPayloadJson: appr.resultJson,
                    masterKey: migrationMasterKey!,
                    ownerId: fromOwnerId,
                    subscriptionId: licence.subscriptionId,
                  });
                  nextResultJson = encryptCloudApprovalPayload({
                    approvalId: appr.approvalId,
                    masterKey: migrationMasterKey!,
                    ownerId: toOwnerId,
                    payload: resPayload,
                    subscriptionId: licence.subscriptionId,
                  });
                }
                const { resultJson: _oldResult, ...apprBase } = appr;
                void _oldResult;
                migratedApprovals.push({
                  ...apprBase,
                  argsJson: nextArgsJson,
                  ownerId: toOwnerId,
                  ...(nextResultJson !== undefined
                    ? { resultJson: nextResultJson }
                    : {}),
                });
              }

              const migratedBriefings: StoredCloudBriefingV1[] = [];
              for (const briefing of snapshot.briefings) {
                let nextEncryptedConfigJson = briefing.encryptedConfigJson;
                if (briefing.encryptedConfigJson) {
                  const decryptedConfig = await decryptBriefingConfig({
                    briefingId: briefing.id,
                    encryptedConfigJson: briefing.encryptedConfigJson,
                    masterKey: migrationMasterKey!,
                    ownerId: fromOwnerId,
                    subscriptionId: licence.subscriptionId,
                  });
                  nextEncryptedConfigJson = await encryptBriefingConfig({
                    briefingId: briefing.id,
                    masterKey: migrationMasterKey!,
                    ownerId: toOwnerId,
                    promptTemplate: decryptedConfig.promptTemplate,
                    subscriptionId: licence.subscriptionId,
                    title: decryptedConfig.title,
                    weatherLocation: decryptedConfig.weatherLocation,
                  });
                }
                migratedBriefings.push({
                  ...briefing,
                  claimOwner: null,
                  claimUntilMs: null,
                  encryptedConfigJson: nextEncryptedConfigJson,
                  ownerId: toOwnerId,
                });
              }

              const migratedBriefingRuns: StoredCloudBriefingRunV1[] = [];
              for (const run of snapshot.briefingRuns) {
                const decryptedRun = await decryptBriefingRunPayload({
                  encryptedContentJson: run.encryptedContentJson,
                  masterKey: migrationMasterKey!,
                  ownerId: fromOwnerId,
                  runId: run.id,
                  subscriptionId: licence.subscriptionId,
                });
                const nextEncryptedContent = await encryptBriefingRunContent({
                  contentMarkdown: decryptedRun.contentMarkdown,
                  masterKey: migrationMasterKey!,
                  ownerId: toOwnerId,
                  runId: run.id,
                  subscriptionId: licence.subscriptionId,
                  ...(decryptedRun.title ? { title: decryptedRun.title } : {}),
                });
                migratedBriefingRuns.push({
                  ...run,
                  encryptedContentJson: nextEncryptedContent,
                  ownerId: toOwnerId,
                });
              }

              const migratedPushDevices: StoredPushDeviceV1[] = [];
              for (const dev of snapshot.pushDevices) {
                const rawToken = await decryptPushToken({
                  deviceId: dev.deviceId,
                  encryptedPushTokenJson: dev.pushTokenEncrypted,
                  masterKey: migrationMasterKey!,
                  ownerId: fromOwnerId,
                  subscriptionId: licence.subscriptionId,
                });
                const nextEncryptedToken = await encryptPushToken({
                  deviceId: dev.deviceId,
                  masterKey: migrationMasterKey!,
                  ownerId: toOwnerId,
                  pushToken: rawToken,
                  subscriptionId: licence.subscriptionId,
                });
                migratedPushDevices.push({
                  ...dev,
                  ownerId: toOwnerId,
                  pushTokenEncrypted: nextEncryptedToken,
                });
              }

              await options.storage.commitOwnerScopeMigration!({
                approvals: migratedApprovals,
                briefingRuns: migratedBriefingRuns,
                briefings: migratedBriefings,
                connectors: migratedConnectors,
                fromOwnerId,
                pushDevices: migratedPushDevices,
                subscriptionId: licence.subscriptionId,
                toOwnerId,
              });

              return jsonResponse({
                migrated: {
                  approvals: migratedApprovals.length,
                  briefingRuns: migratedBriefingRuns.length,
                  briefings: migratedBriefings.length,
                  connectors: migratedConnectors.length,
                  pushDevices: migratedPushDevices.length,
                },
                ok: true,
              });
            },
          );
        } catch (error) {
          const status =
            error instanceof CloudConnectorExecutionError &&
            error.httpStatus !== undefined &&
            error.httpStatus >= 400
              ? error.httpStatus
              : 500;
          return jsonResponse(
            {
              error: "owner_migration_failed",
              message:
                error instanceof Error
                  ? error.message.slice(0, 200)
                  : "Could not migrate cloud owner data right now.",
            },
            status,
          );
        }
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
        await options.storage
          .deletePushDevice?.(licence.subscriptionId, targetId)
          .catch(() => undefined);
        return jsonResponse({ ok: true, revokedDeviceId: targetId });
      }

      // Wave 2 Phase D: Zero-Content Push Notification Device Registry & Dispatch.
      if (
        url.pathname === "/v1/push/devices" ||
        url.pathname.startsWith("/v1/push/devices/") ||
        url.pathname === "/v1/push/notify"
      ) {
        const ownerScope = resolveOwnerScope(request, licence);
        if (!ownerScope.ok) return ownerScope.response;
        const { ownerId } = ownerScope;

        const pushMasterKey = options.cloudConnectorMasterKey?.trim();
        if (
          !options.storage.upsertPushDevice ||
          !options.storage.getPushDevice ||
          !options.storage.listPushDevices ||
          !options.storage.deletePushDevice
        ) {
          return jsonResponse({ error: "push_unavailable" }, 501);
        }

        if (request.method === "GET" && url.pathname === "/v1/push/devices") {
          const rows = await options.storage.listPushDevices(
            licence.subscriptionId,
            ownerId,
          );
          return jsonResponse({
            devices: rows.map(toPublicPushDeviceView),
          });
        }

        if (request.method === "POST" && url.pathname === "/v1/push/notify") {
          const parsed = await readBoundedJson(request, 8_192);
          if (!parsed.ok) return parsed.response;
          const validated = validatePushNotifyInput(parsed.value);
          if (!validated.ok) {
            return jsonResponse(
              { error: validated.error, message: validated.message },
              400,
            );
          }
          const summary = await dispatchZeroContentPush({
            ...(apnsSender ? { apnsSender } : {}),
            ...(fcmSender ? { fcmSender } : {}),
            kind: validated.kind,
            ...(pushMasterKey ? { masterKey: pushMasterKey } : {}),
            nowMs: now(),
            ownerId,
            storage: options.storage,
            subscriptionId: licence.subscriptionId,
            ...(validated.targetId ? { targetId: validated.targetId } : {}),
          });
          return jsonResponse({
            configured: summary.configured,
            failed: summary.failed,
            ok: true,
            sent: summary.sent,
            skippedQuietHours: summary.skippedQuietHours,
          });
        }

        const pushDeviceMatch = /^\/v1\/push\/devices\/([^/]+)$/u.exec(
          url.pathname,
        );
        if (pushDeviceMatch?.[1]) {
          let deviceId: string;
          try {
            deviceId = decodeURIComponent(pushDeviceMatch[1]).trim();
          } catch {
            return jsonResponse({ error: "invalid_device_id" }, 400);
          }
          if (!isValidPushDeviceId(deviceId)) {
            return jsonResponse({ error: "invalid_device_id" }, 400);
          }

          if (request.method === "PUT") {
            const parsed = await readBoundedJson(request, 16_384);
            if (!parsed.ok) return parsed.response;
            const existing = await options.storage.getPushDevice(
              licence.subscriptionId,
              deviceId,
              ownerId,
            );
            const validated = validatePushDeviceUpsertInput(parsed.value, {
              ...(existing ? { existing } : {}),
            });
            if (!validated.ok) {
              return jsonResponse(
                { error: validated.error, message: validated.message },
                400,
              );
            }
            if (!existing) {
              const allDevices = await options.storage.listPushDevices(
                licence.subscriptionId,
                ownerId,
              );
              if (allDevices.length >= MAX_PUSH_DEVICES_PER_SUBSCRIPTION) {
                return jsonResponse(
                  {
                    error: "limit_reached",
                    limit: MAX_PUSH_DEVICES_PER_SUBSCRIPTION,
                    resource: "push_devices",
                  },
                  409,
                );
              }
            }
            let pushTokenEncrypted: string;
            if (validated.value.pushToken !== undefined) {
              if (!pushMasterKey || pushMasterKey.length < 32) {
                return jsonResponse({ error: "push_unconfigured" }, 503);
              }
              pushTokenEncrypted = await encryptPushToken({
                deviceId,
                masterKey: pushMasterKey,
                ownerId,
                pushToken: validated.value.pushToken,
                subscriptionId: licence.subscriptionId,
              });
            } else {
              pushTokenEncrypted = existing!.pushTokenEncrypted;
            }
            const nowIso = new Date(now()).toISOString();
            const stored: StoredPushDeviceV1 = {
              apnsEnvironment: validated.value.apnsEnvironment,
              createdAt: existing?.createdAt ?? nowIso,
              deviceId,
              enabled: validated.value.enabled,
              ownerId,
              platform: validated.value.platform,
              pushTokenEncrypted,
              quietHoursEnd: validated.value.quietHoursEnd,
              quietHoursStart: validated.value.quietHoursStart,
              subscriptionId: licence.subscriptionId,
              timezone: validated.value.timezone,
              updatedAt: nowIso,
            };
            await options.storage.upsertPushDevice(stored);
            return jsonResponse({
              device: toPublicPushDeviceView(stored),
              ok: true,
            });
          }

          if (request.method === "DELETE") {
            const deleted = await options.storage.deletePushDevice(
              licence.subscriptionId,
              deviceId,
              ownerId,
            );
            if (!deleted) {
              return jsonResponse({ error: "push_device_not_found" }, 404);
            }
            return jsonResponse({ deleted: true, ok: true });
          }
        }
      }

      // Wave 2 Phase D: 24/7 Cloud Chief of Staff Scheduled Briefings.
      if (
        url.pathname === "/v1/cloud-briefings" ||
        url.pathname.startsWith("/v1/cloud-briefings/")
      ) {
        const ownerScope = resolveOwnerScope(request, licence);
        if (!ownerScope.ok) return ownerScope.response;
        const { ownerId } = ownerScope;

        const briefingMasterKey = options.cloudConnectorMasterKey?.trim();
        const fetcher = options.fetcher ?? fetch;
        const googleCloudEnabled =
          options.googleCloudConnectorsEnabled === true;
        if (
          !options.storage.upsertCloudBriefing ||
          !options.storage.getCloudBriefing ||
          !options.storage.listCloudBriefings ||
          !options.storage.deleteCloudBriefing ||
          !options.storage.createCloudBriefingRun ||
          !options.storage.listCloudBriefingRuns ||
          !options.storage.deleteCloudBriefingRunsForBriefing
        ) {
          return jsonResponse({ error: "cloud_briefings_unavailable" }, 501);
        }

        if (
          request.method === "GET" &&
          url.pathname === "/v1/cloud-briefings"
        ) {
          const rows = await options.storage.listCloudBriefings(
            licence.subscriptionId,
            ownerId,
          );
          const hydrated = await Promise.all(
            rows.map((row) =>
              resolveStoredBriefingMetadata(row, briefingMasterKey).catch(
                () => row,
              ),
            ),
          );
          return jsonResponse({
            briefings: hydrated.map(toPublicCloudBriefingView),
          });
        }

        if (
          request.method === "GET" &&
          url.pathname === "/v1/cloud-briefings/runs"
        ) {
          const nowIso = new Date(now()).toISOString();
          await options.storage.purgeExpiredCloudBriefingRuns?.(nowIso);
          const requestedLimit =
            Number.parseInt(url.searchParams.get("limit") ?? "20", 10) || 20;
          const limit = Math.min(50, Math.max(1, requestedLimit));
          const briefingIdFilter =
            url.searchParams.get("briefingId")?.trim() || undefined;
          const rows = await options.storage.listCloudBriefingRuns({
            ...(briefingIdFilter ? { briefingId: briefingIdFilter } : {}),
            limit,
            nowIso,
            ownerId,
            subscriptionId: licence.subscriptionId,
          });
          if (
            rows.length > 0 &&
            (!briefingMasterKey || briefingMasterKey.length < 32)
          ) {
            return jsonResponse({ error: "cloud_briefings_unconfigured" }, 503);
          }
          const runs: PublicCloudBriefingRunV1[] = [];
          for (const row of rows) {
            try {
              const payload = await decryptBriefingRunPayload({
                encryptedContentJson: row.encryptedContentJson,
                masterKey: briefingMasterKey!,
                ownerId,
                runId: row.id,
                subscriptionId: licence.subscriptionId,
              });
              runs.push({
                briefingId: row.briefingId,
                contentMarkdown: payload.contentMarkdown,
                createdAt: row.createdAt,
                expiresAt: row.expiresAt,
                runId: row.id,
                status: row.status,
                title: payload.title ?? row.summaryTitle,
              });
            } catch {
              // Skip unreadable/corrupted encrypted runs without leaking ciphertext.
            }
          }
          return jsonResponse({ runs });
        }

        const runNowMatch = /^\/v1\/cloud-briefings\/([^/]+)\/run-now$/u.exec(
          url.pathname,
        );
        if (request.method === "POST" && runNowMatch?.[1]) {
          let briefingId: string;
          try {
            briefingId = decodeURIComponent(runNowMatch[1]).trim();
          } catch {
            return jsonResponse({ error: "invalid_briefing_id" }, 400);
          }
          if (!isValidBriefingId(briefingId)) {
            return jsonResponse({ error: "invalid_briefing_id" }, 400);
          }
          const briefing = await options.storage.getCloudBriefing(
            licence.subscriptionId,
            briefingId,
            ownerId,
          );
          if (!briefing) {
            return jsonResponse({ error: "briefing_not_found" }, 404);
          }
          if (!briefingMasterKey || briefingMasterKey.length < 32) {
            return jsonResponse({ error: "cloud_briefings_unconfigured" }, 503);
          }

          // Finding 3: check active subscription BEFORE calling any external API!
          const entitlement = await checkBriefingSubscriptionEntitlement({
            ...(options.checkSubscriptionEntitlement
              ? {
                  checkSubscriptionEntitlement:
                    options.checkSubscriptionEntitlement,
                }
              : {}),
            nowMs: now(),
            storage: options.storage,
            subscriptionId: licence.subscriptionId,
          });
          if (!entitlement.entitled) {
            if (entitlement.shouldPause) {
              await options.storage.pauseCloudBriefing?.({
                briefingId: briefing.id,
                ownerId,
                pausedReason: entitlement.reason,
                subscriptionId: licence.subscriptionId,
                updatedAt: new Date(now()).toISOString(),
              });
            }
            return jsonResponse(
              {
                error: entitlement.shouldPause
                  ? "subscription_inactive"
                  : "entitlement_check_failed",
                message: entitlement.shouldPause
                  ? "Your subscription is not active. Renew your plan to run cloud briefings."
                  : "Could not verify subscription status right now. Please try again shortly.",
              },
              entitlement.shouldPause ? 403 : 503,
            );
          }

          if (
            !briefing.enabled &&
            briefing.pausedReason === "subscription_inactive"
          ) {
            await options.storage.resumePausedCloudBriefingsForSubscription?.(
              licence.subscriptionId,
              new Date(now()).toISOString(),
            );
          }

          const { publicRun } = await executeCloudBriefing({
            briefing,
            fetcher,
            googleCloudEnabled,
            masterKey: briefingMasterKey,
            now,
            refreshLocks,
            storage: options.storage,
            ...(options.summarizeBriefing
              ? { summarizeBriefing: options.summarizeBriefing }
              : {}),
          });
          const nowIso = publicRun.createdAt;
          await options.storage.updateCloudBriefingSchedule?.({
            briefingId: briefing.id,
            lastRunAt: nowIso,
            nextRunAt: briefing.nextRunAt,
            ownerId,
            subscriptionId: licence.subscriptionId,
            updatedAt: nowIso,
          });

          let pushSummary = { failed: 0, sent: 0, skippedQuietHours: 0 };
          try {
            const dispatched = await dispatchZeroContentPush({
              ...(apnsSender ? { apnsSender } : {}),
              ...(fcmSender ? { fcmSender } : {}),
              kind: "briefing_ready",
              masterKey: briefingMasterKey,
              nowMs: now(),
              ownerId,
              storage: options.storage,
              subscriptionId: licence.subscriptionId,
              targetId: publicRun.runId,
            });
            pushSummary = {
              failed: dispatched.failed,
              sent: dispatched.sent,
              skippedQuietHours: dispatched.skippedQuietHours,
            };
          } catch {
            // Best-effort zero-content push must never break briefing execution.
          }

          return jsonResponse({
            ok: true,
            push: pushSummary,
            run: publicRun,
          });
        }

        const briefingIdMatch = /^\/v1\/cloud-briefings\/([^/]+)$/u.exec(
          url.pathname,
        );
        if (briefingIdMatch?.[1]) {
          let briefingId: string;
          try {
            briefingId = decodeURIComponent(briefingIdMatch[1]).trim();
          } catch {
            return jsonResponse({ error: "invalid_briefing_id" }, 400);
          }
          if (!isValidBriefingId(briefingId)) {
            return jsonResponse({ error: "invalid_briefing_id" }, 400);
          }

          if (request.method === "PUT") {
            const parsed = await readBoundedJson(request, 32_768);
            if (!parsed.ok) return parsed.response;
            const validated = validateCloudBriefingInput(parsed.value);
            if (!validated.ok) {
              return jsonResponse(
                { error: validated.error, message: validated.message },
                400,
              );
            }
            if (!briefingMasterKey || briefingMasterKey.length < 32) {
              return jsonResponse(
                { error: "cloud_briefings_unconfigured" },
                503,
              );
            }

            if (!googleCloudEnabled) {
              for (const cid of validated.value.includeConnectorIds) {
                const storedConn = await options.storage.getCloudConnector?.(
                  licence.subscriptionId,
                  cid,
                  ownerId,
                );
                if (
                  storedConn?.providerKind === "google_workspace" ||
                  isLikelyGoogleWorkspaceConnectorId(cid)
                ) {
                  return jsonResponse(
                    {
                      error: "google_cloud_connectors_disabled",
                      message:
                        "Google Workspace cloud connectors are disabled until Google CASA Tier 2 verification covers sync.teyrin.app.",
                    },
                    403,
                  );
                }
              }
            }

            const existing = await options.storage.getCloudBriefing(
              licence.subscriptionId,
              briefingId,
              ownerId,
            );
            if (!existing) {
              const allBriefings = await options.storage.listCloudBriefings(
                licence.subscriptionId,
                ownerId,
              );
              if (allBriefings.length >= MAX_CLOUD_BRIEFINGS_PER_SUBSCRIPTION) {
                return jsonResponse(
                  {
                    error: "limit_reached",
                    limit: MAX_CLOUD_BRIEFINGS_PER_SUBSCRIPTION,
                    resource: "cloud_briefings",
                  },
                  409,
                );
              }
            }

            const nowMs = now();
            const nowIso = new Date(nowMs).toISOString();
            const nextRunAt = computeNextBriefingRunIso({
              afterMs: nowMs,
              dayOfWeek: validated.value.dayOfWeek,
              localHour: validated.value.localHour,
              localMinute: validated.value.localMinute,
              scheduleKind: validated.value.scheduleKind,
              timezone: validated.value.timezone,
            });
            const nextRunDate = new Date(nextRunAt);
            const encryptedConfigJson = await encryptBriefingConfig({
              briefingId,
              masterKey: briefingMasterKey,
              ownerId,
              promptTemplate: validated.value.promptTemplate,
              subscriptionId: licence.subscriptionId,
              title: validated.value.title,
              weatherLocation: validated.value.weatherLocation,
            });
            const stored: StoredCloudBriefingV1 = {
              createdAt: existing?.createdAt ?? nowIso,
              dayOfWeek: validated.value.dayOfWeek,
              enabled: validated.value.enabled,
              encryptedConfigJson,
              hourUtc: nextRunDate.getUTCHours(),
              id: briefingId,
              includeConnectorIds: validated.value.includeConnectorIds,
              includeWeather: validated.value.includeWeather,
              lastRunAt: existing?.lastRunAt ?? null,
              localHour: validated.value.localHour,
              localMinute: validated.value.localMinute,
              minuteUtc: nextRunDate.getUTCMinutes(),
              nextRunAt,
              ownerId,
              pausedReason: validated.value.enabled
                ? null
                : (existing?.pausedReason ?? null),
              promptTemplate: null,
              scheduleKind: validated.value.scheduleKind,
              subscriptionId: licence.subscriptionId,
              timezone: validated.value.timezone,
              title: ENCRYPTED_BRIEFING_PLACEHOLDER_TITLE,
              updatedAt: nowIso,
              weatherLocation: null,
            };
            await options.storage.upsertCloudBriefing(stored);
            return jsonResponse({
              briefing: toPublicCloudBriefingView({
                ...stored,
                promptTemplate: validated.value.promptTemplate,
                title: validated.value.title,
                weatherLocation: validated.value.weatherLocation,
              }),
              ok: true,
            });
          }

          if (request.method === "DELETE") {
            const existing = await options.storage.getCloudBriefing(
              licence.subscriptionId,
              briefingId,
              ownerId,
            );
            if (!existing) {
              return jsonResponse({ error: "briefing_not_found" }, 404);
            }
            await options.storage.deleteCloudBriefingRunsForBriefing(
              licence.subscriptionId,
              briefingId,
              ownerId,
            );
            await options.storage.deleteCloudBriefing(
              licence.subscriptionId,
              briefingId,
              ownerId,
            );
            return jsonResponse({ deleted: true, ok: true });
          }
        }
      }

      // Opt-in Cloud Connectors & Single-Authority Cloud Token Vault (Phase S2.5 / Phase B).
      if (
        url.pathname === "/v1/cloud-connectors" ||
        url.pathname.startsWith("/v1/cloud-connectors/")
      ) {
        const ownerScope = resolveOwnerScope(request, licence);
        if (!ownerScope.ok) return ownerScope.response;
        const { ownerId } = ownerScope;
        const requestPlatform =
          request.headers.get("X-Teyrin-Platform")?.trim().toLowerCase() ?? "";

        const connectorMasterKey = options.cloudConnectorMasterKey?.trim();
        const fetcher = options.fetcher ?? fetch;
        const googleCloudEnabled =
          options.googleCloudConnectorsEnabled === true;
        if (
          !options.storage.listCloudConnectors ||
          !options.storage.getCloudConnector ||
          !options.storage.upsertCloudConnector ||
          !options.storage.deleteCloudConnector ||
          !options.storage.createCloudConnectorApproval ||
          !options.storage.getCloudConnectorApproval ||
          !options.storage.listPendingCloudConnectorApprovals ||
          !options.storage.updateCloudConnectorApproval
        ) {
          return jsonResponse({ error: "cloud_connectors_unavailable" }, 501);
        }

        const googleDisabledResponse = () =>
          jsonResponse(
            {
              error: "google_cloud_connectors_disabled",
              message:
                "Google Workspace cloud connectors are disabled until Google CASA Tier 2 verification covers sync.teyrin.app.",
            },
            403,
          );

        const claimApproval = async (approvalId: string): Promise<boolean> => {
          if (options.storage.claimCloudConnectorApproval) {
            return options.storage.claimCloudConnectorApproval({
              approvalId,
              ownerId,
              subscriptionId: licence.subscriptionId,
            });
          }
          return options.storage.updateCloudConnectorApproval!({
            approvalId,
            ownerId,
            resolvedAt: new Date(now()).toISOString(),
            status: "in_progress",
            subscriptionId: licence.subscriptionId,
          });
        };

        const finalizeApproval = async (input: {
          readonly approvalId: string;
          readonly expectedStatus: "in_progress" | "pending";
          readonly resolvedAt: string;
          readonly status: "denied" | "executed" | "failed" | "unknown_outcome";
        }): Promise<boolean> => {
          if (options.storage.finalizeCloudConnectorApproval) {
            return options.storage.finalizeCloudConnectorApproval({
              ...input,
              ownerId,
              subscriptionId: licence.subscriptionId,
            });
          }
          return options.storage.updateCloudConnectorApproval!({
            approvalId: input.approvalId,
            ownerId,
            resolvedAt: input.resolvedAt,
            status: input.status,
            subscriptionId: licence.subscriptionId,
          });
        };

        const invalidateConnectorApprovals = async (
          connectorId: string,
          resolvedAt: string,
        ): Promise<void> => {
          if (options.storage.invalidatePendingCloudConnectorApprovals) {
            await options.storage.invalidatePendingCloudConnectorApprovals({
              connectorId,
              ownerId,
              resolvedAt,
              subscriptionId: licence.subscriptionId,
            });
          }
        };

        if (
          request.method === "GET" &&
          url.pathname === "/v1/cloud-connectors"
        ) {
          const rows = await options.storage.listCloudConnectors(
            licence.subscriptionId,
            ownerId,
          );
          return jsonResponse({
            connectors: rows.map(toPublicCloudConnectorView),
            executionBadge: "Via Teyrin Cloud",
          });
        }

        if (
          request.method === "GET" &&
          url.pathname === "/v1/cloud-connectors/approvals"
        ) {
          const nowIso = new Date(now()).toISOString();
          await options.storage.purgeExpiredCloudConnectorApprovals?.(nowIso);
          const pending =
            await options.storage.listPendingCloudConnectorApprovals(
              licence.subscriptionId,
              nowIso,
              ownerId,
            );
          if (
            pending.length > 0 &&
            (!connectorMasterKey || connectorMasterKey.length < 32)
          ) {
            return jsonResponse(
              { error: "cloud_connectors_unconfigured" },
              503,
            );
          }
          const approvals = [];
          for (const approval of pending) {
            try {
              const args = decryptCloudApprovalPayload<Record<string, unknown>>(
                {
                  approvalId: approval.approvalId,
                  encryptedPayloadJson: approval.argsJson,
                  masterKey: connectorMasterKey!,
                  ownerId,
                  subscriptionId: licence.subscriptionId,
                },
              );
              approvals.push(
                toPublicCloudConnectorApprovalView({ approval, args }),
              );
            } catch {
              // Corrupted/unreadable approval cannot be safely shown or approved.
              await finalizeApproval({
                approvalId: approval.approvalId,
                expectedStatus: "pending",
                resolvedAt: nowIso,
                status: "denied",
              });
            }
          }
          return jsonResponse({ approvals });
        }

        const resolveMatch =
          /^\/v1\/cloud-connectors\/approvals\/([^/]+)\/resolve$/u.exec(
            url.pathname,
          );
        if (request.method === "POST" && resolveMatch?.[1]) {
          const parsed = await readBoundedJson(request, 16_384);
          if (!parsed.ok) return parsed.response;
          const body = parsed.value as {
            readonly argsDigest?: unknown;
            readonly conversationId?: unknown;
            readonly decision?: unknown;
          };
          const decision = body.decision;
          const providedDigest =
            typeof body.argsDigest === "string" ? body.argsDigest.trim() : "";
          const providedConversationId = parseConversationId(
            body.conversationId,
          );
          if (
            (decision !== "approve" && decision !== "deny") ||
            !providedDigest
          ) {
            return jsonResponse({ error: "invalid_approval_resolution" }, 400);
          }
          const approval = await options.storage.getCloudConnectorApproval(
            licence.subscriptionId,
            resolveMatch[1],
            ownerId,
          );
          if (!approval) {
            return jsonResponse({ error: "approval_not_found" }, 404);
          }
          if (approval.status !== "pending") {
            return jsonResponse(
              { error: "approval_already_resolved", status: approval.status },
              409,
            );
          }
          const nowMs = now();
          const nowIso = new Date(nowMs).toISOString();
          if (Date.parse(approval.expiresAt) <= nowMs) {
            await finalizeApproval({
              approvalId: approval.approvalId,
              expectedStatus: "pending",
              resolvedAt: nowIso,
              status: "denied",
            });
            return jsonResponse({ error: "approval_expired" }, 410);
          }
          if (!digestsEqual(providedDigest, approval.argsDigest)) {
            return jsonResponse({ error: "approval_digest_mismatch" }, 409);
          }
          if (
            providedConversationId &&
            approval.conversationId &&
            providedConversationId !== approval.conversationId
          ) {
            return jsonResponse(
              { error: "approval_conversation_mismatch" },
              409,
            );
          }
          if (decision === "deny") {
            const denied = await finalizeApproval({
              approvalId: approval.approvalId,
              expectedStatus: "pending",
              resolvedAt: nowIso,
              status: "denied",
            });
            if (!denied) {
              return jsonResponse({ error: "approval_already_resolved" }, 409);
            }
            return jsonResponse({
              approvalId: approval.approvalId,
              ok: true,
              status: "denied",
            });
          }

          const connector = await options.storage.getCloudConnector(
            licence.subscriptionId,
            approval.connectorId,
            ownerId,
          );
          if (!connector || !connector.enabled) {
            return jsonResponse({ error: "connector_unavailable" }, 404);
          }
          if (
            connector.providerKind === "google_workspace" &&
            !googleCloudEnabled
          ) {
            return googleDisabledResponse();
          }
          const liveEndpointUrl = resolveConnectorEndpointUrl(connector);
          if (
            connector.revision !== approval.connectorRevision ||
            connector.providerKind !== approval.providerKind ||
            (liveEndpointUrl ?? undefined) !==
              (approval.endpointUrl ?? undefined)
          ) {
            await finalizeApproval({
              approvalId: approval.approvalId,
              expectedStatus: "pending",
              resolvedAt: nowIso,
              status: "denied",
            });
            return jsonResponse(
              { error: "approval_stale_connector_changed" },
              409,
            );
          }
          if (!connectorMasterKey || connectorMasterKey.length < 32) {
            return jsonResponse(
              { error: "cloud_connectors_unconfigured" },
              503,
            );
          }

          let pinnedArgs: Record<string, unknown>;
          try {
            pinnedArgs = decryptCloudApprovalPayload<Record<string, unknown>>({
              approvalId: approval.approvalId,
              encryptedPayloadJson: approval.argsJson,
              masterKey: connectorMasterKey,
              ownerId,
              subscriptionId: licence.subscriptionId,
            });
          } catch {
            await finalizeApproval({
              approvalId: approval.approvalId,
              expectedStatus: "pending",
              resolvedAt: nowIso,
              status: "failed",
            });
            return jsonResponse({ error: "approval_payload_corrupted" }, 500);
          }

          const recomputedDigest = computeApprovalArgsDigest({
            args: pinnedArgs,
            connectorId: connector.connectorId,
            connectorRevision: connector.revision,
            ...(approval.conversationId
              ? { conversationId: approval.conversationId }
              : {}),
            ...(liveEndpointUrl ? { endpointUrl: liveEndpointUrl } : {}),
            providerKind: connector.providerKind,
            toolName: approval.toolName,
          });
          if (!digestsEqual(recomputedDigest, approval.argsDigest)) {
            await finalizeApproval({
              approvalId: approval.approvalId,
              expectedStatus: "pending",
              resolvedAt: nowIso,
              status: "denied",
            });
            return jsonResponse({ error: "approval_digest_mismatch" }, 409);
          }

          // Atomically claim pending -> in_progress before dispatch so a
          // concurrent retry can never double-send or double-refund, while
          // keeping confirmed failure vs unknown outcome strictly separate from executed!
          const claimed = await claimApproval(approval.approvalId);
          if (!claimed) {
            const latest = await options.storage.getCloudConnectorApproval(
              licence.subscriptionId,
              approval.approvalId,
              ownerId,
            );
            return jsonResponse(
              {
                error: "approval_already_resolved",
                ...(latest ? { status: latest.status } : {}),
              },
              409,
            );
          }
          try {
            let secret: string | undefined;
            let liveConnector = connector;
            if (connector.encryptedSecretJson) {
              try {
                const fresh = await ensureFreshConnectorAccessToken({
                  connectorId: connector.connectorId,
                  fetcher,
                  masterKey: connectorMasterKey,
                  now,
                  ownerId,
                  refreshLocks,
                  storage: options.storage,
                  subscriptionId: licence.subscriptionId,
                });
                secret = fresh.accessToken;
                liveConnector = fresh.connector;
              } catch (tokenErr) {
                // Token acquisition happens strictly BEFORE tool dispatch -> confirmed failure.
                throw new CloudConnectorExecutionError(
                  tokenErr instanceof Error
                    ? tokenErr.message.slice(0, 200)
                    : "Could not obtain a valid cloud connector access token.",
                  "failed",
                  { httpStatus: 502 },
                );
              }
            }
            const result = await executeCloudConnectorTool({
              args: pinnedArgs,
              connector: liveConnector,
              fetcher,
              now,
              ...(secret ? { secret } : {}),
              toolName: approval.toolName,
            });
            await finalizeApproval({
              approvalId: approval.approvalId,
              expectedStatus: "in_progress",
              resolvedAt: new Date(now()).toISOString(),
              status: "executed",
            });
            return jsonResponse({
              approvalId: approval.approvalId,
              ok: true,
              result,
              status: "executed",
            });
          } catch (error) {
            const finalStatus: "failed" | "unknown_outcome" =
              error instanceof CloudConnectorExecutionError
                ? error.outcome
                : "unknown_outcome";
            const isValidation =
              error instanceof CloudConnectorExecutionError &&
              error.validationError;
            const httpStatus = isValidation
              ? 400
              : finalStatus === "unknown_outcome" &&
                  error instanceof CloudConnectorExecutionError &&
                  error.httpStatus === 504
                ? 504
                : 502;
            await finalizeApproval({
              approvalId: approval.approvalId,
              expectedStatus: "in_progress",
              resolvedAt: new Date(now()).toISOString(),
              status: finalStatus,
            });
            return jsonResponse(
              {
                approvalId: approval.approvalId,
                error:
                  finalStatus === "unknown_outcome"
                    ? "connector_outcome_unknown"
                    : isValidation
                      ? "connector_validation_failed"
                      : "connector_execution_failed",
                message:
                  error instanceof Error
                    ? error.message.slice(0, 200)
                    : "Cloud connector execution failed.",
                ok: false,
                ...(finalStatus === "unknown_outcome"
                  ? { retrySafe: false }
                  : {}),
                status: finalStatus,
              },
              httpStatus,
            );
          }
        }

        const promoteMatch = /^\/v1\/cloud-connectors\/([^/]+)\/promote$/u.exec(
          url.pathname,
        );
        if (request.method === "POST" && promoteMatch?.[1]) {
          const connectorId = promoteMatch[1].trim().toLowerCase();
          if (!isValidConnectorId(connectorId)) {
            return jsonResponse({ error: "invalid_connector_id" }, 400);
          }
          const parsed = await readBoundedJson(request, 32_768);
          if (!parsed.ok) return parsed.response;
          const body = parsed.value as {
            readonly accessToken?: unknown;
            readonly clientId?: unknown;
            readonly clientSecret?: unknown;
            readonly displayName?: unknown;
            readonly enabled?: unknown;
            readonly endpointUrl?: unknown;
            readonly expiresAt?: unknown;
            readonly explicitOptIn?: unknown;
            readonly oauthBundle?: unknown;
            readonly providerKind?: unknown;
            readonly refreshToken?: unknown;
            readonly scope?: unknown;
            readonly secret?: unknown;
            readonly tokenEndpoint?: unknown;
          };
          if (body.explicitOptIn !== true) {
            return jsonResponse(
              {
                error: "explicit_opt_in_required",
                message:
                  "Promoting a desktop connector to Teyrin Cloud requires explicit owner opt-in.",
              },
              400,
            );
          }
          if (!isValidProviderKind(body.providerKind)) {
            return jsonResponse({ error: "invalid_provider_kind" }, 400);
          }
          if (body.providerKind === "google_workspace" && !googleCloudEnabled) {
            return googleDisabledResponse();
          }
          const existing = await options.storage.getCloudConnector(
            licence.subscriptionId,
            connectorId,
            ownerId,
          );
          if (!existing) {
            const allConnectors = await options.storage.listCloudConnectors(
              licence.subscriptionId,
              ownerId,
            );
            if (allConnectors.length >= MAX_CLOUD_CONNECTORS_PER_SUBSCRIPTION) {
              return jsonResponse(
                {
                  error: "limit_reached",
                  limit: MAX_CLOUD_CONNECTORS_PER_SUBSCRIPTION,
                  resource: "cloud_connectors",
                },
                409,
              );
            }
          }
          let endpointUrl: string | undefined;
          if (body.providerKind === "remote_mcp") {
            const checked = validateCloudConnectorEndpointUrl(
              body.endpointUrl ?? existing?.endpointUrl,
            );
            if (!checked.ok) {
              return jsonResponse(
                { error: "invalid_endpoint_url", message: checked.error },
                400,
              );
            }
            endpointUrl = checked.url;
          }
          if (!connectorMasterKey || connectorMasterKey.length < 32) {
            return jsonResponse(
              { error: "cloud_connectors_unconfigured" },
              503,
            );
          }

          let encryptedSecretJson: string;
          const rawOAuthCandidate =
            body.oauthBundle !== undefined
              ? body.oauthBundle
              : typeof body.accessToken === "string"
                ? {
                    accessToken: body.accessToken,
                    clientId: body.clientId,
                    clientSecret: body.clientSecret,
                    expiresAt: body.expiresAt,
                    refreshToken: body.refreshToken,
                    scope: body.scope,
                    tokenEndpoint: body.tokenEndpoint,
                  }
                : undefined;

          if (rawOAuthCandidate !== undefined) {
            const parsedBundle = parseOAuthBundleInput(rawOAuthCandidate);
            if (!parsedBundle.ok) {
              return jsonResponse(
                { error: "invalid_oauth_bundle", message: parsedBundle.error },
                400,
              );
            }
            encryptedSecretJson = encryptCloudConnectorOAuthBundle({
              bundle: parsedBundle.bundle,
              connectorId,
              masterKey: connectorMasterKey,
              ownerId,
              subscriptionId: licence.subscriptionId,
            });
          } else if (typeof body.secret === "string" && body.secret.trim()) {
            encryptedSecretJson = encryptCloudConnectorSecret({
              connectorId,
              masterKey: connectorMasterKey,
              ownerId,
              secret: body.secret.trim(),
              subscriptionId: licence.subscriptionId,
            });
          } else {
            return jsonResponse(
              {
                error: "invalid_oauth_bundle",
                message:
                  "Provide an oauthBundle or secret to promote this connector to Teyrin Cloud.",
              },
              400,
            );
          }

          const nowIso = new Date(now()).toISOString();
          const destinationChanged = Boolean(
            existing &&
            (existing.providerKind !== body.providerKind ||
              (existing.endpointUrl ?? undefined) !==
                (endpointUrl ?? undefined)),
          );
          const displayName =
            typeof body.displayName === "string" && body.displayName.trim()
              ? body.displayName.trim().slice(0, 80)
              : (existing?.displayName ?? connectorId);
          const stored: StoredCloudConnectorV1 = {
            cachedTools:
              body.providerKind === "remote_mcp"
                ? destinationChanged
                  ? []
                  : (existing?.cachedTools ?? [])
                : CURATED_CLOUD_CONNECTOR_TOOLS[body.providerKind],
            connectorId,
            displayName,
            enabled: body.enabled !== false,
            ...(endpointUrl ? { endpointUrl } : {}),
            encryptedSecretJson,
            ...(!destinationChanged && existing?.lastTestedAt
              ? { lastTestedAt: existing.lastTestedAt }
              : {}),
            ownerId,
            providerKind: body.providerKind,
            revision: existing ? existing.revision + 1 : 1,
            secretRevision: existing ? existing.secretRevision + 1 : 1,
            subscriptionId: licence.subscriptionId,
            updatedAt: nowIso,
            zdrRequired: body.providerKind === "google_workspace",
          };
          await options.storage.upsertCloudConnector(stored);
          if (existing) {
            await invalidateConnectorApprovals(connectorId, nowIso);
          }
          return jsonResponse({
            connector: toPublicCloudConnectorView(stored),
            ok: true,
            promoted: true,
          });
        }

        const demoteMatch = /^\/v1\/cloud-connectors\/([^/]+)\/demote$/u.exec(
          url.pathname,
        );
        if (request.method === "POST" && demoteMatch?.[1]) {
          if (!isDesktopPlatform(requestPlatform)) {
            return jsonResponse(
              {
                error: "desktop_client_required",
                message:
                  "Demoting a cloud connector requires a Teyrin desktop app.",
              },
              403,
            );
          }
          const connectorId = demoteMatch[1].trim().toLowerCase();
          if (!isValidConnectorId(connectorId)) {
            return jsonResponse({ error: "invalid_connector_id" }, 400);
          }
          const parsedDemoteBody = await readOptionalBoundedJson(
            request,
            8_192,
          );
          if (!parsedDemoteBody.ok) return parsedDemoteBody.response;
          const demoteBody =
            parsedDemoteBody.value &&
            typeof parsedDemoteBody.value === "object" &&
            !Array.isArray(parsedDemoteBody.value)
              ? (parsedDemoteBody.value as {
                  readonly commitAfterSave?: unknown;
                })
              : {};
          const commitAfterSave = demoteBody.commitAfterSave === true;
          if (commitAfterSave && !options.storage.saveConnectorDemoteToken) {
            return jsonResponse({ error: "demote_confirm_unavailable" }, 501);
          }

          const existing = await options.storage.getCloudConnector(
            licence.subscriptionId,
            connectorId,
            ownerId,
          );
          if (!existing) {
            return jsonResponse(
              { deleted: false, error: "connector_not_found" },
              404,
            );
          }
          if (
            existing.encryptedSecretJson &&
            (!connectorMasterKey || connectorMasterKey.length < 32)
          ) {
            return jsonResponse(
              { error: "cloud_connectors_unconfigured" },
              503,
            );
          }
          try {
            return await withDistributedConnectorRefreshLock({
              connectorId,
              now,
              ownerId,
              refreshLocks,
              storage: options.storage,
              subscriptionId: licence.subscriptionId,
              work: async () => {
                const latest = await options.storage.getCloudConnector!(
                  licence.subscriptionId,
                  connectorId,
                  ownerId,
                );
                if (!latest) {
                  return jsonResponse(
                    { deleted: false, error: "connector_not_found" },
                    404,
                  );
                }
                let oauthBundle:
                  | {
                      readonly accessToken: string;
                      readonly clientId?: string;
                      readonly clientSecret?: string;
                      readonly expiresAt?: string;
                      readonly refreshToken?: string;
                      readonly scope?: string;
                      readonly tokenEndpoint?: string;
                    }
                  | undefined;
                if (latest.encryptedSecretJson && connectorMasterKey) {
                  const payload = decryptCloudConnectorSecretPayload({
                    connectorId: latest.connectorId,
                    encryptedSecretJson: latest.encryptedSecretJson,
                    masterKey: connectorMasterKey,
                    ownerId,
                    subscriptionId: licence.subscriptionId,
                  });
                  // Finding 2 & 4: ONLY hand back refreshable/short-lived OAuth
                  // bundles — NEVER export static API keys!
                  if (isExportableOAuthSecret(latest, payload)) {
                    oauthBundle = {
                      accessToken: payload.accessToken,
                      ...(payload.clientId
                        ? { clientId: payload.clientId }
                        : {}),
                      ...(payload.clientSecret
                        ? { clientSecret: payload.clientSecret }
                        : {}),
                      ...(payload.expiresAt
                        ? { expiresAt: payload.expiresAt }
                        : {}),
                      ...(payload.refreshToken
                        ? { refreshToken: payload.refreshToken }
                        : {}),
                      ...(payload.scope ? { scope: payload.scope } : {}),
                      ...(payload.tokenEndpoint
                        ? { tokenEndpoint: payload.tokenEndpoint }
                        : {}),
                    };
                  }
                }

                // Smaller Point #1: two-phase safe handback keeps the cloud copy
                // intact until Desktop confirms safeStorage persistence via
                // POST /v1/cloud-connectors/:id/demote-confirm.
                if (commitAfterSave) {
                  const nowMs = now();
                  const commitToken = randomBytes(32).toString("base64url");
                  await options.storage.saveConnectorDemoteToken!({
                    connectorId,
                    createdAt: new Date(nowMs).toISOString(),
                    expiresAt: new Date(
                      nowMs + CONNECTOR_DEMOTE_TOKEN_TTL_MS,
                    ).toISOString(),
                    ownerId,
                    secretRevision: latest.secretRevision,
                    subscriptionId: licence.subscriptionId,
                    tokenHash: hashDemoteCommitToken(commitToken),
                  });
                  return jsonResponse({
                    commitToken,
                    deleted: false,
                    ...(oauthBundle ? { oauthBundle } : {}),
                    ok: true,
                  });
                }

                await invalidateConnectorApprovals(
                  connectorId,
                  new Date(now()).toISOString(),
                );
                await options.storage.deleteCloudConnector!(
                  licence.subscriptionId,
                  connectorId,
                  ownerId,
                );
                return jsonResponse({
                  deleted: true,
                  ...(oauthBundle ? { oauthBundle } : {}),
                  ok: true,
                });
              },
            });
          } catch (error) {
            const status =
              error instanceof CloudConnectorExecutionError &&
              error.httpStatus !== undefined &&
              error.httpStatus >= 400
                ? error.httpStatus
                : 503;
            return jsonResponse(
              {
                error: "demote_failed",
                message:
                  error instanceof Error
                    ? error.message.slice(0, 200)
                    : "Could not demote cloud connector right now.",
              },
              status,
            );
          }
        }

        const demoteConfirmMatch =
          /^\/v1\/cloud-connectors\/([^/]+)\/demote-confirm$/u.exec(
            url.pathname,
          );
        if (request.method === "POST" && demoteConfirmMatch?.[1]) {
          if (!isDesktopPlatform(requestPlatform)) {
            return jsonResponse(
              {
                error: "desktop_client_required",
                message:
                  "Confirming a cloud connector demotion requires a Teyrin desktop app.",
              },
              403,
            );
          }
          const connectorId = demoteConfirmMatch[1].trim().toLowerCase();
          if (!isValidConnectorId(connectorId)) {
            return jsonResponse({ error: "invalid_connector_id" }, 400);
          }
          if (
            !options.storage.getConnectorDemoteToken ||
            !options.storage.deleteConnectorDemoteToken
          ) {
            return jsonResponse({ error: "demote_confirm_unavailable" }, 501);
          }
          const parsedConfirmBody = await readBoundedJson(request, 8_192);
          if (!parsedConfirmBody.ok) return parsedConfirmBody.response;
          const confirmBody =
            parsedConfirmBody.value &&
            typeof parsedConfirmBody.value === "object" &&
            !Array.isArray(parsedConfirmBody.value)
              ? (parsedConfirmBody.value as { readonly commitToken?: unknown })
              : {};
          const rawCommitToken =
            typeof confirmBody.commitToken === "string"
              ? confirmBody.commitToken.trim()
              : "";

          const existing = await options.storage.getCloudConnector(
            licence.subscriptionId,
            connectorId,
            ownerId,
          );
          if (!existing) {
            await options.storage
              .deleteConnectorDemoteToken(
                licence.subscriptionId,
                connectorId,
                ownerId,
              )
              .catch(() => false);
            return jsonResponse(
              { deleted: false, error: "connector_not_found" },
              404,
            );
          }

          try {
            return await withDistributedConnectorRefreshLock({
              connectorId,
              now,
              ownerId,
              refreshLocks,
              storage: options.storage,
              subscriptionId: licence.subscriptionId,
              work: async () => {
                const latest = await options.storage.getCloudConnector!(
                  licence.subscriptionId,
                  connectorId,
                  ownerId,
                );
                if (!latest) {
                  await options.storage.deleteConnectorDemoteToken!(
                    licence.subscriptionId,
                    connectorId,
                    ownerId,
                  ).catch(() => false);
                  return jsonResponse(
                    { deleted: false, error: "connector_not_found" },
                    404,
                  );
                }
                if (!rawCommitToken) {
                  return jsonResponse(
                    { deleted: false, error: "invalid_demote_token" },
                    409,
                  );
                }
                const storedToken = await options.storage
                  .getConnectorDemoteToken!(
                  licence.subscriptionId,
                  connectorId,
                  ownerId,
                );
                const nowMs = now();
                if (!storedToken) {
                  return jsonResponse(
                    { deleted: false, error: "invalid_demote_token" },
                    409,
                  );
                }
                if (Date.parse(storedToken.expiresAt) <= nowMs) {
                  await options.storage.deleteConnectorDemoteToken!(
                    licence.subscriptionId,
                    connectorId,
                    ownerId,
                  );
                  return jsonResponse(
                    { deleted: false, error: "invalid_demote_token" },
                    409,
                  );
                }
                const providedHash = hashDemoteCommitToken(rawCommitToken);
                if (
                  !digestsEqual(providedHash, storedToken.tokenHash) ||
                  storedToken.secretRevision !== latest.secretRevision
                ) {
                  return jsonResponse(
                    { deleted: false, error: "invalid_demote_token" },
                    409,
                  );
                }

                const nowIso = new Date(nowMs).toISOString();
                let deleted: boolean;
                if (options.storage.confirmCloudConnectorDemote) {
                  deleted = await options.storage.confirmCloudConnectorDemote({
                    connectorId,
                    ownerId,
                    resolvedAt: nowIso,
                    subscriptionId: licence.subscriptionId,
                  });
                } else {
                  await invalidateConnectorApprovals(connectorId, nowIso);
                  await options.storage.deleteConnectorDemoteToken!(
                    licence.subscriptionId,
                    connectorId,
                    ownerId,
                  );
                  deleted = await options.storage.deleteCloudConnector!(
                    licence.subscriptionId,
                    connectorId,
                    ownerId,
                  );
                }
                if (!deleted) {
                  return jsonResponse(
                    { deleted: false, error: "connector_not_found" },
                    404,
                  );
                }
                return jsonResponse({ deleted: true, ok: true });
              },
            });
          } catch (error) {
            const status =
              error instanceof CloudConnectorExecutionError &&
              error.httpStatus !== undefined &&
              error.httpStatus >= 400
                ? error.httpStatus
                : 503;
            return jsonResponse(
              {
                error: "demote_confirm_failed",
                message:
                  error instanceof Error
                    ? error.message.slice(0, 200)
                    : "Could not confirm cloud connector demotion right now.",
              },
              status,
            );
          }
        }

        const accessTokenMatch =
          /^\/v1\/cloud-connectors\/([^/]+)\/access-token$/u.exec(url.pathname);
        if (request.method === "POST" && accessTokenMatch?.[1]) {
          if (!isDesktopPlatform(requestPlatform)) {
            return jsonResponse(
              {
                error: "desktop_client_required",
                message:
                  "Access tokens can only be requested by a Teyrin desktop app.",
              },
              403,
            );
          }
          const connectorId = accessTokenMatch[1].trim().toLowerCase();
          if (!isValidConnectorId(connectorId)) {
            return jsonResponse({ error: "invalid_connector_id" }, 400);
          }
          const parsed = await readOptionalBoundedJson(request, 8_192);
          if (!parsed.ok) return parsed.response;
          const body =
            parsed.value &&
            typeof parsed.value === "object" &&
            !Array.isArray(parsed.value)
              ? (parsed.value as { readonly forceRefresh?: unknown })
              : {};
          const connector = await options.storage.getCloudConnector(
            licence.subscriptionId,
            connectorId,
            ownerId,
          );
          if (!connector) {
            return jsonResponse({ error: "connector_not_found" }, 404);
          }
          if (!connector.enabled) {
            return jsonResponse({ error: "connector_disabled" }, 403);
          }
          if (
            connector.providerKind === "google_workspace" &&
            !googleCloudEnabled
          ) {
            return googleDisabledResponse();
          }
          if (!connector.encryptedSecretJson) {
            return jsonResponse({ error: "connector_secret_missing" }, 404);
          }
          if (!connectorMasterKey || connectorMasterKey.length < 32) {
            return jsonResponse(
              { error: "cloud_connectors_unconfigured" },
              503,
            );
          }
          // Finding 2: NEVER export fixed/static API keys (Stripe, GitHub PAT,
          // Notion, Linear, static Bearer tokens) from `/access-token`!
          const storedPayload = decryptCloudConnectorSecretPayload({
            connectorId: connector.connectorId,
            encryptedSecretJson: connector.encryptedSecretJson,
            masterKey: connectorMasterKey,
            ownerId,
            subscriptionId: licence.subscriptionId,
          });
          if (!isExportableOAuthSecret(connector, storedPayload)) {
            return jsonResponse(
              {
                error: "static_secret_not_exportable",
                message: "Fixed API keys are never exported from Teyrin Cloud.",
              },
              403,
            );
          }
          try {
            const fresh = await ensureFreshConnectorAccessToken({
              connectorId: connector.connectorId,
              fetcher,
              forceRefresh: body.forceRefresh === true,
              masterKey: connectorMasterKey,
              now,
              ownerId,
              refreshLocks,
              storage: options.storage,
              subscriptionId: licence.subscriptionId,
            });
            return jsonResponse({
              accessToken: fresh.accessToken,
              connectorId: fresh.connector.connectorId,
              ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
              ok: true,
              providerKind: fresh.connector.providerKind,
              refreshed: fresh.refreshed,
              revision: fresh.connector.revision,
              ...(fresh.scope ? { scope: fresh.scope } : {}),
            });
          } catch (error) {
            const status =
              error instanceof CloudConnectorExecutionError &&
              error.httpStatus !== undefined &&
              error.httpStatus >= 400
                ? error.httpStatus
                : 502;
            return jsonResponse(
              {
                error: "token_refresh_failed",
                message:
                  error instanceof Error
                    ? error.message.slice(0, 200)
                    : "Could not refresh cloud connector access token.",
              },
              status,
            );
          }
        }

        const connIdMatch = /^\/v1\/cloud-connectors\/([^/]+)$/u.exec(
          url.pathname,
        );
        if (request.method === "PUT" && connIdMatch?.[1]) {
          const connectorId = connIdMatch[1].trim().toLowerCase();
          if (!isValidConnectorId(connectorId)) {
            return jsonResponse({ error: "invalid_connector_id" }, 400);
          }
          const parsed = await readBoundedJson(request, 32_768);
          if (!parsed.ok) return parsed.response;
          const body = parsed.value as {
            readonly displayName?: unknown;
            readonly enabled?: unknown;
            readonly endpointUrl?: unknown;
            readonly explicitOptIn?: unknown;
            readonly oauthBundle?: unknown;
            readonly providerKind?: unknown;
            readonly secret?: unknown;
          };
          if (body.explicitOptIn !== true) {
            return jsonResponse(
              {
                error: "explicit_opt_in_required",
                message:
                  "Each cloud connector must be explicitly opted in by the account owner.",
              },
              400,
            );
          }
          if (!isValidProviderKind(body.providerKind)) {
            return jsonResponse({ error: "invalid_provider_kind" }, 400);
          }
          if (body.providerKind === "google_workspace" && !googleCloudEnabled) {
            return googleDisabledResponse();
          }
          const existing = await options.storage.getCloudConnector(
            licence.subscriptionId,
            connectorId,
            ownerId,
          );
          if (!existing) {
            const allConnectors = await options.storage.listCloudConnectors(
              licence.subscriptionId,
              ownerId,
            );
            if (allConnectors.length >= MAX_CLOUD_CONNECTORS_PER_SUBSCRIPTION) {
              return jsonResponse(
                {
                  error: "limit_reached",
                  limit: MAX_CLOUD_CONNECTORS_PER_SUBSCRIPTION,
                  resource: "cloud_connectors",
                },
                409,
              );
            }
          }
          let endpointUrl: string | undefined;
          if (body.providerKind === "remote_mcp") {
            const checked = validateCloudConnectorEndpointUrl(
              body.endpointUrl ?? existing?.endpointUrl,
            );
            if (!checked.ok) {
              return jsonResponse(
                { error: "invalid_endpoint_url", message: checked.error },
                400,
              );
            }
            endpointUrl = checked.url;
          }

          const destinationChanged = Boolean(
            existing &&
            (existing.providerKind !== body.providerKind ||
              (existing.endpointUrl ?? undefined) !==
                (endpointUrl ?? undefined)),
          );
          const hasExplicitOAuthBundle = body.oauthBundle !== undefined;
          const hasExplicitSecret =
            typeof body.secret === "string" && Boolean(body.secret.trim());
          const newCredentialProvided =
            hasExplicitOAuthBundle || hasExplicitSecret;

          let encryptedSecretJson: string | undefined;
          if (hasExplicitOAuthBundle) {
            if (!connectorMasterKey || connectorMasterKey.length < 32) {
              return jsonResponse(
                { error: "cloud_connectors_unconfigured" },
                503,
              );
            }
            const parsedBundle = parseOAuthBundleInput(body.oauthBundle);
            if (!parsedBundle.ok) {
              return jsonResponse(
                { error: "invalid_oauth_bundle", message: parsedBundle.error },
                400,
              );
            }
            encryptedSecretJson = encryptCloudConnectorOAuthBundle({
              bundle: parsedBundle.bundle,
              connectorId,
              masterKey: connectorMasterKey,
              ownerId,
              subscriptionId: licence.subscriptionId,
            });
          } else if (hasExplicitSecret) {
            if (!connectorMasterKey || connectorMasterKey.length < 32) {
              return jsonResponse(
                { error: "cloud_connectors_unconfigured" },
                503,
              );
            }
            encryptedSecretJson = encryptCloudConnectorSecret({
              connectorId,
              masterKey: connectorMasterKey,
              ownerId,
              secret: (body.secret as string).trim(),
              subscriptionId: licence.subscriptionId,
            });
          } else if (destinationChanged) {
            // Security invariant: changing endpointUrl or providerKind MUST
            // immediately wipe any previously stored credential unless a new
            // credential was explicitly provided in the same request!
            encryptedSecretJson = undefined;
          } else {
            encryptedSecretJson = existing?.encryptedSecretJson;
          }

          const shouldBumpRevision = Boolean(
            existing && (destinationChanged || newCredentialProvided),
          );
          const nowIso = new Date(now()).toISOString();
          const displayName =
            typeof body.displayName === "string" && body.displayName.trim()
              ? body.displayName.trim().slice(0, 80)
              : connectorId;
          const stored: StoredCloudConnectorV1 = {
            cachedTools:
              body.providerKind === "remote_mcp"
                ? destinationChanged
                  ? []
                  : (existing?.cachedTools ?? [])
                : CURATED_CLOUD_CONNECTOR_TOOLS[body.providerKind],
            connectorId,
            displayName,
            enabled: body.enabled !== false,
            ...(endpointUrl ? { endpointUrl } : {}),
            ...(encryptedSecretJson ? { encryptedSecretJson } : {}),
            ...(!destinationChanged && existing?.lastTestedAt
              ? { lastTestedAt: existing.lastTestedAt }
              : {}),
            ownerId,
            providerKind: body.providerKind,
            revision: existing
              ? shouldBumpRevision
                ? existing.revision + 1
                : existing.revision
              : 1,
            secretRevision: existing
              ? shouldBumpRevision
                ? existing.secretRevision + 1
                : existing.secretRevision
              : 1,
            subscriptionId: licence.subscriptionId,
            updatedAt: nowIso,
            zdrRequired: body.providerKind === "google_workspace",
          };
          await options.storage.upsertCloudConnector(stored);
          if (shouldBumpRevision) {
            await invalidateConnectorApprovals(connectorId, nowIso);
          }
          return jsonResponse({
            connector: toPublicCloudConnectorView(stored),
            ok: true,
          });
        }

        if (request.method === "DELETE" && connIdMatch?.[1]) {
          const connectorId = connIdMatch[1].trim().toLowerCase();
          if (!isValidConnectorId(connectorId)) {
            return jsonResponse({ error: "invalid_connector_id" }, 400);
          }
          const existing = await options.storage.getCloudConnector(
            licence.subscriptionId,
            connectorId,
            ownerId,
          );
          if (!existing) {
            return jsonResponse(
              { deleted: false, error: "connector_not_found" },
              404,
            );
          }
          await invalidateConnectorApprovals(
            connectorId,
            new Date(now()).toISOString(),
          );
          const deleted = await options.storage.deleteCloudConnector(
            licence.subscriptionId,
            connectorId,
            ownerId,
          );
          if (!deleted) {
            return jsonResponse(
              { deleted: false, error: "connector_not_found" },
              404,
            );
          }
          return jsonResponse({ deleted: true, ok: true });
        }

        const actionMatch =
          /^\/v1\/cloud-connectors\/([^/]+)\/(test|invoke)$/u.exec(
            url.pathname,
          );
        if (request.method === "POST" && actionMatch?.[1] && actionMatch[2]) {
          const connectorId = actionMatch[1].trim().toLowerCase();
          const action = actionMatch[2];
          const connector = await options.storage.getCloudConnector(
            licence.subscriptionId,
            connectorId,
            ownerId,
          );
          if (!connector) {
            return jsonResponse({ error: "connector_not_found" }, 404);
          }
          if (
            connector.providerKind === "google_workspace" &&
            !googleCloudEnabled
          ) {
            return googleDisabledResponse();
          }

          if (action === "test") {
            let secret: string | undefined;
            let liveConnector = connector;
            if (connector.encryptedSecretJson) {
              if (!connectorMasterKey || connectorMasterKey.length < 32) {
                return jsonResponse(
                  { error: "cloud_connectors_unconfigured" },
                  503,
                );
              }
              try {
                const fresh = await ensureFreshConnectorAccessToken({
                  connectorId: connector.connectorId,
                  fetcher,
                  masterKey: connectorMasterKey,
                  now,
                  ownerId,
                  refreshLocks,
                  storage: options.storage,
                  subscriptionId: licence.subscriptionId,
                });
                secret = fresh.accessToken;
                liveConnector = fresh.connector;
              } catch (error) {
                return jsonResponse(
                  {
                    message:
                      error instanceof Error
                        ? error.message.slice(0, 200)
                        : "Cloud connector token refresh failed.",
                    ok: false,
                  },
                  502,
                );
              }
            }
            try {
              const tested = await testAndDiscoverCloudConnector({
                connector: liveConnector,
                fetcher,
                ...(secret ? { secret } : {}),
              });
              const nowIso = new Date(now()).toISOString();
              const updated: StoredCloudConnectorV1 = {
                ...liveConnector,
                cachedTools: tested.tools,
                lastTestedAt: nowIso,
                updatedAt: nowIso,
              };
              await options.storage.upsertCloudConnector(updated);
              return jsonResponse({
                connector: toPublicCloudConnectorView(updated),
                message: tested.message,
                ok: tested.ok,
              });
            } catch (error) {
              return jsonResponse(
                {
                  message:
                    error instanceof Error
                      ? error.message.slice(0, 200)
                      : "Cloud connector test failed.",
                  ok: false,
                },
                502,
              );
            }
          }

          // POST /v1/cloud-connectors/:id/invoke
          if (!connector.enabled) {
            return jsonResponse({ error: "connector_disabled" }, 403);
          }
          const parsed = await readBoundedJson(request, 65_536);
          if (!parsed.ok) return parsed.response;
          const body = parsed.value as {
            readonly args?: unknown;
            readonly conversationId?: unknown;
            readonly toolName?: unknown;
          };
          const toolName =
            typeof body.toolName === "string" ? body.toolName.trim() : "";
          if (!toolName || toolName.length > 80) {
            return jsonResponse({ error: "invalid_tool_name" }, 400);
          }
          const rawArgs =
            body.args &&
            typeof body.args === "object" &&
            !Array.isArray(body.args)
              ? (body.args as Record<string, unknown>)
              : {};
          const conversationId = parseConversationId(body.conversationId);

          // Pre-approval / pre-dispatch structured argument validation:
          // refuse broken payloads with HTTP 400 instead of issuing broken approval cards!
          const validation = validateCloudConnectorToolArgs(
            connector.providerKind,
            toolName,
            rawArgs,
          );
          if (!validation.ok) {
            return jsonResponse(
              {
                error: validation.error,
                ...(validation.invalidFields
                  ? { invalidFields: validation.invalidFields }
                  : {}),
                message: validation.message,
                ...(validation.missingFields
                  ? { missingFields: validation.missingFields }
                  : {}),
              },
              400,
            );
          }

          let args: Record<string, unknown> = rawArgs;
          // Finding 12: resolve Linear teamName/teamKey -> teamId BEFORE
          // issuing the digest-pinned approval card!
          if (
            connector.providerKind === "linear" &&
            toolName === "create_issue"
          ) {
            const existingTeamId =
              (typeof rawArgs["teamId"] === "string" &&
                rawArgs["teamId"].trim()) ||
              (typeof rawArgs["team_id"] === "string" &&
                rawArgs["team_id"].trim()) ||
              "";
            if (!existingTeamId) {
              const teamLookup =
                (typeof rawArgs["teamName"] === "string" &&
                  rawArgs["teamName"].trim()) ||
                (typeof rawArgs["team_name"] === "string" &&
                  rawArgs["team_name"].trim()) ||
                (typeof rawArgs["teamKey"] === "string" &&
                  rawArgs["teamKey"].trim()) ||
                (typeof rawArgs["team_key"] === "string" &&
                  rawArgs["team_key"].trim()) ||
                (typeof rawArgs["team"] === "string" &&
                  rawArgs["team"].trim()) ||
                "";
              if (teamLookup && connector.encryptedSecretJson) {
                if (!connectorMasterKey || connectorMasterKey.length < 32) {
                  return jsonResponse(
                    { error: "cloud_connectors_unconfigured" },
                    503,
                  );
                }
                try {
                  const fresh = await ensureFreshConnectorAccessToken({
                    connectorId: connector.connectorId,
                    fetcher,
                    masterKey: connectorMasterKey,
                    now,
                    ownerId,
                    refreshLocks,
                    storage: options.storage,
                    subscriptionId: licence.subscriptionId,
                  });
                  const resolvedTeam = await resolveLinearTeamId({
                    fetcher,
                    secret: fresh.accessToken,
                    teamLookup,
                  });
                  if (!resolvedTeam.ok) {
                    return jsonResponse(
                      {
                        error: "invalid_arguments",
                        invalidFields: ["teamName"],
                        message: resolvedTeam.message,
                      },
                      400,
                    );
                  }
                  args = {
                    ...rawArgs,
                    teamId: resolvedTeam.team.id,
                    teamName: resolvedTeam.team.name,
                  };
                } catch (error) {
                  return jsonResponse(
                    {
                      error: "connector_execution_failed",
                      message:
                        error instanceof Error
                          ? error.message.slice(0, 200)
                          : "Could not look up Linear team.",
                    },
                    502,
                  );
                }
              }
            }
          }

          const zdrRequired =
            connector.zdrRequired ||
            connector.providerKind === "google_workspace";
          const readOnly = isCloudConnectorToolReadOnly(connector, toolName);
          if (!readOnly) {
            if (!connectorMasterKey || connectorMasterKey.length < 32) {
              return jsonResponse(
                { error: "cloud_connectors_unconfigured" },
                503,
              );
            }
            const nowMs = now();
            const nowIso = new Date(nowMs).toISOString();
            await options.storage.purgeExpiredCloudConnectorApprovals?.(nowIso);
            const pendingApprovals =
              await options.storage.listPendingCloudConnectorApprovals(
                licence.subscriptionId,
                nowIso,
                ownerId,
              );
            if (
              pendingApprovals.length >= MAX_PENDING_APPROVALS_PER_SUBSCRIPTION
            ) {
              return jsonResponse(
                {
                  error: "limit_reached",
                  limit: MAX_PENDING_APPROVALS_PER_SUBSCRIPTION,
                  resource: "cloud_connector_approvals",
                },
                409,
              );
            }
            const endpointUrl = resolveConnectorEndpointUrl(connector);
            const approvalId = `ccapr_${randomUUID()}`;
            const argsDigest = computeApprovalArgsDigest({
              args,
              connectorId: connector.connectorId,
              connectorRevision: connector.revision,
              ...(conversationId ? { conversationId } : {}),
              ...(endpointUrl ? { endpointUrl } : {}),
              providerKind: connector.providerKind,
              toolName,
            });
            const encryptedArgsJson = encryptCloudApprovalPayload({
              approvalId,
              masterKey: connectorMasterKey,
              ownerId,
              payload: args,
              subscriptionId: licence.subscriptionId,
            });
            const approval: StoredCloudConnectorApprovalV1 = {
              approvalId,
              argsDigest,
              argsJson: encryptedArgsJson,
              connectorId: connector.connectorId,
              connectorName: connector.displayName,
              connectorRevision: connector.revision,
              ...(conversationId ? { conversationId } : {}),
              createdAt: nowIso,
              ...(endpointUrl ? { endpointUrl } : {}),
              expiresAt: new Date(nowMs + CLOUD_APPROVAL_TTL_MS).toISOString(),
              ownerId,
              providerKind: connector.providerKind,
              status: "pending",
              subscriptionId: licence.subscriptionId,
              summary: formatApprovalStorageSummary(
                connector.displayName,
                toolName,
              ),
              toolName,
              zdrRequired,
            };
            await options.storage.createCloudConnectorApproval(approval);
            await triggerBestEffortPush({
              kind: "approval_needed",
              ownerId,
              subscriptionId: licence.subscriptionId,
              targetId: approval.approvalId,
            });
            return jsonResponse(
              {
                approval: toPublicCloudConnectorApprovalView({
                  approval,
                  args,
                }),
                status: "approval_required",
              },
              202,
            );
          }

          let secret: string | undefined;
          let liveConnector = connector;
          if (connector.encryptedSecretJson) {
            if (!connectorMasterKey || connectorMasterKey.length < 32) {
              return jsonResponse(
                { error: "cloud_connectors_unconfigured" },
                503,
              );
            }
            try {
              const fresh = await ensureFreshConnectorAccessToken({
                connectorId: connector.connectorId,
                fetcher,
                masterKey: connectorMasterKey,
                now,
                ownerId,
                refreshLocks,
                storage: options.storage,
                subscriptionId: licence.subscriptionId,
              });
              secret = fresh.accessToken;
              liveConnector = fresh.connector;
            } catch (error) {
              return jsonResponse(
                {
                  error: "connector_execution_failed",
                  message:
                    error instanceof Error
                      ? error.message.slice(0, 200)
                      : "Could not refresh cloud connector access token.",
                },
                502,
              );
            }
          }

          try {
            const result = await executeCloudConnectorTool({
              args,
              connector: liveConnector,
              fetcher,
              now,
              ...(secret ? { secret } : {}),
              toolName,
            });
            return jsonResponse({
              ok: true,
              result,
              status: "completed",
            });
          } catch (error) {
            return jsonResponse(
              {
                error: "connector_execution_failed",
                message:
                  error instanceof Error
                    ? error.message.slice(0, 200)
                    : "Cloud connector tool call failed.",
              },
              error instanceof CloudConnectorExecutionError &&
                error.validationError
                ? 400
                : 502,
            );
          }
        }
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
      const nowIso = new Date(nowMs).toISOString();
      await options.storage.purgeExpiredSnapshots(nowIso);
      await options.storage.purgeExpiredCloudConnectorApprovals?.(nowIso);
      await options.storage.purgeExpiredCloudBriefingRuns?.(nowIso);
      await options.storage.purgeLapsedSubscriptions(
        new Date(nowMs - LAPSED_ACCOUNT_RETENTION_DAYS * DAY_MS).toISOString(),
      );
      await runDueCloudBriefings({
        ...(apnsSender ? { apnsSender } : {}),
        ...(options.checkSubscriptionEntitlement
          ? {
              checkSubscriptionEntitlement:
                options.checkSubscriptionEntitlement,
            }
          : {}),
        ...(fcmSender ? { fcmSender } : {}),
        fetcher: options.fetcher ?? fetch,
        googleCloudEnabled: options.googleCloudConnectorsEnabled === true,
        ...(options.cloudConnectorMasterKey
          ? { masterKey: options.cloudConnectorMasterKey.trim() }
          : {}),
        ...(options.maxBriefingsPerCronTick !== undefined
          ? { maxBatch: options.maxBriefingsPerCronTick }
          : {}),
        now,
        refreshLocks,
        storage: options.storage,
        ...(options.summarizeBriefing
          ? { summarizeBriefing: options.summarizeBriefing }
          : {}),
      });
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
