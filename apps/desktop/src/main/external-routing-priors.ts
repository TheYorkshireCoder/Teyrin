import { isSubscriptionBackedCliProvider } from "./external-engine-accounting.js";
import type { AvailableModelV1, ExternalModelPriorV1 } from "./model-routes.js";

/** Schema version for persisted external leaderboard & benchmark priors. */
export const EXTERNAL_ROUTING_PRIORS_SCHEMA_VERSION = 1 as const;

export const EXTERNAL_ROUTING_PRIORS_ATTRIBUTION =
  "OpenRouter Rankings Data API (CC BY 4.0) / Artificial Analysis Data API v2" as const;

const OPENROUTER_RANKINGS_CODING_URL =
  "https://openrouter.ai/api/v1/datasets/rankings-daily?category=programming&period=week";
const OPENROUTER_RANKINGS_WEEKLY_URL =
  "https://openrouter.ai/api/v1/datasets/rankings-daily?period=week";
const ARTIFICIAL_ANALYSIS_MODELS_URL =
  "https://artificialanalysis.ai/api/v2/language/models";

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_LAST_KNOWN_GOOD_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const MANUAL_REFRESH_COOLDOWN_MS = 60_000;
const MAX_STORED_ENTRIES = 500;
const MAX_AA_PAGES = 5;

const SAFE_MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u;
const DISALLOWED_VARIANT_MODEL_RE = /-abliterated\b|[:/]batch$/iu;
const STRIP_ROUTING_TAG_RE = /:(?:free|beta|extended|nitro|exacto|floor)$/iu;
const TRAILING_DATE_STAMP_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u;
/** Reasoning-effort suffixes that subscription CLIs append to model ids. */
const CLI_EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/iu;
/** Claude Code's moving aliases, which always mean the newest family model. */
const CLAUDE_CLI_FAMILY_ALIASES = new Set(["haiku", "opus", "sonnet"]);

export type ExternalPriorSourceIdV1 =
  "openrouter_rankings" | "artificial_analysis";

export interface ExternalModelPriorEntryV1 extends ExternalModelPriorV1 {
  readonly canonicalKey: string;
  readonly modelSlug: string;
  readonly providerSlug?: string;
  readonly sources: readonly ExternalPriorSourceIdV1[];
}

export interface ExternalRoutingPriorsSourceStatusV1 {
  readonly count?: number;
  readonly error?: string;
  readonly status: "error" | "ok" | "skipped" | "unconfigured";
  readonly updatedAt?: string;
}

export interface ExternalRoutingPriorsSnapshotV1 {
  readonly attribution: typeof EXTERNAL_ROUTING_PRIORS_ATTRIBUTION;
  readonly entries: readonly ExternalModelPriorEntryV1[];
  readonly expiresAt: string;
  readonly fetchedAt: string;
  readonly schemaVersion: typeof EXTERNAL_ROUTING_PRIORS_SCHEMA_VERSION;
  readonly sources: {
    readonly artificialAnalysis: ExternalRoutingPriorsSourceStatusV1;
    readonly openRouterRankings: ExternalRoutingPriorsSourceStatusV1;
  };
}

export interface ExternalRoutingPriorsStatusViewV1 {
  readonly attribution: typeof EXTERNAL_ROUTING_PRIORS_ATTRIBUTION;
  readonly enabled: boolean;
  readonly expiresAt?: string;
  readonly fetchedAt?: string;
  readonly fresh: boolean;
  readonly hasArtificialAnalysisKey: boolean;
  readonly hasOpenRouterKey: boolean;
  readonly sources: ExternalRoutingPriorsSnapshotV1["sources"];
  readonly topCodingModels: readonly ExternalModelPriorEntryV1[];
  readonly totalEntries: number;
}

export interface ExternalRoutingPriorsPersistenceV1 {
  loadExternalRoutingPriors(): Record<string, unknown> | undefined;
  saveExternalRoutingPriors(value: Record<string, unknown>): void;
}

export type ExternalPriorFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface ExternalPriorLookupIndexV1 {
  readonly byBareModel: ReadonlyMap<string, ExternalModelPriorEntryV1>;
  readonly byCanonicalKey: ReadonlyMap<string, ExternalModelPriorEntryV1>;
  readonly fetchedAt: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedFinite(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < min || value > max) return undefined;
  return value;
}

function parseNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

function normalizeProviderAlias(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return undefined;
  if (cleaned === "gemini" || cleaned === "google-ai-studio") return "google";
  if (cleaned === "xai" || cleaned === "x-ai") return "x-ai";
  return cleaned;
}

