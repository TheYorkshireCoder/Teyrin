import { createHash } from "node:crypto";
import { hostname } from "node:os";

import { assertPublicHttpsUrlSync } from "./mcp-oauth.js";

/**
 * Phase B — Desktop Opt-In Cloud Connector Promotion & Revocation.
 *
 * Security boundaries (AGENTS.md Rules 1–3):
 * - Explicit per-connector owner opt-in ONLY (`explicitOptIn: true` required).
 * - OAuth tokens and secrets are read strictly inside the main process and
 *   posted over HTTPS directly to `sync.teyrin.app/v1/cloud-connectors/:id/promote`.
 *   They NEVER cross IPC to the renderer, model prompts, tool outputs, or logs.
 * - Every request carries a personal cryptographic `X-Teyrin-Owner-Id` header
 *   (derived in main process from the owner's Recovery Key or persisted random
 *   owner secret) and `X-Teyrin-Platform` so Team colleagues are strictly isolated.
 * - Google Workspace remains strictly desktop-only by default unless an explicit
 *   CASA cloud flag (`TEYRIN_GOOGLE_CLOUD_CONNECTORS_ENABLED=true`) is enabled.
 * - Toggling off calls `POST /v1/cloud-connectors/:id/demote` first so any
 *   rotated OAuth refresh token is handed back to Desktop's OS secure storage
 *   before wiping the cloud record (falling back to `DELETE` for static keys
 *   or already-removed connectors).
 */

export type CloudConnectorProviderKindV1 =
  | "github"
  | "google_workspace"
  | "linear"
  | "microsoft_365"
  | "notion"
  | "remote_mcp"
  | "stripe";

export interface CloudConnectorOAuthBundleV1 {
  readonly accessToken: string;
  readonly clientId?: string;
  readonly expiresAt?: number | string;
  readonly refreshToken?: string;
  readonly scope?: string;
  readonly tokenEndpoint?: string;
}

export interface CloudConnectorToolDescriptorV1 {
  readonly description: string;
  readonly name: string;
  readonly readOnly: boolean;
}

export interface PromotedCloudConnectorViewV1 {
  readonly connectorId: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly endpointUrl?: string;
  readonly executionBadge: "Via Teyrin Cloud";
  readonly hasRefreshToken?: boolean;
  readonly hasSecret: boolean;
  readonly lastTestedAt?: string;
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly revision?: number;
  readonly tools: readonly CloudConnectorToolDescriptorV1[];
  readonly updatedAt: string;
  readonly zdrRequired: boolean;
}

export interface PromoteConnectorToCloudInputV1 {
  readonly connectorId: string;
  readonly deviceName?: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly endpointUrl?: string;
  readonly explicitOptIn: boolean;
  readonly fetcher?: typeof fetch;
  readonly googleCloudConnectorsEnabled?: boolean;
  readonly licenceToken: string;
  readonly oauthBundle?: CloudConnectorOAuthBundleV1;
  readonly ownerId?: string;
  readonly platform?: "linux" | "macos" | "windows";
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly secret?: string;
  readonly serviceUrl: string;
}

export interface PromoteConnectorToCloudResultV1 {
  readonly connector: PromotedCloudConnectorViewV1;
  readonly ok: true;
  readonly promoted: true;
}

export interface RevokeCloudConnectorInputV1 {
  readonly connectorId: string;
  readonly deviceName?: string;
  readonly fetcher?: typeof fetch;
  readonly licenceToken: string;
  readonly ownerId?: string;
  readonly platform?: "linux" | "macos" | "windows";
  /**
   * Required when the server returns an `oauthBundle` under two-phase demote
   * (`{ commitAfterSave: true }`). Must persist the returned credentials into
   * OS `safeStorage` and return `true` BEFORE Desktop calls `/demote-confirm`
   * to wipe the cloud copy. Returning `false` or throwing aborts confirmation
   * so the cloud sign-in is NEVER lost.
   */
  readonly saveHandedBackOAuthBundle?: (
    bundle: CloudConnectorOAuthBundleV1,
  ) => Promise<boolean>;
  readonly serviceUrl: string;
}

