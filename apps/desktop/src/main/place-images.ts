import {
  isAllowedGalleryImageUrl,
  validateGalleryCardPayload,
  type GalleryImageItemV1,
  type ValidatedRichCardV1,
} from "./rich-answer-cards.js";

const PLACE_IMAGES_TIMEOUT_MS = 2_600;
const THUMB_FETCH_TIMEOUT_MS = 1_400;
const MAX_INLINE_THUMB_BYTES = 250_000;

const BLOCKED_IMAGE_FILENAME_RE = /\.(?:svg|ogg|ogv|webm|pdf|tif|tiff)$/iu;
const NON_PHOTO_TITLE_RE =
  /\b(?:map|locator|flag|coat[_ ]of[_ ]arms|logo|icon|emblem|crest|seal|diagram|chart|plan|route|blank|stub|commons-logo|wiki|portrait|signature|badge|symbol|os[_ ]map|geograph[_ ]grid)\b/iu;

const OUTING_STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "around",
  "bad",
  "best",
  "bring",
  "cafe",
  "café",
  "children",
  "cold",
  "coming",
  "day",
  "days",
  "dog",
  "dogs",
  "drizzle",
  "family",
  "forecast",
  "from",
  "girls",
  "going",
  "good",
  "here",
  "holiday",
  "hours",
  "kids",
  "like",
  "mum",
  "mom",
  "dad",
  "near",
  "nearby",
  "next",
  "open",
  "opening",
  "outing",
  "pack",
  "pet",
  "pets",
  "poor",
  "price",
  "rain",
  "rainy",
  "shit",
  "should",
  "staying",
  "take",
  "taking",
  "that",
  "there",
  "thing",
  "things",
  "thinking",
  "this",
  "times",
  "today",
  "tomorrow",
  "trip",
  "visit",
  "visiting",
  "walk",
  "walking",
  "weather",
  "weekend",
  "were",
  "wet",
  "what",
  "whats",
  "where",
  "with",
  "worth",
]);

const SENSITIVE_PRIVATE_TOPIC_RE =
  /\b(?:divorce|solicitor|lawyer|attorney|barrister|court|custody|biopsy|cancer|chemo|chemotherapy|tumour|tumor|diagnosis|surgery|recovery|medical|hospital|clinic|gp\b|doctor|dentist|therapy|therapist|counsell?(?:ing|or)|psychiatr|alcoholics\s+anonymous|narcotics\s+anonymous|rehab|addiction|support\s+group|aa\s+meeting|meeting\b|funeral|crematorium|bereavement|bankruptcy|debt\s+advice|police\s+station|probation)\b/iu;

