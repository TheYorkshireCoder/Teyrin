import {
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  assertSha256,
  isRecord,
} from "./v2.js";

/** Provider-neutral contract for the main-owned iterative public-web tools. */
export const WEB_RESEARCH_V1_CONTRACT_VERSION = "2026-08-31" as const;

/** Lower-trust model input. Network destinations remain main-owned. */
export interface WebSearchArgumentsV1 {
  readonly domains?: readonly string[];
  readonly maxResults?: number;
  readonly query: string;
  readonly recencyDays?: number;
}

/** Lower-trust model input. Fetch accepts either a main-issued resultId or an explicit public HTTPS pageUrl/url. */
export interface WebFetchArgumentsV1 {
  readonly maxContentCharacters?: number;
  readonly pageUrl?: string;
  readonly resultId?: string;
  readonly url?: string;
}

/** Main-normalized options whose complete value participates in consent. */
export interface WebSearchOptionsV1 {
  readonly domains: readonly string[];
  readonly maxResults: number;
  readonly recencyDays?: number;
}

/** Safe model-visible search result. It contains no provider URL. */
export interface WebSearchResultV1 {
  readonly contractVersion: typeof WEB_RESEARCH_V1_CONTRACT_VERSION;
  readonly resultId: string;
  readonly snippet: string;
  readonly sourceId: string;
  readonly title: string;
  readonly versionId: string;
}

/** Safe model-visible fetched result. Citation authority stays in main memory. */
export interface WebFetchResultV1 {
  readonly content: string;
  readonly contentHash: string;
  readonly contractVersion: typeof WEB_RESEARCH_V1_CONTRACT_VERSION;
  readonly contentType: string;
  readonly extractionVersion: string;
  readonly kind: "fetched_public_source";
  readonly resultId: string;
  readonly rawContentHash: string;
  readonly sourceId: string;
  readonly title: string;
  readonly truncated: boolean;
  readonly versionId: string;
}

export function assertWebSearchArgumentsV1(
  value: unknown,
): asserts value is WebSearchArgumentsV1 {
  if (!isRecord(value))
    throw new TypeError("Web search arguments are required.");
  if (JSON.stringify(value).length > 4_096) {
    throw new TypeError("Web search arguments are too large.");
  }
  assertExactKeys(
    value,
    ["domains", "maxResults", "query", "recencyDays"],
    "Web search arguments",
  );
  if (
    typeof value.query !== "string" ||
    value.query.trim().length === 0 ||
    value.query.length > 1_000
  ) {
    throw new TypeError("Web search query is invalid.");
  }
  if (value.maxResults !== undefined) {
    assertPositiveInteger(value.maxResults, "Web search maxResults");
    if (value.maxResults > 10)
      throw new TypeError("Web search maxResults is too large.");
  }
  if (value.recencyDays !== undefined) {
    assertPositiveInteger(value.recencyDays, "Web search recencyDays");
    if (value.recencyDays > 365)
      throw new TypeError("Web search recencyDays is too large.");
  }
  if (value.domains !== undefined) {
    assertDomains(value.domains);
  }
}

export function assertWebFetchArgumentsV1(
  value: unknown,
): asserts value is WebFetchArgumentsV1 {
  if (!isRecord(value))
    throw new TypeError("Web fetch arguments are required.");
  assertExactKeys(
    value,
    ["maxContentCharacters", "pageUrl", "resultId", "url"],
    "Web fetch arguments",
  );
  const targetCount =
    Number(value.resultId !== undefined) +
    Number(value.pageUrl !== undefined) +
    Number(value.url !== undefined);
  if (targetCount !== 1) {
    throw new TypeError(
      "Web fetch arguments require exactly one of resultId, pageUrl, or url.",
    );
  }
  if (value.resultId !== undefined) {
    assertIdentifier(value.resultId, "Web fetch resultId");
  }
  if (value.pageUrl !== undefined) {
    assertPublicHttpsFetchUrlArgument(value.pageUrl);
  }
  if (value.url !== undefined) {
    assertPublicHttpsFetchUrlArgument(value.url);
  }
  if (value.maxContentCharacters !== undefined) {
    assertPositiveInteger(
      value.maxContentCharacters,
      "Web fetch maxContentCharacters",
    );
    if (value.maxContentCharacters > 24_000) {
      throw new TypeError("Web fetch content limit is too large.");
    }
  }
}

