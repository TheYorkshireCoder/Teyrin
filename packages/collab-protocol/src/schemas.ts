import { createHash } from "node:crypto";

/**
 * Versioned wire contracts for Teyrin shared project rooms (Phase 5.5).
 *
 * Everything here is data-only plus pure helpers so the same code runs in the
 * Electron main process, the cloud relay (Node or Cloudflare Workers) and the
 * guest web app. Validators fail closed: anything unexpected throws a
 * `CollabProtocolError`.
 */

export const COLLAB_PROTOCOL_VERSION = 1 as const;

export type CollabHostingModeV1 = "cloud" | "pc_live" | "hybrid";
export type CollabRoleV1 = "viewer" | "editor" | "trusted_collaborator";
export type CollabHostStatusV1 = "online" | "paused" | "offline";
export type CollabAuthorKindV1 = "owner" | "collaborator";

/** Same ordering and labels as the desktop data classification. */
export type CollabClassificationV1 =
  "public" | "internal" | "confidential" | "restricted";

export const COLLAB_HOSTING_MODES: readonly CollabHostingModeV1[] = [
  "cloud",
  "pc_live",
  "hybrid",
];
export const COLLAB_ROLES: readonly CollabRoleV1[] = [
  "viewer",
  "editor",
  "trusted_collaborator",
];
export const COLLAB_HOST_STATUSES: readonly CollabHostStatusV1[] = [
  "online",
  "paused",
  "offline",
];
export const COLLAB_CLASSIFICATIONS: readonly CollabClassificationV1[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

export class CollabProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CollabProtocolError";
  }
}

// --- Authors, members, invites, rooms ------------------------------------

export interface CollabAuthorV1 {
  readonly id: string;
  readonly displayName: string;
  readonly kind: CollabAuthorKindV1;
  /** The owner is recorded as `trusted_collaborator` (the highest tier). */
  readonly role: CollabRoleV1;
  readonly modelLabel?: string;
  readonly costUsd?: number;
}

export interface CollabMemberV1 {
  readonly id: string;
  readonly displayName: string;
  readonly kind: CollabAuthorKindV1;
  readonly role: CollabRoleV1;
  readonly joinedAt: string;
  readonly inviteId?: string;
}

/** The raw invite token is never stored; only its SHA-256 hash is. */
export interface CollabInviteV1 {
  readonly version: typeof COLLAB_PROTOCOL_VERSION;
  readonly id: string;
  readonly roomId: string;
  readonly tokenHash: string;
  readonly role: CollabRoleV1;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly revokedAt?: string;
}

export interface CollabRoomV1 {
  readonly version: typeof COLLAB_PROTOCOL_VERSION;
  readonly id: string;
  readonly name: string;
  readonly hostingMode: CollabHostingModeV1;
  readonly hostStatus: CollabHostStatusV1;
  readonly owner: CollabAuthorV1;
  readonly createdAt: string;
  readonly grants?: CollabProjectResourceGrantsV1;
}

// --- Project resource grants ---------------------------------------------

export interface CollabProjectResourceGrantsV1 {
  readonly github?: {
    readonly repository: string;
    readonly allowedBranchGlobs: readonly string[];
    readonly protectDefaultBranch: true;
  };
  readonly cloudflare?: {
    readonly projectName: string;
    readonly allowPreviewDeploy: boolean;
    readonly allowProductionDeploy: false;
  };
  readonly supabase?: {
    readonly projectRef: string;
    readonly allowDevBranch: boolean;
    readonly allowProductionWrite: false;
  };
  readonly codingSandbox?: {
    readonly workspaceId: string;
    readonly readOnly: boolean;
  };
  /** Gmail, Calendar, Drive, Outlook, Notion... are never reachable. */
  readonly personalConnectorsAllowed: false;
}

// --- Sync events -----------------------------------------------------------

