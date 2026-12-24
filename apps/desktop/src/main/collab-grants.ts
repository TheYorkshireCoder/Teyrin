import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type {
  CollabProjectResourceGrantsV1,
  CollabRoleV1,
} from "@teyrin/collab-protocol" with { "resolution-mode": "import" };

/**
 * Stage C5 scoped resource policy engine for shared Teyrin projects.
 *
 * Every guest-triggered tool request is judged here, in the main process,
 * against the project's explicit resource manifest. Nothing a guest sends can
 * widen the manifest, raise a role or reach a personal connector (AGENTS.md
 * rules 1-4). The engine is pure apart from read-only filesystem checks used
 * to confine sandbox paths.
 *
 * Branch helpers below mirror `isProtectedBranch` / `matchesBranchGlob` from
 * `@teyrin/collab-protocol` so the decision stays synchronous inside this
 * CommonJS module; the test suite pins the two implementations together.
 */

export type CollabDecisionV1 = "allow" | "require_host_approval" | "deny";

export interface CollabEvaluationV1 {
  readonly decision: CollabDecisionV1;
  readonly reason: string;
  /** 200 = run now, 202 = queued for the host, 403 = refused. */
  readonly httpStatus: 200 | 202 | 403;
  /** Absolute, symlink-free path inside the workspace (file tools only). */
  readonly resolvedPath?: string;
  /** Why the SQL was classed destructive (Supabase tools only). */
  readonly destructiveSql?: readonly string[];
}

export interface CollabEvaluationInputV1 {
  readonly role: CollabRoleV1;
  readonly grants: CollabProjectResourceGrantsV1 | undefined;
  /** Tool name, for example `code.edit`, `git.push`, `cloudflare.deploy`. */
  readonly actionKind: string;
  /** Path (code tools), repository, Cloudflare project or Supabase ref. */
  readonly target?: string;
  readonly workspaceRoot?: string;
  readonly sql?: string;
  readonly branch?: string;
  /** `preview` | `production` (Cloudflare); `dev_branch` | `production` (Supabase). */
  readonly environment?: string;
  readonly force?: boolean;
}

export const COLLAB_SANDBOX_READ_TOOLS = [
  "code.read",
  "code.search",
  "git.status",
  "git.diff",
] as const;
export const COLLAB_SANDBOX_WRITE_TOOLS = [
  "code.edit",
  "code.test",
  "git.commit",
] as const;
export const COLLAB_EXTERNAL_TOOLS = [
  "git.push",
  "github.create_pr",
  "cloudflare.deploy",
  "supabase.migrate",
  "supabase.sql",
] as const;

export type CollabSandboxToolV1 =
  | (typeof COLLAB_SANDBOX_READ_TOOLS)[number]
  | (typeof COLLAB_SANDBOX_WRITE_TOOLS)[number];
export type CollabExternalToolV1 = (typeof COLLAB_EXTERNAL_TOOLS)[number];

const MAX_SQL_CHARS = 200_000;

function allow(reason: string, extra?: Partial<CollabEvaluationV1>) {
  return { decision: "allow", reason, httpStatus: 200, ...extra } as const;
}

function approval(reason: string, extra?: Partial<CollabEvaluationV1>) {
  return {
    decision: "require_host_approval",
    reason,
    httpStatus: 202,
    ...extra,
  } as const;
}

function deny(reason: string, extra?: Partial<CollabEvaluationV1>) {
  return { decision: "deny", reason, httpStatus: 403, ...extra } as const;
}

// --- Tool classification ---------------------------------------------------

export function isSandboxReadTool(tool: string): tool is CollabSandboxToolV1 {
  return (COLLAB_SANDBOX_READ_TOOLS as readonly string[]).includes(tool);
}

export function isSandboxTool(tool: string): tool is CollabSandboxToolV1 {
  return (
    isSandboxReadTool(tool) ||
    (COLLAB_SANDBOX_WRITE_TOOLS as readonly string[]).includes(tool)
  );
}

export function isExternalTool(tool: string): tool is CollabExternalToolV1 {
  return (COLLAB_EXTERNAL_TOOLS as readonly string[]).includes(tool);
}

const PERSONAL_OR_HOST_FRAGMENTS: readonly string[] = [
  "gmail",
  "googlecalendar",
  "calendar",
  "googledrive",
  "drive",
  "outlook",
  "microsoft",
  "sharepoint",
  "onedrive",
  "notion",
  "memory",
  "privatevault",
  "vault",
  "email",
  "mail",
  "contacts",
  "setting",
  "secret",
  "credential",
  "keychain",
  "oauth",
  "apikey",
  "password",
  "token",
  "safestorage",
  "hostshell",
  "shell",
];

