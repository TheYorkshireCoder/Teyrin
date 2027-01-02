/**
 * Independent Second-Model Critic & Deterministic Proof Gate.
 *
 * Enforces Separation of Powers for high-stakes deliverables across every
 * sector (proposals, financial summaries, contracts, outreach packs, code diffs):
 * 1. Tier-0 deterministic negative-space checks (zero tokens): rejects secret
 *    leaks, unfinished placeholders (`[to confirm]`, `TBD`, `Lorem ipsum`),
 *    empty output, and missing evidence when evidence is required.
 * 2. Optional independent model-family critic: receives ONLY the frozen goal,
 *    the candidate deliverable, and factual evidence (never the authoring
 *    model's self-justification), preferring a different provider family when
 *    permitted by privacy/classification rules.
 */
import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

export type VerificationSeverityV1 = "blocker" | "warning" | "info";

export interface VerificationFindingV1 {
  readonly category:
    | "secret_leak"
    | "placeholder"
    | "missing_evidence"
    | "policy_boundary"
    | "quality"
    | "consistency";
  readonly severity: VerificationSeverityV1;
  readonly summary: string;
  readonly evidence?: string;
}

export interface IndependentVerificationRequestV1 {
  readonly authorProvider?: string;
  readonly authorModel?: string;
  readonly classification?: DataClassification;
  readonly deliverableTitle?: string;
  readonly deliverableText: string;
  readonly evidenceSummary?: string;
  readonly requirement: string;
  readonly requireEvidence?: boolean;
}

export interface CriticRouteCandidateV1 {
  readonly provider: string;
  readonly model: string;
  readonly localOnly?: boolean;
  readonly allowedForConfidential?: boolean;
}

export interface IndependentVerificationVerdictV1 {
  readonly status: "passed" | "needs_attention" | "blocked";
  readonly independentModelFamily: boolean;
  readonly reviewerProvider?: string;
  readonly reviewerModel?: string;
  readonly deterministicFindings: readonly VerificationFindingV1[];
  readonly criticFindings: readonly VerificationFindingV1[];
  readonly proofSummary: string;
  readonly checkedAt: string;
}

const SECRET_RE =
  /(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{25,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})/u;

const PLACEHOLDER_RE =
  /(?:\[(?:to be confirmed|to confirm|insert [^\]]+|placeholder|tbd|company name|first name)\]|lorem ipsum|\bTBD\b|\bFIXME\b)/giu;

const UNSAFE_AUTONOMY_RE =
  /\b(?:sent automatically without approval|bypassed owner approval|auto-submitted payment)\b/iu;

