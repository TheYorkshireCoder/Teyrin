import { createPublicKey } from "node:crypto";

import type {
  CloudBriefingSummarizerV1,
  SubscriptionEntitlementCheckerV1,
} from "./cloud-briefings.js";
import { D1SyncStorageV1, type SyncD1Database } from "./d1-store.js";
import { createSyncHandler } from "./index.js";

export interface SyncWorkerEnvironment {
  /** Optional APNs key ID (10-char Apple developer key ID) for zero-content iOS push. */
  readonly APNS_KEY_ID?: string;
  /** Optional APNs PKCS#8 `.p8` private key PEM for zero-content iOS push. */
  readonly APNS_PRIVATE_KEY?: string;
  /** Optional Apple Developer Team ID for APNs ES256 JWT minting. */
  readonly APNS_TEAM_ID?: string;
  /** Optional APNs bundle topic (defaults to `com.teyrin.companion`). */
  readonly APNS_TOPIC?: string;
  /** Optional internal billing service base URL (e.g. `https://billing.teyrin.app`) for subscription entitlement checks. */
  readonly BILLING_INTERNAL_URL?: string;
  /** Optional AI Chief of Staff briefing summarizer endpoint URL. */
  readonly BRIEFING_SUMMARIZER_URL?: string;
  /** Secret (optional, min 32 chars). Encrypts opt-in cloud connector secrets, push tokens, pending approvals, and briefing configs/runs at rest. */
  readonly CLOUD_CONNECTOR_MASTER_KEY?: string;
  readonly DB: SyncD1Database;
  /** Optional Firebase service account JSON string for zero-content Android FCM HTTP v1 push. */
  readonly FCM_SERVICE_ACCOUNT_JSON?: string;
  /** Opt-in flag ("true") enabling Google Workspace cloud connectors after Google CASA Tier 2 covers sync.teyrin.app. */
  readonly GOOGLE_CLOUD_CONNECTORS_ENABLED?: string;
  /** Ed25519 SPKI public key PEM matching `teyrin-billing` licence issuer. */
  readonly LICENCE_PUBLIC_KEY: string;
  /** Shared internal bearer secret authenticating `services/sync` -> `services/billing` entitlement checks. */
  readonly SYNC_BILLING_INTERNAL_SECRET?: string;
}

