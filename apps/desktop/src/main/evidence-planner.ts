import type {
  AssistantIntentV1,
  DataClassification,
  EvidencePlanDecisionV1,
  ResearchProviderKind,
  WebResearchPreference,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import { webSearchArgumentsHash } from "./web-research-session.js";

const EVIDENCE_PLAN_V1_CONTRACT_VERSION = "2026-08-31" as const;
const WEB_RESEARCH_CONSENT_POLICY_VERSION = "web-research-consent-v1" as const;

export interface PreparedEvidencePlan {
  readonly decision: EvidencePlanDecisionV1;
  /** Main-only execution material. Never return this through renderer IPC. */
  readonly query?: string;
}

export interface EvidencePlanningInput {
  readonly configuredResearchProfiles: readonly ResearchProviderKind[];
  /** Trusted main-derived classification; renderer hints may only raise it. */
  readonly classification?: DataClassification;
  readonly intent: AssistantIntentV1;
  readonly preference: WebResearchPreference;
  readonly prompt: string;
  readonly requestedResearchProfile?: "auto" | ResearchProviderKind;
}

const LIMITS = {
  maxBytes: 500_000,
  maxCostMilliUsd: 25,
  maxRequests: 4,
  maxResults: 5,
  timeoutMs: 20_000,
} as const;

const EXPLICIT_WEB =
  /\b(?:search|browse|look(?:\s+(?:this|it))?\s+up)\b|\b(?:check|find)\b.{0,48}\b(?:web|internet|online|sources?|current\s+information|latest\s+(?:news|updates?|information))\b|\bweb\s+search\b/i;
const COMPETITOR_COMPARISON =
  /\b(compare|comparison|benchmark|versus|vs\.?)\b.{0,80}\b(competitors?|alternatives?|market|products?|apps?|tools?)\b|\bcompetitor(?:s|'s)?\b.{0,40}\b(?:analysis|comparison|research|review)\b/i;
const PUBLIC_COMPARISON_DENIAL =
  /\b(?:do not|don't|dont|never|avoid|exclude)\b.{0,80}\b(?:compar\w*|benchmark\w*|competitors?|alternatives?|market|web|internet|search|browse)\b|\bwithout\b.{0,48}\b(?:compar\w*|competitors?|market|web|internet|search|browsing)\b|\bno\s+(?:public|web|internet|competitor|market)\b/i;
const RESTRICTED_SIGNAL =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|bearer)\s*[:=]\s*\S+/i;
const CONFIDENTIAL_SIGNAL =
  /\b(confidential|restricted|internal only|do not share|under nda|client secret|private client|personal health|medical record|payroll)\b/i;

export function prepareEvidencePlan(
  input: EvidencePlanningInput,
): PreparedEvidencePlan {
  const prompt = input.prompt.replace(/\s+/g, " ").trim().slice(0, 1_000);
  const queryClassification = maxClassification(
    classifyQuery(prompt),
    input.classification ?? "internal",
  );
  const base = {
    consentPolicyVersion: WEB_RESEARCH_CONSENT_POLICY_VERSION,
    contractVersion: EVIDENCE_PLAN_V1_CONTRACT_VERSION,
    freshnessHorizonSeconds: 3_600,
    limits: LIMITS,
    queryClassification,
  } as const;
  const explicitWebLanguage = EXPLICIT_WEB.test(prompt);
  const explicit =
    input.intent === "research" ||
    explicitWebLanguage ||
    COMPETITOR_COMPARISON.test(prompt);
  const workspaceDecision: "approved" | "none" =
    input.intent === "work" ? "approved" : "none";

  if (
    queryClassification === "confidential" ||
    queryClassification === "restricted"
  ) {
    return validated({
      decision: {
        ...base,
        publicWeb: "none",
        reasonCode: "confidential_query_denied",
        workspace: workspaceDecision,
      },
    });
  }
  if (input.preference === "off" && !explicitWebLanguage) {
    return validated({
      decision: {
        ...base,
        publicWeb: "none",
        reasonCode: "preference_off",
        workspace: workspaceDecision,
      },
    });
  }

  const profileId = resolveResearchProfile(input, explicit);
  if (!profileId) {
    return validated({
      decision: {
        ...base,
        publicWeb: "none",
        reasonCode: "research_not_configured",
        workspace: workspaceDecision,
      },
    });
  }
  const active = {
    ...base,
    argumentsHash: webSearchArgumentsHash(prompt, {
      domains: [],
      maxResults: LIMITS.maxResults,
    }),
    researchProfileId: profileId,
    workspace: workspaceDecision,
  } as const;
  if (explicit) {
    return validated({
      decision: {
        ...active,
        publicWeb: "search",
        reasonCode: "explicit_web_search",
      },
      query: prompt,
    });
  }
  if (input.preference === "ask") {
    return validated({
      decision: {
        ...active,
        publicWeb: "ask",
        reasonCode: "web_consent_required",
      },
      query: prompt,
    });
  }
  return validated({
    decision: {
      ...active,
      publicWeb: "search",
      reasonCode: "automatic_web_available",
    },
    query: prompt,
  });
}

/**
 * Public evidence belongs in a repository review only when the person asked
 * for a market or competitor comparison. The general chat preference may
 * enable automatic web research for an ordinary question, but applying that
 * decision unchanged to a code review pollutes private source analysis with
 * unrelated search results.
 */
export function requestsPublicComparison(prompt: string): boolean {
  const text = prompt.replace(/\s+/gu, " ").trim().slice(0, 2_000);
  return (
    COMPETITOR_COMPARISON.test(text) && !PUBLIC_COMPARISON_DENIAL.test(text)
  );
}

/** Keep ordinary repository analysis scoped to its frozen source snapshot. */
export function suppressWebForRepositoryReview(
  prepared: PreparedEvidencePlan,
  prompt: string,
): PreparedEvidencePlan {
  if (
    prepared.decision.publicWeb === "none" ||
    requestsPublicComparison(prompt)
  ) {
    return prepared;
  }
  return validated({
    decision: {
      ...prepared.decision,
      publicWeb: "none",
      reasonCode: "repository_review_only",
      argumentsHash: undefined,
      researchProfileId: undefined,
    },
  });
}

export function approvePreparedEvidencePlan(
  prepared: PreparedEvidencePlan,
): PreparedEvidencePlan {
  if (prepared.decision.publicWeb !== "ask" || !prepared.query) return prepared;
  return validated({
    decision: {
      ...prepared.decision,
      publicWeb: "search",
      reasonCode: "automatic_web_available",
    },
    query: prepared.query,
  });
}

export function suppressWebForClassification(
  prepared: PreparedEvidencePlan,
  classification: DataClassification,
): PreparedEvidencePlan {
  if (classification !== "confidential" && classification !== "restricted") {
    return prepared;
  }
  if (prepared.decision.publicWeb === "none") return prepared;
  return validated({
    decision: {
      ...prepared.decision,
      publicWeb: "none",
      queryClassification: classification,
      reasonCode: "confidential_query_denied",
      argumentsHash: undefined,
      researchProfileId: undefined,
    },
  });
}

export function declinePreparedEvidencePlan(
  prepared: PreparedEvidencePlan,
): PreparedEvidencePlan {
  if (prepared.decision.publicWeb !== "ask") return prepared;
  return validated({
    decision: {
      ...prepared.decision,
      publicWeb: "none",
      reasonCode: "preference_off",
      argumentsHash: undefined,
      researchProfileId: undefined,
    },
  });
}

function maxClassification(
  left: DataClassification,
  right: DataClassification,
): DataClassification {
  const order: Record<DataClassification, number> = {
    public: 0,
    internal: 1,
    confidential: 2,
    restricted: 3,
  };
  return order[left] >= order[right] ? left : right;
}

function classifyQuery(prompt: string): DataClassification {
  if (RESTRICTED_SIGNAL.test(prompt)) return "restricted";
  if (CONFIDENTIAL_SIGNAL.test(prompt)) return "confidential";
  return "internal";
}

function resolveResearchProfile(
  input: EvidencePlanningInput,
  explicit: boolean,
): ResearchProviderKind | undefined {
  if (
    explicit &&
    input.requestedResearchProfile &&
    input.requestedResearchProfile !== "auto" &&
    input.configuredResearchProfiles.includes(input.requestedResearchProfile)
  ) {
    return input.requestedResearchProfile;
  }
  return input.configuredResearchProfiles[0];
}

function validated(prepared: PreparedEvidencePlan): PreparedEvidencePlan {
  return prepared;
}