const PRIVATE_ADDRESS_OR_POSTCODE_RE =
  /(?:^\s*\d{1,5}[a-z]?\s+[a-z]|[£$]|\b\d{1,5}[a-z]?\s+[a-z][a-z' -]{1,30}\s+(?:street|st|road|rd|avenue|ave|lane|ln|close|cl|drive|dr|way|court|ct|crescent|cres|terrace|tce|grove|mews|place|pl|row|walk|rise|view|gardens)\b|\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b|\bflat\s+\d|\bapartment\s+\d|\bhouse\s+number\b)/iu;

const PERSONAL_RELATION_SUBJECT_RE =
  /\b(?:mum|mom|dad|mother|father|grandma|grandad|grandfather|grandmother|nan|nanna|nanny|gran|granny|aunt|auntie|uncle|cousin|nephew|niece|friend|friends|mate|mates|neighbour|neighbor|parents|in[- ]laws|brother|sister|colleague|boss|doctor|dentist|gp|vet|hospital|clinic|surgery|nursery|school|office|house|flat|home|apartment)\b/iu;

const PUBLIC_ATTRACTION_NOUN_RE =
  /\b(?:national\s+trust|english\s+heritage|historic\s+scotland|cadw|castle|museum|abbey|cathedral|palace|priory|country\s+park|national\s+park|nature\s+reserve|safari\s+park|theme\s+park|farm\s+park|wildlife\s+park|botanic(?:al)?\s+gardens?|zoo|aquarium|waterfall|gorge|lighthouse|observatory|arboretum|sanctuary|conservatory|visitor\s+cent(?:re|er)|woodland\s+park)\b/iu;

const KNOWN_ATTRACTION_DOMAINS = [
  "nationaltrust.org.uk",
  "english-heritage.org.uk",
  "historicenvironment.scot",
  "cadw.gov.wales",
  "visitbritain.com",
  "visitengland.com",
  "visitscotland.com",
  "visitwales.com",
  "woodlandtrust.org.uk",
  "rspb.org.uk",
  "forestryengland.uk",
  "wildlifetrusts.org",
  "nationalparks.uk",
  "tripadvisor.co.uk",
  "tripadvisor.com",
  "alltrails.com",
  "rhs.org.uk",
  "kew.org",
  "zsl.org",
  "beamish.org.uk",
  "artfund.org",
] as const;

const WIKIPEDIA_BIOGRAPHY_DESC_RE =
  /\b(?:born\s+\d{4}|politician|actor|actress|singer|songwriter|musician|footballer|cricketer|rugby|athlete|swimmer|author|novelist|poet|journalist|presenter|broadcaster|businessperson|entrepreneur|comedian|scientist|professor|bishop|lawyer|judge|artist|painter|sculptor|composer|director|playwright|historian|model)\b/iu;

const WIKIPEDIA_PLACE_DESC_RE =
  /\b(?:estate|house|hall|manor|castle|museum|park|garden|woodland|abbey|cathedral|palace|ruins|landmark|attraction|village|town|city|beach|coast|forest|reserve|valley|gorge|waterfall|island|hill|mountain|lake|reservoir|property|trust|heritage|site|monument|bridge|pier|zoo|aquarium|farm)\b/iu;

const GENERIC_PLACE_WORDS = new Set([
  "national",
  "trust",
  "english",
  "heritage",
  "visit",
  "england",
  "britain",
  "scotland",
  "wales",
  "north",
  "south",
  "east",
  "west",
  "park",
  "garden",
  "gardens",
  "country",
  "visitor",
  "centre",
  "center",
  "official",
  "home",
  "guide",
  "things",
  "about",
  "review",
  "reviews",
  "tickets",
  "opening",
  "hours",
  "times",
]);

function isSafeCandidatePhrase(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length < 3 || trimmed.length > 80) return false;
  if (PRIVATE_ADDRESS_OR_POSTCODE_RE.test(trimmed)) return false;
  if (PERSONAL_RELATION_SUBJECT_RE.test(trimmed)) return false;
  if (SENSITIVE_PRIVATE_TOPIC_RE.test(trimmed)) return false;
  return true;
}

function tokenizeDistinctiveWords(value: string): readonly string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]+/gu, " ")
    .split(/\s+/u)
    .filter(
      (word) =>
        word.length >= 3 &&
        !OUTING_STOPWORDS.has(word) &&
        !GENERIC_PLACE_WORDS.has(word),
    );
}

function lineHasKnownAttractionUrl(text: string): boolean {
  const urlMatches = text.match(/https?:\/\/[^\s)>"']+/giu) ?? [];
  for (const rawUrl of urlMatches) {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      if (
        KNOWN_ATTRACTION_DOMAINS.some(
          (domain) => host === domain || host.endsWith(`.${domain}`),
        )
      ) {
        return true;
      }
    } catch {
      // Ignore invalid URL fragments.
    }
  }
  return false;
}

/**
 * Extracts a clean place name from search result lines that reference a known
 * public attraction domain, ONLY when the extracted place name also appears
 * in the user's own prompt (never forwarding raw private search terms).
 */
