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

/**
 * Managed public HTTPS clean-text page fetcher (`/v1/fetch`) for standalone
 * mobile and desktop web grounding.
 *
 * Security invariants:
 * - Public HTTPS URLs only; embedded credentials, localhost, `.local`,
 *   `.internal`, IPv4 loopback/private/link-local/carrier-grade NAT, IPv6
 *   loopback/ULA/link-local/IPv4-mapped addresses are strictly blocked.
 * - Redirects are followed manually (max 3) with every target re-validated
 *   against the same SSRF rules.
 * - Common tracking query parameters (`utm_*`, `fbclid`, `gclid`, etc.) are
 *   stripped before fetching.
 * - Response body is strictly bounded (512 KB) and converted to clean text via
 *   a linear-time parser with zero backtracking regexes.
 */

export interface CloudFetchRequestV1 {
  readonly maxChars: number;
  readonly url: string;
}

export interface CloudFetchResponseV1 {
  readonly fetchedAt: string;
  readonly finalUrl: string;
  readonly schemaVersion: 1;
  readonly text: string;
  readonly title: string;
  readonly untrustedData: true;
  readonly url: string;
}

const FETCH_TIMEOUT_MS = 10_000;
const FETCH_MAX_REDIRECTS = 3;
const FETCH_MAX_BYTES = 512 * 1024;
const FETCH_DEFAULT_MAX_CHARS = 8_000;
const FETCH_HARD_MAX_CHARS = 12_000;

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "yclid",
  "igshid",
  "ref_src",
  "spm",
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a = 0, b = 0] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (nums[2] === 0 || nums[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isBlockedHostname(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "metadata.google.internal" ||
    !host.includes(".")
  ) {
    // Allow raw IPv6 checks below if it contains ":", otherwise reject single-label hostnames.
    if (!host.includes(":")) return true;
  }
  // Numeric integer or hex/octal IPv4 obfuscation (e.g. 2130706433 or 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/iu.test(host)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host)) {
    return isPrivateOrReservedIpv4(host);
  }
  if (/^[0-9a-fx.]+$/iu.test(host) && host.split(".").length === 4) {
    // Reject non-decimal dotted quads (octal/hex IPv4)
    return true;
  }
  if (host.includes(":")) {
    // IPv6: block loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10),
    // multicast (ff00::/8), and IPv4-mapped (::ffff:...)
    const compact = host.replace(/^0+/u, "");
    if (
      host === "::" ||
      host === "::1" ||
      compact === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb") ||
      host.startsWith("ff") ||
      host.startsWith("::ffff:") ||
      host.startsWith("0:0:0:0:0:ffff:")
    ) {
      return true;
    }
  }
  return false;
}

export function validatePublicHttpsUrl(
  raw: unknown,
):
  | { readonly ok: true; readonly url: URL }
  | { readonly error: string; readonly ok: false } {
  if (typeof raw !== "string") {
    return { error: "Provide a valid public HTTPS URL.", ok: false };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048) {
    return { error: "Provide a valid public HTTPS URL.", ok: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: "Provide a valid public HTTPS URL.", ok: false };
  }
  if (parsed.protocol !== "https:") {
    return { error: "Only public HTTPS web pages can be fetched.", ok: false };
  }
  if (parsed.username || parsed.password) {
    return { error: "URLs containing credentials are not allowed.", ok: false };
  }
  if (parsed.port && parsed.port !== "443") {
    return { error: "Only standard HTTPS port 443 is allowed.", ok: false };
  }
  if (isBlockedHostname(parsed.hostname)) {
    return {
      error: "Private, local, or internal addresses cannot be fetched.",
      ok: false,
    };
  }
  return { ok: true, url: parsed };
}

export function stripTrackingParams(url: URL): URL {
  const clean = new URL(url.href);
  const toDelete: string[] = [];
  for (const key of clean.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
      toDelete.push(key);
    }
  }
  for (const key of toDelete) {
    clean.searchParams.delete(key);
  }
  return clean;
}

export function parseCloudFetchRequest(
  raw: Record<string, unknown>,
): CloudFetchRequestV1 | { readonly code: string; readonly message: string } {
  const checked = validatePublicHttpsUrl(raw["url"]);
  if (!checked.ok) {
    return { code: "bad_url", message: checked.error };
  }
  const rawMax =
    typeof raw["maxChars"] === "number" && Number.isFinite(raw["maxChars"])
      ? Math.round(raw["maxChars"])
      : FETCH_DEFAULT_MAX_CHARS;
  const maxChars = Math.max(500, Math.min(FETCH_HARD_MAX_CHARS, rawMax));
  return {
    maxChars,
    url: stripTrackingParams(checked.url).href,
  };
}

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip|pound|euro|copy));/gu,
    (full, dec?: string, hex?: string, named?: string) => {
      if (dec) {
        const code = Number.parseInt(dec, 10);
        return code >= 32 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : " ";
      }
      if (hex) {
        const code = Number.parseInt(hex, 16);
        return code >= 32 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : " ";
      }
      switch (named) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "nbsp":
          return " ";
        case "mdash":
          return "—";
        case "ndash":
          return "–";
        case "hellip":
          return "…";
        case "pound":
          return "£";
        case "euro":
          return "€";
        case "copy":
          return "©";
        default:
          return full;
      }
    },
  );
}

const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "iframe",
  "template",
]);

/**
 * Linear-time O(n) HTML-to-clean-text extractor avoiding backtracking regexes.
 */
