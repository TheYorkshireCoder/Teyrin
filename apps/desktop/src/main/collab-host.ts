import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

import type * as CollabProtocolModule from "@teyrin/collab-protocol" with {
  "resolution-mode": "import",
};
import type {
  CollabActionKindV1,
  CollabApprovalProposalV1,
  CollabAuthorV1,
  CollabClassificationV1,
  CollabHostingModeV1,
  CollabHostStatusV1,
  CollabPreviewV1,
  CollabProjectResourceGrantsV1,
  CollabRoleV1,
  CollabSyncEventV1,
  CollabSyncPayloadV1,
} from "@teyrin/collab-protocol" with { "resolution-mode": "import" };
import type { CanonicalScopeV2 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type {
  LocalStateProfileKeyProvider,
  LocalStateStore as LocalStateStoreType,
} from "@teyrin/local-state" with { "resolution-mode": "import" };

import {
  confineToWorkspace,
  evaluateCollaboratorAction,
  isExternalTool,
  isSandboxTool,
  type CollabEvaluationV1,
  type CollabExternalToolV1,
  type CollabSandboxToolV1,
} from "./collab-grants.js";
import { trackTeyrinLoopbackServer } from "./teyrin-loopback-ports.js";
import { writePrivateFile } from "./private-files.js";

/**
 * Stages C3-C5: PC-hosted live workspace for shared Teyrin projects.
 *
 * The owner's desktop runs an authenticated HTTP/SSE bridge bound to the
 * loopback interface only; a Tailscale Funnel or Cloudflare Tunnel exposes it
 * to invited guests. Everything a guest does is judged in this process against
 * the project's resource manifest (`collab-grants.ts`):
 *
 * - Host AI keys and OAuth tokens never enter this module. Sandbox and
 *   external work goes through injected executors that live in main.
 * - Guest keys are refused on arrival and never stored or logged.
 * - Roles come only from the invite the owner issued; guest input cannot
 *   change roles, grants or approval state.
 * - Consequential actions queue as proposals the owner approves on the
 *   desktop; trusted collaborators only skip that for scoped feature work.
 */

export const COLLAB_HOST_TABLE = "collab_host_v1" as const;
export const COLLAB_HOST_RESOURCE_ID = "state" as const;
export const COLLAB_HOST_MAX_EVENTS = 1_000;
export const COLLAB_HOST_MAX_AUDIT = 500;
export const COLLAB_HOST_MAX_PROPOSALS = 200;
export const COLLAB_HOST_MAX_IDEMPOTENCY = 500;
export const COLLAB_HOST_MAX_MEMBERS = 100;
export const COLLAB_HOST_MAX_ACTIVE_INVITES = 50;

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SYNC_PAGE_LIMIT = 500;
const MAX_TOOL_OUTPUT_CHARS = 200_000;
const MAX_TERMINAL_CHUNK_CHARS = 20_000;
const DEFAULT_KEEP_ALIVE_MS = 25_000;
const PERSIST_DEBOUNCE_MS = 200;

type CollabProtocol = typeof CollabProtocolModule;

// --- Public types ------------------------------------------------------------

export interface CollabHostEncryptionAdapterV1 {
  readonly available: () => boolean;
  readonly encrypt: (plaintext: string) => Buffer;
  readonly decrypt: (encrypted: Buffer) => string;
}

export interface CollabSandboxRequestV1 {
  readonly tool: CollabSandboxToolV1;
  readonly projectId: string;
  readonly roomId: string;
  readonly runId: string;
  /** Absolute workspace root bound to this project. */
  readonly workspaceRoot: string;
  /** Absolute, confined path for file tools (symlink-free, inside the root). */
  readonly resolvedPath?: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly actor: CollabAuthorV1;
  readonly signal: AbortSignal;
  readonly onOutput: (chunk: {
    readonly stream: "stdout" | "stderr";
    readonly text: string;
  }) => void;
}

export interface CollabSandboxResultV1 {
  readonly output: string;
  readonly diff?: {
    readonly path: string;
    readonly unifiedDiff: string;
    readonly checkpointId?: string;
  };
}

/** Runs sandbox tools inside the project's isolated workspace (never the host shell). */
export interface CollabSandboxExecutorV1 {
  execute(request: CollabSandboxRequestV1): Promise<CollabSandboxResultV1>;
}

export interface CollabExternalRequestV1 {
  readonly tool: CollabExternalToolV1;
  readonly projectId: string;
  readonly roomId: string;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly grants: CollabProjectResourceGrantsV1;
  readonly workspaceRoot?: string;
  readonly actor: CollabAuthorV1;
  /** `host` = owner clicked Approve; `grant` = scoped trusted auto-approval. */
  readonly approvedBy: "host" | "grant";
  readonly signal: AbortSignal;
}

/**
 * Executes approved external writes (git push, PR, Cloudflare deploy,
 * Supabase SQL) with host credentials held in main. The idempotency key and
 * payload digest are meant for `ToolWriteGate` / `ActionLedgerV1`.
 */
export interface CollabExternalExecutorV1 {
  execute(
    request: CollabExternalRequestV1,
  ): Promise<{ readonly output: string }>;
}

/** Something in a project that an owner can share. */
export interface CollabItemV1 {
  readonly id: string;
  readonly kind: "chat" | "file";
  readonly title: string;
  readonly updatedAt: string;
  /** For a document Teyrin made: the chats it came from. */
  readonly chatIds?: readonly string[];
  /** Files only. */
  readonly fileName?: string;
  readonly sizeBytes?: number;
  /** Added by the owner, so shared only if they tick it themself. */
  readonly uploaded?: boolean;
}

export interface CollabChatV1 {
  readonly title: string;
  readonly messages: readonly {
    readonly role: "assistant" | "user";
    readonly content: string;
  }[];
}

/** Reads a project's own chats and files. Never returns private ones. */
export interface CollabContentProviderV1 {
  list(projectId: string): readonly CollabItemV1[];
  readChat(projectId: string, chatId: string): Promise<CollabChatV1>;
  readFile(
    projectId: string,
    fileId: string,
  ): {
    readonly bytes: Uint8Array;
    readonly fileName: string;
    readonly mimeType: string;
  };
}

/** What the owner has chosen to share. */
export interface CollabSharedItemsV1 {
  readonly included: readonly string[];
  readonly excluded: readonly string[];
  /** Whether chats and documents made from now on are shared as well. */
  readonly newItems: boolean;
}

export type ShareLinkStateV1 =
  "connecting" | "off" | "offline" | "online" | "unavailable";

/** How guests reach this computer. See collab-share-link.ts. */
export interface CollabShareLinkProviderV1 {
  readonly state: ShareLinkStateV1;
  address(): Promise<{
    readonly fingerprint: string;
    readonly linkId: string;
    readonly pageUrl: string;
  }>;
  sync(): Promise<void>;
}

export interface CollabHostChangeV1 {
  readonly projectId: string;
  readonly reason:
    | "proposal_created"
    | "proposal_resolved"
    | "invite_changed"
    | "member_joined"
    | "host_status"
    | "share_updated"
    | "message"
    | "audit";
}

export interface CollabHostServiceOptionsV1 {
  readonly userDataDirectory: string;
  readonly scope: CanonicalScopeV2;
  readonly ownerDisplayName?: string;
  readonly encryption?: CollabHostEncryptionAdapterV1;
  readonly keyProvider?: LocalStateProfileKeyProvider;
  readonly sandboxExecutor?: CollabSandboxExecutorV1;
  readonly externalExecutor?: CollabExternalExecutorV1;
  readonly now?: () => Date;
  /** Origins allowed to call the bridge from a browser (guest web app). */
  readonly allowedOrigins?: readonly string[];
  readonly keepAliveMs?: number;
  /**
   * HTTP client for the Cloud Relay calls (room, invites, host status).
   * Defaults to the global `fetch`; tests inject an in-process relay.
   */
  readonly fetchImplementation?: typeof fetch;
  /**
   * Sent as `X-Relay-Admin-Key` when creating a room on a relay that requires
   * one. Stays in the main process; never shown to guests or the renderer.
   */
  readonly relayRoomCreationKey?: string;
  /** Fired for every room event so a Hybrid relay can mirror it. */
  readonly onRoomEvent?: (projectId: string, event: CollabSyncEventV1) => void;
  /** Without one, a share holds messages but no chats or files. */
  readonly content?: CollabContentProviderV1;
  /** Asked for each time, because the two are made for each other. */
  readonly shareLink?: () => CollabShareLinkProviderV1 | undefined;
  readonly onChanged?: (change: CollabHostChangeV1) => void;
}

export interface CollabShareInputV1 {
  readonly projectId: string;
  readonly projectName: string;
  readonly hostingMode: CollabHostingModeV1;
  readonly relayUrl?: string;
  readonly hostUrl?: string;
  readonly grants?: CollabProjectResourceGrantsV1;
  /** Absolute folder the project's coding sandbox is bound to. */
  readonly workspaceRoot?: string;
  /** Left as it was when missing. Nothing is shared until this is set. */
  readonly shared?: CollabSharedItemsV1;
}

export interface CollabInviteInputV1 {
  readonly projectId: string;
  readonly role: CollabRoleV1;
  readonly expiresInHours: number;
  readonly label?: string;
}

export interface CollabInviteViewV1 {
  readonly id: string;
  readonly role: CollabRoleV1;
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly revokedAt?: string;
  readonly expired: boolean;
  readonly active: boolean;
  readonly memberCount: number;
}

export interface CollabMemberViewV1 {
  readonly id: string;
  readonly displayName: string;
  readonly role: CollabRoleV1;
  readonly joinedAt: string;
  readonly inviteId: string;
  readonly connected: boolean;
  readonly removed: boolean;
}

export interface CollabShareViewV1 {
  readonly projectId: string;
  readonly roomId: string;
  readonly name: string;
  readonly hostingMode: CollabHostingModeV1;
  readonly relayUrl?: string;
  readonly hostUrl?: string;
  readonly grants?: CollabProjectResourceGrantsV1;
  readonly workspaceBound: boolean;
  readonly hostStatus: CollabHostStatusV1;
  readonly paused: boolean;
  readonly createdAt: string;
  readonly invites: readonly CollabInviteViewV1[];
  readonly members: readonly CollabMemberViewV1[];
  readonly shared?: CollabSharedItemsV1;
  readonly link: ShareLinkStateV1;
  /** Messages from guests since the owner last looked. */
  readonly unreadMessages: number;
}

export interface CollabRoomMessageV1 {
  readonly id: string;
  readonly at: string;
  readonly authorName: string;
  readonly fromOwner: boolean;
  readonly text: string;
}

export type CollabAuditOutcomeV1 =
  | "allowed"
  | "denied"
  | "queued"
  | "approved"
  | "rejected"
  | "executed"
  | "failed"
  | "stopped"
  | "info";

export interface CollabAuditEntryV1 {
  readonly id: string;
  readonly at: string;
  readonly projectId: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly actorRole: CollabRoleV1;
  readonly action: string;
  readonly target: string;
  readonly outcome: CollabAuditOutcomeV1;
  readonly payloadDigest?: string;
  readonly detail?: string;
}

export interface CollabAuditInputV1 {
  readonly projectId: string;
  readonly actor:
    | "host"
    | {
        readonly id: string;
        readonly displayName: string;
        readonly role: CollabRoleV1;
      };
  readonly action: string;
  readonly target?: string;
  readonly outcome: CollabAuditOutcomeV1;
  readonly payloadDigest?: string;
  readonly detail?: string;
}

export interface CollabProposalViewV1 extends CollabApprovalProposalV1 {
  readonly tool: string;
  readonly reason: string;
  readonly executionError?: string;
}

export interface CollabHostStateV1 {
  readonly share: CollabShareViewV1;
  readonly pendingProposals: readonly CollabProposalViewV1[];
  readonly resolvedProposals: readonly CollabProposalViewV1[];
  readonly audit: readonly CollabAuditEntryV1[];
  readonly activeRuns: readonly {
    readonly runId: string;
    readonly tool: string;
    readonly actorName: string;
    readonly startedAt: string;
  }[];
  readonly latestSeq: number;
  readonly messages: readonly CollabRoomMessageV1[];
  readonly server: CollabHostAddressV1 | null;
}

export interface CollabHostAddressV1 {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export class CollabHostError extends Error {
  public constructor(
    public readonly code:
      | "not_found"
      | "invalid_request"
      | "non_loopback"
      | "conflict"
      | "unavailable"
      | "forbidden",
    message: string,
  ) {
    super(message);
    this.name = "CollabHostError";
  }
}

class HttpError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

// --- Persisted shapes --------------------------------------------------------

interface InviteRecord {
  id: string;
  tokenHash: string;
  role: CollabRoleV1;
  label: string;
  createdAt: string;
  expiresAt: string;
  revoked: boolean;
  revokedAt?: string;
  /** Id of the same invite on the Cloud Relay (cloud/hybrid rooms only). */
  relayInviteId?: string;
  /** Revoked here but the relay has not confirmed yet; retried on revoke. */
  relayRevokePending?: boolean;
}

/** The Cloud Relay's side of a cloud/hybrid room. Stored encrypted at rest. */
interface RelayLink {
  /** Normalised origin of the relay this room lives on. */
  url: string;
  /** The relay's authoritative room id, shared with the desktop record. */
  roomId: string;
  /** Host credential for the relay. Never leaves the main process. */
  hostToken: string;
}

interface MemberRecord {
  id: string;
  displayName: string;
  role: CollabRoleV1;
  joinedAt: string;
  inviteId: string;
  removed: boolean;
}

interface SessionRecord {
  /** SHA-256 of the session token; the raw token is shown to the guest once. */
  hash: string;
  memberId: string;
  inviteId: string;
  expiresAt: string;
}

interface ProposalRecord {
  id: string;
  roomId: string;
  idempotencyKey: string;
  payloadDigest: string;
  actor: CollabAuthorV1;
  actionKind: CollabActionKindV1;
  target: string;
  preview: CollabPreviewV1;
  status: CollabApprovalProposalV1["status"];
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  tool: CollabExternalToolV1;
  reason: string;
  payload: Record<string, unknown>;
  executionError?: string;
}

interface IdempotencyRecord {
  digest: string;
  httpStatus: number;
  status: "ok" | "error" | "pending_approval";
  proposalId?: string;
  output?: string;
  error?: string;
}

interface RoomRecord {
  projectId: string;
  roomId: string;
  name: string;
  hostingMode: CollabHostingModeV1;
  relayUrl?: string;
  hostUrl?: string;
  grants?: CollabProjectResourceGrantsV1;
  workspaceRoot?: string;
  relay?: RelayLink;
  paused: boolean;
  createdAt: string;
  invites: InviteRecord[];
  members: MemberRecord[];
  sessions: SessionRecord[];
  events: CollabSyncEventV1[];
  seq: number;
  proposals: ProposalRecord[];
  audit: CollabAuditEntryV1[];
  idempotency: Record<string, IdempotencyRecord>;
  shared?: CollabSharedItemsV1;
  /** The last event the owner has seen in Teyrin. */
  ownerReadSeq?: number;
}

interface PersistedCollabHostStateV1 {
  readonly schemaVersion: 1;
  readonly rooms: RoomRecord[];
}

interface Subscriber {
  readonly roomId: string;
  readonly inviteId: string;
  readonly memberId: string;
  readonly res: ServerResponse;
  readonly timer: NodeJS.Timeout;
  closed: boolean;
}

interface ActiveRun {
  readonly runId: string;
  readonly projectId: string;
  readonly roomId: string;
  readonly inviteId?: string;
  readonly tool: string;
  readonly actorName: string;
  readonly startedAt: string;
  readonly controller: AbortController;
}

interface MappedTool {
  target: string;
  branch?: string | undefined;
  environment?: string | undefined;
  sql?: string | undefined;
  force?: boolean | undefined;
}

class StoppedError extends Error {
  public constructor() {
    super("Stopped by the host.");
    this.name = "StoppedError";
  }
}

// --- Secret hygiene ----------------------------------------------------------

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bsbp_[a-f0-9]{30,}/g,
  /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\bty[is]_[A-Za-z0-9_-]{20,}/g,
];

const SECRET_KEY_FRAGMENTS: readonly string[] = [
  "apikey",
  "secret",
  "password",
  "privatekey",
  "authorization",
  "token",
  "bearer",
  "credential",
];

/** Replaces anything that looks like a credential. Used for chat, output and logs. */
export function redactCollabSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out;
}

