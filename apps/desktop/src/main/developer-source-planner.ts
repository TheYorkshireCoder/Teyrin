import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

/**
 * Chooses which connected workspace sources an ordinary chat question should
 * consult.
 *
 * Deterministic and main-owned. No model decides what to retrieve, so a prompt
 * cannot talk Teyrin into reading a source the workspace was not granted, and
 * the same question against the same grants always plans the same way. The
 * planner only ever narrows: it selects from grants that already exist and
 * explains, in plain English, both what it chose and what it left out.
 */

export type DeveloperSourceProviderV1 =
  "cloudflare" | "github" | "microsoft" | "notion" | "sentry" | "supabase";

export interface DeveloperSourceCandidateV1 {
  readonly classification: DataClassification;
  readonly displayName: string;
  readonly grantId: string;
  readonly provider: DeveloperSourceProviderV1;
  /** False when the grant is revoked or its evidence is no longer fresh. */
  readonly eligible: boolean;
}

export interface DeveloperSourceSelectionV1 {
  readonly grantId: string;
  readonly provider: DeveloperSourceProviderV1;
  readonly displayName: string;
  readonly reason: string;
}

export interface DeveloperSourceOmissionV1 {
  readonly displayName: string;
  readonly provider: DeveloperSourceProviderV1;
  readonly reason: string;
}

export interface DeveloperSourcePlanV1 {
  readonly omissions: readonly DeveloperSourceOmissionV1[];
  readonly selected: readonly DeveloperSourceSelectionV1[];
  /** One line the composer can show without opening the trace. */
  readonly summary: string;
}

/** The most sources one question may consult, to keep context bounded. */
const MAX_SELECTED = 4;

const CLASSIFICATION_RANK: Readonly<Record<DataClassification, number>> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

/**
 * Signals that a question is about a provider's subject matter. These describe
 * what a person would mean, not what an API offers, so "why is checkout
 * failing" reaches runtime evidence without naming Sentry.
 */
const SIGNALS: Readonly<
  Record<
    DeveloperSourceProviderV1,
    { readonly pattern: RegExp; readonly topic: string }
  >
> = {
  cloudflare: {
    pattern:
      /\b(deploy(?:ed|ment)?|rollout|release[sd]?\s+to|worker|pages|environment|production|staging|dns|route|cdn|edge)\b/i,
    topic: "what is deployed and how it is configured",
  },
  github: {
    pattern:
      /\b(code|commit|branch|pull\s*request|pr\b|merge|diff|repo(?:sitory)?|function|class|module|refactor|implement(?:ation)?|ci\b|build|test[sd]?|check[sd]?)\b/i,
    topic: "the code and its checks",
  },
  microsoft: {
    pattern:
      /\b(email|mail|inbox|outlook|document|spreadsheet|onedrive|sharepoint|attachment|meeting notes?)\b/i,
    topic: "your documents and mail",
  },
  notion: {
    pattern:
      /\b(requirement|spec(?:ification)?|decision|roadmap|acceptance|criteria|ticket|epic|brief|agreed)\b/i,
    topic: "the requirements you agreed",
  },
  sentry: {
    pattern:
      /\b(error|exception|crash|failing|failure|broken|bug|incident|stack\s*trace|regression|outage|500|timeout|latency)\b/i,
    topic: "what is failing in production",
  },
  supabase: {
    pattern:
      /\b(schema|table|column|migration|rls|row.level|polic(?:y|ies)|database|query|index|constraint|view)\b/i,
    topic: "the database structure and its policies",
  },
};

/**
 * Questions that ask about system behaviour broadly rather than one subject.
 * These justify reaching for more than the single best-matching source.
 */
const BROAD_QUESTION =
  /\b(why|how come|what happened|diagnose|investigate|safe to ship|ready to release|review|explain)\b/i;

export function planDeveloperSources(input: {
  readonly candidates: readonly DeveloperSourceCandidateV1[];
  readonly prompt: string;
  /** Highest classification this request may carry outward. */
  readonly requestCeiling: DataClassification;
}): DeveloperSourcePlanV1 {
  const prompt = input.prompt.replace(/\s+/gu, " ").trim().slice(0, 2_000);
  const broad = BROAD_QUESTION.test(prompt);
  const selected: DeveloperSourceSelectionV1[] = [];
  const omissions: DeveloperSourceOmissionV1[] = [];

  // Deterministic order: a set of grants always plans the same way regardless
  // of the order the store happened to return them in.
  const ordered = [...input.candidates].sort((left, right) =>
    `${left.provider}:${left.grantId}` < `${right.provider}:${right.grantId}`
      ? -1
      : 1,
  );

  for (const candidate of ordered) {
    if (!candidate.eligible) {
      omissions.push({
        displayName: candidate.displayName,
        provider: candidate.provider,
        reason:
          "Its evidence is no longer current, so Teyrin did not use it for this answer.",
      });
      continue;
    }
    if (
      CLASSIFICATION_RANK[candidate.classification] >
      CLASSIFICATION_RANK[input.requestCeiling]
    ) {
      omissions.push({
        displayName: candidate.displayName,
        provider: candidate.provider,
        reason: `It holds ${candidate.classification} material, above what this request may carry.`,
      });
      continue;
    }
    const signal = SIGNALS[candidate.provider];
    if (!signal.pattern.test(prompt)) {
      omissions.push({
        displayName: candidate.displayName,
        provider: candidate.provider,
        reason: "The question did not appear to be about it.",
      });
      continue;
    }
    if (selected.length >= MAX_SELECTED) {
      omissions.push({
        displayName: candidate.displayName,
        provider: candidate.provider,
        reason: "Teyrin had already selected enough sources for one question.",
      });
      continue;
    }
    selected.push({
      displayName: candidate.displayName,
      grantId: candidate.grantId,
      provider: candidate.provider,
      reason: `The question touches ${signal.topic}.`,
    });
  }

  // A broad question with no keyword match is still answerable from the code
  // the workspace was granted, which is the common case for "why is this
  // failing" before anyone has named a subsystem.
  if (selected.length === 0 && broad) {
    const fallback = ordered.find(
      (candidate) =>
        candidate.eligible &&
        candidate.provider === "github" &&
        CLASSIFICATION_RANK[candidate.classification] <=
          CLASSIFICATION_RANK[input.requestCeiling],
    );
    if (fallback) {
      selected.push({
        displayName: fallback.displayName,
        grantId: fallback.grantId,
        provider: fallback.provider,
        reason:
          "The question is open-ended, so Teyrin started from the code this workspace can read.",
      });
      const index = omissions.findIndex(
        (omission) => omission.displayName === fallback.displayName,
      );
      if (index >= 0) omissions.splice(index, 1);
    }
  }

  return {
    omissions,
    selected,
    summary: summarise(selected, omissions.length),
  };
}

function summarise(
  selected: readonly DeveloperSourceSelectionV1[],
  omitted: number,
): string {
  if (selected.length === 0) {
    return omitted > 0
      ? "No connected source matched this question."
      : "No sources are connected to this workspace.";
  }
  const names = selected.map((item) => item.displayName);
  const list =
    names.length === 1
      ? names[0]!
      : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
  return `Using ${list}.`;
}
