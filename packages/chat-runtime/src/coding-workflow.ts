/*
 * Compact coding-workflow helpers (Phases 3, 4, and 5):
 * - Phase 3: Adaptive reasoning-effort selection (strictly respecting manual locks).
 * - Phase 4: Structured task acceptance tracker derived from the owner's prompt.
 * - Phase 5: Evidence-driven failure classifier and recovery-action selector.
 */

export type AdaptiveReasoningEffortV1 = "low" | "medium" | "high";

export function resolveAdaptiveReasoningEffortV1(input: {
  readonly estimatedFiles?: number;
  readonly hasFailedVerification?: boolean;
  readonly hasSchemaOrSecurityScope?: boolean;
  readonly manualEffortLocked?: boolean;
  readonly manualModelLocked?: boolean;
  readonly prompt: string;
}): AdaptiveReasoningEffortV1 | undefined {
  if (input.manualEffortLocked || input.manualModelLocked) {
    return undefined;
  }
  const text = input.prompt.trim();
  const isTrivial =
    /\b(?:typo|rename\s+variable|one[- ]?line|comment\s+only|quick\s+fix|bump\s+version)\b/iu.test(
      text,
    ) ||
    (input.estimatedFiles !== undefined &&
      input.estimatedFiles <= 1 &&
      text.length < 180);
  if (
    input.hasFailedVerification ||
    input.hasSchemaOrSecurityScope ||
    /\b(?:migration|security|architecture|race\s+condition|deadlock|cross[- ]?package|refactor\s+entire)\b/iu.test(
      text,
    ) ||
    (input.estimatedFiles !== undefined && input.estimatedFiles >= 5)
  ) {
    return "high";
  }
  if (isTrivial) {
    return "low";
  }
  return "medium";
}

export type AcceptanceCategoryV1 =
  | "accessibility"
  | "backend"
  | "documentation"
  | "error_handling"
  | "navigation"
  | "persistence"
  | "regression_tests"
  | "ui";

export interface AcceptanceRequirementItemV1 {
  readonly category: AcceptanceCategoryV1;
  readonly evidence?: string;
  readonly id: string;
  readonly required: boolean;
  readonly requestedBehaviour: string;
  readonly status: "missing" | "satisfied" | "unverified";
}

export interface TaskAcceptanceChecklistV1 {
  readonly items: readonly AcceptanceRequirementItemV1[];
  readonly missingIntegrationWarnings: readonly string[];
  readonly readyToFinish: boolean;
}

const CATEGORY_PATTERNS: readonly {
  readonly category: AcceptanceCategoryV1;
  readonly label: string;
  readonly re: RegExp;
}[] = [
  {
    category: "backend",
    label: "Backend logic / API / service implementation",
    re: /\b(?:api|endpoint|service|engine|scheduler|calculation|logic|backend|handler|parser|reducer)\b/iu,
  },
  {
    category: "ui",
    label: "User-facing control / dialog / rendered interface",
    re: /\b(?:ui|button|dialog|modal|form|dropdown|select|toggle|panel|screen|label|card|control|visible|display|render|checkbox|option)\b/iu,
  },
  {
    category: "persistence",
    label: "Persistence / storage / migration / reload behaviour",
    re: /\b(?:persist|save|reload|restore|sqlite|database|schema|migration|storage|checkpoint|state)\b/iu,
  },
  {
    category: "navigation",
    label: "Navigation / route / back-flow continuity",
    re: /\b(?:navigate|navigation|route|back|sidebar|tab|link|continuity|switch\s+to)\b/iu,
  },
  {
    category: "error_handling",
    label: "Validation / error handling / edge cases",
    re: /\b(?:error|invalid|validation|reject|fail[- ]?closed|timeout|retry|edge\s+case|empty\s+state)\b/iu,
  },
  {
    category: "accessibility",
    label: "Accessibility / keyboard / ARIA labels",
    re: /\b(?:accessib|aria|keyboard|focus|screen[- ]?reader|contrast|tabindex)\b/iu,
  },
  {
    category: "documentation",
    label: "Required documentation updates",
    re: /\b(?:update\s+(?:the\s+)?docs?|documentation|readme|changelog|handoff)\b/iu,
  },
  {
    category: "regression_tests",
    label: "Regression / automated test coverage",
    re: /\b(?:tests?|playwright|e2e|spec|regression|vitest)\b/iu,
  },
];

