import {
  isAllowedGalleryImageUrl,
  validateGalleryCardPayload,
  type GalleryImageItemV1,
  type ValidatedRichCardV1,
} from "./rich-answer-cards.js";
import { withPlacesServiceV1 } from "./places-service.js";
import {
  isWikipediaPausedV1,
  noteWikipediaResponseV1,
} from "./wikipedia-pause.js";

const PLACE_IMAGES_TIMEOUT_MS = 3_800;
const PLACE_IMAGES_ATTEMPT_TIMEOUT_MS = 1_900;
const PLACE_IMAGES_RETRY_DELAY_MS = 120;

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
  "the",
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
  /\b(?:divorce|solicitor|lawyer|attorney|barrister|court|custody|biopsy|cancer|chemo|chemotherapy|tumou?r|diagnosis|surgery|recovery|medical|hospital|clinic|gp\b|doctor|dentist|therap\w*|counsell?(?:ing|or)|psychiatr\w*|psycholog\w*|alcoholics\s+anonymous|narcotics\s+anonymous|rehab|addiction|support\s+group|aa\s+meetings?|na\s+meetings?|(?:my|our|client|team|work|staff|board|calendar|zoom|teams)\s+meetings?\b|meetings\b|funeral|cremation|crematorium|burial|wake|memorial|bereavement|husband|wife|spouse|marriage|relationship|wedding|resignation|redundancy|retirement|quitting|bankruptcy|debt\s+advice|police\s+station|probation|dating|date\s+again|sexual\s+health|gum\s+clinic|abortion|termination|bpas|marie\s+stopes|contracepti\w*|family\s+planning|samaritans|suicide|suicidal|self[- ]?harm|crisis\s+(?:line|team|cent(?:re|er)s?|helpline)|rape\s+crisis|women'?s\s+cent(?:re|er)s?|men'?s\s+cent(?:re|er)s?|helpline|hotline|mental\s+health|refuge|women'?s\s+aid|domestic\s+(?:abuse|violence)|shelter|homeless|food\s*banks?|citizens?\s+advice|advice\s+(?:service|cent(?:re|er)s?)|welfare|job\s*cent(?:re|er)s?|hospice|palliative|macmillan|marie\s+curie|prison|hmp\b|jail|gaol|detention|remand|parole|social\s+services|care\s+home|nursing\s+home|walk[- ]in\s+cent(?:re|er)s?|urgent\s+care)\b/iu;

const PRIVATE_ADDRESS_OR_POSTCODE_RE =
  /(?:^\s*\d{1,5}[a-z]?\s+[a-z]|[£$]|\b\d{1,5}[a-z]?\s+[a-z][a-z' -]{1,30}\s+(?:street|st|road|rd|avenue|ave|lane|ln|close|cl|drive|dr|way|court|ct|crescent|cres|terrace|tce|grove|mews|place|pl|row|walk|rise|view|gardens)\b|\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b|\bflat\s+\d|\bapartment\s+\d|\bhouse\s+number\b)/iu;

const PERSONAL_RELATION_SUBJECT_RE =
  /\b(?:mum|mom|dad|mother|father|grandma|grandad|grandfather|grandmother|nan|nanna|nanny|gran|granny|aunt|auntie|uncle|cousin|nephew|niece|friend|friends|mate|mates|neighbour|neighbor|parents|in[- ]laws|brother|sister|colleague|boss|doctor|dentist|gp|vet|hospital|clinic|surgery|nursery|school|office|flat|home|apartment)\b/iu;

const DISALLOWED_NAMED_HOUSE_MODIFIERS = new Set([
  "a",
  "an",
  "friend",
  "her",
  "his",
  "moving",
  "my",
  "new",
  "old",
  "open",
  "our",
  "that",
  "the",
  "their",
  "this",
  "your",
]);

function hasPrivateHouseMention(text: string): boolean {
  if (!/\bhouse\b/iu.test(text)) return false;
  for (const match of text.matchAll(/(?:(\S+)\s+)?\b([Hh]ouse)\b/gu)) {
    const prevRaw = match[1] ?? "";
    const houseWord = match[2] ?? "";
    const prevClean = prevRaw.replace(
      /^[^a-zA-Z0-9'’]+|[^a-zA-Z0-9'’]+$/gu,
      "",
    );
    const isCapitalizedVenueHouse =
      houseWord === "House" &&
      /^[A-Z][a-zA-Z-]{2,}$/u.test(prevClean) &&
      !DISALLOWED_NAMED_HOUSE_MODIFIERS.has(prevClean.toLowerCase());
    if (!isCapitalizedVenueHouse) return true;
  }
  return false;
}

const PUBLIC_ATTRACTION_NOUN_RE =
  /\b(?:national\s+trust|english\s+heritage|historic\s+scotland|cadw|castle|museum|abbey|cathedral|palace|priory|beach|country\s+park|national\s+park|nature\s+reserve|safari\s+park|theme\s+park|farm\s+park|wildlife\s+park|botanic(?:al)?\s+gardens?|zoo|aquarium|waterfall|gorge|lighthouse|observatory|arboretum|sanctuary|conservatory|visitor\s+cent(?:re|er)|woodland\s+park)\b/iu;

const KNOWN_ATTRACTION_DOMAINS = [
  "nationaltrust.org.uk",
  "english-heritage.org.uk",
  "historicenvironment.scot",
  "cadw.gov.wales",
  "visitbritain.com",
  "visitengland.com",
  "visitscotland.com",
  "visitwales.com",
  "visitnorthumberland.com",
  "thisisdurham.com",
  "visityork.org",
  "visitlakedistrict.com",
  "visitlondon.com",
  "historic-uk.com",
  "dayoutwiththekids.co.uk",
  "lonelyplanet.com",
  "timeout.com",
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
  "alnwickcastle.com",
  "alnwickgarden.com",
  "bamburghcastle.com",
  "raby.co.uk",
  "edinburghcastle.scot",
  "hrp.org.uk",
  "britishmuseum.org",
  "nhm.ac.uk",
  "sciencemuseum.org.uk",
  "vam.ac.uk",
  "tate.org.uk",
  "edenproject.com",
  "chesterzoo.org",
  "artfund.org",
] as const;

const ATTRACTION_PREFIX_BRAND_RE =
  /^(?:national\s+trust|english\s+heritage|historic\s+scotland|cadw)$/iu;

const DIRECT_PROMPT_BOUNDARY_WORDS = new Set([
  "a",
  "about",
  "an",
  "and",
  "any",
  "are",
  "around",
  "at",
  "best",
  "behind",
  "beside",
  "by",
  "cheap",
  "clean",
  "closest",
  "day",
  "days",
  "do",
  "does",
  "dog",
  "empty",
  "favorite",
  "favourite",
  "for",
  "free",
  "friendly",
  "from",
  "go",
  "going",
  "good",
  "great",
  "heading",
  "how",
  "in",
  "indoor",
  "is",
  "it",
  "like",
  "local",
  "long",
  "my",
  "near",
  "nearby",
  "nearest",
  "next",
  "nice",
  "of",
  "on",
  "open",
  "opening",
  "or",
  "our",
  "out",
  "outdoor",
  "outside",
  "opposite",
  "pebble",
  "plan",
  "planning",
  "quiet",
  "rocky",
  "sandy",
  "see",
  "shingle",
  "the",
  "wide",
  "there",
  "thing",
  "things",
  "thinking",
  "this",
  "to",
  "today",
  "tomorrow",
  "trip",
  "visit",
  "visiting",
  "was",
  "weather",
  "weekend",
  "were",
  "what",
  "whats",
  "where",
  "with",
  "worth",
  "your",
]);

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
  "visitors",
  "centre",
  "center",
  "official",
  "home",
  "homepage",
  "guide",
  "things",
  "about",
  "review",
  "reviews",
  "ticket",
  "tickets",
  "opening",
  "hours",
  "times",
  "faq",
  "faqs",
  "frequently",
  "asked",
  "questions",
  "info",
  "information",
  "policy",
  "policies",
  "parking",
  "admission",
  "prices",
  "pricing",
  "contact",
  "directions",
  "events",
  "accessibility",
  "access",
  "website",
  "site",
  "page",
  "plan",
  "book",
  "booking",
]);

const LEADING_PAGE_PREFIX_RE =
  /^(?:plan\s+your\s+visit\s+to|visiting|visit|welcome\s+to|things?\s+to\s+(?:do|see)\s+(?:at|in)|dogs?\s+(?:at|in)|bringing\s+(?:your\s+)?dogs?\s+to|tickets?\s+(?:for|to)|opening\s+(?:times|hours)\s+(?:for|at)|faqs?\s+(?:for|about)|about)\s+/iu;

const TRAILING_PAGE_SUFFIX_RE =
  /\s+(?:frequently\s+asked\s+questions|faqs?|visitor\s+(?:information|info|guide)|opening\s+(?:times|hours)|tickets?(?:\s+(?:&|and)\s+prices?)?|prices?|pricing|admission|parking|dogs?\s+(?:policy|friendly|allowed|welcome|information|info)|dog[- ]friendly|dogs?|pets?\s+policy|official\s+(?:website|site|page)|homepage|home|contact(?:\s+us)?|directions|what'?s\s+on|events?|reviews?|guide|information|info|access(?:ibility)?|plan\s+your\s+visit|book\s+now|caf[eé]|shop)$/iu;

const TRAILING_HERITAGE_BRAND_RE =
  /\s+(?:national\s+trust|english\s+heritage|historic\s+scotland|cadw)$/iu;

/**
 * Strips page-title noise, FAQ/visitor suffixes, and separator tails so
 * Wikimedia queries receive only the exact place name (e.g. "Alnwick Castle"
 * instead of "Alnwick Castle FAQs | Visitor Info").
 */
export function cleanExactPlaceNameV1(raw: string): string {
  let cleaned = raw
    .replace(/['’]/gu, "'")
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/^\s*(?:\[\d+\]|\d+\.|[-*•])\s*/u, "")
    .replace(/\s*[|–—]\s*.*$/u, "")
    .replace(/\s+-\s+.*$/u, "")
    .replace(/\s*:\s+.*$/u, "")
    .replace(/\s*\([^)]*\)\s*$/u, "")
    .replace(/[^a-zA-Z0-9\s'&-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

  for (let pass = 0; pass < 4; pass += 1) {
    const next = cleaned
      .replace(LEADING_PAGE_PREFIX_RE, "")
      .replace(TRAILING_PAGE_SUFFIX_RE, "")
      .replace(/\s+/gu, " ")
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.slice(0, 80).trim();
}

const GALLERY_KNOWN_PUBLIC_PLACES = new Set([
  "alnwick castle",
  "alnwick garden",
  "bamburgh beach",
  "bamburgh castle",
  "beamish",
  "beamish museum",
  "belsay hall",
  "belsay house",
  "bolton abbey",
  "castle howard",
  "chatsworth house",
  "cragside",
  "eden project",
  "fountains abbey",
  "gibside",
  "hardwick park",
  "jesmond dene",
  "king's park",
  "kings park",
  "lord's cricket ground",
  "lords cricket ground",
  "paultons park",
  "queen's park",
  "queens park",
  "saltwell park",
  "seaton delaval hall",
  "st james' park",
  "st james's park",
  "st mary's lighthouse",
  "st marys lighthouse",
  "stanley park",
  "wallington hall",
]);

const GALLERY_NON_PERSON_LANDMARK_LEAD_WORDS = new Set([
  "abbey",
  "bishop",
  "castle",
  "central",
  "city",
  "county",
  "duke",
  "earl",
  "east",
  "english",
  "fort",
  "grand",
  "great",
  "high",
  "historic",
  "holy",
  "isle",
  "king",
  "kings",
  "lady",
  "lake",
  "little",
  "loch",
  "lord",
  "lords",
  "low",
  "lower",
  "mount",
  "mt",
  "national",
  "new",
  "north",
  "old",
  "peak",
  "port",
  "prince",
  "princes",
  "princess",
  "queen",
  "queens",
  "river",
  "robin",
  "royal",
  "saint",
  "scottish",
  "seven",
  "south",
  "st",
  "tower",
  "upper",
  "welsh",
  "west",
]);

const GALLERY_SURNAME_LIKE_PLACE_NOUNS = new Set([
  "bank",
  "banks",
  "bay",
  "beach",
  "bridge",
  "bridges",
  "brook",
  "brooks",
  "church",
  "cliff",
  "cliffs",
  "court",
  "cove",
  "cross",
  "dale",
  "dales",
  "field",
  "fields",
  "ford",
  "gate",
  "gates",
  "glen",
  "green",
  "grove",
  "hall",
  "halls",
  "heath",
  "hill",
  "hills",
  "house",
  "island",
  "lake",
  "lakes",
  "lane",
  "lee",
  "lodge",
  "manor",
  "marsh",
  "mill",
  "mills",
  "moor",
  "moore",
  "moors",
  "moss",
  "mount",
  "park",
  "parks",
  "peak",
  "point",
  "pond",
  "pool",
  "pools",
  "ridge",
  "rock",
  "rocks",
  "shaw",
  "shore",
  "spring",
  "springs",
  "stone",
  "street",
  "tower",
  "towers",
  "town",
  "vale",
  "valley",
  "view",
  "wall",
  "walls",
  "ward",
  "water",
  "waters",
  "well",
  "wells",
  "wood",
  "woods",
  "worth",
  "yard",
]);

function stripLeadingSocialPrepositionInGalleryPhrase(raw: string): string {
  let out = raw.trim();
  const socialMatch =
    /^(?:(?:thinking\s+(?:of|about)\s+)?(?:visiting|meeting(?:\s+up\s+with)?|seeing|catching\s+up\s+with|staying\s+with|going\s+with|with)\s+)?[a-zA-Z][a-zA-Z'&-]{1,60}(?:\s+(?:and|&)?\s*[a-zA-Z][a-zA-Z'&-]{1,60}){0,5}\s+\b(?:outside|behind|opposite|beside|inside|past|next\s+to|in\s+front\s+of|across\s+from|from|at|near|by|to)\s+(?:the\s+|a\s+|an\s+)?(.+)$/iu.exec(
      out,
    );
  if (socialMatch?.[1] && !/^pets\s+at\s+home\b/iu.test(out)) {
    out = socialMatch[1].trim();
  }
  const socialInOnArticleMatch =
    /^(?:(?:thinking\s+(?:of|about)\s+)?(?:visiting|meeting(?:\s+up\s+with)?|seeing|catching\s+up\s+with|staying\s+with|going\s+with|with)\s+)?[a-zA-Z][a-zA-Z'&-]{1,60}(?:\s+[a-zA-Z][a-zA-Z'&-]{1,60}){0,5}\s+\b(?:in|on)\s+(?:the\s+|a\s+|an\s+)(.+)$/iu.exec(
      out,
    );
  if (socialInOnArticleMatch?.[1]) {
    out = socialInOnArticleMatch[1].trim();
  }
  return out;
}

const GALLERY_SPATIAL_PERSON_PREP_RE =
  /\b(?:outside|behind|opposite|beside|inside|next\s+to|in\s+front\s+of|across\s+from|from)\s+(?:the\s+|a\s+|an\s+)?(?:shops?|stores?|supermarkets?|coffee\s+shops?|caf[eé]s?|pubs?|inns?|baker(?:y|ies)|restaurants?|bars?|tescos?|sainsbury'?s|greggs|boots|costa|aldi|lidl|asda|morrison'?s|mcdonald'?s|waitrose|kfc|subway|pret|starbucks)\b/iu;

const GALLERY_RETAIL_CHAIN_RE =
  /(?:^|[^a-z0-9])(?:sainsbury'?s|mcdonald'?s|morrison'?s|waterstone'?s|nando'?s|domino'?s|wetherspoon'?s|tescos?|asda|aldi|lidl|waitrose|marks\s*(?:&|and)\s*spencer'?s?|m&s|co-?op|iceland|costco|b&q|screwfix|wickes|homebase|ikea|argos|currys|halfords|boots|superdrug|specsavers|wh\s*smith|primark|tk\s+maxx|john\s+lewis|dunelm|b&m|home\s+bargains|greggs|costa|starbucks|caff[eè]\s+nero|pret|kfc|burger\s+king|subway|five\s+guys|pizza\s+express|pizza\s+hut|wagamama|premier\s+inn|travelodge)(?=$|[^a-z0-9])/iu;

function isLikelyPersonNamedGalleryPhrase(candidate: string): boolean {
  const normalized = candidate
    .replace(/['’]/gu, "'")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
  if (!normalized || GALLERY_KNOWN_PUBLIC_PLACES.has(normalized)) {
    return false;
  }
  const rawTokens = normalized.split(/\s+/u).filter(Boolean);
  if (rawTokens.length < 2) return false;
  if (rawTokens.some((tok) => /(?:'s|s')$/u.test(tok))) {
    return false;
  }
  const firstBare = rawTokens[0]!;
  if (GALLERY_NON_PERSON_LANDMARK_LEAD_WORDS.has(firstBare)) {
    return false;
  }
  if (rawTokens.length === 2) {
    const secondBare = rawTokens[1]!;
    if (GALLERY_SURNAME_LIKE_PLACE_NOUNS.has(secondBare)) {
      return true;
    }
  }
  // Reject `<FirstName> <LastName> <AttractionNoun>` (e.g. "Priya Patel beach"):
  if (
    rawTokens.length >= 3 &&
    PUBLIC_ATTRACTION_NOUN_RE.test(rawTokens.slice(2).join(" "))
  ) {
    return true;
  }
  return false;
}

/** The same privacy checks, for other public place lookups. */
export function isSafePublicPlacePhraseV1(candidate: string): boolean {
  return isSafeCandidatePhrase(candidate);
}

function isSafeCandidatePhrase(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length < 3 || trimmed.length > 80) return false;
  if (OUTING_STOPWORDS.has(trimmed.toLowerCase())) return false;
  if (PRIVATE_ADDRESS_OR_POSTCODE_RE.test(trimmed)) return false;
  if (PERSONAL_RELATION_SUBJECT_RE.test(trimmed)) return false;
  if (hasPrivateHouseMention(trimmed)) return false;
  if (SENSITIVE_PRIVATE_TOPIC_RE.test(trimmed)) return false;
  if (GALLERY_SPATIAL_PERSON_PREP_RE.test(trimmed)) return false;
  if (GALLERY_RETAIL_CHAIN_RE.test(trimmed)) return false;
  if (isLikelyPersonNamedGalleryPhrase(trimmed)) return false;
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

function isKnownAttractionUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return KNOWN_ATTRACTION_DOMAINS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
}

function lineHasKnownAttractionUrl(text: string): boolean {
  const urlMatches = text.match(/https?:\/\/[^\s)>"']+/giu) ?? [];
  for (const rawUrl of urlMatches) {
    if (isKnownAttractionUrl(rawUrl)) return true;
  }
  return false;
}

function extractMatchedPlaceFromTitle(
  rawTitle: string,
  promptTokens: ReadonlySet<string>,
): string | undefined {
  const cleanedTitle = cleanExactPlaceNameV1(rawTitle);
  if (cleanedTitle.length < 3 || cleanedTitle.length > 80) return undefined;
  const titleWords = tokenizeDistinctiveWords(cleanedTitle);
  if (titleWords.length === 0) return undefined;
  const matchedWords = titleWords.filter((w) => promptTokens.has(w));
  if (matchedWords.length === 0) return undefined;
  // Build the clean venue phrase strictly from the matched title words
  // (anchored to what the user explicitly named in their own prompt), never
  // keeping FAQ / visitor / dog-policy suffixes.
  const originalWords = cleanedTitle.split(/\s+/u).slice(0, 4);
  const kept = originalWords.filter((word) => {
    const lower = word.toLowerCase();
    if (
      GENERIC_PLACE_WORDS.has(lower) &&
      !PUBLIC_ATTRACTION_NOUN_RE.test(word)
    ) {
      return lower === "national" || lower === "trust";
    }
    return (
      promptTokens.has(lower) ||
      PUBLIC_ATTRACTION_NOUN_RE.test(word) ||
      lower === "national" ||
      lower === "trust"
    );
  });
  const cleanSubject = cleanExactPlaceNameV1(kept.join(" "));
  return isSafeCandidatePhrase(cleanSubject) ? cleanSubject : undefined;
}

/**
 * Extracts a clean place name from search result lines or citations that
 * reference a known public attraction domain, ONLY when the extracted place
 * name also appears in the user's own prompt (never forwarding raw private
 * search terms or page-title suffixes like "FAQs").
 */
function matchPlaceFromAttractionResults(
  prompt: string,
  evidenceItems: readonly PlaceGalleryWebEvidenceV1[],
): string | undefined {
  const promptTokens = new Set(tokenizeDistinctiveWords(prompt));
  if (promptTokens.size === 0) return undefined;

  for (const item of evidenceItems) {
    // 1. Structured citations from `web.search` tool results (whose JSON omits URLs).
    if (item.citations && item.citations.length > 0) {
      for (const citation of item.citations) {
        if (!isKnownAttractionUrl(citation.url)) continue;
        if (citation.title) {
          const matched = extractMatchedPlaceFromTitle(
            citation.title,
            promptTokens,
          );
          if (matched) return matched;
        }
      }
    }

    // 2. Plain-text or snippet lines containing known attraction URLs.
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

      for (const rawLine of [lines[idx - 1] ?? "", lines[idx] ?? ""]) {
        const matched = extractMatchedPlaceFromTitle(rawLine, promptTokens);
        if (matched) return matched;
      }
    }
  }
  return undefined;
}

export interface PlaceGalleryWebEvidenceV1 {
  readonly citations?: readonly {
    readonly title?: string;
    readonly url?: string;
  }[];
  readonly content?: string;
  readonly query: string;
}

function extractDirectAttractionFromPrompt(
  cleanedPrompt: string,
): string | undefined {
  // 1. Anchored extraction around explicit public sightseeing landmark nouns
  //    (e.g. "What is Alnwick Castle like for a day out?",
  //    "Things to do at Beamish Museum tomorrow",
  //    "Visiting Gibside National Trust tomorrow").
  const globalNounRe = new RegExp(PUBLIC_ATTRACTION_NOUN_RE.source, "giu");
  for (const match of cleanedPrompt.matchAll(globalNounRe)) {
    const noun = match[0];
    const startIdx = match.index ?? 0;
    const endIdx = startIdx + noun.length;

    const beforeTokens = cleanedPrompt
      .slice(0, startIdx)
      .trim()
      .split(/\s+/u)
      .filter(Boolean);
    const prefixWords: string[] = [];
    for (
      let i = beforeTokens.length - 1;
      i >= 0 && prefixWords.length < 3;
      i -= 1
    ) {
      const token = beforeTokens[i]!;
      const lower = token.toLowerCase().replace(/^'+|'+$/gu, "");
      if (
        !lower ||
        DIRECT_PROMPT_BOUNDARY_WORDS.has(lower) ||
        OUTING_STOPWORDS.has(lower)
      ) {
        break;
      }
      prefixWords.unshift(token);
    }

    const suffixWords: string[] = [];
    if (prefixWords.length === 0 && ATTRACTION_PREFIX_BRAND_RE.test(noun)) {
      const afterTokens = cleanedPrompt
        .slice(endIdx)
        .trim()
        .split(/\s+/u)
        .filter(Boolean);
      for (
        let i = 0;
        i < afterTokens.length && suffixWords.length < 2;
        i += 1
      ) {
        const token = afterTokens[i]!;
        const lower = token.toLowerCase().replace(/^'+|'+$/gu, "");
        if (
          !lower ||
          DIRECT_PROMPT_BOUNDARY_WORDS.has(lower) ||
          OUTING_STOPWORDS.has(lower)
        ) {
          break;
        }
        suffixWords.push(token);
      }
    }

    const nameWords = [...prefixWords, ...suffixWords];
    if (nameWords.length === 0) continue;
    const candidate = [...prefixWords, noun, ...suffixWords].join(" ").trim();
    if (
      tokenizeDistinctiveWords(nameWords.join(" ")).length > 0 &&
      isSafeCandidatePhrase(candidate)
    ) {
      return candidate;
    }
  }

  // 2. Expanded lead-in phrasing when the captured phrase includes an explicit
  //    public attraction noun.
  const direct =
    /\b(?:thinking\s+of(?:\s+going\s+to|\s+visiting|\s+meeting)?|visiting|meeting|visit|going\s+to|heading\s+to|day\s+out\s+(?:at|to)|trip\s+to|things?\s+to\s+(?:do|see)\s+(?:at|in|around)|what(?:'s|’s|\s+is))\s+([a-zA-Z][a-zA-Z' -]{2,50}?)(?=\s+(?:like|tomorrow|today|this|next|in\s+(?:bad|shit|wet|rainy|poor|the\s+rain)|with|for|near|opening|weather|dog|kids|family|prices?|tickets?|hours?|good|worth|open|my\s+\w+)\b|$)/iu.exec(
      cleanedPrompt,
    );
  if (direct?.[1]) {
    const strippedPrepositionClause =
      stripLeadingSocialPrepositionInGalleryPhrase(direct[1]);
    const phrase = strippedPrepositionClause
      .split(/\s+/u)
      .filter(
        (w) =>
          w.length >= 2 &&
          !OUTING_STOPWORDS.has(w.toLowerCase()) &&
          !DIRECT_PROMPT_BOUNDARY_WORDS.has(w.toLowerCase()),
      )
      .slice(0, 4)
      .join(" ")
      .trim();
    const phraseWithoutAttractionNoun = phrase
      .replace(new RegExp(PUBLIC_ATTRACTION_NOUN_RE.source, "giu"), " ")
      .trim();
    if (
      PUBLIC_ATTRACTION_NOUN_RE.test(phrase) &&
      tokenizeDistinctiveWords(phraseWithoutAttractionNoun).length > 0 &&
      isSafeCandidatePhrase(phrase)
    ) {
      return phrase;
    }
  }

  return undefined;
}

/**
 * Extracts a clean public place / attraction subject ONLY when:
 * 1. The user's own prompt does not concern private medical/legal/support
 *    topics or private street addresses, AND
 * 2. Either a search result from a known public attraction site confirms a
 *    place name that also appears in the user's own message, OR the user's own
 *    message explicitly names a sightseeing landmark noun (e.g. "Alnwick Castle",
 *    "Beamish Museum", "Gibside National Trust").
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
    PRIVATE_ADDRESS_OR_POSTCODE_RE.test(trimmedPrompt) ||
    GALLERY_SPATIAL_PERSON_PREP_RE.test(trimmedPrompt)
  ) {
    return undefined;
  }

  // 1. Direct prompt extraction FIRST when the user's own prompt already
  // names an explicit sightseeing landmark/venue noun (never bare personal
  // names), so exact place names like "Alnwick Castle" are never polluted by
  // search-result title suffixes such as "Alnwick Castle FAQs".
  const cleanedPrompt = trimmedPrompt
    .replace(/['’]/gu, "'")
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/site:\S+/giu, " ")
    .replace(/[^a-zA-Z0-9\s'&-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const directMatch = extractDirectAttractionFromPrompt(cleanedPrompt);
  if (directMatch) {
    const cleanedDirect = cleanExactPlaceNameV1(directMatch);
    if (isSafeCandidatePhrase(cleanedDirect)) {
      return cleanedDirect;
    }
  }

  // 2. Confirmed match between the user's own prompt and a known public
  // attraction site result title (for named venues without an explicit
  // landmark noun such as "Gibside" or "Cragside").
  if (input.webSearchEvidence && input.webSearchEvidence.length > 0) {
    const confirmed = matchPlaceFromAttractionResults(
      trimmedPrompt,
      input.webSearchEvidence,
    );
    if (confirmed) return confirmed;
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

export interface PlaceGalleryLookupDiagnosticV1 {
  readonly attempt: number;
  readonly reason: string;
  readonly stage: "imageinfo" | "pageimages" | "search";
}

function logPlaceImageFailure(
  diagnostic: PlaceGalleryLookupDiagnosticV1,
  onDiagnostic?: (entry: PlaceGalleryLookupDiagnosticV1) => void,
): void {
  onDiagnostic?.(diagnostic);
  console.warn("[place-images] lookup_failed", diagnostic);
}

async function waitRetryDelay(
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (ms <= 0) return true;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function classifyFetchErrorReason(
  error: unknown,
  callerSignal?: AbortSignal,
): string {
  if (callerSignal?.aborted) return "cancelled";
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "timeout";
    }
    return "network_error";
  }
  return "network_error";
}

async function attemptPublicPlaceGalleryLookupV1(
  querySubject: string,
  attempt: number,
  fetchImpl: typeof fetch,
  combinedSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  onDiagnostic?: (entry: PlaceGalleryLookupDiagnosticV1) => void,
  language = "en",
): Promise<{
  readonly card?: ValidatedRichCardV1;
  readonly retryable: boolean;
}> {
  const apiUrl = `https://${language}.wikipedia.org/w/api.php`;
  const attemptSignal = AbortSignal.any([
    combinedSignal,
    AbortSignal.timeout(PLACE_IMAGES_ATTEMPT_TIMEOUT_MS),
  ]);

  let searchRes: Response;
  try {
    // 1. Find the canonical English Wikipedia article for this exact place.
    const searchUrl = new URL(apiUrl);
    searchUrl.searchParams.set("action", "query");
    searchUrl.searchParams.set("list", "search");
    searchUrl.searchParams.set("srsearch", querySubject);
    searchUrl.searchParams.set("srlimit", "3");
    searchUrl.searchParams.set("format", "json");

    searchRes = await fetchImpl(searchUrl.toString(), {
      headers: {
        accept: "application/json",
        "user-agent": "TeyrinDesktop/1.0 (https://teyrin.app)",
      },
      method: "GET",
      signal: attemptSignal,
    });
  } catch (error) {
    const reason = classifyFetchErrorReason(error, callerSignal);
    logPlaceImageFailure({ attempt, reason, stage: "search" }, onDiagnostic);
    return { retryable: reason !== "cancelled" && !combinedSignal.aborted };
  }

  if (!searchRes.ok) {
    noteWikipediaResponseV1(searchRes);
    const retryable = searchRes.status >= 500 && !isWikipediaPausedV1();
    logPlaceImageFailure(
      { attempt, reason: `http_${searchRes.status}`, stage: "search" },
      onDiagnostic,
    );
    return { retryable };
  }

  let articleTitle: string | undefined;
  try {
    const searchJson = (await searchRes.json()) as {
      readonly query?: {
        readonly search?: readonly { readonly title?: string }[];
      };
    };
    // Search rank alone can return an unrelated article. Require a name
    // match where the query has distinctive Latin words.
    const words = tokenizeDistinctiveWords(querySubject);
    articleTitle = searchJson.query?.search
      ?.map(({ title }) => title?.trim())
      .find((title) => {
        if (!title || OUTING_STOPWORDS.has(title.toLowerCase())) return false;
        if (language !== "en" || !words.length) return true;
        const candidates = new Set(tokenizeDistinctiveWords(title));
        return words.some((word) => candidates.has(word));
      });
  } catch {
    logPlaceImageFailure(
      { attempt, reason: "invalid_json", stage: "search" },
      onDiagnostic,
    );
    return { retryable: true };
  }

  if (!articleTitle) {
    logPlaceImageFailure(
      { attempt, reason: "empty_search", stage: "search" },
      onDiagnostic,
    );
    return { retryable: true };
  }

  // 2. Fetch article lead thumbnail + page images + short description.
  let imgRes: Response;
  try {
    const imagesUrl = new URL(apiUrl);
    imagesUrl.searchParams.set("action", "query");
    imagesUrl.searchParams.set("titles", articleTitle);
    imagesUrl.searchParams.set("prop", "pageimages|images|info|description");
    imagesUrl.searchParams.set("inprop", "url");
    imagesUrl.searchParams.set("pithumbsize", "400");
    imagesUrl.searchParams.set("imlimit", "14");
    imagesUrl.searchParams.set("format", "json");

    imgRes = await fetchImpl(imagesUrl.toString(), {
      headers: {
        accept: "application/json",
        "user-agent": "TeyrinDesktop/1.0 (https://teyrin.app)",
      },
      method: "GET",
      signal: attemptSignal,
    });
  } catch (error) {
    const reason = classifyFetchErrorReason(error, callerSignal);
    logPlaceImageFailure(
      { attempt, reason, stage: "pageimages" },
      onDiagnostic,
    );
    return { retryable: reason !== "cancelled" && !combinedSignal.aborted };
  }

  if (!imgRes.ok) {
    noteWikipediaResponseV1(imgRes);
    const retryable = imgRes.status >= 500 && !isWikipediaPausedV1();
    logPlaceImageFailure(
      { attempt, reason: `http_${imgRes.status}`, stage: "pageimages" },
      onDiagnostic,
    );
    return { retryable };
  }

  let page:
    | {
        readonly description?: string;
        readonly fullurl?: string;
        readonly images?: readonly { readonly title?: string }[];
        readonly thumbnail?: { readonly source?: string };
        readonly title?: string;
      }
    | undefined;
  try {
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
    page = Object.values(imgJson.query?.pages ?? {})[0];
  } catch {
    logPlaceImageFailure(
      { attempt, reason: "invalid_json", stage: "pageimages" },
      onDiagnostic,
    );
    return { retryable: true };
  }

  if (!page) {
    logPlaceImageFailure(
      { attempt, reason: "empty_page", stage: "pageimages" },
      onDiagnostic,
    );
    return { retryable: true };
  }

  if (
    typeof page.description === "string" &&
    WIKIPEDIA_BIOGRAPHY_DESC_RE.test(page.description) &&
    !WIKIPEDIA_PLACE_DESC_RE.test(page.description)
  ) {
    logPlaceImageFailure(
      { attempt, reason: "biography_filtered", stage: "pageimages" },
      onDiagnostic,
    );
    return { retryable: false };
  }

  const articleUrl =
    typeof page.fullurl === "string" && page.fullurl.startsWith("https://")
      ? page.fullurl
      : `https://${language}.wikipedia.org/wiki/${encodeURIComponent(articleTitle.replace(/\s+/gu, "_"))}`;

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
    try {
      const infoUrl = new URL(apiUrl);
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
        signal: attemptSignal,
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
      } else {
        logPlaceImageFailure(
          { attempt, reason: `http_${infoRes.status}`, stage: "imageinfo" },
          onDiagnostic,
        );
      }
    } catch (error) {
      logPlaceImageFailure(
        {
          attempt,
          reason: classifyFetchErrorReason(error, callerSignal),
          stage: "imageinfo",
        },
        onDiagnostic,
      );
    }
  }

  // Strictly HTTPS Wikimedia URLs ONLY — NEVER embed base64 data:image
  // thumbnails inside `teyrin-gallery` message markdown!
  const payload = validateGalleryCardPayload({
    images: items,
    schemaVersion: 1,
    title: articleTitle,
  });
  if (!payload) {
    logPlaceImageFailure(
      { attempt, reason: "no_valid_images", stage: "imageinfo" },
      onDiagnostic,
    );
    return { retryable: true };
  }
  return {
    card: {
      blockText: `\`\`\`teyrin-gallery\n${JSON.stringify(payload)}\n\`\`\``,
      dedupeKey: `gallery:${articleTitle.toLowerCase()}`,
      kind: "teyrin-gallery",
      payload,
    },
    retryable: false,
  };
}

/**
 * Best-effort, bounded lookup of up to 4 public Wikimedia Commons / Wikipedia
 * photographs for a confirmed landmark or attraction. Queries the exact place
 * name only, keeps strictly validated HTTPS Wikimedia URLs (never inline
 * base64 `data:image` in message markdown), logs non-sensitive failure reasons,
 * and retries once on a transient miss. Never throws; returns undefined when
 * unavailable.
 */
export async function fetchPublicPlaceGalleryV1(
  subject: string,
  options?: {
    readonly fetchImplementation?: typeof fetch;
    /** @deprecated Inline base64 data URLs are never embedded in gallery markdown. */
    readonly includeInlineDataUrls?: boolean;
    /** Which Wikipedia to ask. English unless the question was not. */
    readonly language?: string;
    readonly onDiagnostic?: (entry: PlaceGalleryLookupDiagnosticV1) => void;
    readonly retryDelayMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<ValidatedRichCardV1 | undefined> {
  const cleanSubject = cleanExactPlaceNameV1(subject);
  if (!isSafeCandidatePhrase(cleanSubject)) return undefined;
  if (isWikipediaPausedV1()) return undefined;
  const fetchImpl = withPlacesServiceV1(options?.fetchImplementation ?? fetch);
  const combinedSignal = options?.signal
    ? AbortSignal.any([
        options.signal,
        AbortSignal.timeout(PLACE_IMAGES_TIMEOUT_MS),
      ])
    : AbortSignal.timeout(PLACE_IMAGES_TIMEOUT_MS);

  try {
    const first = await attemptPublicPlaceGalleryLookupV1(
      cleanSubject,
      1,
      fetchImpl,
      combinedSignal,
      options?.signal,
      options?.onDiagnostic,
      options?.language,
    );
    if (first.card) return first.card;
    if (!first.retryable || combinedSignal.aborted) return undefined;

    const retryDelayMs = options?.retryDelayMs ?? PLACE_IMAGES_RETRY_DELAY_MS;
    const canContinue = await waitRetryDelay(retryDelayMs, combinedSignal);
    if (!canContinue || combinedSignal.aborted) return undefined;

    const strippedBrand = cleanSubject
      .replace(TRAILING_HERITAGE_BRAND_RE, "")
      .trim();
    const retrySubject =
      strippedBrand.length >= 3 &&
      strippedBrand !== cleanSubject &&
      isSafeCandidatePhrase(strippedBrand)
        ? strippedBrand
        : cleanSubject;

    const second = await attemptPublicPlaceGalleryLookupV1(
      retrySubject,
      2,
      fetchImpl,
      combinedSignal,
      options?.signal,
      options?.onDiagnostic,
      options?.language,
    );
    return second.card;
  } catch {
    return undefined;
  }
}

/**
 * Resolves a real, attributed public photograph for any generic everyday
 * subject (food, recipes, crafts, hobbies, home & garden, travel, objects, etc.).
 * Tries Wikipedia first for clean encyclopaedic subjects, then falls back to
 * Wikimedia Commons file search so multi-word everyday dishes and items also
 * find crisp photographs within the same bounded timeout.
 */
export async function fetchPublicGeneralCardPhotoV1(
  subject: string,
  options?: {
    readonly fetchImplementation?: typeof fetch;
    readonly signal?: AbortSignal;
  },
): Promise<readonly GalleryImageItemV1[] | undefined> {
  const cleanSubject = subject.replace(/\s+/gu, " ").trim().slice(0, 60);
  if (!isSafeCandidatePhrase(cleanSubject)) return undefined;
  if (isWikipediaPausedV1()) return undefined;

  const combinedSignal = options?.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(1_500)])
    : AbortSignal.timeout(1_500);

  const wikiCard = await fetchPublicPlaceGalleryV1(cleanSubject, {
    ...(options?.fetchImplementation
      ? { fetchImplementation: options.fetchImplementation }
      : {}),
    retryDelayMs: 0,
    signal: combinedSignal,
  }).catch(() => undefined);
  if (
    wikiCard?.kind === "teyrin-gallery" &&
    wikiCard.payload.images.length > 0
  ) {
    return wikiCard.payload.images;
  }
  if (combinedSignal.aborted) return undefined;

  const fetchImpl = withPlacesServiceV1(options?.fetchImplementation ?? fetch);
  try {
    const commonsUrl = new URL("https://commons.wikimedia.org/w/api.php");
    commonsUrl.searchParams.set("action", "query");
    commonsUrl.searchParams.set("generator", "search");
    commonsUrl.searchParams.set("gsrnamespace", "6");
    commonsUrl.searchParams.set("gsrsearch", cleanSubject);
    commonsUrl.searchParams.set("gsrlimit", "6");
    commonsUrl.searchParams.set("prop", "imageinfo");
    commonsUrl.searchParams.set("iiprop", "url|size|mime");
    commonsUrl.searchParams.set("iiurlwidth", "500");
    commonsUrl.searchParams.set("format", "json");
    const response = await fetchImpl(commonsUrl.toString(), {
      headers: {
        accept: "application/json",
        "user-agent": "TeyrinDesktop/1.0 (https://teyrin.app)",
      },
      method: "GET",
      signal: combinedSignal,
    });
    if (!response.ok) return undefined;
    const json = (await response.json()) as {
      readonly query?: {
        readonly pages?: Record<
          string,
          {
            readonly imageinfo?: readonly {
              readonly descriptionurl?: string;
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
    const items: GalleryImageItemV1[] = [];
    for (const page of Object.values(json.query?.pages ?? {})) {
      const title = page.title?.trim() ?? "";
      if (
        !title.startsWith("File:") ||
        BLOCKED_IMAGE_FILENAME_RE.test(title) ||
        NON_PHOTO_TITLE_RE.test(title)
      ) {
        continue;
      }
      const info = page.imageinfo?.[0];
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
        (info.width < 240 || info.height < 160)
      ) {
        continue;
      }
      const url = normalizeWikimediaImageUrl(info.thumburl ?? info.url);
      if (!url) continue;
      const cleanAlt =
        title
          .replace(/^File:/iu, "")
          .replace(/\.[a-z0-9]+$/iu, "")
          .replace(/[_-]+/gu, " ")
          .trim() || cleanSubject;
      const sourceUrl =
        typeof info.descriptionurl === "string" &&
        info.descriptionurl.startsWith("https://")
          ? info.descriptionurl
          : `https://commons.wikimedia.org/wiki/${encodeURIComponent(title.replace(/\s+/gu, "_"))}`;
      items.push({
        alt: cleanAlt.slice(0, 160),
        attribution: "Wikimedia Commons",
        sourceTitle: cleanAlt.slice(0, 120),
        sourceUrl,
        url,
      });
      if (items.length >= 2) break;
    }
    return items.length > 0 ? items : undefined;
  } catch {
    return undefined;
  }
}
