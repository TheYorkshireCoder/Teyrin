import { createHash } from "node:crypto";

import type { ToolWriteRequestV1 } from "./connector-tools.js";
import { hostRunApprovalKey } from "./host-run-approval.js";

/*
 * Stage H3 resource-bound scoped approval grant contract and evaluation engine.
 *
 * Security invariants (AGENTS.md Rules 2 & 3):
 * - Grants are bound to explicit resource constraints (project, workspace,
 *   worktree, operation, safe command/argument pattern, target origin/branch,
 *   permitted network domains, expiry, and maximum uses).
 * - Scope intersection (`intersectApprovalScopes`) is strictly monotonic:
 *   narrowest constraints always win and intersection can never widen access.
 * - Evaluation enforces deny-wins-over-allow: any matching active `deny` grant
 *   overrides every `allow` grant (including `session` and `always_allow`).
 * - Command/argument pattern matching blocks shell metacharacters, chaining,
 *   command/process substitution, redirection, and control characters before
 *   matching any allow pattern.
 */

export const APPROVAL_GRANT_SCHEMA_VERSION = 1 as const;

export type ApprovalGrantEffectV1 = "allow" | "deny";

export type ApprovalGrantSourceV1 =
  "always" | "once" | "pattern" | "policy" | "session";

export interface ApprovalResourceScopeV1 {
  /** Normalized safe command or argument pattern (bounded glob or prefix). */
  readonly argumentPattern?: string;
  /** ISO-8601 expiry timestamp; grant stops matching once `now >= expiresAt`. */
  readonly expiresAt?: string;
  /** Positive integer upper bound on how many executions this scope allows. */
  readonly maxUses?: number;
  /** Normalized operation key (for example `code.network_run`, `github.push`). */
  readonly operation?: string;
  /** Normalized lowercase hostnames permitted for network targets. */
  readonly permittedDomains?: readonly string[];
  /** Owning Teyrin project identifier. */
  readonly projectId?: string;
  /** Normalized target git branch (without `refs/heads/`). */
  readonly targetBranch?: string;
  /** Normalized target repository, remote, or origin URL. */
  readonly targetOrigin?: string;
  /** Owning coding workspace identifier. */
  readonly workspaceId?: string;
  /** Normalized absolute worktree root path. */
  readonly worktreePath?: string;
}

export interface ApprovalGrantV1 {
  readonly createdAt: string;
  readonly effect: ApprovalGrantEffectV1;
  readonly id: string;
  readonly reason?: string;
  readonly revoked?: boolean;
  readonly scope: ApprovalResourceScopeV1;
  readonly source: ApprovalGrantSourceV1;
  /** Exact approval rule key (`resolveApprovalRuleKey`) or `"*"` for all tools. */
  readonly toolName: string;
  readonly useCount: number;
  readonly usesRemaining?: number;
}

export interface ApprovalGrantEvaluationOptionsV1 {
  readonly now?: Date;
  readonly policyCeiling?: ApprovalResourceScopeV1;
  readonly toolKey?: string;
}

export interface ApprovalGrantEvaluationResultV1 {
  readonly allowed: boolean;
  readonly denied: boolean;
  readonly deniedByGrantId?: string;
  readonly effectiveScope?: ApprovalResourceScopeV1;
  readonly matchedGrant?: ApprovalGrantV1;
  readonly matchedGrantId?: string;
  readonly reason: string;
}

