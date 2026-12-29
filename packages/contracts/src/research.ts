import type { DataClassification } from "./memory.js";
import type { SourceCitation } from "./workspace.js";
import {
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  isRecord,
} from "./v2.js";

export const RESEARCH_CONTRACT_VERSION = "2026-08-13" as const;

export type ResearchMode = "deep" | "grounded" | "search";
export type ResearchProviderKind =
  "brave" | "duckduckgo" | "firecrawl" | "openrouter" | "perplexity" | "tavily";

/** Renderer-safe request: scope, credential and profile authority are main-owned. */
export interface ResearchRequest {
  readonly contractVersion: typeof RESEARCH_CONTRACT_VERSION;
  readonly domains?: readonly string[];
  readonly id: string;
  readonly mode: ResearchMode;
  readonly providerId: string;
  readonly query: string;
  readonly recencyDays?: number;
  readonly taskId: string;
}

export interface ResearchLimits {
  readonly maxBytes: number;
  readonly maxResults: number;
  readonly timeoutMs: number;
}

/** A lower-trust external source normalised to Teyrin's canonical citation shape. */
export interface ResearchEvidence {
  readonly citation: SourceCitation;
  readonly classification: DataClassification;
  readonly content: string;
  readonly provider: ResearchProviderKind;
  readonly score: number;
}

export type ResearchEvent =
  | { readonly detail: string; readonly type: "research.progress" }
  | { readonly evidence: ResearchEvidence; readonly type: "research.source" }
  | {
      readonly evidence: readonly ResearchEvidence[];
      readonly type: "research.completed";
    }
  | {
      /** What a search that runs a model cost, as the provider reported it. */
      readonly usage: ResearchUsage;
      readonly type: "research.usage";
    };

export interface ResearchUsage {
  readonly completionTokens: number;
  /** Undefined when the provider did not report a price. */
  readonly costUsd?: number;
  readonly model: string;
  readonly promptTokens: number;
}

export function assertResearchRequest(
  value: unknown,
): asserts value is ResearchRequest {
  if (!isRecord(value)) throw new TypeError("Research request is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "domains",
      "id",
      "mode",
      "providerId",
      "query",
      "recencyDays",
      "taskId",
    ],
    "Research request",
  );
  if (value.contractVersion !== RESEARCH_CONTRACT_VERSION) {
    throw new TypeError("Unsupported research contract version.");
  }
  for (const key of ["id", "providerId", "taskId"] as const) {
    assertIdentifier(value[key], `Research request ${key}`);
  }
  if (
    value.mode !== "search" &&
    value.mode !== "grounded" &&
    value.mode !== "deep"
  ) {
    throw new TypeError("Research request mode is unsupported.");
  }
  if (typeof value.query !== "string" || !value.query.trim()) {
    throw new TypeError("Research request query is required.");
  }
  if (value.query.length > 4_000) {
    throw new TypeError("Research request query exceeds approved limits.");
  }
  if (value.recencyDays !== undefined) {
    assertPositiveInteger(value.recencyDays, "Research request recencyDays");
    if (value.recencyDays > 365)
      throw new TypeError("Research request recencyDays is too large.");
  }
  if (value.domains !== undefined) {
    if (
      !Array.isArray(value.domains) ||
      value.domains.length > 5 ||
      value.domains.some(
        (domain) =>
          typeof domain !== "string" ||
          domain.length === 0 ||
          domain.length > 253 ||
          !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(domain) ||
          domain.includes(".."),
      )
    ) {
      throw new TypeError("Research request domains are invalid.");
    }
  }
}

export function assertResearchLimits(
  value: unknown,
): asserts value is ResearchLimits {
  if (!isRecord(value)) throw new TypeError("Research limits are required.");
  assertExactKeys(
    value,
    ["maxBytes", "maxResults", "timeoutMs"],
    "Research limits",
  );
  assertPositiveInteger(value.maxBytes, "Research maxBytes");
  assertPositiveInteger(value.maxResults, "Research maxResults");
  assertPositiveInteger(value.timeoutMs, "Research timeoutMs");
  if (
    value.maxBytes > 8_000_000 ||
    value.maxResults > 20 ||
    value.timeoutMs > 120_000
  ) {
    throw new TypeError(
      "Research limits exceed founder-alpha safety ceilings.",
    );
  }
}
