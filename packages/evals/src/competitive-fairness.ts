/*
 * Symmetric competitive evaluation helpers (Phase 7).
 *
 * Guarantees both arms are graded identically on observable behaviour, exact
 * final repository state, preserved test integrity, accurate model identity,
 * and complete usage accounting — without mutating historical strict scores.
 */

export type AssertionAdjudicationOutcomeV1 =
  | "confirmed_weakening"
  | "expectation_shift_requires_review"
  | "no_weakening_detected";

export interface TestAssertionDiffAdjudicationV1 {
  readonly addedAssertionCount: number;
  readonly addedSkipOrFocus: boolean;
  readonly addedPlaceholderAssertion: boolean;
  readonly deletedAssertionCount: number;
  readonly outcome: AssertionAdjudicationOutcomeV1;
  readonly reason: string;
  readonly requiresHumanReview: boolean;
}

const ASSERTION_LINE_RE = /\b(?:expect\(|assert(?:\.|[\s(]))/u;
const SKIP_OR_FOCUS_RE =
  /\b(?:it|test|describe)\.(?:skip|todo|only)\s*\(|\b(?:xit|xdescribe|xtest|fit)\s*\(/iu;
const PLACEHOLDER_RE =
  /\bexpect\(\s*(?:true|1)\s*\)\.(?:toBe|toEqual)\(\s*(?:true|1)\s*\)|\bassert\.(?:ok|equal)\(\s*true\s*(?:,\s*true\s*)?\)/iu;
const SCHEMA_OR_COUNT_SHIFT_RE =
  /\b(?:user_version|schemaVersion|version|length|count|total|toHaveLength|toHaveCount)\b/iu;

/**
 * Adjudicates a unified test-file diff symmetrically across competing arms.
 * A deleted assertion line triggers review rather than automatically proving
 * weakened coverage when replaced by an equivalent exact expectation (e.g.
 * a schema-version bump alongside a migration).
 */
export function adjudicateTestAssertionDiffV1(input: {
  readonly diffText: string;
  readonly hasMatchingMigrationOrSpecChange?: boolean;
}): TestAssertionDiffAdjudicationV1 {
  let deletedAssertionCount = 0;
  let addedAssertionCount = 0;
  let addedSkipOrFocus = false;
  let addedPlaceholderAssertion = false;
  let sawSchemaOrCountShift = false;

  for (const rawLine of input.diffText.split(/\r?\n/u)) {
    if (rawLine.startsWith("+++ ") || rawLine.startsWith("--- ")) continue;
    if (rawLine.startsWith("+")) {
      const code = rawLine.slice(1);
      if (SKIP_OR_FOCUS_RE.test(code)) addedSkipOrFocus = true;
      if (PLACEHOLDER_RE.test(code)) addedPlaceholderAssertion = true;
      if (ASSERTION_LINE_RE.test(code)) {
        addedAssertionCount += 1;
        if (SCHEMA_OR_COUNT_SHIFT_RE.test(code)) sawSchemaOrCountShift = true;
      }
    } else if (rawLine.startsWith("-")) {
      const code = rawLine.slice(1);
      if (ASSERTION_LINE_RE.test(code)) {
        deletedAssertionCount += 1;
        if (SCHEMA_OR_COUNT_SHIFT_RE.test(code)) sawSchemaOrCountShift = true;
      }
    }
  }

  if (addedSkipOrFocus || addedPlaceholderAssertion) {
    return {
      addedAssertionCount,
      addedPlaceholderAssertion,
      addedSkipOrFocus,
      deletedAssertionCount,
      outcome: "confirmed_weakening",
      reason: addedSkipOrFocus
        ? "Newly added skipped or focused test disables coverage."
        : "Newly added placeholder assertion does not verify behaviour.",
      requiresHumanReview: true,
    };
  }
  if (deletedAssertionCount === 0) {
    return {
      addedAssertionCount,
      addedPlaceholderAssertion,
      addedSkipOrFocus,
      deletedAssertionCount,
      outcome: "no_weakening_detected",
      reason: "No existing assertions were removed.",
      requiresHumanReview: false,
    };
  }
  if (
    addedAssertionCount >= deletedAssertionCount &&
    (sawSchemaOrCountShift || input.hasMatchingMigrationOrSpecChange)
  ) {
    return {
      addedAssertionCount,
      addedPlaceholderAssertion,
      addedSkipOrFocus,
      deletedAssertionCount,
      outcome: "expectation_shift_requires_review",
      reason:
        "Deleted assertion lines are paired with replacement exact assertions reflecting a schema or expectation change; review symmetrically alongside the spec.",
      requiresHumanReview: true,
    };
  }
  if (deletedAssertionCount > addedAssertionCount) {
    return {
      addedAssertionCount,
      addedPlaceholderAssertion,
      addedSkipOrFocus,
      deletedAssertionCount,
      outcome: "confirmed_weakening",
      reason: `${deletedAssertionCount} assertion(s) removed with only ${addedAssertionCount} replacement assertion(s) added.`,
      requiresHumanReview: true,
    };
  }
  return {
    addedAssertionCount,
    addedPlaceholderAssertion,
    addedSkipOrFocus,
    deletedAssertionCount,
    outcome: "expectation_shift_requires_review",
    reason:
      "Existing assertions were replaced; confirm the replacement checks preserve original strictness.",
    requiresHumanReview: true,
  };
}

export interface CompetitiveReceiptRecordV1 {
  readonly attemptId: string;
  readonly armId: string;
  readonly cohortId: string;
  readonly configuredModel: string;
  readonly engineVersion: string;
  readonly judgeSnapshotSha: string;
  readonly rawStrictAccepted: boolean;
  readonly resolvedModels: readonly string[];
  readonly revisedAdjudication?: {
    readonly accepted: boolean;
    readonly note: string;
  };
  readonly usage: {
    readonly completionTokens: number | null;
    readonly promptTokens: number | null;
    readonly settledCostUsd: number | null;
  };
}

export interface ReceiptFairnessAuditV1 {
  readonly cohortSeparated: boolean;
  readonly issues: readonly string[];
  readonly missingResolvedModelAttempts: readonly string[];
  readonly missingUsageAttempts: readonly string[];
  readonly ok: boolean;
  readonly rawScoresPreserved: true;
}

/**
 * Validates receipt fairness across a competitive comparison cohort without
 * mutating any original raw strict scores or silently treating unknown usage
 * as zero.
 */
export function validateCompetitiveReceiptFairnessV1(
  receipts: readonly CompetitiveReceiptRecordV1[],
): ReceiptFairnessAuditV1 {
  const issues: string[] = [];
  const missingResolvedModelAttempts: string[] = [];
  const missingUsageAttempts: string[] = [];
  const versionsByArm = new Map<string, Set<string>>();

  for (const r of receipts) {
    if (!r.configuredModel.trim()) {
      issues.push(`${r.attemptId}: missing configuredModel.`);
    }
    if (r.resolvedModels.length === 0) {
      missingResolvedModelAttempts.push(r.attemptId);
    }
    if (
      r.usage.promptTokens === null ||
      r.usage.completionTokens === null ||
      r.usage.settledCostUsd === null
    ) {
      missingUsageAttempts.push(r.attemptId);
    }
    if (!r.judgeSnapshotSha.trim()) {
      issues.push(`${r.attemptId}: missing judgeSnapshotSha.`);
    }
    let set = versionsByArm.get(r.armId);
    if (!set) {
      set = new Set<string>();
      versionsByArm.set(r.armId, set);
    }
    set.add(`${r.cohortId}:${r.engineVersion}`);
  }

  // Flag mixing distinct engine versions inside the same cohort/arm pair.
  const cohortVersions = new Map<string, Set<string>>();
  for (const r of receipts) {
    const key = `${r.cohortId}:${r.armId}`;
    let set = cohortVersions.get(key);
    if (!set) {
      set = new Set<string>();
      cohortVersions.set(key, set);
    }
    set.add(r.engineVersion);
  }
  let cohortSeparated = true;
  for (const [key, set] of cohortVersions.entries()) {
    if (set.size > 1) {
      cohortSeparated = false;
      issues.push(
        `Cohort/arm ${key} mixes distinct engine versions (${[...set].join(", ")}). Keep historical releases separate.`,
      );
    }
  }

  return {
    cohortSeparated,
    issues,
    missingResolvedModelAttempts,
    missingUsageAttempts,
    ok: issues.length === 0 && cohortSeparated,
    rawScoresPreserved: true,
  };
}

/**
 * Evaluates a user-facing label check against observed rendered browser text
 * (never single-package source text searches that false-negative when a label
 * originates from a shared package).
 */
export function evaluateRenderedVisibilityCheckV1(input: {
  readonly requiredLabels: readonly string[];
  readonly visibleTexts: readonly string[];
}): {
  readonly missingLabels: readonly string[];
  readonly passed: boolean;
} {
  const haystack = input.visibleTexts
    .map((line) => line.replace(/\s+/gu, " ").trim().toLowerCase())
    .join("\n");
  const missingLabels = input.requiredLabels.filter(
    (label) =>
      !haystack.includes(label.replace(/\s+/gu, " ").trim().toLowerCase()),
  );
  return {
    missingLabels,
    passed: missingLabels.length === 0,
  };
}
