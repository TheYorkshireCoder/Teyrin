import type { ChatLoopEventV1 } from "@teyrin/contracts";

/**
 * Canonical workspace-mutating tool names tracked across both chat-runtime and
 * desktop coding verification. `code.move` is explicitly included everywhere.
 */
export const CODING_EDIT_TOOL_NAMES_V1: readonly string[] = [
  "code.edit",
  "code.replace",
  "code.write",
  "code.delete",
  "code.move",
  "code.patch",
  "code.apply_patch",
];

/**
 * Canonical verification-capable tool names. Shell tools (`code.run`,
 * `code.network_run`) are further classified by command so non-verification
 * probes (`git status`, `ls`, `cat`, `rg`, etc.) never count as verification.
 */
export const CODING_VERIFICATION_TOOL_NAMES_V1: readonly string[] = [
  "code.verify",
  "code.test",
  "code.diagnostics",
  "code.run",
  "code.network_run",
];

export type StructuredVerificationGateStatusV1 =
  | "blocked"
  | "cancelled"
  | "failed"
  | "passed"
  | "skipped"
  | "stale"
  | "unknown";

export interface StructuredVerificationEventInputV1 {
  readonly check: CodingVerificationCheckKindV1;
  readonly command: string;
  readonly digest?: string;
  readonly elapsedMs: number;
  readonly executionId: string;
  readonly exitCode?: number;
  readonly fingerprintAfter?: string;
  readonly fingerprintBefore?: string;
  readonly fingerprintStatus:
    "available" | "changed_during_run" | "unavailable";
  readonly gate: string;
  readonly reason?: string;
  readonly scope: CodingVerificationScopeV1;
  readonly status: StructuredVerificationGateStatusV1;
  readonly timeoutReason?: "aborted" | "idle" | "wall" | null;
}

export type CodingVerificationCheckKindV1 =
  "tests" | "typecheck" | "lint" | "build" | "e2e" | "diagnostics" | "custom";

export type CodingVerificationScopeKindV1 = "targeted" | "full";

export interface CodingVerificationScopeV1 {
  readonly kind: CodingVerificationScopeKindV1;
  /** Target detail when `kind === "targeted"` (e.g. file path, `-t` pattern, `--grep`, `--filter`). */
  readonly target?: string;
}

export type ShellOperatorV1 = "&&" | "||" | ";" | "\n" | "&";

export interface ShellCommandSegmentV1 {
  readonly command: string;
  readonly leadingOperator?: ShellOperatorV1;
  readonly trailingOperator?: ShellOperatorV1;
}

export interface VerificationExecutionEvidenceV1 {
  readonly discoveryOrHelpOutputDetected: boolean;
  readonly executionEstablished: boolean;
  readonly exitCode?: number;
  readonly failedCount?: number;
  readonly passedCount?: number;
  readonly skippedCount?: number;
  readonly skippedOnlyDetected: boolean;
  readonly totalCount?: number;
  readonly zeroTestsDetected: boolean;
}

export interface VerificationCheckPassV1 {
  readonly check: CodingVerificationCheckKindV1;
  readonly command?: string;
  readonly contentFingerprint?: string;
  readonly evidence?: VerificationExecutionEvidenceV1;
  readonly revision: number;
  readonly scope: CodingVerificationScopeV1;
  readonly sequence: number;
  readonly timestampMs?: number;
  readonly toolName: string;
}

export interface VerificationCheckFailureV1 {
  readonly check: CodingVerificationCheckKindV1;
  readonly command?: string;
  readonly contentFingerprint?: string;
  readonly evidence?: VerificationExecutionEvidenceV1;
  readonly reason: string;
  readonly revision: number;
  readonly scope: CodingVerificationScopeV1;
  readonly sequence: number;
  readonly timestampMs?: number;
  readonly toolName: string;
}

export interface AmbiguousVerificationCheckV1 {
  readonly check: CodingVerificationCheckKindV1;
  readonly command: string;
  readonly operator?: ShellOperatorV1;
  readonly reason: string;
  readonly revision: number;
  readonly scope: CodingVerificationScopeV1;
  readonly sequence: number;
  readonly toolName: string;
}

export interface CodingVerificationReducerStateV1 {
  readonly version: 1;
  readonly workspaceRevision: number;
  readonly sequence: number;
  readonly successfulEditCount: number;
  readonly requiredChecks: readonly CodingVerificationCheckKindV1[];
  readonly requiredFullChecks: readonly CodingVerificationCheckKindV1[];
  readonly ambiguousChecksAtCurrentRevision: readonly AmbiguousVerificationCheckV1[];
  readonly latestEditSequence?: number;
  readonly latestEditTimestampMs?: number;
  readonly latestEditToolName?: string;
  readonly latestVerificationSequence?: number;
  readonly latestVerificationTimestampMs?: number;
  readonly latestVerificationToolName?: string;
  readonly latestVerificationStatus?: "failed" | "passed";
  readonly lastFailedVerificationReason?: string;
  readonly passesAtCurrentRevision: readonly VerificationCheckPassV1[];
  readonly unresolvedFailures: readonly VerificationCheckFailureV1[];
  readonly lastObservedContentFingerprint?: string;
  readonly lastVerifiedContentFingerprint?: string;
  readonly latestPassByCheck: Readonly<
    Partial<Record<CodingVerificationCheckKindV1, VerificationCheckPassV1>>
  >;
}

export interface CreateCodingVerificationStateOptionsV1 {
  readonly prompt?: string;
  readonly requiredChecks?: readonly CodingVerificationCheckKindV1[];
  readonly requiredFullChecks?: readonly CodingVerificationCheckKindV1[];
}

export interface CodingVerificationToolEventInputV1 {
  readonly argumentsJson?: string;
  readonly argumentsValue?: Record<string, unknown>;
  readonly contentFingerprint?: string;
  readonly output?: string;
  readonly status: "error" | "success";
  readonly structuredEvents?: readonly StructuredVerificationEventInputV1[];
  readonly timestampMs?: number;
  readonly toolName: string;
}

export type VerificationProofStatusV1 =
  "available" | "changed" | "not_applicable" | "unavailable";

export interface CodingVerificationEvaluationV1 {
  readonly ambiguousChecksAtCurrentRevision: readonly AmbiguousVerificationCheckV1[];
  readonly failureSummary?: string;
  readonly hasPostEditVerification: boolean;
  readonly hasSuccessfulEdit: boolean;
  readonly hasUnresolvedFailure: boolean;
  readonly missingRequiredChecks: readonly CodingVerificationCheckKindV1[];
  readonly missingSummary?: string;
  readonly passedChecksAtCurrentRevision: readonly VerificationCheckPassV1[];
  readonly requiredChecks: readonly CodingVerificationCheckKindV1[];
  readonly requiredFullChecks: readonly CodingVerificationCheckKindV1[];
  readonly unresolvedFailures: readonly VerificationCheckFailureV1[];
  readonly verificationProofDetail?: string;
  readonly verificationProofStatus?: VerificationProofStatusV1;
  readonly workspaceRevision: number;
}

export type ClassifiedShellActionV1 =
  | {
      readonly command: string;
      readonly kind: "edit";
      readonly leadingOperator?: ShellOperatorV1;
      readonly segmentIndex?: number;
      readonly trailingOperator?: ShellOperatorV1;
    }
  | {
      readonly command: string;
      readonly kind: "non_verification_probe";
      readonly leadingOperator?: ShellOperatorV1;
      readonly segmentIndex?: number;
      readonly trailingOperator?: ShellOperatorV1;
    }
  | {
      readonly check: CodingVerificationCheckKindV1;
      readonly command: string;
      readonly kind: "verification";
      readonly leadingOperator?: ShellOperatorV1;
      readonly pipeMasked?: boolean;
      readonly scope: CodingVerificationScopeV1;
      readonly segmentIndex?: number;
      readonly trailingOperator?: ShellOperatorV1;
    };

export type ClassifiedCodingToolCallV1 =
  | {
      readonly command?: string;
      readonly kind: "edit";
      readonly mutatedViaShell?: boolean;
      readonly toolName: string;
    }
  | {
      readonly command?: string;
      readonly kind: "non_verification_probe";
      readonly toolName: string;
    }
  | {
      readonly actions: readonly ClassifiedShellActionV1[];
      readonly command: string;
      readonly kind: "shell_compound";
      readonly toolName: string;
    }
  | {
      readonly check: CodingVerificationCheckKindV1;
      readonly command?: string;
      readonly kind: "verification";
      readonly scope: CodingVerificationScopeV1;
      readonly toolName: string;
    }
  | { readonly kind: "other"; readonly toolName: string };

const CODING_WRITE_TOOL_RE =
  /^(?:code|files|workspace)\.(?:edit|replace|write|patch|apply_patch|delete|move|write_file|create_file|update_file)$/iu;

const SHELL_TOOL_RE = /^(?:code\.run|code\.network_run|terminal\..+)$/iu;
const BUILD_TOOL_RE = /^build\..+$/iu;