export interface RevokeCloudConnectorResultV1 {
  readonly connectorId: string;
  readonly deleted: true;
  readonly demoted?: boolean;
  readonly oauthBundle?: CloudConnectorOAuthBundleV1;
  readonly ok: true;
}

export interface MigrateCloudOwnerInputV1 {
  readonly deviceName?: string;
  readonly fetcher?: typeof fetch;
  readonly fromOwnerId: string;
  readonly licenceToken: string;
  readonly platform?: "linux" | "macos" | "windows";
  readonly serviceUrl: string;
  readonly targetOwnerId: string;
}

export interface MigrateCloudOwnerResultV1 {
  readonly migrated: {
    readonly approvals: number;
    readonly briefingRuns: number;
    readonly briefings: number;
    readonly connectors: number;
    readonly pushDevices: number;
  };
  readonly ok: true;
}

export class CloudOwnerMigrateError extends Error {
  public constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "CloudOwnerMigrateError";
  }
}

/** There is no copy in Teyrin Cloud, or not one that belongs to this owner. */
export class CloudConnectorNotFoundError extends Error {
  public override readonly name = "CloudConnectorNotFoundError";
}

export interface ListPromotedCloudConnectorsInputV1 {
  readonly deviceName?: string;
  readonly fetcher?: typeof fetch;
  readonly licenceToken: string;
  readonly ownerId?: string;
  readonly platform?: "linux" | "macos" | "windows";
  readonly serviceUrl: string;
}

export interface FetchCloudConnectorAccessTokenInputV1 {
  readonly connectorId: string;
  readonly deviceName?: string;
  readonly fetcher?: typeof fetch;
  readonly forceRefresh?: boolean;
  readonly licenceToken: string;
  readonly ownerId?: string;
  readonly platform?: "linux" | "macos" | "windows";
  readonly serviceUrl: string;
}

export interface CloudConnectorAccessTokenResultV1 {
  readonly accessToken: string;
  readonly connectorId: string;
  readonly expiresAt?: string;
  readonly ok: true;
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly refreshed: boolean;
  readonly revision?: number;
  readonly scope?: string;
}

const VALID_PROVIDER_KINDS: ReadonlySet<string> = new Set([
  "github",
  "google_workspace",
  "linear",
  "microsoft_365",
  "notion",
  "remote_mcp",
  "stripe",
]);

const VALID_CONNECTOR_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/u;
const VALID_OWNER_ID_RE = /^[A-Za-z0-9._:-]{16,80}$/u;

export const CLOUD_OWNER_ID_DOMAIN_PREFIX = "teyrin-owner-v1:";

/**
 * Derives a stable personal 64-hex `X-Teyrin-Owner-Id` from either the owner's
 * Cloud Sync Recovery Key (`TEYRIN-SYNC-...`, matching iOS/Android byte-for-byte)
 * or a persisted main-process 32-byte random owner secret.
 * Never exposed to the renderer or model prompts.
 */
export function deriveCloudOwnerId(recoveryKeyOrSecret: string): string {
  const trimmed = recoveryKeyOrSecret.trim();
  if (!trimmed) {
    throw new TypeError("Cloud owner derivation input must be non-empty.");
  }
  const normalized = trimmed.toUpperCase().startsWith("TEYRIN-SYNC-")
    ? trimmed.toUpperCase().replace(/\s+/gu, "")
    : trimmed;
  return createHash("sha256")
    .update(`${CLOUD_OWNER_ID_DOMAIN_PREFIX}${normalized}`, "utf8")
    .digest("hex");
}

/** Validates an `X-Teyrin-Owner-Id` header value before sending over HTTP. */
export function validateCloudOwnerId(raw: string): string {
  const trimmed = raw.trim();
  if (!VALID_OWNER_ID_RE.test(trimmed)) {
    throw new TypeError("Cloud owner identifier is invalid.");
  }
  return trimmed;
}

export const GOOGLE_CLOUD_CONNECTORS_FLAG_ENV =
  "TEYRIN_GOOGLE_CLOUD_CONNECTORS_ENABLED";

export function isValidCloudConnectorProviderKind(
  value: unknown,
): value is CloudConnectorProviderKindV1 {
  return typeof value === "string" && VALID_PROVIDER_KINDS.has(value);
}

