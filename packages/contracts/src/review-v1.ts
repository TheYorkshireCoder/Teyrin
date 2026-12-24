import type { CanonicalScopeV2 } from "./v2.js";

export const REVIEW_V1_CONTRACT_VERSION = "2026-08-16" as const;

/**
 * What a user asked for, inferred from ordinary chat rather than selected from
 * a menu. The mode is reported back in the run summary so the choice is
 * visible, and can be overridden explicitly.
 */
const REVIEW_MODES = [
  "deep_board",
  "fast",
  "incident",
  "release_gate",
  "second_opinion",
] as const;

/**
 * How much independence a run actually achieved.
 *
 * Claimed rather than assumed: a run that could not assemble distinct model
 * families says so, because a second opinion from the same underlying model is
 * not a second opinion.
 */
const INDEPENDENCE_LEVELS = [
  "high",
  "limited",
  "medium",
  "unavailable",
] as const;

/**
 * A finding's position in the lifecycle.
 *
 * `credible_minority` exists so a single reviewer with a strong evidence path
 * survives disagreement with the majority. Consensus is not proof, and the
 * common failure of multi-model review is quietly discarding the one reviewer
 * who was right.
 */
const FINDING_STATES = [
  "accepted",
  "anchored",
  "candidate",
  "corroborated",
  "credible_minority",
  "fixed",
  "human_required",
  "regressed",
  "rejected",
] as const;

const SEVERITIES = ["critical", "high", "low", "medium"] as const;

/** Why a finding reached its state, for the review trace. */
const CORROBORATION = [
  "cross_family_agreement",
  "deterministic_support",
  "single_reviewer",
  "uncorroborated",
] as const;

export type ReviewModeV1 = (typeof REVIEW_MODES)[number];
export type ReviewIndependenceV1 = (typeof INDEPENDENCE_LEVELS)[number];
export type ReviewFindingStateV1 = (typeof FINDING_STATES)[number];
export type ReviewSeverityV1 = (typeof SEVERITIES)[number];
export type ReviewCorroborationV1 = (typeof CORROBORATION)[number];

/**
 * Where a finding points.
 *
 * Every anchor is resolved against the frozen snapshot before a finding can be
 * accepted, so a reviewer cannot cite a file, line or object that the evidence
 * does not contain. An unresolvable anchor is what separates a grounded finding
 * from a plausible sentence.
 */
export interface ReviewAnchorV1 {
  readonly evidenceId: string;
  /** Content hash of the evidence locator, proving which snapshot it came from. */
  readonly locatorHash: string;
  readonly path?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly symbol?: string;
}

export interface ReviewFindingV1 {
  readonly anchors: readonly ReviewAnchorV1[];
  /** The claim itself, stated so it can be agreed or refuted. */
  readonly claim: string;
  readonly contractVersion: typeof REVIEW_V1_CONTRACT_VERSION;
  readonly corroboration: ReviewCorroborationV1;
  readonly id: string;
  /** What happens if the claim is true. */
  readonly impact: string;
  /** Conditions under which the claim holds, so it can be tested. */
  readonly preconditions: string;
  readonly severity: ReviewSeverityV1;
  readonly state: ReviewFindingStateV1;
  /**
   * How to check it. A finding that cannot suggest its own verification is
   * usually a feeling rather than a defect.
   */
  readonly suggestedVerification: string;
  /** The reviewer's own stated doubt, preserved rather than flattened away. */
  readonly uncertainty: string;
}

export interface ReviewReviewerV1 {
  /** Opaque within a run so adjudication cannot recognise a reviewer. */
  readonly reviewerId: string;
  /** Resolved after adjudication, for the compare-reviewers surface. */
  readonly correlationGroup?: string;
  readonly model?: string;
  readonly provider?: string;
}

export interface ReviewRunV1 {
  readonly completedAt?: string;
  readonly contractVersion: typeof REVIEW_V1_CONTRACT_VERSION;
  readonly findings: readonly ReviewFindingV1[];
  readonly id: string;
  readonly independence: ReviewIndependenceV1;
  readonly mode: ReviewModeV1;
  /** Evidence deliberately not used, and why. Omission must be inspectable. */
  readonly omissions: readonly {
    readonly reason: string;
    readonly source: string;
  }[];
  readonly reviewers: readonly ReviewReviewerV1[];
  readonly scope: CanonicalScopeV2;
  /** The frozen snapshot every anchor resolves against. */
  readonly snapshotId: string;
  readonly startedAt: string;
}