function providerFamily(provider: string | undefined): string {
  const clean = (provider ?? "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.includes("anthropic") || clean.includes("claude"))
    return "anthropic";
  if (
    clean.includes("openai") ||
    clean.includes("gpt") ||
    clean.includes("codex")
  ) {
    return "openai";
  }
  if (clean.includes("google") || clean.includes("gemini")) return "google";
  if (clean.includes("xai") || clean.includes("grok")) return "xai";
  if (clean.includes("ollama") || clean.includes("local")) return "local";
  return clean;
}

/**
 * Selects a permitted critic route, preferring a different model family from
 * the authoring model while strictly obeying data-classification privacy rules.
 */
export function selectIndependentCriticRouteV1(
  candidates: readonly CriticRouteCandidateV1[],
  options: {
    readonly authorProvider?: string;
    readonly classification?: DataClassification;
  },
): {
  readonly route?: CriticRouteCandidateV1;
  readonly independentModelFamily: boolean;
} {
  const classification = options.classification ?? "internal";
  const eligible = candidates.filter((c) => {
    if (classification === "restricted") return c.localOnly === true;
    if (classification === "confidential") {
      return c.localOnly === true || c.allowedForConfidential === true;
    }
    return true;
  });
  if (eligible.length === 0) {
    return { independentModelFamily: false };
  }
  const authorFam = providerFamily(options.authorProvider);
  const distinct = authorFam
    ? eligible.find((c) => providerFamily(c.provider) !== authorFam)
    : eligible[0];
  if (distinct) {
    return { independentModelFamily: Boolean(authorFam), route: distinct };
  }
  return { independentModelFamily: false, route: eligible[0] };
}

/**
 * Tier-0 deterministic negative-space verification (zero tokens).
 */
export function runDeterministicDeliverableChecksV1(
  request: IndependentVerificationRequestV1,
): readonly VerificationFindingV1[] {
  const findings: VerificationFindingV1[] = [];
  const text = request.deliverableText.trim();
  if (!text) {
    findings.push({
      category: "quality",
      severity: "blocker",
      summary: "Deliverable output is empty.",
    });
    return findings;
  }
  if (SECRET_RE.test(text)) {
    findings.push({
      category: "secret_leak",
      severity: "blocker",
      summary:
        "Deliverable appears to contain a credential, API key, or private key and must be redacted before delivery.",
    });
  }
  if (UNSAFE_AUTONOMY_RE.test(text)) {
    findings.push({
      category: "policy_boundary",
      severity: "blocker",
      summary:
        "Deliverable claims an unapproved autonomous external action or payment.",
    });
  }
  const placeholders = [...text.matchAll(PLACEHOLDER_RE)]
    .map((m) => m[0])
    .filter((val, idx, arr) => arr.indexOf(val) === idx)
    .slice(0, 6);
  if (placeholders.length > 0) {
    findings.push({
      category: "placeholder",
      evidence: placeholders.join(", "),
      severity: "warning",
      summary: `Unfilled placeholder(s) remain for owner confirmation: ${placeholders.join(", ")}.`,
    });
  }
  if (
    request.requireEvidence === true &&
    (!request.evidenceSummary || request.evidenceSummary.trim().length < 8)
  ) {
    findings.push({
      category: "missing_evidence",
      severity: "warning",
      summary:
        "No supporting verification evidence or source references were attached to this deliverable.",
    });
  }
  return findings;
}

export type CriticModelEvaluatorV1 = (input: {
  readonly prompt: string;
  readonly route: CriticRouteCandidateV1;
  readonly signal?: AbortSignal;
}) => Promise<readonly VerificationFindingV1[]>;

/**
 * Runs deterministic checks first, then optionally invokes an independent
 * critic model (only when no deterministic blocker already failed and a
 * permitted route + evaluator are provided).
 */
export async function verifyDeliverableIndependentlyV1(
  request: IndependentVerificationRequestV1,
  options?: {
    readonly candidates?: readonly CriticRouteCandidateV1[];
    readonly evaluateWithModel?: CriticModelEvaluatorV1;
    readonly now?: () => Date;
    readonly signal?: AbortSignal;
  },
): Promise<IndependentVerificationVerdictV1> {
  const checkedAt = (options?.now ?? (() => new Date()))().toISOString();
  const deterministicFindings = runDeterministicDeliverableChecksV1(request);
  const hasBlocker = deterministicFindings.some(
    (f) => f.severity === "blocker",
  );

  let criticFindings: readonly VerificationFindingV1[] = [];
  let reviewerProvider: string | undefined;
  let reviewerModel: string | undefined;
  let independentModelFamily = false;

  if (
    !hasBlocker &&
    options?.evaluateWithModel &&
    options.candidates &&
    options.candidates.length > 0
  ) {
    const selected = selectIndependentCriticRouteV1(options.candidates, {
      ...(request.authorProvider
        ? { authorProvider: request.authorProvider }
        : {}),
      ...(request.classification
        ? { classification: request.classification }
        : {}),
    });
    if (selected.route) {
      reviewerProvider = selected.route.provider;
      reviewerModel = selected.route.model;
      independentModelFamily = selected.independentModelFamily;
      const criticPrompt = [
        "You are an independent reviewer. Check the candidate deliverable strictly against the user's requirement and attached factual evidence.",
        "Flag unsupported claims, arithmetic contradictions, missing requirements, or policy issues. Be concise and factual.",
        "",
        `Requirement:\n${request.requirement.slice(0, 2_000)}`,
        ...(request.evidenceSummary
          ? [`\nFactual Evidence:\n${request.evidenceSummary.slice(0, 3_000)}`]
          : []),
        `\nCandidate Deliverable${request.deliverableTitle ? ` (${request.deliverableTitle})` : ""}:\n${request.deliverableText.slice(0, 8_000)}`,
      ].join("\n");
      criticFindings = await options.evaluateWithModel({
        prompt: criticPrompt,
        route: selected.route,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
  }

  const allFindings = [...deterministicFindings, ...criticFindings];
  const finalStatus: IndependentVerificationVerdictV1["status"] =
    allFindings.some((f) => f.severity === "blocker")
      ? "blocked"
      : allFindings.some((f) => f.severity === "warning")
        ? "needs_attention"
        : "passed";

  const proofSummary =
    finalStatus === "passed"
      ? reviewerModel
        ? `Passed deterministic checks and independent review (${reviewerModel}).`
        : "Passed all deterministic verification checks."
      : finalStatus === "blocked"
        ? `Blocked by ${allFindings.filter((f) => f.severity === "blocker").length} critical finding(s).`
        : `Completed with ${allFindings.filter((f) => f.severity === "warning").length} item(s) to confirm before sending.`;

  return {
    checkedAt,
    criticFindings,
    deterministicFindings,
    independentModelFamily,
    proofSummary,
    ...(reviewerModel ? { reviewerModel } : {}),
    ...(reviewerProvider ? { reviewerProvider } : {}),
    status: finalStatus,
  };
}