function normalizeModelPart(rawSlug: string): string {
  const withoutTag = rawSlug
    .trim()
    .toLowerCase()
    .replace(STRIP_ROUTING_TAG_RE, "");
  const withoutDate = withoutTag.replace(TRAILING_DATE_STAMP_RE, "");
  // Unify minor dot vs hyphen versions (`4.5` <-> `4-5`, `v3.2` <-> `v3-2`)
  let normalized = withoutDate;
  while (/(\d)\.(\d)/u.test(normalized)) {
    normalized = normalized.replace(/(\d)\.(\d)/gu, "$1-$2");
  }
  return normalized;
}

/**
 * Derives canonical lookup parts (`canonicalKey`, `providerSlug`, `modelSlug`)
 * across provider naming differences while never collapsing distinct model
 * variants (`mini`, `flash`, `lite`, `thinking`, `pro`, `coder`).
 */
export function normalizeExternalModelKey(
  rawSlug: string,
  explicitProvider?: string,
): {
  readonly canonicalKey: string;
  readonly modelSlug: string;
  readonly providerSlug?: string;
} {
  const trimmed = rawSlug.trim().replace(/^~/u, "");
  const slashIdx = trimmed.indexOf("/");
  const embeddedProvider =
    slashIdx > 0 ? trimmed.slice(0, slashIdx) : explicitProvider;
  const bareRaw = slashIdx > 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  const providerSlug = normalizeProviderAlias(embeddedProvider);
  const modelSlug = normalizeModelPart(bareRaw);
  const canonicalKey = providerSlug
    ? `${providerSlug}/${modelSlug}`
    : modelSlug;
  return {
    canonicalKey,
    modelSlug,
    ...(providerSlug ? { providerSlug } : {}),
  };
}

function newestClaudeFamilyEntry(
  family: string,
  index: ExternalPriorLookupIndexV1,
): ExternalModelPriorEntryV1 | undefined {
  const prefix = `claude-${family}-`;
  let newest: ExternalModelPriorEntryV1 | undefined;
  for (const entry of index.byCanonicalKey.values()) {
    if (
      entry.providerSlug !== undefined &&
      entry.providerSlug !== "anthropic"
    ) {
      continue;
    }
    if (!entry.modelSlug.startsWith(prefix)) continue;
    // Only plain versions (`claude-sonnet-5-5`), never variants such as
    // `-thinking`, so an alias never inherits a different model's ranking.
    if (!/^\d+(?:-\d+)*$/u.test(entry.modelSlug.slice(prefix.length))) {
      continue;
    }
    if (
      !newest ||
      entry.modelSlug.localeCompare(newest.modelSlug, "en", {
        numeric: true,
      }) > 0
    ) {
      newest = entry;
    }
  }
  return newest;
}

function findExternalPriorEntry(
  candidate: Pick<AvailableModelV1, "isLocal" | "model" | "providerId">,
  index: ExternalPriorLookupIndexV1,
): ExternalModelPriorEntryV1 | undefined {
  const normalized = normalizeExternalModelKey(
    candidate.model,
    candidate.providerId,
  );
  const exact = index.byCanonicalKey.get(normalized.canonicalKey);
  if (exact) return exact;
  // On-device weights are quantised and judged by Teyrin's own local
  // benchmarks, never by a cloud model's leaderboard position or price.
  if (candidate.isLocal === true || candidate.providerId === "ollama") {
    return undefined;
  }
  const bare = index.byBareModel.get(normalized.modelSlug);
  if (bare) return bare;
  if (!isSubscriptionBackedCliProvider(candidate.providerId)) return undefined;
  const withoutEffort = normalized.modelSlug.replace(CLI_EFFORT_SUFFIX_RE, "");
  if (withoutEffort !== normalized.modelSlug) {
    const byBase = index.byBareModel.get(withoutEffort);
    if (byBase) return byBase;
  }
  if (
    candidate.providerId === "claude-cli" &&
    CLAUDE_CLI_FAMILY_ALIASES.has(withoutEffort)
  ) {
    return newestClaudeFamilyEntry(withoutEffort, index);
  }
  return undefined;
}

/**
 * Matches a Teyrin candidate against indexed external priors.
 * Disallows leakage onto `-abliterated` or `:batch` endpoints and onto local
 * models; subscription CLI ids are matched without their effort suffix, and
 * Claude Code's `sonnet` / `opus` / `haiku` aliases resolve to the newest
 * plain family release.
 */
