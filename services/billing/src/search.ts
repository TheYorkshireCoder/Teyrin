/**
 * Commercial web and image search proxy for Teyrin Cloud (`/v1/search`).
 *
 * Queries are never logged. Only public HTTPS URLs are returned. Supports
 * Brave Search (primary, fast web + image thumbnails) and Tavily (fallback).
 */

export interface CloudSearchResultItemV1 {
  readonly publishedAt?: string;
  readonly snippet: string;
  readonly title: string;
  readonly url: string;
}

export interface CloudSearchImageItemV1 {
  readonly alt: string;
  readonly attribution?: string;
  readonly sourceTitle?: string;
  readonly sourceUrl?: string;
  readonly url: string;
}

export interface CloudSearchRequestV1 {
  readonly domains?: readonly string[];
  readonly includeImages?: boolean;
  readonly maxResults: number;
  readonly query: string;
  readonly recencyDays?: number;
}

export interface CloudSearchResponseV1 {
  readonly images: readonly CloudSearchImageItemV1[];
  readonly provider: "brave" | "tavily";
  readonly results: readonly CloudSearchResultItemV1[];
  readonly schemaVersion: 1;
}

export interface CloudSearchCredentialsV1 {
  readonly braveApiKey?: string;
  readonly tavilyApiKey?: string;
}

const SEARCH_TIMEOUT_MS = 10_000;

function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLen);
}

function domainFromUrl(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./iu, "");
  } catch {
    return undefined;
  }
}

export function parseCloudSearchRequest(
  raw: Record<string, unknown>,
): CloudSearchRequestV1 | { readonly code: string; readonly message: string } {
  const query = typeof raw["query"] === "string" ? raw["query"].trim() : "";
  if (!query || query.length > 500) {
    return {
      code: "bad_query",
      message: "Provide a search query between 1 and 500 characters.",
    };
  }
  const rawMax =
    typeof raw["maxResults"] === "number" && Number.isFinite(raw["maxResults"])
      ? Math.round(raw["maxResults"])
      : 5;
  const maxResults = Math.max(1, Math.min(8, rawMax));
  const recencyDays =
    typeof raw["recencyDays"] === "number" &&
    Number.isFinite(raw["recencyDays"]) &&
    raw["recencyDays"] >= 1 &&
    raw["recencyDays"] <= 365
      ? Math.round(raw["recencyDays"])
      : undefined;
  const domains = Array.isArray(raw["domains"])
    ? raw["domains"]
        .filter((d): d is string => typeof d === "string")
        .map((d) => d.trim().toLowerCase())
        .filter((d) => /^[a-z0-9.-]{3,120}$/u.test(d))
        .slice(0, 8)
    : undefined;
  const includeImages = raw["includeImages"] === true;
  return {
    ...(domains && domains.length > 0 ? { domains } : {}),
    includeImages,
    maxResults,
    query,
    ...(recencyDays !== undefined ? { recencyDays } : {}),
  };
}

async function runBraveSearch(
  req: CloudSearchRequestV1,
  apiKey: string,
  fetcher: typeof fetch,
): Promise<CloudSearchResponseV1> {
  const domainFilter =
    req.domains && req.domains.length > 0
      ? ` (${req.domains.map((d) => `site:${d}`).join(" OR ")})`
      : "";
  const fullQuery = `${req.query}${domainFilter}`.slice(0, 500);

  const webUrl = new URL("https://api.search.brave.com/res/v1/web/search");
  webUrl.searchParams.set("q", fullQuery);
  webUrl.searchParams.set("count", String(req.maxResults));
  webUrl.searchParams.set("safesearch", "moderate");
  if (req.recencyDays !== undefined) {
    webUrl.searchParams.set(
      "freshness",
      req.recencyDays <= 1
        ? "pd"
        : req.recencyDays <= 7
          ? "pw"
          : req.recencyDays <= 31
            ? "pm"
            : "py",
    );
  }

  const headers = {
    Accept: "application/json",
    "X-Subscription-Token": apiKey,
  };

  const webPromise = fetcher(webUrl.toString(), {
    headers,
    method: "GET",
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });

  const imagesPromise = req.includeImages
    ? (() => {
        const imgUrl = new URL(
          "https://api.search.brave.com/res/v1/images/search",
        );
        imgUrl.searchParams.set("q", req.query);
        imgUrl.searchParams.set("count", "6");
        imgUrl.searchParams.set("safesearch", "strict");
        return fetcher(imgUrl.toString(), {
          headers,
          method: "GET",
          signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
        }).catch(() => undefined);
      })()
    : Promise.resolve(undefined);

  const [webRes, imgRes] = await Promise.all([webPromise, imagesPromise]);
  if (!webRes.ok) {
    throw new Error(`Brave search returned HTTP ${webRes.status}.`);
  }
  const webJson = (await webRes.json()) as {
    readonly web?: {
      readonly results?: readonly {
        readonly age?: string;
        readonly description?: string;
        readonly page_age?: string;
        readonly title?: string;
        readonly url?: string;
      }[];
    };
  };

  const results: CloudSearchResultItemV1[] = [];
  for (const item of webJson.web?.results ?? []) {
    if (results.length >= req.maxResults) break;
    if (!isSafeHttpsUrl(item.url)) continue;
    const title =
      cleanText(item.title, 200) || domainFromUrl(item.url) || "Web result";
    const snippet = cleanText(item.description, 600);
    if (!snippet) continue;
    const publishedAt =
      typeof item.page_age === "string" && item.page_age.trim()
        ? item.page_age.trim().slice(0, 64)
        : undefined;
    results.push({
      ...(publishedAt ? { publishedAt } : {}),
      snippet,
      title,
      url: item.url.trim(),
    });
  }

  const images: CloudSearchImageItemV1[] = [];
  if (imgRes && imgRes.ok) {
    const imgJson = (await imgRes.json()) as {
      readonly results?: readonly {
        readonly properties?: { readonly url?: string };
        readonly source?: string;
        readonly thumbnail?: { readonly src?: string };
        readonly title?: string;
        readonly url?: string;
      }[];
    };
    const seenImg = new Set<string>();
    for (const item of imgJson.results ?? []) {
      if (images.length >= 4) break;
      const thumbUrl = item.thumbnail?.src ?? item.properties?.url;
      if (!isSafeHttpsUrl(thumbUrl) || seenImg.has(thumbUrl)) continue;
      seenImg.add(thumbUrl);
      const sourceUrl = isSafeHttpsUrl(item.url) ? item.url.trim() : undefined;
      const attribution =
        cleanText(item.source, 80) ||
        (sourceUrl ? domainFromUrl(sourceUrl) : undefined);
      images.push({
        alt: cleanText(item.title, 160) || "Photo",
        ...(attribution ? { attribution } : {}),
        ...(item.title ? { sourceTitle: cleanText(item.title, 120) } : {}),
        ...(sourceUrl ? { sourceUrl } : {}),
        url: thumbUrl.trim(),
      });
    }
  }

  return {
    images,
    provider: "brave",
    results,
    schemaVersion: 1,
  };
}

