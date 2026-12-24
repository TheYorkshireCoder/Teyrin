import type { DataClassification } from "./memory.js";
import {
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  assertSha256,
  isRecord,
} from "./v2.js";

export const EVIDENCE_PLAN_V1_CONTRACT_VERSION = "2026-08-31" as const;
export const WEB_RESEARCH_CONSENT_POLICY_VERSION =
  "web-research-consent-v1" as const;

export type AssistantIntentV1 = "auto" | "chat" | "research" | "work";
export type WebResearchPreference = "ask" | "automatic" | "off";
export type EvidencePlanPublicWeb = "ask" | "none" | "search";
export type EvidencePlanWorkspace = "approved" | "none";
export type EvidencePlanReasonCode =
  | "automatic_web_available"
  | "confidential_query_denied"
  | "explicit_web_search"
  | "preference_off"
  | "repository_review_only"
  | "research_not_configured"
  | "web_consent_required";

export interface EvidencePlanLimitsV1 {
  readonly maxBytes: number;
  readonly maxCostMilliUsd: number;
  readonly maxRequests: number;
  readonly maxResults: number;
  readonly timeoutMs: number;
}

/** Safe main-owned decision summary. Raw query text is deliberately excluded. */
export interface EvidencePlanDecisionV1 {
  readonly consentPolicyVersion: typeof WEB_RESEARCH_CONSENT_POLICY_VERSION;
  readonly contractVersion: typeof EVIDENCE_PLAN_V1_CONTRACT_VERSION;
  readonly freshnessHorizonSeconds: number;
  readonly limits: EvidencePlanLimitsV1;
  readonly publicWeb: EvidencePlanPublicWeb;
  readonly queryClassification: DataClassification;
  /** SHA-256 of the complete canonical query/options approval arguments. */
  readonly argumentsHash?: string;
  readonly reasonCode: EvidencePlanReasonCode;
  readonly researchProfileId?: string;
  readonly workspace: EvidencePlanWorkspace;
}

export interface ResearchEndpointProfileV1 {
  readonly acceptedQueryClassifications: readonly DataClassification[];
  readonly allowedPaths: readonly string[];
  readonly contractVersion: typeof EVIDENCE_PLAN_V1_CONTRACT_VERSION;
  readonly id: string;
  readonly limits: EvidencePlanLimitsV1;
  readonly origin: string;
  readonly residency: string;
  readonly zeroRetention: boolean;
}