function matchPlaceFromAttractionResults(
  prompt: string,
  evidenceItems: readonly PlaceGalleryWebEvidenceV1[],
): string | undefined {
  const promptTokens = new Set(tokenizeDistinctiveWords(prompt));
  if (promptTokens.size === 0) return undefined;

  for (const item of evidenceItems) {
    const content = item.content ?? "";
    if (!content) continue;
    const lines = content.split(/\r?\n/gu);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const windowText = [
        lines[idx - 1] ?? "",
        lines[idx] ?? "",
        lines[idx + 1] ?? "",
      ].join("\n");
      if (!lineHasKnownAttractionUrl(windowText)) continue;

      // Extract title-like segments from the result block (strip URLs & domain suffixes)
      const candidates = [lines[idx - 1] ?? "", lines[idx] ?? ""]
        .map((line) =>
          line
            .replace(/https?:\/\/\S+/giu, " ")
            .replace(/^\s*(?:\[\d+\]|\d+\.|[-*•])\s*/u, "")
            .replace(
              /\s*[|–—-]\s*(?:National Trust|English Heritage|Tripadvisor|Visit\s+\w+|Woodland Trust|RSPB|AllTrails|RHS|Forestry England).*$/iu,
              "",
            )
            .replace(/[^a-zA-Z0-9\s'-]+/gu, " ")
            .replace(/\s+/gu, " ")
            .trim(),
        )
        .filter((s) => s.length >= 3 && s.length <= 80);

      for (const titleCandidate of candidates) {
        const titleWords = tokenizeDistinctiveWords(titleCandidate);
        if (titleWords.length === 0) continue;
        const matchedWords = titleWords.filter((w) => promptTokens.has(w));
        if (matchedWords.length === 0) continue;
        // Build the clean venue phrase strictly from the matched title words
        // (anchored to what the user explicitly named in their own prompt).
        const originalWords = titleCandidate.split(/\s+/u).slice(0, 4);
        const kept = originalWords.filter((word) => {
          const lower = word.toLowerCase();
          return (
            promptTokens.has(lower) ||
            PUBLIC_ATTRACTION_NOUN_RE.test(word) ||
            lower === "national" ||
            lower === "trust"
          );
        });
        const cleanSubject = kept.join(" ").trim();
        if (isSafeCandidatePhrase(cleanSubject)) {
          return cleanSubject;
        }
      }
    }
  }
  return undefined;
}

export interface PlaceGalleryWebEvidenceV1 {
  readonly content?: string;
  readonly query: string;
}

/**
 * Extracts a clean public place / attraction subject ONLY when:
 * 1. The user's own prompt does not concern private medical/legal/support
 *    topics or private street addresses, AND
 * 2. Either a search result from a known public attraction site confirms a
 *    place name that also appears in the user's own message, OR the user's own
 *    message explicitly names a sightseeing landmark noun (e.g. "Alnwick Castle").
 *
 * NEVER constructs a Wikipedia lookup from arbitrary web search query words.
 */
export function extractPlaceGallerySubjectV1(input: {
  readonly prompt: string;
  readonly webSearchEvidence?: readonly PlaceGalleryWebEvidenceV1[];
  readonly webSearchQueries?: readonly string[];
}): string | undefined {
  const trimmedPrompt = input.prompt.trim();
  if (trimmedPrompt.length < 3 || trimmedPrompt.length > 320) return undefined;
  if (
    SENSITIVE_PRIVATE_TOPIC_RE.test(trimmedPrompt) ||
    PRIVATE_ADDRESS_OR_POSTCODE_RE.test(trimmedPrompt)
  ) {
    return undefined;
  }

  // 1. Confirmed match between the user's own prompt and a known public
  // attraction site result title (never built from raw search query words).
  if (input.webSearchEvidence && input.webSearchEvidence.length > 0) {
    const confirmed = matchPlaceFromAttractionResults(
      trimmedPrompt,
      input.webSearchEvidence,
    );
    if (confirmed) return confirmed;
  }

  // 2. Direct prompt extraction ONLY when the candidate phrase itself contains
  // an explicit sightseeing landmark/venue noun (never bare personal names).
  const cleanedPrompt = trimmedPrompt
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/site:\S+/giu, " ")
    .replace(/[^a-zA-Z0-9\s'-]+/gu, " ")
    .trim();
  const direct =
    /\b(?:thinking\s+of(?:\s+going\s+to|\s+visiting)?|visiting|visit|going\s+to|day\s+out\s+at|trip\s+to)\s+([a-zA-Z][a-zA-Z' -]{2,50}?)(?=\s+(?:tomorrow|today|this|next|in|with|for|near|opening|weather|dog|kids|family|prices?|tickets?|hours?|my\s+\w+)\b|$)/iu.exec(
      cleanedPrompt,
    );
  if (direct?.[1]) {
    const phrase = direct[1]
      .split(/\s+/u)
      .filter((w) => w.length >= 2 && !OUTING_STOPWORDS.has(w.toLowerCase()))
      .slice(0, 4)
      .join(" ")
      .trim();
    if (
      PUBLIC_ATTRACTION_NOUN_RE.test(phrase) &&
      isSafeCandidatePhrase(phrase)
    ) {
      return phrase;
    }
  }

  return undefined;
}

function normalizeWikimediaImageUrl(
  raw: string | undefined,
): string | undefined {
  if (!raw || !isAllowedGalleryImageUrl(raw)) return undefined;
  try {
    const parsed = new URL(raw.trim());
    parsed.search = "";
    parsed.hash = "";
    if (BLOCKED_IMAGE_FILENAME_RE.test(parsed.pathname)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

async function fetchBoundedImageDataUrlV1(
  imageUrl: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    if (!isAllowedGalleryImageUrl(imageUrl)) {
      return undefined;
    }
    const thumbSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(THUMB_FETCH_TIMEOUT_MS)])
      : AbortSignal.timeout(THUMB_FETCH_TIMEOUT_MS);
    const res = await fetchImpl(imageUrl, {
      headers: {
        accept: "image/jpeg,image/png,image/webp",
        "user-agent": "TeyrinDesktop/1.0 (https://teyrin.app)",
      },
      method: "GET",
      signal: thumbSignal,
    });
    if (!res.ok) return undefined;
    const rawMime = (res.headers.get("content-type") ?? "")
      .split(";", 1)[0]!
      .trim()
      .toLowerCase();
    if (
      rawMime !== "image/jpeg" &&
      rawMime !== "image/png" &&
      rawMime !== "image/webp"
    ) {
      return undefined;
    }
    const declaredLength = Number.parseInt(
      res.headers.get("content-length") ?? "",
      10,
    );
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_INLINE_THUMB_BYTES
    ) {
      return undefined;
    }
    const reader = res.body?.getReader();
    let bytes: Uint8Array;
    if (reader) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_INLINE_THUMB_BYTES) {
          await reader.cancel().catch(() => undefined);
          return undefined;
        }
        chunks.push(value);
      }
      bytes = Buffer.concat(chunks);
    } else {
      const arr = new Uint8Array(await res.arrayBuffer());
      if (arr.byteLength === 0 || arr.byteLength > MAX_INLINE_THUMB_BYTES) {
        return undefined;
      }
      bytes = arr;
    }
    if (bytes.byteLength === 0) return undefined;
    return `data:${rawMime};base64,${Buffer.from(bytes).toString("base64")}`;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort, bounded lookup of up to 4 public Wikimedia Commons / Wikipedia
 * photographs for a confirmed landmark or attraction. Downloads compact
 * thumbnail data URLs in the main process so Electron's strict renderer CSP
 * (`img-src 'self' data:`) displays them safely without external renderer
 * network requests. Never throws; returns undefined when unavailable or slow.
 */
export async function fetchPublicPlaceGalleryV1(
  subject: string,
  options?: {
    readonly fetchImplementation?: typeof fetch;
    readonly includeInlineDataUrls?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<ValidatedRichCardV1 | undefined> {
  const cleanSubject = subject.trim().slice(0, 80);
  if (!isSafeCandidatePhrase(cleanSubject)) return undefined;
  const fetchImpl = options?.fetchImplementation ?? fetch;
  const combinedSignal = options?.signal
    ? AbortSignal.any([
        options.signal,
        AbortSignal.timeout(PLACE_IMAGES_TIMEOUT_MS),
      ])
    : AbortSignal.timeout(PLACE_IMAGES_TIMEOUT_MS);

  try {
    // 1. Find the canonical English Wikipedia article for this place.
    const searchUrl = new URL("https://en.wikipedia.org/w/api.php");
    searchUrl.searchParams.set("action", "query");
    searchUrl.searchParams.set("list", "search");
    searchUrl.searchParams.set("srsearch", cleanSubject);
    searchUrl.searchParams.set("srlimit", "3");
    searchUrl.searchParams.set("format", "json");

    const searchRes = await fetchImpl(searchUrl.toString(), {
      headers: {
        accept: "application/json",
        "user-agent": "TeyrinDesktop/1.0 (https://teyrin.app)",
      },
      method: "GET",
      signal: combinedSignal,
    });
    if (!searchRes.ok) return undefined;
    const searchJson = (await searchRes.json()) as {
      readonly query?: {
        readonly search?: readonly { readonly title?: string }[];
      };
    };
    const articleTitle = searchJson.query?.search?.[0]?.title?.trim();
    if (!articleTitle) return undefined;

    // 2. Fetch article lead thumbnail + page images + short description.
    const imagesUrl = new URL("https://en.wikipedia.org/w/api.php");
    imagesUrl.searchParams.set("action", "query");
    imagesUrl.searchParams.set("titles", articleTitle);
    imagesUrl.searchParams.set("prop", "pageimages|images|info|description");
    imagesUrl.searchParams.set("inprop", "url");
    imagesUrl.searchParams.set("pithumbsize", "400");
    imagesUrl.searchParams.set("imlimit", "14");
    imagesUrl.searchParams.set("format", "json");

    const imgRes = await fetchImpl(imagesUrl.toString(), {
      headers: {
        accept: "application/json",
        "user-agent": "TeyrinDesktop/1.0 (https://teyrin.app)",
      },
      method: "GET",
      signal: combinedSignal,
    });
    if (!imgRes.ok) return undefined;
    const imgJson = (await imgRes.json()) as {
      readonly query?: {
        readonly pages?: Record<
          string,
          {
            readonly description?: string;
            readonly fullurl?: string;
            readonly images?: readonly { readonly title?: string }[];
            readonly thumbnail?: { readonly source?: string };
            readonly title?: string;
          }
        >;
      };
    };
    const page = Object.values(imgJson.query?.pages ?? {})[0];
    if (!page) return undefined;
    if (
      typeof page.description === "string" &&
      WIKIPEDIA_BIOGRAPHY_DESC_RE.test(page.description) &&
      !WIKIPEDIA_PLACE_DESC_RE.test(page.description)
    ) {
      return undefined;
    }
    const articleUrl =
      typeof page.fullurl === "string" && page.fullurl.startsWith("https://")
        ? page.fullurl
        : `https://en.wikipedia.org/wiki/${encodeURIComponent(articleTitle.replace(/\s+/gu, "_"))}`;

    const items: GalleryImageItemV1[] = [];
    const seen = new Set<string>();
    const addImage = (rawUrl: string | undefined, alt: string) => {
      const url = normalizeWikimediaImageUrl(rawUrl);
      if (!url) return;
      if (seen.has(url) || items.length >= 4) return;
      seen.add(url);
      items.push({
        alt,
        attribution: "Wikipedia · Wikimedia Commons",
        sourceTitle: articleTitle,
        sourceUrl: articleUrl,
        url,
      });
    };

    if (page.thumbnail?.source) {
      addImage(page.thumbnail.source, articleTitle);
    }

    const fileTitles = (page.images ?? [])
      .map((entry) => entry.title?.trim() ?? "")
      .filter(
        (title) =>
          title.startsWith("File:") &&
          !BLOCKED_IMAGE_FILENAME_RE.test(title) &&
          !NON_PHOTO_TITLE_RE.test(title),
      )
      .slice(0, 8);

    if (fileTitles.length > 0 && items.length < 4) {
      const infoUrl = new URL("https://en.wikipedia.org/w/api.php");
      infoUrl.searchParams.set("action", "query");
      infoUrl.searchParams.set("titles", fileTitles.join("|"));
      infoUrl.searchParams.set("prop", "imageinfo");
      infoUrl.searchParams.set("iiprop", "url|size|mime");
      infoUrl.searchParams.set("iiurlwidth", "400");
      infoUrl.searchParams.set("format", "json");

      const infoRes = await fetchImpl(infoUrl.toString(), {
        headers: {
          accept: "application/json",
          "user-agent": "TeyrinDesktop/1.0 (https://teyrin.app)",
        },
        method: "GET",
        signal: combinedSignal,
      });
      if (infoRes.ok) {
        const infoJson = (await infoRes.json()) as {
          readonly query?: {
            readonly pages?: Record<
              string,
              {
                readonly imageinfo?: readonly {
                  readonly height?: number;
                  readonly mime?: string;
                  readonly thumburl?: string;
                  readonly url?: string;
                  readonly width?: number;
                }[];
                readonly title?: string;
              }
            >;
          };
        };
        for (const filePage of Object.values(infoJson.query?.pages ?? {})) {
          if (items.length >= 4) break;
          const info = filePage.imageinfo?.[0];
          if (!info) continue;
          const mime = (info.mime ?? "").toLowerCase();
          if (
            mime !== "image/jpeg" &&
            mime !== "image/png" &&
            mime !== "image/webp"
          ) {
            continue;
          }
          if (
            typeof info.width === "number" &&
            typeof info.height === "number" &&
            (info.width < 320 || info.height < 200)
          ) {
            continue;
          }
          const thumbUrl = info.thumburl ?? info.url;
          const cleanAlt =
            filePage.title
              ?.replace(/^File:/iu, "")
              .replace(/\.[a-z0-9]+$/iu, "")
              .replace(/[_-]+/gu, " ")
              .trim() || articleTitle;
          addImage(thumbUrl, cleanAlt);
        }
      }
    }

    const enrichedItems: GalleryImageItemV1[] =
      options?.includeInlineDataUrls === false
        ? items
        : await Promise.all(
            items.map(async (item) => {
              const dataUrl = await fetchBoundedImageDataUrlV1(
                item.url,
                fetchImpl,
                combinedSignal,
              );
              return dataUrl ? { ...item, dataUrl } : item;
            }),
          );

    const payload = validateGalleryCardPayload({
      images: enrichedItems,
      schemaVersion: 1,
      title: articleTitle,
    });
    if (!payload) return undefined;
    return {
      blockText: `\`\`\`teyrin-gallery\n${JSON.stringify(payload)}\n\`\`\``,
      dedupeKey: `gallery:${articleTitle.toLowerCase()}`,
      kind: "teyrin-gallery",
      payload,
    };
  } catch {
    return undefined;
  }
}