const UI_PATH_RE =
  /(?:^|\/)(?:renderer|components?|pages?|views?|screens?|ui|planner|academy|studio)\/|\.(?:tsx|jsx|css|scss|html)$/iu;
const BACKEND_PATH_RE =
  /(?:^|\/)(?:main|server|backend|api|services?|packages\/(?!ui)[^/]+\/src)\/|\.(?:ts|js|mjs|cjs|py|go|rs)$/iu;
const PERSISTENCE_PATH_RE =
  /(?:migrat|schema|sqlite|storage|store|persist|repo|database|db)/iu;
const DOC_PATH_RE = /(?:^|\/)docs\/|\.(?:md|mdx)$/iu;
const TEST_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|(?:\.(?:test|spec|e2e)|_test)\.[A-Za-z0-9]+$/iu;

/** Builds a lightweight structured acceptance checklist directly from the owner's prompt. */
export function buildTaskAcceptanceChecklistV1(
  prompt: string,
): readonly AcceptanceRequirementItemV1[] {
  const items: AcceptanceRequirementItemV1[] = [];
  for (const spec of CATEGORY_PATTERNS) {
    if (spec.re.test(prompt)) {
      items.push({
        category: spec.category,
        id: `req_${spec.category}`,
        required: true,
        requestedBehaviour: spec.label,
        status: "unverified",
      });
    }
  }
  return items;
}

/**
 * Evaluates a structured acceptance checklist against actual changed paths and
 * verified checks, catching backend-only changes when user-facing UI controls
 * were requested (and UI changes lacking rendered browser verification).
 */
export function evaluateTaskAcceptanceCompletenessV1(input: {
  readonly changedPaths: readonly string[];
  readonly prompt: string;
  readonly verifiedChecks: readonly string[];
}): TaskAcceptanceChecklistV1 {
  const baseItems = buildTaskAcceptanceChecklistV1(input.prompt);
  const paths = input.changedPaths;
  const checks = new Set(input.verifiedChecks.map((c) => c.toLowerCase()));
  const hasUiChange = paths.some((p) => UI_PATH_RE.test(p));
  const hasBackendChange = paths.some((p) => BACKEND_PATH_RE.test(p));
  const hasPersistenceChange = paths.some((p) => PERSISTENCE_PATH_RE.test(p));
  const hasDocChange = paths.some((p) => DOC_PATH_RE.test(p));
  const hasTestChange = paths.some((p) => TEST_PATH_RE.test(p));
  const hasBrowserCheck = checks.has("e2e") || checks.has("playwright");
  const hasUnitCheck = checks.has("tests") || checks.has("unit");

  const warnings: string[] = [];
  const evaluated = baseItems.map((item): AcceptanceRequirementItemV1 => {
    switch (item.category) {
      case "ui":
        if (paths.length > 0 && !hasUiChange) {
          warnings.push(
            "User-facing UI behaviour was requested, but only non-UI files were changed.",
          );
          return {
            ...item,
            evidence: "No UI/component files changed",
            status: "missing",
          };
        }
        if (hasUiChange && !hasBrowserCheck) {
          warnings.push(
            "UI files changed without rendered browser/E2E verification.",
          );
          return {
            ...item,
            evidence: "UI files changed; browser/E2E check not yet verified",
            status: "unverified",
          };
        }
        return hasUiChange
          ? {
              ...item,
              evidence: "UI files updated and browser verified",
              status: "satisfied",
            }
          : item;
      case "backend":
        return hasBackendChange
          ? {
              ...item,
              evidence: "Backend/logic files updated",
              status: hasUnitCheck ? "satisfied" : "unverified",
            }
          : paths.length > 0
            ? {
                ...item,
                evidence: "No backend/logic files changed",
                status: "missing",
              }
            : item;
      case "persistence":
        return hasPersistenceChange
          ? {
              ...item,
              evidence: "Persistence/schema files updated",
              status: "satisfied",
            }
          : item;
      case "documentation":
        if (paths.length > 0 && !hasDocChange) {
          warnings.push(
            "Documentation update was requested, but no documentation files changed.",
          );
          return { ...item, evidence: "No docs changed", status: "missing" };
        }
        return hasDocChange
          ? { ...item, evidence: "Documentation updated", status: "satisfied" }
          : item;
      case "regression_tests":
        if (hasTestChange || hasUnitCheck || hasBrowserCheck) {
          return {
            ...item,
            evidence: hasTestChange
              ? "Test files updated"
              : "Verification checks executed",
            status: "satisfied",
          };
        }
        return item;
      case "navigation":
        return hasUiChange && hasBrowserCheck
          ? {
              ...item,
              evidence: "UI navigation covered by browser check",
              status: "satisfied",
            }
          : item;
      case "error_handling":
      case "accessibility":
        return hasUnitCheck || hasBrowserCheck
          ? {
              ...item,
              evidence: "Checks executed (inspect assertions)",
              status: "satisfied",
            }
          : item;
    }
  });

  const hasMissing = evaluated.some((item) => item.status === "missing");
  return {
    items: evaluated,
    missingIntegrationWarnings: warnings,
    readyToFinish: !hasMissing && warnings.length === 0,
  };
}