function looksLikeSecret(text: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    const found = pattern.test(text);
    pattern.lastIndex = 0;
    return found;
  });
}

function assertNoGuestSecrets(value: unknown, depth = 0): void {
  if (depth > 8)
    throw new HttpError(400, "invalid_request", "Too deeply nested.");
  if (typeof value === "string") {
    if (looksLikeSecret(value)) {
      throw new HttpError(
        400,
        "secret_rejected",
        "The request contains something that looks like an API key or token. The host never accepts or stores guest keys.",
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 1_000))
      assertNoGuestSecrets(item, depth + 1);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      const compact = key.toLowerCase().replace(/[^a-z0-9]+/g, "");
      if (SECRET_KEY_FRAGMENTS.some((fragment) => compact.includes(fragment))) {
        throw new HttpError(
          400,
          "secret_rejected",
          `The field "${key}" looks like a credential. The host never accepts or stores guest keys.`,
        );
      }
      assertNoGuestSecrets(entry, depth + 1);
    }
  }
}

// --- URL and link helpers ----------------------------------------------------

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function normalizeShareUrl(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 2_000) {
    throw new CollabHostError("invalid_request", `${name} is not a valid URL.`);
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new CollabHostError("invalid_request", `${name} is not a valid URL.`);
  }
  if (url.username || url.password) {
    throw new CollabHostError(
      "invalid_request",
      `${name} must not contain credentials.`,
    );
  }
  const secure = url.protocol === "https:";
  const localDev = url.protocol === "http:" && isLoopbackHostname(url.hostname);
  if (!secure && !localDev) {
    throw new CollabHostError(
      "invalid_request",
      `${name} must use https (http is only allowed for localhost).`,
    );
  }
  return url.origin;
}

/**
 * Builds the link the owner copies. The raw token sits in the URL fragment so
 * it is never sent to a server or written to access logs, and only its SHA-256
 * hash is stored on disk.
 */
export function buildInviteLink(input: {
  readonly relayUrl?: string;
  readonly hostUrl?: string;
  readonly roomId: string;
  readonly rawToken: string;
}): string {
  const relay = normalizeShareUrl(input.relayUrl, "relayUrl");
  const host = normalizeShareUrl(input.hostUrl, "hostUrl");
  const base = relay ?? host;
  if (!base) {
    throw new CollabHostError(
      "invalid_request",
      "Add a Cloud Relay URL or a Live Tunnel URL before creating invites.",
    );
  }
  if (!input.roomId || !input.rawToken) {
    throw new CollabHostError(
      "invalid_request",
      "Room and token are required.",
    );
  }
  // Same keys the guest web app reads (`relay`, `host`, `room`, `token`).
  const fragment = new URLSearchParams();
  if (relay) fragment.set("relay", relay);
  if (host) fragment.set("host", host);
  fragment.set("room", input.roomId);
  fragment.set("token", input.rawToken);
  return `${base}/#${fragment.toString()}`;
}

export function assertLoopbackBind(host: string): void {
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new CollabHostError(
      "non_loopback",
      "The live workspace bridge only binds to the loopback interface (127.0.0.1).",
    );
  }
}

function isLoopbackAddress(address: string | undefined): boolean {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

// --- Misc helpers ------------------------------------------------------------

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function newToken(prefix: "tyi" | "tys"): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function cleanDisplayName(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_request", "displayName is required.");
  }
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (name.length === 0 || name.length > 80) {
    throw new HttpError(
      400,
      "invalid_request",
      "displayName must be 1-80 characters.",
    );
  }
  return redactCollabSecrets(name);
}

function asRecord(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_request", `${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  name: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new HttpError(
        400,
        "invalid_request",
        `${name} has an unsupported field "${key}".`,
      );
    }
  }
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new HttpError(
      400,
      "invalid_request",
      `${key} must be a non-empty string up to ${max} characters.`,
    );
  }
  return value;
}

function requiredString(
  record: Record<string, unknown>,
  key: string,
  max: number,
): string {
  const value = optionalString(record, key, max);
  if (value === undefined) {
    throw new HttpError(400, "invalid_request", `${key} is required.`);
  }
  return value;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as string);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "too_large", "Request body is too large.");
    }
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "invalid_request", "Body must be valid JSON.");
  }
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}

/** What the owner ticked, checked before it is kept. */
function sharedItems(value: CollabSharedItemsV1): CollabSharedItemsV1 {
  const ids = (list: unknown): readonly string[] => {
    if (
      !Array.isArray(list) ||
      list.length > 20_000 ||
      !list.every(
        (id): id is string =>
          typeof id === "string" && /^[\w-]{1,160}$/u.test(id),
      )
    ) {
      throw new CollabHostError("invalid_request", "That choice isn't valid.");
    }
    return [...new Set(list)];
  };
  if (typeof value !== "object" || value === null) {
    throw new CollabHostError("invalid_request", "That choice isn't valid.");
  }
  return {
    excluded: ids(value.excluded),
    included: ids(value.included),
    newItems: value.newItems === true,
  };
}

const SAFE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const RELAY_ROOM_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RELAY_TOKEN = /^[A-Za-z0-9._~-]{8,512}$/;
const RELAY_TIMEOUT_MS = 10_000;

function usesRelay(room: {
  readonly hostingMode: CollabHostingModeV1;
  readonly relayUrl?: string | undefined;
}): boolean {
  return (
    (room.hostingMode === "cloud" || room.hostingMode === "hybrid") &&
    room.relayUrl !== undefined
  );
}

// --- Service -------------------------------------------------------------------

export class CollabHostService {
  readonly #store: LocalStateStoreType;
  readonly #scope: CanonicalScopeV2;
  readonly #protocol: CollabProtocol;
  readonly #now: () => Date;
  readonly #options: CollabHostServiceOptionsV1;
  readonly #ownerName: string;
  readonly #subscribers = new Set<Subscriber>();
  readonly #runs = new Map<string, ActiveRun>();
  readonly #executing = new Set<string>();
  readonly #fetch: typeof fetch;
  readonly #serialTails = new Map<string, Promise<void>>();

  #state: PersistedCollabHostStateV1;
  #server?: HttpServer;
  #address: CollabHostAddressV1 | null = null;
  #persistTimer?: NodeJS.Timeout;
  #closed = false;

  private constructor(
    store: LocalStateStoreType,
    state: PersistedCollabHostStateV1,
    protocol: CollabProtocol,
    options: CollabHostServiceOptionsV1,
  ) {
    this.#store = store;
    this.#state = state;
    this.#protocol = protocol;
    this.#options = options;
    this.#scope = options.scope;
    this.#now = options.now ?? (() => new Date());
    this.#fetch =
      options.fetchImplementation ?? globalThis.fetch.bind(globalThis);
    this.#ownerName = options.ownerDisplayName?.trim() || "Owner";
  }

  public static async create(
    options: CollabHostServiceOptionsV1,
  ): Promise<CollabHostService> {
    const [{ LocalStateStore }, protocol] = await Promise.all([
      import("@teyrin/local-state"),
      import("@teyrin/collab-protocol"),
    ]);
    const secureDirectory = join(options.userDataDirectory, "secure");
    const keyProvider =
      options.keyProvider ??
      (await createCollabHostKeyProvider(
        join(secureDirectory, "collab-host-key.enc"),
        options.encryption,
      ));
    const store: LocalStateStoreType = new LocalStateStore({
      databasePath: join(secureDirectory, "collab-host.sqlite"),
      keyProvider,
      profileId: "collab-host-v1",
    });
    const loaded = store.readCurrent<PersistedCollabHostStateV1>(
      COLLAB_HOST_TABLE,
      options.scope,
      COLLAB_HOST_RESOURCE_ID,
    );
    const state = normalizePersistedState(loaded?.payload, protocol);
    const service = new CollabHostService(store, state, protocol, options);
    // A restart ends every live connection, so persisted pause flags stay but
    // nothing is "connected" until the bridge is started again.
    return service;
  }