const SCOPED_NO_EDIT_EXCLUSION_RE =
  /\b(?:do\s+not|don['’]?t)\s+(?:edit|modify|change|write|patch|touch)\s+(?:the\s+)?(?:tests?\b|test\s+fixtures?\b|(?:any\s+)?other\b|unrelated\b|anything\s+else\b|dependencies\b|outside\b|except\b|beyond\b)/giu;

const NON_IMPERATIVE_CHECK_MENTION_RE =
  /\b(?:(?:how|whether|what|where|when)\s+to\s+(?:test|verify|lint|typecheck|build))\b/giu;

const PROMPT_E2E_RE =
  /\b(?:e2e|end[- ]to[- ]end|playwright(?:\s+tests?)?|cypress|test:e2e|browser\s+tests?)\b/iu;

const PROMPT_E2E_TEST_PHRASE_RE =
  /\b(?:(?:playwright|cypress)\s+(?:(?:e2e|end[- ]to[- ]end|browser)\s+)?(?:test\s+suite|tests?)|(?:e2e|end[- ]to[- ]end|browser)\s+(?:test\s+suite|tests?)|test:e2e)\b/giu;

const PROMPT_FULL_E2E_RE =
  /\b(?:full\s+(?:e2e|end[- ]to[- ]end|playwright|browser)(?:\s+(?:test\s+suite|tests?|suite))?|entire\s+(?:e2e|end[- ]to[- ]end|playwright|browser)\s+(?:test\s+)?suite|all\s+(?:e2e|end[- ]to[- ]end|playwright|browser)\s+tests?)\b/iu;

const PROMPT_TARGETED_ONLY_E2E_RE =
  /(?:\b(?:run|execute|verify(?:\s+with)?|test)\s+(?:only|just)\s+(?:the\s+)?(?:single\s+)?(?:(?:playwright|e2e|cypress)\s+(?:spec|test(?:\s+file)?)\s+)?(?:[`'"]?(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test:e2e\s+|(?:npx\s+)?playwright\s+test\s+))?[`'"]?[\w@./-]+\.(?:spec|e2e|test)\.[cm]?[jt]sx?[`'"]?|\b(?:only|just)\s+(?:run|execute|verify(?:\s+with)?|test)\s+(?:the\s+)?(?:single\s+)?(?:(?:playwright|e2e|cypress)\s+(?:spec|test(?:\s+file)?)\s+)?(?:[`'"]?(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test:e2e\s+|(?:npx\s+)?playwright\s+test\s+))?[`'"]?[\w@./-]+\.(?:spec|e2e|test)\.[cm]?[jt]sx?[`'"]?|[`'"]?[\w@./-]+\.(?:spec|e2e|test)\.[cm]?[jt]sx?[`'"]?\s+only\b)/iu;

const PROMPT_TESTS_RE =
  /\b(?:unit\s+tests?|integration\s+tests?|test\s+suite|tests?|vitest|jest|mocha|pytest|unittest|cargo\s+test|go\s+test|node\s+--test|pnpm\s+(?:(?:--filter|-F)\s+\S+\s+)?(?:run\s+)?test(?::(?!e2e\b)[a-z0-9_-]+)?\b|npm\s+(?:run\s+)?test(?::(?!e2e\b)[a-z0-9_-]+)?\b|yarn\s+test\b|bun\s+test\b|rspec)\b/iu;

const PROMPT_TYPECHECK_RE =
  /\b(?:typecheck|type[- ]check|typechecking|tsc(?:\s+--noEmit)?|mypy|pyright|flow\s+check|svelte-check|vue-tsc)\b/iu;

const PROMPT_LINT_RE =
  /\b(?:lint|linter|linting|eslint|ruff|flake8|pylint|clippy|prettier(?:\s+--check)?|format(?::check|\s+check))\b/iu;

const PROMPT_BUILD_RE =
  /\b(?:run\s+(?:the\s+)?build|build\s+(?:succeeds?|passes?|cleanly|check|verification)|verify\s+(?:the\s+)?build|(?:pnpm|npm\s+run|yarn|bun|cargo|go|make|gradle|gradlew|dotnet|swift)\s+build\b|compile|compilation|tsc\s+-b\b|mvn\s+(?:compile|package)\b)|(?:tests?|lint|typecheck)\s*(?:,|and|&|\+)\s*build\b|\bbuild\s*(?:,|and|&|\+)\s*(?:tests?|lint|typecheck)\b/iu;

const PROMPT_FULL_TESTS_RE =
  /\b(?:full\s+(?:test\s+suite|tests?)|entire\s+(?:test\s+suite|suite)|all\s+(?:unit\s+)?tests?)\b/iu;

const PROMPT_FULL_LINT_RE = /\b(?:full\s+lint|all\s+lint)\b/iu;
const PROMPT_FULL_TYPECHECK_RE =
  /\b(?:full\s+typecheck|full\s+type[- ]check)\b/iu;
const PROMPT_FULL_BUILD_RE = /\b(?:full\s+build)\b/iu;

const LEADING_ENV_ASSIGNMENTS_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/u;

const LEADING_WRAPPER_RE =
  /^(?:(?:env|corepack|npx|pnpx|bunx|command|time|nice|nohup)\s+|timeout\s+(?:-[a-zA-Z]+\s+\S+\s+)*\d+[smhd]?\s+)+/iu;

const VERSION_OR_HELP_PROBE_RE =
  /^(?:[A-Za-z0-9_./-]+(?:\s+[A-Za-z0-9_.:-]+)?)\s+(?:--version|-v|-V|--help|-h|version|help)\s*$/u;

const NON_VERIFICATION_COMMAND_RE =
  /^(?:(?:ls|ll|la|dir|tree|cat|head|tail|less|more|grep|egrep|fgrep|rg|ag|ack|fd|find|wc|pwd|echo|printf|cd|stat|file|which|whereis|type|env|printenv|export|unset|true|false|id|whoami|uname|date|sleep|ps|du|df|realpath|dirname|basename|readlink|awk|cut|sort|uniq|tr|jq|yq|diff|cmp|shasum|sha256sum|md5)\b|sed(?!\s+(?:-[a-zA-Z]*i|--in-place)\b)\b)/iu;

const MUTATING_COMMAND_RE =
  /^(?:(?:mv|rm|cp|touch|mkdir|rmdir|ln|chmod|chown|truncate|dd|patch)\b|tee\s+(?!\/dev\/null\b)\S|sed\s+(?:-[a-zA-Z]*i|--in-place)\b|perl\s+-[a-zA-Z]*i)/iu;

const GIT_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

function classifyGitCommandV1(
  command: string,
): "edit" | "non_verification_probe" | undefined {
  const tokens = tokenizeShellSegment(command);
  if (tokens.length === 0 || tokens[0]?.toLowerCase() !== "git") {
    return undefined;
  }
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "--help" || tok === "-h" || tok === "--version") {
      return "non_verification_probe";
    }
    if (GIT_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }
  const sub = tokens[idx]?.toLowerCase();
  if (!sub) return "non_verification_probe";
  const rest = tokens.slice(idx + 1);
  if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
    return "non_verification_probe";
  }

  // Subcommands that are strictly read-only or index/commit metadata only
  if (
    sub === "status" ||
    sub === "diff" ||
    sub === "log" ||
    sub === "show" ||
    sub === "rev-parse" ||
    sub === "ls-files" ||
    sub === "ls-tree" ||
    sub === "blame" ||
    sub === "shortlog" ||
    sub === "describe" ||
    sub === "check-ignore" ||
    sub === "check-attr" ||
    sub === "cat-file" ||
    sub === "config" ||
    sub === "add" ||
    sub === "commit" ||
    sub === "fetch" ||
    sub === "push" ||
    sub === "remote" ||
    sub === "branch" ||
    sub === "tag"
  ) {
    return "non_verification_probe";
  }

  // `git restore --staged` without `--worktree` modifies only the index.
  if (sub === "restore") {
    const hasStaged = rest.some(
      (t) => t === "--staged" || t === "-S" || t === "-SW" || t === "-WS",
    );
    const hasWorktree = rest.some(
      (t) => t === "--worktree" || t === "-W" || t === "-SW" || t === "-WS",
    );
    if (hasStaged && !hasWorktree) {
      return "non_verification_probe";
    }
    return "edit";
  }

  if (sub === "stash") {
    const stashOp = rest.find((t) => !t.startsWith("-"))?.toLowerCase();
    if (stashOp === "list" || stashOp === "show") {
      return "non_verification_probe";
    }
    return "edit";
  }

  if (sub === "reset") {
    const hasSoftOrMixed = rest.some((t) => t === "--soft" || t === "--mixed");
    const hasHardOrWorktree = rest.some(
      (t) => t === "--hard" || t === "--merge" || t === "--keep" || t === "--",
    );
    if (hasSoftOrMixed && !hasHardOrWorktree) {
      return "non_verification_probe";
    }
    return "edit";
  }

  // `checkout`, `switch`, `pull`, `merge`, `rebase`, `revert`, `cherry-pick`,
  // `apply`, `am`, `mv`, `rm`, `clean`, `bisect`, `submodule`, `worktree`
  if (
    sub === "checkout" ||
    sub === "switch" ||
    sub === "pull" ||
    sub === "merge" ||
    sub === "rebase" ||
    sub === "revert" ||
    sub === "cherry-pick" ||
    sub === "apply" ||
    sub === "am" ||
    sub === "mv" ||
    sub === "rm" ||
    sub === "clean" ||
    sub === "bisect"
  ) {
    return "edit";
  }

  if (sub === "submodule") {
    const op = rest.find((t) => !t.startsWith("-"))?.toLowerCase();
    return op === "status" || op === "summary"
      ? "non_verification_probe"
      : "edit";
  }

  if (sub === "worktree") {
    const op = rest.find((t) => !t.startsWith("-"))?.toLowerCase();
    return op === "list" ? "non_verification_probe" : "edit";
  }

  return undefined;
}

const AUTO_FIX_MUTATING_RE =
  /\b(?:prettier\b[\s\S]*(?:--write|\s-w\b)|eslint\b[\s\S]*--fix\b|ruff\b[\s\S]*(?:--fix\b|format\b(?![\s\S]*--check\b))|gofmt\b[\s\S]*\s-w\b|(?:cargo\s+fmt|rustfmt)\b(?![\s\S]*--check\b))/iu;

const INLINE_SCRIPT_WRITE_RE =
  /^(?:node|python3?|ruby|perl|deno|bun)\b[\s\S]*\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rename(?:Sync)?|unlink(?:Sync)?|rm(?:Sync)?|mkdir(?:Sync)?|copyFile(?:Sync)?|open\s*\([^)]*['"][wax+]|write_text\s*\(|write_bytes\s*\(|File\.write)\b/iu;

const E2E_CMD_RE =
  /\b(?:playwright|cypress|test:e2e|(?:pnpm|npm|yarn|bun)\s+(?:(?:--filter|-F)\s+\S+\s+)?(?:run\s+)?e2e(?::[a-z0-9_-]+)?)\b/iu;

const TYPECHECK_CMD_RE =
  /\b(?:tsc(?!\s+-b\b)|typecheck(?::[a-z0-9_-]+)?|type-check|check-types|mypy|pyright|cargo\s+check|go\s+vet|deno\s+check|svelte-check|vue-tsc|flow\s+check)\b/iu;

const LINT_CMD_RE =
  /\b(?:eslint|lint(?::[a-z0-9_-]+)?|prettier(?:\s+[\s\S]*)?--check|format:check|check:format|ruff\s+(?:check|format\b[\s\S]*--check)|flake8|pylint|cargo\s+clippy|clippy|biome\s+(?:check|lint|ci)|oxlint|stylelint|shellcheck|golangci-lint|rubocop|ktlint|detekt)\b/iu;

const BUILD_CMD_RE =
  /\b(?:(?:pnpm|npm|yarn|bun)\s+(?:(?:--filter|-F)\s+\S+\s+)?(?:run\s+)?build(?::[a-z0-9_-]+)?|tsc\s+-b|cargo\s+build|go\s+build|cmake\s+--build|gradle(?:w)?\s+(?:build|assemble|compile\w*)|mvn\s+(?:compile|package|verify)|dotnet\s+build|swift\s+build|xcodebuild|vite\s+build|next\s+build|webpack|esbuild|rollup|rustc|javac|kotlinc|gcc|clang|g\+\+|make(?:\s+(?:build|all))?)\b/iu;

const TESTS_CMD_RE =
  /\b(?:vitest|jest|mocha|ava|tap|pytest|unittest|tox|nox|rspec|phpunit|ctest|bats|node\s+--test|(?:pnpm|npm|yarn|bun)\s+(?:(?:--filter|-F)\s+\S+\s+)?(?:run\s+)?test(?::(?!e2e\b)[a-z0-9_-]+)?|(?:pnpm|npm|yarn|bun)\s+(?:(?:--filter|-F)\s+\S+\s+)?(?:exec\s+)?(?:vitest|jest|mocha|pytest)|cargo\s+test|go\s+test|dotnet\s+test|swift\s+test|gradle(?:w)?\s+(?:test|check)|mvn\s+test|mix\s+test|deno\s+test|python3?\s+-m\s+(?:pytest|unittest)|make\s+test|bundle\s+exec\s+rspec|rake\s+test)\b/iu;

const CUSTOM_CHECK_CMD_RE =
  /\b(?:(?:pnpm|npm|yarn|bun)\s+(?:(?:--filter|-F)\s+\S+\s+)?(?:run\s+)?(?:check|verify)(?::[a-z0-9_-]+)?|make\s+check|scripts\/(?:check|verify)[^\s]*)\b/iu;

const VERIFICATION_OUTPUT_PASS_PREFIX_RE =
  /^(?:The tests passed\.|Exit code 0\.|No issues found\b)/m;

const VERIFICATION_OUTPUT_TIMEOUT_PREFIX_RE =
  /^(?:The tests were stopped after\b|Stopped after \d+ seconds\.|Diagnostics timed out\b)/im;

const VERIFICATION_OUTPUT_FAIL_PREFIX_RE =
  /^(?:The tests failed\b|No test command was found\b|No changed files to diagnose\b|Exit code [1-9]\d*\.)/im;

const VERIFICATION_OUTPUT_FAIL_CASE_SENSITIVE_RE =
  /(?:^\s*FAIL\s+\S|---\s+FAIL:)/m;

const VERIFICATION_OUTPUT_FAIL_RE =
  /\b(?:Failed Tests\s+[1-9]|Tests?\s+[1-9]\d*\s+failed|error TS\d+|Command exited with code [1-9]\d*|exit code[:= ]+[1-9]\d*|non-zero exit)\b/iu;

const VERIFICATION_OUTPUT_DIAGNOSTIC_ERROR_RE =
  /(?:^Post-edit diagnostics:.*\b[1-9]\d*\s+errors?\b|^\s*-\s*\[error\])/im;

const VERIFICATION_OUTPUT_ASSERTION_FAIL_RE =
  /\b(?:AssertionError|SyntaxError|TypeError|ReferenceError)\b/u;

const FILE_PATH_TARGET_RE =
  /(?:^|\/)[\w@.-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|rb|php|cs|swift|c|cc|cpp|h|hpp)(?:::\S+|:\d+(?::\d+)?)?$/u;

const E2E_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "--tsconfig",
  "--cwd",
  "-C",
  "--dir",
  "--reporter",
  "--workers",
  "-j",
  "--retries",
  "--timeout",
  "--global-timeout",
  "--max-failures",
  "--output",
  "--repeat-each",
  "--trace",
  "--browser",
  "--env",
  "--port",
]);

const E2E_RUNNER_TOKENS = new Set([
  "corepack",
  "pnpm",
  "npm",
  "yarn",
  "bun",
  "npx",
  "pnpx",
  "bunx",
  "run",
  "exec",
  "dlx",
  "playwright",
  "cypress",
  "test",
  "test:e2e",
  "e2e",
]);

const SHELL_REDIRECTION_TOKEN_RE =
  /^(?:\d*(?:>>?|<<?)(?:&(?:\d+|-)|\/\S+|[^\s&;<>|]\S*)?|&>>?(?:\/\S+|[^\s&;<>|]\S*)?)$/u;
const BARE_SHELL_REDIRECTION_OPERATOR_RE = /^(?:\d*(?:>>?|<<?)|&>>?)$/u;
const PRE_EXECUTION_INVALID_ARGS_RE =
  /^The requested tool arguments are invalid:(?:[\s\S]*\bNothing was run\.|[\s\S]*malformed JSON could not be parsed\.)/u;

function isShellRedirectionToken(token: string): boolean {
  return SHELL_REDIRECTION_TOKEN_RE.test(token);
}

function isBareShellRedirectionOperator(token: string): boolean {
  return BARE_SHELL_REDIRECTION_OPERATOR_RE.test(token);
}

function isPreExecutionInvalidToolArgsOutput(
  output: string | undefined,
): boolean {
  return (
    typeof output === "string" &&
    PRE_EXECUTION_INVALID_ARGS_RE.test(output.trim())
  );
}

const FULL_DIRECTORY_TOKENS = new Set([
  ".",
  "./",
  "./...",
  "...",
  "test",
  "test/",
  "tests",
  "tests/",
  "src",
  "src/",
  "spec",
  "spec/",
  "all",
  "*",
]);

/**
 * Infers specific required verification check kinds (and any explicit full-scope
 * requirements) from a user prompt.
 */
export function inferRequiredVerificationChecksV1(prompt: string): {
  readonly requiredChecks: readonly CodingVerificationCheckKindV1[];
  readonly requiredFullChecks: readonly CodingVerificationCheckKindV1[];
} {
  const trimmed = prompt.trim();
  if (trimmed.length === 0) {
    return { requiredChecks: [], requiredFullChecks: [] };
  }
  const cleaned = trimmed
    .replace(SCOPED_NO_EDIT_EXCLUSION_RE, " ")
    .replace(NON_IMPERATIVE_CHECK_MENTION_RE, " ");

  const checks: CodingVerificationCheckKindV1[] = [];
  const fullChecks: CodingVerificationCheckKindV1[] = [];
  const add = (check: CodingVerificationCheckKindV1, full = false): void => {
    if (!checks.includes(check)) checks.push(check);
    if (full && !fullChecks.includes(check)) fullChecks.push(check);
  };

  if (PROMPT_E2E_RE.test(cleaned)) {
    const targetedOnlyE2e =
      PROMPT_TARGETED_ONLY_E2E_RE.test(cleaned) &&
      !PROMPT_FULL_E2E_RE.test(cleaned);
    add("e2e", !targetedOnlyE2e);
  }
  const withoutE2eTokens = cleaned.replace(PROMPT_E2E_TEST_PHRASE_RE, " ");
  if (PROMPT_TESTS_RE.test(withoutE2eTokens)) {
    add("tests", PROMPT_FULL_TESTS_RE.test(withoutE2eTokens));
  }
  if (PROMPT_TYPECHECK_RE.test(cleaned)) {
    add("typecheck", PROMPT_FULL_TYPECHECK_RE.test(cleaned));
  }
  if (PROMPT_LINT_RE.test(cleaned)) {
    add("lint", PROMPT_FULL_LINT_RE.test(cleaned));
  }
  if (PROMPT_BUILD_RE.test(cleaned)) {
    add("build", PROMPT_FULL_BUILD_RE.test(cleaned));
  }

  return {
    requiredChecks: checks,
    requiredFullChecks: fullChecks,
  };
}

