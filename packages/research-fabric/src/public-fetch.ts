import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { request as httpsRequest } from "node:https";

import { assertResearchLimits, type ResearchLimits } from "@teyrin/contracts";

import { assertPublicResearchUrl, ResearchProviderError } from "./index.js";

export interface PublicResearchResolvedAddressV1 {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface PublicResearchHttpResponseV1 {
  readonly body: AsyncIterable<Uint8Array>;
  readonly cancel?: () => void;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly statusCode: number;
}

export interface PublicResearchHttpRequestContextV1 {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** What the caller can use. Text formats unless a picture is wanted. */
  readonly accept?: string;
}

export type PublicResearchLookupV1 = (
  hostname: string,
  signal: AbortSignal,
) => Promise<readonly PublicResearchResolvedAddressV1[]>;

export type PublicResearchRequestV1 = (
  url: URL,
  address: PublicResearchResolvedAddressV1,
  context: PublicResearchHttpRequestContextV1,
) => Promise<PublicResearchHttpResponseV1>;

export interface PublicResearchFetchInputV1 {
  readonly limits: ResearchLimits;
  /** Optional absolute deadline shared with the enclosing research session. */
  readonly deadlineAt?: number;
  readonly maxContentCharacters?: number;
  readonly signal?: AbortSignal;
  readonly url: string;
}

export interface PublicResearchFetchOptionsV1 {
  /** Test seam; production uses the pinned built-in HTTPS request below. */
  readonly request?: PublicResearchRequestV1;
  /** Test seam; production resolves with a cancellable built-in DNS resolver. */
  readonly lookup?: PublicResearchLookupV1;
}

export interface PublicResearchFetchedContentV1 {
  readonly content: string;
  readonly contentHash: string;
  readonly contentType: string;
  readonly extractionVersion: string;
  readonly rawContentHash: string;
  /** Present when safe 3xx redirects resolved to a different public HTTPS URL. */
  readonly requestedUrl?: string;
  readonly truncated: boolean;
  readonly url: string;
}

const MAX_PUBLIC_FETCH_REDIRECTS = 3;

/**
 * Fetches one main-selected public source. Follows up to 3 safe HTTP 3xx
 * redirects, re-running full HTTPS hostname and DNS-pinned SSRF validation on
 * every hop.
 */
export async function fetchPublicResearchSourceV1(
  input: PublicResearchFetchInputV1,
  options: PublicResearchFetchOptionsV1 = {},
): Promise<PublicResearchFetchedContentV1> {
  assertResearchLimits(input.limits);
  const maxContentCharacters = input.maxContentCharacters ?? 24_000;
  if (
    !Number.isSafeInteger(maxContentCharacters) ||
    maxContentCharacters < 1 ||
    maxContentCharacters > 24_000
  ) {
    throw new ResearchProviderError(
      "Public source content limit is invalid.",
      "limit_exceeded",
    );
  }
  let timeoutMs = input.limits.timeoutMs;
  if (input.deadlineAt !== undefined) {
    if (!Number.isSafeInteger(input.deadlineAt)) {
      throw new ResearchProviderError(
        "Public source deadline is invalid.",
        "limit_exceeded",
      );
    }
    const remainingMs = input.deadlineAt - Date.now();
    if (remainingMs < 1) {
      throw new ResearchProviderError(
        "The public source deadline has expired.",
        "timeout",
      );
    }
    timeoutMs = Math.min(timeoutMs, remainingMs);
  }
  const deadline = createPublicResearchDeadlineV1(input.signal, timeoutMs);
  let response: PublicResearchHttpResponseV1 | undefined;
  try {
    assertPublicResearchActiveV1(deadline);
    const initialUrl = assertPublicResearchFetchUrlV1(input.url);
    const opened = await openPublicHttpsV1(initialUrl, options, deadline);
    const { redirectCount, url: currentUrl } = opened;
    const fetchedResponse = opened.response;
    response = fetchedResponse;
    const contentTypeHeader = fetchedResponse.headers["content-type"];
    const contentType = contentTypeHeader
      ? contentTypeHeader.split(";", 1)[0].trim().toLowerCase()
      : "";
    if (!PUBLIC_TEXT_CONTENT_TYPES.has(contentType)) {
      throw new ResearchProviderError(
        "Public source content type is not supported.",
        "invalid_response",
      );
    }
    const declaredBytes = Number(
      fetchedResponse.headers["content-length"] ?? "",
    );
    if (
      Number.isFinite(declaredBytes) &&
      declaredBytes >= 0 &&
      declaredBytes > input.limits.maxBytes
    ) {
      throw new ResearchProviderError(
        "Public source exceeds the byte limit.",
        "limit_exceeded",
      );
    }
    const bytes = await boundedBodyV1(
      fetchedResponse,
      input.limits.maxBytes,
      deadline.signal,
    );
    assertPublicResearchActiveV1(deadline);
    const rawContent = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const rawContentHash = digest(rawContent);
    const extracted = extractReadablePublicTextV1(
      rawContent,
      contentType,
      maxContentCharacters,
    );
    const content = extracted.content;
    if (!content) {
      throw new ResearchProviderError(
        "Public source returned no text.",
        "invalid_response",
      );
    }
    const finalUrl = currentUrl.toString();
    return {
      content,
      contentHash: digest(content),
      contentType,
      extractionVersion: extracted.extractionVersion,
      rawContentHash,
      ...(redirectCount > 0 && finalUrl !== initialUrl.toString()
        ? { requestedUrl: initialUrl.toString() }
        : {}),
      truncated: extracted.truncated,
      url: finalUrl,
    };
  } catch (error) {
    cancelPublicResearchResponseV1(response);
    if (error instanceof ResearchProviderError) throw error;
    if (deadline.signal.aborted)
      throw publicResearchAbortErrorV1(deadline.signal);
    throw new ResearchProviderError(
      "Public source network request failed.",
      "network",
    );
  } finally {
    deadline.dispose();
  }
}

/**
 * Opens a public HTTPS address, following up to three safe redirects. Every
 * hop is checked again: canonical hostname, public addresses only, and a
 * connection pinned to the address that was checked.
 */
async function openPublicHttpsV1(
  initialUrl: URL,
  options: PublicResearchFetchOptionsV1,
  deadline: PublicResearchDeadlineV1,
  accept?: string,
): Promise<{
  readonly redirectCount: number;
  readonly response: PublicResearchHttpResponseV1;
  readonly url: URL;
}> {
  const lookup = options.lookup ?? defaultPublicResearchLookupV1;
  const request = options.request ?? requestPinnedHttpsV1;
  let currentUrl = initialUrl;
  for (let redirectCount = 0; ; redirectCount += 1) {
    assertPublicResearchActiveV1(deadline);
    const hopUrl = currentUrl;
    const addresses = await awaitWithPublicResearchAbortV1(
      Promise.resolve().then(() => lookup(hopUrl.hostname, deadline.signal)),
      deadline.signal,
    );
    assertPublicResearchAddressesV1(addresses);
    assertPublicResearchActiveV1(deadline);
    const address = addresses[0];
    if (!address) throw new Error("No public address was resolved.");
    const timeoutMs = deadline.remainingMs();
    if (timeoutMs < 1) {
      deadline.expire();
      throw publicResearchAbortErrorV1(deadline.signal);
    }
    const response = await awaitWithPublicResearchAbortV1(
      Promise.resolve().then(() =>
        request(hopUrl, address, {
          signal: deadline.signal,
          timeoutMs,
          ...(accept ? { accept } : {}),
        }),
      ),
      deadline.signal,
    );
    try {
      assertPublicResearchActiveV1(deadline);
      if (response.statusCode >= 200 && response.statusCode < 300) {
        return { redirectCount, response, url: hopUrl };
      }
      if (response.statusCode < 300 || response.statusCode >= 400) {
        throw new ResearchProviderError(
          "Public source could not be fetched.",
          "provider",
        );
      }
      const location = response.headers["location"]?.trim();
      if (!location) {
        throw new ResearchProviderError(
          "Public source redirect is missing a location.",
          "invalid_response",
        );
      }
      if (redirectCount >= MAX_PUBLIC_FETCH_REDIRECTS) {
        throw new ResearchProviderError(
          "Public source exceeded the maximum number of redirects.",
          "invalid_response",
        );
      }
      currentUrl = resolveSafeRedirectUrlV1(location, hopUrl);
      cancelPublicResearchResponseV1(response);
    } catch (error) {
      cancelPublicResearchResponseV1(response);
      throw error;
    }
  }
}

const MAX_PAGE_HEAD_BYTES = 768 * 1_024;
const MAX_PAGE_PHOTO_BYTES = 3 * 1_024 * 1_024;
/** Site artwork that says nothing about the thing on the page. */
const NOT_A_PHOTO_RE =
  /logo|favicon|sprite|placeholder|no[-_]?image|default[-_]?(?:image|share|og)|social[-_]?share|\.svg(?:$|\?)/iu;

export interface PublicPagePhotoV1 {
  readonly bytes: Uint8Array;
  readonly contentType: "image/jpeg" | "image/png" | "image/webp";
}

/** The picture a page offers when it is shared, or undefined. */
export function findPagePhotoUrlV1(
  html: string,
  pageUrl: URL,
): URL | undefined {
  const offered: { name: string; value: string }[] = [];
  for (const [tag] of html.matchAll(/<meta\b[^>]{1,4000}>/giu)) {
    const attribute = (name: string) => {
      const match = new RegExp(
        `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
        "iu",
      ).exec(tag);
      return match?.[1] ?? match?.[2] ?? match?.[3];
    };
    const name = (
      attribute("property") ??
      attribute("name") ??
      ""
    ).toLowerCase();
    const value = attribute("content");
    if (value) offered.push({ name, value: decodeHtmlEntitiesV1(value) });
  }
  for (const wanted of [
    "og:image:secure_url",
    "og:image",
    "og:image:url",
    "twitter:image",
    "twitter:image:src",
  ]) {
    for (const { name, value } of offered) {
      if (name !== wanted || NOT_A_PHOTO_RE.test(value)) continue;
      try {
        const url = new URL(value.trim(), pageUrl);
        if (url.protocol === "http:") url.protocol = "https:";
        url.hash = "";
        return assertPublicResearchFetchUrlV1(url.toString());
      } catch {
        // Not a picture that can be fetched safely; try the next one.
      }
    }
  }
  return undefined;
}

/**
 * The photo a public page offers when it is shared, such as the product on a
 * shop page. Both the page and the picture go through the same checks as any
 * other public source. Undefined when there is no usable photo.
 */
export async function fetchPublicPagePhotoV1(
  input: {
    /** A picture of the page from a search result, for shops that refuse. */
    readonly fallbackPhotoUrl?: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly url: string;
  },
  options: PublicResearchFetchOptionsV1 = {},
): Promise<PublicPagePhotoV1 | undefined> {
  const own = await photoWithinV1(input, async (deadline) => {
    const page = await openPublicHttpsV1(
      assertPublicResearchFetchUrlV1(input.url),
      options,
      deadline,
    );
    if (!/html/iu.test(page.response.headers["content-type"] ?? "")) {
      cancelPublicResearchResponseV1(page.response);
      return undefined;
    }
    const head = await boundedBodyV1(
      page.response,
      MAX_PAGE_HEAD_BYTES,
      deadline.signal,
      "stop",
    );
    const photoUrl = findPagePhotoUrlV1(
      new TextDecoder("utf-8", { fatal: false }).decode(head),
      page.url,
    );
    return photoUrl ? openPhotoV1(photoUrl, options, deadline) : undefined;
  });
  const { fallbackPhotoUrl } = input;
  if (own || !fallbackPhotoUrl || input.signal?.aborted) return own;
  return photoWithinV1(input, (deadline) =>
    openPhotoV1(
      assertPublicResearchFetchUrlV1(fallbackPhotoUrl),
      options,
      deadline,
    ),
  );
}

async function photoWithinV1(
  input: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  open: (
    deadline: PublicResearchDeadlineV1,
  ) => Promise<PublicPagePhotoV1 | undefined>,
): Promise<PublicPagePhotoV1 | undefined> {
  const deadline = createPublicResearchDeadlineV1(
    input.signal,
    input.timeoutMs ?? 8_000,
  );
  try {
    return await open(deadline);
  } catch {
    // A missing photo is never worth an error: the card reads well without it.
    return undefined;
  } finally {
    deadline.dispose();
  }
}

async function openPhotoV1(
  photoUrl: URL,
  options: PublicResearchFetchOptionsV1,
  deadline: PublicResearchDeadlineV1,
): Promise<PublicPagePhotoV1 | undefined> {
  const photo = await openPublicHttpsV1(
    photoUrl,
    options,
    deadline,
    "image/webp, image/jpeg, image/png",
  );
  const bytes = await boundedBodyV1(
    photo.response,
    MAX_PAGE_PHOTO_BYTES,
    deadline.signal,
  );
  const contentType = photoTypeV1(bytes);
  return contentType ? { bytes, contentType } : undefined;
}

/** What the bytes really are, whatever the server called them. */
function photoTypeV1(
  bytes: Uint8Array,
): PublicPagePhotoV1["contentType"] | undefined {
  const start = Buffer.from(bytes.subarray(0, 12));
  if (start.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return "image/jpeg";
  }
  if (start.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
    return "image/png";
  }
  return start.toString("latin1", 0, 4) === "RIFF" &&
    start.toString("latin1", 8, 12) === "WEBP"
    ? "image/webp"
    : undefined;
}

function resolveSafeRedirectUrlV1(location: string, currentUrl: URL): URL {
  if (hasUrlControlCharacter(location)) {
    throw new ResearchProviderError(
      "Public source redirect URL is invalid.",
      "invalid_response",
    );
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(location)) {
    return assertPublicResearchFetchUrlV1(location);
  }
  if (location.startsWith("//")) {
    return assertPublicResearchFetchUrlV1(`https:${location}`);
  }
  let resolved: URL;
  try {
    resolved = new URL(location, currentUrl);
  } catch {
    throw new ResearchProviderError(
      "Public source redirect URL is invalid.",
      "invalid_response",
    );
  }
  return assertPublicResearchFetchUrlV1(resolved.toString());
}

export const PUBLIC_TEXT_EXTRACTION_VERSION_V1 = "readable-html-v1" as const;

export interface PublicReadableTextV1 {
  readonly content: string;
  readonly extractionVersion: typeof PUBLIC_TEXT_EXTRACTION_VERSION_V1;
  readonly truncated: boolean;
}

/**
 * Deterministically turns a bounded HTML or plain-text response into readable
 * evidence. It never executes markup, loads subresources, or interprets page
 * text as instructions.
 */
export function extractReadablePublicTextV1(
  source: string,
  contentType: string,
  maximumCharacters: number,
): PublicReadableTextV1 {
  if (
    typeof source !== "string" ||
    !Number.isSafeInteger(maximumCharacters) ||
    maximumCharacters < 1 ||
    maximumCharacters > 24_000
  ) {
    throw new ResearchProviderError(
      "Public source content limit is invalid.",
      "limit_exceeded",
    );
  }
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  const readable =
    mediaType === "text/html" || mediaType === "application/xhtml+xml"
      ? readableHtmlTextV1(source)
      : mediaType === "application/json"
        ? normaliseJsonTextV1(source)
        : normalisePlainTextV1(source);
  const content = readable.slice(0, maximumCharacters);
  return {
    content,
    extractionVersion: PUBLIC_TEXT_EXTRACTION_VERSION_V1,
    truncated: readable.length > content.length,
  };
}

const RAW_SKIP_TAGS_V1 = new Set(["script", "style", "noscript", "template"]);

const SUBTREE_SKIP_TAGS_V1 = new Set([
  "svg",
  "canvas",
  "iframe",
  "object",
  "embed",
  "form",
  "nav",
  "footer",
  "header",
  "aside",
]);

const BLOCK_BREAK_TAGS_V1 = new Set([
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "li",
  "blockquote",
  "pre",
  "tr",
  "td",
  "th",
  "div",
  "section",
  "article",
  "main",
]);

const COOKIE_BANNER_ATTR_RE_V1 = /(?:cookie|consent|gdpr)/iu;
const ROLE_MAIN_ATTR_RE_V1 =
  /\brole\s*=\s*(?:"main"|'main'|main(?=[\s>/]|$))/iu;

function normalizeExtractedLinesV1(rawText: string): string {
  const plain = decodeHtmlEntitiesV1(rawText);
  const lines = plain
    .split(/\r?\n/gu)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean);
  const seen = new Set<string>();
  return lines
    .filter((line) => {
      if (seen.has(line)) return false;
      seen.add(line);
      return true;
    })
    .join("\n")
    .trim();
}

/**
 * Single-pass O(n) HTML-to-readable-text extractor. Avoids backtracking
 * regular expressions so malformed or adversarial HTML (such as megabytes of
 * unclosed `<div `, `<script `, or `<!--`) completes in milliseconds.
 */
function readableHtmlTextV1(source: string): string {
  const len = source.length;
  const lower = source.toLowerCase();
  const fullChunks: string[] = [];
  const mainChunks: string[] = [];
  const skipStack: string[] = [];
  let mainTag: string | undefined;
  let mainDepth = 0;
  let capturedMain = false;

  const emit = (text: string) => {
    if (!text) return;
    fullChunks.push(text);
    if (mainDepth > 0 && !capturedMain) {
      mainChunks.push(text);
    }
  };

  let i = 0;
  while (i < len) {
    const ch = source.charCodeAt(i);
    if (ch !== 60 /* '<' */) {
      const nextLt = source.indexOf("<", i + 1);
      const end = nextLt === -1 ? len : nextLt;
      if (skipStack.length === 0) {
        emit(source.slice(i, end));
      }
      i = end;
      continue;
    }

    // HTML comment: `<!-- ... -->` (unclosed comment runs to EOF in O(1))
    if (source.startsWith("<!--", i)) {
      const commentEnd = source.indexOf("-->", i + 4);
      if (commentEnd === -1) break;
      if (skipStack.length === 0) emit(" ");
      i = commentEnd + 3;
      continue;
    }

    const gt = source.indexOf(">", i + 1);
    if (gt === -1) {
      // Unclosed tag runs to EOF without quadratic rescanning.
      break;
    }

    const inner = source.slice(i + 1, gt);
    const trimmedInner = inner.trim();
    if (
      !trimmedInner ||
      trimmedInner.startsWith("!") ||
      trimmedInner.startsWith("?")
    ) {
      i = gt + 1;
      continue;
    }

    const isClosing = trimmedInner.startsWith("/");
    const nameStart = isClosing ? 1 : 0;
    let nameEnd = nameStart;
    while (nameEnd < trimmedInner.length) {
      const code = trimmedInner.charCodeAt(nameEnd);
      const isNameChar =
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 45;
      if (!isNameChar) break;
      nameEnd += 1;
    }
    const tagName = trimmedInner.slice(nameStart, nameEnd).toLowerCase();
    if (!tagName) {
      i = gt + 1;
      continue;
    }
    const attrs = trimmedInner.slice(nameEnd);
    const selfClosing = !isClosing && trimmedInner.endsWith("/");

    if (isClosing) {
      if (skipStack.length > 0) {
        for (let s = skipStack.length - 1; s >= 0; s -= 1) {
          if (skipStack[s] === tagName) {
            skipStack.length = s;
            break;
          }
        }
      } else {
        if (BLOCK_BREAK_TAGS_V1.has(tagName)) {
          emit("\n");
        } else {
          emit(" ");
        }
        if (mainDepth > 0 && tagName === mainTag) {
          mainDepth -= 1;
          if (mainDepth === 0) {
            capturedMain = true;
          }
        }
      }
      i = gt + 1;
      continue;
    }

    // Raw text skip tags (`<script>`, `<style>`, `<noscript>`, `<template>`):
    // jump straight to matching closing tag in O(n).
    if (RAW_SKIP_TAGS_V1.has(tagName)) {
      if (selfClosing) {
        i = gt + 1;
        continue;
      }
      const closeNeedle = `</${tagName}`;
      const closeIdx = lower.indexOf(closeNeedle, gt + 1);
      if (closeIdx === -1) break;
      const closeGt = source.indexOf(">", closeIdx + closeNeedle.length);
      if (closeGt === -1) break;
      if (skipStack.length === 0) emit(" ");
      i = closeGt + 1;
      continue;
    }

    if (skipStack.length > 0) {
      if (
        !selfClosing &&
        (SUBTREE_SKIP_TAGS_V1.has(tagName) ||
          ((tagName === "div" || tagName === "section") &&
            skipStack[skipStack.length - 1] === tagName))
      ) {
        skipStack.push(tagName);
      }
      i = gt + 1;
      continue;
    }

    const isCookieBanner =
      (tagName === "div" || tagName === "section") &&
      COOKIE_BANNER_ATTR_RE_V1.test(attrs);
    if (SUBTREE_SKIP_TAGS_V1.has(tagName) || isCookieBanner) {
      emit(" ");
      if (!selfClosing) {
        skipStack.push(tagName);
      }
      i = gt + 1;
      continue;
    }

    if (!selfClosing) {
      if (mainDepth > 0 && tagName === mainTag) {
        mainDepth += 1;
      } else if (
        !capturedMain &&
        mainDepth === 0 &&
        (tagName === "main" || ROLE_MAIN_ATTR_RE_V1.test(attrs))
      ) {
        mainTag = tagName;
        mainDepth = 1;
      }
    }

    if (BLOCK_BREAK_TAGS_V1.has(tagName)) {
      emit("\n");
    } else {
      emit(" ");
    }
    i = gt + 1;
  }

  const preferredText =
    mainChunks.length > 0 ? normalizeExtractedLinesV1(mainChunks.join("")) : "";
  if (preferredText) return preferredText;
  return normalizeExtractedLinesV1(fullChunks.join(""));
}

function normaliseJsonTextV1(source: string): string {
  try {
    return JSON.stringify(JSON.parse(source), null, 2).trim();
  } catch {
    return normalisePlainTextV1(source);
  }
}

function normalisePlainTextV1(source: string): string {
  return source
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

export function decodeHtmlEntitiesV1(value: string): string {
  const named: Readonly<Record<string, string>> = {
    amp: "&",
    apos: "'",
    bull: "•",
    cent: "¢",
    copy: "©",
    darr: "↓",
    deg: "°",
    divide: "÷",
    emsp: " ",
    ensp: " ",
    euro: "€",
    frac12: "½",
    frac14: "¼",
    frac34: "¾",
    gt: ">",
    hellip: "…",
    laquo: "«",
    larr: "←",
    ldquo: "“",
    lsquo: "‘",
    lt: "<",
    mdash: "—",
    middot: "·",
    nbsp: " ",
    ndash: "–",
    plusmn: "±",
    pound: "£",
    quot: String.fromCharCode(34),
    raquo: "»",
    rarr: "→",
    rdquo: "”",
    reg: "®",
    rsquo: "’",
    shy: "",
    thinsp: " ",
    times: "×",
    trade: "™",
    uarr: "↑",
    yen: "¥",
  };
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/giu,
    (entity, key: string) => {
      if (key.toLowerCase().startsWith("#x")) {
        const code = Number.parseInt(key.slice(2), 16);
        return isValidHtmlCodePointV1(code)
          ? String.fromCodePoint(code)
          : entity;
      }
      if (key.startsWith("#")) {
        const code = Number.parseInt(key.slice(1), 10);
        return isValidHtmlCodePointV1(code)
          ? String.fromCodePoint(code)
          : entity;
      }
      return named[key.toLowerCase()] ?? entity;
    },
  );
}

function isValidHtmlCodePointV1(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 0x10ffff &&
    !(value >= 0xd800 && value <= 0xdfff)
  );
}
function hasUrlControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return character === "\\" || code <= 0x1f;
  });
}

function isAscii(value: string): boolean {
  return Array.from(value).every(
    (character) => character.charCodeAt(0) <= 0x7f,
  );
}
export function assertPublicResearchFetchUrlV1(value: string): URL {
  if (typeof value !== "string" || hasUrlControlCharacter(value)) {
    throw new ResearchProviderError(
      "Public source URL is invalid.",
      "invalid_response",
    );
  }
  const url = assertPublicResearchUrl(value);
  const rawAuthority = value.split("://", 2)[1]?.split(/[/?#]/u, 1)[0] ?? "";
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.hash ||
    isIP(url.hostname) !== 0 ||
    !isAscii(url.hostname) ||
    url.hostname.includes("xn--") ||
    url.hostname.endsWith(".") ||
    rawAuthority.includes(":")
  ) {
    throw new ResearchProviderError(
      "Public source URL is not a canonical public HTTPS hostname.",
      "invalid_response",
    );
  }
  return url;
}

const PUBLIC_TEXT_CONTENT_TYPES = new Set([
  "application/json",
  "application/xhtml+xml",
  "application/xml",
  "text/html",
  "text/markdown",
  "text/plain",
  "text/xml",
]);

async function defaultPublicResearchLookupV1(
  hostname: string,
  signal: AbortSignal,
): Promise<readonly PublicResearchResolvedAddressV1[]> {
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  if (signal.aborted) throw publicResearchAbortErrorV1(signal);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const resolved = await awaitWithPublicResearchAbortV1(
      Promise.allSettled([
        resolver.resolve4(hostname),
        resolver.resolve6(hostname),
      ]),
      signal,
    );
    if (signal.aborted) throw publicResearchAbortErrorV1(signal);
    const addresses: PublicResearchResolvedAddressV1[] = [];
    const [ipv4, ipv6] = resolved;
    if (ipv4?.status === "rejected" && !isNoAddressErrorV1(ipv4.reason)) {
      throw ipv4.reason;
    }
    if (ipv6?.status === "rejected" && !isNoAddressErrorV1(ipv6.reason)) {
      throw ipv6.reason;
    }
    if (ipv4?.status === "fulfilled") {
      addresses.push(
        ...ipv4.value.map((address) => ({ address, family: 4 as const })),
      );
    }
    if (ipv6?.status === "fulfilled") {
      addresses.push(
        ...ipv6.value.map((address) => ({ address, family: 6 as const })),
      );
    }
    return addresses;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (signal.aborted) resolver.cancel();
  }
}

function isNoAddressErrorV1(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { readonly code?: unknown }).code;
  return code === "ENODATA" || code === "ENOTFOUND";
}

function assertPublicResearchAddressesV1(
  addresses: readonly PublicResearchResolvedAddressV1[],
): void {
  if (addresses.length === 0) {
    throw new ResearchProviderError(
      "Public source hostname did not resolve.",
      "invalid_response",
    );
  }
  for (const address of addresses) {
    if (
      (address.family !== 4 && address.family !== 6) ||
      isIP(address.address) !== address.family ||
      isSpecialAddressV1(address.address, address.family)
    ) {
      throw new ResearchProviderError(
        "Public source resolved to a special-use address.",
        "invalid_response",
      );
    }
  }
}

function isSpecialAddressV1(address: string, family: 4 | 6): boolean {
  if (family === 4) {
    if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/u.test(address))
      return true;
    const octets = address.split(".").map(Number);
    if (octets.some((octet) => octet > 255)) return true;
    const [first, second, third] = octets;
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      first >= 224 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 0) ||
      (first === 192 && second === 168) ||
      (first === 192 && second === 88 && third === 99) ||
      (first === 198 && second >= 18 && second <= 19) ||
      (first === 198 && second === 51 && third === 100) ||
      (first === 203 && second === 0 && third === 113)
    );
  }
  const words = parseIpv6Words(address);
  if (!words) return true;
  const [first, second, third, fourth, fifth, sixth] = words;
  const allZeroPrefix = words.slice(0, 6).every((word) => word === 0);
  const nat64WellKnown =
    first === 0x0064 &&
    second === 0xff9b &&
    words.slice(2, 6).every((word) => word === 0);
  return (
    allZeroPrefix ||
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 ||
    (first & 0xff00) === 0xff00 ||
    (first === 0x0100 && words.slice(1, 4).every((word) => word === 0)) ||
    nat64WellKnown ||
    (first === 0x0064 && second === 0xff9b && third === 0x0001) ||
    (first === 0x2001 && second === 0x0000) ||
    (first === 0x2001 && second === 0x0002 && third === 0x0000) ||
    (first === 0x2001 && second === 0x0010) ||
    (first === 0x2001 && second === 0x0020) ||
    (first === 0x2001 && second === 0x0004 && third === 0x0112) ||
    (first === 0x2001 && second === 0x0db8) ||
    first === 0x2002 ||
    first === 0x3ffe ||
    (first & 0xfff0) === 0x3ff0 ||
    (first === 0x0000 && second === 0x0000 && third === 0x0000) ||
    (first === 0x0000 &&
      second === 0x0000 &&
      third === 0x0000 &&
      fourth === 0x0000 &&
      fifth === 0x0000 &&
      sixth === 0xffff)
  );
}

function parseIpv6Words(value: string): readonly number[] | undefined {
  if (value.includes(".")) return undefined;
  const sections = value.toLowerCase().split("::");
  if (sections.length > 2) return undefined;
  const parseSection = (section: string): number[] | undefined => {
    if (!section) return [];
    const words = section.split(":");
    if (words.some((word) => !/^[0-9a-f]{1,4}$/u.test(word))) {
      return undefined;
    }
    return words.map((word) => Number.parseInt(word, 16));
  };
  const left = parseSection(sections[0] ?? "");
  const right = parseSection(sections[1] ?? "");
  if (!left || !right) return undefined;
  if (sections.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const zeroCount = 8 - left.length - right.length;
  if (zeroCount < 1) return undefined;
  return [...left, ...Array.from({ length: zeroCount }, () => 0), ...right];
}
/**
 * A socket lookup that always answers with the already-checked address, so
 * the connection cannot be rebound to a different (private) host. Node 20+
 * and Electron ask for `all: true` (address lists, for happy eyeballs); a
 * single-address answer to that request fails with "Invalid IP address".
 */
export function pinnedPublicResearchLookupV1(
  address: PublicResearchResolvedAddressV1,
): LookupFunction {
  return ((_hostname: string, options: unknown, callback: unknown) => {
    const done = (typeof options === "function" ? options : callback) as (
      ...args: unknown[]
    ) => void;
    const wantsAll =
      typeof options === "object" &&
      options !== null &&
      (options as { readonly all?: unknown }).all === true;
    if (wantsAll) {
      done(null, [{ address: address.address, family: address.family }]);
    } else {
      done(null, address.address, address.family);
    }
  }) as LookupFunction;
}

function requestPinnedHttpsV1(
  url: URL,
  address: PublicResearchResolvedAddressV1,
  context: PublicResearchHttpRequestContextV1,
): Promise<PublicResearchHttpResponseV1> {
  if (context.signal.aborted) {
    return Promise.reject(
      new ResearchProviderError("Research was cancelled.", "cancelled"),
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = httpsRequest(
      {
        headers: {
          accept:
            context.accept ??
            "text/html, application/xhtml+xml, text/markdown, text/plain, application/json, application/xml, text/xml",
          "user-agent": "Teyrin/1.0 (+desktop)",
        },
        hostname: url.hostname,
        lookup: pinnedPublicResearchLookupV1(address),
        method: "GET",
        path: `${url.pathname}${url.search}`,
        port: 443,
        rejectUnauthorized: true,
        servername: url.hostname,
      },
      (response) => {
        settled = true;
        resolve({
          body: response as AsyncIterable<Uint8Array>,
          cancel: () => response.destroy(),
          headers: {
            "content-length": headerValue(response.headers["content-length"]),
            "content-type": headerValue(response.headers["content-type"]),
            location: headerValue(response.headers["location"]),
          },
          statusCode: response.statusCode ?? 0,
        });
      },
    );
    const abort = () => request.destroy(new Error("aborted"));
    context.signal.addEventListener("abort", abort, { once: true });
    request.setTimeout(context.timeoutMs, () =>
      request.destroy(
        new ResearchProviderError(
          "Public source request timed out.",
          "timeout",
        ),
      ),
    );
    request.once("error", (error) => {
      if (!settled) reject(error);
    });
    request.once("close", () =>
      context.signal.removeEventListener("abort", abort),
    );
    request.end();
  });
}

async function boundedBodyV1(
  response: PublicResearchHttpResponseV1,
  maximumBytes: number,
  signal: AbortSignal,
  whenFull: "fail" | "stop" = "fail",
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let cancelled = false;
  const cancelResponse = () => {
    if (cancelled) return;
    cancelled = true;
    try {
      response.cancel?.();
    } catch {
      // Cancellation is best effort; the caller still fails closed.
    }
  };
  signal.addEventListener("abort", cancelResponse, { once: true });
  try {
    const iterator = response.body[Symbol.asyncIterator]();
    while (true) {
      const next = await awaitWithPublicResearchAbortV1(
        Promise.resolve(iterator.next()),
        signal,
      );
      if (next.done) break;
      const chunk = next.value;
      bytes += chunk.byteLength;
      if (bytes > maximumBytes) {
        cancelResponse();
        if (whenFull === "stop") {
          bytes -= chunk.byteLength;
          break;
        }
        throw new ResearchProviderError(
          "Public source exceeds the byte limit.",
          "limit_exceeded",
        );
      }
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener("abort", cancelResponse);
    if (signal.aborted) cancelResponse();
  }
  const output = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

interface PublicResearchDeadlineV1 {
  readonly signal: AbortSignal;
  readonly remainingMs: () => number;
  readonly expire: () => void;
  readonly dispose: () => void;
}

function createPublicResearchDeadlineV1(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): PublicResearchDeadlineV1 {
  const controller = new AbortController();
  const startedAt = Date.now();
  const expire = () => {
    if (controller.signal.aborted) return;
    controller.abort(
      new ResearchProviderError("Public source request timed out.", "timeout"),
    );
  };
  const cancel = () => {
    if (controller.signal.aborted) return;
    controller.abort(
      new ResearchProviderError("Research was cancelled.", "cancelled"),
    );
  };
  const timer = setTimeout(expire, timeoutMs);
  if (parent?.aborted) cancel();
  else parent?.addEventListener("abort", cancel, { once: true });
  return {
    signal: controller.signal,
    remainingMs: () => Math.max(0, timeoutMs - (Date.now() - startedAt)),
    expire,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", cancel);
    },
  };
}

function assertPublicResearchActiveV1(
  deadline: PublicResearchDeadlineV1,
): void {
  if (deadline.signal.aborted) {
    throw publicResearchAbortErrorV1(deadline.signal);
  }
  if (deadline.remainingMs() < 1) {
    deadline.expire();
    throw publicResearchAbortErrorV1(deadline.signal);
  }
}

function publicResearchAbortErrorV1(
  signal: AbortSignal,
): ResearchProviderError {
  return signal.reason instanceof ResearchProviderError
    ? signal.reason
    : new ResearchProviderError("Research was cancelled.", "cancelled");
}

function awaitWithPublicResearchAbortV1<T>(
  operation: PromiseLike<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(publicResearchAbortErrorV1(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(publicResearchAbortErrorV1(signal));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(operation).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function cancelPublicResearchResponseV1(
  response: PublicResearchHttpResponseV1 | undefined,
): void {
  try {
    response?.cancel?.();
  } catch {
    // The original failure remains the terminal result.
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