  // --- Lifecycle -----------------------------------------------------------

  public async startServer(
    options: { readonly host?: string; readonly port?: number } = {},
  ): Promise<CollabHostAddressV1> {
    this.#assertOpen();
    const host = options.host ?? "127.0.0.1";
    assertLoopbackBind(host);
    if (this.#server && this.#address) return this.#address;
    const server = createServer((req, res) => {
      void this.#handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      trackTeyrinLoopbackServer(server);
      server.listen(options.port ?? 0, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const bound = server.address() as AddressInfo;
    if (!isLoopbackAddress(bound.address)) {
      server.close();
      throw new CollabHostError(
        "non_loopback",
        "The live workspace bridge bound to a non-loopback address and was shut down.",
      );
    }
    this.#server = server;
    this.#address = {
      host: bound.address,
      port: bound.port,
      url: `http://${bound.family === "IPv6" ? `[${bound.address}]` : bound.address}:${bound.port}`,
    };
    for (const room of this.#state.rooms) void this.#announceStatus(room);
    return this.#address;
  }

  public async stopServer(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    for (const room of this.#state.rooms) {
      this.#abortRuns(
        (run) => run.roomId === room.roomId,
        "Live host stopped.",
      );
    }
    this.#server = undefined;
    this.#address = null;
    for (const room of this.#state.rooms) void this.#announceStatus(room);
    for (const subscriber of [...this.#subscribers])
      this.#closeSubscriber(subscriber);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  public getServerAddress(): CollabHostAddressV1 | null {
    return this.#address;
  }

  public async close(): Promise<void> {
    if (this.#closed) return;
    await this.stopServer();
    this.#abortRuns(() => true, "Collaboration host closed.");
    this.#flush();
    this.#closed = true;
    this.#store.close();
  }

  // --- Shares ----------------------------------------------------------------

  public async createOrUpdateShare(
    input: CollabShareInputV1,
  ): Promise<CollabShareViewV1> {
    this.#assertOpen();
    const projectId = this.#projectId(input.projectId);
    const name =
      typeof input.projectName === "string" ? input.projectName.trim() : "";
    if (name.length === 0 || name.length > 120) {
      throw new CollabHostError(
        "invalid_request",
        "Project name must be 1-120 characters.",
      );
    }
    if (!this.#protocol.COLLAB_HOSTING_MODES.includes(input.hostingMode)) {
      throw new CollabHostError("invalid_request", "Unknown hosting mode.");
    }
    let grants: CollabProjectResourceGrantsV1 | undefined;
    if (input.grants !== undefined) {
      try {
        this.#protocol.assertCollabResourceGrants(input.grants);
      } catch (error) {
        throw new CollabHostError(
          "invalid_request",
          error instanceof Error ? error.message : "Grants are not valid.",
        );
      }
      grants = input.grants;
    }
    let workspaceRoot: string | undefined;
    if (input.workspaceRoot !== undefined && input.workspaceRoot !== "") {
      if (
        typeof input.workspaceRoot !== "string" ||
        !isAbsolute(input.workspaceRoot) ||
        input.workspaceRoot.includes("\0")
      ) {
        throw new CollabHostError(
          "invalid_request",
          "The workspace folder must be an absolute path.",
        );
      }
      workspaceRoot = input.workspaceRoot;
    }
    const relayUrl = normalizeShareUrl(input.relayUrl, "relayUrl");
    const hostUrl = normalizeShareUrl(input.hostUrl, "hostUrl");
    const shared =
      input.shared === undefined ? undefined : sharedItems(input.shared);

    return this.#serial(projectId, async () => {
      this.#assertOpen();
      let room = this.#state.rooms.find(
        (entry) => entry.projectId === projectId,
      );
      const created = room === undefined;
      const previous = room
        ? {
            name: room.name,
            hostingMode: room.hostingMode,
            relayUrl: room.relayUrl,
            hostUrl: room.hostUrl,
            grants: room.grants,
            workspaceRoot: room.workspaceRoot,
            shared: room.shared,
          }
        : undefined;
      if (!room) {
        room = {
          projectId,
          roomId: `room_${randomUUID()}`,
          name,
          hostingMode: input.hostingMode,
          paused: false,
          createdAt: this.#now().toISOString(),
          invites: [],
          members: [],
          sessions: [],
          events: [],
          seq: 0,
          proposals: [],
          audit: [],
          idempotency: {},
        };
        this.#state.rooms.push(room);
      }
      room.name = name;
      room.hostingMode = input.hostingMode;
      room.relayUrl = relayUrl;
      room.hostUrl = hostUrl;
      room.grants = grants;
      room.workspaceRoot = workspaceRoot;
      if (shared) room.shared = shared;
      if (usesRelay(room)) {
        try {
          // Desktop and relay must share ONE authoritative room id, so the
          // relay room is created (or re-used) before the share is saved.
          await this.#ensureRelayLink(room);
        } catch (error) {
          if (created) {
            const index = this.#state.rooms.indexOf(room);
            if (index !== -1) this.#state.rooms.splice(index, 1);
          } else if (previous) {
            Object.assign(room, previous);
          }
          throw error;
        }
      }
      this.#audit(room, "host", "share.update", projectId, "info", {
        detail: `Sharing ${input.hostingMode}; grants: ${describeGrants(grants)}`,
      });
      this.#flush();
      this.#notify(room, "share_updated");
      return this.#shareView(room);
    });
  }

  public getProjectShare(projectId: string): CollabShareViewV1 | null {
    const room = this.#state.rooms.find(
      (entry) => entry.projectId === projectId,
    );
    return room ? this.#shareView(room) : null;
  }

  public listShares(): readonly CollabShareViewV1[] {
    return this.#state.rooms.map((room) => this.#shareView(room));
  }

  public getState(projectId: string): CollabHostStateV1 | null {
    const room = this.#state.rooms.find(
      (entry) => entry.projectId === projectId,
    );
    if (!room) return null;
    return {
      share: this.#shareView(room),
      pendingProposals: room.proposals
        .filter(
          (p) =>
            p.status === "pending" ||
            (p.status === "approved" && p.executionError),
        )
        .map((p) => this.#proposalView(p)),
      resolvedProposals: room.proposals
        .filter(
          (p) =>
            !(
              p.status === "pending" ||
              (p.status === "approved" && p.executionError)
            ),
        )
        .slice(-50)
        .reverse()
        .map((p) => this.#proposalView(p)),
      audit: room.audit.slice(-200).reverse(),
      activeRuns: [...this.#runs.values()]
        .filter((run) => run.roomId === room.roomId)
        .map((run) => ({
          runId: run.runId,
          tool: run.tool,
          actorName: run.actorName,
          startedAt: run.startedAt,
        })),
      latestSeq: room.seq,
      messages: room.events
        .flatMap((event): CollabRoomMessageV1[] =>
          event.payload.type === "message.posted"
            ? [
                {
                  at: event.timestamp,
                  authorName: event.author.displayName,
                  fromOwner: event.author.kind === "owner",
                  id: event.payload.messageId,
                  text: event.payload.text,
                },
              ]
            : [],
        )
        .slice(-200),
      server: this.#address,
    };
  }

  /** Everything the owner could share from a project, whether shared or not. */
  public listItems(projectId: string): readonly CollabItemV1[] {
    this.#assertOpen();
    return this.#options.content?.list(this.#projectId(projectId)) ?? [];
  }

  /** Whether anybody could be using a share, so guests should be let in. */
  public isSharing(): boolean {
    return (
      !this.#closed &&
      this.#state.rooms.some(
        (room) =>
          !room.paused &&
          !usesRelay(room) &&
          room.invites.some((invite) => this.#inviteActive(invite)),
      )
    );
  }

  /** The connection guests arrive by went up or down. */
  public shareLinkChanged(): void {
    for (const room of this.#state.rooms) this.#notify(room, "host_status");
  }

  /** The owner's own message, written in Teyrin. */
  public postOwnerMessage(projectId: string, text: string): void {
    const room = this.#requireRoom(projectId);
    if (typeof text !== "string" || !text.trim() || text.length > 100_000) {
      throw new CollabHostError("invalid_request", "Write a message first.");
    }
    const event = this.#append(room, this.#ownerAuthor(), "internal", {
      messageId: `msg_${randomUUID()}`,
      text: redactCollabSecrets(text.trim()),
      type: "message.posted",
    });
    room.ownerReadSeq = event.seq;
    this.#flush();
    this.#notify(room, "message");
  }

  /** The owner has the messages in front of them. */
  public markMessagesRead(projectId: string): void {
    const room = this.#requireRoom(projectId);
    if (this.#unread(room) === 0) return;
    room.ownerReadSeq = room.seq;
    this.#flush();
    this.#notify(room, "message");
  }

  /** Ends every invite and forgets the share, its messages and its guests. */
  public async endShare(projectId: string): Promise<void> {
    const room = this.#requireRoom(projectId);
    for (const invite of room.invites) {
      if (!invite.revoked) await this.revokeInvite(projectId, invite.id);
    }
    const index = this.#state.rooms.indexOf(room);
    if (index !== -1) this.#state.rooms.splice(index, 1);
    this.#flush();
    this.#notify(room, "share_updated");
  }

  // --- Invites ---------------------------------------------------------------

  public async createInvite(input: CollabInviteInputV1): Promise<{
    readonly invite: CollabInviteViewV1;
    /** Shown once. Only its SHA-256 hash is stored. */
    readonly rawToken: string;
    readonly link: string;
  }> {
    const projectId = this.#projectId(input.projectId);
    return this.#serial(projectId, async () => {
      const room = this.#requireRoom(projectId);
      if (!this.#protocol.isCollabRole(input.role)) {
        throw new CollabHostError("invalid_request", "Unknown role.");
      }
      if (
        typeof input.expiresInHours !== "number" ||
        !Number.isInteger(input.expiresInHours) ||
        input.expiresInHours < 1 ||
        input.expiresInHours > 24 * 30
      ) {
        throw new CollabHostError(
          "invalid_request",
          "Invites last between 1 hour and 30 days.",
        );
      }
      const label = (input.label ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      const now = this.#now();
      if (
        room.invites.filter((invite) => this.#inviteActive(invite)).length >=
        COLLAB_HOST_MAX_ACTIVE_INVITES
      ) {
        throw new CollabHostError(
          "conflict",
          "Too many active invites. Revoke some first.",
        );
      }
      // Cloud/Hybrid: the relay mints the token, so the exact token placed in
      // the link is the one the relay will accept. Otherwise it is local.
      let rawToken: string;
      let expiresAt = new Date(
        now.getTime() + input.expiresInHours * 3_600_000,
      ).toISOString();
      let relayInviteId: string | undefined;
      if (usesRelay(room)) {
        const link = await this.#ensureRelayLink(room);
        const minted = await this.#relayCreateInvite(
          link,
          input.role,
          input.expiresInHours,
        );
        rawToken = minted.inviteToken;
        expiresAt = minted.expiresAt;
        relayInviteId = minted.inviteId;
      } else {
        rawToken = newToken("tyi");
      }
      // Build the link before storing so a missing URL fails with nothing kept.
      // The relay only appears in links for rooms that actually live on it.
      const shareLink =
        usesRelay(room) || room.hostUrl
          ? undefined
          : this.#options.shareLink?.();
      const inviteLink = shareLink
        ? await this.#shareInviteLink(shareLink, room, rawToken)
        : buildInviteLink({
            ...(usesRelay(room) && room.relayUrl
              ? { relayUrl: room.relayUrl }
              : {}),
            hostUrl: room.hostUrl,
            roomId: room.roomId,
            rawToken,
          });
      const invite: InviteRecord = {
        id: `inv_${randomUUID()}`,
        tokenHash: this.#protocol.hashInviteToken(rawToken),
        role: input.role,
        label,
        createdAt: now.toISOString(),
        expiresAt,
        revoked: false,
        ...(relayInviteId ? { relayInviteId } : {}),
      };
      room.invites.push(invite);
      this.#audit(room, "host", "invite.create", invite.id, "info", {
        detail: `${input.role} invite${label ? ` "${label}"` : ""}, ${input.expiresInHours}h`,
      });
      this.#flush();
      this.#notify(room, "invite_changed");
      return {
        invite: this.#inviteView(room, invite),
        rawToken,
        link: inviteLink,
      };
    });
  }

