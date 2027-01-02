/**
 * Product and setup cards inside an answer (```teyrin-cards). The model writes
 * the facts; Teyrin checks the shape, keeps only links to pages this answer
 * really used, and adds the photo itself. Pure, so the window can use it too.
 */

export type AnswerCardToneV1 = "accent" | "amber" | "green" | "muted" | "red";

export interface CardPhotoPageV1 {
  /** The picture a search showed beside this page, for shops that refuse. */
  readonly photoUrl?: string;
  readonly url: string;
}

export interface AnswerCardImageV1 {
  readonly alt: string;
  readonly attribution?: string;
  /** The safe public subject Teyrin looked up, for idempotent finalisation. */
  readonly query?: string;
  readonly sourceTitle?: string;
  readonly sourceUrl?: string;
  readonly url: string;
}

export interface AnswerCardCalculatorV1 {
  readonly base: number;
  readonly label: string;
  readonly max: number;
  readonly min: number;
  readonly step: number;
  readonly value: number;
}

export interface AnswerCardItemV1 {
  readonly amount?: number;
  readonly badge?: string;
  readonly chips?: readonly string[];
  /** Extra facts revealed on demand rather than crowding the summary. */
  readonly details?: readonly string[];
  /** Added only by Teyrin's own public-photo lookup. */
  readonly image?: AnswerCardImageV1;
  /** A generic public subject requested by the model; never an image URL. */
  readonly imageQuery?: string;
  readonly points?: readonly string[];
  readonly price?: string;
  readonly priceNote?: string;
  readonly subtitle?: string;
  readonly title: string;
  readonly tone?: AnswerCardToneV1;
  readonly unit?: string;
  readonly url?: string;
}

export interface AnswerCardsPayloadV1 {
  readonly calculator?: AnswerCardCalculatorV1;
  /** General recommendations can receive photos; product picks keep page photos. */
  readonly kind?: "collection" | "picks";
  readonly items: readonly AnswerCardItemV1[];
  /** What joins the items, such as "Tailscale": draws them as one set-up. */
  readonly link?: string;
  readonly linkNote?: string;
  /** Added by phone standalone photo resolution for synced collection cards. */
  readonly photosResolved?: boolean;
  /** Only Teyrin writes this, once the links have been checked. */
  readonly schemaVersion?: 1;
  readonly title?: string;
}

const MAX_ITEMS = 6;
const CARDS_BLOCK_RE = /```teyrin-cards[^\n]*\n([\s\S]*?)(?:```|$)/gu;
const TONES: ReadonlySet<string> = new Set([
  "accent",
  "amber",
  "green",
  "muted",
  "red",
]);

const UNSURE_BADGE_RE =
  /\b(?:unconfirmed|not\s+confirmed|unknown|check\s+(?:stock|price|availability)|limited|low\s+stock|few\s+left|out\s+of\s+stock|sold\s+out|unavailable|pre-?order)\b/iu;