/**
 * Fail-closed gate for Google Workspace cloud connector promotion until Google
 * CASA Tier 2 covers `sync.teyrin.app`.
 */
export function isGoogleCloudConnectorsEnabled(
  override?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (override === true) return true;
  if (override === false) return false;
  return env[GOOGLE_CLOUD_CONNECTORS_FLAG_ENV]?.trim().toLowerCase() === "true";
}

export function normalizeCloudConnectorId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "_")
    .replace(/^[^a-z0-9]+/u, "")
    .slice(0, 48);
  if (cleaned === "microsoft") return "microsoft_365";
  if (
    cleaned === "google" ||
    cleaned === "gmail" ||
    cleaned === "google_drive" ||
    cleaned === "google_calendar"
  ) {
    return "google_workspace";
  }
  if (!VALID_CONNECTOR_ID_RE.test(cleaned)) {
    throw new TypeError("Cloud connector identifier is invalid.");
  }
  return cleaned;
}

function defaultPlatform(): "linux" | "macos" | "windows" {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function defaultDeviceName(): string {
  const raw = hostname()
    .trim()
    .replace(/\.local$/iu, "");
  return (raw || "My computer").slice(0, 60);
}

function normalizeServiceOrigin(serviceUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(serviceUrl.trim());
  } catch {
    throw new TypeError("Cloud sync service URL is invalid.");
  }
  if (parsed.protocol !== "https:") {
    throw new TypeError("Cloud sync service URL must use HTTPS.");
  }
  return parsed.origin;
}

function buildAuthHeaders(input: {
  readonly deviceName?: string;
  readonly licenceToken: string;
  readonly ownerId?: string;
  readonly platform?: "linux" | "macos" | "windows";
}): Record<string, string> {
  const token = input.licenceToken.trim();
  if (!token) {
    throw new Error(
      "A Cloud Sync, Plus, or Pro subscription licence is required.",
    );
  }
  const ownerId =
    input.ownerId !== undefined
      ? validateCloudOwnerId(input.ownerId)
      : undefined;
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-Teyrin-Device-Name": (
      input.deviceName?.trim() || defaultDeviceName()
    ).slice(0, 60),
    ...(ownerId ? { "X-Teyrin-Owner-Id": ownerId } : {}),
    "X-Teyrin-Platform": input.platform ?? defaultPlatform(),
  };
}