export function assertEvidencePlanDecisionV1(
  value: unknown,
): asserts value is EvidencePlanDecisionV1 {
  if (!isRecord(value)) throw new TypeError("Evidence plan is required.");
  assertExactKeys(
    value,
    [
      "consentPolicyVersion",
      "contractVersion",
      "freshnessHorizonSeconds",
      "limits",
      "publicWeb",
      "queryClassification",
      "argumentsHash",
      "reasonCode",
      "researchProfileId",
      "workspace",
    ],
    "Evidence plan",
  );
  if (value.contractVersion !== EVIDENCE_PLAN_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported evidence-plan contract.");
  }
  if (value.consentPolicyVersion !== WEB_RESEARCH_CONSENT_POLICY_VERSION) {
    throw new TypeError("Unsupported web-research consent policy.");
  }
  if (!isRecord(value.limits)) {
    throw new TypeError("Evidence plan limits are required.");
  }
  assertExactKeys(
    value.limits,
    ["maxBytes", "maxCostMilliUsd", "maxRequests", "maxResults", "timeoutMs"],
    "Evidence plan limits",
  );
  const maxBytes = value.limits.maxBytes;
  const maxCostMilliUsd = value.limits.maxCostMilliUsd;
  const maxRequests = value.limits.maxRequests;
  const maxResults = value.limits.maxResults;
  const timeoutMs = value.limits.timeoutMs;
  assertPositiveInteger(maxBytes, "Evidence plan maxBytes");
  assertPositiveInteger(maxCostMilliUsd, "Evidence plan maxCostMilliUsd");
  assertPositiveInteger(maxRequests, "Evidence plan maxRequests");
  assertPositiveInteger(maxResults, "Evidence plan maxResults");
  assertPositiveInteger(timeoutMs, "Evidence plan timeoutMs");
  if (
    maxBytes > 2_000_000 ||
    maxCostMilliUsd > 100 ||
    maxRequests > 4 ||
    maxResults > 10 ||
    timeoutMs > 30_000
  ) {
    throw new TypeError("Evidence plan limits exceed approved ceilings.");
  }
  assertPositiveInteger(
    value.freshnessHorizonSeconds,
    "Evidence plan freshness horizon",
  );
  if (value.freshnessHorizonSeconds > 86_400) {
    throw new TypeError("Evidence plan freshness horizon is too long.");
  }
  if (!["ask", "none", "search"].includes(String(value.publicWeb))) {
    throw new TypeError("Evidence plan public-web decision is unsupported.");
  }
  if (!["approved", "none"].includes(String(value.workspace))) {
    throw new TypeError("Evidence plan workspace decision is unsupported.");
  }
  if (
    !["public", "internal", "confidential", "restricted"].includes(
      String(value.queryClassification),
    )
  ) {
    throw new TypeError("Evidence plan query classification is unsupported.");
  }
  if (
    ![
      "automatic_web_available",
      "confidential_query_denied",
      "explicit_web_search",
      "preference_off",
      "repository_review_only",
      "research_not_configured",
      "web_consent_required",
    ].includes(String(value.reasonCode))
  ) {
    throw new TypeError("Evidence plan reason is unsupported.");
  }
  if (value.argumentsHash !== undefined) {
    assertSha256(value.argumentsHash, "Evidence plan arguments hash");
  }
  if (value.researchProfileId !== undefined) {
    assertIdentifier(value.researchProfileId, "Evidence plan research profile");
  }
  if (
    (value.publicWeb === "ask" || value.publicWeb === "search") &&
    (!value.argumentsHash || !value.researchProfileId)
  ) {
    throw new TypeError(
      "An active evidence plan requires an arguments hash and research profile.",
    );
  }
}

export function assertResearchEndpointProfileV1(
  value: unknown,
): asserts value is ResearchEndpointProfileV1 {
  if (!isRecord(value)) {
    throw new TypeError("Research endpoint profile is required.");
  }
  assertExactKeys(
    value,
    [
      "acceptedQueryClassifications",
      "allowedPaths",
      "contractVersion",
      "id",
      "limits",
      "origin",
      "residency",
      "zeroRetention",
    ],
    "Research endpoint profile",
  );
  if (value.contractVersion !== EVIDENCE_PLAN_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported research endpoint profile contract.");
  }
  assertIdentifier(value.id, "Research endpoint profile id");
  if (typeof value.origin !== "string") {
    throw new TypeError("Research endpoint origin is required.");
  }
  const origin = new URL(value.origin);
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.port ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new TypeError(
      "Research endpoint origin must be a fixed HTTPS origin.",
    );
  }
  if (
    !Array.isArray(value.allowedPaths) ||
    value.allowedPaths.length === 0 ||
    value.allowedPaths.some(
      (path) =>
        typeof path !== "string" ||
        !/^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]{1,255}$/.test(path) ||
        path.includes("..") ||
        path.includes("//"),
    )
  ) {
    throw new TypeError("Research endpoint paths are invalid.");
  }
  if (
    !Array.isArray(value.acceptedQueryClassifications) ||
    value.acceptedQueryClassifications.length === 0 ||
    value.acceptedQueryClassifications.some(
      (classification) =>
        classification !== "public" && classification !== "internal",
    )
  ) {
    throw new TypeError("Research endpoint query classifications are invalid.");
  }
  if (typeof value.residency !== "string" || !value.residency.trim()) {
    throw new TypeError("Research endpoint residency is required.");
  }
  if (typeof value.zeroRetention !== "boolean") {
    throw new TypeError("Research endpoint retention policy is required.");
  }
  assertEvidencePlanDecisionV1({
    consentPolicyVersion: WEB_RESEARCH_CONSENT_POLICY_VERSION,
    contractVersion: EVIDENCE_PLAN_V1_CONTRACT_VERSION,
    freshnessHorizonSeconds: 1,
    limits: value.limits,
    publicWeb: "none",
    queryClassification: "public",
    reasonCode: "preference_off",
    workspace: "none",
  });
}