function words(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value)
    // Cards show plain words, so any Markdown marks would be left on screen.
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\[\[(?:source|cite):[^\]]*\]\]/giu, "")
    .replace(/\*\*|__|`/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (text.length <= limit) return text || undefined;
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

function list(value: unknown, count: number, limit: number) {
  if (!Array.isArray(value)) return undefined;
  const items = value.flatMap((entry) => words(entry, limit) ?? []);
  return items.length > 0 ? items.slice(0, count) : undefined;
}

function pageUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2_048) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) {
      return undefined;
    }
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

const ALLOWED_ANSWER_IMAGE_HOSTS = new Set([
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
]);

/** General card photos come from Teyrin's Wikimedia lookup, never the model. */
function answerCardImage(value: unknown): AnswerCardImageV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const item = value as Record<string, unknown>;
  const rawUrl = item["url"];
  if (typeof rawUrl !== "string") return undefined;
  try {
    const url = new URL(rawUrl.trim());
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      !ALLOWED_ANSWER_IMAGE_HOSTS.has(url.hostname.toLowerCase())
    ) {
      return undefined;
    }
    url.hash = "";
    const sourceUrl = pageUrl(item["sourceUrl"]);
    const alt = words(item["alt"], 160) ?? "Photo";
    const query = words(item["query"], 80);
    return {
      alt,
      ...(words(item["attribution"], 120)
        ? { attribution: words(item["attribution"], 120) }
        : {}),
      ...(query ? { query } : {}),
      ...(words(item["sourceTitle"], 120)
        ? { sourceTitle: words(item["sourceTitle"], 120) }
        : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      url: url.href,
    };
  } catch {
    return undefined;
  }
}

/** The same page, whatever tracking or "www." a link carries. */
/**
 * The address to link to, when the answer really used that page. Answers often
 * drop or change the part after "?". Dropping it is harmless; where the answer
 * added one, the address that was really read is used instead.
 */
function usedPageFor(
  url: string,
  known: ReadonlyMap<string, string>,
): string | undefined {
  const key = samePageKey(url);
  if (!key) return undefined;
  if (known.has(key)) return known.get(key);
  const [path = "", query] = key.split("?");
  // A front page, or a page told apart only by its query, is not a match.
  if (!path.includes("/")) return undefined;
  if (query) return known.get(path);
  const variants = [...known.keys()].filter((page) =>
    page.startsWith(`${path}?`),
  );
  // Keep the address actually read. A model-dropped query can be the product
  // id, and a model-added query can carry tracking or private text.
  return variants.length === 1 ? known.get(variants[0]!) : undefined;
}

function samePageKey(value: string): string | undefined {
  const href = pageUrl(value);
  if (!href) return undefined;
  const url = new URL(href);
  for (const name of [...url.searchParams.keys()]) {
    if (/^(?:utm_|gclid|fbclid|msclkid|ref$|srsltid)/iu.test(name)) {
      url.searchParams.delete(name);
    }
  }
  url.searchParams.sort();
  return `${url.hostname.replace(/^www\./u, "")}${url.pathname.replace(/\/+$/u, "")}${url.search}`;
}

function parseLoosely(raw: string): unknown {
  const text = raw.trim();
  for (const attempt of [
    text,
    // Slips models make: curly quotes around names, and a comma too many.
    text
      .replace(/([{,[:]\s*)[“”]/gu, '$1"')
      .replace(/[“”](\s*[:,}\]])/gu, '"$1')
      .replace(/,(\s*[}\]])/gu, "$1"),
  ]) {
    try {
      return JSON.parse(attempt) as unknown;
    } catch {
      // Try the next reading.
    }
  }
  return undefined;
}

function answerCardCalculator(
  value: unknown,
): AnswerCardCalculatorV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const item = value as Record<string, unknown>;
  const numbers = ["base", "min", "max", "step", "value"].map(
    (key) => item[key],
  );
  if (
    numbers.some(
      (number) =>
        typeof number !== "number" ||
        !Number.isInteger(number) ||
        Math.abs(number) > 1_000,
    )
  ) {
    return undefined;
  }
  const [base, min, max, step, requested] = numbers as number[];
  const label = words(item["label"], 40) ?? "Servings";
  if (base! <= 0 || min! < 1 || max! <= min! || step! <= 0) {
    return undefined;
  }
  return {
    base: base!,
    label,
    max: max!,
    min: min!,
    step: step!,
    value: Math.min(max!, Math.max(min!, requested!)),
  };
}

export function parseAnswerCardsV1(
  raw: string,
): AnswerCardsPayloadV1 | undefined {
  const parsed = parseLoosely(raw);
  const record = (
    Array.isArray(parsed) ? { items: parsed } : (parsed ?? {})
  ) as Record<string, unknown>;
  if (!Array.isArray(record["items"])) return undefined;
  const items: AnswerCardItemV1[] = [];
  for (const entry of record["items"].slice(0, MAX_ITEMS)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const title = words(item["title"] ?? item["name"], 90);
    if (!title) continue;
    const amount =
      typeof item["amount"] === "number" &&
      Number.isFinite(item["amount"]) &&
      Math.abs(item["amount"]) <= 1_000_000_000
        ? item["amount"]
        : undefined;
    const badge = words(item["badge"], 48);
    const chips = list(item["chips"], 6, 36);
    const details = list(item["details"], 6, 240);
    const image = answerCardImage(item["image"]);
    const imageQuery = words(item["imageQuery"], 80);
    const points = list(item["points"], 5, 180);
    const price = words(item["price"], 40);
    const priceNote = words(item["priceNote"], 120);
    const subtitle = words(item["subtitle"], 140);
    const unit = words(item["unit"], 16);
    // Green says "good to go", which an unsure badge is not.
    const tone =
      badge && UNSURE_BADGE_RE.test(badge) && item["tone"] !== "red"
        ? "amber"
        : item["tone"];
    const url = pageUrl(item["url"]);
    items.push({
      ...(amount !== undefined ? { amount } : {}),
      ...(badge ? { badge } : {}),
      ...(chips ? { chips } : {}),
      ...(details ? { details } : {}),
      ...(image ? { image } : {}),
      ...(imageQuery ? { imageQuery } : {}),
      ...(points ? { points } : {}),
      ...(price ? { price } : {}),
      ...(priceNote ? { priceNote } : {}),
      ...(subtitle ? { subtitle } : {}),
      title,
      ...(unit ? { unit } : {}),
      ...(typeof tone === "string" && TONES.has(tone)
        ? { tone: tone as AnswerCardToneV1 }
        : {}),
      ...(url ? { url } : {}),
    });
  }
  if (items.length === 0) return undefined;
  const link = items.length > 1 ? words(record["link"], 60) : undefined;
  const linkNote = link ? words(record["linkNote"], 90) : undefined;
  const title = words(record["title"], 90);
  const kind =
    record["kind"] === "collection" || record["kind"] === "picks"
      ? record["kind"]
      : undefined;
  const calculator =
    kind === "collection"
      ? answerCardCalculator(record["calculator"])
      : undefined;
  return {
    ...(calculator ? { calculator } : {}),
    ...(kind ? { kind } : {}),
    items,
    ...(link ? { link } : {}),
    ...(linkNote ? { linkNote } : {}),
    ...(record["photosResolved"] === true ? { photosResolved: true } : {}),
    ...(record["schemaVersion"] === 1 ? { schemaVersion: 1 as const } : {}),
    ...(title ? { title } : {}),
  };
}

export function scaleAnswerCardAmountV1(
  amount: number,
  calculator: AnswerCardCalculatorV1,
  servings: number,
): number {
  const selected = Math.min(calculator.max, Math.max(calculator.min, servings));
  return Math.round((amount * selected * 100) / calculator.base) / 100;
}

export function formatAnswerCardAmountV1(value: number): string {
  return new Intl.NumberFormat("en-GB", {
    maximumFractionDigits: 2,
  }).format(value);
}

export function hasAnswerCardsV1(content: string): boolean {
  return /```teyrin-cards\b/u.test(content);
}