function parseReturnedOAuthBundle(
  raw: unknown,
): CloudConnectorOAuthBundleV1 | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const accessToken =
    typeof obj["accessToken"] === "string" ? obj["accessToken"].trim() : "";
  if (!accessToken) return undefined;
  const refreshToken =
    typeof obj["refreshToken"] === "string" && obj["refreshToken"].trim()
      ? obj["refreshToken"].trim()
      : undefined;
  const clientId =
    typeof obj["clientId"] === "string" && obj["clientId"].trim()
      ? obj["clientId"].trim()
      : undefined;
  const scope =
    typeof obj["scope"] === "string" && obj["scope"].trim()
      ? obj["scope"].trim()
      : undefined;
  let tokenEndpoint: string | undefined;
  if (typeof obj["tokenEndpoint"] === "string" && obj["tokenEndpoint"].trim()) {
    try {
      tokenEndpoint = assertPublicHttpsUrlSync(
        obj["tokenEndpoint"].trim(),
        "OAuth token endpoint",
      ).toString();
    } catch {
      tokenEndpoint = undefined;
    }
  }
  const expiresAt =
    typeof obj["expiresAt"] === "number" && Number.isFinite(obj["expiresAt"])
      ? obj["expiresAt"]
      : typeof obj["expiresAt"] === "string" && obj["expiresAt"].trim()
        ? obj["expiresAt"].trim()
        : undefined;
  return {
    accessToken,
    ...(clientId ? { clientId } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(scope ? { scope } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
  };
}

function sanitizeOAuthBundle(
  bundle: CloudConnectorOAuthBundleV1,
): CloudConnectorOAuthBundleV1 {
  const accessToken = bundle.accessToken?.trim() ?? "";
  if (!accessToken) {
    throw new TypeError("OAuth bundle requires a non-empty accessToken.");
  }
  const tokenEndpoint = bundle.tokenEndpoint?.trim();
  if (tokenEndpoint) {
    assertPublicHttpsUrlSync(tokenEndpoint, "OAuth token endpoint");
  }
  const refreshToken = bundle.refreshToken?.trim();
  const clientId = bundle.clientId?.trim();
  const scope = bundle.scope?.trim();
  const expiresAt =
    typeof bundle.expiresAt === "number" && Number.isFinite(bundle.expiresAt)
      ? bundle.expiresAt
      : typeof bundle.expiresAt === "string" && bundle.expiresAt.trim()
        ? bundle.expiresAt.trim()
        : undefined;
  return {
    accessToken,
    ...(clientId ? { clientId } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(scope ? { scope } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
  };
}

async function readSafeErrorMessage(
  response: Response,
  fallback: string,
): Promise<{
  readonly code?: string;
  readonly deleted?: boolean;
  readonly message: string;
}> {
  try {
    const parsed = (await response.json()) as {
      readonly deleted?: unknown;
      readonly error?: unknown;
      readonly message?: unknown;
    };
    const code = typeof parsed.error === "string" ? parsed.error : undefined;
    const deleted =
      typeof parsed.deleted === "boolean" ? parsed.deleted : undefined;
    const msg =
      typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message.trim().slice(0, 240)
        : undefined;
    return {
      ...(code ? { code } : {}),
      ...(deleted !== undefined ? { deleted } : {}),
      message: msg ?? `${fallback} (HTTP ${response.status}).`,
    };
  } catch {
    return { message: `${fallback} (HTTP ${response.status}).` };
  }
}

/**
 * Atomically migrates all cloud connectors, approvals, briefings, briefing
 * runs, and push devices from `fromOwnerId` to `targetOwnerId` on Teyrin Cloud
 * (`POST /v1/cloud-owner/migrate`) BEFORE Desktop switches its active owner ID
 * (Finding 2).
 */
export async function migrateCloudOwner(
  input: MigrateCloudOwnerInputV1,
): Promise<MigrateCloudOwnerResultV1> {
  const fromOwnerId = validateCloudOwnerId(input.fromOwnerId);
  const targetOwnerId = validateCloudOwnerId(input.targetOwnerId);
  const serviceOrigin = normalizeServiceOrigin(input.serviceUrl);
  const fetcher = input.fetcher ?? fetch;
  const response = await fetcher(`${serviceOrigin}/v1/cloud-owner/migrate`, {
    body: JSON.stringify({ targetOwnerId }),
    headers: buildAuthHeaders({
      ...(input.deviceName ? { deviceName: input.deviceName } : {}),
      licenceToken: input.licenceToken,
      ownerId: fromOwnerId,
      ...(input.platform ? { platform: input.platform } : {}),
    }),
    method: "POST",
  });
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not migrate existing cloud connectors and briefings to your Cloud Sync identity",
    );
    throw new CloudOwnerMigrateError(response.status, err.message, err.code);
  }
  const parsed = (await response.json().catch(() => ({}))) as {
    readonly migrated?: Record<string, unknown>;
    readonly ok?: unknown;
  };
  if (parsed.ok !== true) {
    throw new CloudOwnerMigrateError(
      502,
      "Teyrin Cloud returned an unexpected owner migration response.",
    );
  }
  const counts = parsed.migrated ?? {};
  const countOf = (key: string): number =>
    typeof counts[key] === "number" && Number.isFinite(counts[key])
      ? counts[key]
      : 0;
  return {
    migrated: {
      approvals: countOf("approvals"),
      briefingRuns: countOf("briefingRuns"),
      briefings: countOf("briefings"),
      connectors: countOf("connectors"),
      pushDevices: countOf("pushDevices"),
    },
    ok: true,
  };
}

/**
 * Promotes a desktop-connected hosted service into Teyrin Cloud so the owner's
 * linked phone can use it via Teyrin Cloud when this computer is off.
 *
 * Requires explicit opt-in (`explicitOptIn: true`) and enforces the Google
 * Workspace CASA cloud gate locally as well as on the sync service.
 */
export async function promoteConnectorToCloud(
  input: PromoteConnectorToCloudInputV1,
): Promise<PromoteConnectorToCloudResultV1> {
  if (input.explicitOptIn !== true) {
    throw new Error(
      "Promoting a connector to Teyrin Cloud requires explicit opt-in.",
    );
  }
  if (!isValidCloudConnectorProviderKind(input.providerKind)) {
    throw new TypeError("Unsupported cloud connector provider kind.");
  }
  if (
    input.providerKind === "google_workspace" &&
    !isGoogleCloudConnectorsEnabled(input.googleCloudConnectorsEnabled)
  ) {
    throw new Error(
      "Google Workspace stays desktop-only until Google Cloud (CASA) verification is enabled.",
    );
  }

  const connectorId = normalizeCloudConnectorId(input.connectorId);
  const serviceOrigin = normalizeServiceOrigin(input.serviceUrl);

  let endpointUrl: string | undefined;
  if (input.providerKind === "remote_mcp") {
    const rawEndpoint = input.endpointUrl?.trim() ?? "";
    if (!rawEndpoint) {
      throw new TypeError(
        "Remote MCP cloud promotion requires a public HTTPS endpoint URL.",
      );
    }
    const parsedEndpoint = assertPublicHttpsUrlSync(
      rawEndpoint,
      "Remote MCP endpoint URL",
    );
    if (parsedEndpoint.port && parsedEndpoint.port !== "443") {
      throw new TypeError(
        "Remote MCP cloud connectors must use standard HTTPS port 443.",
      );
    }
    endpointUrl = parsedEndpoint.href;
  }

  const oauthBundle = input.oauthBundle
    ? sanitizeOAuthBundle(input.oauthBundle)
    : undefined;
  const secret = input.secret?.trim() || undefined;
  if (!oauthBundle && !secret) {
    throw new Error(
      "Connect and sign in to this service on your computer before enabling phone cloud access.",
    );
  }

  const body: Record<string, unknown> = {
    ...(input.displayName?.trim()
      ? { displayName: input.displayName.trim().slice(0, 80) }
      : {}),
    enabled: input.enabled !== false,
    ...(endpointUrl ? { endpointUrl } : {}),
    explicitOptIn: true,
    ...(oauthBundle ? { oauthBundle } : {}),
    providerKind: input.providerKind,
    ...(secret ? { secret } : {}),
  };

  const fetcher = input.fetcher ?? fetch;
  const response = await fetcher(
    `${serviceOrigin}/v1/cloud-connectors/${encodeURIComponent(connectorId)}/promote`,
    {
      body: JSON.stringify(body),
      headers: buildAuthHeaders(input),
      method: "POST",
    },
  );
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not enable cloud connector access",
    );
    if (err.code === "google_cloud_connectors_disabled") {
      throw new Error(
        "Google Workspace stays desktop-only until Google Cloud (CASA) verification is enabled on Teyrin Cloud.",
      );
    }
    throw new Error(err.message);
  }
  const parsed = (await response.json()) as {
    readonly connector?: PromotedCloudConnectorViewV1;
    readonly ok?: boolean;
    readonly promoted?: boolean;
  };
  if (!parsed.connector || parsed.ok !== true) {
    throw new Error("Teyrin Cloud returned an unexpected promotion response.");
  }
  return {
    connector: parsed.connector,
    ok: true,
    promoted: true,
  };
}