  public async revokeInvite(
    projectId: string,
    inviteId: string,
  ): Promise<CollabInviteViewV1> {
    // The local revoke below runs immediately and never waits on the network.
    const room = this.#requireRoom(projectId);
    const invite = room.invites.find((entry) => entry.id === inviteId);
    if (!invite) throw new CollabHostError("not_found", "Unknown invite.");
    if (!invite.revoked) {
      invite.revoked = true;
      invite.revokedAt = this.#now().toISOString();
    }
    room.sessions = room.sessions.filter(
      (session) => session.inviteId !== inviteId,
    );
    for (const member of room.members) {
      if (member.inviteId === inviteId) member.removed = true;
    }
    for (const subscriber of [...this.#subscribers]) {
      if (
        subscriber.roomId === room.roomId &&
        subscriber.inviteId === inviteId
      ) {
        this.#closeSubscriber(subscriber);
      }
    }
    this.#abortRuns(
      (run) => run.roomId === room.roomId && run.inviteId === inviteId,
      "Invite revoked.",
    );
    const relayLink = room.relay;
    const relayInviteId = invite.relayInviteId;
    if (relayLink && relayInviteId) invite.relayRevokePending = true;
    this.#audit(room, "host", "invite.revoke", inviteId, "info", {});
    this.#flush();
    this.#notify(room, "invite_changed");
    if (relayLink && relayInviteId) {
      try {
        await this.#relayRevokeInvite(relayLink, relayInviteId);
        delete invite.relayRevokePending;
        this.#flush();
      } catch (error) {
        throw new CollabHostError(
          "unavailable",
          `The invite is revoked on this computer, but the Cloud Relay could not confirm it (${error instanceof Error ? error.message : "unreachable"}). Press Revoke again to retry; the relay still accepts this invite until then.`,
        );
      }
    }
    return this.#inviteView(room, invite);
  }

  // --- Host controls -----------------------------------------------------------

  public async pauseLiveHost(
    projectId: string,
    paused: boolean,
  ): Promise<CollabShareViewV1> {
    const room = this.#requireRoom(projectId);
    if (typeof paused !== "boolean") {
      throw new CollabHostError("invalid_request", "paused must be a boolean.");
    }
    if (room.paused === paused) return this.#shareView(room);
    room.paused = paused;
    // Local effects below all happen before any network wait, so pausing is
    // instant even if the relay is slow or down.
    const relayPush = this.#announceStatus(room);
    if (paused) {
      // Subscribers have just been told; now disconnect them and halt work.
      for (const subscriber of [...this.#subscribers]) {
        if (subscriber.roomId === room.roomId)
          this.#closeSubscriber(subscriber);
      }
      this.#abortRuns((run) => run.roomId === room.roomId, "Live host paused.");
    }
    this.#audit(
      room,
      "host",
      paused ? "host.pause" : "host.resume",
      projectId,
      "info",
      {},
    );
    this.#flush();
    this.#notify(room, "host_status");
    // Guests of a cloud/hybrid room see the flip through the relay. A relay
    // failure never undoes the pause.
    await relayPush;
    return this.#shareView(room);
  }