/**
 * Creates a fresh immutable verification reducer state.
 */
export function createCodingVerificationStateV1(
  options?: CreateCodingVerificationStateOptionsV1,
): CodingVerificationReducerStateV1 {
  const inferred = options?.prompt
    ? inferRequiredVerificationChecksV1(options.prompt)
    : { requiredChecks: [], requiredFullChecks: [] };
  const requiredChecks = uniqueCheckKinds([
    ...inferred.requiredChecks,
    ...(options?.requiredChecks ?? []),
  ]);
  const requiredFullChecks = uniqueCheckKinds([
    ...inferred.requiredFullChecks,
    ...(options?.requiredFullChecks ?? []),
  ]);
  return {
    ambiguousChecksAtCurrentRevision: [],
    latestPassByCheck: {},
    passesAtCurrentRevision: [],
    requiredChecks,
    requiredFullChecks,
    sequence: 0,
    successfulEditCount: 0,
    unresolvedFailures: [],
    version: 1,
    workspaceRevision: 0,
  };
}

/**
 * Splits a shell command into top-level segments separated by `&&`, `||`, `;`,
 * `&`, or newlines while tracking the joining operators and respecting quotes
 * and backslash escapes.
 */
export function splitShellCommandWithOperatorsV1(
  command: string,
): readonly ShellCommandSegmentV1[] {
  const segments: {
    command: string;
    leadingOperator?: ShellOperatorV1;
    trailingOperator?: ShellOperatorV1;
  }[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let pendingLeadingOp: ShellOperatorV1 | undefined;

  const pushSegment = (trailingOp?: ShellOperatorV1): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      segments.push({
        command: trimmed,
        ...(pendingLeadingOp ? { leadingOperator: pendingLeadingOp } : {}),
        ...(trailingOp ? { trailingOperator: trailingOp } : {}),
      });
    } else if (trailingOp && segments.length > 0) {
      // Consecutive separators (e.g. `;\n`): retain the latest operator on the previous segment.
      segments[segments.length - 1]!.trailingOperator = trailingOp;
    }
    current = "";
    pendingLeadingOp = trailingOp;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ";" || ch === "\n" || ch === "\r") {
        const op: ShellOperatorV1 = ch === ";" ? ";" : "\n";
        pushSegment(op);
        continue;
      }
      if (ch === "&" && command[i + 1] === "&") {
        pushSegment("&&");
        i += 1;
        continue;
      }
      if (ch === "|" && command[i + 1] === "|") {
        pushSegment("||");
        i += 1;
        continue;
      }
      if (ch === "&") {
        const prev = command[i - 1] ?? "";
        const next = command[i + 1] ?? "";
        // Preserve fd redirections (`2>&1`, `>&2`, `>&-`, `&>`, `&>>`)
        if (prev !== ">" && next !== ">") {
          pushSegment("&");
          continue;
        }
      }
    }
    current += ch;
  }
  pushSegment(undefined);
  return segments;
}

/**
 * Splits a shell command into top-level segments separated by `&&`, `||`, `;`,
 * `&`, or newlines while respecting single/double quotes and backslash escapes.
 */
export function splitShellCommandSegmentsV1(
  command: string,
): readonly string[] {
  return splitShellCommandWithOperatorsV1(command).map(
    (segment) => segment.command,
  );
}

function splitTopLevelPipeStages(segment: string): readonly string[] {
  const stages: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble && ch === "|") {
      const trimmed = current.trim();
      if (trimmed.length > 0) stages.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) stages.push(tail);
  return stages;
}

function hasFileWriteRedirection(segment: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === ">") {
      const prev = segment[i - 1] ?? "";
      if (prev === "-") continue; // e.g. arrow ->
      const isAppend = segment[i + 1] === ">";
      const afterIndex = isAppend ? i + 2 : i + 1;
      const rest = segment.slice(afterIndex).trimStart();
      // Ignore fd duplication like `2>&1`, `>&2`, `1>&2`, `>&-`
      if (rest.startsWith("&")) {
        i = afterIndex;
        continue;
      }
      // Ignore `/dev/null` redirections
      if (/^\/dev\/null(?:\s|$|[|;&)])/u.test(rest)) {
        i = afterIndex;
        continue;
      }
      if (rest.length > 0) {
        return true;
      }
    }
  }
  return false;
}

function tokenizeShellSegment(segment: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function stripLeadingEnvAndWrappers(segment: string): string {
  let cleaned = segment.trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const next = cleaned
      .replace(LEADING_ENV_ASSIGNMENTS_RE, "")
      .trim()
      .replace(LEADING_WRAPPER_RE, "")
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned;
}

const NON_EXECUTING_DISCOVERY_FLAGS = new Set([
  "--help",
  "-h",
  "--version",
  "-V",
  "--list",
  "--list-tests",
  "--listTests",
  "--list-files",
  "--listFiles",
  "--collect-only",
  "--co",
  "--dry-run",
  "--no-run",
  "--show-config",
  "--showConfig",
  "--print-config",
  "--explain",
  "-list",
  "--skip-tests",
  "--no-test",
]);

const NON_EXECUTING_DISCOVERY_FLAG_PREFIXES = [
  "--list=",
  "--list-tests=",
  "--listTests=",
  "--collect-only=",
  "--dry-run=",
  "--no-run=",
];

const FILTER_FLAGS_WITH_VALUES = new Set([
  "-g",
  "--grep",
  "--grep-invert",
  "-t",
  "-k",
  "-m",
  "--testNamePattern",
  "--test-name-pattern",
  "--testPathPattern",
  "--test-path-pattern",
  "--filter",
  "-F",
  "--project",
  "--markers",
  "-c",
  "--config",
]);

function isNonExecutingDiscoveryOrHelpCommand(primaryStage: string): boolean {
  const trimmed = primaryStage.trim();
  if (trimmed.length === 0) return false;
  if (/^!(?:\s|$)/u.test(trimmed)) {
    return true;
  }
  const tokens = tokenizeShellSegment(trimmed);
  if (tokens.length === 0) return false;

  const isE2e = E2E_CMD_RE.test(trimmed);
  let skipNextValue = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }
    if (FILTER_FLAGS_WITH_VALUES.has(token)) {
      skipNextValue = true;
      continue;
    }
    if (
      NON_EXECUTING_DISCOVERY_FLAGS.has(token) ||
      NON_EXECUTING_DISCOVERY_FLAG_PREFIXES.some((prefix) =>
        token.startsWith(prefix),
      )
    ) {
      return true;
    }
    if (isE2e && (token === "--ui" || token === "--debug")) {
      return true;
    }
  }

  // Subcommand help / list forms (`playwright help`, `vitest list`, `pnpm help`, etc.)
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const cmd = tokens[i]!.toLowerCase();
    const sub = tokens[i + 1]!.toLowerCase();
    if (
      (cmd === "playwright" ||
        cmd === "vitest" ||
        cmd === "jest" ||
        cmd === "cypress" ||
        cmd === "pytest" ||
        cmd === "cargo" ||
        cmd === "pnpm" ||
        cmd === "npm" ||
        cmd === "yarn" ||
        cmd === "bun" ||
        cmd === "eslint" ||
        cmd === "tsc") &&
      (sub === "help" ||
        (sub === "list" && (cmd === "playwright" || cmd === "vitest")))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Determines whether a verification command runs at `targeted` or `full` scope
 * and extracts target details when targeted.
 */
export function detectVerificationScopeV1(
  command: string,
  check: CodingVerificationCheckKindV1,
): CodingVerificationScopeV1 {
  const normalized = stripLeadingEnvAndWrappers(
    splitTopLevelPipeStages(command)[0] ?? command,
  );
  const tokens = tokenizeShellSegment(normalized);

  // `vitest related ...` targets only changed-file dependents
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (/(?:^|\/)vitest$/iu.test(tokens[i]!) && tokens[i + 1] === "related") {
      return { kind: "targeted", target: "vitest related" };
    }
  }

  // 1. Explicit targeting / filter flags
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const next = tokens[i + 1];

    if (
      token === "-t" ||
      token === "-g" ||
      token === "-k" ||
      token === "-run" ||
      token === "-F" ||
      token === "-p" ||
      token === "-m" ||
      token === "--markers" ||
      token === "--grep" ||
      token === "--grep-invert" ||
      token === "--testNamePattern" ||
      token === "--test-name-pattern" ||
      token === "--testPathPattern" ||
      token === "--test-path-pattern" ||
      token === "--filter" ||
      token === "--package" ||
      token === "--spec" ||
      token === "--file" ||
      token === "--files" ||
      token === "--shard" ||
      token === "--changedSince" ||
      token === "--changedFilesWithAncestor" ||
      token === "--selectProjects" ||
      ((check === "e2e" || check === "tests") && token === "--project")
    ) {
      // `-p tsconfig.json` on tsc is project config, not a single-file filter
      if (
        token === "-p" &&
        check === "typecheck" &&
        next &&
        /tsconfig/iu.test(next)
      ) {
        continue;
      }
      return {
        kind: "targeted",
        target: next ? `${token} ${next}` : token,
      };
    }

    const eqMatch =
      /^(--(?:grep|grep-invert|testNamePattern|test-name-pattern|testPathPattern|test-path-pattern|filter|package|spec|file|files|shard|only-changed|onlyChanged|changed|changedSince|changedFilesWithAncestor|related|findRelatedTests|last-failed|only|only-failures|failed-first|selectProjects|markers)|-t|-g|-k|-run|-m)=(.+)$/u.exec(
        token,
      );
    if (eqMatch) {
      return {
        kind: "targeted",
        target: `${eqMatch[1]} ${eqMatch[2]}`,
      };
    }

    if (check === "e2e" || check === "tests") {
      const projectEqMatch = /^(--project)=(.+)$/u.exec(token);
      if (projectEqMatch) {
        return {
          kind: "targeted",
          target: `${projectEqMatch[1]} ${projectEqMatch[2]}`,
        };
      }
    }

    if (
      token === "--only" ||
      token === "--changed" ||
      token === "--related" ||
      token === "--findRelatedTests" ||
      token === "--last-failed" ||
      token === "--only-changed" ||
      token === "--onlyChanged" ||
      token === "--only-failures" ||
      token === "--failed-first" ||
      token === "--lf" ||
      token === "--ff" ||
      token === "--sw" ||
      token === "--stepwise" ||
      token === "--test-only"
    ) {
      return {
        kind: "targeted",
        target: token,
      };
    }
  }

  // 2. Explicit file-path arguments (e.g. `vitest run src/foo.test.ts`,
  //    `pytest tests/test_a.py::test_x`, `eslint src/a.ts`, `node --test dist/a.test.js`)
  //    and Playwright/E2E positional path or filename filters (e.g. `tests/e2e/foo.spec.ts`,
  //    `e2e/ai-lab`, `pnpm test:e2e -- ai-lab`).
  const fileTargets: string[] = [];
  let sawDoubleDash = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const prev = tokens[i - 1] ?? "";
    if (token === "--") {
      sawDoubleDash = true;
      continue;
    }
    if (
      isShellRedirectionToken(token) ||
      isBareShellRedirectionOperator(prev)
    ) {
      continue;
    }
    if (token.startsWith("-")) continue;
    // Skip flag values that are config/runner options rather than test/lint targets
    if (
      prev === "-p" ||
      prev === "--project" ||
      prev === "-c" ||
      prev === "--config" ||
      prev === "--tsconfig" ||
      prev === "--cwd" ||
      prev === "-C" ||
      prev === "--dir" ||
      (check === "e2e" && E2E_VALUE_FLAGS.has(prev))
    ) {
      continue;
    }
    if (FULL_DIRECTORY_TOKENS.has(token)) continue;
    if (FILE_PATH_TARGET_RE.test(token)) {
      fileTargets.push(token);
      continue;
    }
    if (check === "e2e") {
      const normalizedToken = token.toLowerCase();
      const isRunnerToken =
        !sawDoubleDash &&
        (E2E_RUNNER_TOKENS.has(normalizedToken) ||
          /^(?:test:e2e|e2e(?::[a-z0-9_-]+)?)$/iu.test(token) ||
          /(?:^|\/)(?:playwright|cypress)$/iu.test(token));
      if (!isRunnerToken) {
        fileTargets.push(token);
        continue;
      }
    }
    // `go test ./pkg/foo` targets a specific package (whereas `./...` is full)
    if (
      check === "tests" &&
      tokens[0] === "go" &&
      tokens[1] === "test" &&
      token.startsWith("./") &&
      !token.endsWith("/...")
    ) {
      fileTargets.push(token);
      continue;
    }
  }

  if (fileTargets.length > 0) {
    return {
      kind: "targeted",
      target: fileTargets.join(" "),
    };
  }

  // 3. `cargo test <test_name>` positional filter (when not `--workspace`/`--all`)
  if (
    check === "tests" &&
    tokens[0] === "cargo" &&
    tokens[1] === "test" &&
    !tokens.includes("--workspace") &&
    !tokens.includes("--all")
  ) {
    for (let i = 2; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token === "--") break;
      if (token.startsWith("-")) continue;
      const prev = tokens[i - 1] ?? "";
      if (prev === "--manifest-path" || prev === "--target-dir") continue;
      return {
        kind: "targeted",
        target: token,
      };
    }
  }

  return { kind: "full" };
}