/**
 * Demotes and removes a promoted connector from Teyrin Cloud using safe
 * two-phase handback (Smaller Point #1 & Finding 2):
 *
 * 1. Calls `POST /v1/cloud-connectors/:id/demote` with `{ commitAfterSave: true }`
 *    so any rotated OAuth refresh token held in the Single-Authority Cloud Token
 *    Vault is returned WITHOUT deleting the cloud record yet.
 * 2. If an `oauthBundle` is returned, saves it into Desktop `safeStorage` via
 *    `saveHandedBackOAuthBundle` and explicitly verifies `saved === true`.
 *    If local save fails or returns `false`, throws WITHOUT calling
 *    `/demote-confirm` so the cloud sign-in is NEVER lost.
 * 3. ONLY AFTER local save succeeds, calls `POST /v1/cloud-connectors/:id/demote-confirm`
 *    with `{ commitToken }` to atomically delete the cloud copy.
 * 4. If `/demote`, `/demote-confirm`, or fallback `DELETE` returns 404 or
 *    `deleted: false`, throws a clear error instead of reporting fake success.
 */
export async function revokeCloudConnector(
  input: RevokeCloudConnectorInputV1,
): Promise<RevokeCloudConnectorResultV1> {
  const connectorId = normalizeCloudConnectorId(input.connectorId);
  const serviceOrigin = normalizeServiceOrigin(input.serviceUrl);
  const fetcher = input.fetcher ?? fetch;
  const headers = buildAuthHeaders(input);

  const demoteResponse = await fetcher(
    `${serviceOrigin}/v1/cloud-connectors/${encodeURIComponent(connectorId)}/demote`,
    {
      body: JSON.stringify({ commitAfterSave: true }),
      headers,
      method: "POST",
    },
  );
  if (demoteResponse.ok) {
    const parsed = (await demoteResponse.json().catch(() => ({}))) as {
      readonly commitToken?: unknown;
      readonly deleted?: unknown;
      readonly oauthBundle?: unknown;
    };
    const oauthBundle = parseReturnedOAuthBundle(parsed.oauthBundle);
    const commitToken =
      typeof parsed.commitToken === "string" && parsed.commitToken.trim()
        ? parsed.commitToken.trim()
        : undefined;

    if (commitToken && parsed.deleted !== true) {
      if (oauthBundle) {
        if (!input.saveHandedBackOAuthBundle) {
          throw new Error(
            "Could not save the returned sign-in credentials to this computer's secure storage before removing the cloud copy.",
          );
        }
        const saved = await input.saveHandedBackOAuthBundle(oauthBundle);
        if (saved !== true) {
          throw new Error(
            "Could not save the returned sign-in credentials to this computer's secure storage. Your cloud copy was kept intact so you stay signed in — try again or sign in locally first.",
          );
        }
      }

      const confirmResponse = await fetcher(
        `${serviceOrigin}/v1/cloud-connectors/${encodeURIComponent(connectorId)}/demote-confirm`,
        {
          body: JSON.stringify({ commitToken }),
          headers,
          method: "POST",
        },
      );
      if (confirmResponse.status === 404) {
        throw new CloudConnectorNotFoundError(
          "This connector was not found in Teyrin Cloud — nothing was removed. Check your Cloud Sync recovery key or refresh your connections.",
        );
      }
      if (!confirmResponse.ok) {
        const confirmErr = await readSafeErrorMessage(
          confirmResponse,
          "Could not confirm removal of cloud connector credentials",
        );
        throw new Error(confirmErr.message);
      }
      const confirmParsed = (await confirmResponse
        .json()
        .catch(() => ({}))) as {
        readonly deleted?: unknown;
      };
      if (confirmParsed.deleted === false) {
        throw new Error(
          "Teyrin Cloud did not confirm removal of this cloud connector — nothing was removed.",
        );
      }
      return {
        connectorId,
        deleted: true,
        demoted: true,
        ...(oauthBundle ? { oauthBundle } : {}),
        ok: true,
      };
    }

    if (parsed.deleted === false) {
      throw new Error(
        "Teyrin Cloud did not confirm removal of this cloud connector — nothing was removed.",
      );
    }
    if (oauthBundle && input.saveHandedBackOAuthBundle) {
      const saved = await input.saveHandedBackOAuthBundle(oauthBundle);
      if (saved !== true) {
        throw new Error(
          "Removed cloud copy, but could not save the returned sign-in credentials to this computer's secure storage. Please sign in again on this computer.",
        );
      }
    }
    return {
      connectorId,
      deleted: true,
      demoted: true,
      ...(oauthBundle ? { oauthBundle } : {}),
      ok: true,
    };
  }

  const demoteErr = await readSafeErrorMessage(
    demoteResponse,
    "Could not remove cloud connector credentials",
  );
  if (
    demoteResponse.status === 404 &&
    (demoteErr.code === "connector_not_found" || demoteErr.deleted === false)
  ) {
    throw new CloudConnectorNotFoundError(
      "This connector was not found in Teyrin Cloud — nothing was removed. Check your Cloud Sync recovery key or refresh your connections.",
    );
  }
  const shouldFallbackToDelete =
    demoteResponse.status === 404 ||
    demoteResponse.status === 405 ||
    demoteResponse.status === 501 ||
    (demoteResponse.status === 403 &&
      demoteErr.code === "static_secret_not_exportable");
  if (!shouldFallbackToDelete) {
    throw new Error(demoteErr.message);
  }

  const response = await fetcher(
    `${serviceOrigin}/v1/cloud-connectors/${encodeURIComponent(connectorId)}`,
    {
      headers,
      method: "DELETE",
    },
  );
  if (response.status === 404) {
    throw new CloudConnectorNotFoundError(
      "This connector was not found in Teyrin Cloud — nothing was removed. Check your Cloud Sync recovery key or refresh your connections.",
    );
  }
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not remove cloud connector credentials",
    );
    throw new Error(err.message);
  }
  const deleteParsed = (await response.json().catch(() => ({}))) as {
    readonly deleted?: unknown;
  };
  if (deleteParsed.deleted === false) {
    throw new CloudConnectorNotFoundError(
      "This connector was not found in Teyrin Cloud — nothing was removed.",
    );
  }
  return {
    connectorId,
    deleted: true,
    ok: true,
  };
}