/**
 * Settles the cards in a finished answer. A link stays only when it goes to a
 * page this answer used or the person gave, so a card never sends anyone to
 * an address a model made up. Cards that cannot be read are left out.
 */
function settleAnswerCardsV1(
  content: string,
  usedPages: readonly string[],
  keepResolvedPhotos: boolean,
): string {
  if (!hasAnswerCardsV1(content)) return content;
  const known = new Map<string, string>();
  for (const page of usedPages) {
    const href = pageUrl(page);
    const key = href ? samePageKey(href) : undefined;
    if (href && key && !known.has(key)) known.set(key, href);
  }
  return content
    .replace(CARDS_BLOCK_RE, (_block, body: string) => {
      const cards = parseAnswerCardsV1(body);
      if (!cards) return readableTitles(body);
      const { photosResolved: _ignoredPhotosResolved, ...restCards } = cards;
      void _ignoredPhotosResolved;
      const checked: AnswerCardsPayloadV1 = {
        ...restCards,
        items: cards.items.map(
          ({ url, image, imageQuery: _imageQuery, ...item }) => {
            void _imageQuery;
            const page = url ? usedPageFor(url, known) : undefined;
            return {
              ...item,
              ...(keepResolvedPhotos && image ? { image } : {}),
              ...(page ? { url: page } : {}),
            };
          },
        ),
        schemaVersion: 1,
      };
      return `\`\`\`teyrin-cards\n${JSON.stringify(checked)}\n\`\`\``;
    })
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function checkAnswerCardsV1(
  content: string,
  usedPages: readonly string[],
): string {
  // A model can request a photo subject, but can never supply the photo itself.
  return settleAnswerCardsV1(content, usedPages, false);
}

const GENERAL_PHOTO_ALLOWED_CHARS_RE = /^[\p{L}\p{N}\s&-]+$/u;
const GENERAL_PHOTO_POSSESSIVE_RE = /(?:'s|’s|s'|s’)(?:\b|$)/iu;
const GENERAL_PHOTO_PERSONAL_RELATION_RE =
  /\b(?:my|our|your|his|her|their|mine|ours|wife|husband|partner|daughter|son|mum|mom|dad|mother|father|sister|brother|friend|boss|colleague|client|doctor|dentist|solicitor|accountant|neighbour|neighbor|family\s+photo)\b/iu;
const GENERAL_PHOTO_SENSITIVE_RE =
  /\b(?:medical|diagnosis|prescription|prescribed|medication|symptom|therapy|therapist|salary|payslip|payroll|tax|hmrc|bank|banking|mortgage|loan|invoice|receipt|passport|password|passcode|pin|secret|token|api\s*key|confidential|private|divorce|legal|lawsuit|court|police|complaint|account\s+number|sort\s+code|iban|cvv|ssn|nhs)\b/iu;
const GENERAL_PHOTO_UK_POSTCODE_RE = /\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/iu;
const GENERAL_PHOTO_ADDRESS_RE =
  /\b\d+\s+[\p{L}]+(?:\s+[\p{L}]+){0,2}\s+(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|close|court|ct|crescent|way|place|pl|terrace|gardens|grove|park)\b/iu;
const GENERAL_PHOTO_LONG_DIGITS_RE = /\d{4,}/u;
const GENERAL_PHOTO_COMMON_NON_NAMES = new Set([
  "you",
  "your",
  "live",
  "lives",
  "living",
  "work",
  "works",
  "working",
  "have",
  "has",
  "prefer",
  "prefers",
  "like",
  "likes",
  "love",
  "loves",
  "use",
  "uses",
  "want",
  "wants",
  "need",
  "needs",
  "plan",
  "plans",
  "based",
  "from",
  "near",
  "with",
  "called",
  "named",
  "born",
  "aged",
  "old",
  "year",
  "years",
  "month",
  "months",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "uk",
  "gb",
  "us",
  "usa",
  "england",
  "scotland",
  "wales",
  "ireland",
  "london",
  "manchester",
  "newcastle",
  "hexham",
  "york",
  "leeds",
  "edinburgh",
  "glasgow",
  "bristol",
  "oxford",
  "cambridge",
  "british",
  "english",
  "metric",
  "imperial",
  "daughter",
  "daughters",
  "son",
  "sons",
  "wife",
  "husband",
  "partner",
  "child",
  "children",
  "kids",
  "toddler",
  "baby",
  "dog",
  "cat",
  "pet",
  "home",
  "house",
  "garden",
  "room",
  "build",
  "project",
  "work",
  "food",
  "snack",
  "snacks",
  "the",
  "this",
  "that",
  "these",
  "those",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "how",
  "please",
  "always",
  "never",
  "keep",
  "use",
  "prefer",
  "prefers",
  "like",
  "likes",
  "love",
  "loves",
  "my",
  "our",
  "your",
  "his",
  "her",
  "their",
  "here",
  "there",
  "they",
  "we",
  "you",
  "she",
  "he",
  "it",
  "for",
  "with",
  "from",
  "about",
  "after",
  "before",
  "some",
  "all",
  "any",
  "each",
  "every",
  "only",
  "make",
  "remember",
  "note",
  "owner",
  "user",
]);

/**
 * Extracts personal names from saved memory sentences and active project names
 * so a generic photo search can never echo a family member's name or private
 * project title to Wikimedia.
 */
export function extractPersonalBlockedTokensV1(
  memoryTexts: readonly string[],
  projectNames: readonly string[] = [],
): ReadonlySet<string> {
  const blocked = new Set<string>();
  const addNameToken = (raw: string) => {
    const clean = raw.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase();
    if (clean.length >= 2 && !GENERAL_PHOTO_COMMON_NON_NAMES.has(clean)) {
      blocked.add(clean);
    }
  };
  for (const memory of memoryTexts) {
    const namedPatterns = [
      /\b(?:called|named)\s+([A-Z][\p{L}-]{1,30}(?:\s+(?:and|&)\s+[A-Z][\p{L}-]{1,30})*)/gu,
      /\b(?:wife|husband|partner|daughter|daughters|son|sons|child|children|mum|mom|dad|sister|brother|dog|cat)\s+(?:is|are)\s+([A-Z][\p{L}-]{1,30}(?:\s+(?:and|&)\s+[A-Z][\p{L}-]{1,30})*)/gu,
    ];
    for (const pattern of namedPatterns) {
      for (const match of memory.matchAll(pattern)) {
        const segment = match[1] ?? "";
        for (const token of segment.split(/\s+(?:and|&)\s+|\s+/iu)) {
          if (/^[A-Z]/u.test(token)) addNameToken(token);
        }
      }
    }
    // Capture capitalised proper nouns anywhere in the sentence (including sentence
    // start, filtered through GENERAL_PHOTO_COMMON_NON_NAMES so ordinary words
    // like "The", "My", "Always" are skipped while "Rosalind likes gardening." is caught).
    const sentences = memory.split(/[.!?\n]+/u);
    for (const sentence of sentences) {
      const wordsInSentence = sentence.trim().split(/\s+/u);
      for (const token of wordsInSentence) {
        if (/^[A-Z][\p{L}-]{1,30}$/u.test(token)) {
          addNameToken(token);
        }
      }
    }
  }
  for (const project of projectNames) {
    const trimmed = project.replace(/\s+/gu, " ").trim().toLowerCase();
    if (trimmed.length >= 3) blocked.add(trimmed);
    const projectWords = trimmed.split(/\s+/u).filter(Boolean);
    for (const word of projectWords) {
      if (word.length >= 3) {
        addNameToken(word);
      }
    }
  }
  return blocked;
}

/**
 * Checks whether an explicit `imageQuery` is a safe, generic public subject
 * suitable for an external Wikimedia lookup across any topic (food, travel,
 * DIY, gardening, hobbies, science, etc.) while failing closed on personal
 * names, possessives, addresses, URLs, credentials and sensitive topics.
 */
export function isSafeGeneralCardPhotoQueryV1(
  query: string,
  blockedPersonalTokens?: ReadonlySet<string>,
): boolean {
  const trimmed = query.replace(/\s+/gu, " ").trim();
  if (trimmed.length < 2 || trimmed.length > 60) return false;
  if (GENERAL_PHOTO_POSSESSIVE_RE.test(trimmed)) return false;
  if (!GENERAL_PHOTO_ALLOWED_CHARS_RE.test(trimmed)) return false;
  const tokens = trimmed.toLowerCase().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 6) return false;
  if (GENERAL_PHOTO_PERSONAL_RELATION_RE.test(trimmed)) return false;
  if (GENERAL_PHOTO_SENSITIVE_RE.test(trimmed)) return false;
  if (GENERAL_PHOTO_UK_POSTCODE_RE.test(trimmed)) return false;
  if (GENERAL_PHOTO_ADDRESS_RE.test(trimmed)) return false;
  if (GENERAL_PHOTO_LONG_DIGITS_RE.test(trimmed)) return false;
  if (blockedPersonalTokens && blockedPersonalTokens.size > 0) {
    const lowered = trimmed.toLowerCase();
    const padded = ` ${lowered} `;
    if (blockedPersonalTokens.has(lowered)) return false;
    for (const token of tokens) {
      if (blockedPersonalTokens.has(token)) return false;
    }
    for (const blockedPhrase of blockedPersonalTokens) {
      if (
        blockedPhrase.includes(" ") &&
        padded.includes(` ${blockedPhrase} `)
      ) {
        return false;
      }
    }
  }
  return true;
}