  /** Instantly aborts every collaborator-triggered run for the project. */
  public stopActiveRun(projectId: string): { readonly stopped: number } {
    const room = this.#requireRoom(projectId);
    const stopped = this.#abortRuns(
      (run) => run.roomId === room.roomId,
      "Stopped by the host.",
    );
    this.#append(room, this.#ownerAuthor(), "internal", {
      type: "run.stopped",
      reason: "Stopped by the host.",
    });
    this.#audit(room, "host", "host.stop", projectId, "stopped", {
      detail: `${stopped} run(s) aborted`,
    });
    this.#flush();
    return { stopped };
  }

  public async approveProposal(
    projectId: string,
    proposalId: string,
  ): Promise<{
    readonly proposal: CollabProposalViewV1;
    readonly output: string;
  }> {
    const room = this.#requireRoom(projectId);
    const proposal = room.proposals.find((entry) => entry.id === proposalId);
    if (!proposal) throw new CollabHostError("not_found", "Unknown proposal.");
    const retry =
      proposal.status === "approved" && proposal.executionError !== undefined;
    if (proposal.status !== "pending" && !retry) {
      throw new CollabHostError(
        "conflict",
        `This proposal is already ${proposal.status}.`,
      );
    }
    if (this.#executing.has(proposal.id)) {
      throw new CollabHostError(
        "conflict",
        "This proposal is already running.",
      );
    }
    const digest = this.#protocol.computeCollabPayloadDigest({
      tool: proposal.tool,
      arguments: proposal.payload,
    });
    if (digest !== proposal.payloadDigest) {
      this.#resolveProposal(
        room,
        proposal,
        "denied",
        "Payload digest mismatch.",
      );
      throw new CollabHostError(
        "conflict",
        "The stored payload no longer matches its digest; the proposal was rejected.",
      );
    }
    // Re-check policy against the *current* grants: bindings may have changed.
    const evaluation = this.#evaluate(
      room,
      proposal.actor.role,
      proposal.tool,
      proposal.payload,
    );
    if (evaluation.decision === "deny") {
      this.#resolveProposal(room, proposal, "denied", evaluation.reason);
      throw new CollabHostError("forbidden", evaluation.reason);
    }
    const grants = room.grants;
    if (!grants) throw new CollabHostError("forbidden", "No grants are bound.");
    const executor = this.#options.externalExecutor;
    proposal.status = "approved";
    proposal.resolvedAt = this.#now().toISOString();
    proposal.resolvedBy = "host";
    this.#audit(room, "host", "proposal.approve", proposal.target, "approved", {
      payloadDigest: proposal.payloadDigest,
      actor: proposal.actor,
    });
    if (!executor) {
      proposal.executionError = "No executor is connected for this action yet.";
      this.#flush();
      this.#notify(room, "proposal_resolved");
      throw new CollabHostError("unavailable", proposal.executionError);
    }
    this.#executing.add(proposal.id);
    const controller = new AbortController();
    const run = this.#registerRun(
      room,
      undefined,
      proposal.tool,
      "Host approval",
      controller,
    );
    try {
      const result = await raceAbort(
        executor.execute({
          tool: proposal.tool,
          projectId,
          roomId: room.roomId,
          idempotencyKey: proposal.idempotencyKey,
          payloadDigest: proposal.payloadDigest,
          arguments: proposal.payload,
          grants,
          workspaceRoot: room.workspaceRoot,
          actor: proposal.actor,
          approvedBy: "host",
          signal: controller.signal,
        }),
        controller.signal,
      );
      const output = clip(
        redactCollabSecrets(result.output),
        MAX_TOOL_OUTPUT_CHARS,
      );
      proposal.status = "executed";
      proposal.executionError = undefined;
      const record =
        room.idempotency[
          this.#idempotencyScope(proposal.actor.id, proposal.idempotencyKey)
        ];
      if (record) {
        record.status = "ok";
        record.httpStatus = 200;
        record.output = output;
      }
      this.#append(room, this.#ownerAuthor(), "internal", {
        type: "proposal.resolved",
        proposalId: proposal.id,
        status: "executed",
      });
      this.#audit(room, "host", proposal.tool, proposal.target, "executed", {
        payloadDigest: proposal.payloadDigest,
        actor: proposal.actor,
      });
      this.#flush();
      this.#notify(room, "proposal_resolved");
      return { proposal: this.#proposalView(proposal), output };
    } catch (error) {
      proposal.executionError = clip(
        redactCollabSecrets(
          error instanceof Error ? error.message : "Execution failed.",
        ),
        500,
      );
      this.#audit(room, "host", proposal.tool, proposal.target, "failed", {
        payloadDigest: proposal.payloadDigest,
        actor: proposal.actor,
        detail: proposal.executionError,
      });
      this.#flush();
      this.#notify(room, "proposal_resolved");
      throw new CollabHostError("unavailable", proposal.executionError);
    } finally {
      this.#executing.delete(proposal.id);
      this.#runs.delete(run.runId);
    }
  }

  public denyProposal(
    projectId: string,
    proposalId: string,
  ): CollabProposalViewV1 {
    const room = this.#requireRoom(projectId);
    const proposal = room.proposals.find((entry) => entry.id === proposalId);
    if (!proposal) throw new CollabHostError("not_found", "Unknown proposal.");
    if (proposal.status !== "pending") {
      throw new CollabHostError(
        "conflict",
        `This proposal is already ${proposal.status}.`,
      );
    }
    this.#resolveProposal(room, proposal, "denied", "Denied by the host.");
    return this.#proposalView(proposal);
  }

  public recordAuditEntry(input: CollabAuditInputV1): CollabAuditEntryV1 {
    const room = this.#requireRoom(input.projectId);
    const entry = this.#audit(
      room,
      input.actor === "host" ? "host" : input.actor,
      input.action,
      input.target ?? "",
      input.outcome,
      {
        payloadDigest: input.payloadDigest,
        detail: input.detail,
      },
    );
    this.#schedulePersist();
    this.#notify(room, "audit");
    return entry;
  }

  // --- Internals: records ------------------------------------------------------

  #assertOpen(): void {
    if (this.#closed) {
      throw new CollabHostError(
        "unavailable",
        "The collaboration host is closed.",
      );
    }
  }

  #projectId(value: unknown): string {
    if (typeof value !== "string" || !SAFE_PROJECT_ID.test(value)) {
      throw new CollabHostError("invalid_request", "Project id is not valid.");
    }
    return value;
  }

  #requireRoom(projectId: string): RoomRecord {
    this.#assertOpen();
    const room = this.#state.rooms.find(
      (entry) => entry.projectId === projectId,
    );
    if (!room) {
      throw new CollabHostError("not_found", "This project is not shared.");
    }
    return room;
  }

  #ownerAuthor(): CollabAuthorV1 {
    return {
      id: "owner",
      displayName: this.#ownerName,
      kind: "owner",
      role: "trusted_collaborator",
    };
  }

  #memberAuthor(
    member: MemberRecord,
    extra?: { modelLabel?: string; costUsd?: number },
  ): CollabAuthorV1 {
    return {
      id: member.id,
      displayName: member.displayName,
      kind: "collaborator",
      role: member.role,
      ...(extra?.modelLabel ? { modelLabel: extra.modelLabel } : {}),
      ...(extra?.costUsd !== undefined ? { costUsd: extra.costUsd } : {}),
    };
  }

  /** Everything after the # stays in the browser and is never sent anywhere. */
  async #shareInviteLink(
    shareLink: CollabShareLinkProviderV1,
    room: RoomRecord,
    rawToken: string,
  ): Promise<string> {
    let address: Awaited<ReturnType<CollabShareLinkProviderV1["address"]>>;
    try {
      address = await shareLink.address();
    } catch (error) {
      throw new CollabHostError(
        "unavailable",
        error instanceof Error ? error.message : "Sharing is unavailable.",
      );
    }
    const fragment = new URLSearchParams({
      link: address.linkId,
      key: address.fingerprint,
      room: room.roomId,
      token: rawToken,
    });
    return `${address.pageUrl}#${fragment.toString()}`;
  }

  #unread(room: RoomRecord): number {
    const seen = room.ownerReadSeq ?? 0;
    return room.events.filter(
      ({ author, payload, seq }) =>
        seq > seen &&
        author.kind === "collaborator" &&
        payload.type === "message.posted",
    ).length;
  }

  /** What guests may open now. Checked afresh for every request. */
  #sharedItems(room: RoomRecord): readonly CollabItemV1[] {
    const { shared } = room;
    if (!shared) return [];
    const included = new Set(shared.included);
    const excluded = new Set(shared.excluded);
    const items = this.#options.content?.list(room.projectId) ?? [];
    const isChosen = ({ id, uploaded }: CollabItemV1) =>
      !excluded.has(id) && (included.has(id) || (!uploaded && shared.newItems));
    const chats = new Set(
      items.flatMap((item) =>
        item.kind === "chat" && isChosen(item) ? [item.id] : [],
      ),
    );
    return items.filter((item) =>
      item.kind === "chat"
        ? chats.has(item.id)
        : isChosen(item) &&
          // A document goes with its chat: hiding one hides the other.
          (item.uploaded || item.chatIds?.some((id) => chats.has(id))),
    );
  }

  #listShared(req: IncomingMessage, res: ServerResponse, roomId: string): void {
    const { room } = this.#authenticate(req, roomId);
    this.#sendJson(res, 200, {
      items: this.#sharedItems(room).map(
        ({ fileName, id, kind, sizeBytes, title, updatedAt }) => ({
          ...(fileName ? { fileName } : {}),
          id,
          kind,
          ...(sizeBytes === undefined ? {} : { sizeBytes }),
          title: redactCollabSecrets(title),
          updatedAt,
        }),
      ),
    });
  }

  async #readShared(
    req: IncomingMessage,
    res: ServerResponse,
    roomId: string,
    kind: CollabItemV1["kind"],
    id: string,
  ): Promise<void> {
    const { room } = this.#authenticate(req, roomId);
    const content = this.#options.content;
    const item = this.#sharedItems(room).find(
      (entry) => entry.kind === kind && entry.id === id,
    );
    if (!content || !item) {
      throw new HttpError(404, "not_found", "That isn't shared any more.");
    }
    if (kind === "chat") {
      const chat = await content.readChat(room.projectId, id);
      this.#sendJson(res, 200, {
        messages: chat.messages.map(({ content: text, role }) => ({
          content: redactCollabSecrets(text),
          role,
        })),
        title: redactCollabSecrets(chat.title),
      });
      return;
    }
    const file = content.readFile(room.projectId, id);
    res.writeHead(200, {
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      "Content-Length": file.bytes.byteLength,
      "Content-Type": file.mimeType,
    });
    res.end(file.bytes);
  }

  #hostStatus(room: RoomRecord): CollabHostStatusV1 {
    if (room.paused) return "paused";
    return this.#server ? "online" : "offline";
  }

  #inviteActive(invite: InviteRecord): boolean {
    return (
      !invite.revoked && Date.parse(invite.expiresAt) > this.#now().getTime()
    );
  }

  #inviteView(room: RoomRecord, invite: InviteRecord): CollabInviteViewV1 {
    const expired = Date.parse(invite.expiresAt) <= this.#now().getTime();
    return {
      id: invite.id,
      role: invite.role,
      label: invite.label,
      createdAt: invite.createdAt,
      expiresAt: invite.expiresAt,
      revoked: invite.revoked,
      ...(invite.revokedAt ? { revokedAt: invite.revokedAt } : {}),
      expired,
      active: !invite.revoked && !expired,
      memberCount: room.members.filter(
        (member) => member.inviteId === invite.id && !member.removed,
      ).length,
    };
  }

  #shareView(room: RoomRecord): CollabShareViewV1 {
    return {
      projectId: room.projectId,
      roomId: room.roomId,
      name: room.name,
      hostingMode: room.hostingMode,
      ...(room.relayUrl ? { relayUrl: room.relayUrl } : {}),
      ...(room.hostUrl ? { hostUrl: room.hostUrl } : {}),
      ...(room.grants ? { grants: room.grants } : {}),
      workspaceBound: room.workspaceRoot !== undefined,
      hostStatus: this.#hostStatus(room),
      paused: room.paused,
      createdAt: room.createdAt,
      ...(room.shared ? { shared: room.shared } : {}),
      link: this.#options.shareLink?.()?.state ?? "unavailable",
      unreadMessages: this.#unread(room),
      invites: room.invites.map((invite) => this.#inviteView(room, invite)),
      members: room.members.map((member) => ({
        id: member.id,
        displayName: member.displayName,
        role: member.role,
        joinedAt: member.joinedAt,
        inviteId: member.inviteId,
        removed: member.removed,
        connected: [...this.#subscribers].some(
          (subscriber) =>
            !subscriber.closed && subscriber.memberId === member.id,
        ),
      })),
    };
  }

  #proposalView(proposal: ProposalRecord): CollabProposalViewV1 {
    return {
      version: 1,
      id: proposal.id,
      roomId: proposal.roomId,
      idempotencyKey: proposal.idempotencyKey,
      payloadDigest: proposal.payloadDigest,
      actor: proposal.actor,
      actionKind: proposal.actionKind,
      target: proposal.target,
      preview: proposal.preview,
      status: proposal.status,
      createdAt: proposal.createdAt,
      ...(proposal.resolvedAt ? { resolvedAt: proposal.resolvedAt } : {}),
      ...(proposal.resolvedBy ? { resolvedBy: proposal.resolvedBy } : {}),
      tool: proposal.tool,
      reason: proposal.reason,
      ...(proposal.executionError
        ? { executionError: proposal.executionError }
        : {}),
    };
  }

  /** The guest-visible proposal: exactly the protocol shape. */
  #protocolProposal(proposal: ProposalRecord): CollabApprovalProposalV1 {
    const {
      tool: _tool,
      reason: _reason,
      executionError: _error,
      ...rest
    } = this.#proposalView(proposal);
    void _tool;
    void _reason;
    void _error;
    return rest;
  }

  #audit(
    room: RoomRecord,
    actor: "host" | { id: string; displayName: string; role: CollabRoleV1 },
    action: string,
    target: string,
    outcome: CollabAuditOutcomeV1,
    extra: {
      payloadDigest?: string | undefined;
      detail?: string | undefined;
      actor?: CollabAuthorV1;
    },
  ): CollabAuditEntryV1 {
    const who = actor === "host" ? this.#ownerAuthor() : actor;
    const attributed = extra.actor ?? who;
    const entry: CollabAuditEntryV1 = {
      id: `aud_${randomUUID()}`,
      at: this.#now().toISOString(),
      projectId: room.projectId,
      actorId:
        actor === "host" && extra.actor
          ? `owner (for ${attributed.id})`
          : who.id,
      actorName:
        actor === "host" && extra.actor
          ? `${this.#ownerName} (for ${attributed.displayName})`
          : who.displayName,
      actorRole: who.role,
      action: clip(redactCollabSecrets(action), 120),
      target: clip(redactCollabSecrets(target), 300),
      outcome,
      ...(extra.payloadDigest ? { payloadDigest: extra.payloadDigest } : {}),
      ...(extra.detail
        ? { detail: clip(redactCollabSecrets(extra.detail), 500) }
        : {}),
    };
    room.audit.push(entry);
    if (room.audit.length > COLLAB_HOST_MAX_AUDIT) {
      room.audit.splice(0, room.audit.length - COLLAB_HOST_MAX_AUDIT);
    }
    this.#schedulePersist();
    return entry;
  }

  #append(
    room: RoomRecord,
    author: CollabAuthorV1,
    classification: CollabClassificationV1,
    payload: CollabSyncPayloadV1,
  ): CollabSyncEventV1 {
    room.seq += 1;
    const event: CollabSyncEventV1 = {
      version: 1,
      seq: room.seq,
      roomId: room.roomId,
      timestamp: this.#now().toISOString(),
      author,
      classification,
      payload,
    };
    this.#protocol.assertCollabSyncEvent(event);
    room.events.push(event);
    if (room.events.length > COLLAB_HOST_MAX_EVENTS) {
      room.events.splice(0, room.events.length - COLLAB_HOST_MAX_EVENTS);
    }
    const frame = sseFrame(event);
    for (const subscriber of this.#subscribers) {
      if (subscriber.roomId === room.roomId) this.#writeSse(subscriber, frame);
    }
    this.#schedulePersist();
    try {
      this.#options.onRoomEvent?.(room.projectId, event);
    } catch {
      // A failing mirror must never break the live room.
    }
    return event;
  }

  #announceStatus(room: RoomRecord): Promise<void> {
    const status = this.#hostStatus(room);
    this.#append(room, this.#ownerAuthor(), "internal", {
      type: "host.status_changed",
      status,
    });
    return this.#pushRelayStatus(room, status);
  }

  // --- Internals: Cloud Relay --------------------------------------------------

  /** Runs `work` after earlier work for the same key; never skips a turn. */
  #serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#serialTails.get(key) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#serialTails.set(key, tail);
    void tail.then(() => {
      if (this.#serialTails.get(key) === tail) this.#serialTails.delete(key);
    });
    return run;
  }

  async #relayCall(
    relayUrl: string,
    path: string,
    request: {
      readonly body: unknown;
      readonly hostToken?: string;
      readonly adminKey?: string;
    },
  ): Promise<{
    readonly status: number;
    readonly body: Record<string, unknown>;
  }> {
    let response: Response;
    try {
      response = await this.#fetch(`${relayUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(request.hostToken
            ? { Authorization: `Bearer ${request.hostToken}` }
            : {}),
          ...(request.adminKey
            ? { "X-Relay-Admin-Key": request.adminKey }
            : {}),
        },
        body: JSON.stringify(request.body),
        redirect: "error",
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      });
    } catch {
      throw new CollabHostError(
        "unavailable",
        "The Cloud Relay could not be reached. Check the relay address and your connection.",
      );
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await response.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON error pages are reported by status only.
    }
    return { status: response.status, body };
  }

  #relayRefused(status: number, what: string): CollabHostError {
    return new CollabHostError(
      "unavailable",
      status === 401 || status === 403
        ? `The Cloud Relay refused to ${what}: this computer is not authorised there (HTTP ${status}).`
        : `The Cloud Relay could not ${what} (HTTP ${status}).`,
    );
  }

  async #createRelayRoom(
    relayUrl: string,
    name: string,
    hostingMode: CollabHostingModeV1,
    grants: CollabProjectResourceGrantsV1 | undefined,
  ): Promise<RelayLink> {
    const { status, body } = await this.#relayCall(relayUrl, "/api/rooms", {
      body: {
        name,
        hostDisplayName: this.#ownerName.slice(0, 80),
        hostingMode,
        ...(grants ? { grants } : {}),
      },
      ...(this.#options.relayRoomCreationKey
        ? { adminKey: this.#options.relayRoomCreationKey }
        : {}),
    });
    if (status !== 201 && status !== 200) {
      throw this.#relayRefused(status, "create the shared room");
    }
    const { roomId, hostToken } = body;
    if (
      typeof roomId !== "string" ||
      !RELAY_ROOM_ID.test(roomId) ||
      typeof hostToken !== "string" ||
      !RELAY_TOKEN.test(hostToken)
    ) {
      throw new CollabHostError(
        "unavailable",
        "The Cloud Relay sent an invalid room response.",
      );
    }
    return { url: relayUrl, roomId, hostToken };
  }

  /** Makes sure this cloud/hybrid room exists on its relay, once. */
  async #ensureRelayLink(room: RoomRecord): Promise<RelayLink> {
    const relayUrl = room.relayUrl;
    if (!relayUrl) {
      throw new CollabHostError(
        "invalid_request",
        "Add a Cloud Relay URL before using Cloud or Hybrid sharing.",
      );
    }
    if (room.relay && room.relay.url === relayUrl) return room.relay;
    const link = await this.#createRelayRoom(
      relayUrl,
      room.name,
      room.hostingMode,
      room.grants,
    );
    this.#adoptRelayRoom(room, link);
    this.#flush();
    return link;
  }

  /** Desktop and relay share one authoritative room id: the relay's. */
  #adoptRelayRoom(room: RoomRecord, link: RelayLink): void {
    const previousId = room.roomId;
    if (previousId !== link.roomId) {
      // Direct-bridge connections were made for the old id; cut them.
      for (const subscriber of [...this.#subscribers]) {
        if (subscriber.roomId === previousId) this.#closeSubscriber(subscriber);
      }
      this.#abortRuns((run) => run.roomId === previousId, "Room moved.");
      room.roomId = link.roomId;
      room.events = room.events.map((event) => ({
        ...event,
        roomId: link.roomId,
      }));
      for (const proposal of room.proposals) proposal.roomId = link.roomId;
    }
    room.relay = link;
  }

  async #relayCreateInvite(
    link: RelayLink,
    role: CollabRoleV1,
    expiresInHours: number,
  ): Promise<{
    readonly inviteId: string;
    readonly inviteToken: string;
    readonly expiresAt: string;
  }> {
    const { status, body } = await this.#relayCall(
      link.url,
      `/api/rooms/${encodeURIComponent(link.roomId)}/invites`,
      {
        hostToken: link.hostToken,
        body: { role, expiresInSeconds: expiresInHours * 3600 },
      },
    );
    if (status !== 201 && status !== 200) {
      throw this.#relayRefused(status, "create the invite");
    }
    const { inviteId, inviteToken, expiresAt } = body;
    if (
      typeof inviteId !== "string" ||
      inviteId.length === 0 ||
      inviteId.length > 128 ||
      typeof inviteToken !== "string" ||
      !RELAY_TOKEN.test(inviteToken) ||
      typeof expiresAt !== "string" ||
      Number.isNaN(Date.parse(expiresAt))
    ) {
      throw new CollabHostError(
        "unavailable",
        "The Cloud Relay sent an invalid invite response.",
      );
    }
    return { inviteId, inviteToken, expiresAt };
  }

  async #relayRevokeInvite(
    link: RelayLink,
    relayInviteId: string,
  ): Promise<void> {
    const { status } = await this.#relayCall(
      link.url,
      `/api/rooms/${encodeURIComponent(link.roomId)}/invites/${encodeURIComponent(relayInviteId)}/revoke`,
      { hostToken: link.hostToken, body: {} },
    );
    // 401/404: the relay no longer knows this room or invite, so there is
    // nothing left to revoke there.
    if (status === 200 || status === 401 || status === 404) return;
    throw this.#relayRefused(status, "revoke the invite");
  }

  /** Tells the relay's guests the live host flipped. Never throws. */
  async #pushRelayStatus(
    room: RoomRecord,
    status: CollabHostStatusV1,
  ): Promise<void> {
    const link = room.relay;
    if (!link || !usesRelay(room) || link.url !== room.relayUrl) return;
    try {
      await this.#relayCall(
        link.url,
        `/api/rooms/${encodeURIComponent(link.roomId)}/host-status`,
        { hostToken: link.hostToken, body: { status } },
      );
    } catch {
      // The relay shows the last status it heard; a network blip must not
      // break pausing, resuming or starting the bridge.
    }
  }

  #notify(room: RoomRecord, reason: CollabHostChangeV1["reason"]): void {
    if (reason !== "message") void this.#options.shareLink?.()?.sync();
    try {
      this.#options.onChanged?.({ projectId: room.projectId, reason });
    } catch {
      // Host UI notification failures are not fatal.
    }
  }

  #resolveProposal(
    room: RoomRecord,
    proposal: ProposalRecord,
    status: "denied",
    reason: string,
  ): void {
    proposal.status = status;
    proposal.resolvedAt = this.#now().toISOString();
    proposal.resolvedBy = "host";
    const record =
      room.idempotency[
        this.#idempotencyScope(proposal.actor.id, proposal.idempotencyKey)
      ];
    if (record) {
      record.status = "error";
      record.httpStatus = 403;
      record.error = reason;
    }
    this.#append(room, this.#ownerAuthor(), "internal", {
      type: "proposal.resolved",
      proposalId: proposal.id,
      status,
    });
    this.#audit(room, "host", "proposal.deny", proposal.target, "rejected", {
      payloadDigest: proposal.payloadDigest,
      detail: reason,
      actor: proposal.actor,
    });
    this.#flush();
    this.#notify(room, "proposal_resolved");
  }

  #idempotencyScope(actorId: string, key: string): string {
    return `${actorId}:${key}`;
  }

  #registerRun(
    room: RoomRecord,
    inviteId: string | undefined,
    tool: string,
    actorName: string,
    controller: AbortController,
  ): ActiveRun {
    const run: ActiveRun = {
      runId: `run_${randomUUID()}`,
      projectId: room.projectId,
      roomId: room.roomId,
      ...(inviteId ? { inviteId } : {}),
      tool,
      actorName,
      startedAt: this.#now().toISOString(),
      controller,
    };
    this.#runs.set(run.runId, run);
    return run;
  }

  #abortRuns(match: (run: ActiveRun) => boolean, reason: string): number {
    let count = 0;
    for (const run of [...this.#runs.values()]) {
      if (!match(run)) continue;
      run.controller.abort(new StoppedError());
      this.#runs.delete(run.runId);
      count += 1;
    }
    void reason;
    return count;
  }

  // --- Internals: persistence --------------------------------------------------

  #schedulePersist(): void {
    if (this.#persistTimer || this.#closed) return;
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = undefined;
      this.#flush();
    }, PERSIST_DEBOUNCE_MS);
    this.#persistTimer.unref();
  }

  #flush(): void {
    if (this.#persistTimer) {
      clearTimeout(this.#persistTimer);
      this.#persistTimer = undefined;
    }
    if (this.#closed) return;
    this.#store.transaction((tx) => {
      tx.replaceCurrent({
        table: COLLAB_HOST_TABLE,
        resourceId: COLLAB_HOST_RESOURCE_ID,
        scope: this.#scope,
        // JSON round-trip drops `undefined` fields, which local-state rejects.
        payload: JSON.parse(
          JSON.stringify(this.#state),
        ) as PersistedCollabHostStateV1,
      });
    });
  }

  // --- Internals: HTTP ---------------------------------------------------------

  #writeSse(subscriber: Subscriber, frame: string): void {
    if (subscriber.closed) return;
    try {
      subscriber.res.write(frame);
    } catch {
      this.#closeSubscriber(subscriber);
    }
  }

  #closeSubscriber(subscriber: Subscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    clearInterval(subscriber.timer);
    this.#subscribers.delete(subscriber);
    try {
      subscriber.res.end();
    } catch {
      // Already closed.
    }
  }

  #applyCommonHeaders(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'",
    );
    const origin = req.headers.origin;
    const allowed = new Set<string>(this.#options.allowedOrigins ?? []);
    for (const room of this.#state.rooms) {
      if (room.relayUrl) allowed.add(room.relayUrl);
      if (room.hostUrl) allowed.add(room.hostUrl);
    }
    if (typeof origin === "string" && allowed.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "authorization, content-type, last-event-id",
      );
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
    }
  }

  #sendJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        throw new HttpError(403, "forbidden", "Loopback connections only.");
      }
      this.#applyCommonHeaders(req, res);
      const method = (req.method ?? "GET").toUpperCase();
      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      if (
        method === "GET" &&
        (path === "/api/collab/health" || path === "/healthz")
      ) {
        this.#sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && path === "/api/collab/join") {
        await this.#join(req, res);
        return;
      }
      const match = /^\/api\/collab\/rooms\/([^/]+)\/(sync|events|tools)$/.exec(
        path,
      );
      if (match) {
        let roomId: string;
        try {
          roomId = decodeURIComponent(match[1] ?? "");
        } catch {
          throw new HttpError(400, "invalid_request", "Bad room id.");
        }
        const rest = match[2];
        if (method === "GET" && rest === "sync")
          return this.#sync(req, res, roomId, url);
        if (method === "GET" && rest === "events")
          return this.#stream(req, res, roomId, url);
        if (method === "POST" && rest === "events")
          return await this.#postEvent(req, res, roomId);
        if (method === "POST" && rest === "tools")
          return await this.#postTool(req, res, roomId);
      }
      const shared =
        /^\/api\/collab\/rooms\/([^/]+)\/items(?:\/(chats|files)\/([\w-]{1,160}))?$/.exec(
          path,
        );
      if (method === "GET" && shared) {
        const [, room = "", kind, id = ""] = shared;
        if (!kind) return this.#listShared(req, res, room);
        return await this.#readShared(
          req,
          res,
          room,
          kind === "chats" ? "chat" : "file",
          id,
        );
      }
      throw new HttpError(404, "not_found", "Unknown endpoint.");
    } catch (error) {
      if (error instanceof HttpError) {
        this.#sendJson(res, error.status, {
          error: { code: error.code, message: error.message },
        });
      } else {
        this.#sendJson(res, 500, {
          error: { code: "internal_error", message: "Unexpected host error." },
        });
      }
    }
  }

  #authenticate(
    req: IncomingMessage,
    roomId: string,
  ): {
    room: RoomRecord;
    member: MemberRecord;
    invite: InviteRecord;
    session: SessionRecord;
  } {
    const invalid = new HttpError(
      401,
      "invalid_session",
      "This session is not valid.",
    );
    const token = bearerToken(req);
    if (!token) throw invalid;
    const room = this.#state.rooms.find((entry) => entry.roomId === roomId);
    if (!room) throw invalid;
    const hash = sha256(token);
    const session = room.sessions.find((entry) => entry.hash === hash);
    if (!session) throw invalid;
    const member = room.members.find((entry) => entry.id === session.memberId);
    const invite = room.invites.find((entry) => entry.id === session.inviteId);
    if (
      !member ||
      member.removed ||
      !invite ||
      !this.#inviteActive(invite) ||
      Date.parse(session.expiresAt) <= this.#now().getTime()
    ) {
      room.sessions = room.sessions.filter((entry) => entry.hash !== hash);
      this.#schedulePersist();
      throw invalid;
    }
    if (room.paused) {
      throw new HttpError(
        503,
        "host_paused",
        "The host has paused live collaboration.",
      );
    }
    return { room, member, invite, session };
  }

  async #join(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = asRecord(await readJsonBody(req), "body");
    // Role, grants and approval state can never come from the guest.
    rejectUnknownKeys(body, ["inviteToken", "displayName", "roomId"], "body");
    const displayName = cleanDisplayName(body.displayName);
    if (
      typeof body.inviteToken !== "string" ||
      body.inviteToken.length === 0 ||
      body.inviteToken.length > 512
    ) {
      throw new HttpError(400, "invalid_request", "inviteToken is required.");
    }
    const hash = this.#protocol.hashInviteToken(body.inviteToken);
    const invalid = new HttpError(
      401,
      "invalid_invite",
      "This invite is not valid.",
    );
    let room: RoomRecord | undefined;
    let invite: InviteRecord | undefined;
    for (const candidate of this.#state.rooms) {
      const found = candidate.invites.find((entry) => entry.tokenHash === hash);
      if (found) {
        room = candidate;
        invite = found;
        break;
      }
    }
    if (!room || !invite || !this.#inviteActive(invite)) throw invalid;
    if (typeof body.roomId === "string" && body.roomId !== room.roomId)
      throw invalid;
    if (room.paused) {
      throw new HttpError(
        503,
        "host_paused",
        "The host has paused live collaboration.",
      );
    }
    if (
      room.members.filter((member) => !member.removed).length >=
      COLLAB_HOST_MAX_MEMBERS
    ) {
      throw new HttpError(403, "room_full", "This room has no free seats.");
    }
    const member: MemberRecord = {
      id: `mem_${randomUUID()}`,
      displayName,
      role: invite.role,
      joinedAt: this.#now().toISOString(),
      inviteId: invite.id,
      removed: false,
    };
    room.members.push(member);
    const sessionToken = newToken("tys");
    room.sessions.push({
      hash: sha256(sessionToken),
      memberId: member.id,
      inviteId: invite.id,
      expiresAt: invite.expiresAt,
    });
    this.#audit(room, member, "member.join", invite.id, "allowed", {
      detail: `${member.role} joined`,
    });
    this.#flush();
    this.#notify(room, "member_joined");
    this.#sendJson(res, 200, {
      sessionToken,
      member: this.#memberPublic(member),
      expiresAt: invite.expiresAt,
      snapshot: this.#snapshot(room, member, 0),
    });
  }

  #memberPublic(member: MemberRecord) {
    return {
      id: member.id,
      displayName: member.displayName,
      kind: "collaborator" as const,
      role: member.role,
      joinedAt: member.joinedAt,
      inviteId: member.inviteId,
    };
  }

  #snapshot(room: RoomRecord, you: MemberRecord, sinceSeq: number) {
    const events = room.events
      .filter((event) => event.seq > sinceSeq)
      .slice(0, SYNC_PAGE_LIMIT);
    const latest = events[events.length - 1]?.seq ?? sinceSeq;
    return {
      room: {
        version: 1 as const,
        id: room.roomId,
        name: room.name,
        hostingMode: room.hostingMode,
        hostStatus: this.#hostStatus(room),
        // The same full room the relay sends, so the guest app can validate it.
        owner: this.#ownerAuthor(),
        createdAt: room.createdAt,
      },
      you: { memberId: you.id, role: you.role },
      members: room.members
        .filter((member) => !member.removed)
        .map((member) => this.#memberPublic(member)),
      latestSeq: room.seq,
      hostStatus: this.#hostStatus(room),
      events,
      hasMore: latest < room.seq,
      pendingProposals: room.proposals
        .filter((proposal) => proposal.status === "pending")
        .map((proposal) => this.#protocolProposal(proposal)),
    };
  }

  #parseSince(raw: string | null | undefined): number {
    if (raw === null || raw === undefined || raw === "") return 0;
    if (!/^\d{1,15}$/.test(raw)) {
      throw new HttpError(
        400,
        "invalid_request",
        "sinceSeq must be an integer.",
      );
    }
    return Number(raw);
  }

  #sync(
    req: IncomingMessage,
    res: ServerResponse,
    roomId: string,
    url: URL,
  ): void {
    const { room, member } = this.#authenticate(req, roomId);
    const since = this.#parseSince(url.searchParams.get("sinceSeq"));
    this.#sendJson(res, 200, this.#snapshot(room, member, since));
  }

  #stream(
    req: IncomingMessage,
    res: ServerResponse,
    roomId: string,
    url: URL,
  ): void {
    const { room, member, invite } = this.#authenticate(req, roomId);
    const header = req.headers["last-event-id"];
    const since = this.#parseSince(
      url.searchParams.get("sinceSeq") ??
        (typeof header === "string" ? header : null),
    );
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
    });
    res.write("retry: 3000\n: connected\n\n");
    for (const event of room.events.filter((entry) => entry.seq > since)) {
      res.write(sseFrame(event));
    }
    const subscriber: Subscriber = {
      roomId,
      inviteId: invite.id,
      memberId: member.id,
      res,
      closed: false,
      timer: setInterval(() => {
        const live =
          this.#inviteActive(invite) && !room.paused && !member.removed;
        if (!live) this.#closeSubscriber(subscriber);
        else this.#writeSse(subscriber, ": keep-alive\n\n");
      }, this.#options.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS),
    };
    subscriber.timer.unref();
    this.#subscribers.add(subscriber);
    this.#notify(room, "member_joined");
    res.on("close", () => this.#closeSubscriber(subscriber));
  }

  async #postEvent(
    req: IncomingMessage,
    res: ServerResponse,
    roomId: string,
  ): Promise<void> {
    const { room, member } = this.#authenticate(req, roomId);
    if (member.role === "viewer") {
      throw new HttpError(403, "forbidden", "Viewers cannot post to the room.");
    }
    const body = asRecord(await readJsonBody(req), "body");
    rejectUnknownKeys(
      body,
      [
        "classification",
        "payload",
        "text",
        "replyToId",
        "modelLabel",
        "costUsd",
      ],
      "body",
    );
    const classification = body.classification ?? "internal";
    if (!this.#protocol.isShareableClassification(classification)) {
      if (
        classification === "confidential" ||
        classification === "restricted"
      ) {
        throw new HttpError(
          403,
          "classification_blocked",
          "Private or restricted content cannot enter a shared room.",
        );
      }
      throw new HttpError(
        400,
        "invalid_request",
        "classification must be public or internal.",
      );
    }
    const payloadInput =
      body.payload !== undefined
        ? asRecord(body.payload, "payload")
        : { type: "message.posted", text: body.text };
    if (payloadInput.type !== "message.posted") {
      throw new HttpError(
        403,
        "forbidden",
        "Guests can only post chat messages.",
      );
    }
    rejectUnknownKeys(
      payloadInput,
      ["type", "messageId", "text", "replyToId"],
      "payload",
    );
    const text = typeof payloadInput.text === "string" ? payloadInput.text : "";
    if (text.trim().length === 0 || text.length > 100_000) {
      throw new HttpError(
        400,
        "invalid_request",
        "text must be 1-100000 characters.",
      );
    }
    const replyToId = payloadInput.replyToId ?? body.replyToId;
    if (
      replyToId !== undefined &&
      (typeof replyToId !== "string" ||
        replyToId.length === 0 ||
        replyToId.length > 128)
    ) {
      throw new HttpError(400, "invalid_request", "replyToId is not valid.");
    }
    const modelLabel = optionalString(body, "modelLabel", 80);
    let costUsd: number | undefined;
    if (body.costUsd !== undefined) {
      if (
        typeof body.costUsd !== "number" ||
        !Number.isFinite(body.costUsd) ||
        body.costUsd < 0
      ) {
        throw new HttpError(400, "invalid_request", "costUsd is not valid.");
      }
      costUsd = body.costUsd;
    }
    // Guests may paste a key by accident: it is redacted before it is stored or shared.
    const safeText = redactCollabSecrets(text);
    const event = this.#append(
      room,
      this.#memberAuthor(member, {
        ...(modelLabel ? { modelLabel: redactCollabSecrets(modelLabel) } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      }),
      classification,
      {
        type: "message.posted",
        messageId: `msg_${randomUUID()}`,
        text: safeText,
        ...(typeof replyToId === "string" ? { replyToId } : {}),
      },
    );
    this.#sendJson(res, 201, { seq: event.seq, event });
    this.#notify(room, "message");
  }

  // --- Internals: tools --------------------------------------------------------

  #mapTool(tool: string, args: Record<string, unknown>): MappedTool {
    const str = (key: string, max = 512): string | undefined => {
      const value = args[key];
      if (value === undefined) return undefined;
      if (typeof value !== "string" || value.length > max) {
        throw new HttpError(
          400,
          "invalid_request",
          `arguments.${key} must be a string.`,
        );
      }
      return value;
    };
    switch (tool) {
      case "code.read":
        return { target: requiredArg(str("path"), "path") };
      case "code.edit": {
        const content = str("content", 1_000_000);
        const patch = str("patch", 1_000_000);
        if (content === undefined && patch === undefined) {
          throw new HttpError(
            400,
            "invalid_request",
            "arguments.content or arguments.patch is required.",
          );
        }
        return { target: requiredArg(str("path"), "path") };
      }
      case "code.search":
        requiredArg(str("query", 500), "query");
        return { target: str("path") ?? "." };
      case "git.diff":
        return { target: str("path") ?? "." };
      case "git.commit":
        requiredArg(str("message", 500), "message");
        return { target: "" };
      case "code.test":
      case "git.status":
        return { target: "" };
      case "git.push":
        return {
          target: requiredArg(str("repository"), "repository"),
          branch: requiredArg(str("branch"), "branch"),
          force: args.force === true,
        };
      case "github.create_pr":
        requiredArg(str("title", 300), "title");
        return {
          target: requiredArg(str("repository"), "repository"),
          branch: requiredArg(str("head"), "head"),
        };
      case "cloudflare.deploy":
        return {
          target: requiredArg(str("projectName"), "projectName"),
          environment: str("environment", 32),
        };
      case "supabase.migrate":
      case "supabase.sql":
        return {
          target: requiredArg(str("projectRef"), "projectRef"),
          sql: requiredArg(str("sql", 200_000), "sql"),
          environment: str("environment", 32),
        };
      default:
        return { target: typeof args.target === "string" ? args.target : "" };
    }
  }

  #evaluate(
    room: RoomRecord,
    role: CollabRoleV1,
    tool: string,
    args: Record<string, unknown>,
  ): CollabEvaluationV1 {
    let mapped: MappedTool;
    try {
      mapped = this.#mapTool(tool, args);
    } catch {
      return {
        decision: "deny",
        reason: "The request arguments are not valid.",
        httpStatus: 403,
      };
    }
    const extra = mapped;
    return evaluateCollaboratorAction({
      role,
      grants: room.grants,
      actionKind: tool,
      target: extra.target,
      workspaceRoot: room.workspaceRoot,
      ...(extra.sql !== undefined ? { sql: extra.sql } : {}),
      ...(extra.branch !== undefined ? { branch: extra.branch } : {}),
      ...(extra.environment !== undefined
        ? { environment: extra.environment }
        : {}),
      ...(extra.force !== undefined ? { force: extra.force } : {}),
    });
  }

  async #postTool(
    req: IncomingMessage,
    res: ServerResponse,
    roomId: string,
  ): Promise<void> {
    const { room, member, invite } = this.#authenticate(req, roomId);
    const body = asRecord(await readJsonBody(req), "body");
    // Role, grants, approval and key fields are not accepted from guests.
    rejectUnknownKeys(
      body,
      [
        "tool",
        "idempotencyKey",
        "requestId",
        "arguments",
        "modelLabel",
        "costUsd",
      ],
      "body",
    );
    assertNoGuestSecrets(body);
    const tool = requiredString(body, "tool", 128);
    const args =
      body.arguments === undefined ? {} : asRecord(body.arguments, "arguments");
    const requestId =
      optionalString(body, "requestId", 128) ?? `req_${randomUUID()}`;
    const suppliedKey = optionalString(body, "idempotencyKey", 128);
    const modelLabel = optionalString(body, "modelLabel", 80);
    const author = this.#memberAuthor(
      member,
      modelLabel ? { modelLabel } : undefined,
    );
    const digest = this.#protocol.computeCollabPayloadDigest({
      tool,
      arguments: args,
    });
    const idempotencyKey = suppliedKey ?? `auto_${digest.slice(0, 32)}`;

    // Policy comes from the invite-derived role and the host's grants only.
    const evaluation = this.#evaluate(room, member.role, tool, args);
    const result = (
      status: number,
      payload: {
        status: "ok" | "error" | "pending_approval";
        proposalId?: string;
        output?: string;
        error?: string;
      },
    ) =>
      this.#sendJson(res, status, {
        version: 1,
        requestId,
        idempotencyKey,
        ...payload,
      });

    if (evaluation.decision === "deny") {
      this.#audit(room, member, tool, safeTarget(args), "denied", {
        payloadDigest: digest,
        detail: evaluation.reason,
      });
      this.#notify(room, "audit");
      return result(403, { status: "error", error: evaluation.reason });
    }

    if (isSandboxTool(tool)) {
      return await this.#runSandboxTool(
        room,
        member,
        invite,
        tool,
        args,
        author,
        evaluation,
        digest,
        result,
      );
    }
    if (!isExternalTool(tool)) {
      this.#audit(room, member, tool, "", "denied", { payloadDigest: digest });
      return result(403, {
        status: "error",
        error: "Tool is not available in shared projects.",
      });
    }

    // External write: idempotent per member and key.
    const scopeKey = this.#idempotencyScope(member.id, idempotencyKey);
    const existing = room.idempotency[scopeKey];
    if (existing) {
      if (existing.digest !== digest) {
        return result(409, {
          status: "error",
          error:
            "This idempotency key was already used for a different request.",
        });
      }
      return result(existing.httpStatus, {
        status: existing.status,
        ...(existing.proposalId ? { proposalId: existing.proposalId } : {}),
        ...(existing.output !== undefined ? { output: existing.output } : {}),
        ...(existing.error !== undefined ? { error: existing.error } : {}),
      });
    }
    const remember = (record: IdempotencyRecord) => {
      room.idempotency[scopeKey] = record;
      const keys = Object.keys(room.idempotency);
      for (const key of keys.slice(
        0,
        Math.max(0, keys.length - COLLAB_HOST_MAX_IDEMPOTENCY),
      )) {
        delete room.idempotency[key];
      }
    };

    if (evaluation.decision === "require_host_approval") {
      const proposal = this.#createProposal(
        room,
        author,
        tool,
        args,
        digest,
        idempotencyKey,
        evaluation.reason,
      );
      remember({
        digest,
        httpStatus: 202,
        status: "pending_approval",
        proposalId: proposal.id,
        output: evaluation.reason,
      });
      this.#flush();
      this.#notify(room, "proposal_created");
      return result(202, {
        status: "pending_approval",
        proposalId: proposal.id,
        output: evaluation.reason,
      });
    }

    // Scoped trusted auto-approval: still audited, attributed and idempotent.
    const grants = room.grants;
    const executor = this.#options.externalExecutor;
    if (!grants || !executor) {
      this.#audit(room, member, tool, safeTarget(args), "failed", {
        payloadDigest: digest,
        detail: "No executor is connected.",
      });
      return result(501, {
        status: "error",
        error: "This action is not connected on the host yet.",
      });
    }
    const controller = new AbortController();
    const run = this.#registerRun(
      room,
      invite.id,
      tool,
      member.displayName,
      controller,
    );
    remember({
      digest,
      httpStatus: 409,
      status: "error",
      error: "This action is already in progress.",
    });
    try {
      const outcome = await raceAbort(
        executor.execute({
          tool,
          projectId: room.projectId,
          roomId: room.roomId,
          idempotencyKey,
          payloadDigest: digest,
          arguments: args,
          grants,
          workspaceRoot: room.workspaceRoot,
          actor: author,
          approvedBy: "grant",
          signal: controller.signal,
        }),
        controller.signal,
      );
      const output = clip(
        redactCollabSecrets(outcome.output),
        MAX_TOOL_OUTPUT_CHARS,
      );
      room.idempotency[scopeKey] = {
        digest,
        httpStatus: 200,
        status: "ok",
        output,
      };
      this.#audit(room, member, tool, safeTarget(args), "executed", {
        payloadDigest: digest,
        detail: evaluation.reason,
      });
      this.#flush();
      this.#notify(room, "audit");
      return result(200, { status: "ok", output });
    } catch (error) {
      delete room.idempotency[scopeKey];
      const stopped = error instanceof StoppedError;
      const message = stopped
        ? "Stopped by the host."
        : "The action failed on the host.";
      this.#audit(
        room,
        member,
        tool,
        safeTarget(args),
        stopped ? "stopped" : "failed",
        {
          payloadDigest: digest,
          detail: error instanceof Error ? error.message : undefined,
        },
      );
      this.#flush();
      return result(stopped ? 409 : 502, { status: "error", error: message });
    } finally {
      this.#runs.delete(run.runId);
    }
  }

  async #runSandboxTool(
    room: RoomRecord,
    member: MemberRecord,
    invite: InviteRecord,
    tool: CollabSandboxToolV1,
    args: Record<string, unknown>,
    author: CollabAuthorV1,
    evaluation: CollabEvaluationV1,
    digest: string,
    result: (
      status: number,
      payload: { status: "ok" | "error"; output?: string; error?: string },
    ) => void,
  ): Promise<void> {
    const executor = this.#options.sandboxExecutor;
    const workspaceRoot = room.workspaceRoot;
    if (!executor || !workspaceRoot) {
      return result(501, {
        status: "error",
        error: "The project sandbox is not connected on the host.",
      });
    }
    if (tool === "git.commit" && Array.isArray(args.paths)) {
      for (const entry of args.paths) {
        const confined = confineToWorkspace(
          workspaceRoot,
          typeof entry === "string" ? entry : "",
        );
        if (!confined.ok) {
          this.#audit(room, member, tool, "paths", "denied", {
            payloadDigest: digest,
            detail: confined.reason,
          });
          return result(403, { status: "error", error: confined.reason });
        }
      }
    }
    const controller = new AbortController();
    const run = this.#registerRun(
      room,
      invite.id,
      tool,
      member.displayName,
      controller,
    );
    this.#audit(room, member, tool, safeTarget(args), "allowed", {
      payloadDigest: digest,
    });
    try {
      const outcome = await raceAbort(
        executor.execute({
          tool,
          projectId: room.projectId,
          roomId: room.roomId,
          runId: run.runId,
          workspaceRoot,
          ...(evaluation.resolvedPath
            ? { resolvedPath: evaluation.resolvedPath }
            : {}),
          arguments: args,
          actor: author,
          signal: controller.signal,
          onOutput: (chunk) => {
            if (controller.signal.aborted || room.paused) return;
            const text = clip(
              redactCollabSecrets(chunk.text),
              MAX_TERMINAL_CHUNK_CHARS,
            );
            if (text.length === 0) return;
            this.#append(room, author, "internal", {
              type: "terminal.chunk",
              runId: run.runId,
              stream: chunk.stream === "stderr" ? "stderr" : "stdout",
              text,
            });
          },
        }),
        controller.signal,
      );
      if (outcome.diff) {
        this.#append(room, author, "internal", {
          type: "code.diff_updated",
          path: clip(outcome.diff.path, 500),
          unifiedDiff: clip(
            redactCollabSecrets(outcome.diff.unifiedDiff),
            200_000,
          ),
          ...(outcome.diff.checkpointId
            ? { checkpointId: outcome.diff.checkpointId }
            : {}),
        });
      }
      this.#audit(room, member, tool, safeTarget(args), "executed", {
        payloadDigest: digest,
      });
      this.#schedulePersist();
      return result(200, {
        status: "ok",
        output: clip(
          redactCollabSecrets(outcome.output),
          MAX_TOOL_OUTPUT_CHARS,
        ),
      });
    } catch (error) {
      const stopped =
        error instanceof StoppedError || controller.signal.aborted;
      this.#audit(
        room,
        member,
        tool,
        safeTarget(args),
        stopped ? "stopped" : "failed",
        {
          payloadDigest: digest,
          detail: error instanceof Error ? error.message : undefined,
        },
      );
      return result(stopped ? 409 : 502, {
        status: "error",
        error: stopped ? "Stopped by the host." : "The sandbox command failed.",
      });
    } finally {
      this.#runs.delete(run.runId);
    }
  }

  #createProposal(
    room: RoomRecord,
    actor: CollabAuthorV1,
    tool: CollabExternalToolV1,
    args: Record<string, unknown>,
    digest: string,
    idempotencyKey: string,
    reason: string,
  ): ProposalRecord {
    const { actionKind, target, preview } = describeExternal(tool, args);
    const proposal: ProposalRecord = {
      id: `prop_${randomUUID()}`,
      roomId: room.roomId,
      idempotencyKey,
      payloadDigest: digest,
      actor,
      actionKind,
      target: clip(redactCollabSecrets(target), 500),
      preview: {
        kind: preview.kind,
        text: clip(redactCollabSecrets(preview.text), 100_000),
      },
      status: "pending",
      createdAt: this.#now().toISOString(),
      tool,
      reason,
      payload: args,
    };
    room.proposals.push(proposal);
    if (room.proposals.length > COLLAB_HOST_MAX_PROPOSALS) {
      room.proposals.splice(
        0,
        room.proposals.length - COLLAB_HOST_MAX_PROPOSALS,
      );
    }
    this.#append(room, actor, "internal", {
      type: "proposal.created",
      proposal: this.#protocolProposal(proposal),
    });
    this.#audit(room, actor, tool, proposal.target, "queued", {
      payloadDigest: digest,
      detail: reason,
    });
    return proposal;
  }
}