export function extractCleanPageText(
  html: string,
  maxChars: number,
): { readonly text: string; readonly title: string } {
  let title = "";
  let inTitle = false;
  const titleParts: string[] = [];
  const textParts: string[] = [];
  let skipDepth = 0;
  let skipTag = "";
  let i = 0;
  const len = html.length;

  while (i < len) {
    const ch = html[i];
    if (ch === "<") {
      if (html.startsWith("<!--", i)) {
        const endComment = html.indexOf("-->", i + 4);
        i = endComment === -1 ? len : endComment + 3;
        continue;
      }
      const closeIdx = html.indexOf(">", i + 1);
      if (closeIdx === -1) break;
      const rawTag = html.slice(i + 1, closeIdx).trim();
      i = closeIdx + 1;

      const isClosing = rawTag.startsWith("/");
      const body = isClosing ? rawTag.slice(1).trim() : rawTag;
      let spaceIdx = 0;
      while (
        spaceIdx < body.length &&
        /[a-zA-Z0-9:-]/u.test(body[spaceIdx] ?? "")
      ) {
        spaceIdx += 1;
      }
      const tagName = body.slice(0, spaceIdx).toLowerCase();
      const selfClosing = rawTag.endsWith("/");

      if (tagName === "title") {
        if (isClosing) {
          inTitle = false;
        } else if (!selfClosing && !title) {
          inTitle = true;
        }
        continue;
      }
      if (SKIP_TAGS.has(tagName)) {
        if (isClosing) {
          if (skipDepth > 0 && tagName === skipTag) {
            skipDepth -= 1;
            if (skipDepth === 0) skipTag = "";
          }
        } else if (!selfClosing) {
          if (skipDepth === 0) {
            skipTag = tagName;
            skipDepth = 1;
          } else if (tagName === skipTag) {
            skipDepth += 1;
          }
        }
        continue;
      }
      if (
        skipDepth === 0 &&
        (tagName === "p" ||
          tagName === "br" ||
          tagName === "div" ||
          tagName === "li" ||
          tagName === "tr" ||
          tagName === "section" ||
          tagName === "article" ||
          /^h[1-6]$/u.test(tagName))
      ) {
        textParts.push("\n");
      } else if (skipDepth === 0) {
        textParts.push(" ");
      }
      continue;
    }

    const nextTag = html.indexOf("<", i);
    const segment = nextTag === -1 ? html.slice(i) : html.slice(i, nextTag);
    i = nextTag === -1 ? len : nextTag;
    if (inTitle) {
      titleParts.push(segment);
    } else if (skipDepth === 0) {
      textParts.push(segment);
    }
  }

  title = decodeHtmlEntities(titleParts.join(" "))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 200);
  const text = decodeHtmlEntities(textParts.join(""))
    .replace(/[ \t\r]+/gu, " ")
    .replace(/\n[ \t]+/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
    .slice(0, maxChars);
  return { text, title };
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function executeCloudFetch(
  req: CloudFetchRequestV1,
  fetcher: typeof fetch = fetch,
  nowMs: number = Date.now(),
): Promise<CloudFetchResponseV1> {
  let currentUrl = req.url;
  let response: Response | undefined;

  for (let hop = 0; hop <= FETCH_MAX_REDIRECTS; hop += 1) {
    const validated = validatePublicHttpsUrl(currentUrl);
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    const cleanUrl = stripTrackingParams(validated.url).href;
    const res = await fetcher(cleanUrl, {
      headers: {
        Accept:
          "text/html, text/plain, text/markdown, application/json;q=0.8, */*;q=0.1",
        "User-Agent": "TeyrinCloudFetch/1.0 (+https://teyrin.app)",
      },
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location || hop >= FETCH_MAX_REDIRECTS) {
        throw new Error("Too many redirects while fetching the web page.");
      }
      let nextHref: string;
      try {
        nextHref = new URL(location, cleanUrl).href;
      } catch {
        throw new Error("Invalid redirect location.");
      }
      const nextCheck = validatePublicHttpsUrl(nextHref);
      if (!nextCheck.ok) {
        throw new Error(nextCheck.error);
      }
      currentUrl = stripTrackingParams(nextCheck.url).href;
      continue;
    }

    currentUrl = cleanUrl;
    response = res;
    break;
  }

  if (!response) {
    throw new Error("Could not fetch the web page.");
  }
  if (!response.ok) {
    throw new Error(`Web page returned HTTP ${response.status}.`);
  }

  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();
  const isTextLike =
    !contentType ||
    contentType.includes("text/") ||
    contentType.includes("application/json") ||
    contentType.includes("application/xml") ||
    contentType.includes("application/xhtml");
  if (!isTextLike) {
    throw new Error("This URL does not point to a readable text or web page.");
  }

  const rawBody = await readBoundedText(response, FETCH_MAX_BYTES);
  const isHtml =
    contentType.includes("html") ||
    rawBody.trimStart().slice(0, 256).toLowerCase().includes("<html");

  const extracted = isHtml
    ? extractCleanPageText(rawBody, req.maxChars)
    : {
        text: rawBody.replace(/\r\n/gu, "\n").trim().slice(0, req.maxChars),
        title: domainFromUrl(currentUrl) ?? "Web page",
      };

  return {
    fetchedAt: new Date(nowMs).toISOString(),
    finalUrl: currentUrl,
    schemaVersion: 1,
    text: extracted.text,
    title: extracted.title || domainFromUrl(currentUrl) || "Web page",
    untrustedData: true,
    url: req.url,
  };
}
