import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Verifier-owned changed-file verification scope mapper (A3).
 *
 * Maps Git-observed changed files (`computeGitChangedFiles`, never worker
 * self-report) against the workspace dependency graph (`packages/*`,
 * `services/*`, `apps/*`), enforces non-bypassable protected gates on
 * security-sensitive and shared-boundary paths, falls back to full monorepo
 * checks on root config / unmapped / empty diffs, preserves full gates at
 * integration milestones, and allows planner suggestions ONLY to widen.
 */

export const VERIFICATION_SCOPE_SCHEMA_VERSION = 1 as const;

export type VerificationMilestoneV1 = "step" | "integration";

export type VerificationScopeReasonV1 =
  | "docs_only_scope"
  | "package_scope"
  | "protected_gate"
  | "root_config_fallback"
  | "unmapped_path_fallback"
  | "empty_diff_fallback"
  | "integration_milestone"
  | "non_workspace_repo";

export interface WorkspacePackageNodeV1 {
  readonly name: string;
  readonly dir: string;
  readonly dependencies: readonly string[];
  readonly scripts: Readonly<Record<string, string>>;
}

export interface WorkspacePackageGraphV1 {
  readonly repoPath: string;
  readonly isWorkspaceMonorepo: boolean;
  readonly packageManager: "pnpm" | "yarn" | "npm";
  readonly rootScripts: Readonly<Record<string, string>>;
  readonly packagesByName: ReadonlyMap<string, WorkspacePackageNodeV1>;
  readonly packagesByDir: ReadonlyMap<string, WorkspacePackageNodeV1>;
  readonly reverseDependents: ReadonlyMap<string, readonly string[]>;
}

export interface ProtectedGateMatchV1 {
  readonly gateId: string;
  readonly reason: string;
  readonly matchedPaths: readonly string[];
  readonly commands: readonly string[];
}

export interface ResolveVerificationScopeInputV1 {
  readonly repoPath: string;
  /** Git-observed changed files from `computeGitChangedFiles`. Never worker self-report. */
  readonly changedFiles?: readonly string[];
  /** Owner/harness baseline commands that must never be dropped. */
  readonly baselineCommands?: readonly string[];
  /** Planner/architect suggested commands; may ONLY widen with safe allowlisted checks. */
  readonly plannerCommands?: readonly string[];
  /** `"step"` for per-step verification, `"integration"` for final campaign / merge gates. */
  readonly milestone?: VerificationMilestoneV1;
  /** Optional command trust validator; defaults to built-in safe verifier token filter. */
  readonly filterTrustedCommands?: (
    commands: readonly string[],
  ) => readonly string[];
}

export interface VerificationScopeResolutionV1 {
  readonly schemaVersion: typeof VERIFICATION_SCOPE_SCHEMA_VERSION;
  readonly isWorkspaceMonorepo: boolean;
  readonly milestone: VerificationMilestoneV1;
  readonly fallbackTriggered: boolean;
  readonly reasons: readonly VerificationScopeReasonV1[];
  readonly changedPackages: readonly string[];
  readonly affectedPackages: readonly string[];
  readonly rootConfigFiles: readonly string[];
  readonly unmappedFiles: readonly string[];
  readonly protectedGates: readonly ProtectedGateMatchV1[];
  readonly harnessCommands: readonly string[];
  readonly widenedPlannerCommands: readonly string[];
  readonly commands: readonly string[];
}

interface ProtectedGateRule {
  readonly gateId: string;
  readonly reason: string;
  readonly matchesPath: (relPath: string) => boolean;
  readonly packageNames: readonly string[];
  readonly desktopTestFiles: readonly string[];
}

const WORKSPACE_GROUP_DIRS = ["packages", "services", "apps"] as const;
const MAX_NODE_TEST_COMMAND_CHARS = 240;
const FULL_MONOREPO_THRESHOLD = 15;

const SAFE_FILTER_TARGET =
  /^(?:\.\/[a-z0-9._/-]+|@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)$/iu;
const SAFE_EXEC_ARG = /^[a-z0-9._/@=:-]+$/iu;
const NODE_UNSAFE_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
]);