function isPipefailEnableSegment(segment: string): boolean {
  const cleaned = stripLeadingEnvAndWrappers(segment);
  return /^(?:set\s+(?:-[A-Za-z]*o\s+pipefail|-[A-Za-z]*e[A-Za-z]*o\s+pipefail|-o\s+pipefail)|set\s+-euo\s+pipefail)\b/u.test(
    cleaned,
  );
}

function classifySingleShellSegment(
  rawSegment: string,
  meta?: {
    readonly leadingOperator?: ShellOperatorV1;
    readonly pipefailEnabled?: boolean;
    readonly segmentIndex?: number;
    readonly trailingOperator?: ShellOperatorV1;
  },
): readonly ClassifiedShellActionV1[] {
  const trimmed = rawSegment.trim();
  if (trimmed.length === 0) return [];

  const pipeStages = splitTopLevelPipeStages(trimmed);
  const primaryStage = stripLeadingEnvAndWrappers(pipeStages[0] ?? trimmed);
  const laterStageMutates = pipeStages.slice(1).some((stage) => {
    const cleaned = stripLeadingEnvAndWrappers(stage);
    return (
      hasFileWriteRedirection(stage) ||
      /^tee\s+(?!\/dev\/null\b)\S/iu.test(cleaned)
    );
  });
  const pipeMasked = pipeStages.length > 1 && meta?.pipefailEnabled !== true;
  const opMeta = {
    ...(meta?.leadingOperator ? { leadingOperator: meta.leadingOperator } : {}),
    ...(meta?.segmentIndex !== undefined
      ? { segmentIndex: meta.segmentIndex }
      : {}),
    ...(meta?.trailingOperator
      ? { trailingOperator: meta.trailingOperator }
      : {}),
  };

  // 1. Version / help / discovery / dry-run / negated probes never mutate or verify
  if (
    (VERSION_OR_HELP_PROBE_RE.test(primaryStage) ||
      isNonExecutingDiscoveryOrHelpCommand(primaryStage)) &&
    !hasFileWriteRedirection(trimmed) &&
    !laterStageMutates
  ) {
    return [{ command: trimmed, kind: "non_verification_probe", ...opMeta }];
  }

  // 2. Auto-fixers (e.g. `eslint --fix`, `prettier --write`) mutate workspace
  //    files (invalidating prior tests/typecheck) and then verify lint.
  if (AUTO_FIX_MUTATING_RE.test(primaryStage)) {
    return [
      { command: trimmed, kind: "edit", ...opMeta },
      {
        check: "lint",
        command: trimmed,
        kind: "verification",
        ...(pipeMasked ? { pipeMasked: true } : {}),
        scope: detectVerificationScopeV1(primaryStage, "lint"),
        ...opMeta,
      },
    ];
  }

  // 3. Token-aware git classification (handles global flags, `--`, quoted paths)
  const gitKind = classifyGitCommandV1(primaryStage);
  if (
    gitKind === "edit" ||
    hasFileWriteRedirection(trimmed) ||
    laterStageMutates ||
    MUTATING_COMMAND_RE.test(primaryStage) ||
    INLINE_SCRIPT_WRITE_RE.test(primaryStage)
  ) {
    return [{ command: trimmed, kind: "edit", ...opMeta }];
  }

  // 4. Non-verification shell probes (git status/diff/log, ls, cat, rg, echo, pwd, ...)
  if (
    gitKind === "non_verification_probe" ||
    NON_VERIFICATION_COMMAND_RE.test(primaryStage)
  ) {
    return [{ command: trimmed, kind: "non_verification_probe", ...opMeta }];
  }

  // 5. Verification commands mapped to check identity + scope
  if (E2E_CMD_RE.test(primaryStage)) {
    return [
      {
        check: "e2e",
        command: trimmed,
        kind: "verification",
        ...(pipeMasked ? { pipeMasked: true } : {}),
        scope: detectVerificationScopeV1(primaryStage, "e2e"),
        ...opMeta,
      },
    ];
  }
  if (TYPECHECK_CMD_RE.test(primaryStage)) {
    return [
      {
        check: "typecheck",
        command: trimmed,
        kind: "verification",
        ...(pipeMasked ? { pipeMasked: true } : {}),
        scope: detectVerificationScopeV1(primaryStage, "typecheck"),
        ...opMeta,
      },
    ];
  }
  if (LINT_CMD_RE.test(primaryStage)) {
    return [
      {
        check: "lint",
        command: trimmed,
        kind: "verification",
        ...(pipeMasked ? { pipeMasked: true } : {}),
        scope: detectVerificationScopeV1(primaryStage, "lint"),
        ...opMeta,
      },
    ];
  }
  if (TESTS_CMD_RE.test(primaryStage)) {
    return [
      {
        check: "tests",
        command: trimmed,
        kind: "verification",
        ...(pipeMasked ? { pipeMasked: true } : {}),
        scope: detectVerificationScopeV1(primaryStage, "tests"),
        ...opMeta,
      },
    ];
  }
  if (BUILD_CMD_RE.test(primaryStage)) {
    return [
      {
        check: "build",
        command: trimmed,
        kind: "verification",
        ...(pipeMasked ? { pipeMasked: true } : {}),
        scope: detectVerificationScopeV1(primaryStage, "build"),
        ...opMeta,
      },
    ];
  }
  if (CUSTOM_CHECK_CMD_RE.test(primaryStage)) {
    return [
      {
        check: "custom",
        command: trimmed,
        kind: "verification",
        ...(pipeMasked ? { pipeMasked: true } : {}),
        scope: detectVerificationScopeV1(primaryStage, "custom"),
        ...opMeta,
      },
    ];
  }

  return [{ command: trimmed, kind: "non_verification_probe", ...opMeta }];
}

/**
 * Classifies a shell command (including compound `&&`, `||`, `;`, `&`
 * pipelines) into an ordered list of edits, verification checks (with identity,
 * scope, and joining operators), and non-verification probes.
 */
export function classifyShellCommandV1(
  command: string,
): readonly ClassifiedShellActionV1[] {
  const unwrapped = unwrapSubshellAndShellC(command);
  const segments = splitShellCommandWithOperatorsV1(unwrapped);
  const actions: ClassifiedShellActionV1[] = [];
  let pipefailEnabled = false;
  segments.forEach((segment, index) => {
    if (isPipefailEnableSegment(segment.command)) {
      pipefailEnabled = true;
    }
    actions.push(
      ...classifySingleShellSegment(segment.command, {
        ...(segment.leadingOperator
          ? { leadingOperator: segment.leadingOperator }
          : {}),
        pipefailEnabled,
        segmentIndex: index,
        ...(segment.trailingOperator
          ? { trailingOperator: segment.trailingOperator }
          : {}),
      }),
    );
  });
  return actions;
}

