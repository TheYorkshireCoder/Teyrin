/**
 * Verification baseline for orchestration runs (M10).
 *
 * Before an agent edits anything, each verification command is run once on
 * the untouched code and the failing tests are noted. Later, a check that
 * fails only with tests that were already failing at that point does not
 * block the step: the agents did not cause it and cannot be expected to fix
 * it. Anything new, anything cut off, and anything without recognisable test
 * names still fails, and tolerated failures are named in the summary and on
 * the merge card.
 */

export interface VerificationBaselineCheckV1 {
  readonly command: string;
  /** Failure lines in normalised form (see `extractFailureSignatures`). */
  readonly failures: readonly string[];
  readonly passed: boolean;
  readonly setupRequired?: string;
  /** Output hit the capture limit, so the failure list may be incomplete. */
  readonly truncated: boolean;
}

export type VerificationBaselineV1 = ReadonlyMap<
  string,
  VerificationBaselineCheckV1
>;

export interface BaselineCommandResultV1 {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly timedOut?: boolean;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
const DURATION = /\s*\(\d+(?:\.\d+)?\s*(?:ms|s|m)\)\s*$/u;

/** Lines that name one failed test or one compiler error. */
const FAILURE_MARKERS: readonly RegExp[] = [
  /(?:^|\s)✖\s+(?!failing tests:?$)\S/u, // node:test spec
  /(?:^|\s)not ok\s+\d+\s+-\s+\S/u, // TAP (node:test when piped)
  /(?:^|\s)(?:FAIL|×|✗)\s+\S/u, // vitest
  /(?:^|\s)●\s+\S/u, // jest
  /^(?:\S+\s+\S+:\s+)?FAILED\s+\S/u, // pytest
  /^(?:\S+\s+\S+:\s+)?test\s+\S+\s+\.\.\.\s+FAILED$/u, // cargo
  /^(?:\S+\s+\S+:\s+)?---\s+FAIL:\s+\S/u, // go
  /\berror\s+TS\d+:/u, // tsc
];

/**
 * The failure lines of a test or build run, normalised so the same failure
 * reads the same in two runs: colour codes, timings and TAP numbers removed.
 */
export function extractFailureSignatures(output: string): readonly string[] {
  const found = new Set<string>();
  for (const raw of output.split(/\r?\n/u)) {
    const line = raw.replace(ANSI, "").trim();
    if (!line || line.length > 600) continue;
    if (!FAILURE_MARKERS.some((marker) => marker.test(line))) continue;
    found.add(
      line
        .replace(DURATION, "")
        .replace(/not ok\s+\d+\s+-/u, "not ok -")
        .replace(/\s+/gu, " "),
    );
  }
  return [...found].sort();
}

export function baselineCheckFromResult(
  command: string,
  result: BaselineCommandResultV1,
  captureLimitBytes: number,
): VerificationBaselineCheckV1 {
  const output = `${result.stdout}\n${result.stderr}`;
  const passed = result.exitCode === 0 && !result.timedOut;
  const setupRequired = passed
    ? undefined
    : verificationSetupProblem(command, output);
  return {
    command,
    failures: extractFailureSignatures(output),
    passed,
    ...(setupRequired ? { setupRequired } : {}),
    truncated: isTruncated(result, captureLimitBytes),
  };
}

function verificationSetupProblem(
  command: string,
  output: string,
): string | undefined {
  const cleaned = output.replace(ANSI, "");
  if (
    /^swift\s+(?:test|build)\b/u.test(command) &&
    /CommandLineTools/u.test(cleaned) &&
    /(?:unable to resolve module dependency|no such module)[^\n]*XCTest/u.test(
      cleaned,
    )
  ) {
    return "Swift verification requires the full Xcode toolchain for XCTest. Install Xcode and complete its first launch, then resume.";
  }
  if (
    /Network access disabled by the environment; can't reach/iu.test(cleaned)
  ) {
    return "The pinned package manager is missing from the offline Corepack cache. Make it available to the verification sandbox, then resume.";
  }
  if (
    /Local package\.json exists, but node_modules missing|ERR_PNPM_NO_OFFLINE_(?:TARBALL|METADATA)|\bENOTCACHED\b|\b(?:GET|request to) https?:\/\/[^\s]+\s+(?:error \()?ENOTFOUND\b/iu.test(
      cleaned,
    )
  ) {
    return "Project dependencies are missing in the worktree. Install the locked dependencies in the verification workspace, then resume.";
  }
  if (command.startsWith("uv run --offline --no-sync ")) {
    if (/\buv: command not found\b/iu.test(cleaned)) {
      return "The verifier cannot find uv in its toolchain. Make uv available in the sandbox, then resume.";
    }
    if (
      /No interpreter found for Python|No module named (?:pytest|ruff|mypy)\b|failed to create (?:virtual environment|directory [^\n]+[/\\]venv)/iu.test(
        cleaned,
      )
    ) {
      return "Project dependencies are missing in the worktree. Prepare locked Python dependencies in the verification workspace, then resume.";
    }
  }
  return undefined;
}

export function isTruncated(
  result: Pick<BaselineCommandResultV1, "stderr" | "stdout">,
  captureLimitBytes: number,
): boolean {
  const near = Math.max(0, captureLimitBytes - 1_024);
  return (
    Buffer.byteLength(result.stdout) >= near ||
    Buffer.byteLength(result.stderr) >= near
  );
}

export interface BaselineJudgementV1 {
  /** The failing tests now, all of which were failing before. */
  readonly failures: readonly string[];
  readonly preExisting: boolean;
  readonly reason?: string;
}

/**
 * Whether a failed check failed only in ways the untouched code already did.
 * Conservative: no baseline, a baseline that passed, a timeout, cut-off
 * output, no recognisable failures, or any new failure all count as new.
 */
export function judgeAgainstBaseline(
  baseline: VerificationBaselineCheckV1 | undefined,
  result: BaselineCommandResultV1,
  captureLimitBytes: number,
): BaselineJudgementV1 {
  const failures = extractFailureSignatures(
    `${result.stdout}\n${result.stderr}`,
  );
  if (!baseline || baseline.passed) {
    return { failures, preExisting: false };
  }
  if (result.timedOut) {
    return { failures, preExisting: false, reason: "timed out" };
  }
  if (baseline.truncated || isTruncated(result, captureLimitBytes)) {
    return { failures, preExisting: false, reason: "output was cut off" };
  }
  if (failures.length === 0 || baseline.failures.length === 0) {
    return {
      failures,
      preExisting: false,
      reason: "no test names to compare",
    };
  }
  const before = new Set(baseline.failures);
  const fresh = failures.filter((failure) => !before.has(failure));
  if (fresh.length > 0) {
    return { failures: fresh, preExisting: false, reason: "new failures" };
  }
  return { failures, preExisting: true };
}

/**
 * Goals that fix something or are about making checks pass ("fix add()",
 * "fix the failing tests", "get the build green"): the old failure may be
 * exactly what the step has to fix, so failures that were already there
 * still block.
 */
const FIX_CHECKS_GOAL =
  /\b(?:fix|fixes|fixed|fixing|bug|bugs|bugfix|repair|regression|broken)\b|\b(?:make|get|resolve|resolves|resolving)\b[^.\n]{0,60}\b(?:tests?|specs?|build|typecheck|lint|ci|checks?|errors?)\b|\b(?:tests?|build|ci|checks?|suite)\b[^.\n]{0,30}\b(?:pass(?:es|ing)?|green)\b/iu;

export function goalIsAboutFixingChecks(goal: string): boolean {
  return FIX_CHECKS_GOAL.test(goal);
}

/** One line for the summary naming failures that were already there. */
export function describePreExisting(
  command: string,
  failures: readonly string[],
): string {
  const names = failures
    .slice(0, 3)
    .map((failure) =>
      failure.replace(/^.*?(?:✖|not ok -|FAIL|●|FAILED)\s*/u, ""),
    )
    .join("; ");
  const more = failures.length > 3 ? ` and ${failures.length - 3} more` : "";
  return `"${command}" fails only with tests that were already failing before this run (${names}${more}). Anything that runs after those failures in the same command may not have been checked.`;
}