const MAX_PATTERN_LENGTH = 200;
const MAX_PATTERN_WILDCARDS = 4;
const CONTROL_CHAR_RE = /[\r\n\0\p{Cc}]/u;
const SHELL_METACHAR_RE = /&&|\|\||[;&|`><()#]|\$\(|\$\(\(|\$\{|\$'|<\(|>\(/u;
const URL_IN_TEXT_RE = /\b(?:https?|wss?|ssh):\/\/[^\s"'`<>()[\]{};|&]+/giu;
const SCP_GIT_URL_RE = /\bgit@([A-Za-z0-9.-]+):[^\s"'`<>]+/gu;
const HOSTNAME_RE =
  /^(?:\[[0-9a-fA-F:]+\]|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/u;

/**
 * Computes a deterministic SHA-256 hex digest of the canonical deep-sorted JSON
 * representation of `toolName`, `kind`, `destination`, and `payload`.
 * Any key-order change leaves the hash identical; any value mutation changes it.
 */
export function computeApprovalPayloadHash(
  request: ToolWriteRequestV1,
): string {
  const canonical = canonicalJsonStringify({
    destination: request.destination,
    kind: request.kind,
    payload: request.payload,
    toolName: request.toolName,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Serializes any JSON-compatible value with lexicographically sorted object
 * keys at every nesting depth for deterministic hashing.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value
      .map((item) =>
        item === undefined ? "null" : canonicalJsonStringify(item),
      )
      .join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJsonStringify(entry)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return "null";
}

/** Returns true if the candidate contains control characters or shell syntax. */
export function hasUnsafeShellSyntax(candidate: string): boolean {
  return CONTROL_CHAR_RE.test(candidate) || SHELL_METACHAR_RE.test(candidate);
}

/**
 * Validates that a command/argument pattern is safe for bounded ReDoS-proof
 * matching and free of control characters or shell chaining syntax.
 */
export function assertSafeCommandPattern(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("A command pattern is required for allow_pattern.");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PATTERN_LENGTH) {
    throw new TypeError(
      `Command pattern must be between 1 and ${MAX_PATTERN_LENGTH} characters.`,
    );
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new TypeError("Command pattern must not contain control characters.");
  }
  if (SHELL_METACHAR_RE.test(trimmed)) {
    throw new TypeError(
      "Command pattern must not contain shell metacharacters or chaining operators.",
    );
  }
  const wildcardCount = [...trimmed].filter((char) => char === "*").length;
  if (wildcardCount > MAX_PATTERN_WILDCARDS) {
    throw new TypeError(
      `Command pattern may contain at most ${MAX_PATTERN_WILDCARDS} wildcards.`,
    );
  }
  if (/^[\s*]+$/u.test(trimmed)) {
    throw new TypeError("Command pattern cannot match every command.");
  }
  return normalizeSpaces(trimmed);
}

/**
 * Matches a command or target string against a validated safe pattern without
 * arbitrary regex execution (ReDoS-proof):
 * - Rejects any candidate containing shell chaining, pipes, redirection,
 *   command/process substitution, or control characters before matching.
 * - Patterns with `*` perform bounded glob matching across literal segments.
 * - Patterns without `*` match either exact text or a whitespace-delimited
 *   command prefix (for example `"pnpm test"` matches `"pnpm test --filter a"`
 *   but does not match `"pnpm testevil"`).
 */
export function matchesSafeCommandPattern(
  candidate: string,
  pattern: string,
): boolean {
  if (hasUnsafeShellSyntax(candidate)) return false;
  if (hasUnsafeShellSyntax(pattern)) return false;
  return matchBoundedPattern(candidate, pattern);
}

function matchBoundedPattern(candidate: string, pattern: string): boolean {
  const target = normalizeSpaces(candidate);
  const normalised = normalizeSpaces(pattern);
  if (!target || !normalised) return false;
  if (!normalised.includes("*")) {
    return target === normalised || target.startsWith(`${normalised} `);
  }
  const segments = normalised.split("*");
  let cursor = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.length === 0) continue;
    if (index === 0) {
      if (!target.startsWith(segment)) return false;
      cursor = segment.length;
    } else if (index === segments.length - 1) {
      if (!target.endsWith(segment)) return false;
      return cursor <= target.length - segment.length;
    } else {
      const found = target.indexOf(segment, cursor);
      if (found === -1) return false;
      cursor = found + segment.length;
    }
  }
  return true;
}

/** Normalizes a single hostname to lowercase without trailing dots or ports. */
export function normalizeDomainHostname(raw: string): string | undefined {
  let value = raw.trim().toLowerCase();
  if (!value) return undefined;
  if (value.includes("://")) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return undefined;
    }
  } else {
    // Strip path/query/fragment or port if provided without scheme.
    const slashIdx = value.search(/[/?#]/u);
    if (slashIdx !== -1) value = value.slice(0, slashIdx);
    if (!value.startsWith("[")) {
      const colonIdx = value.indexOf(":");
      if (colonIdx !== -1) value = value.slice(0, colonIdx);
    }
  }
  value = value.replace(/\.+$/u, "");
  if (!value || !HOSTNAME_RE.test(value)) return undefined;
  return value;
}

/** Normalizes, deduplicates, and sorts a list of permitted hostnames. */
export function normalizePermittedDomains(
  domains: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  for (const raw of domains) {
    const normalized = normalizeDomainHostname(raw);
    if (normalized) seen.add(normalized);
  }
  return [...seen].sort();
}

/** Normalizes a worktree path consistently across Windows and POSIX platforms. */
export function normalizeWorktreePath(raw: string): string | undefined {
  const trimmed = raw.trim().normalize("NFC");
  if (!trimmed) return undefined;
  let normalized = trimmed.replaceAll("\\", "/").replace(/\/+/gu, "/");
  if (/^[A-Za-z]:\//u.test(normalized)) {
    normalized = `${normalized[0]!.toLowerCase()}${normalized.slice(1)}`;
  }
  if (normalized.length > 1 && !/^[a-z]:\/$/u.test(normalized)) {
    normalized = normalized.replace(/\/+$/u, "");
  }
  return normalized;
}

/** Normalizes a target origin / repository identifier. */
export function normalizeTargetOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^(?:https?|wss?):\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const pathname = parsed.pathname
        .replace(/\.git$/iu, "")
        .replace(/\/+$/u, "");
      return `${parsed.origin.toLowerCase()}${pathname.toLowerCase()}`;
    } catch {
      return trimmed.toLowerCase().replace(/\/+$/u, "");
    }
  }
  return trimmed
    .toLowerCase()
    .replace(/\.git$/iu, "")
    .replace(/\/+$/u, "");
}