export type CommandFailureClassV1 =
  | "browser_readiness"
  | "build_config"
  | "dependency_problem"
  | "environment_limitation"
  | "implementation_error"
  | "incorrect_selector"
  | "missing_requirement"
  | "navigation_failure"
  | "permission_restriction"
  | "test_expectation_review"
  | "timeout"
  | "type_error";

export interface FailureClassificationV1 {
  readonly classification: CommandFailureClassV1;
  readonly reason: string;
  readonly recommendedAction: string;
}

/** Evidence-driven classifier mapping a failed command into a concrete recovery action. */
export function classifyCommandFailureV1(input: {
  readonly command: string;
  readonly consecutiveSameFailures?: number;
  readonly exitCode: number;
  readonly output: string;
  readonly timedOut?: boolean;
  readonly timeoutReason?: "aborted" | "idle" | "wall" | null;
}): FailureClassificationV1 {
  const text = input.output;
  const cmd = input.command;

  if (
    /\b(?:EACCES|EPERM|permission denied|approval_denied|operation not permitted)\b/iu.test(
      text,
    )
  ) {
    return {
      classification: "permission_restriction",
      reason:
        "Command blocked by filesystem, sandbox, or approval permissions.",
      recommendedAction:
        "Request explicit owner permission if genuinely required, or keep work inside the granted workspace.",
    };
  }
  if (
    /\b(?:is already used|EADDRINUSE|ERR_CONNECTION_REFUSED|net::ERR_CONNECTION|webServer.*timed out|failed to fetch.*127\.0\.0\.1)\b/iu.test(
      text,
    )
  ) {
    return {
      classification: "browser_readiness",
      reason: "Local test server port conflict or server did not become ready.",
      recommendedAction:
        "Do not kill unrelated port owners. Run against an isolated port or wait for explicit HTTP readiness.",
    };
  }
  if (
    /\b(?:strict mode violation|locator\.\w+:\s*Timeout|waiting for getBy(?:TestId|Role|Text|Label)|element\(s\) not found)\b/iu.test(
      text,
    )
  ) {
    return {
      classification: "incorrect_selector",
      reason: "Playwright locator did not uniquely match a visible element.",
      recommendedAction:
        "Inspect the captured ARIA controls/error-context and replay only the single failing spec after fixing the control or selector.",
    };
  }
  if (
    /\b(?:page\.goto|waiting for navigation|waiting for URL|toHaveURL)\b/iu.test(
      text,
    )
  ) {
    return {
      classification: "navigation_failure",
      reason:
        "Page navigation or route transition did not reach the expected destination.",
      recommendedAction:
        "Verify the route and navigation trigger exist in the rendered view (including full-window modes) before replaying the spec.",
    };
  }
  if (
    input.timedOut ||
    /\b(?:Timed out \d+\s*ms|produced no output for |TimeoutError:)\b/iu.test(
      text,
    )
  ) {
    return {
      classification: "timeout",
      reason:
        input.timeoutReason === "idle"
          ? "Command produced no output before the idle watchdog stopped it."
          : "Command exceeded its execution timeout.",
      recommendedAction:
        "Avoid redirecting runner stdout to files. Narrow to a single failing test/spec with --reporter=line and inspect for hung handles or waiting selectors.",
    };
  }
  if (
    /\b(?:Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Module not found|ENOENT.*node_modules)\b/iu.test(
      text,
    )
  ) {
    return {
      classification: "dependency_problem",
      reason: "Required package or compiled workspace dependency is missing.",
      recommendedAction:
        "Verify workspace build order and installed dependencies before re-running tests.",
    };
  }
  if (/\b(?:error TS\d+|TS\d{4}:)\b/u.test(text)) {
    return {
      classification: "type_error",
      reason: "TypeScript type-checking reported errors.",
      recommendedAction:
        "Fix the reported file:line type mismatches in one batch, then re-run typecheck.",
    };
  }
  if (
    /\b(?:tsconfig|vite\.config|eslint\.config|Failed to load config|Could not resolve entry|build failed)\b/iu.test(
      text,
    )
  ) {
    return {
      classification: "build_config",
      reason: "Build or tool configuration error prevented execution.",
      recommendedAction:
        "Inspect the referenced config file and fix the misconfiguration before retrying.",
    };
  }
  if (
    /\b(?:command not found|not recognized as an internal|ENOTFOUND|network is unreachable|sandbox)\b/iu.test(
      text,
    )
  ) {
    return {
      classification: "environment_limitation",
      reason: "Required executable or environment capability is unavailable.",
      recommendedAction:
        "Report the exact missing prerequisite rather than repeating the command.",
    };
  }
  if (
    /\b(?:Expected:|Received:|AssertionError|toBe\(|toEqual\()\b/iu.test(
      text,
    ) &&
    /\.(?:test|spec)\.[cm]?[jt]sx?/iu.test(`${cmd}\n${text}`)
  ) {
    return {
      classification:
        (input.consecutiveSameFailures ?? 0) >= 2
          ? "test_expectation_review"
          : "implementation_error",
      reason:
        (input.consecutiveSameFailures ?? 0) >= 2
          ? "Repeated identical assertion mismatch — check whether the implementation or an outdated expectation needs review."
          : "Assertion failed against actual implementation behaviour.",
      recommendedAction:
        (input.consecutiveSameFailures ?? 0) >= 2
          ? "Stop repeating the same run. Summarise verified facts, compare actual behaviour against the original requirement, and change approach."
          : "Inspect the expected vs received values and fix the smallest responsible implementation path.",
    };
  }
  if (
    /\b(?:missing.*label|not implemented|TODO|not found in UI)\b/iu.test(text)
  ) {
    return {
      classification: "missing_requirement",
      reason: "A requested requirement or user-facing control appears missing.",
      recommendedAction:
        "Compare the owner's prompt against rendered behaviour and add the missing integration.",
    };
  }
  return {
    classification: "implementation_error",
    reason: `Command failed with exit code ${input.exitCode}.`,
    recommendedAction:
      "Read the first structured error line, make a targeted change, and verify with a focused gate first.",
  };
}