const VERIFIER_SHELL_OPERATORS = /&&|\|\||[;|`<>]|[\r\n&]|\$\(|\$\{/u;
const PACKAGE_MANAGER_VERBS = new Set<string>([
  "test",
  "t",
  "run",
  "run-script",
  "typecheck",
  "lint",
  "build",
  "check",
]);
const TOOL_VERBS: Readonly<Record<string, ReadonlySet<string> | true>> = {
  cargo: new Set(["test", "check", "clippy", "build", "fmt"]),
  deno: new Set(["test", "check", "lint"]),
  dotnet: new Set(["test", "build"]),
  go: new Set(["test", "vet", "build"]),
  gradle: new Set(["test", "check", "build"]),
  "./gradlew": new Set(["test", "check", "build"]),
  gradlew: new Set(["test", "check", "build"]),
  ".\\gradlew": new Set(["test", "check", "build"]),
  make: new Set(["test", "check", "lint"]),
  mvn: new Set(["test", "verify"]),
  "./mvnw": new Set(["test", "verify"]),
  mvnw: new Set(["test", "verify"]),
  ".\\mvnw": new Set(["test", "verify"]),
  mypy: true,
  pyright: true,
  pytest: true,
  ruff: new Set(["check"]),
  swift: new Set(["test", "build"]),
  tsc: true,
};

function tokenizeSimpleCommand(command: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaping = false;
  for (const ch of command.trim()) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping || quote) return undefined;
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function isSafeRelativeArg(arg: string): boolean {
  return (
    arg.length > 0 &&
    !arg.includes("..") &&
    !arg.startsWith("/") &&
    SAFE_EXEC_ARG.test(arg)
  );
}

const SAFE_VERIFICATION_SCRIPT_RE =
  /^(?:test(?::[a-z0-9._-]+)?|typecheck|type-check|check-types|lint(?::[a-z0-9._-]+)?|format:check|build(?::[a-z0-9._-]+)?|check(?::[a-z0-9._-]+)?|verify(?::[a-z0-9._-]+)?|e2e(?::[a-z0-9._-]+)?)$/iu;

function isUnsafeNodeFlag(arg: string): boolean {
  const flagName = arg.split("=", 1)[0]!;
  return NODE_UNSAFE_FLAGS.has(flagName);
}

function isSafeDocsOnlyPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.startsWith(".github/") || lower.startsWith("scripts/")) {
    return false;
  }
  return lower.endsWith(".md") || lower.endsWith(".mdx");
}

function isSafePackageVerbAndScript(rest: readonly string[]): boolean {
  const verb = rest[0];
  if (!verb || !PACKAGE_MANAGER_VERBS.has(verb)) return false;
  if (verb === "run" || verb === "run-script") {
    const scriptName = rest[1];
    return (
      scriptName !== undefined && SAFE_VERIFICATION_SCRIPT_RE.test(scriptName)
    );
  }
  return true;
}

function isTrustedFilterExec(rest: readonly string[]): boolean {
  const execBin = rest[1]?.toLowerCase().replace(/\.(?:cmd|exe|bat)$/u, "");
  if (!execBin) return false;
  if (execBin === "node") {
    if (rest[2] !== "--test") return false;
    for (const arg of rest.slice(3)) {
      if (isUnsafeNodeFlag(arg) || !isSafeRelativeArg(arg)) {
        return false;
      }
    }
    return true;
  }
  if (execBin === "tsc") {
    for (const arg of rest.slice(2)) {
      if (!isSafeRelativeArg(arg)) return false;
    }
    return true;
  }
  return false;
}

/**
 * Checks whether a tokenised verification command belongs to the safe
 * verification allowlist (test, typecheck, lint, build, or scoped `--filter`
 * `node --test` / `tsc` invocations, with no shell operators or downloads).
 */
export function isTrustedScopeVerifierTokens(
  tokens: readonly string[],
): boolean {
  const [head, second] = tokens;
  if (!head) return false;
  const tool = head.toLowerCase().replace(/\.(?:cmd|exe|bat)$/u, "");
  if (tool === "corepack") return isTrustedScopeVerifierTokens(tokens.slice(1));
  if (tool === "pnpm" && (second === "--filter" || second === "-F")) {
    const filterTarget = tokens[2];
    if (
      !filterTarget ||
      filterTarget.includes("..") ||
      !SAFE_FILTER_TARGET.test(filterTarget)
    ) {
      return false;
    }
    const rest = tokens.slice(3);
    if (isSafePackageVerbAndScript(rest)) return true;
    if (rest[0] === "exec") return isTrustedFilterExec(rest);
    return false;
  }
  if (tool === "yarn" && second === "workspace") {
    const target = tokens[2];
    if (!target || target.includes("..") || !SAFE_FILTER_TARGET.test(target)) {
      return false;
    }
    return isSafePackageVerbAndScript(tokens.slice(3));
  }
  if (
    tool === "npm" &&
    second !== undefined &&
    (second.startsWith("--workspace=") ||
      second === "-w" ||
      second === "--workspace")
  ) {
    const target = second.startsWith("--workspace=")
      ? second.slice("--workspace=".length)
      : tokens[2];
    const rest = second.startsWith("--workspace=")
      ? tokens.slice(2)
      : tokens.slice(3);
    if (!target || target.includes("..") || !SAFE_FILTER_TARGET.test(target)) {
      return false;
    }
    return isSafePackageVerbAndScript(rest);
  }
  if (tool === "npm" || tool === "pnpm" || tool === "yarn" || tool === "bun") {
    return isSafePackageVerbAndScript(tokens.slice(1));
  }
  if (tool === "node") {
    if (second !== "--test") return false;
    return tokens.slice(2).every((arg) => !isUnsafeNodeFlag(arg));
  }
  if (tool === "python" || tool === "python3" || tool === "py") {
    return (
      second === "-m" &&
      ["pytest", "unittest", "mypy", "ruff"].includes(tokens[2] ?? "")
    );
  }
  if (tool === "uv") {
    return (
      second === "run" &&
      tokens[2] === "--offline" &&
      tokens[3] === "--no-sync" &&
      isTrustedScopeVerifierTokens(tokens.slice(4))
    );
  }
  if (!Object.hasOwn(TOOL_VERBS, tool)) return false;
  const verbs = TOOL_VERBS[tool];
  if (verbs === true) return true;
  return verbs !== undefined && second !== undefined && verbs.has(second);
}

/**
 * Filters a list of verification commands down to allowlisted, shell-operator-free
 * commands safe for the independent verifier to execute.
 */
export function filterTrustedScopeCommands(
  commands: readonly string[],
): string[] {
  const kept: string[] = [];
  for (const raw of commands) {
    const command = raw.trim();
    if (!command || command.length > 300) continue;
    if (VERIFIER_SHELL_OPERATORS.test(command)) continue;
    const tokens = tokenizeSimpleCommand(command);
    if (!tokens || tokens.length === 0) continue;
    if (!isTrustedScopeVerifierTokens(tokens)) continue;
    if (!kept.includes(command)) kept.push(command);
  }
  return kept;
}

function hasPathSegmentOrToken(relPath: string, needle: string): boolean {
  const lower = relPath.toLowerCase();
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|/|-|_)${escaped}(?:$|/|-|_|\\.)`, "u").test(lower);
}