function assertPublicHttpsFetchUrlArgument(
  value: unknown,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length < 10 ||
    value.length > 2_048 ||
    !/^https:\/\//iu.test(value)
  ) {
    throw new TypeError("Web fetch url must be a public HTTPS URL.");
  }
  if (
    Array.from(value).some(
      (character) => character === "\\" || character.charCodeAt(0) <= 0x1f,
    )
  ) {
    throw new TypeError("Web fetch url contains invalid characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("Web fetch url is invalid.");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.hash ||
    !parsed.hostname
  ) {
    throw new TypeError("Web fetch url must be a canonical public HTTPS URL.");
  }
}

export function assertWebSearchOptionsV1(
  value: unknown,
): asserts value is WebSearchOptionsV1 {
  if (!isRecord(value)) throw new TypeError("Web search options are required.");
  assertExactKeys(
    value,
    ["domains", "maxResults", "recencyDays"],
    "Web search options",
  );
  assertPositiveInteger(value.maxResults, "Web search maxResults");
  if (value.maxResults > 10) {
    throw new TypeError("Web search maxResults is too large.");
  }
  if (value.recencyDays !== undefined) {
    assertPositiveInteger(value.recencyDays, "Web search recencyDays");
    if (value.recencyDays > 365)
      throw new TypeError("Web search recencyDays is too large.");
  }
  assertDomains(value.domains);
}

export function assertWebSearchResultV1(
  value: unknown,
): asserts value is WebSearchResultV1 {
  if (!isRecord(value)) throw new TypeError("Web search result is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "resultId",
      "snippet",
      "sourceId",
      "title",
      "versionId",
    ],
    "Web search result",
  );
  if (value.contractVersion !== WEB_RESEARCH_V1_CONTRACT_VERSION)
    throw new TypeError("Unsupported web search result contract.");
  assertIdentifier(value.resultId, "Web search resultId");
  assertIdentifier(value.sourceId, "Web search sourceId");
  assertIdentifier(value.versionId, "Web search versionId");
  for (const key of ["snippet", "title"] as const) {
    if (
      typeof value[key] !== "string" ||
      value[key].trim().length === 0 ||
      value[key].length > 24_000
    ) {
      throw new TypeError(`Web search ${key} is invalid.`);
    }
  }
}

export function assertWebFetchResultV1(
  value: unknown,
): asserts value is WebFetchResultV1 {
  if (!isRecord(value)) throw new TypeError("Web fetch result is required.");
  assertExactKeys(
    value,
    [
      "content",
      "contentHash",
      "contractVersion",
      "contentType",
      "extractionVersion",
      "kind",
      "resultId",
      "rawContentHash",
      "sourceId",
      "title",
      "truncated",
      "versionId",
    ],
    "Web fetch result",
  );
  if (value.contractVersion !== WEB_RESEARCH_V1_CONTRACT_VERSION)
    throw new TypeError("Unsupported web fetch result contract.");
  if (value.kind !== "fetched_public_source")
    throw new TypeError("Web fetch result kind is unsupported.");
  assertIdentifier(value.resultId, "Web fetch resultId");
  assertIdentifier(value.sourceId, "Web fetch sourceId");
  assertIdentifier(value.versionId, "Web fetch versionId");
  assertSha256(value.contentHash, "Web fetch content hash");
  assertSha256(value.rawContentHash, "Web fetch raw content hash");
  if (typeof value.contentType !== "string" || value.contentType.length > 128) {
    throw new TypeError("Web fetch content type is invalid.");
  }
  if (
    typeof value.extractionVersion !== "string" ||
    value.extractionVersion.length === 0 ||
    value.extractionVersion.length > 64
  ) {
    throw new TypeError("Web fetch extraction version is invalid.");
  }
  if (typeof value.truncated !== "boolean") {
    throw new TypeError("Web fetch truncation metadata is invalid.");
  }
  if (
    typeof value.title !== "string" ||
    value.title.trim().length === 0 ||
    value.title.length > 300
  ) {
    throw new TypeError("Web fetch title is invalid.");
  }
  if (
    typeof value.content !== "string" ||
    value.content.length === 0 ||
    value.content.length > 24_000
  ) {
    throw new TypeError("Web fetch content is invalid.");
  }
}

function assertDomains(value: unknown): asserts value is readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length > 5 ||
    value.some(
      (domain) =>
        typeof domain !== "string" ||
        domain.length === 0 ||
        domain.length > 253 ||
        !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(domain) ||
        domain.includes(".."),
    )
  ) {
    throw new TypeError("Web search domains are invalid.");
  }
}