export type CollabActionKindV1 =
  | "file.write"
  | "sandbox.command"
  | "git.push"
  | "git.pull_request"
  | "cloudflare.deploy"
  | "supabase.sql"
  | "supabase.migration";

export type CollabProposalStatusV1 =
  "pending" | "approved" | "denied" | "executed";

export interface CollabPreviewV1 {
  readonly kind: "diff" | "sql" | "command" | "deploy";
  readonly text: string;
}

export interface CollabApprovalProposalV1 {
  readonly version: typeof COLLAB_PROTOCOL_VERSION;
  readonly id: string;
  readonly roomId: string;
  readonly idempotencyKey: string;
  /** Lowercase hex SHA-256 of the canonical JSON of the exact payload. */
  readonly payloadDigest: string;
  readonly actor: CollabAuthorV1;
  readonly actionKind: CollabActionKindV1;
  readonly target: string;
  readonly preview: CollabPreviewV1;
  readonly status: CollabProposalStatusV1;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly resolvedBy?: string;
}

export interface CollabToolRequestV1 {
  readonly version: typeof COLLAB_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly roomId: string;
  readonly idempotencyKey: string;
  readonly actor: CollabAuthorV1;
  readonly tool: string;
  readonly actionKind: CollabActionKindV1;
  readonly target: string;
  readonly payloadDigest: string;
  readonly preview?: CollabPreviewV1;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface CollabToolResultV1 {
  readonly version: typeof COLLAB_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly status: "ok" | "error" | "pending_approval";
  readonly proposalId?: string;
  readonly output?: string;
  readonly error?: string;
}

export type CollabSyncPayloadV1 =
  | {
      readonly type: "message.posted";
      readonly messageId: string;
      readonly text: string;
      readonly replyToId?: string;
    }
  | {
      readonly type: "file.shared";
      readonly fileId: string;
      readonly path: string;
      readonly mediaType: string;
      readonly sizeBytes: number;
      readonly sha256: string;
      readonly text?: string;
    }
  | {
      readonly type: "artifact.shared";
      readonly artifactId: string;
      readonly title: string;
      readonly kind: string;
      readonly content: string;
    }
  | {
      readonly type: "code.diff_updated";
      readonly path: string;
      readonly unifiedDiff: string;
      readonly checkpointId?: string;
    }
  | {
      readonly type: "terminal.chunk";
      readonly runId: string;
      readonly stream: "stdout" | "stderr";
      readonly text: string;
    }
  | {
      readonly type: "proposal.created";
      readonly proposal: CollabApprovalProposalV1;
    }
  | {
      readonly type: "proposal.resolved";
      readonly proposalId: string;
      readonly status: Exclude<CollabProposalStatusV1, "pending">;
    }
  | {
      readonly type: "host.status_changed";
      readonly status: CollabHostStatusV1;
    }
  | {
      readonly type: "run.stopped";
      readonly runId?: string;
      readonly reason: string;
    };

export type CollabSyncEventTypeV1 = CollabSyncPayloadV1["type"];

export const COLLAB_SYNC_EVENT_TYPES: readonly CollabSyncEventTypeV1[] = [
  "message.posted",
  "file.shared",
  "artifact.shared",
  "code.diff_updated",
  "terminal.chunk",
  "proposal.created",
  "proposal.resolved",
  "host.status_changed",
  "run.stopped",
];

export interface CollabSyncEventV1 {
  readonly version: typeof COLLAB_PROTOCOL_VERSION;
  /** Strictly increasing per room, starting at 1. */
  readonly seq: number;
  readonly roomId: string;
  readonly timestamp: string;
  readonly author: CollabAuthorV1;
  readonly classification: CollabClassificationV1;
  readonly payload: CollabSyncPayloadV1;
}

// --- Pure helpers ----------------------------------------------------------

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** SHA-256 (lowercase hex) of the raw invite token. Only this is ever stored. */
export function hashInviteToken(rawToken: string): string {
  if (typeof rawToken !== "string" || rawToken.length === 0) {
    throw new CollabProtocolError("Invite token must be a non-empty string.");
  }
  return sha256Hex(rawToken);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

/** Digest of the exact payload an approval card shows (key order ignored). */
export function computeCollabPayloadDigest(payload: unknown): string {
  return sha256Hex(JSON.stringify(canonicalize(payload)));
}

const PROTECTED_BRANCHES: readonly string[] = ["main", "master"];

function normalizeBranch(branch: string): string {
  return branch.startsWith("refs/heads/")
    ? branch.slice("refs/heads/".length)
    : branch;
}

export function isProtectedBranch(branch: string): boolean {
  if (typeof branch !== "string") return false;
  return PROTECTED_BRANCHES.includes(normalizeBranch(branch).toLowerCase());
}

/** `*` matches within one path segment, `**` matches across segments. */
export function matchesBranchGlob(branch: string, glob: string): boolean {
  if (typeof branch !== "string" || typeof glob !== "string") return false;
  if (branch.length === 0 || glob.length === 0) return false;
  const pattern = normalizeBranch(glob)
    .split(/(\*\*|\*)/)
    .map((part) => {
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      return part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${pattern}$`).test(normalizeBranch(branch));
}

// --- Validation ------------------------------------------------------------

type Rec = Record<string, unknown>;

function fail(message: string): never {
  throw new CollabProtocolError(message);
}

function asRecord(value: unknown, name: string): Rec {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${name} must be an object.`);
  }
  return value as Rec;
}

function str(value: unknown, name: string, max = 256): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    fail(`${name} must be a non-empty string up to ${max} characters.`);
  }
  return value;
}