export function matchExternalPriorForModel(
  candidate: Pick<AvailableModelV1, "isLocal" | "model" | "providerId">,
  index: ExternalPriorLookupIndexV1 | undefined,
): ExternalModelPriorV1 | undefined {
  if (!index) return undefined;
  if (DISALLOWED_VARIANT_MODEL_RE.test(candidate.model)) {
    return undefined;
  }
  const matched = findExternalPriorEntry(candidate, index);
  if (!matched) return undefined;
  return {
    ...(matched.codingRank !== undefined
      ? { codingRank: matched.codingRank }
      : {}),
    ...(matched.codingShare !== undefined
      ? { codingShare: matched.codingShare }
      : {}),
    ...(matched.overallRank !== undefined
      ? { overallRank: matched.overallRank }
      : {}),
    ...(matched.intelligenceIndex !== undefined
      ? { intelligenceIndex: matched.intelligenceIndex }
      : {}),
    ...(matched.codingIndex !== undefined
      ? { codingIndex: matched.codingIndex }
      : {}),
    ...(matched.agenticIndex !== undefined
      ? { agenticIndex: matched.agenticIndex }
      : {}),
    ...(matched.outputTokensPerSecond !== undefined
      ? { outputTokensPerSecond: matched.outputTokensPerSecond }
      : {}),
    ...(matched.timeToFirstTokenSeconds !== undefined
      ? { timeToFirstTokenSeconds: matched.timeToFirstTokenSeconds }
      : {}),
  };
}