// --- Free helpers ------------------------------------------------------------

function sseFrame(event: CollabSyncEventV1): string {
  return `id: ${event.seq}\nevent: sync\ndata: ${JSON.stringify(event)}\n\n`;
}

function requiredArg(value: string | undefined, name: string): string {
  if (value === undefined || value.length === 0) {
    throw new HttpError(
      400,
      "invalid_request",
      `arguments.${name} is required.`,
    );
  }
  return value;
}

function safeTarget(args: Record<string, unknown>): string {
  for (const key of ["path", "repository", "projectName", "projectRef"]) {
    const value = args[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function describeGrants(
  grants: CollabProjectResourceGrantsV1 | undefined,
): string {
  if (!grants) return "none";
  const parts: string[] = [];
  if (grants.github) parts.push(`github:${grants.github.repository}`);
  if (grants.cloudflare)
    parts.push(`cloudflare:${grants.cloudflare.projectName}`);
  if (grants.supabase) parts.push(`supabase:${grants.supabase.projectRef}`);
  if (grants.codingSandbox) {
    parts.push(
      `sandbox:${grants.codingSandbox.readOnly ? "read-only" : "read-write"}`,
    );
  }
  return parts.join(", ") || "none";
}

function describeExternal(
  tool: CollabExternalToolV1,
  args: Record<string, unknown>,
): {
  actionKind: CollabActionKindV1;
  target: string;
  preview: CollabPreviewV1;
} {
  const text = (key: string): string =>
    typeof args[key] === "string" ? (args[key] as string) : "";
  switch (tool) {
    case "git.push":
      return {
        actionKind: "git.push",
        target: `${text("repository")}@${text("branch")}`,
        preview: {
          kind: "command",
          text: `git push${args.force === true ? " --force" : ""} origin ${text("branch")}  (${text("repository")})`,
        },
      };
    case "github.create_pr":
      return {
        actionKind: "git.pull_request",
        target: `${text("repository")}:${text("head")}`,
        preview: {
          kind: "command",
          text: `Open pull request "${text("title")}" from ${text("head")} into ${text("base") || "the default branch"} on ${text("repository")}\n\n${text("body")}`,
        },
      };
    case "cloudflare.deploy":
      return {
        actionKind: "cloudflare.deploy",
        target: `${text("projectName")} (${text("environment") || "production"})`,
        preview: {
          kind: "deploy",
          text: `Deploy ${text("projectName")} to ${text("environment") || "production"}`,
        },
      };
    case "supabase.migrate":
    case "supabase.sql":
      return {
        actionKind:
          tool === "supabase.sql" ? "supabase.sql" : "supabase.migration",
        target: `${text("projectRef")} (${text("environment") || "production"})`,
        preview: { kind: "sql", text: text("sql") },
      };
  }
}

/** Resolves with `work`, or rejects the moment `signal` aborts (even if work ignores it). */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(new StoppedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new StoppedError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function normalizePersistedState(
  raw: PersistedCollabHostStateV1 | undefined,
  protocol: CollabProtocol,
): PersistedCollabHostStateV1 {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.rooms)) {
    return { schemaVersion: 1, rooms: [] };
  }
  const rooms: RoomRecord[] = [];
  for (const room of raw.rooms) {
    if (
      !room ||
      typeof room.projectId !== "string" ||
      typeof room.roomId !== "string"
    )
      continue;
    let grants = room.grants;
    if (grants !== undefined) {
      try {
        protocol.assertCollabResourceGrants(grants);
      } catch {
        grants = undefined; // Fail closed: invalid stored grants grant nothing.
      }
    }
    let shared = room.shared;
    if (shared !== undefined) {
      try {
        shared = sharedItems(shared);
      } catch {
        shared = undefined; // The same: an unreadable choice shares nothing.
      }
    }
    rooms.push({
      ...room,
      grants,
      shared,
      invites: Array.isArray(room.invites) ? room.invites : [],
      members: Array.isArray(room.members) ? room.members : [],
      sessions: Array.isArray(room.sessions) ? room.sessions : [],
      events: Array.isArray(room.events) ? room.events : [],
      proposals: Array.isArray(room.proposals) ? room.proposals : [],
      audit: Array.isArray(room.audit) ? room.audit : [],
      idempotency:
        room.idempotency && typeof room.idempotency === "object"
          ? room.idempotency
          : {},
      seq: typeof room.seq === "number" ? room.seq : 0,
      paused: room.paused === true,
    });
  }
  return { schemaVersion: 1, rooms };
}

async function createCollabHostKeyProvider(
  keyPath: string,
  encryptionAdapter?: CollabHostEncryptionAdapterV1,
): Promise<LocalStateProfileKeyProvider> {
  const encryption =
    encryptionAdapter ?? (await loadElectronSafeStorageAdapter());
  if (!encryption.available()) {
    throw new Error(
      "Secure storage is unavailable for the collaboration host.",
    );
  }
  let key: Buffer;
  try {
    key = Buffer.from(encryption.decrypt(await readFile(keyPath)), "base64");
  } catch (error) {
    if (!(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error;
    }
    key = randomBytes(32);
    await mkdir(dirname(keyPath), { recursive: true });
    await writePrivateFile(keyPath, encryption.encrypt(key.toString("base64")));
  }
  if (key.byteLength !== 32) {
    throw new Error("Stored collab-host key is invalid.");
  }
  return {
    getProfileKey: () => ({ key, keyId: "collab-host-v1" }),
  };
}

async function loadElectronSafeStorageAdapter(): Promise<CollabHostEncryptionAdapterV1> {
  const electron = await import("electron");
  const storage = electron.safeStorage;
  return {
    available: () => Boolean(storage?.isEncryptionAvailable()),
    encrypt: (plaintext) => storage.encryptString(plaintext),
    decrypt: (encrypted) => storage.decryptString(encrypted),
  };
}