function optStr(value: unknown, name: string, max = 256): void {
  if (value !== undefined) str(value, name, max);
}

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.length > max) {
    fail(`${name} must be a string up to ${max} characters.`);
  }
  return value;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(`${name} must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

function rejectUnknownKeys(
  record: Rec,
  allowed: readonly string[],
  name: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(`${name} has unknown field "${key}".`);
  }
}

function iso(value: unknown, name: string): void {
  const raw = str(value, name, 40);
  if (Number.isNaN(Date.parse(raw))) fail(`${name} must be an ISO timestamp.`);
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;
const BRANCH_GLOB_PATTERN = /^[A-Za-z0-9._/*-]+$/;
const CLOUDFLARE_PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const SUPABASE_REF_PATTERN = /^[a-z0-9]{6,40}$/;
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function isCollabRole(value: unknown): value is CollabRoleV1 {
  return typeof value === "string" && COLLAB_ROLES.includes(value as never);
}

export function isCollabHostStatus(
  value: unknown,
): value is CollabHostStatusV1 {
  return (
    typeof value === "string" && COLLAB_HOST_STATUSES.includes(value as never)
  );
}

/** Only public and internal content may enter a shared room. */
export function isShareableClassification(
  value: unknown,
): value is "public" | "internal" {
  return value === "public" || value === "internal";
}

export function assertCollabClassification(
  value: unknown,
): asserts value is CollabClassificationV1 {
  oneOf(value, COLLAB_CLASSIFICATIONS, "classification");
}

export function assertCollabAuthor(
  value: unknown,
): asserts value is CollabAuthorV1 {
  const r = asRecord(value, "author");
  rejectUnknownKeys(
    r,
    ["id", "displayName", "kind", "role", "modelLabel", "costUsd"],
    "author",
  );
  str(r.id, "author.id", 128);
  str(r.displayName, "author.displayName", 80);
  oneOf(r.kind, ["owner", "collaborator"], "author.kind");
  oneOf(r.role, COLLAB_ROLES, "author.role");
  optStr(r.modelLabel, "author.modelLabel", 80);
  if (
    r.costUsd !== undefined &&
    (typeof r.costUsd !== "number" ||
      !Number.isFinite(r.costUsd) ||
      r.costUsd < 0)
  ) {
    fail("author.costUsd must be a finite non-negative number.");
  }
}

export function assertCollabResourceGrants(
  value: unknown,
): asserts value is CollabProjectResourceGrantsV1 {
  const g = asRecord(value, "grants");
  rejectUnknownKeys(
    g,
    [
      "github",
      "cloudflare",
      "supabase",
      "codingSandbox",
      "personalConnectorsAllowed",
    ],
    "grants",
  );
  if (g.personalConnectorsAllowed !== false) {
    fail("grants.personalConnectorsAllowed must be exactly false.");
  }

  if (g.github !== undefined) {
    const gh = asRecord(g.github, "grants.github");
    rejectUnknownKeys(
      gh,
      ["repository", "allowedBranchGlobs", "protectDefaultBranch"],
      "grants.github",
    );
    const repository = str(gh.repository, "grants.github.repository", 140);
    if (repository.includes("*") || !REPOSITORY_PATTERN.test(repository)) {
      fail("grants.github.repository must be one exact owner/name repository.");
    }
    if (gh.protectDefaultBranch !== true) {
      fail("grants.github.protectDefaultBranch must be exactly true.");
    }
    if (
      !Array.isArray(gh.allowedBranchGlobs) ||
      gh.allowedBranchGlobs.length === 0 ||
      gh.allowedBranchGlobs.length > 32
    ) {
      fail("grants.github.allowedBranchGlobs must list 1-32 branch globs.");
    }
    for (const glob of gh.allowedBranchGlobs as unknown[]) {
      const pattern = str(glob, "grants.github.allowedBranchGlobs[]", 120);
      if (!BRANCH_GLOB_PATTERN.test(pattern) || pattern.includes("..")) {
        fail(`Branch glob "${pattern}" contains unsupported characters.`);
      }
      for (const protectedName of PROTECTED_BRANCHES) {
        if (matchesBranchGlob(protectedName, pattern)) {
          fail(
            `Branch glob "${pattern}" would allow the protected branch "${protectedName}".`,
          );
        }
      }
    }
  }

  if (g.cloudflare !== undefined) {
    const cf = asRecord(g.cloudflare, "grants.cloudflare");
    rejectUnknownKeys(
      cf,
      ["projectName", "allowPreviewDeploy", "allowProductionDeploy"],
      "grants.cloudflare",
    );
    const name = str(cf.projectName, "grants.cloudflare.projectName", 63);
    if (!CLOUDFLARE_PROJECT_PATTERN.test(name)) {
      fail("grants.cloudflare.projectName must be one exact project name.");
    }
    if (typeof cf.allowPreviewDeploy !== "boolean") {
      fail("grants.cloudflare.allowPreviewDeploy must be a boolean.");
    }
    if (cf.allowProductionDeploy !== false) {
      fail("grants.cloudflare.allowProductionDeploy must be exactly false.");
    }
  }

  if (g.supabase !== undefined) {
    const sb = asRecord(g.supabase, "grants.supabase");
    rejectUnknownKeys(
      sb,
      ["projectRef", "allowDevBranch", "allowProductionWrite"],
      "grants.supabase",
    );
    const ref = str(sb.projectRef, "grants.supabase.projectRef", 40);
    if (!SUPABASE_REF_PATTERN.test(ref)) {
      fail("grants.supabase.projectRef must be one exact project reference.");
    }
    if (typeof sb.allowDevBranch !== "boolean") {
      fail("grants.supabase.allowDevBranch must be a boolean.");
    }
    if (sb.allowProductionWrite !== false) {
      fail("grants.supabase.allowProductionWrite must be exactly false.");
    }
  }

  if (g.codingSandbox !== undefined) {
    const cs = asRecord(g.codingSandbox, "grants.codingSandbox");
    rejectUnknownKeys(cs, ["workspaceId", "readOnly"], "grants.codingSandbox");
    const id = str(cs.workspaceId, "grants.codingSandbox.workspaceId", 128);
    if (!WORKSPACE_ID_PATTERN.test(id)) {
      fail("grants.codingSandbox.workspaceId is not a valid workspace id.");
    }
    if (typeof cs.readOnly !== "boolean") {
      fail("grants.codingSandbox.readOnly must be a boolean.");
    }
  }
}

export function assertCollabInvite(
  value: unknown,
): asserts value is CollabInviteV1 {
  const r = asRecord(value, "invite");
  rejectUnknownKeys(
    r,
    [
      "version",
      "id",
      "roomId",
      "tokenHash",
      "role",
      "createdAt",
      "expiresAt",
      "revoked",
      "revokedAt",
    ],
    "invite",
  );
  if (r.version !== COLLAB_PROTOCOL_VERSION) fail("invite.version must be 1.");
  str(r.id, "invite.id", 128);
  str(r.roomId, "invite.roomId", 128);
  if (typeof r.tokenHash !== "string" || !DIGEST_PATTERN.test(r.tokenHash)) {
    fail("invite.tokenHash must be a SHA-256 hex digest.");
  }
  oneOf(r.role, COLLAB_ROLES, "invite.role");
  iso(r.createdAt, "invite.createdAt");
  iso(r.expiresAt, "invite.expiresAt");
  if (typeof r.revoked !== "boolean") fail("invite.revoked must be a boolean.");
  if (r.revokedAt !== undefined) iso(r.revokedAt, "invite.revokedAt");
}

export function assertCollabRoom(
  value: unknown,
): asserts value is CollabRoomV1 {
  const r = asRecord(value, "room");
  rejectUnknownKeys(
    r,
    [
      "version",
      "id",
      "name",
      "hostingMode",
      "hostStatus",
      "owner",
      "createdAt",
      "grants",
    ],
    "room",
  );
  if (r.version !== COLLAB_PROTOCOL_VERSION) fail("room.version must be 1.");
  str(r.id, "room.id", 128);
  str(r.name, "room.name", 120);
  oneOf(r.hostingMode, COLLAB_HOSTING_MODES, "room.hostingMode");
  oneOf(r.hostStatus, COLLAB_HOST_STATUSES, "room.hostStatus");
  assertCollabAuthor(r.owner);
  iso(r.createdAt, "room.createdAt");
  if (r.grants !== undefined) assertCollabResourceGrants(r.grants);
}

const ACTION_KINDS: readonly CollabActionKindV1[] = [
  "file.write",
  "sandbox.command",
  "git.push",
  "git.pull_request",
  "cloudflare.deploy",
  "supabase.sql",
  "supabase.migration",
];

function assertPreview(value: unknown, name: string): void {
  const p = asRecord(value, name);
  rejectUnknownKeys(p, ["kind", "text"], name);
  oneOf(p.kind, ["diff", "sql", "command", "deploy"], `${name}.kind`);
  text(p.text, `${name}.text`, 100_000);
}

export function assertCollabApprovalProposal(
  value: unknown,
): asserts value is CollabApprovalProposalV1 {
  const r = asRecord(value, "proposal");
  rejectUnknownKeys(
    r,
    [
      "version",
      "id",
      "roomId",
      "idempotencyKey",
      "payloadDigest",
      "actor",
      "actionKind",
      "target",
      "preview",
      "status",
      "createdAt",
      "resolvedAt",
      "resolvedBy",
    ],
    "proposal",
  );
  if (r.version !== COLLAB_PROTOCOL_VERSION) {
    fail("proposal.version must be 1.");
  }
  str(r.id, "proposal.id", 128);
  str(r.roomId, "proposal.roomId", 128);
  str(r.idempotencyKey, "proposal.idempotencyKey", 128);
  if (
    typeof r.payloadDigest !== "string" ||
    !DIGEST_PATTERN.test(r.payloadDigest)
  ) {
    fail("proposal.payloadDigest must be a SHA-256 hex digest.");
  }
  assertCollabAuthor(r.actor);
  oneOf(r.actionKind, ACTION_KINDS, "proposal.actionKind");
  str(r.target, "proposal.target", 512);
  assertPreview(r.preview, "proposal.preview");
  oneOf(
    r.status,
    ["pending", "approved", "denied", "executed"],
    "proposal.status",
  );
  iso(r.createdAt, "proposal.createdAt");
  if (r.resolvedAt !== undefined) iso(r.resolvedAt, "proposal.resolvedAt");
  optStr(r.resolvedBy, "proposal.resolvedBy", 128);
}

export function assertCollabToolRequest(
  value: unknown,
): asserts value is CollabToolRequestV1 {
  const r = asRecord(value, "toolRequest");
  rejectUnknownKeys(
    r,
    [
      "version",
      "requestId",
      "roomId",
      "idempotencyKey",
      "actor",
      "tool",
      "actionKind",
      "target",
      "payloadDigest",
      "preview",
      "arguments",
    ],
    "toolRequest",
  );
  if (r.version !== COLLAB_PROTOCOL_VERSION) {
    fail("toolRequest.version must be 1.");
  }
  str(r.requestId, "toolRequest.requestId", 128);
  str(r.roomId, "toolRequest.roomId", 128);
  str(r.idempotencyKey, "toolRequest.idempotencyKey", 128);
  assertCollabAuthor(r.actor);
  str(r.tool, "toolRequest.tool", 128);
  oneOf(r.actionKind, ACTION_KINDS, "toolRequest.actionKind");
  str(r.target, "toolRequest.target", 512);
  if (
    typeof r.payloadDigest !== "string" ||
    !DIGEST_PATTERN.test(r.payloadDigest)
  ) {
    fail("toolRequest.payloadDigest must be a SHA-256 hex digest.");
  }
  if (r.preview !== undefined) assertPreview(r.preview, "toolRequest.preview");
  asRecord(r.arguments, "toolRequest.arguments");
}

export function assertCollabToolResult(
  value: unknown,
): asserts value is CollabToolResultV1 {
  const r = asRecord(value, "toolResult");
  rejectUnknownKeys(
    r,
    [
      "version",
      "requestId",
      "idempotencyKey",
      "status",
      "proposalId",
      "output",
      "error",
    ],
    "toolResult",
  );
  if (r.version !== COLLAB_PROTOCOL_VERSION) {
    fail("toolResult.version must be 1.");
  }
  str(r.requestId, "toolResult.requestId", 128);
  str(r.idempotencyKey, "toolResult.idempotencyKey", 128);
  oneOf(r.status, ["ok", "error", "pending_approval"], "toolResult.status");
  optStr(r.proposalId, "toolResult.proposalId", 128);
  if (r.output !== undefined) text(r.output, "toolResult.output", 1_000_000);
  if (r.error !== undefined) text(r.error, "toolResult.error", 10_000);
  if (r.status === "pending_approval" && r.proposalId === undefined) {
    fail("toolResult.proposalId is required while pending approval.");
  }
}

export function assertCollabSyncPayload(
  value: unknown,
): asserts value is CollabSyncPayloadV1 {
  const p = asRecord(value, "payload");
  const type = oneOf(p.type, COLLAB_SYNC_EVENT_TYPES, "payload.type");
  switch (type) {
    case "message.posted":
      rejectUnknownKeys(
        p,
        ["type", "messageId", "text", "replyToId"],
        "payload",
      );
      str(p.messageId, "payload.messageId", 128);
      str(p.text, "payload.text", 100_000);
      optStr(p.replyToId, "payload.replyToId", 128);
      return;
    case "file.shared":
      rejectUnknownKeys(
        p,
        ["type", "fileId", "path", "mediaType", "sizeBytes", "sha256", "text"],
        "payload",
      );
      str(p.fileId, "payload.fileId", 128);
      str(p.path, "payload.path", 512);
      str(p.mediaType, "payload.mediaType", 128);
      if (
        typeof p.sizeBytes !== "number" ||
        !Number.isInteger(p.sizeBytes) ||
        p.sizeBytes < 0
      ) {
        fail("payload.sizeBytes must be a non-negative integer.");
      }
      if (typeof p.sha256 !== "string" || !DIGEST_PATTERN.test(p.sha256)) {
        fail("payload.sha256 must be a SHA-256 hex digest.");
      }
      if (p.text !== undefined) text(p.text, "payload.text", 1_000_000);
      return;
    case "artifact.shared":
      rejectUnknownKeys(
        p,
        ["type", "artifactId", "title", "kind", "content"],
        "payload",
      );
      str(p.artifactId, "payload.artifactId", 128);
      str(p.title, "payload.title", 200);
      str(p.kind, "payload.kind", 64);
      text(p.content, "payload.content", 1_000_000);
      return;
    case "code.diff_updated":
      rejectUnknownKeys(
        p,
        ["type", "path", "unifiedDiff", "checkpointId"],
        "payload",
      );
      str(p.path, "payload.path", 512);
      text(p.unifiedDiff, "payload.unifiedDiff", 1_000_000);
      optStr(p.checkpointId, "payload.checkpointId", 128);
      return;
    case "terminal.chunk":
      rejectUnknownKeys(p, ["type", "runId", "stream", "text"], "payload");
      str(p.runId, "payload.runId", 128);
      oneOf(p.stream, ["stdout", "stderr"], "payload.stream");
      text(p.text, "payload.text", 100_000);
      return;
    case "proposal.created":
      rejectUnknownKeys(p, ["type", "proposal"], "payload");
      assertCollabApprovalProposal(p.proposal);
      return;
    case "proposal.resolved":
      rejectUnknownKeys(p, ["type", "proposalId", "status"], "payload");
      str(p.proposalId, "payload.proposalId", 128);
      oneOf(p.status, ["approved", "denied", "executed"], "payload.status");
      return;
    case "host.status_changed":
      rejectUnknownKeys(p, ["type", "status"], "payload");
      oneOf(p.status, COLLAB_HOST_STATUSES, "payload.status");
      return;
    case "run.stopped":
      rejectUnknownKeys(p, ["type", "runId", "reason"], "payload");
      optStr(p.runId, "payload.runId", 128);
      str(p.reason, "payload.reason", 500);
      return;
  }
}

export function assertCollabSyncEvent(
  value: unknown,
): asserts value is CollabSyncEventV1 {
  const r = asRecord(value, "event");
  rejectUnknownKeys(
    r,
    [
      "version",
      "seq",
      "roomId",
      "timestamp",
      "author",
      "classification",
      "payload",
    ],
    "event",
  );
  if (r.version !== COLLAB_PROTOCOL_VERSION) fail("event.version must be 1.");
  if (typeof r.seq !== "number" || !Number.isSafeInteger(r.seq) || r.seq < 1) {
    fail("event.seq must be a positive integer.");
  }
  str(r.roomId, "event.roomId", 128);
  iso(r.timestamp, "event.timestamp");
  assertCollabAuthor(r.author);
  assertCollabClassification(r.classification);
  assertCollabSyncPayload(r.payload);
}

/** Events must be strictly increasing with no gaps starting after `afterSeq`. */
export function assertContiguousSeq(
  events: readonly { readonly seq: number }[],
  afterSeq: number,
): void {
  if (
    typeof afterSeq !== "number" ||
    !Number.isSafeInteger(afterSeq) ||
    afterSeq < 0
  ) {
    fail("afterSeq must be a non-negative integer.");
  }
  let expected = afterSeq + 1;
  for (const event of events) {
    if (event.seq !== expected) {
      fail(`Expected seq ${expected} but received ${event.seq}.`);
    }
    expected += 1;
  }
}