export function assertReviewFindingV1(
  value: unknown,
): asserts value is ReviewFindingV1 {
  if (!isRecord(value)) throw new TypeError("Review finding is required.");
  if (value["contractVersion"] !== REVIEW_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported review contract.");
  }
  assertIdentifier(value["id"], "Review finding id");
  assertEnum(value["severity"], SEVERITIES, "Review finding severity");
  assertEnum(value["state"], FINDING_STATES, "Review finding state");
  assertEnum(
    value["corroboration"],
    CORROBORATION,
    "Review finding corroboration",
  );
  for (const key of [
    "claim",
    "impact",
    "preconditions",
    "suggestedVerification",
    "uncertainty",
  ] as const) {
    assertText(value[key], 4_000, `Review finding ${key}`);
  }
  const anchors = value["anchors"];
  if (!Array.isArray(anchors) || anchors.length > 32) {
    throw new TypeError("Review finding anchors must be a bounded list.");
  }
  for (const anchor of anchors) assertReviewAnchorV1(anchor);

  // A finding that has passed anchoring must actually carry an anchor. This is
  // the structural half of the grounding rule: the other half is resolving each
  // anchor against the snapshot, which the verifier does.
  const grounded: readonly ReviewFindingStateV1[] = [
    "accepted",
    "anchored",
    "corroborated",
    "credible_minority",
    "fixed",
    "human_required",
    "regressed",
  ];
  if (
    grounded.includes(value["state"] as ReviewFindingStateV1) &&
    anchors.length === 0
  ) {
    throw new TypeError(
      "A finding beyond candidate state must carry at least one anchor.",
    );
  }
}

export function assertReviewAnchorV1(
  value: unknown,
): asserts value is ReviewAnchorV1 {
  if (!isRecord(value)) throw new TypeError("Review anchor is required.");
  assertIdentifier(value["evidenceId"], "Review anchor evidenceId");
  if (
    typeof value["locatorHash"] !== "string" ||
    !/^[a-f0-9]{64}$/.test(value["locatorHash"])
  ) {
    throw new TypeError("Review anchor locatorHash must be a sha256 digest.");
  }
  for (const key of ["path", "symbol"] as const) {
    if (value[key] !== undefined)
      assertText(value[key], 4_096, `Anchor ${key}`);
  }
  for (const key of ["startLine", "endLine"] as const) {
    const line = value[key];
    if (
      line !== undefined &&
      (!Number.isSafeInteger(line) || (line as number) < 1)
    ) {
      throw new TypeError(`Anchor ${key} must be a positive line number.`);
    }
  }
  const { startLine, endLine } = value as {
    startLine?: number;
    endLine?: number;
  };
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    throw new TypeError("Anchor endLine cannot precede startLine.");
  }
}

export function assertReviewRunV1(
  value: unknown,
): asserts value is ReviewRunV1 {
  if (!isRecord(value)) throw new TypeError("Review run is required.");
  if (value["contractVersion"] !== REVIEW_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported review contract.");
  }
  assertIdentifier(value["id"], "Review run id");
  assertIdentifier(value["snapshotId"], "Review run snapshotId");
  assertEnum(value["mode"], REVIEW_MODES, "Review mode");
  assertEnum(value["independence"], INDEPENDENCE_LEVELS, "Review independence");
  const findings = value["findings"];
  if (!Array.isArray(findings) || findings.length > 500) {
    throw new TypeError("Review findings must be a bounded list.");
  }
  for (const finding of findings) assertReviewFindingV1(finding);

  const reviewers = value["reviewers"];
  if (!Array.isArray(reviewers) || reviewers.length > 16) {
    throw new TypeError("Review reviewers must be a bounded list.");
  }

  // Independence is a claim about distinct underlying families, so it is
  // checked against the reviewers actually used rather than taken on trust.
  const families = new Set(
    reviewers
      .filter(isRecord)
      .map((reviewer) => reviewer["correlationGroup"])
      .filter((group): group is string => typeof group === "string"),
  );
  const claimed = value["independence"] as ReviewIndependenceV1;
  if (families.size > 0) {
    if (claimed === "high" && families.size < 3) {
      throw new TypeError(
        "High independence requires at least three distinct model families.",
      );
    }
    if (claimed === "medium" && families.size < 2) {
      throw new TypeError(
        "Independent second opinion requires two distinct model families.",
      );
    }
  }
}

export function reviewIndependenceForFamilies(
  familyCount: number,
): ReviewIndependenceV1 {
  if (familyCount >= 3) return "high";
  if (familyCount === 2) return "medium";
  if (familyCount === 1) return "limited";
  return "unavailable";
}

function assertEnum<T extends readonly string[]>(
  value: unknown,
  allowed: T,
  label: string,
): void {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function assertText(value: unknown, maximum: number, label: string): void {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function assertIdentifier(value: unknown, label: string): void {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  ) {
    throw new TypeError(`${label} must be a safe identifier.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