/**
 * Personal connectors (mail, calendar, drive, Notion, memory, Private Vault)
 * and host-level settings or secret tools are never reachable from a shared
 * project, whatever the role.
 */
export function isPersonalOrHostTool(actionKind: string): boolean {
  const compact = String(actionKind)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  return PERSONAL_OR_HOST_FRAGMENTS.some((fragment) =>
    compact.includes(fragment),
  );
}

// --- Branch helpers (mirror @teyrin/collab-protocol) ------------------------

const PROTECTED_BRANCHES: readonly string[] = ["main", "master"];

function normalizeBranch(branch: string): string {
  return branch.startsWith("refs/heads/")
    ? branch.slice("refs/heads/".length)
    : branch;
}

export function isProtectedBranchName(branch: string): boolean {
  if (typeof branch !== "string") return false;
  return PROTECTED_BRANCHES.includes(normalizeBranch(branch).toLowerCase());
}

export function branchMatchesGlob(branch: string, glob: string): boolean {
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

const SAFE_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function isSafeBranchName(branch: string): boolean {
  const name = normalizeBranch(branch);
  return (
    SAFE_BRANCH_PATTERN.test(name) &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.endsWith("/") &&
    !name.endsWith(".lock") &&
    !name.endsWith(".")
  );
}

// --- Workspace confinement ---------------------------------------------------

export type CollabConfinementV1 =
  | {
      readonly ok: true;
      readonly absolutePath: string;
      readonly relativePath: string;
    }
  | { readonly ok: false; readonly reason: string };

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
];
const SAFE_ENV_SUFFIX = /\.(example|sample|template)$/i;

function sensitiveSegment(segment: string): string | undefined {
  const lower = segment.toLowerCase();
  if (lower === ".git") return "git internals";
  if (lower === ".ssh") return "ssh keys";
  if (SAFE_ENV_SUFFIX.test(lower)) return undefined;
  if (SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(segment))) {
    return "secret-looking file";
  }
  return undefined;
}

/**
 * Resolves `target` against the single bound workspace root. Rejects `..`
 * traversal, absolute paths outside the root, sibling folders (including
 * names that merely share the root's prefix), symlinks and drive/stream
 * tricks, and refuses git internals and secret-looking files.
 */
export function confineToWorkspace(
  workspaceRoot: string | undefined,
  target: string | undefined,
): CollabConfinementV1 {
  if (typeof workspaceRoot !== "string" || !isAbsolute(workspaceRoot)) {
    return { ok: false, reason: "No workspace is bound to this project." };
  }
  const raw = target === undefined || target === "" ? "." : target;
  if (typeof raw !== "string" || raw.includes("\0")) {
    return { ok: false, reason: "Path is not valid." };
  }
  if (raw.split(/[\\/]+/).includes("..")) {
    return { ok: false, reason: "Path traversal ('..') is not allowed." };
  }
  // Guests may be on another OS: a Windows drive path is never a workspace
  // path, even on a Mac host where it would otherwise read as a file name.
  if (/^[A-Za-z]:[\\/]?/u.test(raw)) {
    return { ok: false, reason: "Path is outside the project workspace." };
  }
  let realRoot: string;
  try {
    realRoot = realpathSync.native(workspaceRoot);
  } catch {
    return { ok: false, reason: "The bound workspace is not available." };
  }
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw);
  const rel = relative(realRoot, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return {
      ok: false,
      reason: "Path is outside the project workspace.",
    };
  }
  const segments = rel.split(sep).filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (process.platform === "win32" && segment.includes(":")) {
      return { ok: false, reason: "Path is not valid." };
    }
    const sensitive = sensitiveSegment(segment);
    if (sensitive) {
      return {
        ok: false,
        reason: `Access to ${sensitive} is not allowed in shared projects.`,
      };
    }
  }
  let current = realRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      break; // Remaining segments do not exist yet (new file); nothing to follow.
    }
    if (stats.isSymbolicLink()) {
      return { ok: false, reason: "Symbolic links are not allowed." };
    }
  }
  return { ok: true, absolutePath: candidate, relativePath: rel || "." };
}

// --- SQL analysis ------------------------------------------------------------

export interface CollabSqlAnalysisV1 {
  readonly destructive: boolean;
  readonly reasons: readonly string[];
  readonly statementCount: number;
}

/**
 * Removes comments and string-literal contents so keywords hidden in either
 * cannot fool the scan. Dollar-quoted bodies are kept as code on purpose:
 * they can hold executable statements.
 */