/** Lists promoted cloud connectors (public metadata only; never secrets). */
export async function listPromotedCloudConnectors(
  input: ListPromotedCloudConnectorsInputV1,
): Promise<readonly PromotedCloudConnectorViewV1[]> {
  const serviceOrigin = normalizeServiceOrigin(input.serviceUrl);
  const fetcher = input.fetcher ?? fetch;
  const response = await fetcher(`${serviceOrigin}/v1/cloud-connectors`, {
    headers: buildAuthHeaders(input),
    method: "GET",
  });
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not check cloud connector status",
    );
    throw new Error(err.message);
  }
  const parsed = (await response.json()) as {
    readonly connectors?: readonly PromotedCloudConnectorViewV1[];
  };
  return Array.isArray(parsed.connectors) ? parsed.connectors : [];
}

/**
 * Requests a short-lived access token from Teyrin's Single-Authority Cloud
 * Token Vault (`POST /v1/cloud-connectors/:id/access-token`) so Desktop and
 * Mobile can share a promoted connector without racing on rotating refresh
 * tokens. Never returns a refresh token.
 */
export async function fetchCloudConnectorAccessToken(
  input: FetchCloudConnectorAccessTokenInputV1,
): Promise<CloudConnectorAccessTokenResultV1> {
  const connectorId = normalizeCloudConnectorId(input.connectorId);
  const serviceOrigin = normalizeServiceOrigin(input.serviceUrl);
  const fetcher = input.fetcher ?? fetch;
  const response = await fetcher(
    `${serviceOrigin}/v1/cloud-connectors/${encodeURIComponent(connectorId)}/access-token`,
    {
      body: JSON.stringify(
        input.forceRefresh === true ? { forceRefresh: true } : {},
      ),
      headers: buildAuthHeaders(input),
      method: "POST",
    },
  );
  if (!response.ok) {
    const err = await readSafeErrorMessage(
      response,
      "Could not fetch access token from Teyrin Cloud",
    );
    throw new Error(err.message);
  }
  const parsed = (await response.json()) as {
    readonly accessToken?: unknown;
    readonly connectorId?: unknown;
    readonly expiresAt?: unknown;
    readonly ok?: unknown;
    readonly providerKind?: unknown;
    readonly refreshed?: unknown;
    readonly revision?: unknown;
    readonly scope?: unknown;
  };
  if (
    parsed.ok !== true ||
    typeof parsed.accessToken !== "string" ||
    !parsed.accessToken.trim() ||
    !isValidCloudConnectorProviderKind(parsed.providerKind)
  ) {
    throw new Error(
      "Teyrin Cloud returned an invalid cloud connector access token response.",
    );
  }
  return {
    accessToken: parsed.accessToken,
    connectorId:
      typeof parsed.connectorId === "string" ? parsed.connectorId : connectorId,
    ...(typeof parsed.expiresAt === "string"
      ? { expiresAt: parsed.expiresAt }
      : {}),
    ok: true,
    providerKind: parsed.providerKind,
    refreshed: parsed.refreshed === true,
    ...(typeof parsed.revision === "number"
      ? { revision: parsed.revision }
      : {}),
    ...(typeof parsed.scope === "string" ? { scope: parsed.scope } : {}),
  };
}