async function runTavilySearch(
  req: CloudSearchRequestV1,
  apiKey: string,
  fetcher: typeof fetch,
): Promise<CloudSearchResponseV1> {
  const response = await fetcher("https://api.tavily.com/search", {
    body: JSON.stringify({
      ...(req.recencyDays !== undefined ? { days: req.recencyDays } : {}),
      ...(req.domains && req.domains.length > 0
        ? { include_domains: req.domains }
        : {}),
      include_image_descriptions: req.includeImages === true,
      include_images: req.includeImages === true,
      max_results: req.maxResults,
      query: req.query,
      search_depth: "basic",
    }),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    method: "POST",
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Tavily search returned HTTP ${response.status}.`);
  }
  const payload = (await response.json()) as {
    readonly images?: readonly (
      string | { readonly description?: string; readonly url?: string }
    )[];
    readonly results?: readonly {
      readonly content?: string;
      readonly published_date?: string;
      readonly title?: string;
      readonly url?: string;
    }[];
  };

  const results: CloudSearchResultItemV1[] = [];
  for (const item of payload.results ?? []) {
    if (results.length >= req.maxResults) break;
    if (!isSafeHttpsUrl(item.url)) continue;
    const title =
      cleanText(item.title, 200) || domainFromUrl(item.url) || "Web result";
    const snippet = cleanText(item.content, 600);
    if (!snippet) continue;
    results.push({
      ...(typeof item.published_date === "string" && item.published_date.trim()
        ? { publishedAt: item.published_date.trim().slice(0, 64) }
        : {}),
      snippet,
      title,
      url: item.url.trim(),
    });
  }

  const images: CloudSearchImageItemV1[] = [];
  const seenImg = new Set<string>();
  for (const entry of payload.images ?? []) {
    if (images.length >= 4) break;
    const url = typeof entry === "string" ? entry : entry?.url;
    if (!isSafeHttpsUrl(url) || seenImg.has(url)) continue;
    seenImg.add(url);
    const alt =
      typeof entry === "object" && entry?.description
        ? cleanText(entry.description, 160)
        : "Photo";
    const domain = domainFromUrl(url);
    images.push({
      alt: alt || "Photo",
      ...(domain ? { attribution: domain } : {}),
      url: url.trim(),
    });
  }

  return {
    images,
    provider: "tavily",
    results,
    schemaVersion: 1,
  };
}

export async function executeCloudSearch(
  req: CloudSearchRequestV1,
  credentials: CloudSearchCredentialsV1,
  fetcher: typeof fetch = fetch,
): Promise<CloudSearchResponseV1 | undefined> {
  if (credentials.braveApiKey) {
    try {
      return await runBraveSearch(req, credentials.braveApiKey, fetcher);
    } catch (error) {
      if (!credentials.tavilyApiKey) throw error;
    }
  }
  if (credentials.tavilyApiKey) {
    return runTavilySearch(req, credentials.tavilyApiKey, fetcher);
  }
  return undefined;
}