export interface AnswerCardPhotoOptionsV1 {
  /** Personal names / active project titles that must never appear in a photo query. */
  readonly blockedPersonalTokens?: ReadonlySet<string>;
  /** Conservative public-subject check; private or sensitive queries return false. */
  readonly isSafePhotoQuery: (query: string) => boolean;
  /** Teyrin's own bounded, attributed public-photo lookup. */
  readonly lookupPhoto: (
    query: string,
  ) => Promise<readonly AnswerCardImageV1[] | undefined>;
}

/**
 * Resolves at most six generic public photo subjects concurrently. Every block
 * is rebuilt so a model-supplied image is discarded even when lookup fails.
 */
export async function checkAnswerCardsWithPhotosV1(
  content: string,
  usedPages: readonly string[],
  options?: AnswerCardPhotoOptionsV1,
): Promise<string> {
  if (!hasAnswerCardsV1(content) || !options) {
    return settleAnswerCardsV1(content, usedPages, false);
  }
  const lookups = new Map<string, Promise<AnswerCardImageV1 | undefined>>();
  const blocks = [...content.matchAll(CARDS_BLOCK_RE)].map((match) => ({
    body: match[1] ?? "",
    cards: parseAnswerCardsV1(match[1] ?? ""),
  }));
  for (const { cards } of blocks) {
    if (cards?.kind !== "collection") continue;
    for (const item of cards.items) {
      const rawQuery = item.imageQuery?.replace(/\s+/gu, " ").trim();
      const key = rawQuery?.toLowerCase();
      if (
        !rawQuery ||
        !key ||
        !isSafeGeneralCardPhotoQueryV1(
          rawQuery,
          options.blockedPersonalTokens,
        ) ||
        lookups.size >= 6 ||
        lookups.has(key) ||
        !options.isSafePhotoQuery(rawQuery)
      ) {
        continue;
      }
      lookups.set(
        key,
        options
          .lookupPhoto(key)
          .then((images) => {
            const image = images?.map(answerCardImage).find(Boolean);
            return image ? { ...image, query: key } : undefined;
          })
          .catch(() => undefined),
      );
    }
  }
  const resolved = new Map(
    await Promise.all(
      [...lookups].map(async ([key, pending]) => [key, await pending] as const),
    ),
  );
  const placed = new Set<string>();
  let index = 0;
  const withPhotos = content.replace(CARDS_BLOCK_RE, (block, body: string) => {
    const cards = blocks[index++]?.cards ?? parseAnswerCardsV1(body);
    if (!cards) return block;
    const rebuilt: AnswerCardsPayloadV1 = {
      ...cards,
      items: cards.items.map(
        ({ image: _modelImage, imageQuery: _modelQuery, ...item }) => {
          void _modelImage;
          const key =
            cards.kind === "collection"
              ? _modelQuery?.trim().toLowerCase()
              : undefined;
          const image = key && !placed.has(key) ? resolved.get(key) : undefined;
          if (key && image) placed.add(key);
          return {
            ...item,
            ...(image ? { image } : {}),
          };
        },
      ),
    };
    return `\`\`\`teyrin-cards\n${JSON.stringify(rebuilt)}\n\`\`\``;
  });
  return settleAnswerCardsV1(withPhotos, usedPages, true);
}