const PROTECTED_GATE_RULES: readonly ProtectedGateRule[] = [
  {
    gateId: "contracts",
    reason: "Shared schema/contract boundary changed (`packages/contracts/*`).",
    matchesPath: (relPath) => relPath.startsWith("packages/contracts/"),
    packageNames: ["@teyrin/contracts", "@teyrin/task-runtime"],
    desktopTestFiles: [
      "ipc-security.test.js",
      "preload-contract.test.js",
      "phase8-h0-guardrails.test.js",
      "phase8-h5-orchestrator.test.js",
    ],
  },
  {
    gateId: "local-state",
    reason:
      "Persistent local-state storage changed (`packages/local-state/*`).",
    matchesPath: (relPath) => relPath.startsWith("packages/local-state/"),
    packageNames: ["@teyrin/local-state"],
    desktopTestFiles: [
      "storage-maintenance.test.js",
      "phase4-persistence-and-preflight.test.js",
      "orchestration-persistence.test.js",
    ],
  },
  {
    gateId: "founder-state",
    reason:
      "Founder state and policy repository changed (`packages/founder-state/*`).",
    matchesPath: (relPath) => relPath.startsWith("packages/founder-state/"),
    packageNames: ["@teyrin/founder-state"],
    desktopTestFiles: [
      "phase3-founder-integration.test.js",
      "phase8-h0-guardrails.test.js",
      "conversation-classification-repair.test.js",
    ],
  },
  {
    gateId: "model-fabric",
    reason:
      "Model fabric, redaction, pricing, or CLI session boundary changed (`packages/model-fabric/*`).",
    matchesPath: (relPath) => relPath.startsWith("packages/model-fabric/"),
    packageNames: ["@teyrin/model-fabric"],
    desktopTestFiles: [
      "model-routes.test.js",
      "model-scorecard.test.js",
      "model-catalogue-store.test.js",
      "coding-engine.test.js",
      "phase8-h6-native-cli.test.js",
      "external-engine-accounting.test.js",
      "chat-errors.test.js",
    ],
  },
  {
    gateId: "task-runtime",
    reason:
      "Task runtime and orchestration state machine changed (`packages/task-runtime/*`).",
    matchesPath: (relPath) => relPath.startsWith("packages/task-runtime/"),
    packageNames: ["@teyrin/task-runtime"],
    desktopTestFiles: [
      "verification-scope.test.js",
      "verification-baseline.test.js",
      "parallel-campaign.test.js",
      "parallel-acceptance-proof.test.js",
      "phase8-h5-orchestrator.test.js",
    ],
  },
  {
    gateId: "security",
    reason: "Security, IPC validation, preload, or approval boundary changed.",
    matchesPath: (relPath) =>
      hasPathSegmentOrToken(relPath, "security") ||
      relPath.toLowerCase().includes("ipc-security") ||
      hasPathSegmentOrToken(relPath, "approval-broker") ||
      hasPathSegmentOrToken(relPath, "approval-grants") ||
      hasPathSegmentOrToken(relPath, "preload") ||
      hasPathSegmentOrToken(relPath, "credential-custody") ||
      hasPathSegmentOrToken(relPath, "secure-key-entry") ||
      hasPathSegmentOrToken(relPath, "collab-grants") ||
      hasPathSegmentOrToken(relPath, "collab-host") ||
      hasPathSegmentOrToken(relPath, "microsoft-state") ||
      hasPathSegmentOrToken(relPath, "oauth"),
    packageNames: [],
    desktopTestFiles: [
      "ipc-security.test.js",
      "credential-custody.test.js",
      "approval-broker.test.js",
      "approval-grants.test.js",
      "preload-contract.test.js",
      "phase8-h0-guardrails.test.js",
      "phase8-h3-adversarial-safety.test.js",
    ],
  },
  {
    gateId: "seatbelt-sandbox",
    reason: "Seatbelt / sandbox / execution containment boundary changed.",
    matchesPath: (relPath) =>
      hasPathSegmentOrToken(relPath, "seatbelt") ||
      hasPathSegmentOrToken(relPath, "sandbox") ||
      hasPathSegmentOrToken(relPath, "containment") ||
      hasPathSegmentOrToken(relPath, "coding-engine") ||
      hasPathSegmentOrToken(relPath, "native-cli") ||
      hasPathSegmentOrToken(relPath, "host-execution") ||
      hasPathSegmentOrToken(relPath, "host-run-approval"),
    packageNames: ["@teyrin/model-fabric"],
    desktopTestFiles: [
      "seatbelt-code-sandbox.test.js",
      "code-sandbox.test.js",
      "development-agent-containment.test.js",
      "host-execution.test.js",
      "phase8-h2-execution-integrity.test.js",
      "coding-engine.test.js",
    ],
  },
  {
    gateId: "secret-broker",
    reason: "Secret broker or credential custody path changed.",
    matchesPath: (relPath) =>
      relPath.toLowerCase().includes("secret-broker") ||
      relPath.startsWith("packages/secret-broker/"),
    packageNames: ["@teyrin/secret-broker"],
    desktopTestFiles: [
      "credential-custody.test.js",
      "secure-key-entry.test.js",
      "microsoft-state.test.js",
      "microsoft-oauth-callback-policy.test.js",
    ],
  },
  {
    gateId: "companion",
    reason: "Companion protocol, auth, or server isolation path changed.",
    matchesPath: (relPath) =>
      hasPathSegmentOrToken(relPath, "companion") ||
      relPath.startsWith("packages/companion-protocol/"),
    packageNames: ["@teyrin/companion-protocol"],
    desktopTestFiles: ["companion-auth.test.js", "companion-server.test.js"],
  },
  {
    gateId: "budget",
    reason: "Budget, spend ledger, or accounting boundary changed.",
    matchesPath: (relPath) =>
      hasPathSegmentOrToken(relPath, "budget") ||
      hasPathSegmentOrToken(relPath, "usage-log") ||
      hasPathSegmentOrToken(relPath, "usage-ledger") ||
      hasPathSegmentOrToken(relPath, "model-scorecard") ||
      hasPathSegmentOrToken(relPath, "external-engine-accounting"),
    packageNames: ["@teyrin/task-runtime", "@teyrin/model-fabric"],
    desktopTestFiles: [
      "model-scorecard.test.js",
      "external-engine-accounting.test.js",
      "phase8-h5-orchestrator.test.js",
    ],
  },
  {
    gateId: "routing",
    reason: "Model routing or catalogue eligibility boundary changed.",
    matchesPath: (relPath) =>
      hasPathSegmentOrToken(relPath, "routing") ||
      hasPathSegmentOrToken(relPath, "model-routes") ||
      hasPathSegmentOrToken(relPath, "model-catalogue"),
    packageNames: ["@teyrin/model-fabric"],
    desktopTestFiles: [
      "model-routes.test.js",
      "model-catalogue-store.test.js",
      "founder-runtime-live-routing.test.js",
      "background-routing-and-scheduler.test.js",
      "prompt-classification.test.js",
    ],
  },
  {
    gateId: "orchestrator",
    reason: "Orchestrator runtime or verification gate path changed.",
    matchesPath: (relPath) =>
      hasPathSegmentOrToken(relPath, "orchestrator") ||
      hasPathSegmentOrToken(relPath, "orchestrate") ||
      hasPathSegmentOrToken(relPath, "orchestration") ||
      hasPathSegmentOrToken(relPath, "verification-scope") ||
      hasPathSegmentOrToken(relPath, "verification-baseline"),
    packageNames: ["@teyrin/task-runtime"],
    desktopTestFiles: [
      "verification-scope.test.js",
      "verification-baseline.test.js",
      "parallel-campaign.test.js",
      "parallel-acceptance-proof.test.js",
      "parallel-orchestrate-chat.test.js",
      "phase8-h5-orchestrator.test.js",
      "orchestrate-workspace.test.js",
      "orchestration-persistence.test.js",
    ],
  },
];

/**
 * Normalises a repository-relative path and rejects empty or `..` traversal
 * paths so untrusted strings cannot spoof package membership.
 */
export function normalizeScopePath(rawPath: string): string | undefined {
  const normalized = rawPath
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/{2,}/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "");
  if (!normalized) return undefined;
  const segments = normalized.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return undefined;
  }
  return normalized;
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractStringRecord(raw: unknown): Readonly<Record<string, string>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

function parsePnpmWorkspacePatterns(yamlText: string): readonly string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of yamlText.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      inPackages = /^packages\s*:/u.test(trimmed);
      continue;
    }
    if (!inPackages) continue;
    const match = /^\s*-\s*(.+?)\s*$/u.exec(rawLine);
    if (!match?.[1]) continue;
    let value = match[1].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.indexOf(" #");
      if (commentIndex >= 0) value = value.slice(0, commentIndex).trim();
    }
    if (value) patterns.push(value.replace(/\\/gu, "/"));
  }
  return patterns;
}