export function buildBillingEntitlementChecker(
  env: SyncWorkerEnvironment,
  fetcher: typeof fetch = fetch,
): SubscriptionEntitlementCheckerV1 | undefined {
  const baseUrl = env.BILLING_INTERNAL_URL?.trim().replace(/\/+$/u, "");
  const secret = env.SYNC_BILLING_INTERNAL_SECRET?.trim();
  if (!baseUrl || !secret) return undefined;
  return async (subscriptionId: string) => {
    const endpoint = `${baseUrl}/v1/internal/subscriptions/${encodeURIComponent(subscriptionId)}/status`;
    let res: Response;
    try {
      res = await fetcher(endpoint, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${secret}`,
        },
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return {
        active: false,
        indeterminate: true,
        reason: "entitlement_network_error",
        status: "unavailable",
        transientError: true,
      };
    }
    // Finding 4: NEVER treat 401/403/404/429/5xx/redirect config or transient
    // billing errors as an ended plan! Only a verified 200 JSON payload from
    // billing may definitively pause a customer's briefings.
    if (!res.ok) {
      return {
        active: false,
        indeterminate: true,
        reason: `entitlement_http_${res.status}`,
        status: "unavailable",
        transientError: true,
      };
    }
    try {
      const parsed = (await res.json()) as {
        readonly active?: unknown;
        readonly inGrace?: unknown;
        readonly paidThrough?: unknown;
        readonly paidThroughMs?: unknown;
        readonly reason?: unknown;
        readonly revoked?: unknown;
        readonly status?: unknown;
      };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof parsed.active !== "boolean"
      ) {
        return {
          active: false,
          indeterminate: true,
          reason: "entitlement_parse_failed",
          status: "unavailable",
          transientError: true,
        };
      }
      const paidThroughMs =
        typeof parsed.paidThroughMs === "number"
          ? parsed.paidThroughMs
          : typeof parsed.paidThrough === "number"
            ? parsed.paidThrough
            : undefined;
      return {
        active: parsed.active === true,
        ...(parsed.inGrace === true ? { inGrace: true } : {}),
        ...(paidThroughMs !== undefined ? { paidThroughMs } : {}),
        ...(typeof parsed.reason === "string" && parsed.reason.trim()
          ? { reason: parsed.reason.trim() }
          : {}),
        ...(parsed.revoked === true ? { revoked: true } : {}),
        status:
          typeof parsed.status === "string" && parsed.status.trim()
            ? parsed.status.trim()
            : parsed.active === true
              ? "active"
              : "inactive",
      };
    } catch {
      return {
        active: false,
        indeterminate: true,
        reason: "entitlement_parse_failed",
        status: "unavailable",
        transientError: true,
      };
    }
  };
}

function buildBriefingSummarizer(
  env: SyncWorkerEnvironment,
): CloudBriefingSummarizerV1 | undefined {
  const endpoint = env.BRIEFING_SUMMARIZER_URL?.trim();
  const secret = env.SYNC_BILLING_INTERNAL_SECRET?.trim();
  if (!endpoint || !secret) return undefined;
  return async (input) => {
    try {
      const res = await fetch(endpoint, {
        body: JSON.stringify(input),
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) return null;
      const parsed = (await res.json()) as { readonly summary?: unknown };
      return typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : null;
    } catch {
      return null;
    }
  };
}

function buildHandler(
  env: SyncWorkerEnvironment,
  context?: { waitUntil(work: Promise<unknown>): void },
) {
  if (!env.LICENCE_PUBLIC_KEY?.includes("BEGIN PUBLIC KEY")) {
    throw new Error("LICENCE_PUBLIC_KEY is not configured.");
  }
  const apnsConfig =
    env.APNS_PRIVATE_KEY?.trim() &&
    env.APNS_KEY_ID?.trim() &&
    env.APNS_TEAM_ID?.trim()
      ? {
          keyId: env.APNS_KEY_ID.trim(),
          privateKeyPem: env.APNS_PRIVATE_KEY,
          teamId: env.APNS_TEAM_ID.trim(),
          ...(env.APNS_TOPIC?.trim() ? { topic: env.APNS_TOPIC.trim() } : {}),
        }
      : undefined;
  const checkSubscriptionEntitlement = buildBillingEntitlementChecker(env);
  const summarizeBriefing = buildBriefingSummarizer(env);
  return createSyncHandler({
    ...(apnsConfig ? { apnsConfig } : {}),
    ...(checkSubscriptionEntitlement ? { checkSubscriptionEntitlement } : {}),
    ...(env.CLOUD_CONNECTOR_MASTER_KEY
      ? { cloudConnectorMasterKey: env.CLOUD_CONNECTOR_MASTER_KEY }
      : {}),
    ...(env.FCM_SERVICE_ACCOUNT_JSON?.trim()
      ? { fcmServiceAccountJson: env.FCM_SERVICE_ACCOUNT_JSON }
      : {}),
    googleCloudConnectorsEnabled:
      env.GOOGLE_CLOUD_CONNECTORS_ENABLED === "true",
    licencePublicKey: createPublicKey(env.LICENCE_PUBLIC_KEY),
    storage: new D1SyncStorageV1(env.DB),
    ...(summarizeBriefing ? { summarizeBriefing } : {}),
    ...(context
      ? { waitUntil: (work: Promise<unknown>) => context.waitUntil(work) }
      : {}),
  });
}

export default {
  fetch(
    request: Request,
    env: SyncWorkerEnvironment,
    context?: { waitUntil(work: Promise<unknown>): void },
  ): Promise<Response> {
    return buildHandler(env, context).fetch(request);
  },
  scheduled(
    _event: unknown,
    env: SyncWorkerEnvironment,
    context: { waitUntil(work: Promise<unknown>): void },
  ): void {
    context.waitUntil(buildHandler(env, context).runScheduled());
  },
};