/** What can still be told from a card that was cut short or badly written. */
function readableTitles(body: string): string {
  return [
    ...body.matchAll(/"(?:title|name)"\s*:\s*"((?:[^"\\]|\\.){1,120})"/gu),
  ]
    .flatMap(([, title]) => words(title, 90) ?? [])
    .map((title) => `- ${title}`)
    .join("\n");
}

/** Pages whose photo belongs on a card: its own page, and no other card's. */
export function answerCardPhotoPagesV1(
  content: string,
  searched: ReadonlyMap<string, string | undefined> = new Map(),
): readonly CardPhotoPageV1[] {
  const pages: string[] = [];
  for (const [, body] of content.matchAll(CARDS_BLOCK_RE)) {
    const cards = parseAnswerCardsV1(body ?? "");
    if (cards?.schemaVersion === 1) pages.push(...cardPhotoPagesV1(cards));
  }
  return [...new Set(pages)].map((url) => {
    const key = samePageKey(url);
    const photoUrl = [...searched].find(
      ([page, photo]) => photo && samePageKey(page) === key,
    )?.[1];
    return photoUrl ? { photoUrl, url } : { url };
  });
}

export function cardPhotoPagesV1(
  cards: AnswerCardsPayloadV1,
): readonly string[] {
  const urls = cards.items.flatMap(({ url }) => url ?? []);
  return urls.filter(
    (url) =>
      urls.filter((other) => other === url).length === 1 &&
      // A home page's picture is the shop's, not the product's.
      new URL(url).pathname.length > 1,
  );
}