function stripSqlNoise(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      out += "''";
      continue;
    }
    if (ch === '"') {
      i += 1;
      let ident = "";
      while (i < sql.length && sql[i] !== '"') {
        ident += sql[i];
        i += 1;
      }
      i += 1;
      out += ` ${ident} `;
      continue;
    }
    if (ch === "$") {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag) {
        out += " ";
        i += tag[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function analyzeSql(sql: string): CollabSqlAnalysisV1 {
  const code = stripSqlNoise(sql).toLowerCase();
  const statements = code
    .split(";")
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .filter((statement) => statement.length > 0);
  const reasons = new Set<string>();
  for (const statement of statements) {
    if (/\bdrop\b/.test(statement)) reasons.add("DROP statement");
    if (/\btruncate\b/.test(statement)) reasons.add("TRUNCATE statement");
    if (/\bdelete from\b/.test(statement)) {
      const where = /\bwhere\b(.*)$/.exec(statement);
      if (!where) reasons.add("DELETE without WHERE");
      else if (/^\s*(true|1\s*=\s*1)\s*$/.test(where[1] ?? "")) {
        reasons.add("DELETE with a match-everything WHERE");
      }
    }
    if (/^update\b/.test(statement) && !/\bwhere\b/.test(statement)) {
      reasons.add("UPDATE without WHERE");
    }
    if (
      /\balter (role|user|system|database|default privileges)\b/.test(statement)
    ) {
      reasons.add("ALTER ROLE/SYSTEM/DATABASE");
    }
    if (/\b(grant|revoke)\b/.test(statement)) reasons.add("GRANT/REVOKE");
    if (/\bcreate (role|user)\b/.test(statement)) reasons.add("CREATE ROLE");
    if (/\b(set role|set session authorization|reset role)\b/.test(statement)) {
      reasons.add("role switch");
    }
    if (
      /^do\b/.test(statement) ||
      /\bexecute\b(?! (function|procedure)\b)/.test(statement)
    ) {
      reasons.add("dynamic SQL that cannot be verified");
    }
    if (
      /\bcopy\b.*\bprogram\b|\blo_(import|export)\b|\bpg_read_server_files\b|\bpg_terminate_backend\b/.test(
        statement,
      )
    ) {
      reasons.add("host-level SQL function");
    }
  }
  return {
    destructive: reasons.size > 0,
    reasons: [...reasons],
    statementCount: statements.length,
  };
}

// --- Evaluation ----------------------------------------------------------------

function sameRepository(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

const ROLES: readonly string[] = ["viewer", "editor", "trusted_collaborator"];

export function evaluateCollaboratorAction(
  input: CollabEvaluationInputV1,
): CollabEvaluationV1 {
  const { role, grants, actionKind } = input;

  if (typeof actionKind !== "string" || actionKind.length === 0) {
    return deny("No tool was named.");
  }
  if (isPersonalOrHostTool(actionKind)) {
    return deny(
      "Personal connectors, memory, Private Vault, settings and secrets are never reachable from a shared project.",
    );
  }
  if (typeof role !== "string" || !ROLES.includes(role)) {
    return deny("Unknown collaborator role.");
  }
  if (!grants || grants.personalConnectorsAllowed !== false) {
    return deny("This project has no valid resource grants.");
  }
  const target = typeof input.target === "string" ? input.target : "";

  if (isSandboxTool(actionKind)) {
    return evaluateSandbox(input, actionKind, target);
  }
  if (!isExternalTool(actionKind)) {
    return deny(`Tool "${actionKind}" is not available in shared projects.`);
  }
  if (role === "viewer") {
    return deny("Viewers have read-only access.");
  }
  switch (actionKind) {
    case "git.push":
    case "github.create_pr":
      return evaluateGithub(input, actionKind, target);
    case "cloudflare.deploy":
      return evaluateCloudflare(input, target);
    default:
      return evaluateSupabase(input, target);
  }
}

function evaluateSandbox(
  input: CollabEvaluationInputV1,
  tool: CollabSandboxToolV1,
  target: string,
): CollabEvaluationV1 {
  const sandbox = input.grants?.codingSandbox;
  if (!sandbox) return deny("No coding workspace is bound to this project.");
  const readOnlyTool = isSandboxReadTool(tool);
  if (input.role === "viewer" && !readOnlyTool) {
    return deny("Viewers have read-only access.");
  }
  if (!readOnlyTool && sandbox.readOnly) {
    return deny("The project workspace is shared read-only.");
  }
  const pathTools: readonly string[] = [
    "code.read",
    "code.search",
    "code.edit",
    "git.diff",
  ];
  const confinedTarget = pathTools.includes(tool) ? target : "";
  const confinement = confineToWorkspace(input.workspaceRoot, confinedTarget);
  if (!confinement.ok) return deny(confinement.reason);
  return allow(
    readOnlyTool
      ? "Read inside the bound project workspace."
      : "Runs inside the isolated project workspace.",
    { resolvedPath: confinement.absolutePath },
  );
}

function evaluateGithub(
  input: CollabEvaluationInputV1,
  tool: "git.push" | "github.create_pr",
  repository: string,
): CollabEvaluationV1 {
  const github = input.grants?.github;
  if (!github) return deny("No GitHub repository is bound to this project.");
  if (!sameRepository(repository, github.repository)) {
    return deny("That repository is not the one bound to this project.");
  }
  const branch = typeof input.branch === "string" ? input.branch : "";
  if (branch.length === 0) return deny("A branch name is required.");
  if (branch.startsWith("refs/") && !branch.startsWith("refs/heads/")) {
    return deny("Only branch refs can be pushed.");
  }
  if (!isSafeBranchName(branch)) return deny("Branch name is not valid.");

  if (isProtectedBranchName(branch)) {
    return approval(
      `The protected branch "${normalizeBranch(branch)}" always needs host approval.`,
    );
  }
  if (input.role === "editor") {
    return approval(
      tool === "git.push"
        ? "Editors need host approval to push."
        : "Editors need host approval to open pull requests.",
    );
  }
  if (tool === "github.create_pr") {
    return approval("Opening a pull request needs host approval.");
  }
  if (input.force === true) {
    return approval("Force pushes always need host approval.");
  }
  if (
    github.allowedBranchGlobs.some((glob) => branchMatchesGlob(branch, glob))
  ) {
    return allow("Trusted collaborator push to an allowed feature branch.");
  }
  return approval("This branch is outside the allowed branch patterns.");
}

function evaluateCloudflare(
  input: CollabEvaluationInputV1,
  projectName: string,
): CollabEvaluationV1 {
  const cloudflare = input.grants?.cloudflare;
  if (!cloudflare) {
    return deny("No Cloudflare project is bound to this project.");
  }
  if (
    projectName.trim().toLowerCase() !== cloudflare.projectName.toLowerCase()
  ) {
    return deny("That Cloudflare project is not the one bound here.");
  }
  const environment = (input.environment ?? "production").toLowerCase();
  if (environment !== "preview" && environment !== "production") {
    return deny("Deploy environment must be preview or production.");
  }
  if (environment === "production") {
    return approval("Production deploys always need host approval.");
  }
  if (input.role === "editor") {
    return approval("Editors need host approval to deploy.");
  }
  if (cloudflare.allowPreviewDeploy) {
    return allow("Trusted collaborator preview deploy.");
  }
  return approval("Preview deploys are not auto-approved for this project.");
}

function evaluateSupabase(
  input: CollabEvaluationInputV1,
  projectRef: string,
): CollabEvaluationV1 {
  const supabase = input.grants?.supabase;
  if (!supabase) return deny("No Supabase project is bound to this project.");
  if (projectRef.trim().toLowerCase() !== supabase.projectRef.toLowerCase()) {
    return deny("That Supabase project is not the one bound here.");
  }
  const sql = typeof input.sql === "string" ? input.sql : "";
  if (sql.trim().length === 0) return deny("SQL is required.");
  if (sql.length > MAX_SQL_CHARS) return deny("SQL is too large.");
  const environment = (input.environment ?? "production").toLowerCase();
  if (
    !["dev", "dev_branch", "development", "production"].includes(environment)
  ) {
    return deny("Database environment must be dev_branch or production.");
  }
  const analysis = analyzeSql(sql);
  if (analysis.destructive) {
    return approval(
      `Destructive SQL needs host approval (${analysis.reasons.join(", ")}).`,
      { destructiveSql: analysis.reasons },
    );
  }
  if (environment === "production") {
    return approval("Production database writes always need host approval.");
  }
  if (input.role === "editor") {
    return approval("Editors need host approval to run SQL or migrations.");
  }
  if (supabase.allowDevBranch) {
    return allow("Trusted collaborator non-destructive dev-branch migration.");
  }
  return approval("Dev-branch migrations are not auto-approved here.");
}

/** Validates an untrusted grants object with the protocol validator. */
export async function validateCollabGrants(
  value: unknown,
): Promise<CollabProjectResourceGrantsV1> {
  const protocol = await import("@teyrin/collab-protocol");
  const assertGrants: (
    candidate: unknown,
  ) => asserts candidate is CollabProjectResourceGrantsV1 =
    protocol.assertCollabResourceGrants;
  assertGrants(value);
  return value;
}