async function readBoundedJson(
  url: string,
  expectedOrigin: string,
  headers: Record<string, string>,
  options?: {
    readonly fetchImplementation?: ExternalPriorFetchFn;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<unknown> {
  const parsedUrl = new URL(url);
  if (parsedUrl.origin !== expectedOrigin || parsedUrl.protocol !== "https:") {
    throw new Error(`Rejected unexpected external origin: ${parsedUrl.origin}`);
  }
  const fetchFn = options?.fetchImplementation ?? fetch;
  const timeoutSignal = AbortSignal.timeout(
    options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
  );
  const combinedSignal = options?.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  const response = await fetchFn(parsedUrl.toString(), {
    headers: {
      Accept: "application/json",
      ...headers,
    },
    method: "GET",
    redirect: "error",
    signal: combinedSignal,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }
  return JSON.parse(await readCappedResponseText(response)) as unknown;
}

const RESPONSE_LIMIT_MESSAGE =
  "External ranking response exceeded 2 MB safety limit.";

/**
 * Reads at most `MAX_RESPONSE_BYTES` of a response body, refusing an
 * oversized declared length up front and cancelling the stream as soon as the
 * cap is crossed, so a huge or endless response is never buffered whole.
 */
async function readCappedResponseText(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(RESPONSE_LIMIT_MESSAGE);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(RESPONSE_LIMIT_MESSAGE);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface RankedTokenRowV1 {
  readonly canonicalKey: string;
  readonly modelSlug: string;
  readonly providerSlug?: string;
  readonly rank: number;
  readonly share: number;
}

function extractLatestOpenRouterRankedRows(
  payload: unknown,
): readonly RankedTokenRowV1[] {
  if (!isPlainRecord(payload) || !Array.isArray(payload["data"])) {
    throw new Error("OpenRouter rankings response was missing a data array.");
  }
  const datedTokens = new Map<string, Map<string, number>>();
  for (const row of payload["data"]) {
    if (!isPlainRecord(row)) continue;
    const rawDate = row["date"] ?? row["week"] ?? row["period_start"];
    const date = typeof rawDate === "string" ? rawDate.trim() : "";
    const slug =
      typeof row["model_permaslug"] === "string"
        ? row["model_permaslug"].trim()
        : "";
    if (!date || !slug || slug.toLowerCase() === "other") continue;
    if (!SAFE_MODEL_SLUG_RE.test(slug)) continue;
    const totalTokens = parseNonNegativeNumber(row["total_tokens"]);
    if (totalTokens === undefined || totalTokens <= 0) continue;

    const canonical = normalizeExternalModelKey(slug);
    let bucket = datedTokens.get(date);
    if (!bucket) {
      bucket = new Map<string, number>();
      datedTokens.set(date, bucket);
    }
    bucket.set(
      canonical.canonicalKey,
      (bucket.get(canonical.canonicalKey) ?? 0) + totalTokens,
    );
  }
  const latestDate = [...datedTokens.keys()].sort().at(-1);
  if (!latestDate) return [];
  const latestBucket = datedTokens.get(latestDate);
  if (!latestBucket) return [];

  const sorted = [...latestBucket.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 50);
  const totalTopTokens = sorted.reduce((sum, [, tokens]) => sum + tokens, 0);
  if (totalTopTokens <= 0) return [];

  return sorted.map(([canonicalSlug, tokens], idx) => {
    const key = normalizeExternalModelKey(canonicalSlug);
    return {
      canonicalKey: key.canonicalKey,
      modelSlug: key.modelSlug,
      ...(key.providerSlug ? { providerSlug: key.providerSlug } : {}),
      rank: idx + 1,
      share: Number((tokens / totalTopTokens).toFixed(4)),
    };
  });
}

/**
 * Queries OpenRouter Rankings Data API (CC BY 4.0) for `category=coding` and
 * weekly overall rankings using the owner's existing OpenRouter API key.
 * Note: `category=coding` intentionally omits `period=day` (OpenRouter rejects
 * `category=coding&period=day` with HTTP 400).
 */
export async function fetchOpenRouterRankings(
  apiKey: string,
  options?: {
    readonly fetchImplementation?: ExternalPriorFetchFn;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<readonly ExternalModelPriorEntryV1[]> {
  const cleanKey = apiKey.trim();
  if (!cleanKey || /\s/u.test(cleanKey)) {
    throw new Error("OpenRouter API key is missing or malformed.");
  }
  const authHeaders = { Authorization: `Bearer ${cleanKey}` };
  const [codingRes, weeklyRes] = await Promise.allSettled([
    readBoundedJson(
      OPENROUTER_RANKINGS_CODING_URL,
      "https://openrouter.ai",
      authHeaders,
      options,
    ),
    readBoundedJson(
      OPENROUTER_RANKINGS_WEEKLY_URL,
      "https://openrouter.ai",
      authHeaders,
      options,
    ),
  ]);

  if (codingRes.status === "rejected" && weeklyRes.status === "rejected") {
    throw codingRes.reason instanceof Error
      ? codingRes.reason
      : new Error("OpenRouter rankings unavailable.");
  }

  const codingRows =
    codingRes.status === "fulfilled"
      ? extractLatestOpenRouterRankedRows(codingRes.value)
      : [];
  const weeklyRows =
    weeklyRes.status === "fulfilled"
      ? extractLatestOpenRouterRankedRows(weeklyRes.value)
      : [];

  const merged = new Map<string, ExternalModelPriorEntryV1>();
  for (const row of codingRows) {
    merged.set(row.canonicalKey, {
      canonicalKey: row.canonicalKey,
      codingRank: row.rank,
      codingShare: row.share,
      modelSlug: row.modelSlug,
      ...(row.providerSlug ? { providerSlug: row.providerSlug } : {}),
      sources: ["openrouter_rankings"],
    });
  }
  for (const row of weeklyRows) {
    const existing = merged.get(row.canonicalKey);
    merged.set(row.canonicalKey, {
      ...(existing ?? {
        canonicalKey: row.canonicalKey,
        modelSlug: row.modelSlug,
        ...(row.providerSlug ? { providerSlug: row.providerSlug } : {}),
        sources: ["openrouter_rankings"],
      }),
      overallRank: existing?.overallRank ?? row.rank,
    });
  }

  return [...merged.values()].slice(0, MAX_STORED_ENTRIES);
}

/**
 * Queries Artificial Analysis Data API v2 (`/api/v2/language/models`) using
 * the owner's optional free-tier `x-api-key`. Returns strictly bounded numeric
 * intelligence, coding, agentic, and speed metrics.
 */
export async function fetchArtificialAnalysisBenchmarks(
  apiKey: string,
  options?: {
    readonly fetchImplementation?: ExternalPriorFetchFn;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<readonly ExternalModelPriorEntryV1[]> {
  const cleanKey = apiKey.trim();
  if (!cleanKey || /\s/u.test(cleanKey)) {
    throw new Error("Artificial Analysis API key is missing or malformed.");
  }
  const byKey = new Map<string, ExternalModelPriorEntryV1>();

  for (let page = 1; page <= MAX_AA_PAGES; page += 1) {
    const payload = await readBoundedJson(
      `${ARTIFICIAL_ANALYSIS_MODELS_URL}?page=${page}`,
      "https://artificialanalysis.ai",
      { "x-api-key": cleanKey },
      options,
    );
    if (!isPlainRecord(payload) || !Array.isArray(payload["data"])) {
      throw new Error("Artificial Analysis response was missing a data array.");
    }

    for (const item of payload["data"]) {
      if (!isPlainRecord(item)) continue;
      const slug = typeof item["slug"] === "string" ? item["slug"].trim() : "";
      if (!slug || !SAFE_MODEL_SLUG_RE.test(slug)) continue;
      const creatorId =
        isPlainRecord(item["model_creator"]) &&
        typeof item["model_creator"]["id"] === "string"
          ? item["model_creator"]["id"]
          : undefined;
      const evaluations = isPlainRecord(item["evaluations"])
        ? item["evaluations"]
        : undefined;
      const performance = isPlainRecord(item["performance"])
        ? item["performance"]
        : isPlainRecord(item["performance_v3"])
          ? item["performance_v3"]
          : undefined;

      const intelligenceIndex = boundedFinite(
        evaluations?.["artificial_analysis_intelligence_index"],
        0,
        100,
      );
      const codingIndex = boundedFinite(
        evaluations?.["artificial_analysis_coding_index"],
        0,
        100,
      );
      const agenticIndex = boundedFinite(
        evaluations?.["artificial_analysis_agentic_index"],
        0,
        100,
      );
      const outputTokensPerSecond = boundedFinite(
        performance?.["median_output_tokens_per_second"] ??
          performance?.["mean_output_tokens_per_second"],
        0.1,
        100_000,
      );
      const timeToFirstTokenSeconds = boundedFinite(
        performance?.["median_time_to_first_token_seconds"],
        0.001,
        600,
      );

      if (
        intelligenceIndex === undefined &&
        codingIndex === undefined &&
        agenticIndex === undefined &&
        outputTokensPerSecond === undefined
      ) {
        continue;
      }

      const key = normalizeExternalModelKey(slug, creatorId);
      byKey.set(key.canonicalKey, {
        ...(agenticIndex !== undefined ? { agenticIndex } : {}),
        canonicalKey: key.canonicalKey,
        ...(codingIndex !== undefined ? { codingIndex } : {}),
        ...(intelligenceIndex !== undefined ? { intelligenceIndex } : {}),
        modelSlug: key.modelSlug,
        ...(outputTokensPerSecond !== undefined
          ? { outputTokensPerSecond }
          : {}),
        ...(key.providerSlug ? { providerSlug: key.providerSlug } : {}),
        sources: ["artificial_analysis"],
        ...(timeToFirstTokenSeconds !== undefined
          ? { timeToFirstTokenSeconds }
          : {}),
      });
      if (byKey.size >= MAX_STORED_ENTRIES) {
        return [...byKey.values()];
      }
    }

    const pagination = isPlainRecord(payload["pagination"])
      ? payload["pagination"]
      : undefined;
    if (pagination?.["has_more"] !== true) break;
  }

  return [...byKey.values()];
}

export function mergeExternalPriors(
  openRouterEntries: readonly ExternalModelPriorEntryV1[],
  aaEntries: readonly ExternalModelPriorEntryV1[],
): readonly ExternalModelPriorEntryV1[] {
  const byKey = new Map<string, ExternalModelPriorEntryV1>();
  const aaByBareModel = new Map<string, ExternalModelPriorEntryV1>();
  const ambiguousAaBareModels = new Set<string>();

  for (const aa of aaEntries) {
    byKey.set(aa.canonicalKey, aa);
    if (ambiguousAaBareModels.has(aa.modelSlug)) continue;
    if (aaByBareModel.has(aa.modelSlug)) {
      aaByBareModel.delete(aa.modelSlug);
      ambiguousAaBareModels.add(aa.modelSlug);
    } else {
      aaByBareModel.set(aa.modelSlug, aa);
    }
  }

  for (const orEntry of openRouterEntries) {
    const exactAa = byKey.get(orEntry.canonicalKey);
    const bareAa = exactAa ?? aaByBareModel.get(orEntry.modelSlug);
    const sources: ExternalPriorSourceIdV1[] = bareAa
      ? ["openrouter_rankings", "artificial_analysis"]
      : ["openrouter_rankings"];
    byKey.set(orEntry.canonicalKey, {
      ...(bareAa ?? {}),
      ...orEntry,
      canonicalKey: orEntry.canonicalKey,
      modelSlug: orEntry.modelSlug,
      ...(orEntry.providerSlug
        ? { providerSlug: orEntry.providerSlug }
        : bareAa?.providerSlug
          ? { providerSlug: bareAa.providerSlug }
          : {}),
      sources,
    });
  }

  return [...byKey.values()]
    .sort((a, b) => {
      const aRank = a.codingRank ?? 999;
      const bRank = b.codingRank ?? 999;
      if (aRank !== bRank) return aRank - bRank;
      const aIdx = a.codingIndex ?? a.intelligenceIndex ?? -1;
      const bIdx = b.codingIndex ?? b.intelligenceIndex ?? -1;
      if (aIdx !== bIdx) return bIdx - aIdx;
      return a.canonicalKey.localeCompare(b.canonicalKey);
    })
    .slice(0, MAX_STORED_ENTRIES);
}

function parseEntry(raw: unknown): ExternalModelPriorEntryV1 | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const modelSlug =
    typeof raw["modelSlug"] === "string" ? raw["modelSlug"].trim() : "";
  const canonicalKey =
    typeof raw["canonicalKey"] === "string" ? raw["canonicalKey"].trim() : "";
  if (
    !modelSlug ||
    !canonicalKey ||
    !SAFE_MODEL_SLUG_RE.test(modelSlug) ||
    !SAFE_MODEL_SLUG_RE.test(canonicalKey)
  ) {
    return undefined;
  }
  const providerSlug =
    typeof raw["providerSlug"] === "string" && raw["providerSlug"].trim()
      ? raw["providerSlug"].trim().toLowerCase()
      : undefined;
  const sources = Array.isArray(raw["sources"])
    ? raw["sources"].filter(
        (s): s is ExternalPriorSourceIdV1 =>
          s === "openrouter_rankings" || s === "artificial_analysis",
      )
    : [];
  const codingRank = boundedFinite(raw["codingRank"], 1, 50);
  const codingShare = boundedFinite(raw["codingShare"], 0, 1);
  const overallRank = boundedFinite(raw["overallRank"], 1, 50);
  const intelligenceIndex = boundedFinite(raw["intelligenceIndex"], 0, 100);
  const codingIndex = boundedFinite(raw["codingIndex"], 0, 100);
  const agenticIndex = boundedFinite(raw["agenticIndex"], 0, 100);
  const outputTokensPerSecond = boundedFinite(
    raw["outputTokensPerSecond"],
    0.1,
    100_000,
  );
  const timeToFirstTokenSeconds = boundedFinite(
    raw["timeToFirstTokenSeconds"],
    0.001,
    600,
  );

  return {
    canonicalKey,
    modelSlug,
    ...(providerSlug ? { providerSlug } : {}),
    sources: sources.length > 0 ? sources : ["openrouter_rankings"],
    ...(codingRank !== undefined ? { codingRank } : {}),
    ...(codingShare !== undefined ? { codingShare } : {}),
    ...(overallRank !== undefined ? { overallRank } : {}),
    ...(intelligenceIndex !== undefined ? { intelligenceIndex } : {}),
    ...(codingIndex !== undefined ? { codingIndex } : {}),
    ...(agenticIndex !== undefined ? { agenticIndex } : {}),
    ...(outputTokensPerSecond !== undefined ? { outputTokensPerSecond } : {}),
    ...(timeToFirstTokenSeconds !== undefined
      ? { timeToFirstTokenSeconds }
      : {}),
  };
}

function parseSourceStatus(raw: unknown): ExternalRoutingPriorsSourceStatusV1 {
  if (!isPlainRecord(raw)) return { status: "unconfigured" };
  const status =
    raw["status"] === "ok" ||
    raw["status"] === "error" ||
    raw["status"] === "skipped" ||
    raw["status"] === "unconfigured"
      ? raw["status"]
      : "unconfigured";
  const updatedAt =
    typeof raw["updatedAt"] === "string" && raw["updatedAt"].trim()
      ? raw["updatedAt"].trim()
      : undefined;
  const error =
    typeof raw["error"] === "string" && raw["error"].trim()
      ? raw["error"].trim().slice(0, 200)
      : undefined;
  const count = boundedFinite(raw["count"], 0, MAX_STORED_ENTRIES);
  return {
    status,
    ...(updatedAt ? { updatedAt } : {}),
    ...(error ? { error } : {}),
    ...(count !== undefined ? { count } : {}),
  };
}

export function parseExternalRoutingPriorsSnapshot(
  raw: unknown,
): ExternalRoutingPriorsSnapshotV1 | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (raw["schemaVersion"] !== EXTERNAL_ROUTING_PRIORS_SCHEMA_VERSION) {
    return undefined;
  }
  const fetchedAt =
    typeof raw["fetchedAt"] === "string" ? raw["fetchedAt"].trim() : "";
  const expiresAt =
    typeof raw["expiresAt"] === "string" ? raw["expiresAt"].trim() : "";
  if (!fetchedAt || !expiresAt) return undefined;
  const fetchedMs = Date.parse(fetchedAt);
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(fetchedMs) || !Number.isFinite(expiresMs)) {
    return undefined;
  }
  const rawEntries = Array.isArray(raw["entries"]) ? raw["entries"] : [];
  const entries: ExternalModelPriorEntryV1[] = [];
  for (const item of rawEntries) {
    const parsed = parseEntry(item);
    if (parsed) entries.push(parsed);
    if (entries.length >= MAX_STORED_ENTRIES) break;
  }
  const rawSources = isPlainRecord(raw["sources"]) ? raw["sources"] : {};
  return {
    attribution: EXTERNAL_ROUTING_PRIORS_ATTRIBUTION,
    entries,
    expiresAt,
    fetchedAt,
    schemaVersion: EXTERNAL_ROUTING_PRIORS_SCHEMA_VERSION,
    sources: {
      artificialAnalysis: parseSourceStatus(rawSources["artificialAnalysis"]),
      openRouterRankings: parseSourceStatus(rawSources["openRouterRankings"]),
    },
  };
}

export function buildExternalPriorLookupIndex(
  snapshot: ExternalRoutingPriorsSnapshotV1,
): ExternalPriorLookupIndexV1 {
  const byCanonicalKey = new Map<string, ExternalModelPriorEntryV1>();
  const byBareModel = new Map<string, ExternalModelPriorEntryV1>();
  const ambiguousBare = new Set<string>();

  for (const entry of snapshot.entries) {
    byCanonicalKey.set(entry.canonicalKey, entry);
    if (ambiguousBare.has(entry.modelSlug)) continue;
    if (byBareModel.has(entry.modelSlug)) {
      byBareModel.delete(entry.modelSlug);
      ambiguousBare.add(entry.modelSlug);
    } else {
      byBareModel.set(entry.modelSlug, entry);
    }
  }
  return {
    byBareModel,
    byCanonicalKey,
    fetchedAt: snapshot.fetchedAt,
  };
}

/**
 * When the newest source last fetched successfully. Entries are kept through
 * failed refreshes, so their age is measured from this, never from the time
 * of the latest (possibly failed) attempt.
 */
export function lastSuccessfulPriorFetchMs(
  snapshot: ExternalRoutingPriorsSnapshotV1,
): number | undefined {
  let newest: number | undefined;
  for (const source of [
    snapshot.sources.openRouterRankings,
    snapshot.sources.artificialAnalysis,
  ]) {
    if (source.status !== "ok" && source.status !== "error") continue;
    // An "ok" source succeeded in the fetch that wrote this snapshot.
    const stamp =
      source.updatedAt ??
      (source.status === "ok" ? snapshot.fetchedAt : undefined);
    const ms = stamp ? Date.parse(stamp) : Number.NaN;
    if (Number.isFinite(ms) && (newest === undefined || ms > newest)) {
      newest = ms;
    }
  }
  return newest;
}

/**
 * Manages cached, encrypted-at-rest external leaderboard & benchmark priors
 * with bounded refresh cooldowns and safe graceful degradation.
 */
export class ExternalRoutingPriorsStoreV1 {
  readonly #nowMs: () => number;
  readonly #persistence: ExternalRoutingPriorsPersistenceV1;
  #lastRefreshAttemptMs = 0;

  public constructor(
    persistence: ExternalRoutingPriorsPersistenceV1,
    options?: { readonly nowMs?: () => number },
  ) {
    this.#persistence = persistence;
    this.#nowMs = options?.nowMs ?? (() => Date.now());
  }

  public getSnapshot(): ExternalRoutingPriorsSnapshotV1 | undefined {
    return parseExternalRoutingPriorsSnapshot(
      this.#persistence.loadExternalRoutingPriors(),
    );
  }

  public isFresh(snapshot?: ExternalRoutingPriorsSnapshotV1): boolean {
    const target = snapshot ?? this.getSnapshot();
    if (!target) return false;
    const expiresMs = Date.parse(target.expiresAt);
    const lastSuccessMs = lastSuccessfulPriorFetchMs(target);
    return (
      Number.isFinite(expiresMs) &&
      expiresMs > this.#nowMs() &&
      lastSuccessMs !== undefined &&
      this.#nowMs() - lastSuccessMs <= DEFAULT_TTL_MS * 2
    );
  }

  public buildIndex(): ExternalPriorLookupIndexV1 | undefined {
    const snapshot = this.getSnapshot();
    if (!snapshot || snapshot.entries.length === 0) return undefined;
    const lastSuccessMs = lastSuccessfulPriorFetchMs(snapshot);
    if (
      lastSuccessMs === undefined ||
      this.#nowMs() - lastSuccessMs > MAX_LAST_KNOWN_GOOD_AGE_MS
    ) {
      return undefined;
    }
    return buildExternalPriorLookupIndex(snapshot);
  }

  public statusView(options: {
    readonly enabled: boolean;
    readonly hasArtificialAnalysisKey: boolean;
    readonly hasOpenRouterKey: boolean;
  }): ExternalRoutingPriorsStatusViewV1 {
    const snapshot = this.getSnapshot();
    const fresh = this.isFresh(snapshot);
    const defaultSources: ExternalRoutingPriorsSnapshotV1["sources"] = {
      artificialAnalysis: {
        status: options.hasArtificialAnalysisKey ? "skipped" : "unconfigured",
      },
      openRouterRankings: {
        status: options.hasOpenRouterKey ? "skipped" : "unconfigured",
      },
    };
    const entries = snapshot?.entries ?? [];
    const topCodingModels = entries
      .filter(
        (entry) =>
          entry.codingRank !== undefined || entry.codingIndex !== undefined,
      )
      .slice(0, 8);
    return {
      attribution: EXTERNAL_ROUTING_PRIORS_ATTRIBUTION,
      enabled: options.enabled,
      ...(snapshot
        ? { fetchedAt: snapshot.fetchedAt, expiresAt: snapshot.expiresAt }
        : {}),
      fresh,
      hasArtificialAnalysisKey: options.hasArtificialAnalysisKey,
      hasOpenRouterKey: options.hasOpenRouterKey,
      sources: snapshot?.sources ?? defaultSources,
      topCodingModels,
      totalEntries: entries.length,
    };
  }

  public async refresh(options: {
    readonly artificialAnalysisApiKey?: string;
    readonly fetchImplementation?: ExternalPriorFetchFn;
    readonly force?: boolean;
    readonly openRouterApiKey?: string;
    readonly signal?: AbortSignal;
    readonly ttlMs?: number;
  }): Promise<ExternalRoutingPriorsSnapshotV1> {
    const existing = this.getSnapshot();
    const nowMs = this.#nowMs();
    if (
      options.force !== true &&
      nowMs - this.#lastRefreshAttemptMs < MANUAL_REFRESH_COOLDOWN_MS &&
      existing
    ) {
      return existing;
    }
    this.#lastRefreshAttemptMs = nowMs;

    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(
      nowMs + (options.ttlMs ?? DEFAULT_TTL_MS),
    ).toISOString();

    // A failed source keeps its last good entries only while they are within
    // the last-known-good window, measured from that source's own success.
    const withinLastKnownGood = (
      source: ExternalRoutingPriorsSourceStatusV1 | undefined,
    ): boolean => {
      const stamp =
        source?.updatedAt ??
        (source?.status === "ok" ? existing?.fetchedAt : undefined);
      const ms = stamp ? Date.parse(stamp) : Number.NaN;
      return Number.isFinite(ms) && nowMs - ms <= MAX_LAST_KNOWN_GOOD_AGE_MS;
    };
    const prevOrEntries = withinLastKnownGood(
      existing?.sources.openRouterRankings,
    )
      ? (existing?.entries ?? []).filter((entry) =>
          entry.sources.includes("openrouter_rankings"),
        )
      : [];
    const prevAaEntries = withinLastKnownGood(
      existing?.sources.artificialAnalysis,
    )
      ? (existing?.entries ?? []).filter((entry) =>
          entry.sources.includes("artificial_analysis"),
        )
      : [];

    let orEntries: readonly ExternalModelPriorEntryV1[] = [];
    let orStatus: ExternalRoutingPriorsSourceStatusV1;
    if (!options.openRouterApiKey) {
      orStatus = { status: "unconfigured" };
    } else {
      try {
        orEntries = await fetchOpenRouterRankings(options.openRouterApiKey, {
          ...(options.fetchImplementation
            ? { fetchImplementation: options.fetchImplementation }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        orStatus = {
          count: orEntries.length,
          status: "ok",
          updatedAt: nowIso,
        };
      } catch (error) {
        orEntries = prevOrEntries;
        orStatus = {
          error: error instanceof Error ? error.message : String(error),
          status: "error",
          ...(existing?.sources.openRouterRankings.updatedAt
            ? { updatedAt: existing.sources.openRouterRankings.updatedAt }
            : {}),
        };
      }
    }

    let aaEntries: readonly ExternalModelPriorEntryV1[] = [];
    let aaStatus: ExternalRoutingPriorsSourceStatusV1;
    if (!options.artificialAnalysisApiKey) {
      aaStatus = { status: "unconfigured" };
    } else {
      try {
        aaEntries = await fetchArtificialAnalysisBenchmarks(
          options.artificialAnalysisApiKey,
          {
            ...(options.fetchImplementation
              ? { fetchImplementation: options.fetchImplementation }
              : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          },
        );
        aaStatus = {
          count: aaEntries.length,
          status: "ok",
          updatedAt: nowIso,
        };
      } catch (error) {
        aaEntries = prevAaEntries;
        aaStatus = {
          error: error instanceof Error ? error.message : String(error),
          status: "error",
          ...(existing?.sources.artificialAnalysis.updatedAt
            ? { updatedAt: existing.sources.artificialAnalysis.updatedAt }
            : {}),
        };
      }
    }

    const merged = mergeExternalPriors(orEntries, aaEntries);
    const snapshot: ExternalRoutingPriorsSnapshotV1 = {
      attribution: EXTERNAL_ROUTING_PRIORS_ATTRIBUTION,
      entries: merged,
      expiresAt: expiresIso,
      fetchedAt: nowIso,
      schemaVersion: EXTERNAL_ROUTING_PRIORS_SCHEMA_VERSION,
      sources: {
        artificialAnalysis: aaStatus,
        openRouterRankings: orStatus,
      },
    };
    this.#persistence.saveExternalRoutingPriors(
      snapshot as unknown as Record<string, unknown>,
    );
    return snapshot;
  }
}