/** The same facts as ordinary text, for screens that cannot draw cards. */
export function answerCardsAsTextV1(content: string): string {
  if (!hasAnswerCardsV1(content)) return content;
  return content.replace(CARDS_BLOCK_RE, (_block, body: string) => {
    const cards = parseAnswerCardsV1(body);
    if (!cards) return "";
    const blocks = cards.items.map((item) => {
      const name =
        item.url && cards.schemaVersion === 1
          ? `[${item.title}](${item.url})`
          : item.title;
      const amount =
        item.amount !== undefined
          ? `${formatAnswerCardAmountV1(item.amount)}${item.unit ? ` ${item.unit}` : ""}`
          : undefined;
      const price = [amount, item.price, item.priceNote]
        .filter(Boolean)
        .join(" · ");
      return [
        `**${name}**${price ? ` – ${price}` : ""}${item.badge ? ` (${item.badge})` : ""}`,
        ...[item.subtitle, item.chips?.join(" · ")].flatMap((line) =>
          line ? ["", line] : [],
        ),
        ...(item.points
          ? ["", ...item.points.map((point) => `- ${point}`)]
          : []),
        ...(item.details
          ? ["", ...item.details.map((detail) => `- ${detail}`)]
          : []),
      ].join("\n");
    });
    const join = cards.link
      ? `\n\n⇅ ${[cards.link, cards.linkNote].filter(Boolean).join(" · ")}\n\n`
      : "\n\n";
    return [...(cards.title ? [`**${cards.title}**`] : []), blocks.join(join)]
      .join("\n\n")
      .trim();
  });
}