/** Normalizes a git branch name (stripping `refs/heads/`). */
export function normalizeTargetBranch(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/^refs\/heads\//u, "");
  return stripped.length > 0 ? stripped : undefined;
}

/** Normalizes an operation identifier. */
export function normalizeOperation(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Normalizes a scope object, dropping empty strings and validating fields. */
export function normalizeApprovalScope(
  scope: ApprovalResourceScopeV1 | undefined,
): ApprovalResourceScopeV1 {
  if (!scope) return {};
  const projectId = normalizeIdentifier(scope.projectId);
  const workspaceId = normalizeIdentifier(scope.workspaceId);
  const worktreePath =
    scope.worktreePath !== undefined
      ? normalizeWorktreePath(scope.worktreePath)
      : undefined;
  const operation =
    scope.operation !== undefined
      ? normalizeOperation(scope.operation)
      : undefined;
  const argumentPattern =
    typeof scope.argumentPattern === "string" &&
    scope.argumentPattern.trim().length > 0
      ? scope.argumentPattern.trim()
      : undefined;
  const targetOrigin =
    scope.targetOrigin !== undefined
      ? normalizeTargetOrigin(scope.targetOrigin)
      : undefined;
  const targetBranch =
    scope.targetBranch !== undefined
      ? normalizeTargetBranch(scope.targetBranch)
      : undefined;
  const permittedDomains =
    scope.permittedDomains !== undefined
      ? normalizePermittedDomains(scope.permittedDomains)
      : undefined;
  const expiresAt = normalizeIsoTimestamp(scope.expiresAt);
  const maxUses = normalizeMaxUses(scope.maxUses);

  return {
    ...(argumentPattern !== undefined ? { argumentPattern } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(maxUses !== undefined ? { maxUses } : {}),
    ...(operation !== undefined ? { operation } : {}),
    ...(permittedDomains !== undefined ? { permittedDomains } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(targetBranch !== undefined ? { targetBranch } : {}),
    ...(targetOrigin !== undefined ? { targetOrigin } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(worktreePath !== undefined ? { worktreePath } : {}),
  };
}

/**
 * Automatically derives a normalized resource scope from both explicit
 * `request.scope` and common tool payload/destination fields (`projectId`,
 * `workspace`, `worktreePath`, `branch`, `repository`, `url`, `command`,
 * `path`, etc.).
 */
export function extractApprovalScopeFromRequest(
  request: ToolWriteRequestV1,
): ApprovalResourceScopeV1 {
  const explicit = normalizeApprovalScope(request.scope);
  const payload = request.payload;

  const projectId =
    explicit.projectId ??
    firstNonEmptyString(payload["projectId"], payload["project"]);

  const workspaceId =
    explicit.workspaceId ??
    firstNonEmptyString(payload["workspaceId"], payload["workspace"]);

  const rawWorktree =
    explicit.worktreePath ??
    firstNonEmptyString(
      payload["worktreePath"],
      payload["worktree"],
      payload["cwd"],
      payload["rootPath"],
      payload["repoPath"],
    ) ??
    extractAbsolutePath(payload["path"]);
  const worktreePath =
    rawWorktree !== undefined ? normalizeWorktreePath(rawWorktree) : undefined;

  const operation =
    explicit.operation ??
    normalizeOperation(request.kind) ??
    normalizeOperation(request.toolName);

  const rawOrigin =
    explicit.targetOrigin ??
    firstNonEmptyString(
      payload["targetOrigin"],
      payload["origin"],
      payload["repository"],
      payload["repo"],
      payload["remote"],
    ) ??
    extractOriginFromUrlPayload(payload["url"], request.kind);
  const targetOrigin =
    rawOrigin !== undefined ? normalizeTargetOrigin(rawOrigin) : undefined;

  const rawBranch =
    explicit.targetBranch ??
    firstNonEmptyString(
      payload["targetBranch"],
      payload["branch"],
      payload["head"],
      payload["into"],
    );
  const targetBranch =
    rawBranch !== undefined ? normalizeTargetBranch(rawBranch) : undefined;

  const extractedDomains = extractDomainsFromRequest(request);
  const hasExplicitDomains = explicit.permittedDomains !== undefined;
  const mergedDomains =
    hasExplicitDomains || extractedDomains.length > 0
      ? normalizePermittedDomains([
          ...(explicit.permittedDomains ?? []),
          ...extractedDomains,
        ])
      : undefined;

  const argumentPattern =
    explicit.argumentPattern ?? extractCommandOrArgumentTarget(request);

  return {
    ...(argumentPattern !== undefined ? { argumentPattern } : {}),
    ...(explicit.expiresAt !== undefined
      ? { expiresAt: explicit.expiresAt }
      : {}),
    ...(explicit.maxUses !== undefined ? { maxUses: explicit.maxUses } : {}),
    ...(operation !== undefined ? { operation } : {}),
    ...(mergedDomains !== undefined ? { permittedDomains: mergedDomains } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(targetBranch !== undefined ? { targetBranch } : {}),
    ...(targetOrigin !== undefined ? { targetOrigin } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(worktreePath !== undefined ? { worktreePath } : {}),
  };
}

/**
 * Computes the strict intersection of two resource scopes so the narrowest
 * constraints always win and permissions can never be widened.
 * Returns `null` when the two scopes are disjoint / unsatisfiable.
 */
export function intersectApprovalScopes(
  a: ApprovalResourceScopeV1,
  b: ApprovalResourceScopeV1,
): ApprovalResourceScopeV1 | null {
  // Validate invalid explicit bounds before normalizing away bad values.
  if (
    (a.expiresAt !== undefined &&
      normalizeIsoTimestamp(a.expiresAt) === undefined) ||
    (b.expiresAt !== undefined &&
      normalizeIsoTimestamp(b.expiresAt) === undefined)
  ) {
    return null;
  }
  if (
    (a.maxUses !== undefined && normalizeMaxUses(a.maxUses) === undefined) ||
    (b.maxUses !== undefined && normalizeMaxUses(b.maxUses) === undefined)
  ) {
    return null;
  }

  const left = normalizeApprovalScope(a);
  const right = normalizeApprovalScope(b);

  const projectId = intersectExact(left.projectId, right.projectId);
  if (projectId === DISJOINT) return null;

  const workspaceId = intersectExact(left.workspaceId, right.workspaceId);
  if (workspaceId === DISJOINT) return null;

  const worktreePath = intersectExact(left.worktreePath, right.worktreePath);
  if (worktreePath === DISJOINT) return null;

  const operation = intersectExact(left.operation, right.operation);
  if (operation === DISJOINT) return null;

  const targetOrigin = intersectExact(left.targetOrigin, right.targetOrigin);
  if (targetOrigin === DISJOINT) return null;

  const targetBranch = intersectExact(left.targetBranch, right.targetBranch);
  if (targetBranch === DISJOINT) return null;

  const argumentPattern = intersectArgumentPatterns(
    left.argumentPattern,
    right.argumentPattern,
  );
  if (argumentPattern === DISJOINT) return null;

  const permittedDomains = intersectDomainLists(
    left.permittedDomains,
    right.permittedDomains,
  );
  if (permittedDomains === DISJOINT) return null;

  let expiresAt: string | undefined;
  if (left.expiresAt !== undefined && right.expiresAt !== undefined) {
    const leftMs = Date.parse(left.expiresAt);
    const rightMs = Date.parse(right.expiresAt);
    expiresAt = leftMs <= rightMs ? left.expiresAt : right.expiresAt;
  } else {
    expiresAt = left.expiresAt ?? right.expiresAt;
  }

  let maxUses: number | undefined;
  if (left.maxUses !== undefined && right.maxUses !== undefined) {
    maxUses = Math.min(left.maxUses, right.maxUses);
  } else {
    maxUses = left.maxUses ?? right.maxUses;
  }

  return {
    ...(argumentPattern !== undefined ? { argumentPattern } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(maxUses !== undefined ? { maxUses } : {}),
    ...(operation !== undefined ? { operation } : {}),
    ...(permittedDomains !== undefined ? { permittedDomains } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(targetBranch !== undefined ? { targetBranch } : {}),
    ...(targetOrigin !== undefined ? { targetOrigin } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(worktreePath !== undefined ? { worktreePath } : {}),
  };
}

/**
 * Checks whether a single request satisfies a policy ceiling (or allow scope)
 * at a given timestamp.
 */
export function requestSatisfiesScope(
  request: ToolWriteRequestV1,
  scope: ApprovalResourceScopeV1,
  now: Date = new Date(),
): { readonly ok: boolean; readonly reason?: string } {
  if (scope.expiresAt !== undefined) {
    const expiresMs = Date.parse(scope.expiresAt);
    if (Number.isNaN(expiresMs) || now.getTime() >= expiresMs) {
      return { ok: false, reason: "Scope has expired." };
    }
  }
  const requestScope = extractApprovalScopeFromRequest(request);
  const normalizedScope = normalizeApprovalScope(scope);
  return scopeMatchesRequest(request, requestScope, normalizedScope, "allow");
}

/**
 * Evaluates a set of scoped approval grants against a tool write request:
 * 1. Ignores revoked, expired (`now >= expiresAt`), or exhausted (`usesRemaining <= 0`) grants.
 * 2. Enforces deny-wins-over-allow: any matching active `deny` grant immediately
 *    blocks the request, overriding every `allow` grant.
 * 3. Enforces an optional `policyCeiling` via strict scope intersection so an
 *    allow grant only matches if the request also satisfies the ceiling.
 */
export function evaluateApprovalGrants(
  request: ToolWriteRequestV1,
  grants: readonly ApprovalGrantV1[],
  options?: ApprovalGrantEvaluationOptionsV1,
): ApprovalGrantEvaluationResultV1 {
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const toolKey = options?.toolKey ?? resolveApprovalToolKey(request);
  const requestScope = extractApprovalScopeFromRequest(request);

  const activeGrants = grants.filter((grant) => {
    if (!isGrantActive(grant, nowMs)) return false;
    return grant.toolName === "*" || grant.toolName === toolKey;
  });

  // Pass 1: Deny ALWAYS wins over allow.
  for (const grant of activeGrants) {
    if (grant.effect !== "deny") continue;
    const normalizedGrantScope = normalizeApprovalScope(grant.scope);
    const match = scopeMatchesRequest(
      request,
      requestScope,
      normalizedGrantScope,
      "deny",
    );
    if (match.ok) {
      return {
        allowed: false,
        denied: true,
        deniedByGrantId: grant.id,
        matchedGrant: grant,
        matchedGrantId: grant.id,
        reason:
          grant.reason ??
          `Blocked by deny grant ${grant.id} for ${grant.toolName}.`,
      };
    }
  }

  // Validate active policy ceiling expiry up front.
  const ceiling = options?.policyCeiling;
  if (ceiling?.expiresAt !== undefined) {
    const ceilingExpiryMs = Date.parse(ceiling.expiresAt);
    if (Number.isNaN(ceilingExpiryMs) || nowMs >= ceilingExpiryMs) {
      return {
        allowed: false,
        denied: false,
        reason: "Active policy ceiling has expired.",
      };
    }
  }

  let blockedByCeiling = false;

  // Pass 2: Evaluate allow grants intersected with optional policy ceiling.
  for (const grant of activeGrants) {
    if (grant.effect !== "allow") continue;
    const effectiveScope = ceiling
      ? intersectApprovalScopes(grant.scope, ceiling)
      : normalizeApprovalScope(grant.scope);
    if (effectiveScope === null) {
      blockedByCeiling = true;
      continue;
    }
    if (effectiveScope.expiresAt !== undefined) {
      const expiresMs = Date.parse(effectiveScope.expiresAt);
      if (Number.isNaN(expiresMs) || nowMs >= expiresMs) {
        continue;
      }
    }
    if (
      effectiveScope.maxUses !== undefined &&
      grant.useCount >= effectiveScope.maxUses
    ) {
      continue;
    }
    const match = scopeMatchesRequest(
      request,
      requestScope,
      effectiveScope,
      "allow",
    );
    if (match.ok) {
      return {
        allowed: true,
        denied: false,
        effectiveScope,
        matchedGrant: grant,
        matchedGrantId: grant.id,
        reason: `Matched allow grant ${grant.id} (${grant.source}).`,
      };
    }
    if (ceiling) {
      const uncapped = scopeMatchesRequest(
        request,
        requestScope,
        normalizeApprovalScope(grant.scope),
        "allow",
      );
      if (uncapped.ok) {
        blockedByCeiling = true;
      }
    }
  }

  return {
    allowed: false,
    denied: false,
    reason: blockedByCeiling
      ? "Allow grant was blocked by the active policy ceiling."
      : "No matching approval grant.",
  };
}

/** Returns true when a grant is non-revoked, unexpired, and has remaining uses. */
export function isGrantActive(
  grant: ApprovalGrantV1,
  nowMs: number = Date.now(),
): boolean {
  if (grant.revoked === true) return false;
  if (grant.scope.expiresAt !== undefined) {
    const expiresMs = Date.parse(grant.scope.expiresAt);
    if (Number.isNaN(expiresMs) || nowMs >= expiresMs) return false;
  }
  if (grant.usesRemaining !== undefined && grant.usesRemaining <= 0) {
    return false;
  }
  if (
    grant.scope.maxUses !== undefined &&
    grant.useCount >= grant.scope.maxUses
  ) {
    return false;
  }
  return true;
}

/**
 * Extracts the exact command / argument target string from a request without
 * stripping shell metacharacters (so unsafe syntax is caught during matching).
 */
export function extractCommandOrArgumentTarget(
  request: ToolWriteRequestV1,
): string | undefined {
  const payload = request.payload;
  const command = payload["command"];
  if (typeof command === "string" && command.trim().length > 0) {
    const args = payload["args"];
    if (
      Array.isArray(args) &&
      args.length > 0 &&
      args.every((item): item is string => typeof item === "string")
    ) {
      return `${command.trim()} ${args.join(" ")}`.trim();
    }
    return command.trim();
  }
  const argv = payload["argv"];
  if (
    Array.isArray(argv) &&
    argv.length > 0 &&
    argv.every((item): item is string => typeof item === "string")
  ) {
    const joined = argv.join(" ").trim();
    if (joined.length > 0) return joined;
  }
  const url = payload["url"];
  if (typeof url === "string" && url.trim().length > 0) {
    return url.trim();
  }
  const pathValue = payload["path"];
  if (typeof pathValue === "string" && pathValue.trim().length > 0) {
    return pathValue.trim();
  }
  return undefined;
}

const DISJOINT = Symbol("DISJOINT");

function intersectExact(
  left: string | undefined,
  right: string | undefined,
): string | undefined | typeof DISJOINT {
  if (left !== undefined && right !== undefined) {
    return left === right ? left : DISJOINT;
  }
  return left ?? right;
}

function intersectArgumentPatterns(
  left: string | undefined,
  right: string | undefined,
): string | undefined | typeof DISJOINT {
  if (left === undefined) return right;
  if (right === undefined) return left;
  if (hasUnsafeShellSyntax(left) || hasUnsafeShellSyntax(right)) {
    return DISJOINT;
  }
  const normLeft = normalizeSpaces(left);
  const normRight = normalizeSpaces(right);
  if (normLeft === normRight) return normLeft;
  if (
    !normLeft.includes("*") &&
    matchesSafeCommandPattern(normLeft, normRight)
  ) {
    return normLeft;
  }
  if (
    !normRight.includes("*") &&
    matchesSafeCommandPattern(normRight, normLeft)
  ) {
    return normRight;
  }
  return DISJOINT;
}

function intersectDomainLists(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): readonly string[] | undefined | typeof DISJOINT {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const rightSet = new Set(right);
  const common = left.filter((domain) => rightSet.has(domain));
  if (common.length === 0 && (left.length > 0 || right.length > 0)) {
    return DISJOINT;
  }
  return common;
}

function scopeMatchesRequest(
  request: ToolWriteRequestV1,
  requestScope: ApprovalResourceScopeV1,
  grantScope: ApprovalResourceScopeV1,
  effect: ApprovalGrantEffectV1,
): { readonly ok: boolean; readonly reason?: string } {
  if (
    grantScope.projectId !== undefined &&
    requestScope.projectId !== grantScope.projectId
  ) {
    return { ok: false, reason: "Project scope mismatch." };
  }
  if (
    grantScope.workspaceId !== undefined &&
    requestScope.workspaceId !== grantScope.workspaceId
  ) {
    return { ok: false, reason: "Workspace scope mismatch." };
  }
  if (
    grantScope.worktreePath !== undefined &&
    requestScope.worktreePath !== grantScope.worktreePath
  ) {
    return { ok: false, reason: "Worktree scope mismatch." };
  }
  if (
    grantScope.operation !== undefined &&
    requestScope.operation !== grantScope.operation
  ) {
    return { ok: false, reason: "Operation scope mismatch." };
  }
  if (
    grantScope.targetOrigin !== undefined &&
    requestScope.targetOrigin !== grantScope.targetOrigin
  ) {
    return { ok: false, reason: "Target origin scope mismatch." };
  }
  if (
    grantScope.targetBranch !== undefined &&
    requestScope.targetBranch !== grantScope.targetBranch
  ) {
    return { ok: false, reason: "Target branch scope mismatch." };
  }

  if (grantScope.permittedDomains !== undefined) {
    const requestDomains = requestScope.permittedDomains ?? [];
    const scopeDomainSet = new Set(grantScope.permittedDomains);
    if (effect === "allow") {
      // Every domain accessed by the request must be permitted by the grant/ceiling.
      for (const domain of requestDomains) {
        if (!scopeDomainSet.has(domain)) {
          return {
            ok: false,
            reason: `Domain "${domain}" is outside permitted domains.`,
          };
        }
      }
    } else {
      // Deny grant with explicit domains matches if the request touches ANY denied domain.
      if (grantScope.permittedDomains.length === 0) {
        return { ok: false, reason: "Empty deny domain set." };
      }
      const hitsDenied = requestDomains.some((domain) =>
        scopeDomainSet.has(domain),
      );
      if (!hitsDenied) {
        return { ok: false, reason: "Request does not target denied domains." };
      }
    }
  }

  if (grantScope.argumentPattern !== undefined) {
    const candidate =
      extractCommandOrArgumentTarget(request) ??
      requestScope.argumentPattern ??
      request.destination;
    if (effect === "allow") {
      if (!matchesSafeCommandPattern(candidate, grantScope.argumentPattern)) {
        return {
          ok: false,
          reason: "Command or arguments do not match safe pattern.",
        };
      }
    } else {
      // Deny patterns still match even if the candidate carries shell metacharacters.
      if (!matchBoundedPattern(candidate, grantScope.argumentPattern)) {
        return { ok: false, reason: "Command does not match deny pattern." };
      }
    }
  }

  return { ok: true };
}

function resolveApprovalToolKey(request: ToolWriteRequestV1): string {
  const hostKey = hostRunApprovalKey(request);
  if (hostKey) return hostKey;
  if (request.kind === "code.network_run") return "code.network_run";
  if (request.kind === "code.network_process") return "code.network_process";
  return request.toolName;
}

function extractDomainsFromRequest(
  request: ToolWriteRequestV1,
): readonly string[] {
  const domains = new Set<string>();
  collectDomainsFromText(request.destination, domains);
  collectDomainsFromValue(request.payload, domains, 0);
  return [...domains].sort();
}

function collectDomainsFromValue(
  value: unknown,
  out: Set<string>,
  depth: number,
): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === "string") {
    collectDomainsFromText(value, out);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectDomainsFromValue(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const [key, entry] of Object.entries(record)) {
      const lowerKey = key.toLowerCase();
      if (
        (lowerKey === "domain" ||
          lowerKey === "host" ||
          lowerKey === "hostname") &&
        typeof entry === "string"
      ) {
        const normalized = normalizeDomainHostname(entry);
        if (normalized) out.add(normalized);
      } else if (
        (lowerKey === "domains" || lowerKey === "permitteddomains") &&
        Array.isArray(entry)
      ) {
        for (const item of entry) {
          if (typeof item === "string") {
            const normalized = normalizeDomainHostname(item);
            if (normalized) out.add(normalized);
          }
        }
      } else {
        collectDomainsFromValue(entry, out, depth + 1);
      }
    }
  }
}

function collectDomainsFromText(text: string, out: Set<string>): void {
  URL_IN_TEXT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_IN_TEXT_RE.exec(text)) !== null) {
    const candidate = match[0]!.replace(/[.,;:!?)]+$/u, "");
    try {
      const host = normalizeDomainHostname(new URL(candidate).hostname);
      if (host) out.add(host);
    } catch {
      // Ignore malformed URL-like substrings.
    }
  }
  SCP_GIT_URL_RE.lastIndex = 0;
  while ((match = SCP_GIT_URL_RE.exec(text)) !== null) {
    const host = normalizeDomainHostname(match[1] ?? "");
    if (host) out.add(host);
  }
}

function extractOriginFromUrlPayload(
  urlValue: unknown,
  kind: string,
): string | undefined {
  if (typeof urlValue !== "string" || urlValue.trim().length === 0) {
    return undefined;
  }
  const trimmed = urlValue.trim();
  if (/^(?:https?|wss?):\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (kind === "code.clone" || kind.startsWith("git.")) {
        return normalizeTargetOrigin(trimmed);
      }
      return parsed.origin.toLowerCase();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractAbsolutePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (/^(?:[A-Za-z]:[\\/]|\/)/u.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function firstNonEmptyString(
  ...values: readonly unknown[]
): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function normalizeIdentifier(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIsoTimestamp(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

function normalizeMaxUses(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return undefined;
  }
  return value;
}

function normalizeSpaces(value: string): string {
  return value.trim().replace(/ +/gu, " ");
}