function unwrapSubshellAndShellC(raw: string): string {
  let current = raw.trim();
  for (let depth = 0; depth < 2; depth += 1) {
    // Strip single-level wrapping subshell `( ... )` when parentheses balance around the full command.
    if (current.startsWith("(") && current.endsWith(")")) {
      let balance = 0;
      let wrapsWhole = true;
      for (let i = 0; i < current.length; i += 1) {
        const ch = current[i]!;
        if (ch === "(") balance += 1;
        else if (ch === ")") balance -= 1;
        if (balance === 0 && i < current.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
      if (wrapsWhole && balance === 0) {
        current = current.slice(1, -1).trim();
        continue;
      }
    }
    // Unwrap `sh -c "..."` / `bash -c '...'` / `zsh -c "..."` only when a single
    // balanced quoted string spans the entire `-c` payload (never chained commands).
    const shellCMatch =
      /^(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh)\s+-[a-zA-Z]*c\s+([\s\S]+)$/u.exec(
        current,
      );
    if (shellCMatch) {
      const arg = shellCMatch[1]!.trim();
      const quote = arg[0];
      if ((quote === '"' || quote === "'") && arg.length >= 2) {
        let closingIndex = -1;
        for (let i = 1; i < arg.length; i += 1) {
          const ch = arg[i];
          if (quote === '"' && ch === "\\") {
            i += 1;
            continue;
          }
          if (ch === quote) {
            closingIndex = i;
            break;
          }
        }
        if (closingIndex === arg.length - 1) {
          current = arg.slice(1, -1).trim();
          continue;
        }
      }
    }
    break;
  }
  return current;
}

export function extractCommandFromToolArgsV1(
  argumentsValue?: Record<string, unknown>,
  argumentsJson?: string,
): string | undefined {
  const record = parseArgsRecord(argumentsValue, argumentsJson);
  if (!record) return undefined;
  const raw = record["command"] ?? record["cmd"];
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return undefined;
}

function parseArgsRecord(
  argumentsValue?: Record<string, unknown>,
  argumentsJson?: string,
): Record<string, unknown> | undefined {
  if (
    argumentsValue &&
    typeof argumentsValue === "object" &&
    !Array.isArray(argumentsValue)
  ) {
    return argumentsValue;
  }
  if (!argumentsJson) return undefined;
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON.
  }
  return undefined;
}

function detectCodeTestScope(
  args: Record<string, unknown> | undefined,
  command: string | undefined,
  check: CodingVerificationCheckKindV1 = "tests",
): CodingVerificationScopeV1 {
  if (command) {
    const detected = detectVerificationScopeV1(command, check);
    if (detected.kind === "targeted") return detected;
  }
  if (!args) return { kind: "full" };
  for (const key of [
    "file",
    "path",
    "testFile",
    "pattern",
    "filter",
    "grep",
    "testNamePattern",
    "target",
    "query",
  ] as const) {
    const raw = args[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (
      key === "query" &&
      (trimmed.toLowerCase() === "all" ||
        trimmed === "*" ||
        trimmed.toLowerCase() === "full")
    ) {
      continue;
    }
    return { kind: "targeted", target: trimmed };
  }
  return { kind: "full" };
}

function detectDiagnosticsScope(
  args: Record<string, unknown> | undefined,
): CodingVerificationScopeV1 {
  if (!args) return { kind: "full" };
  const path = args["path"];
  if (typeof path === "string" && path.trim().length > 0) {
    return { kind: "targeted", target: path.trim() };
  }
  const files = args["files"];
  if (Array.isArray(files)) {
    const valid = files
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (valid.length > 0) {
      return { kind: "targeted", target: valid.join(" ") };
    }
  }
  return { kind: "full" };
}

/**
 * Classifies any coding tool call into edit, verification check (with identity
 * and scope), shell compound sequence, non-verification probe, or other.
 */
export function classifyCodingToolCallV1(input: {
  readonly argumentsJson?: string;
  readonly argumentsValue?: Record<string, unknown>;
  readonly toolName: string;
}): ClassifiedCodingToolCallV1 {
  const toolName = input.toolName;
  if (CODING_WRITE_TOOL_RE.test(toolName)) {
    return { kind: "edit", toolName };
  }

  const args = parseArgsRecord(input.argumentsValue, input.argumentsJson);
  const command = extractCommandFromToolArgsV1(args, undefined);

  // code.test accepts an arbitrary command. Only an omitted command
  // means the workspace's default test script. Explicit commands need the
  // same check identity, scope and operator analysis as code.run.
  if (toolName === "code.test" && !command) {
    return {
      check: "tests",
      kind: "verification",
      scope: detectCodeTestScope(args, undefined),
      toolName,
    };
  }

  if (toolName === "code.diagnostics") {
    return {
      check: "diagnostics",
      kind: "verification",
      scope: detectDiagnosticsScope(args),
      toolName,
    };
  }

  if (BUILD_TOOL_RE.test(toolName)) {
    return {
      check: "build",
      ...(command ? { command } : {}),
      kind: "verification",
      scope: command
        ? detectVerificationScopeV1(command, "build")
        : { kind: "full" },
      toolName,
    };
  }

  if (SHELL_TOOL_RE.test(toolName) || toolName === "code.test") {
    if (!command) {
      return { kind: "non_verification_probe", toolName };
    }
    const actions = classifyShellCommandV1(command).map((action) => {
      if (
        toolName !== "code.test" ||
        action.kind !== "verification" ||
        action.scope.kind === "targeted"
      )
        return action;
      return {
        ...action,
        scope: detectCodeTestScope(args, action.command, action.check),
      };
    });
    if (actions.length === 0) {
      return { command, kind: "non_verification_probe", toolName };
    }
    const significant = actions.filter(
      (action) => action.kind !== "non_verification_probe",
    );
    if (significant.length === 0) {
      return { command, kind: "non_verification_probe", toolName };
    }
    if (significant.length === 1) {
      const only = significant[0]!;
      if (only.kind === "edit") {
        return {
          command,
          kind: "edit",
          mutatedViaShell: true,
          toolName,
        };
      }
      if (only.kind === "verification") {
        const ambiguity = findShellVerificationAmbiguity(actions, only);
        if (!ambiguity && !only.pipeMasked) {
          return {
            check: only.check,
            command,
            kind: "verification",
            scope: only.scope,
            toolName,
          };
        }
      }
    }
    return {
      actions: significant,
      command,
      kind: "shell_compound",
      toolName,
    };
  }

  return { kind: "other", toolName };
}

function findShellVerificationAmbiguity(
  allActions: readonly ClassifiedShellActionV1[],
  targetAction: Extract<
    ClassifiedShellActionV1,
    { readonly kind: "verification" }
  >,
):
  { readonly operator?: ShellOperatorV1; readonly reason: string } | undefined {
  if (targetAction.pipeMasked) {
    return {
      reason:
        "Verification output was piped without `set -o pipefail`, so exit status cannot be established.",
    };
  }
  const idx =
    targetAction.segmentIndex !== undefined
      ? allActions.findIndex(
          (a) => a.segmentIndex === targetAction.segmentIndex,
        )
      : allActions.indexOf(targetAction);
  if (idx < 0) return undefined;

  if (
    targetAction.leadingOperator === "||" ||
    targetAction.trailingOperator === "||"
  ) {
    return {
      operator: "||",
      reason:
        "Command uses `||`, so individual check execution and exit status cannot be established.",
    };
  }
  if (
    targetAction.leadingOperator === "&" ||
    targetAction.trailingOperator === "&"
  ) {
    return {
      operator: "&",
      reason:
        "Command backgrounds a step with `&`, so execution and exit status cannot be established.",
    };
  }
  if (
    targetAction.trailingOperator === ";" ||
    targetAction.trailingOperator === "\n"
  ) {
    return {
      operator: targetAction.trailingOperator,
      reason:
        "Command chains further steps with `;` or newline after this check, which can mask a failing exit status.",
    };
  }

  // Check if a preceding `;` / `\n` / `&` separated another significant action or `||`
  for (let i = idx - 1; i >= 0; i -= 1) {
    const prev = allActions[i]!;
    if (prev.trailingOperator === "||") {
      return {
        operator: "||",
        reason:
          "Preceding `||` operator makes execution of this check conditional.",
      };
    }
    if (
      prev.trailingOperator === ";" ||
      prev.trailingOperator === "\n" ||
      prev.trailingOperator === "&"
    ) {
      // Allow `cd dir; pnpm test` when every earlier segment was a probe/edit,
      // not another verification or `||`.
      const hasEarlierVerifyOrOr = allActions
        .slice(0, i + 1)
        .some(
          (earlier) =>
            earlier.kind === "verification" ||
            earlier.leadingOperator === "||" ||
            earlier.trailingOperator === "||",
        );
      if (hasEarlierVerifyOrOr) {
        return {
          operator: prev.trailingOperator,
          reason:
            "Compound `;` / newline sequence mixes multiple checks without fail-fast `&&` guarantees.",
        };
      }
      break;
    }
  }

  // Check if any downstream operator in the same `;`/`\n` list can swallow failure (`||`, `;`, `\n`, `&`)
  for (let i = idx; i < allActions.length; i += 1) {
    const next = allActions[i]!;
    if (
      next.trailingOperator === "||" ||
      next.trailingOperator === ";" ||
      next.trailingOperator === "\n" ||
      next.trailingOperator === "&"
    ) {
      return {
        operator: next.trailingOperator,
        reason: `Trailing \`${next.trailingOperator === "\n" ? ";" : next.trailingOperator}\` operator can mask a failing check exit status.`,
      };
    }
  }

  return undefined;
}

/**
 * A passing test's line ("✔ rejects TypeError with exit code 1"), a suite
 * heading ("▶ failure cases") or a TAP "ok 3 - name" line. The words come from
 * whoever named the test, so they say nothing about the outcome.
 */
const PASSING_TEST_LINE_RE = /^([ \t]*(?:[✔✓√▶]|ok[ \t]+\d+))[ \t][^\n]*$/gmu;

/** The output with the names of passing tests taken out, markers left in. */
function withoutPassingTestNames(output: string): string {
  return output.replace(PASSING_TEST_LINE_RE, "$1");
}

/**
 * Parses structured execution evidence (exit code, test counts, discovery/help
 * markers, zero-test and skipped-only runs) from a verification tool output.
 */
export function parseVerificationExecutionEvidenceV1(input: {
  readonly check?: CodingVerificationCheckKindV1;
  readonly command?: string;
  readonly output?: string;
  readonly status: "error" | "success";
  readonly toolName: string;
}): VerificationExecutionEvidenceV1 {
  const text = withoutPassingTestNames(input.output ?? "").trim();
  const exitMatch =
    /(?:^|\b)(?:exit code[:= ]+|command exited with code |exited with code )(\d+)\b/im.exec(
      text,
    );
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1]!, 10) : undefined;

  const cargoMatches = [
    ...text.matchAll(
      /test\s+result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed(?:;\s*(\d+)\s+ignored)?/giu,
    ),
  ];
  // Node marks its totals "ℹ" in its normal report and "#" in TAP.
  const nodeTotalMatches = [...text.matchAll(/^(?:#|ℹ)\s*tests\s+(\d+)\b/gimu)];
  const nodePassMatches = [...text.matchAll(/^(?:#|ℹ)\s*pass\s+(\d+)\b/gimu)];
  const nodeFailMatches = [...text.matchAll(/^(?:#|ℹ)\s*fail\s+(\d+)\b/gimu)];
  const nodeSkipMatches = [
    ...text.matchAll(/^(?:#|ℹ)\s*skipped\s+(\d+)\b/gimu),
  ];
  const testsLinePassMatches = [
    ...text.matchAll(/\bTests?\s+(\d+)\s+passed\b/giu),
  ];
  const genericPassMatches = [...text.matchAll(/\b(\d+)\s+passed\b/giu)];
  const genericFailMatches = [
    ...text.matchAll(
      /\b(?:Tests?\s+(\d+)\s+failed|Failed Tests\s+(\d+)|(\d+)\s+failed)\b/giu,
    ),
  ];
  const genericSkipMatches = [...text.matchAll(/\b(\d+)\s+skipped\b/giu)];
  const collectedMatch = /\bcollected\s+(\d+)\s+items?\b/iu.exec(text);
  const totalTestsMatch = /\bTotal:\s*(\d+)\s+tests?\b/iu.exec(text);
  const ranTestsMatch = /\bRan\s+(\d+)\s+tests?\b/iu.exec(text);

  const sumGroup = (
    matches: readonly RegExpMatchArray[],
    groupIdx = 1,
  ): number | undefined => {
    if (matches.length === 0) return undefined;
    let total = 0;
    for (const m of matches) {
      total += Number.parseInt(m[groupIdx]!, 10);
    }
    return total;
  };
  const sumFirstPresent = (
    matches: readonly RegExpMatchArray[],
  ): number | undefined => {
    if (matches.length === 0) return undefined;
    let total = 0;
    for (const m of matches) {
      total += Number.parseInt(m[1] ?? m[2] ?? m[3]!, 10);
    }
    return total;
  };

  const cargoIgnored = cargoMatches
    .map((m) => (m[3] ? Number.parseInt(m[3], 10) : 0))
    .reduce((a, b) => a + b, 0);
  const passedCount =
    cargoMatches.length > 0
      ? sumGroup(cargoMatches, 1)
      : nodePassMatches.length > 0
        ? sumGroup(nodePassMatches, 1)
        : testsLinePassMatches.length > 0
          ? sumGroup(testsLinePassMatches, 1)
          : sumGroup(genericPassMatches, 1);
  const failedCount =
    cargoMatches.length > 0
      ? sumGroup(cargoMatches, 2)
      : nodeFailMatches.length > 0
        ? sumGroup(nodeFailMatches, 1)
        : sumFirstPresent(genericFailMatches);
  const skippedCount =
    cargoMatches.length > 0 && cargoMatches.some((m) => m[3] !== undefined)
      ? cargoIgnored
      : nodeSkipMatches.length > 0
        ? sumGroup(nodeSkipMatches, 1)
        : sumGroup(genericSkipMatches, 1);

  const summedCount =
    passedCount !== undefined ||
    failedCount !== undefined ||
    skippedCount !== undefined
      ? (passedCount ?? 0) + (failedCount ?? 0) + (skippedCount ?? 0)
      : undefined;
  const totalCount =
    nodeTotalMatches.length > 0
      ? sumGroup(nodeTotalMatches, 1)
      : totalTestsMatch
        ? Number.parseInt(totalTestsMatch[1]!, 10)
        : ranTestsMatch
          ? Number.parseInt(ranTestsMatch[1]!, 10)
          : collectedMatch
            ? Number.parseInt(collectedMatch[1]!, 10)
            : summedCount;

  const discoveryOrHelpOutputDetected =
    /^\s*Listing tests:/im.test(text) ||
    (/^\s*Usage:\s+/im.test(text) && /(?:\[options\]|Options:)/iu.test(text)) ||
    (/\bTotal:\s*\d+\s+tests?\s+in\s+\d+\s+files?\b/iu.test(text) &&
      passedCount === undefined &&
      failedCount === undefined) ||
    (/^\s*collected\s+\d+\s+items?\b/im.test(text) &&
      passedCount === undefined &&
      failedCount === undefined);

  const zeroTestsDetected =
    (passedCount === 0 && (failedCount === undefined || failedCount === 0)) ||
    totalCount === 0 ||
    /\b(?:0\s+tests?\s+(?:ran|passed|executed|found)|no\s+tests?\s+(?:found|matched|to\s+run|were\s+run)|no\s+test\s+files?\s+found|collected\s+0\s+items|ran\s+0\s+tests|running\s+0\s+tests)\b|\[no\s+test\s+files\]|#\s*tests\s+0\b/iu.test(
      text,
    ) ||
    /test\s+result:\s*ok\.\s*0\s+passed;\s*0\s+failed/iu.test(text);

  const skippedOnlyDetected =
    (skippedCount !== undefined &&
      skippedCount > 0 &&
      (passedCount === undefined || passedCount === 0) &&
      (failedCount === undefined || failedCount === 0)) ||
    /\b(?:verification|tests?)\s+skipped\b/iu.test(text) ||
    /\ball\s+\d+\s+tests?\s+skipped\b/iu.test(text);

  const isTestLike =
    input.check === "tests" ||
    input.check === "e2e" ||
    input.toolName === "code.test";
  const emptyTestOutput =
    isTestLike && input.output !== undefined && text.length === 0;
  const nonExecutingCmd = input.command
    ? isNonExecutingDiscoveryOrHelpCommand(
        stripLeadingEnvAndWrappers(
          splitTopLevelPipeStages(input.command)[0] ?? input.command,
        ),
      )
    : false;

  const executionEstablished =
    input.status === "success" &&
    !nonExecutingCmd &&
    !discoveryOrHelpOutputDetected &&
    !zeroTestsDetected &&
    !skippedOnlyDetected &&
    !emptyTestOutput &&
    (exitCode === undefined || exitCode === 0);

  return {
    discoveryOrHelpOutputDetected,
    executionEstablished,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(failedCount !== undefined ? { failedCount } : {}),
    ...(passedCount !== undefined ? { passedCount } : {}),
    ...(skippedCount !== undefined ? { skippedCount } : {}),
    skippedOnlyDetected,
    ...(totalCount !== undefined ? { totalCount } : {}),
    zeroTestsDetected,
  };
}

/**
 * Evaluates whether a verification tool result passed or failed based on tool
 * status and output text.
 */
export function evaluateVerificationOutputV1(
  toolName: string,
  status: "error" | "success",
  output: string | undefined,
  options?: {
    readonly check?: CodingVerificationCheckKindV1;
    readonly command?: string;
  },
): {
  readonly evidence?: VerificationExecutionEvidenceV1;
  readonly failureReason?: string;
  readonly passed: boolean;
} {
  const text = withoutPassingTestNames(output ?? "").trim();
  const evidence = parseVerificationExecutionEvidenceV1({
    ...(options?.check ? { check: options.check } : {}),
    ...(options?.command ? { command: options.command } : {}),
    ...(output !== undefined ? { output } : {}),
    status,
    toolName,
  });

  if (status !== "success") {
    return {
      evidence,
      failureReason: extractFirstLine(text) || `${toolName} returned an error`,
      passed: false,
    };
  }

  if (VERIFICATION_OUTPUT_TIMEOUT_PREFIX_RE.test(text)) {
    return {
      evidence,
      failureReason: extractFirstLine(text) || `${toolName} timed out`,
      passed: false,
    };
  }

  if (toolName === "code.diagnostics") {
    if (/^No changed files to diagnose\b/im.test(text)) {
      return {
        evidence,
        failureReason: "code.diagnostics found no changed files to check",
        passed: false,
      };
    }
    if (VERIFICATION_OUTPUT_DIAGNOSTIC_ERROR_RE.test(text)) {
      return {
        evidence,
        failureReason:
          extractFirstLine(text) || "code.diagnostics reported errors",
        passed: false,
      };
    }
    return { evidence, passed: true };
  }

  if (evidence.discoveryOrHelpOutputDetected) {
    return {
      evidence,
      failureReason: `${toolName} printed discovery/help output without executing verification checks`,
      passed: false,
    };
  }

  if (evidence.zeroTestsDetected) {
    return {
      evidence,
      failureReason: `${toolName} ran 0 tests and does not establish verification`,
      passed: false,
    };
  }

  if (evidence.skippedOnlyDetected) {
    return {
      evidence,
      failureReason: `${toolName} only skipped tests without passing any executed test`,
      passed: false,
    };
  }

  if (
    (options?.check === "tests" ||
      options?.check === "e2e" ||
      toolName === "code.test") &&
    output !== undefined &&
    text.length === 0
  ) {
    return {
      evidence,
      failureReason: `${toolName} produced empty output without establishing test execution`,
      passed: false,
    };
  }

  if (VERIFICATION_OUTPUT_FAIL_PREFIX_RE.test(text)) {
    return {
      evidence,
      failureReason: extractFirstLine(text) || `${toolName} failed`,
      passed: false,
    };
  }

  const explicitlyPassed = VERIFICATION_OUTPUT_PASS_PREFIX_RE.test(text);
  if (explicitlyPassed) {
    // Even with an explicit pass header, a trailing non-zero exit code fails.
    if (/\bexit code[:= ]+[1-9]\d*\b/iu.test(text)) {
      return {
        evidence,
        failureReason:
          extractFirstLine(text) || `${toolName} exited with a non-zero status`,
        passed: false,
      };
    }
    return { evidence, passed: true };
  }

  if (
    VERIFICATION_OUTPUT_FAIL_CASE_SENSITIVE_RE.test(text) ||
    VERIFICATION_OUTPUT_FAIL_RE.test(text) ||
    VERIFICATION_OUTPUT_ASSERTION_FAIL_RE.test(text)
  ) {
    return {
      evidence,
      failureReason: extractFirstLine(text) || `${toolName} reported failures`,
      passed: false,
    };
  }

  return { evidence, passed: true };
}

function normalizeScopeTarget(target: string | undefined): string {
  return (target ?? "").trim().replace(/\s+/gu, " ").toLowerCase();
}

function scopeCovers(
  passScope: CodingVerificationScopeV1,
  requiredScope: CodingVerificationScopeV1,
): boolean {
  if (passScope.kind === "full") return true;
  if (requiredScope.kind === "full") return false;
  const passTarget = normalizeScopeTarget(passScope.target);
  const reqTarget = normalizeScopeTarget(requiredScope.target);
  return passTarget.length > 0 && passTarget === reqTarget;
}

function failureKey(
  check: CodingVerificationCheckKindV1,
  scope: CodingVerificationScopeV1,
): string {
  return scope.kind === "full"
    ? `${check}:full`
    : `${check}:targeted:${normalizeScopeTarget(scope.target)}`;
}

function omitVerifiedFingerprint(
  state: CodingVerificationReducerStateV1,
): CodingVerificationReducerStateV1 {
  const next = { ...state };
  delete (next as { lastVerifiedContentFingerprint?: string })
    .lastVerifiedContentFingerprint;
  return next;
}

function applyEditRevision(
  state: CodingVerificationReducerStateV1,
  sequence: number,
  toolName: string,
  timestampMs: number | undefined,
): CodingVerificationReducerStateV1 {
  const rest = omitVerifiedFingerprint(state);
  return {
    ...rest,
    ambiguousChecksAtCurrentRevision: [],
    latestEditSequence: sequence,
    ...(timestampMs !== undefined
      ? { latestEditTimestampMs: timestampMs }
      : {}),
    latestEditToolName: toolName,
    // Every edit advances workspace revision and invalidates prior passes.
    passesAtCurrentRevision: [],
    sequence,
    successfulEditCount: state.successfulEditCount + 1,
    workspaceRevision: state.workspaceRevision + 1,
  };
}

function recordAmbiguousCheckOutcome(
  state: CodingVerificationReducerStateV1,
  entry: AmbiguousVerificationCheckV1,
): CodingVerificationReducerStateV1 {
  const existing = state.ambiguousChecksAtCurrentRevision ?? [];
  const key = failureKey(entry.check, entry.scope);
  const filtered = existing.filter(
    (item) => failureKey(item.check, item.scope) !== key,
  );
  return {
    ...state,
    ambiguousChecksAtCurrentRevision: [...filtered, entry],
    sequence: entry.sequence,
  };
}

function applyVerificationCheckOutcome(
  state: CodingVerificationReducerStateV1,
  input: {
    readonly check: CodingVerificationCheckKindV1;
    readonly command?: string;
    readonly contentFingerprint?: string;
    readonly evidence?: VerificationExecutionEvidenceV1;
    readonly failureReason?: string;
    readonly passed: boolean;
    readonly scope: CodingVerificationScopeV1;
    readonly sequence: number;
    readonly timestampMs?: number;
    readonly toolName: string;
  },
): CodingVerificationReducerStateV1 {
  const revision = state.workspaceRevision;
  if (input.passed) {
    const passRecord: VerificationCheckPassV1 = {
      check: input.check,
      ...(input.command ? { command: input.command } : {}),
      ...(input.contentFingerprint
        ? { contentFingerprint: input.contentFingerprint }
        : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}),
      revision,
      scope: input.scope,
      sequence: input.sequence,
      ...(input.timestampMs !== undefined
        ? { timestampMs: input.timestampMs }
        : {}),
      toolName: input.toolName,
    };

    // A passing check clears ONLY failures and ambiguous checks of the same
    // check identity whose scope is covered by this pass.
    const remainingFailures = state.unresolvedFailures.filter((failure) => {
      if (failure.check !== input.check) return true;
      return !scopeCovers(input.scope, failure.scope);
    });
    const remainingAmbiguous = (
      state.ambiguousChecksAtCurrentRevision ?? []
    ).filter((item) => {
      if (item.check !== input.check) return true;
      return !scopeCovers(input.scope, item.scope);
    });

    const filteredPasses = state.passesAtCurrentRevision.filter((existing) => {
      // Never retain a pass captured against a different or missing content
      // fingerprint when the incoming pass carries a fingerprint.
      if (
        input.contentFingerprint !== undefined &&
        existing.contentFingerprint !== input.contentFingerprint
      ) {
        return false;
      }
      if (existing.check !== input.check) return true;
      // Keep an existing full pass if a subsequent targeted pass runs at same revision.
      if (existing.scope.kind === "full" && input.scope.kind === "targeted") {
        return true;
      }
      if (
        existing.scope.kind === "targeted" &&
        input.scope.kind === "targeted" &&
        normalizeScopeTarget(existing.scope.target) !==
          normalizeScopeTarget(input.scope.target)
      ) {
        return true;
      }
      return false;
    });
    const nextPasses = [...filteredPasses, passRecord];
    const nextLatestPassByCheck = {
      ...state.latestPassByCheck,
      [input.check]: passRecord,
    };
    const stillFailing = remainingFailures.length > 0;
    const latestRemainingReason = remainingFailures.at(-1)?.reason;

    return {
      ...state,
      ambiguousChecksAtCurrentRevision: remainingAmbiguous,
      ...(stillFailing && latestRemainingReason
        ? { lastFailedVerificationReason: latestRemainingReason }
        : { lastFailedVerificationReason: undefined }),
      latestPassByCheck: nextLatestPassByCheck,
      latestVerificationSequence: input.sequence,
      latestVerificationStatus: "passed",
      ...(input.timestampMs !== undefined
        ? { latestVerificationTimestampMs: input.timestampMs }
        : {}),
      latestVerificationToolName: input.toolName,
      passesAtCurrentRevision: nextPasses,
      sequence: input.sequence,
      unresolvedFailures: remainingFailures,
    };
  }

  const reason = input.failureReason || `${input.toolName} failed`;
  const failureRecord: VerificationCheckFailureV1 = {
    check: input.check,
    ...(input.command ? { command: input.command } : {}),
    ...(input.contentFingerprint
      ? { contentFingerprint: input.contentFingerprint }
      : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
    reason,
    revision,
    scope: input.scope,
    sequence: input.sequence,
    ...(input.timestampMs !== undefined
      ? { timestampMs: input.timestampMs }
      : {}),
    toolName: input.toolName,
  };
  const key = failureKey(input.check, input.scope);
  const nextFailures = [
    ...state.unresolvedFailures.filter(
      (existing) => failureKey(existing.check, existing.scope) !== key,
    ),
    failureRecord,
  ];
  // A failure invalidates any matching or broader pass of the same check at this revision.
  const nextPasses = state.passesAtCurrentRevision.filter((existing) => {
    if (existing.check !== input.check) return true;
    if (input.scope.kind === "full") return false;
    return !scopeCovers(existing.scope, input.scope);
  });

  return {
    ...state,
    lastFailedVerificationReason: reason,
    latestVerificationSequence: input.sequence,
    latestVerificationStatus: "failed",
    ...(input.timestampMs !== undefined
      ? { latestVerificationTimestampMs: input.timestampMs }
      : {}),
    latestVerificationToolName: input.toolName,
    passesAtCurrentRevision: nextPasses,
    sequence: input.sequence,
    unresolvedFailures: nextFailures,
  };
}

function inferFailingCheckFromOutput(
  checks: readonly {
    readonly check: CodingVerificationCheckKindV1;
    readonly command: string;
    readonly scope: CodingVerificationScopeV1;
  }[],
  output: string | undefined,
): {
  readonly ambiguousFailure?: boolean;
  readonly check: CodingVerificationCheckKindV1;
  readonly command: string;
  readonly scope: CodingVerificationScopeV1;
} {
  const text = output ?? "";
  if (/\berror TS\d+\b/u.test(text)) {
    const match = checks.find((entry) => entry.check === "typecheck");
    if (match) return match;
  }
  if (/\b(?:eslint|prettier|ruff|flake8|pylint|clippy)\b/iu.test(text)) {
    const match = checks.find((entry) => entry.check === "lint");
    if (match) return match;
  }
  if (
    /\b(?:FAIL\s+\S|Failed Tests|Tests?\s+[1-9]\d*\s+failed|AssertionError)\b/u.test(
      text,
    )
  ) {
    const match = checks.find(
      (entry) => entry.check === "tests" || entry.check === "e2e",
    );
    if (match) return match;
  }
  if (checks.length > 1) {
    return {
      ambiguousFailure: true,
      check: "custom",
      command: `unknown_compound_check: ${checks.map((c) => c.command).join(" && ")}`,
      scope: { kind: "full" },
    };
  }
  return checks[0]!;
}

/**
 * Pure state transition for a single tool execution result.
 */
export function reduceCodingVerificationToolEventV1(
  state: CodingVerificationReducerStateV1,
  event: CodingVerificationToolEventInputV1,
): CodingVerificationReducerStateV1 {
  const nextSequence = state.sequence + 1;
  // Pre-execution schema/JSON rejections never execute in the workspace and
  // must not poison verification state with an unclearable `custom` failure.
  if (
    event.status === "error" &&
    isPreExecutionInvalidToolArgsOutput(event.output)
  ) {
    return { ...state, sequence: nextSequence };
  }
  // Reconcile content fingerprint when provided by the host runtime:
  // a changed fingerprint always invalidates prior passes (catches external
  // edits, hooks, branch switches and untracked input mutations).
  let currentState = state;
  const incomingFp = event.contentFingerprint;
  const previousFp =
    currentState.lastObservedContentFingerprint ??
    currentState.lastVerifiedContentFingerprint;
  const fingerprintChanged =
    incomingFp !== undefined &&
    previousFp !== undefined &&
    incomingFp !== previousFp;
  const fingerprintProvesNoOp =
    incomingFp !== undefined &&
    previousFp !== undefined &&
    incomingFp === previousFp;
  if (fingerprintChanged) {
    currentState = {
      ...applyEditRevision(
        currentState,
        nextSequence,
        event.toolName,
        event.timestampMs,
      ),
      lastObservedContentFingerprint: incomingFp,
    };
  } else if (incomingFp !== undefined) {
    currentState = {
      ...currentState,
      lastObservedContentFingerprint: incomingFp,
    };
  }

  // Structured verification (`code.verify`) trusts ONLY main-owned structured
  // gate events, never free-form stdout text. Every passing check is bound to
  // its exact workspace content fingerprint so passes from different snapshots
  // can never combine across separate calls or between gates in a batch.
  if (event.toolName === "code.verify") {
    const structured = event.structuredEvents;
    if (!structured || structured.length === 0) {
      return { ...currentState, sequence: nextSequence };
    }
    let nextState = currentState;
    let currentFp =
      currentState.lastObservedContentFingerprint ??
      currentState.lastVerifiedContentFingerprint;
    let lastPassedFp: string | undefined;
    let sawNonPassed = false;
    for (const gateEvent of structured) {
      const gateFpAfter = gateEvent.fingerprintAfter;
      const gateFpBefore = gateEvent.fingerprintBefore;
      const gateChangedDuringRun =
        gateFpBefore !== undefined &&
        gateFpAfter !== undefined &&
        gateFpBefore !== gateFpAfter;

      if (
        gateEvent.status === "passed" &&
        gateEvent.fingerprintStatus === "available" &&
        !gateChangedDuringRun &&
        gateEvent.exitCode === 0 &&
        !gateEvent.timeoutReason &&
        gateFpAfter
      ) {
        const mismatchWithObserved =
          currentFp !== undefined && gateFpAfter !== currentFp;
        const mismatchWithExistingPass = nextState.passesAtCurrentRevision.some(
          (existing) =>
            existing.revision === nextState.workspaceRevision &&
            existing.contentFingerprint !== gateFpAfter,
        );
        if (mismatchWithObserved || mismatchWithExistingPass) {
          nextState = {
            ...applyEditRevision(
              nextState,
              nextSequence,
              "code.verify",
              event.timestampMs,
            ),
            lastObservedContentFingerprint: gateFpAfter,
          };
        }
        nextState = applyVerificationCheckOutcome(nextState, {
          check: gateEvent.check,
          command: gateEvent.command,
          contentFingerprint: gateFpAfter,
          evidence: {
            discoveryOrHelpOutputDetected: false,
            executionEstablished: true,
            exitCode: 0,
            skippedOnlyDetected: false,
            zeroTestsDetected: false,
          },
          passed: true,
          scope: gateEvent.scope,
          sequence: nextSequence,
          timestampMs: event.timestampMs,
          toolName: "code.verify",
        });
        nextState = {
          ...nextState,
          lastObservedContentFingerprint: gateFpAfter,
        };
        currentFp = gateFpAfter;
        lastPassedFp = gateFpAfter;
      } else if (
        gateEvent.status === "skipped" &&
        gateEvent.reason === "already_passed_at_current_revision"
      ) {
        const reuseFp = gateFpAfter ?? incomingFp;
        if (
          reuseFp !== undefined &&
          currentFp !== undefined &&
          reuseFp !== currentFp
        ) {
          sawNonPassed = true;
          nextState = {
            ...applyEditRevision(
              nextState,
              nextSequence,
              "code.verify",
              event.timestampMs,
            ),
            lastObservedContentFingerprint: reuseFp,
          };
          currentFp = reuseFp;
          lastPassedFp = undefined;
          continue;
        }
        if (gateEvent.fingerprintStatus !== "available") {
          sawNonPassed = true;
          nextState = omitVerifiedFingerprint(nextState);
          lastPassedFp = undefined;
        }
        continue;
      } else if (
        gateEvent.status === "skipped" &&
        gateEvent.reason === "missing_script"
      ) {
        // Optional absent script remains benign unless another gate changed state.
        continue;
      } else if (gateEvent.status === "skipped") {
        sawNonPassed = true;
        nextState = omitVerifiedFingerprint(nextState);
      } else {
        sawNonPassed = true;
        const effectiveFp = gateFpAfter ?? incomingFp;
        if (
          effectiveFp !== undefined &&
          currentFp !== undefined &&
          effectiveFp !== currentFp
        ) {
          nextState = {
            ...applyEditRevision(
              nextState,
              nextSequence,
              "code.verify",
              event.timestampMs,
            ),
            lastObservedContentFingerprint: effectiveFp,
          };
          currentFp = effectiveFp;
        } else if (effectiveFp !== undefined) {
          nextState = {
            ...nextState,
            lastObservedContentFingerprint: effectiveFp,
          };
          currentFp = effectiveFp;
        }
        const failureReason =
          gateEvent.status === "failed"
            ? gateEvent.digest ||
              gateEvent.reason ||
              `${gateEvent.gate} failed (exit ${gateEvent.exitCode ?? "unknown"})`
            : gateChangedDuringRun
              ? "stale: workspace_changed_during_verification"
              : `${gateEvent.status}: ${gateEvent.reason ?? gateEvent.digest ?? `${gateEvent.gate} did not complete cleanly`}`;
        nextState = omitVerifiedFingerprint(
          applyVerificationCheckOutcome(nextState, {
            check: gateEvent.check,
            command: gateEvent.command,
            ...(effectiveFp ? { contentFingerprint: effectiveFp } : {}),
            evidence: {
              discoveryOrHelpOutputDetected: false,
              executionEstablished: false,
              ...(gateEvent.exitCode !== undefined
                ? { exitCode: gateEvent.exitCode }
                : {}),
              skippedOnlyDetected: false,
              zeroTestsDetected: false,
            },
            failureReason,
            passed: false,
            scope: gateEvent.scope,
            sequence: nextSequence,
            timestampMs: event.timestampMs,
            toolName: "code.verify",
          }),
        );
      }
    }
    if (sawNonPassed) {
      return omitVerifiedFingerprint(nextState);
    }
    if (lastPassedFp !== undefined) {
      const currentPasses = nextState.passesAtCurrentRevision.filter(
        (pass) => pass.revision === nextState.workspaceRevision,
      );
      const allBoundToSameFp =
        currentPasses.length > 0 &&
        currentPasses.every((pass) => pass.contentFingerprint === lastPassedFp);
      if (
        allBoundToSameFp &&
        (incomingFp === undefined || incomingFp === lastPassedFp)
      ) {
        return {
          ...nextState,
          lastObservedContentFingerprint: lastPassedFp,
          lastVerifiedContentFingerprint: lastPassedFp,
        };
      }
      return omitVerifiedFingerprint(nextState);
    }
    // Only skipped reuse/missing_script events: keep existing verified fingerprint
    // strictly if all current-revision passes share it and incoming fingerprint matches.
    const existingVerifiedFp = nextState.lastVerifiedContentFingerprint;
    if (
      existingVerifiedFp !== undefined &&
      incomingFp !== undefined &&
      incomingFp !== existingVerifiedFp
    ) {
      return omitVerifiedFingerprint({
        ...applyEditRevision(
          nextState,
          nextSequence,
          "code.verify",
          event.timestampMs,
        ),
        lastObservedContentFingerprint: incomingFp,
      });
    }
    return nextState;
  }

  const classification = classifyCodingToolCallV1({
    argumentsJson: event.argumentsJson,
    argumentsValue: event.argumentsValue,
    toolName: event.toolName,
  });

  if (classification.kind === "other") {
    return { ...currentState, sequence: nextSequence };
  }

  if (classification.kind === "edit") {
    // Non-shell edit tools only bump revision on success. Shell mutating
    // commands (and edit+exit compounds) conservatively bump revision even on
    // non-zero exit because partial writes may already have occurred — unless
    // the host content fingerprint proves no relevant input changed.
    if (!classification.mutatedViaShell && event.status !== "success") {
      return { ...currentState, sequence: nextSequence };
    }
    if (classification.mutatedViaShell && fingerprintProvesNoOp) {
      return { ...currentState, sequence: nextSequence };
    }
    if (fingerprintChanged) {
      return { ...currentState, sequence: nextSequence };
    }
    return applyEditRevision(
      currentState,
      nextSequence,
      event.toolName,
      event.timestampMs,
    );
  }

  if (classification.kind === "non_verification_probe") {
    // Special strictness for opaque `code.run` / `code.network_run` calls with
    // NO command argument: a failure/timeout still counts as a failed check,
    // while a success without a known check command NEVER counts as verification.
    if (
      SHELL_TOOL_RE.test(event.toolName) &&
      !classification.command &&
      !evaluateVerificationOutputV1(event.toolName, event.status, event.output)
        .passed
    ) {
      const outputEval = evaluateVerificationOutputV1(
        event.toolName,
        event.status,
        event.output,
      );
      return applyVerificationCheckOutcome(currentState, {
        check: "custom",
        ...(outputEval.failureReason
          ? { failureReason: outputEval.failureReason }
          : {}),
        passed: false,
        scope: { kind: "full" },
        sequence: nextSequence,
        timestampMs: event.timestampMs,
        toolName: event.toolName,
      });
    }
    // Timeouts on shell commands always count as failures (a hung command is never ignored).
    if (
      SHELL_TOOL_RE.test(event.toolName) &&
      VERIFICATION_OUTPUT_TIMEOUT_PREFIX_RE.test((event.output ?? "").trim())
    ) {
      const outputEval = evaluateVerificationOutputV1(
        event.toolName,
        event.status,
        event.output,
      );
      return applyVerificationCheckOutcome(currentState, {
        check: "custom",
        ...(classification.command ? { command: classification.command } : {}),
        ...(outputEval.failureReason
          ? { failureReason: outputEval.failureReason }
          : {}),
        passed: false,
        scope: { kind: "full" },
        sequence: nextSequence,
        timestampMs: event.timestampMs,
        toolName: event.toolName,
      });
    }
    return { ...currentState, sequence: nextSequence };
  }

  if (classification.kind === "verification") {
    const outputEval = evaluateVerificationOutputV1(
      event.toolName,
      event.status,
      event.output,
      {
        check: classification.check,
        ...(classification.command ? { command: classification.command } : {}),
      },
    );
    const updated = applyVerificationCheckOutcome(currentState, {
      check: classification.check,
      ...(classification.command ? { command: classification.command } : {}),
      ...(incomingFp !== undefined ? { contentFingerprint: incomingFp } : {}),
      ...(outputEval.evidence ? { evidence: outputEval.evidence } : {}),
      ...(outputEval.failureReason
        ? { failureReason: outputEval.failureReason }
        : {}),
      passed: outputEval.passed,
      scope: classification.scope,
      sequence: nextSequence,
      timestampMs: event.timestampMs,
      toolName: event.toolName,
    });
    if (outputEval.passed) {
      if (incomingFp !== undefined) {
        return {
          ...updated,
          lastObservedContentFingerprint: incomingFp,
          lastVerifiedContentFingerprint: incomingFp,
        };
      }
      return omitVerifiedFingerprint(updated);
    }
    return omitVerifiedFingerprint(updated);
  }

  // `shell_compound`: ordered sequence of edits and/or verification checks
  const allShellActions = classifyShellCommandV1(classification.command);
  const firstVerify = classification.actions.find(
    (
      action,
    ): action is Extract<
      ClassifiedShellActionV1,
      { readonly kind: "verification" }
    > => action.kind === "verification",
  );
  const outputEval = evaluateVerificationOutputV1(
    event.toolName,
    event.status,
    event.output,
    {
      ...(firstVerify ? { check: firstVerify.check } : {}),
      command: classification.command,
    },
  );
  let nextState: CodingVerificationReducerStateV1 = {
    ...currentState,
    sequence: nextSequence,
  };

  if (outputEval.passed) {
    let sawVerifyAfterLastEdit = false;
    let sawAmbiguityAfterVerify = false;
    for (const action of classification.actions) {
      if (action.kind === "edit") {
        sawVerifyAfterLastEdit = false;
        sawAmbiguityAfterVerify = false;
        nextState = applyEditRevision(
          nextState,
          nextSequence,
          event.toolName,
          event.timestampMs,
        );
      } else if (action.kind === "verification") {
        const ambiguity = findShellVerificationAmbiguity(
          allShellActions,
          action,
        );
        if (ambiguity) {
          sawAmbiguityAfterVerify = true;
          nextState = recordAmbiguousCheckOutcome(nextState, {
            check: action.check,
            command: action.command,
            ...(ambiguity.operator ? { operator: ambiguity.operator } : {}),
            reason: ambiguity.reason,
            revision: nextState.workspaceRevision,
            scope: action.scope,
            sequence: nextSequence,
            toolName: event.toolName,
          });
        } else {
          sawVerifyAfterLastEdit = true;
          nextState = applyVerificationCheckOutcome(nextState, {
            check: action.check,
            command: action.command,
            ...(incomingFp !== undefined
              ? { contentFingerprint: incomingFp }
              : {}),
            ...(outputEval.evidence ? { evidence: outputEval.evidence } : {}),
            passed: true,
            scope: action.scope,
            sequence: nextSequence,
            timestampMs: event.timestampMs,
            toolName: event.toolName,
          });
        }
      }
    }
    if (sawVerifyAfterLastEdit && !sawAmbiguityAfterVerify) {
      if (incomingFp !== undefined) {
        return {
          ...nextState,
          lastObservedContentFingerprint: incomingFp,
          lastVerifiedContentFingerprint: incomingFp,
        };
      }
      return omitVerifiedFingerprint(nextState);
    }
    return omitVerifiedFingerprint(nextState);
  }

  // Failing compound shell command: apply any leading mutations that occurred
  // before verification, record NO passing checks, and record the failed check.
  const verifyActions: {
    readonly check: CodingVerificationCheckKindV1;
    readonly command: string;
    readonly scope: CodingVerificationScopeV1;
  }[] = [];
  for (const action of classification.actions) {
    if (action.kind === "edit" && verifyActions.length === 0) {
      nextState = applyEditRevision(
        nextState,
        nextSequence,
        event.toolName,
        event.timestampMs,
      );
    } else if (action.kind === "verification") {
      verifyActions.push(action);
    }
  }
  if (verifyActions.length > 0) {
    const failing = inferFailingCheckFromOutput(verifyActions, event.output);
    const failureReason = failing.ambiguousFailure
      ? `unknown_compound_check: ${outputEval.failureReason ?? "compound command failed without clear attribution"}`
      : outputEval.failureReason;
    nextState = omitVerifiedFingerprint(
      applyVerificationCheckOutcome(nextState, {
        check: failing.check,
        command: failing.command,
        ...(incomingFp !== undefined ? { contentFingerprint: incomingFp } : {}),
        ...(outputEval.evidence ? { evidence: outputEval.evidence } : {}),
        ...(failureReason ? { failureReason } : {}),
        passed: false,
        scope: failing.scope,
        sequence: nextSequence,
        timestampMs: event.timestampMs,
        toolName: event.toolName,
      }),
    );
  }
  return nextState;
}

/**
 * Replays durable `ChatLoopEventV1` ledger events through the shared pure
 * verification reducer.
 */
export function reduceCodingVerificationLedgerEventsV1(
  events: readonly ChatLoopEventV1[],
  options?: {
    readonly initialState?: CodingVerificationReducerStateV1;
    readonly prompt?: string;
  },
): CodingVerificationReducerStateV1 {
  let state =
    options?.initialState ??
    createCodingVerificationStateV1(
      options?.prompt ? { prompt: options.prompt } : undefined,
    );
  const callsById = new Map<
    string,
    { readonly argumentsJson: string; readonly name: string }
  >();

  for (const event of events) {
    if (event.payload.kind === "round.response_recorded") {
      for (const block of event.payload.completion.content) {
        if (block.type === "tool_call") {
          callsById.set(block.id, {
            argumentsJson: block.argumentsJson,
            name: block.name,
          });
        }
      }
      continue;
    }
    if (
      event.payload.kind !== "tool.completed" &&
      event.payload.kind !== "tool.failed"
    ) {
      continue;
    }
    const timestampMs = Number.isFinite(Date.parse(event.occurredAt))
      ? Date.parse(event.occurredAt)
      : undefined;
    for (const block of event.payload.result.content) {
      if (block.type !== "tool_result") continue;
      const call = callsById.get(block.toolCallId);
      const status: "error" | "success" =
        event.payload.kind === "tool.completed" && block.status !== "error"
          ? "success"
          : "error";
      state = reduceCodingVerificationToolEventV1(state, {
        ...(call?.argumentsJson ? { argumentsJson: call.argumentsJson } : {}),
        output: block.content,
        status,
        ...(timestampMs !== undefined ? { timestampMs } : {}),
        toolName: block.name,
      });
    }
  }

  return state;
}

/**
 * Evaluates a verification reducer state against all invariants:
 * - Edits advance workspace revision and invalidate prior passes.
 * - No unresolved failures remain (a targeted pass cannot clear a full failure;
 *   passing one check cannot clear another failing check).
 * - Every requested check inferred from the prompt has a fresh pass of at least
 *   the required scope at the current workspace revision.
 * - At least one real verification check passed at the current workspace revision.
 */
export function evaluateCodingVerificationStateV1(
  state: CodingVerificationReducerStateV1,
  options?: { readonly prompt?: string },
): CodingVerificationEvaluationV1 {
  const inferred = options?.prompt
    ? inferRequiredVerificationChecksV1(options.prompt)
    : { requiredChecks: [], requiredFullChecks: [] };
  const requiredChecks = uniqueCheckKinds([
    ...state.requiredChecks,
    ...inferred.requiredChecks,
  ]);
  const requiredFullChecks = uniqueCheckKinds([
    ...state.requiredFullChecks,
    ...inferred.requiredFullChecks,
  ]);

  const hasSuccessfulEdit = state.successfulEditCount > 0;
  const unresolvedFailures = state.unresolvedFailures;
  const hasUnresolvedFailure = unresolvedFailures.length > 0;
  const passesAtCurrentRevisionRaw = state.passesAtCurrentRevision.filter(
    (pass) => pass.revision === state.workspaceRevision,
  );
  // Enforce snapshot homogeneity: never mix passes from different content
  // fingerprints (or un-fingerprinted passes with fingerprinted passes).
  const expectedPassFp = state.lastVerifiedContentFingerprint;
  const passesHaveAnyFp = passesAtCurrentRevisionRaw.some(
    (pass) => pass.contentFingerprint !== undefined,
  );
  const distinctPassFps = new Set(
    passesAtCurrentRevisionRaw.map((pass) => pass.contentFingerprint ?? ""),
  );
  const passesAreConsistent =
    expectedPassFp !== undefined
      ? passesAtCurrentRevisionRaw.every(
          (pass) => pass.contentFingerprint === expectedPassFp,
        )
      : !passesHaveAnyFp || distinctPassFps.size <= 1;
  const passesAtCurrentRevision = passesAreConsistent
    ? passesAtCurrentRevisionRaw
    : expectedPassFp !== undefined
      ? passesAtCurrentRevisionRaw.filter(
          (pass) => pass.contentFingerprint === expectedPassFp,
        )
      : [];
  const ambiguousChecksAtCurrentRevision = (
    state.ambiguousChecksAtCurrentRevision ?? []
  ).filter((item) => item.revision === state.workspaceRevision);

  const missingRequiredChecks: CodingVerificationCheckKindV1[] = [];
  for (const check of requiredChecks) {
    const needsFull =
      requiredFullChecks.includes(check) ||
      unresolvedFailures.some(
        (failure) => failure.check === check && failure.scope.kind === "full",
      );
    const hasUnresolvedForCheck = unresolvedFailures.some(
      (failure) => failure.check === check,
    );
    const hasFreshPass = passesAtCurrentRevision.some(
      (pass) =>
        pass.check === check && (!needsFull || pass.scope.kind === "full"),
    );
    if (!hasFreshPass || hasUnresolvedForCheck) {
      missingRequiredChecks.push(check);
    }
  }

  const hasPostEditVerification =
    hasSuccessfulEdit &&
    !hasUnresolvedFailure &&
    missingRequiredChecks.length === 0 &&
    ambiguousChecksAtCurrentRevision.length === 0 &&
    passesAtCurrentRevision.length > 0;

  const failureSummary = hasUnresolvedFailure
    ? unresolvedFailures
        .map((failure) => {
          const scopeLabel =
            failure.scope.kind === "targeted" && failure.scope.target
              ? `targeted: ${failure.scope.target}`
              : failure.scope.kind;
          return `${failure.check} (${scopeLabel}): ${failure.reason}`;
        })
        .join("; ")
    : undefined;

  const missingSummaryParts: string[] =
    missingRequiredChecks.length > 0
      ? missingRequiredChecks.map((check) => {
          const needsFull =
            requiredFullChecks.includes(check) ||
            unresolvedFailures.some(
              (failure) =>
                failure.check === check && failure.scope.kind === "full",
            );
          if (!needsFull) return check;
          const targetedPass = passesAtCurrentRevision.find(
            (pass) => pass.check === check && pass.scope.kind === "targeted",
          );
          if (targetedPass) {
            const targetNote = targetedPass.scope.target
              ? ` (${targetedPass.scope.target})`
              : "";
            return `${check} (full unfiltered suite required; only targeted run${targetNote} passed)`;
          }
          return `${check} (full suite required)`;
        })
      : [];
  for (const ambiguous of ambiguousChecksAtCurrentRevision) {
    if (!missingRequiredChecks.includes(ambiguous.check)) {
      missingSummaryParts.push(
        `${ambiguous.check} (ambiguous shell operator: re-run separately)`,
      );
    }
  }
  const missingSummary =
    missingSummaryParts.length > 0 ? missingSummaryParts.join(", ") : undefined;

  return {
    ambiguousChecksAtCurrentRevision,
    ...(failureSummary ? { failureSummary } : {}),
    hasPostEditVerification,
    hasSuccessfulEdit,
    hasUnresolvedFailure,
    missingRequiredChecks,
    ...(missingSummary ? { missingSummary } : {}),
    passedChecksAtCurrentRevision: passesAtCurrentRevision,
    requiredChecks,
    requiredFullChecks,
    unresolvedFailures,
    workspaceRevision: state.workspaceRevision,
  };
}

/**
 * Formats unresolved verification failures and missing required checks into
 * concise lines suitable for resume / route-switch handovers.
 */
export function formatVerificationHandoverEvidenceV1(
  evaluation: CodingVerificationEvaluationV1,
): {
  readonly failedChecks: readonly string[];
  readonly unresolvedRequirements: readonly string[];
} {
  const failedChecks = evaluation.unresolvedFailures.map((failure) => {
    const scopeLabel =
      failure.scope.kind === "targeted" && failure.scope.target
        ? `targeted:${failure.scope.target}`
        : failure.scope.kind;
    return `[${failure.check} (${scopeLabel}) @ rev ${failure.revision}] ${failure.reason}`;
  });
  const unresolvedRequirements: string[] = [];
  if (evaluation.missingRequiredChecks.length > 0) {
    unresolvedRequirements.push(
      `Unresolved required checks at workspace revision ${evaluation.workspaceRevision}: ${evaluation.missingRequiredChecks.join(", ")}`,
    );
  }
  for (const ambiguous of evaluation.ambiguousChecksAtCurrentRevision) {
    unresolvedRequirements.push(
      `Ambiguous verification check (${ambiguous.check}) at workspace revision ${evaluation.workspaceRevision}: ${ambiguous.reason}`,
    );
  }
  if (
    evaluation.hasSuccessfulEdit &&
    !evaluation.hasPostEditVerification &&
    evaluation.missingRequiredChecks.length === 0 &&
    evaluation.ambiguousChecksAtCurrentRevision.length === 0 &&
    !evaluation.hasUnresolvedFailure
  ) {
    unresolvedRequirements.push(
      `Workspace revision ${evaluation.workspaceRevision} requires a fresh passing verification check after the latest edit.`,
    );
  }
  return { failedChecks, unresolvedRequirements };
}

function uniqueCheckKinds(
  values: readonly CodingVerificationCheckKindV1[],
): readonly CodingVerificationCheckKindV1[] {
  const result: CodingVerificationCheckKindV1[] = [];
  for (const value of values) {
    if (!result.includes(value)) result.push(value);
  }
  return result;
}

function extractFirstLine(text: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const meaningful =
    lines.find((line) => !/^Ran on this computer in /iu.test(line)) ??
    lines[0] ??
    "";
  return meaningful.slice(0, 160);
}

/** Six explicit, mutually exclusive completion states (Phase 4). */
export type CompletionStateV1 =
  | "verified_complete"
  | "unverified_incomplete"
  | "failed_verification"
  | "blocked_by_environment"
  | "blocked_by_approval"
  | "stopped_by_user";

export function resolveCodingCompletionStateV1(input: {
  readonly blockedByApproval?: boolean;
  readonly blockedByEnvironment?: boolean;
  readonly evaluation?: Pick<
    CodingVerificationEvaluationV1,
    | "ambiguousChecksAtCurrentRevision"
    | "hasPostEditVerification"
    | "hasSuccessfulEdit"
    | "hasUnresolvedFailure"
    | "missingRequiredChecks"
  >;
  readonly stoppedByUser?: boolean;
  readonly verificationStatus?: string;
}): CompletionStateV1 {
  if (input.stoppedByUser) return "stopped_by_user";
  if (input.blockedByApproval) return "blocked_by_approval";
  if (input.blockedByEnvironment) return "blocked_by_environment";
  if (
    input.evaluation?.hasUnresolvedFailure === true ||
    input.verificationStatus === "failed_verification"
  ) {
    return "failed_verification";
  }
  if (
    input.evaluation?.hasSuccessfulEdit === true &&
    input.evaluation.hasPostEditVerification === true &&
    input.evaluation.missingRequiredChecks.length === 0 &&
    (input.evaluation.ambiguousChecksAtCurrentRevision?.length ?? 0) === 0
  ) {
    return "verified_complete";
  }
  return "unverified_incomplete";
}

export type DomainVerificationKindV1 =
  "code" | "document" | "research" | "workflow" | "release";

export interface DomainVerificationRecordV1 {
  readonly checkedAtIso: string;
  readonly checks: readonly {
    readonly id: string;
    readonly passed: boolean;
    readonly reason?: string;
  }[];
  readonly domain: DomainVerificationKindV1;
  readonly state: CompletionStateV1;
  readonly summary: string;
}

export function evaluateDomainVerificationV1(input: {
  readonly checkedAtIso?: string;
  readonly checks: readonly {
    readonly id: string;
    readonly passed: boolean;
    readonly reason?: string;
  }[];
  readonly domain: DomainVerificationKindV1;
}): DomainVerificationRecordV1 {
  const checkedAtIso = input.checkedAtIso ?? new Date().toISOString();
  const failed = input.checks.filter((check) => !check.passed);
  const state: CompletionStateV1 =
    input.checks.length === 0
      ? "unverified_incomplete"
      : failed.length > 0
        ? "failed_verification"
        : "verified_complete";
  const summary =
    state === "verified_complete"
      ? `${input.domain} verification passed (${input.checks.length}/${input.checks.length} checks).`
      : state === "unverified_incomplete"
        ? `${input.domain} verification incomplete (0 checks executed).`
        : `${input.domain} verification failed (${failed.map((f) => f.id).join(", ")}).`;
  return {
    checkedAtIso,
    checks: input.checks,
    domain: input.domain,
    state,
    summary,
  };
}

export interface TestWeakeningFindingV1 {
  readonly excerpt: string;
  readonly file?: string;
  readonly kind:
    | "skipped_test"
    | "focused_test"
    | "deleted_assertion"
    | "placeholder_assertion";
  readonly line?: number;
}

export interface TestWeakeningReportV1 {
  readonly findings: readonly TestWeakeningFindingV1[];
  readonly suspicious: boolean;
}

const TEST_FILE_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|(?:\.(?:test|spec|e2e)|_test)\.[A-Za-z0-9]+$/iu;
const SKIP_ADDED_RE =
  /\b(?:it|test|describe)\.(?:skip|todo)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(|@pytest\.mark\.skip\b|#\[\s*ignore\b/iu;
const FOCUSED_ADDED_RE = /\b(?:it|test|describe)\.only\s*\(|\bfit\s*\(/iu;
const PLACEHOLDER_ASSERT_RE =
  /\bexpect\(\s*(?:true|1)\s*\)\.(?:toBe|toEqual)\(\s*(?:true|1)\s*\)|\bassert\.(?:ok|equal)\(\s*true\s*(?:,\s*true\s*)?\)/iu;
const ASSERTION_LINE_RE = /\b(?:expect\(|assert(?:\.|[\s(]))/u;

/**
 * Scans a unified diff for suspicious test weakening inside test files:
 * newly added skipped/focused tests, placeholder assertions, or deleted
 * assertions with no matching replacement added in the same file.
 */
export function detectSuspiciousTestWeakeningV1(
  diffText: string,
): TestWeakeningReportV1 {
  const findings: TestWeakeningFindingV1[] = [];
  let currentFile: string | undefined;
  let lineNum = 0;
  const removedAssertions = new Map<string, number>();
  const addedAssertions = new Map<string, number>();

  for (const rawLine of diffText.split(/\r?\n/u)) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6).trim();
      lineNum = 0;
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const m = /\+(\d+)/u.exec(rawLine);
      lineNum = m ? Number.parseInt(m[1]!, 10) - 1 : 0;
      continue;
    }
    if (!currentFile || !TEST_FILE_PATH_RE.test(currentFile)) continue;
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++ ")) {
      lineNum += 1;
      const code = rawLine.slice(1);
      if (SKIP_ADDED_RE.test(code)) {
        findings.push({
          excerpt: code.trim().slice(0, 140),
          file: currentFile,
          kind: "skipped_test",
          line: lineNum,
        });
      }
      if (FOCUSED_ADDED_RE.test(code)) {
        findings.push({
          excerpt: code.trim().slice(0, 140),
          file: currentFile,
          kind: "focused_test",
          line: lineNum,
        });
      }
      if (PLACEHOLDER_ASSERT_RE.test(code)) {
        findings.push({
          excerpt: code.trim().slice(0, 140),
          file: currentFile,
          kind: "placeholder_assertion",
          line: lineNum,
        });
      }
      if (ASSERTION_LINE_RE.test(code)) {
        addedAssertions.set(
          currentFile,
          (addedAssertions.get(currentFile) ?? 0) + 1,
        );
      }
      continue;
    }
    if (rawLine.startsWith("-") && !rawLine.startsWith("--- ")) {
      const code = rawLine.slice(1);
      if (ASSERTION_LINE_RE.test(code)) {
        removedAssertions.set(
          currentFile,
          (removedAssertions.get(currentFile) ?? 0) + 1,
        );
      }
      continue;
    }
    lineNum += 1;
  }

  for (const [file, removed] of removedAssertions.entries()) {
    const added = addedAssertions.get(file) ?? 0;
    if (removed > added) {
      findings.push({
        excerpt: `${removed} assertion(s) removed vs ${added} added in ${file}`,
        file,
        kind: "deleted_assertion",
      });
    }
  }

  return { findings, suspicious: findings.length > 0 };
}