const SHOPPING_CUE_RE =
  /\b(?:to\s+buy|buy(?:ing)?|purchase|in\s+stock|for\s+sale|deals?|cheap(?:est|er)?|refurb(?:ished)?|second[- ]hand|(?:gift|present)s?\s+(?:for|ideas?)|budget\s+(?:of|is|around))\b|\b(?:under|below|around|up\s+to|less\s+than|max(?:imum)?)\s*(?:[£$€¥₹]\s?\d|\d[\d,.]*\s?(?:pounds|quid|dollars|euros?|[a-z]{0,2}[£$€¥₹]))/iu;
const STAY_CUE_RE =
  /\b(?:hotels?|b\s?&\s?bs?|guest\s?houses?|hostels?|holiday\s+(?:lets?|cottages?)|(?:places?|somewhere)\s+to\s+stay)\b/iu;
const WANTS_PICKS_RE =
  /\b(?:best|good|better|recommend\w*|suggest\w*|find|which|what(?:'s|’s)?|where|looking\s+for|need|want|show|options?|ideas?|cheapest|should\s+i)\b/iu;
/** Money matters and paperwork that only sound like shopping. */
const NOT_SHOPPING_RE =
  /\b(?:shares?|stocks|crypto\w*|bitcoin|invest\w*|isa|pension|mortgage|(?:buy|buying|purchase|sell(?:ing)?)\s+(?:a|my|our|the|this|another)?\s*(?:(?:first|new|second)\s+)?(?:house|home|flat|property|business|company)|stamp\s+duty|purchase\s+orders?|deal\s+with|big\s+deal|letter|e-?mail|essay|contract|invoice|spreadsheet|code|function|script|website|app)\b/iu;

/** True when someone wants particular things to buy or book picked for them. */
export function wantsProductPicksV1(prompt: string): boolean {
  return (
    prompt.length <= 1_200 &&
    WANTS_PICKS_RE.test(prompt) &&
    (SHOPPING_CUE_RE.test(prompt) || STAY_CUE_RE.test(prompt)) &&
    !NOT_SHOPPING_RE.test(prompt)
  );
}

export const PRODUCT_PICKS_GUIDANCE_V1 = [
  "This person wants something picked for them, so give picks in this reply. Never answer with a question about dates, postcode, budget or taste: assume the usual (delivery at home; the lowest price shown for a stay, for two people), say what you assumed in a few words, and offer to narrow it down at the end.",
  "Search once or twice, then open the seller's or hotel's own page for each of your 2–4 picks (with your own web search if it can open pages, otherwise web.fetch, all in one go) before you answer, so the price and availability are today's.",
  'Many shops turn page readers away: when a page will not open or shows no price, search again and try other sellers, and only then use the price in a search result and say so in that card\'s priceNote, such as "Price from a review, check the shop"; never guess, and never send the person off to check what you can look up.',
  "Coming back with no picks is the worst answer: always show the best real ones you found, clearly marked with anything you could not confirm.",
  "Then answer: one or two sentences naming your pick and why, one ```teyrin-cards block with the picks, best first (at least two when you found two worth having, each priceNote under 60 characters), and one short closing line only if it helps them decide.",
].join(" ");