function resolveWorkspacePackageDirs(
  repoRoot: string,
  rootPackageJson: Record<string, unknown> | undefined,
): readonly string[] {
  const dirs = new Set<string>();
  const yamlPath = join(repoRoot, "pnpm-workspace.yaml");
  if (existsSync(yamlPath)) {
    let patterns: readonly string[];
    try {
      patterns = parsePnpmWorkspacePatterns(readFileSync(yamlPath, "utf8"));
    } catch {
      patterns = [];
    }
    const includes: string[] = [];
    const excludes = new Set<string>();
    for (const pattern of patterns) {
      const cleaned = pattern.replace(/\/+$/u, "");
      if (cleaned.startsWith("!")) {
        excludes.add(cleaned.slice(1).replace(/^\.\//u, ""));
      } else {
        includes.push(cleaned.replace(/^\.\//u, ""));
      }
    }
    for (const pattern of includes) {
      if (pattern.endsWith("/*")) {
        const parentRel = pattern.slice(0, -2);
        const parentAbs = join(repoRoot, parentRel);
        if (!existsSync(parentAbs)) continue;
        for (const entry of readdirSync(parentAbs, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const relDir = `${parentRel}/${entry.name}`;
          if (excludes.has(relDir) || excludes.has(pattern)) continue;
          if (existsSync(join(repoRoot, relDir, "package.json"))) {
            dirs.add(relDir);
          }
        }
      } else if (
        !excludes.has(pattern) &&
        existsSync(join(repoRoot, pattern, "package.json"))
      ) {
        dirs.add(pattern);
      }
    }
    return [...dirs].sort();
  }

  const workspacesField = rootPackageJson?.["workspaces"];
  const explicitPatterns = Array.isArray(workspacesField)
    ? workspacesField.filter((item): item is string => typeof item === "string")
    : [];
  const candidateGroups =
    explicitPatterns.length > 0
      ? explicitPatterns
      : WORKSPACE_GROUP_DIRS.map((group) => `${group}/*`);
  for (const rawPattern of candidateGroups) {
    const pattern = rawPattern
      .replace(/\\/gu, "/")
      .replace(/^\.\//u, "")
      .replace(/\/+$/u, "");
    if (pattern.startsWith("!")) continue;
    if (pattern.endsWith("/*")) {
      const parentRel = pattern.slice(0, -2);
      const parentAbs = join(repoRoot, parentRel);
      if (!existsSync(parentAbs)) continue;
      for (const entry of readdirSync(parentAbs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const relDir = `${parentRel}/${entry.name}`;
        if (existsSync(join(repoRoot, relDir, "package.json"))) {
          dirs.add(relDir);
        }
      }
    } else if (existsSync(join(repoRoot, pattern, "package.json"))) {
      dirs.add(pattern);
    }
  }
  return [...dirs].sort();
}

function detectPackageManager(
  repoRoot: string,
  rootPackageJson: Record<string, unknown> | undefined,
): "pnpm" | "yarn" | "npm" {
  const declared = rootPackageJson?.["packageManager"];
  if (typeof declared === "string") {
    const name = declared.split("@")[0]?.trim().toLowerCase();
    if (name === "pnpm" || name === "yarn" || name === "npm") return name;
  }
  if (
    existsSync(join(repoRoot, "pnpm-workspace.yaml")) ||
    existsSync(join(repoRoot, "pnpm-lock.yaml"))
  ) {
    return "pnpm";
  }
  if (existsSync(join(repoRoot, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoRoot, "package-lock.json"))) return "npm";
  return "pnpm";
}

/**
 * Discovers all workspace packages under `packages/*`, `services/*`, and
 * `apps/*` (respecting `pnpm-workspace.yaml` exclusions such as `!apps/android`)
 * and builds forward and reverse workspace dependency edges.
 */
export function discoverWorkspacePackageGraph(
  repoPath: string,
): WorkspacePackageGraphV1 {
  const repoRoot = resolve(repoPath);
  const rootPkg = existsSync(join(repoRoot, "package.json"))
    ? readJsonRecord(join(repoRoot, "package.json"))
    : undefined;
  const packageManager = detectPackageManager(repoRoot, rootPkg);
  const rootScripts = extractStringRecord(rootPkg?.["scripts"]);
  const packageDirs = resolveWorkspacePackageDirs(repoRoot, rootPkg);

  const rawEntries: Array<{
    readonly name: string;
    readonly dir: string;
    readonly rawDeps: readonly string[];
    readonly scripts: Readonly<Record<string, string>>;
  }> = [];

  for (const dir of packageDirs) {
    const manifest = readJsonRecord(join(repoRoot, dir, "package.json"));
    if (!manifest) continue;
    const name =
      typeof manifest["name"] === "string" && manifest["name"].trim()
        ? manifest["name"].trim()
        : dir;
    const rawDeps = new Set<string>();
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const deps = extractStringRecord(manifest[field]);
      for (const depName of Object.keys(deps)) {
        rawDeps.add(depName);
      }
    }
    rawEntries.push({
      name,
      dir,
      rawDeps: [...rawDeps].sort(),
      scripts: extractStringRecord(manifest["scripts"]),
    });
  }

  const knownNames = new Set(rawEntries.map((entry) => entry.name));
  const packagesByName = new Map<string, WorkspacePackageNodeV1>();
  const packagesByDir = new Map<string, WorkspacePackageNodeV1>();
  const reverseSets = new Map<string, Set<string>>(
    rawEntries.map((entry) => [entry.name, new Set<string>()]),
  );

  for (const entry of rawEntries) {
    const workspaceDeps = entry.rawDeps.filter(
      (depName) => depName !== entry.name && knownNames.has(depName),
    );
    const node: WorkspacePackageNodeV1 = {
      name: entry.name,
      dir: entry.dir,
      dependencies: workspaceDeps,
      scripts: entry.scripts,
    };
    packagesByName.set(node.name, node);
    packagesByDir.set(node.dir, node);
    for (const depName of workspaceDeps) {
      reverseSets.get(depName)?.add(node.name);
    }
  }

  const reverseDependents = new Map<string, readonly string[]>();
  for (const [name, dependents] of reverseSets.entries()) {
    reverseDependents.set(name, [...dependents].sort());
  }

  return {
    repoPath: repoRoot,
    isWorkspaceMonorepo: packagesByName.size > 0,
    packageManager,
    rootScripts,
    packagesByName,
    packagesByDir,
    reverseDependents,
  };
}

/**
 * Expands a list of starting package names across transitive reverse
 * dependencies in deterministic sorted order (cycle-safe).
 */
export function expandReverseDependents(
  graph: WorkspacePackageGraphV1,
  startingPackages: readonly string[],
): readonly string[] {
  const visited = new Set<string>();
  const queue = [...startingPackages].filter((name) =>
    graph.packagesByName.has(name),
  );
  for (const name of queue) visited.add(name);
  while (queue.length > 0) {
    const current = queue.shift()!;
    const dependents = graph.reverseDependents.get(current) ?? [];
    for (const dependent of dependents) {
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return [...visited].sort();
}

function isRootConfigOrToolingPath(relPath: string): boolean {
  if (
    relPath === "package.json" ||
    relPath === "pnpm-workspace.yaml" ||
    relPath === "pnpm-lock.yaml" ||
    relPath === "yarn.lock" ||
    relPath === "package-lock.json"
  ) {
    return true;
  }
  if (/^tsconfig[^/]*\.json$/u.test(relPath) || /^tsconfig\./u.test(relPath)) {
    return true;
  }
  if (/^(?:\.eslint|eslint\.config)/u.test(relPath)) {
    return true;
  }
  if (/^(?:\.prettier|prettier\.config)/u.test(relPath)) {
    return true;
  }
  return relPath.startsWith("scripts/");
}

function findOwningWorkspacePackage(
  relPath: string,
  packagesByDir: ReadonlyMap<string, WorkspacePackageNodeV1>,
): WorkspacePackageNodeV1 | undefined {
  let matched: WorkspacePackageNodeV1 | undefined;
  for (const [dir, node] of packagesByDir.entries()) {
    if (relPath === dir || relPath.startsWith(`${dir}/`)) {
      if (!matched || dir.length > matched.dir.length) {
        matched = node;
      }
    }
  }
  return matched;
}

function hasRunnableScript(
  scripts: Readonly<Record<string, string>>,
  script: string,
): boolean {
  const value = scripts[script];
  if (typeof value !== "string" || !value.trim()) return false;
  if (script === "test" && /no test specified/iu.test(value)) return false;
  return true;
}

function formatFilterRunCommand(
  packageManager: "pnpm" | "yarn" | "npm",
  packageName: string,
  script: string,
): string {
  if (packageManager === "pnpm") {
    return `corepack pnpm --filter ${packageName} run ${script}`;
  }
  if (packageManager === "yarn") {
    return `corepack yarn workspace ${packageName} run ${script}`;
  }
  return `npm --workspace=${packageName} run ${script}`;
}

function formatRootScriptCommand(
  packageManager: "pnpm" | "yarn" | "npm",
  script:
    "build" | "typecheck" | "test" | "lint" | "test:tooling" | "format:check",
): string {
  if (packageManager === "pnpm") {
    return script === "test" || script === "typecheck" || script === "lint"
      ? `corepack pnpm ${script}`
      : `corepack pnpm run ${script}`;
  }
  if (packageManager === "yarn") {
    return script === "test"
      ? "corepack yarn test"
      : `corepack yarn run ${script}`;
  }
  return script === "test" ? "npm test" : `npm run ${script}`;
}

/**
 * Topologically orders workspace package names so upstream dependencies appear
 * before downstream dependents (cycle-safe, deterministic lexical tiebreak).
 */
function topoSortWorkspacePackages(
  graph: WorkspacePackageGraphV1,
  packageNames: readonly string[],
): string[] {
  const included = new Set(
    packageNames.filter((name) => graph.packagesByName.has(name)),
  );
  const sortedCandidates = [...included].sort();
  const ordered: string[] = [];
  const state = new Map<string, "visiting" | "visited">();

  const visit = (name: string) => {
    const current = state.get(name);
    if (current === "visited" || current === "visiting") return;
    state.set(name, "visiting");
    const node = graph.packagesByName.get(name);
    if (node) {
      const deps = [...node.dependencies]
        .filter((dep) => included.has(dep))
        .sort();
      for (const dep of deps) visit(dep);
    }
    state.set(name, "visited");
    ordered.push(name);
  };

  for (const name of sortedCandidates) visit(name);
  return ordered;
}

/**
 * Collects transitive workspace dependencies of `targetPackages` that have a
 * runnable `build` script yet lack an emitted `dist` folder on disk (e.g. inside
 * a fresh Git worktree), returned in topological build order.
 */
function collectMissingUpstreamBuilds(
  graph: WorkspacePackageGraphV1,
  targetPackages: readonly string[],
  alreadyBuiltPackages: ReadonlySet<string>,
): string[] {
  const missing = new Set<string>();
  const visited = new Set<string>();
  const queue = [...targetPackages];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const node = graph.packagesByName.get(current);
    if (!node) continue;
    for (const depName of node.dependencies) {
      queue.push(depName);
      if (alreadyBuiltPackages.has(depName)) continue;
      const depNode = graph.packagesByName.get(depName);
      if (!depNode || !hasRunnableScript(depNode.scripts, "build")) continue;
      if (!existsSync(join(graph.repoPath, depNode.dir, "dist"))) {
        missing.add(depName);
      }
    }
  }

  return topoSortWorkspacePackages(graph, [...missing]);
}

function buildFullMonorepoCommands(
  graph: WorkspacePackageGraphV1,
  rootConfigFiles: readonly string[],
): string[] {
  const commands: string[] = [];
  const hasRootManifest =
    Object.keys(graph.rootScripts).length > 0 ||
    existsSync(join(graph.repoPath, "package.json"));
  if (!hasRootManifest || hasRunnableScript(graph.rootScripts, "typecheck")) {
    commands.push(formatRootScriptCommand(graph.packageManager, "typecheck"));
  }
  if (!hasRootManifest || hasRunnableScript(graph.rootScripts, "test")) {
    commands.push(formatRootScriptCommand(graph.packageManager, "test"));
  }
  if (
    rootConfigFiles.some((file) =>
      /^(?:\.eslint|eslint\.config)/u.test(file),
    ) &&
    hasRunnableScript(graph.rootScripts, "lint")
  ) {
    commands.push(formatRootScriptCommand(graph.packageManager, "lint"));
  }
  if (
    rootConfigFiles.some((file) => file.startsWith("scripts/")) &&
    hasRunnableScript(graph.rootScripts, "test:tooling")
  ) {
    commands.push(
      formatRootScriptCommand(graph.packageManager, "test:tooling"),
    );
  }
  if (commands.length === 0) {
    commands.push(
      formatRootScriptCommand(graph.packageManager, "typecheck"),
      formatRootScriptCommand(graph.packageManager, "test"),
    );
  }
  return commands;
}

function chunkDesktopNodeTestCommands(
  desktopPkgName: string,
  testDistFiles: readonly string[],
): string[] {
  if (testDistFiles.length === 0) return [];
  const prefix = `corepack pnpm --filter ${desktopPkgName} exec node --test`;
  const commands: string[] = [];
  let current = prefix;
  for (const file of testDistFiles) {
    const candidate = `${current} ${file}`;
    if (candidate.length > MAX_NODE_TEST_COMMAND_CHARS && current !== prefix) {
      commands.push(current);
      current = `${prefix} ${file}`;
    } else {
      current = candidate;
    }
  }
  if (current !== prefix) {
    commands.push(current);
  }
  return commands;
}

function listExistingDesktopTestJsFiles(
  repoRoot: string,
  desktopDir: string,
): ReadonlySet<string> {
  const testsMainDir = join(repoRoot, desktopDir, "tests-main");
  if (!existsSync(testsMainDir)) return new Set();
  const available = new Set<string>();
  try {
    for (const name of readdirSync(testsMainDir)) {
      if (name.endsWith(".test.ts")) {
        available.add(`${name.slice(0, -3)}.js`);
      }
    }
  } catch {
    return new Set();
  }
  return available;
}

function appendUniqueCommands(
  target: string[],
  incoming: readonly string[],
): void {
  for (const cmd of incoming) {
    if (cmd && !target.includes(cmd)) {
      target.push(cmd);
    }
  }
}

function commandsForDesktopNodeTests(
  graph: WorkspacePackageGraphV1,
  desktopNode: WorkspacePackageNodeV1,
  testJsNames: readonly string[],
  availableDesktopTests: ReadonlySet<string>,
): string[] {
  const commands: string[] = [];
  if (hasRunnableScript(desktopNode.scripts, "typecheck")) {
    commands.push(
      formatFilterRunCommand(
        graph.packageManager,
        desktopNode.name,
        "typecheck",
      ),
    );
  }
  const existingRelPaths = [...new Set(testJsNames)]
    .filter((fileName) => availableDesktopTests.has(fileName))
    .sort()
    .map((fileName) => `test-dist/tests-main/${fileName}`);

  const hasMainTestTsconfig = existsSync(
    join(graph.repoPath, desktopNode.dir, "tsconfig.main-test.json"),
  );
  if (
    existingRelPaths.length > 0 &&
    hasMainTestTsconfig &&
    graph.packageManager === "pnpm"
  ) {
    commands.push(
      `corepack pnpm --filter ${desktopNode.name} exec tsc -p tsconfig.main-test.json`,
    );
    commands.push(
      ...chunkDesktopNodeTestCommands(desktopNode.name, existingRelPaths),
    );
  } else if (hasRunnableScript(desktopNode.scripts, "test")) {
    commands.push(
      formatFilterRunCommand(graph.packageManager, desktopNode.name, "test"),
    );
  }
  return commands;
}

function commandsForWorkspacePackage(
  graph: WorkspacePackageGraphV1,
  node: WorkspacePackageNodeV1,
  options: {
    readonly isDirectChange: boolean;
    readonly changedFilesInRepo: readonly string[];
    readonly availableDesktopTests: ReadonlySet<string>;
    readonly hasProtectedGates: boolean;
  },
): string[] {
  const isDesktop = node.dir === "apps/desktop";
  if (isDesktop && options.isDirectChange && !options.hasProtectedGates) {
    const desktopPrefix = `${node.dir}/`;
    const desktopChanged = options.changedFilesInRepo.filter((file) =>
      file.startsWith(desktopPrefix),
    );
    const matchedTests: string[] = [];
    let allMappedToTargetedTests = desktopChanged.length > 0;
    for (const relPath of desktopChanged) {
      const subPath = relPath.slice(desktopPrefix.length);
      const testMatch = /^tests-main\/([^/]+\.test)\.ts$/u.exec(subPath);
      if (
        testMatch?.[1] &&
        options.availableDesktopTests.has(`${testMatch[1]}.js`)
      ) {
        matchedTests.push(`${testMatch[1]}.js`);
        continue;
      }
      const mainMatch = /^src\/main\/([^/]+)\.ts$/u.exec(subPath);
      if (
        mainMatch?.[1] &&
        options.availableDesktopTests.has(`${mainMatch[1]}.test.js`)
      ) {
        matchedTests.push(`${mainMatch[1]}.test.js`);
        continue;
      }
      allMappedToTargetedTests = false;
      break;
    }
    if (allMappedToTargetedTests && matchedTests.length > 0) {
      return commandsForDesktopNodeTests(
        graph,
        node,
        matchedTests,
        options.availableDesktopTests,
      );
    }
  }

  const commands: string[] = [];
  const hasDependents =
    (graph.reverseDependents.get(node.name)?.length ?? 0) > 0;
  if (
    hasRunnableScript(node.scripts, "build") &&
    !isDesktop &&
    (options.isDirectChange || hasDependents)
  ) {
    commands.push(
      formatFilterRunCommand(graph.packageManager, node.name, "build"),
    );
  }
  if (hasRunnableScript(node.scripts, "typecheck")) {
    commands.push(
      formatFilterRunCommand(graph.packageManager, node.name, "typecheck"),
    );
  }
  // When protected gates already run targeted desktop security/contract suites
  // on a step milestone, avoid redundantly running the entire desktop suite.
  const desktopCoveredByProtectedGates =
    isDesktop &&
    options.hasProtectedGates &&
    options.availableDesktopTests.size > 0 &&
    existsSync(join(graph.repoPath, node.dir, "tsconfig.main-test.json")) &&
    (!options.isDirectChange ||
      options.changedFilesInRepo
        .filter((file) => file.startsWith(`${node.dir}/`))
        .every((file) =>
          PROTECTED_GATE_RULES.some((rule) => rule.matchesPath(file)),
        ));
  if (
    !desktopCoveredByProtectedGates &&
    hasRunnableScript(node.scripts, "test")
  ) {
    commands.push(
      formatFilterRunCommand(graph.packageManager, node.name, "test"),
    );
  }
  return commands;
}

function collectProtectedGateMatches(
  graph: WorkspacePackageGraphV1,
  normalizedPaths: readonly string[],
  availableDesktopTests: ReadonlySet<string>,
): {
  readonly gates: readonly ProtectedGateMatchV1[];
  readonly desktopTestFiles: readonly string[];
  readonly packageNames: readonly string[];
} {
  const gates: ProtectedGateMatchV1[] = [];
  const allDesktopTests = new Set<string>();
  const allPackages = new Set<string>();
  const desktopNode = graph.packagesByDir.get("apps/desktop");

  for (const rule of PROTECTED_GATE_RULES) {
    const matchedPaths = normalizedPaths.filter((relPath) =>
      rule.matchesPath(relPath),
    );
    if (matchedPaths.length === 0) continue;

    const gateCommands: string[] = [];
    for (const pkgName of rule.packageNames) {
      const node = graph.packagesByName.get(pkgName);
      if (!node) continue;
      allPackages.add(pkgName);
      if (hasRunnableScript(node.scripts, "build")) {
        appendUniqueCommands(gateCommands, [
          formatFilterRunCommand(graph.packageManager, node.name, "build"),
        ]);
      }
      if (hasRunnableScript(node.scripts, "typecheck")) {
        appendUniqueCommands(gateCommands, [
          formatFilterRunCommand(graph.packageManager, node.name, "typecheck"),
        ]);
      }
      if (hasRunnableScript(node.scripts, "test")) {
        appendUniqueCommands(gateCommands, [
          formatFilterRunCommand(graph.packageManager, node.name, "test"),
        ]);
      }
    }
    if (desktopNode) {
      for (const testFile of rule.desktopTestFiles) {
        allDesktopTests.add(testFile);
      }
      appendUniqueCommands(
        gateCommands,
        commandsForDesktopNodeTests(
          graph,
          desktopNode,
          rule.desktopTestFiles,
          availableDesktopTests,
        ),
      );
    }
    gates.push({
      gateId: rule.gateId,
      reason: rule.reason,
      matchedPaths,
      commands: gateCommands,
    });
  }

  return {
    gates,
    desktopTestFiles: [...allDesktopTests].sort(),
    packageNames: [...allPackages].sort(),
  };
}

/**
 * Checks whether a command list consists solely of generic root-level scripts
 * generated by `detectDefaultVerificationCommands` (such as `corepack pnpm test`
 * or `corepack pnpm run lint`), so a workspace monorepo step can substitute
 * package-scoped + protected-gate commands instead of running the entire
 * monorepo on every step.
 */
export function isGenericRootDefaultCommandSet(
  repoPath: string,
  commands: readonly string[],
): boolean {
  if (commands.length === 0) return false;
  const graph = discoverWorkspacePackageGraph(repoPath);
  if (!graph.isWorkspaceMonorepo) return false;
  const genericRoots = new Set<string>();
  for (const script of ["lint", "typecheck", "test", "build"]) {
    if (graph.packageManager === "pnpm") {
      genericRoots.add(`corepack pnpm run ${script}`);
      genericRoots.add(`corepack pnpm ${script}`);
      genericRoots.add(`pnpm run ${script}`);
      genericRoots.add(`pnpm ${script}`);
    } else if (graph.packageManager === "yarn") {
      genericRoots.add(`corepack yarn run ${script}`);
      genericRoots.add(`corepack yarn ${script}`);
    } else {
      genericRoots.add(`npm run ${script}`);
      if (script === "test") genericRoots.add("npm test");
    }
  }
  return commands.every((command) => genericRoots.has(command.trim()));
}

/**
 * Resolves verifier-owned verification scope and commands from Git-observed
 * changed files and the workspace `package.json` dependency graph.
 */
export function resolveVerificationScope(
  input: ResolveVerificationScopeInputV1,
): VerificationScopeResolutionV1 {
  const milestone: VerificationMilestoneV1 = input.milestone ?? "step";
  const filterTrusted =
    input.filterTrustedCommands ?? filterTrustedScopeCommands;
  const trustedBaseline = filterTrusted(input.baselineCommands ?? []);
  const trustedPlanner = filterTrusted(input.plannerCommands ?? []);
  const graph = discoverWorkspacePackageGraph(input.repoPath);

  if (!graph.isWorkspaceMonorepo) {
    const harnessCommands = [...trustedBaseline];
    const widenedPlannerCommands = trustedPlanner.filter(
      (cmd) => !harnessCommands.includes(cmd),
    );
    const reasons: VerificationScopeReasonV1[] = ["non_workspace_repo"];
    if (milestone === "integration") reasons.push("integration_milestone");
    return {
      schemaVersion: VERIFICATION_SCOPE_SCHEMA_VERSION,
      isWorkspaceMonorepo: false,
      milestone,
      fallbackTriggered: false,
      reasons,
      changedPackages: [],
      affectedPackages: [],
      rootConfigFiles: [],
      unmappedFiles: [],
      protectedGates: [],
      harnessCommands,
      widenedPlannerCommands,
      commands: [...harnessCommands, ...widenedPlannerCommands],
    };
  }

  const rawChanged = input.changedFiles ?? [];
  const normalizedPaths: string[] = [];
  const rootConfigFiles: string[] = [];
  const unmappedFiles: string[] = [];
  const changedPackageSet = new Set<string>();

  for (const rawFile of rawChanged) {
    const normalized = normalizeScopePath(rawFile);
    if (!normalized) {
      unmappedFiles.push(rawFile);
      continue;
    }
    normalizedPaths.push(normalized);
    if (isRootConfigOrToolingPath(normalized)) {
      rootConfigFiles.push(normalized);
      continue;
    }
    const owner = findOwningWorkspacePackage(normalized, graph.packagesByDir);
    if (owner) {
      changedPackageSet.add(owner.name);
    } else {
      unmappedFiles.push(normalized);
    }
  }

  const changedPackages = [...changedPackageSet].sort();
  const affectedPackages = expandReverseDependents(graph, changedPackages);
  const desktopNode = graph.packagesByDir.get("apps/desktop");
  const availableDesktopTests = desktopNode
    ? listExistingDesktopTestJsFiles(graph.repoPath, desktopNode.dir)
    : new Set<string>();

  const protectedMatch = collectProtectedGateMatches(
    graph,
    normalizedPaths,
    availableDesktopTests,
  );

  const docsOnlyStep =
    milestone === "step" &&
    normalizedPaths.length > 0 &&
    protectedMatch.gates.length === 0 &&
    normalizedPaths.every((p) => isSafeDocsOnlyPath(p));
  if (docsOnlyStep) {
    const harnessCommands: string[] = [...trustedBaseline];
    if (hasRunnableScript(graph.rootScripts, "format:check")) {
      appendUniqueCommands(harnessCommands, [
        formatRootScriptCommand(graph.packageManager, "format:check"),
      ]);
    }
    const widenedPlannerCommands = trustedPlanner.filter(
      (cmd) => !harnessCommands.includes(cmd),
    );
    return {
      schemaVersion: VERIFICATION_SCOPE_SCHEMA_VERSION,
      isWorkspaceMonorepo: true,
      milestone,
      fallbackTriggered: false,
      reasons: ["docs_only_scope"],
      changedPackages: [],
      affectedPackages: [],
      rootConfigFiles: [],
      unmappedFiles: [],
      protectedGates: [],
      harnessCommands,
      widenedPlannerCommands,
      commands: [...harnessCommands, ...widenedPlannerCommands],
    };
  }

  const emptyDiffFallback = normalizedPaths.length === 0;
  const rootConfigFallback = rootConfigFiles.length > 0;
  const unmappedPathFallback = unmappedFiles.length > 0;
  const fallbackTriggered =
    emptyDiffFallback || rootConfigFallback || unmappedPathFallback;

  const reasons: VerificationScopeReasonV1[] = [];
  if (rootConfigFallback) reasons.push("root_config_fallback");
  if (unmappedPathFallback) reasons.push("unmapped_path_fallback");
  if (emptyDiffFallback) reasons.push("empty_diff_fallback");
  if (protectedMatch.gates.length > 0) reasons.push("protected_gate");
  if (milestone === "integration") reasons.push("integration_milestone");
  if (!fallbackTriggered && affectedPackages.length > 0) {
    reasons.push("package_scope");
  }

  const harnessCommands: string[] = [];
  appendUniqueCommands(harnessCommands, trustedBaseline);

  const needsFullMonorepoGate =
    fallbackTriggered ||
    milestone === "integration" ||
    affectedPackages.length >= FULL_MONOREPO_THRESHOLD;

  if (needsFullMonorepoGate) {
    appendUniqueCommands(
      harnessCommands,
      buildFullMonorepoCommands(graph, rootConfigFiles),
    );
    if (!hasRunnableScript(graph.rootScripts, "test")) {
      for (const gate of protectedMatch.gates) {
        appendUniqueCommands(harnessCommands, gate.commands);
      }
    }
  } else {
    // Topologically order changed packages + reverse dependents so upstream
    // workspace packages build before downstream dependents.
    const orderedPackages = topoSortWorkspacePackages(graph, [
      ...changedPackages,
      ...affectedPackages.filter((name) => !changedPackageSet.has(name)),
    ]);
    const orderedWillBuild = new Set(
      orderedPackages.filter((pkgName) => {
        const node = graph.packagesByName.get(pkgName);
        if (!node || !hasRunnableScript(node.scripts, "build")) return false;
        if (desktopNode && pkgName === desktopNode.name) return false;
        const hasDeps = (graph.reverseDependents.get(pkgName)?.length ?? 0) > 0;
        return changedPackageSet.has(pkgName) || hasDeps;
      }),
    );
    const gatePackages = protectedMatch.gates.flatMap((gate) =>
      gate.commands
        .map((cmd) => /(?:--filter|-F|--workspace=)\s*([^\s]+)/u.exec(cmd)?.[1])
        .filter((name): name is string =>
          Boolean(name && graph.packagesByName.has(name)),
        ),
    );
    const missingUpstream = collectMissingUpstreamBuilds(
      graph,
      [...orderedPackages, ...gatePackages],
      orderedWillBuild,
    );
    if (
      missingUpstream.length > 4 &&
      hasRunnableScript(graph.rootScripts, "build")
    ) {
      appendUniqueCommands(harnessCommands, [
        formatRootScriptCommand(graph.packageManager, "build"),
      ]);
    } else {
      for (const depName of missingUpstream) {
        appendUniqueCommands(harnessCommands, [
          formatFilterRunCommand(graph.packageManager, depName, "build"),
        ]);
      }
    }
    for (const pkgName of orderedPackages) {
      const node = graph.packagesByName.get(pkgName);
      if (!node) continue;
      appendUniqueCommands(
        harnessCommands,
        commandsForWorkspacePackage(graph, node, {
          isDirectChange: changedPackageSet.has(pkgName),
          changedFilesInRepo: normalizedPaths,
          availableDesktopTests,
          hasProtectedGates: protectedMatch.gates.length > 0,
        }),
      );
    }
    for (const gate of protectedMatch.gates) {
      appendUniqueCommands(harnessCommands, gate.commands);
    }
  }

  const widenedPlannerCommands = trustedPlanner.filter(
    (cmd) => !harnessCommands.includes(cmd),
  );
  const rawCommands = [...harnessCommands, ...widenedPlannerCommands];
  const commands =
    milestone === "step"
      ? orderStepCommandsFastestFirst(rawCommands, changedPackages)
      : rawCommands;

  return {
    schemaVersion: VERIFICATION_SCOPE_SCHEMA_VERSION,
    isWorkspaceMonorepo: true,
    milestone,
    fallbackTriggered,
    reasons,
    changedPackages,
    affectedPackages,
    rootConfigFiles,
    unmappedFiles,
    protectedGates: protectedMatch.gates,
    harnessCommands,
    widenedPlannerCommands,
    commands,
  };
}

/**
 * Orders step-level verification commands fastest-first while preserving exact
 * relative order within each tier so fail-fast verification catches type,
 * build, direct unit, or secret-scan failures before heavy downstream suites.
 */
export function orderStepCommandsFastestFirst(
  commands: readonly string[],
  directPackageNames: readonly string[],
): string[] {
  const directSet = new Set(directPackageNames);
  const tierFor = (command: string): number => {
    const trimmed = command.trim();
    const filterMatch = /(?:--filter|-F|--workspace=)\s*([^\s]+)/u.exec(
      trimmed,
    );
    const targetPkg = filterMatch?.[1];
    const isDirect = Boolean(targetPkg && directSet.has(targetPkg));

    // Tier 0: build commands & tsconfig compilation (must precede downstream tests/types)
    if (/(?:\brun\s+build\b|\btsc\s+-p\b)/u.test(trimmed)) {
      return 0;
    }
    // Tier 1: fast static checks (typecheck & secret scan)
    if (/\b(?:typecheck|scan:secrets)\b/u.test(trimmed)) {
      return isDirect ? 1 : 2;
    }
    // Tier 2/3: targeted node --test or direct package tests
    if (/\bnode\s+--test\b/u.test(trimmed)) {
      return 3;
    }
    if (/\b(?:run\s+test|pnpm\s+test|npm\s+test)\b/u.test(trimmed)) {
      return isDirect ? 3 : 4;
    }
    // Tier 5: heavy lint or other full-repo commands
    if (/\blint\b/u.test(trimmed)) {
      return 5;
    }
    return 4;
  };
  return commands
    .map((command, index) => ({ command, index, tier: tierFor(command) }))
    .sort((left, right) => left.tier - right.tier || left.index - right.index)
    .map((entry) => entry.command);
}

/**
 * Convenience wrapper returning the ordered verifier-owned command list from
 * `resolveVerificationScope`.
 */
export function resolveVerificationCommands(
  input: ResolveVerificationScopeInputV1,
): readonly string[] {
  return resolveVerificationScope(input).commands;
}
