import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type { DataClassification, JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

const WEATHER_TIMEOUT_MS = 6_000;
const WEATHER_MAX_RESULT_BYTES = 16_384;
const LOW_RAIN_PROBABILITY_THRESHOLD_PCT = 20;
const LEADING_RAIN_SUMMARY_RE =
  /^(?:light\s+drizzle|heavy\s+drizzle|freezing\s+drizzle|drizzle|rain\s+showers?|light\s+rain|heavy\s+rain|freezing\s+rain|showers?|rain)\b/iu;
const NON_RESTRICTED_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
];

export type WeatherIconKind =
  "sun" | "partly_cloudy" | "cloud" | "rain" | "storm" | "snow" | "fog";

export interface OpenMeteoGeocodingResultV1 {
  readonly admin1?: string;
  readonly admin2?: string;
  readonly country?: string;
  readonly country_code?: string;
  readonly feature_code?: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly name: string;
  readonly population?: number;
}

const TIMEZONE_TO_COUNTRY_CODE: Readonly<Record<string, string>> = {
  "america/anchorage": "US",
  "america/boise": "US",
  "america/cancun": "MX",
  "america/chicago": "US",
  "america/denver": "US",
  "america/detroit": "US",
  "america/edmonton": "CA",
  "america/halifax": "CA",
  "america/indianapolis": "US",
  "america/iqaluit": "CA",
  "america/los_angeles": "US",
  "america/mexico_city": "MX",
  "america/montreal": "CA",
  "america/new_york": "US",
  "america/phoenix": "US",
  "america/regina": "CA",
  "america/sao_paulo": "BR",
  "america/st_johns": "CA",
  "america/tijuana": "MX",
  "america/toronto": "CA",
  "america/vancouver": "CA",
  "america/whitehorse": "CA",
  "america/winnipeg": "CA",
  "america/yellowknife": "CA",
  "asia/calcutta": "IN",
  "asia/dubai": "AE",
  "asia/hong_kong": "HK",
  "asia/kolkata": "IN",
  "asia/seoul": "KR",
  "asia/singapore": "SG",
  "asia/tokyo": "JP",
  "atlantic/canary": "ES",
  eire: "IE",
  "europe/amsterdam": "NL",
  "europe/athens": "GR",
  "europe/belfast": "GB",
  "europe/berlin": "DE",
  "europe/brussels": "BE",
  "europe/copenhagen": "DK",
  "europe/dublin": "IE",
  "europe/guernsey": "GB",
  "europe/helsinki": "FI",
  "europe/isle_of_man": "GB",
  "europe/jersey": "GB",
  "europe/lisbon": "PT",
  "europe/london": "GB",
  "europe/madrid": "ES",
  "europe/oslo": "NO",
  "europe/paris": "FR",
  "europe/prague": "CZ",
  "europe/rome": "IT",
  "europe/stockholm": "SE",
  "europe/vienna": "AT",
  "europe/warsaw": "PL",
  "europe/zurich": "CH",
  gb: "GB",
  "gb-eire": "GB",
  "pacific/auckland": "NZ",
  "pacific/chatham": "NZ",
  "pacific/honolulu": "US",
};

const COUNTRY_NAME_TO_CODE: Readonly<Record<string, string>> = {
  argentina: "AR",
  aus: "AU",
  australia: "AU",
  austria: "AT",
  belgium: "BE",
  brazil: "BR",
  britain: "GB",
  canada: "CA",
  china: "CN",
  croatia: "HR",
  cyprus: "CY",
  czechia: "CZ",
  "czech republic": "CZ",
  denmark: "DK",
  england: "GB",
  finland: "FI",
  france: "FR",
  gb: "GB",
  germany: "DE",
  "great britain": "GB",
  greece: "GR",
  guernsey: "GG",
  "hong kong": "HK",
  iceland: "IS",
  india: "IN",
  ireland: "IE",
  "isle of man": "IM",
  italy: "IT",
  jamaica: "JM",
  japan: "JP",
  jersey: "JE",
  malta: "MT",
  mexico: "MX",
  netherlands: "NL",
  "new zealand": "NZ",
  "northern ireland": "GB",
  norway: "NO",
  nz: "NZ",
  poland: "PL",
  portugal: "PT",
  "republic of ireland": "IE",
  scotland: "GB",
  singapore: "SG",
  "south africa": "ZA",
  "south korea": "KR",
  spain: "ES",
  sweden: "SE",
  switzerland: "CH",
  thailand: "TH",
  turkey: "TR",
  uae: "AE",
  uk: "GB",
  "united arab emirates": "AE",
  "united kingdom": "GB",
  "united states": "US",
  "united states of america": "US",
  us: "US",
  usa: "US",
  wales: "GB",
};

const US_STATE_ABBREV_TO_NAME: Readonly<Record<string, string>> = {
  ak: "alaska",
  al: "alabama",
  ar: "arkansas",
  az: "arizona",
  ca: "california",
  co: "colorado",
  ct: "connecticut",
  dc: "district of columbia",
  de: "delaware",
  fl: "florida",
  ga: "georgia",
  hi: "hawaii",
  ia: "iowa",
  id: "idaho",
  il: "illinois",
  in: "indiana",
  ks: "kansas",
  ky: "kentucky",
  la: "louisiana",
  ma: "massachusetts",
  md: "maryland",
  me: "maine",
  mi: "michigan",
  mn: "minnesota",
  mo: "missouri",
  ms: "mississippi",
  mt: "montana",
  nc: "north carolina",
  nd: "north dakota",
  ne: "nebraska",
  nh: "new hampshire",
  nj: "new jersey",
  nm: "new mexico",
  nv: "nevada",
  ny: "new york",
  oh: "ohio",
  ok: "oklahoma",
  or: "oregon",
  pa: "pennsylvania",
  ri: "rhode island",
  sc: "south carolina",
  sd: "south dakota",
  tn: "tennessee",
  tx: "texas",
  ut: "utah",
  va: "virginia",
  vt: "vermont",
  wa: "washington",
  wi: "wisconsin",
  wv: "west virginia",
  wy: "wyoming",
};

const US_STATE_FULL_NAMES = new Set(Object.values(US_STATE_ABBREV_TO_NAME));

const AU_STATE_TO_NAME: Readonly<Record<string, string>> = {
  act: "australian capital territory",
  "australian capital territory": "australian capital territory",
  "new south wales": "new south wales",
  "northern territory": "northern territory",
  nsw: "new south wales",
  nt: "northern territory",
  qld: "queensland",
  queensland: "queensland",
  sa: "south australia",
  "south australia": "south australia",
  tas: "tasmania",
  tasmania: "tasmania",
  vic: "victoria",
  victoria: "victoria",
  wa: "western australia",
  "western australia": "western australia",
};

const CA_PROVINCE_TO_NAME: Readonly<Record<string, string>> = {
  ab: "alberta",
  alberta: "alberta",
  bc: "british columbia",
  "british columbia": "british columbia",
  manitoba: "manitoba",
  mb: "manitoba",
  nb: "new brunswick",
  "new brunswick": "new brunswick",
  "newfoundland and labrador": "newfoundland and labrador",
  nl: "newfoundland and labrador",
  "nova scotia": "nova scotia",
  ns: "nova scotia",
  on: "ontario",
  ontario: "ontario",
  qc: "quebec",
  quebec: "quebec",
  saskatchewan: "saskatchewan",
  sk: "saskatchewan",
};

/** Local namesakes often sit well below ten bigger places abroad. */
const PLACE_LOOKUP_COUNT = "100";

const UK_AMBIGUOUS_GLOBAL_NAMESAKES = new Set(["boston", "kingston", "perth"]);

const STANDALONE_UK_NATION_AND_CROWN_NAMES = new Set([
  "guernsey",
  "isle of man",
  "jersey",
  "northern ireland",
  "scotland",
  "wales",
]);

const UK_CONSTITUENT_NAMES = new Set([
  "england",
  "northern ireland",
  "scotland",
  "wales",
]);

function normalizeCountryCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toUpperCase();
  if (cleaned === "UK") return "GB";
  if (/^[A-Z]{2}$/u.test(cleaned)) return cleaned;
  return undefined;
}

function normalizePlaceTokenText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

function extractRegionFromLocale(
  locale: string | undefined,
): string | undefined {
  if (!locale) return undefined;
  const trimmed = locale.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new Intl.Locale(trimmed.replace(/_/gu, "-"));
    if (parsed.region) {
      return normalizeCountryCode(parsed.region);
    }
  } catch {
    // Fall through to manual BCP-47 region extraction.
  }
  const parts = trimmed.replace(/_/gu, "-").split("-");
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    if (part.length === 1) break; // Unicode/private extension starts (e.g. -u-, -x-)
    if (/^[A-Za-z]{2}$/u.test(part)) {
      return normalizeCountryCode(part);
    }
  }
  return undefined;
}

function inferCountryCodeFromTimeZone(
  timeZone: string | undefined,
): string | undefined {
  if (!timeZone) return undefined;
  const lower = timeZone.trim().toLowerCase();
  if (!lower) return undefined;
  const direct = TIMEZONE_TO_COUNTRY_CODE[lower];
  if (direct) return direct;
  if (lower.startsWith("australia/")) return "AU";
  if (lower.startsWith("canada/")) return "CA";
  if (lower.startsWith("us/")) return "US";
  if (
    lower.startsWith("america/indiana/") ||
    lower.startsWith("america/kentucky/")
  ) {
    return "US";
  }
  if (lower.startsWith("america/argentina/")) return "AR";
  return undefined;
}

/**
 * Infers the user's preferred ISO 3166-1 alpha-2 country code (e.g. `"GB"`,
 * `"US"`, `"AU"`) from timezone and locale so ambiguous town/county names such
 * as "Newcastle", "Durham", or "Cornwall" resolve locally first.
 *
 * When a specific IANA timezone is available (e.g. `Europe/London` -> `"GB"`),
 * prefer it over a generic `en-US` Node/ICU default locale so UK Macs running
 * with US-English locale still resolve UK places accurately; fall back to the
 * BCP-47 locale region whenever timezone is UTC/absent/unmapped.
 */
export function inferPreferredCountryCodeV1(opts?: {
  readonly locale?: string;
  readonly timeZone?: string;
}): string | undefined {
  if (opts && (opts.locale !== undefined || opts.timeZone !== undefined)) {
    const fromTz = inferCountryCodeFromTimeZone(opts.timeZone);
    if (fromTz) return fromTz;
    return extractRegionFromLocale(opts.locale);
  }
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions();
    const fromTz = inferCountryCodeFromTimeZone(resolved.timeZone);
    if (fromTz) return fromTz;
    return extractRegionFromLocale(resolved.locale);
  } catch {
    return undefined;
  }
}

interface ParsedWeatherLocationQueryV1 {
  readonly alternateMatches?: readonly {
    readonly adminHint: string;
    readonly countryCode: string;
  }[];
  readonly basePlace: string;
  readonly explicitAdminHint?: string;
  readonly explicitCountryCode?: string;
  readonly isStandaloneCountryOrNation: boolean;
}

function parseExplicitQualifier(
  rawQualifier: string,
  allowTwoLetterStateAbbrev: boolean,
):
  | {
      readonly adminHint?: string;
      readonly alternateMatches?: readonly {
        readonly adminHint: string;
        readonly countryCode: string;
      }[];
      readonly countryCode?: string;
    }
  | undefined {
  const norm = normalizePlaceTokenText(rawQualifier);
  if (!norm) return undefined;
  if (UK_CONSTITUENT_NAMES.has(norm)) {
    return { adminHint: norm, countryCode: "GB" };
  }
  const directCountry = COUNTRY_NAME_TO_CODE[norm];
  if (directCountry) {
    return { countryCode: directCountry };
  }
  if (US_STATE_FULL_NAMES.has(norm)) {
    return { adminHint: norm, countryCode: "US" };
  }
  // "WA" collides between Washington (US) and Western Australia (AU) — allow
  // either match so "Perth, WA" and "Seattle, WA" both resolve cleanly.
  if (allowTwoLetterStateAbbrev && norm === "wa") {
    return {
      alternateMatches: [
        { adminHint: "washington", countryCode: "US" },
        { adminHint: "western australia", countryCode: "AU" },
      ],
    };
  }
  if (allowTwoLetterStateAbbrev && US_STATE_ABBREV_TO_NAME[norm]) {
    return { adminHint: US_STATE_ABBREV_TO_NAME[norm], countryCode: "US" };
  }
  if (
    AU_STATE_TO_NAME[norm] &&
    (allowTwoLetterStateAbbrev || norm.length > 3)
  ) {
    return { adminHint: AU_STATE_TO_NAME[norm], countryCode: "AU" };
  }
  if (
    CA_PROVINCE_TO_NAME[norm] &&
    (allowTwoLetterStateAbbrev || norm.length > 2)
  ) {
    return { adminHint: CA_PROVINCE_TO_NAME[norm], countryCode: "CA" };
  }
  return undefined;
}

function parseWeatherLocationQueryV1(
  rawLocation: string,
): ParsedWeatherLocationQueryV1 {
  const trimmed = rawLocation.trim().replace(/\s+/gu, " ");
  if (trimmed.includes(",")) {
    const parts = trimmed
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      const basePlace = parts[0]!;
      let explicitCountryCode: string | undefined;
      let explicitAdminHint: string | undefined;
      let alternateMatches:
        | readonly {
            readonly adminHint: string;
            readonly countryCode: string;
          }[]
        | undefined;
      for (const qual of parts.slice(1)) {
        const parsed = parseExplicitQualifier(qual, true);
        if (parsed?.countryCode) {
          explicitCountryCode = parsed.countryCode;
          alternateMatches = undefined;
        }
        if (parsed?.adminHint) explicitAdminHint = parsed.adminHint;
        if (parsed?.alternateMatches && !explicitCountryCode) {
          alternateMatches = parsed.alternateMatches;
        }
      }
      if (explicitCountryCode || explicitAdminHint || alternateMatches) {
        return {
          ...(alternateMatches ? { alternateMatches } : {}),
          basePlace,
          ...(explicitAdminHint ? { explicitAdminHint } : {}),
          ...(explicitCountryCode ? { explicitCountryCode } : {}),
          isStandaloneCountryOrNation: false,
        };
      }
    }
  }

  const wholeNorm = normalizePlaceTokenText(trimmed);
  if (COUNTRY_NAME_TO_CODE[wholeNorm]) {
    const code = COUNTRY_NAME_TO_CODE[wholeNorm];
    return {
      basePlace: trimmed,
      ...(UK_CONSTITUENT_NAMES.has(wholeNorm)
        ? { explicitAdminHint: wholeNorm }
        : {}),
      explicitCountryCode: code,
      isStandaloneCountryOrNation: true,
    };
  }

  // Space-separated trailing country qualifier (e.g. "Newcastle Australia",
  // "London UK", "Durham England", "Paris France").
  const words = trimmed.split(/\s+/u);
  if (words.length >= 2) {
    for (const tailLen of [3, 2, 1]) {
      if (words.length <= tailLen) continue;
      const tail = words.slice(-tailLen).join(" ");
      const parsed = parseExplicitQualifier(tail, false);
      if (parsed?.countryCode) {
        const basePlace = words.slice(0, -tailLen).join(" ").trim();
        if (basePlace.length >= 2) {
          return {
            basePlace,
            ...(parsed.adminHint
              ? { explicitAdminHint: parsed.adminHint }
              : {}),
            explicitCountryCode: parsed.countryCode,
            isStandaloneCountryOrNation: false,
          };
        }
      }
    }
  }

  return {
    basePlace: trimmed,
    isStandaloneCountryOrNation: false,
  };
}

function resolveCandidateCountryCode(
  candidate: OpenMeteoGeocodingResultV1,
): string | undefined {
  const direct = normalizeCountryCode(candidate.country_code);
  if (direct) return direct;
  if (candidate.country) {
    const fromCountry =
      COUNTRY_NAME_TO_CODE[normalizePlaceTokenText(candidate.country)];
    if (fromCountry) return fromCountry;
  }
  if (candidate.admin1) {
    const normAdmin = normalizePlaceTokenText(candidate.admin1);
    if (UK_CONSTITUENT_NAMES.has(normAdmin)) return "GB";
  }
  return undefined;
}

type PlaceNameMatchTier = "admin" | "county_prefix" | "exact" | "prefix";

const CIVIC_PLACE_SUFFIX_RE =
  /^(?:upon\s+|on\s+|under\s+|in\s+|le\s+|city\b|st\s+|saint\s+|super\s+|next\s+|by\s+|cum\s+)/u;

function classifyPlaceNameMatch(
  typedNorm: string,
  candidate: OpenMeteoGeocodingResultV1,
): PlaceNameMatchTier | undefined {
  if (!typedNorm) return undefined;
  const candName = normalizePlaceTokenText(candidate.name);
  const candAdmin1 = normalizePlaceTokenText(candidate.admin1 ?? "");
  const candAdmin2 = normalizePlaceTokenText(candidate.admin2 ?? "");
  const candCountry = normalizePlaceTokenText(candidate.country ?? "");

  if (candName === typedNorm) return "exact";
  if (
    candName.startsWith(`${typedNorm} `) &&
    CIVIC_PLACE_SUFFIX_RE.test(candName.slice(typedNorm.length + 1))
  ) {
    return "prefix";
  }
  if (
    candName === `county ${typedNorm}` ||
    candName === `city of ${typedNorm}` ||
    candName === `greater ${typedNorm}`
  ) {
    return "county_prefix";
  }
  if (
    candAdmin1 === typedNorm ||
    candAdmin2 === typedNorm ||
    candCountry === typedNorm
  ) {
    return "admin";
  }
  return undefined;
}

function candidatePopulation(
  candidate: OpenMeteoGeocodingResultV1 | undefined,
): number {
  return typeof candidate?.population === "number" &&
    Number.isFinite(candidate.population) &&
    candidate.population > 0
    ? candidate.population
    : 0;
}

function isNationalCapitalCandidate(
  candidate: OpenMeteoGeocodingResultV1 | undefined,
): boolean {
  return (candidate?.feature_code ?? "").toUpperCase() === "PPLC";
}

function scoreOpenMeteoCandidate(
  candidate: OpenMeteoGeocodingResultV1,
  matchTier: PlaceNameMatchTier,
  explicitAdminHint?: string,
): number {
  const pop = candidatePopulation(candidate);
  const popScore = Math.log10(Math.max(10, pop)) * 20;
  const feature = (candidate.feature_code ?? "").toUpperCase();
  const isPopulated = feature.startsWith("PPL");
  const isAdmin = feature.startsWith("ADM") || feature.startsWith("PCL");
  const capitalBonus = feature === "PPLC" ? 12 : 0;

  let tierScore: number;
  if (matchTier === "exact") {
    tierScore = 25 + (isPopulated || isAdmin ? 10 : 0);
  } else if (matchTier === "prefix") {
    tierScore = 20 + (isPopulated ? 10 : 0);
  } else if (matchTier === "county_prefix") {
    tierScore = 14;
  } else {
    tierScore = isAdmin ? 18 : 10;
  }

  let adminBonus = 0;
  if (explicitAdminHint) {
    const admin1 = normalizePlaceTokenText(candidate.admin1 ?? "");
    const admin2 = normalizePlaceTokenText(candidate.admin2 ?? "");
    if (admin1 === explicitAdminHint || admin2 === explicitAdminHint) {
      adminBonus = 40;
    }
  }

  return popScore + tierScore + capitalBonus + adminBonus;
}

/**
 * Selects the best Open-Meteo geocoding candidate with strict word-boundary
 * name matching and local-country preference:
 * - Never matches prefix substrings like `"bread"` -> `"Bready"`.
 * - Respects explicit foreign qualifiers (`"Newcastle, Australia"`,
 *   `"Durham, NC"`, `"Paris, France"`, `"Spain"`).
 * - When no country was named and `preferredCountryCode` is set (e.g. `"GB"`),
 *   prefers local matches (ranked by population and populated/admin feature
 *   type so `"Newcastle upon Tyne"` beats small villages).
 * - When `rejectForeignOnlyIfUnspecified` is true and no local match exists,
 *   returns `undefined` so the quick weather shortcut declines cleanly to the
 *   normal AI route.
 */
export function selectOpenMeteoLocationCandidateV1(
  rawLocation: string,
  results: readonly OpenMeteoGeocodingResultV1[],
  options?: {
    readonly preferredCountryCode?: string;
    readonly rejectForeignOnlyIfUnspecified?: boolean;
    readonly requireExactNameMatch?: boolean;
  },
): OpenMeteoGeocodingResultV1 | undefined {
  if (!results || results.length === 0) return undefined;
  const parsed = parseWeatherLocationQueryV1(rawLocation);
  const typedNorm = normalizePlaceTokenText(parsed.basePlace);
  if (!typedNorm) return undefined;

  const matched: {
    readonly candidate: OpenMeteoGeocodingResultV1;
    readonly countryCode?: string;
    readonly tier: PlaceNameMatchTier;
  }[] = [];

  for (const candidate of results) {
    const tier = classifyPlaceNameMatch(typedNorm, candidate);
    if (!tier) continue;
    if (
      options?.requireExactNameMatch === true &&
      tier === "admin" &&
      !parsed.isStandaloneCountryOrNation
    ) {
      // Allow admin1/admin2 matches for counties & constituent regions
      // (e.g. "Cornwall", "Northumberland", "Scotland") while keeping strict
      // word-boundary equality on admin1/admin2.
      const admin1 = normalizePlaceTokenText(candidate.admin1 ?? "");
      const admin2 = normalizePlaceTokenText(candidate.admin2 ?? "");
      if (admin1 !== typedNorm && admin2 !== typedNorm) continue;
    }
    const countryCode = resolveCandidateCountryCode(candidate);
    matched.push({
      candidate,
      ...(countryCode ? { countryCode } : {}),
      tier,
    });
  }

  if (matched.length === 0) return undefined;

  const pickBestEntry = (
    pool: readonly {
      readonly candidate: OpenMeteoGeocodingResultV1;
      readonly countryCode?: string;
      readonly tier: PlaceNameMatchTier;
    }[],
  ):
    | {
        readonly candidate: OpenMeteoGeocodingResultV1;
        readonly countryCode?: string;
        readonly tier: PlaceNameMatchTier;
      }
    | undefined => {
    if (pool.length === 0) return undefined;
    let best = pool[0]!;
    let bestScore = scoreOpenMeteoCandidate(
      best.candidate,
      best.tier,
      parsed.explicitAdminHint,
    );
    for (let i = 1; i < pool.length; i += 1) {
      const entry = pool[i]!;
      const score = scoreOpenMeteoCandidate(
        entry.candidate,
        entry.tier,
        parsed.explicitAdminHint,
      );
      if (score > bestScore) {
        best = entry;
        bestScore = score;
      }
    }
    return best;
  };

  const preferred = normalizeCountryCode(options?.preferredCountryCode);
  // Standalone Crown Dependencies ("Jersey", "Guernsey", "Isle of Man") defer
  // directly to their capitals so "Jersey" never matches "Jersey City, US".
  // For UK constituent nations ("Wales", "Scotland", "Northern Ireland"),
  // reject PPL villages in a different constituent nation (e.g. "Wales, Rotherham, England")
  // while still allowing genuine ADM1/PCL constituent-nation entries in direct selector calls.
  if (
    parsed.isStandaloneCountryOrNation &&
    (typedNorm === "jersey" ||
      typedNorm === "guernsey" ||
      typedNorm === "isle of man") &&
    (!preferred ||
      preferred === "GB" ||
      preferred === "JE" ||
      preferred === "GG" ||
      preferred === "IM")
  ) {
    return undefined;
  }

  if (parsed.explicitCountryCode) {
    const explicitMatches = matched.filter(
      (entry) => entry.countryCode === parsed.explicitCountryCode,
    );
    if (explicitMatches.length === 0) return undefined;
    if (parsed.explicitAdminHint) {
      const adminFiltered = explicitMatches.filter((entry) => {
        const a1 = normalizePlaceTokenText(entry.candidate.admin1 ?? "");
        const a2 = normalizePlaceTokenText(entry.candidate.admin2 ?? "");
        if (
          parsed.isStandaloneCountryOrNation &&
          STANDALONE_UK_NATION_AND_CROWN_NAMES.has(typedNorm)
        ) {
          const feature = (entry.candidate.feature_code ?? "").toUpperCase();
          const isAdminOrPolitical =
            feature.startsWith("ADM") || feature.startsWith("PCL");
          if (!isAdminOrPolitical) return false;
        }
        return (
          a1 === parsed.explicitAdminHint || a2 === parsed.explicitAdminHint
        );
      });
      if (adminFiltered.length > 0) {
        return pickBestEntry(adminFiltered)?.candidate;
      }
      if (parsed.isStandaloneCountryOrNation) {
        return undefined;
      }
    }
    return pickBestEntry(explicitMatches)?.candidate;
  }

  if (parsed.alternateMatches && parsed.alternateMatches.length > 0) {
    const altFiltered = matched.filter((entry) => {
      const a1 = normalizePlaceTokenText(entry.candidate.admin1 ?? "");
      const a2 = normalizePlaceTokenText(entry.candidate.admin2 ?? "");
      return parsed.alternateMatches!.some(
        (alt) =>
          entry.countryCode === alt.countryCode &&
          (a1 === alt.adminHint || a2 === alt.adminHint),
      );
    });
    if (altFiltered.length === 0) return undefined;
    if (preferred) {
      const preferredAlt = altFiltered.filter(
        (entry) => entry.countryCode === preferred,
      );
      if (preferredAlt.length > 0) {
        return pickBestEntry(preferredAlt)?.candidate;
      }
    }
    return pickBestEntry(altFiltered)?.candidate;
  }

  if (preferred) {
    const localMatches = matched.filter(
      (entry) => entry.countryCode === preferred,
    );
    const bestLocalEntry = pickBestEntry(localMatches);
    const foreignDirectMatches = matched.filter(
      (entry) =>
        entry.countryCode !== preferred &&
        (entry.tier === "exact" || entry.tier === "prefix"),
    );
    const bestForeignEntry = pickBestEntry(foreignDirectMatches);

    if (
      preferred === "GB" &&
      options?.rejectForeignOnlyIfUnspecified === true &&
      !parsed.explicitAdminHint &&
      UK_AMBIGUOUS_GLOBAL_NAMESAKES.has(typedNorm) &&
      bestForeignEntry
    ) {
      return undefined;
    }

    if (bestLocalEntry) {
      if (bestForeignEntry) {
        const bestLocal = bestLocalEntry.candidate;
        const bestGlobal = bestForeignEntry.candidate;
        const bestLocalPop = candidatePopulation(bestLocal);
        const bestGlobalPop = candidatePopulation(bestGlobal);

        // 1. World / national capital (PPLC) >= 250k and >= 4x local namesake
        //    (e.g. London, Paris, Rome, Athens, Dublin for a US user).
        const globalWinsAsCapital =
          isNationalCapitalCandidate(bestGlobal) &&
          !isNationalCapitalCandidate(bestLocal) &&
          bestGlobalPop >= Math.max(250_000, bestLocalPop * 4);

        // 2. Major global metropolis >= 500k vs tiny village (< 10k) or >= 25x
        //    larger (e.g. New York, Sydney, Melbourne for a UK user).
        const globalWinsAsMetropolis =
          bestGlobalPop >= 500_000 &&
          (bestLocalPop < 10_000 || bestGlobalPop >= bestLocalPop * 25);

        if (globalWinsAsCapital || globalWinsAsMetropolis) {
          return bestGlobal;
        }

        // 3. Moderately larger foreign city (10x..25x and >= 500k, e.g. Boston
        //    MA vs Boston Lincolnshire): decline fast shortcut so the AI route
        //    can disambiguate cleanly.
        if (
          options?.rejectForeignOnlyIfUnspecified === true &&
          bestGlobalPop >= 500_000 &&
          bestLocalPop >= 10_000 &&
          bestGlobalPop >= bestLocalPop * 10
        ) {
          return undefined;
        }
      }
      return bestLocalEntry.candidate;
    }

    // No local match in preferredCountryCode (e.g. UK user asks "Tokyo",
    // "Madrid", or "Chicago"): allow unmistakable national capitals and major
    // cities (>= 250k exact/civic-prefix match), otherwise reject in shortcut
    // mode.
    const bestGlobalEntry = pickBestEntry(matched);
    if (!bestGlobalEntry) return undefined;
    if (options?.rejectForeignOnlyIfUnspecified === true) {
      const allowMajorForeign =
        parsed.isStandaloneCountryOrNation ||
        ((bestGlobalEntry.tier === "exact" ||
          bestGlobalEntry.tier === "prefix") &&
          (isNationalCapitalCandidate(bestGlobalEntry.candidate) ||
            candidatePopulation(bestGlobalEntry.candidate) >= 250_000));
      return allowMajorForeign ? bestGlobalEntry.candidate : undefined;
    }
    return bestGlobalEntry.candidate;
  }

  return pickBestEntry(matched)?.candidate;
}

export interface VerifiedPublicWeatherFallbackV1 {
  readonly cardLocation: string;
  readonly countryCode: string;
  readonly lookupName: string;
}

const VERIFIED_PUBLIC_ATTRACTION_WEATHER_FALLBACKS_V1: Readonly<
  Record<string, VerifiedPublicWeatherFallbackV1>
> = {
  "alnwick castle": {
    cardLocation: "Alnwick Castle (Alnwick)",
    countryCode: "GB",
    lookupName: "Alnwick",
  },
  "alnwick garden": {
    cardLocation: "Alnwick Garden (Alnwick)",
    countryCode: "GB",
    lookupName: "Alnwick",
  },
  "bamburgh beach": {
    cardLocation: "Bamburgh Beach (Bamburgh)",
    countryCode: "GB",
    lookupName: "Bamburgh",
  },
  "bamburgh castle": {
    cardLocation: "Bamburgh Castle (Bamburgh)",
    countryCode: "GB",
    lookupName: "Bamburgh",
  },
  beamish: {
    cardLocation: "Beamish (near Stanley, County Durham)",
    countryCode: "GB",
    lookupName: "Stanley",
  },
  "beamish museum": {
    cardLocation: "Beamish (near Stanley, County Durham)",
    countryCode: "GB",
    lookupName: "Stanley",
  },
  belsay: {
    cardLocation: "Belsay Hall (near Morpeth)",
    countryCode: "GB",
    lookupName: "Morpeth",
  },
  "belsay hall": {
    cardLocation: "Belsay Hall (near Morpeth)",
    countryCode: "GB",
    lookupName: "Morpeth",
  },
  chatsworth: {
    cardLocation: "Chatsworth (near Bakewell)",
    countryCode: "GB",
    lookupName: "Bakewell",
  },
  "chatsworth house": {
    cardLocation: "Chatsworth (near Bakewell)",
    countryCode: "GB",
    lookupName: "Bakewell",
  },
  cragside: {
    cardLocation: "Cragside (near Rothbury)",
    countryCode: "GB",
    lookupName: "Rothbury",
  },
  "cragside national trust": {
    cardLocation: "Cragside (near Rothbury)",
    countryCode: "GB",
    lookupName: "Rothbury",
  },
  "eden project": {
    cardLocation: "Eden Project (near St Austell)",
    countryCode: "GB",
    lookupName: "St Austell",
  },
  "fountains abbey": {
    cardLocation: "Fountains Abbey (near Ripon)",
    countryCode: "GB",
    lookupName: "Ripon",
  },
  gibside: {
    cardLocation: "Gibside (near Rowlands Gill)",
    countryCode: "GB",
    lookupName: "Rowlands Gill",
  },
  "gibside national trust": {
    cardLocation: "Gibside (near Rowlands Gill)",
    countryCode: "GB",
    lookupName: "Rowlands Gill",
  },
  "hadrian s wall": {
    cardLocation: "Hadrian's Wall (near Hexham)",
    countryCode: "GB",
    lookupName: "Hexham",
  },
  "hadrians wall": {
    cardLocation: "Hadrian's Wall (near Hexham)",
    countryCode: "GB",
    lookupName: "Hexham",
  },
  "holy island": {
    cardLocation: "Holy Island (near Berwick-upon-Tweed)",
    countryCode: "GB",
    lookupName: "Berwick-upon-Tweed",
  },
  lindisfarne: {
    cardLocation: "Lindisfarne (near Berwick-upon-Tweed)",
    countryCode: "GB",
    lookupName: "Berwick-upon-Tweed",
  },
  "national trust cragside": {
    cardLocation: "Cragside (near Rothbury)",
    countryCode: "GB",
    lookupName: "Rothbury",
  },
  "national trust gibside": {
    cardLocation: "Gibside (near Rowlands Gill)",
    countryCode: "GB",
    lookupName: "Rowlands Gill",
  },
  "saint mary s lighthouse": {
    cardLocation: "St Mary's Lighthouse (Whitley Bay)",
    countryCode: "GB",
    lookupName: "Whitley Bay",
  },
  "seaton delaval": {
    cardLocation: "Seaton Delaval Hall (near Whitley Bay)",
    countryCode: "GB",
    lookupName: "Whitley Bay",
  },
  "seaton delaval hall": {
    cardLocation: "Seaton Delaval Hall (near Whitley Bay)",
    countryCode: "GB",
    lookupName: "Whitley Bay",
  },
  "st mary s lighthouse": {
    cardLocation: "St Mary's Lighthouse (Whitley Bay)",
    countryCode: "GB",
    lookupName: "Whitley Bay",
  },
  "st marys lighthouse": {
    cardLocation: "St Mary's Lighthouse (Whitley Bay)",
    countryCode: "GB",
    lookupName: "Whitley Bay",
  },
  wallington: {
    cardLocation: "Wallington (near Morpeth)",
    countryCode: "GB",
    lookupName: "Morpeth",
  },
  "wallington hall": {
    cardLocation: "Wallington (near Morpeth)",
    countryCode: "GB",
    lookupName: "Morpeth",
  },
};

const VERIFIED_UK_NATION_AND_CROWN_WEATHER_FALLBACKS_V1: Readonly<
  Record<string, VerifiedPublicWeatherFallbackV1>
> = {
  guernsey: {
    cardLocation: "Guernsey (St Peter Port)",
    countryCode: "GG",
    lookupName: "Saint Peter Port",
  },
  "isle of man": {
    cardLocation: "Isle of Man (Douglas)",
    countryCode: "IM",
    lookupName: "Douglas",
  },
  jersey: {
    cardLocation: "Jersey (St Helier)",
    countryCode: "JE",
    lookupName: "Saint Helier",
  },
  "northern ireland": {
    cardLocation: "Northern Ireland (Belfast forecast)",
    countryCode: "GB",
    lookupName: "Belfast",
  },
  scotland: {
    cardLocation: "Scotland (Edinburgh forecast)",
    countryCode: "GB",
    lookupName: "Edinburgh",
  },
  wales: {
    cardLocation: "Wales (Cardiff forecast)",
    countryCode: "GB",
    lookupName: "Cardiff",
  },
};

const VERIFIED_UK_BROAD_REGION_WEATHER_FALLBACKS_V1: Readonly<
  Record<string, VerifiedPublicWeatherFallbackV1>
> = {
  cornwall: {
    cardLocation: "Cornwall (Truro forecast)",
    countryCode: "GB",
    lookupName: "Truro",
  },
  cotswolds: {
    cardLocation: "Cotswolds (Cirencester forecast)",
    countryCode: "GB",
    lookupName: "Cirencester",
  },
  cumbria: {
    cardLocation: "Cumbria (Keswick forecast)",
    countryCode: "GB",
    lookupName: "Keswick",
  },
  devon: {
    cardLocation: "Devon (Exeter forecast)",
    countryCode: "GB",
    lookupName: "Exeter",
  },
  "lake district": {
    cardLocation: "Lake District (Keswick forecast)",
    countryCode: "GB",
    lookupName: "Keswick",
  },
  "north york moors": {
    cardLocation: "North York Moors (Whitby forecast)",
    countryCode: "GB",
    lookupName: "Whitby",
  },
  northumberland: {
    cardLocation: "Northumberland (Alnwick forecast)",
    countryCode: "GB",
    lookupName: "Alnwick",
  },
  "peak district": {
    cardLocation: "Peak District (Bakewell forecast)",
    countryCode: "GB",
    lookupName: "Bakewell",
  },
  yorkshire: {
    cardLocation: "Yorkshire (York forecast)",
    countryCode: "GB",
    lookupName: "York",
  },
  "yorkshire dales": {
    cardLocation: "Yorkshire Dales (Skipton forecast)",
    countryCode: "GB",
    lookupName: "Skipton",
  },
  bedfordshire: {
    cardLocation: "Bedfordshire (Bedford forecast)",
    countryCode: "GB",
    lookupName: "Bedford",
  },
  berkshire: {
    cardLocation: "Berkshire (Reading forecast)",
    countryCode: "GB",
    lookupName: "Reading",
  },
  buckinghamshire: {
    cardLocation: "Buckinghamshire (Aylesbury forecast)",
    countryCode: "GB",
    lookupName: "Aylesbury",
  },
  cambridgeshire: {
    cardLocation: "Cambridgeshire (Cambridge forecast)",
    countryCode: "GB",
    lookupName: "Cambridge",
  },
  cheshire: {
    cardLocation: "Cheshire (Chester forecast)",
    countryCode: "GB",
    lookupName: "Chester",
  },
  "county durham": {
    cardLocation: "County Durham (Durham forecast)",
    countryCode: "GB",
    lookupName: "Durham",
  },
  derbyshire: {
    cardLocation: "Derbyshire (Matlock forecast)",
    countryCode: "GB",
    lookupName: "Matlock",
  },
  dorset: {
    cardLocation: "Dorset (Dorchester forecast)",
    countryCode: "GB",
    lookupName: "Dorchester",
  },
  "east sussex": {
    cardLocation: "East Sussex (Lewes forecast)",
    countryCode: "GB",
    lookupName: "Lewes",
  },
  essex: {
    cardLocation: "Essex (Chelmsford forecast)",
    countryCode: "GB",
    lookupName: "Chelmsford",
  },
  gloucestershire: {
    cardLocation: "Gloucestershire (Gloucester forecast)",
    countryCode: "GB",
    lookupName: "Gloucester",
  },
  hampshire: {
    cardLocation: "Hampshire (Winchester forecast)",
    countryCode: "GB",
    lookupName: "Winchester",
  },
  herefordshire: {
    cardLocation: "Herefordshire (Hereford forecast)",
    countryCode: "GB",
    lookupName: "Hereford",
  },
  hertfordshire: {
    cardLocation: "Hertfordshire (Hertford forecast)",
    countryCode: "GB",
    lookupName: "Hertford",
  },
  kent: {
    cardLocation: "Kent (Maidstone forecast)",
    countryCode: "GB",
    lookupName: "Maidstone",
  },
  lancashire: {
    cardLocation: "Lancashire (Preston forecast)",
    countryCode: "GB",
    lookupName: "Preston",
  },
  leicestershire: {
    cardLocation: "Leicestershire (Leicester forecast)",
    countryCode: "GB",
    lookupName: "Leicester",
  },
  lincolnshire: {
    cardLocation: "Lincolnshire (Lincoln forecast)",
    countryCode: "GB",
    lookupName: "Lincoln",
  },
  norfolk: {
    cardLocation: "Norfolk (Norwich forecast)",
    countryCode: "GB",
    lookupName: "Norwich",
  },
  "north yorkshire": {
    cardLocation: "North Yorkshire (Northallerton forecast)",
    countryCode: "GB",
    lookupName: "Northallerton",
  },
  northamptonshire: {
    cardLocation: "Northamptonshire (Northampton forecast)",
    countryCode: "GB",
    lookupName: "Northampton",
  },
  nottinghamshire: {
    cardLocation: "Nottinghamshire (Nottingham forecast)",
    countryCode: "GB",
    lookupName: "Nottingham",
  },
  oxfordshire: {
    cardLocation: "Oxfordshire (Oxford forecast)",
    countryCode: "GB",
    lookupName: "Oxford",
  },
  shropshire: {
    cardLocation: "Shropshire (Shrewsbury forecast)",
    countryCode: "GB",
    lookupName: "Shrewsbury",
  },
  somerset: {
    cardLocation: "Somerset (Taunton forecast)",
    countryCode: "GB",
    lookupName: "Taunton",
  },
  staffordshire: {
    cardLocation: "Staffordshire (Stafford forecast)",
    countryCode: "GB",
    lookupName: "Stafford",
  },
  suffolk: {
    cardLocation: "Suffolk (Ipswich forecast)",
    countryCode: "GB",
    lookupName: "Ipswich",
  },
  surrey: {
    cardLocation: "Surrey (Guildford forecast)",
    countryCode: "GB",
    lookupName: "Guildford",
  },
  sussex: {
    cardLocation: "Sussex (Brighton forecast)",
    countryCode: "GB",
    lookupName: "Brighton",
  },
  warwickshire: {
    cardLocation: "Warwickshire (Warwick forecast)",
    countryCode: "GB",
    lookupName: "Warwick",
  },
  "west sussex": {
    cardLocation: "West Sussex (Chichester forecast)",
    countryCode: "GB",
    lookupName: "Chichester",
  },
  wiltshire: {
    cardLocation: "Wiltshire (Salisbury forecast)",
    countryCode: "GB",
    lookupName: "Salisbury",
  },
  worcestershire: {
    cardLocation: "Worcestershire (Worcester forecast)",
    countryCode: "GB",
    lookupName: "Worcester",
  },
};

/**
 * Resolves a strictly public, static verified nearby-town or representative
 * county forecast fallback when Open-Meteo has no direct populated-place entry
 * for a named UK attraction (such as Gibside) or broad UK county/national park
 * (such as Northumberland or Cornwall).
 */
export function resolveVerifiedPublicWeatherFallbackV1(
  rawLocation: string,
  options?: {
    readonly preferredCountryCode?: string;
  },
): VerifiedPublicWeatherFallbackV1 | undefined {
  const parsed = parseWeatherLocationQueryV1(rawLocation);
  const baseNorm = normalizePlaceTokenText(parsed.basePlace).replace(
    /^the\s+/u,
    "",
  );
  if (!baseNorm) return undefined;

  const attraction = VERIFIED_PUBLIC_ATTRACTION_WEATHER_FALLBACKS_V1[baseNorm];
  if (
    attraction &&
    (!parsed.explicitCountryCode ||
      parsed.explicitCountryCode === attraction.countryCode)
  ) {
    return attraction;
  }

  const preferred = normalizeCountryCode(options?.preferredCountryCode);
  const nationOrCrown =
    VERIFIED_UK_NATION_AND_CROWN_WEATHER_FALLBACKS_V1[baseNorm];
  if (
    nationOrCrown &&
    (parsed.explicitCountryCode === nationOrCrown.countryCode ||
      parsed.explicitCountryCode === "GB" ||
      (!parsed.explicitCountryCode &&
        (!preferred ||
          preferred === "GB" ||
          preferred === "JE" ||
          preferred === "GG" ||
          preferred === "IM")))
  ) {
    return nationOrCrown;
  }

  const isUkContext =
    parsed.explicitCountryCode === "GB" ||
    (!parsed.explicitCountryCode && preferred === "GB");
  if (isUkContext) {
    const region = VERIFIED_UK_BROAD_REGION_WEATHER_FALLBACKS_V1[baseNorm];
    if (region) return region;
  }

  return undefined;
}

export interface WeatherHourlySlotV1 {
  readonly icon: WeatherIconKind;
  readonly rainPct: number;
  readonly tempC: number;
  readonly time: string;
  readonly windKmh?: number;
}

export interface WeatherCardPayloadV1 {
  readonly bestWindow?: string;
  readonly dateLabel: string;
  readonly hourly: readonly WeatherHourlySlotV1[];
  readonly location: string;
  readonly schemaVersion?: 1;
  readonly summary: string;
  readonly tempRangeC: string;
  readonly windSummary: string;
}

export function describeWmoWeatherCode(code: number): {
  readonly icon: WeatherIconKind;
  readonly label: string;
} {
  if (code === 0) return { icon: "sun", label: "Clear sky" };
  if (code === 1 || code === 2) {
    return { icon: "partly_cloudy", label: "Partly cloudy" };
  }
  if (code === 3) return { icon: "cloud", label: "Overcast" };
  if (code === 45 || code === 48) return { icon: "fog", label: "Foggy" };
  if (code >= 51 && code <= 57) return { icon: "rain", label: "Light drizzle" };
  if (code >= 61 && code <= 67) return { icon: "rain", label: "Rain" };
  if (code >= 71 && code <= 77) return { icon: "snow", label: "Snow" };
  if (code >= 80 && code <= 82) return { icon: "rain", label: "Rain showers" };
  if (code >= 85 && code <= 86) {
    return { icon: "snow", label: "Snow showers" };
  }
  if (code >= 95 && code <= 99) {
    return { icon: "storm", label: "Thunderstorms" };
  }
  return { icon: "partly_cloudy", label: "Mixed conditions" };
}

/**
 * Prevents contradictory rain icons on dry or near-dry hours (< 20% rain
 * probability), downgrading WMO rain/drizzle/shower codes to a cloud icon.
 */
export function normalizeWeatherIconForRainPct(
  icon: WeatherIconKind,
  rainPct: number,
): WeatherIconKind {
  if (rainPct < LOW_RAIN_PROBABILITY_THRESHOLD_PCT && icon === "rain") {
    return "cloud";
  }
  return icon;
}

/**
 * Formats the daily weather summary headline without contradicting low rain
 * probabilities (e.g. never "Rain · up to 11% rain chance" -> leads with
 * "Mostly dry").
 */
export function formatWeatherCardSummary(
  desc: { readonly icon: WeatherIconKind; readonly label: string },
  maxRainPct: number,
): string {
  const boundedRain = Math.max(0, Math.min(100, Math.round(maxRainPct)));
  const isRainLabel =
    desc.icon === "rain" || /\b(?:rain|drizzle|showers?)\b/iu.test(desc.label);
  if (boundedRain < LOW_RAIN_PROBABILITY_THRESHOLD_PCT && isRainLabel) {
    return boundedRain > 0
      ? `Mostly dry · up to ${boundedRain}% rain chance`
      : "Mostly dry";
  }
  return `${desc.label} · up to ${boundedRain}% rain chance`;
}

/**
 * Rewrites any contradictory leading "Rain"/"Drizzle"/"Showers" summary
 * headline to "Mostly dry" when every hourly slot is below 20% rain chance.
 */
export function normalizeWeatherCardSummaryForRainPct(
  summary: string,
  maxHourlyRainPct: number,
): string {
  const trimmed = summary.trim();
  if (!trimmed || maxHourlyRainPct >= LOW_RAIN_PROBABILITY_THRESHOLD_PCT) {
    return trimmed;
  }
  if (!LEADING_RAIN_SUMMARY_RE.test(trimmed)) {
    return trimmed;
  }
  const mentionedPcts = [...trimmed.matchAll(/(\d{1,3})\s*%/gu)].map((m) =>
    Number.parseInt(m[1]!, 10),
  );
  if (
    mentionedPcts.some(
      (pct) =>
        Number.isFinite(pct) && pct >= LOW_RAIN_PROBABILITY_THRESHOLD_PCT,
    )
  ) {
    return trimmed;
  }
  return trimmed.replace(LEADING_RAIN_SUMMARY_RE, "Mostly dry");
}

function formatDateLabel(
  isoDate: string | undefined,
  dateFormat: "auto" | "dmy" | "iso" | "mdy" = "auto",
): string {
  if (!isoDate) return "Today";
  if (dateFormat === "iso") return isoDate;
  const parsed = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  const locale =
    dateFormat === "dmy" ? "en-GB" : dateFormat === "mdy" ? "en-US" : undefined;
  return parsed.toLocaleDateString(locale, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
    weekday: "short",
  });
}

function resolveWeatherUnitSystem(
  unitSystem: "auto" | "metric" | "uk" | "us" | undefined,
  preferredCountry: string | undefined,
): "metric" | "uk" | "us" {
  if (unitSystem === "uk" || unitSystem === "metric" || unitSystem === "us") {
    return unitSystem;
  }
  const country = preferredCountry?.toUpperCase();
  if (country === "US" || country === "LR" || country === "MM") return "us";
  if (country === "GB") return "uk";
  return "metric";
}

function formatTempForUnits(
  tempC: number,
  units: "metric" | "uk" | "us",
): string {
  return units === "us"
    ? `${Math.round((tempC * 9) / 5 + 32)}°F`
    : `${Math.round(tempC)}°C`;
}

function formatSpeedForUnits(
  kmh: number,
  units: "metric" | "uk" | "us",
): string {
  return units === "uk" || units === "us"
    ? `${Math.round(kmh * 0.621371)} mph`
    : `${Math.round(kmh)} km/h`;
}

function formatHourShort(hhmm: string): string {
  const match = /^(\d{1,2}):\d{2}$/u.exec(hhmm.trim());
  if (!match) return hhmm;
  const hour = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(hour)) return hhmm;
  if (hour === 0) return "12am";
  if (hour < 12) return `${hour}am`;
  if (hour === 12) return "12pm";
  return `${hour - 12}pm`;
}

export function computeBestWeatherWindow(
  dayHourlySlots: readonly {
    readonly hour: number;
    readonly rainPct: number;
  }[],
): string | undefined {
  const daytime = dayHourlySlots.filter((s) => s.hour >= 9 && s.hour <= 16);
  if (daytime.length < 3) return undefined;
  const maxRain = Math.max(...daytime.map((s) => s.rainPct));
  const minRain = Math.min(...daytime.map((s) => s.rainPct));
  if (maxRain <= 20) {
    return "Mostly dry through the day";
  }
  if (minRain >= 60) {
    return "Wet through the day — waterproofs essential";
  }
  let bestStart = daytime[0]!.hour;
  let bestAvg = Number.POSITIVE_INFINITY;
  for (let i = 0; i <= daytime.length - 3; i += 1) {
    const slice = daytime.slice(i, i + 3);
    const avg =
      slice.reduce((sum, entry) => sum + entry.rainPct, 0) / slice.length;
    if (
      avg < bestAvg ||
      (avg === bestAvg && bestStart < 10 && slice[0]!.hour === 10)
    ) {
      bestAvg = avg;
      bestStart = slice[0]!.hour;
    }
  }
  const endHour = Math.min(17, bestStart + 3);
  return `Best window: ${formatHourShort(`${bestStart}:00`)}–${formatHourShort(`${endHour}:00`)}`;
}

function selectHourlySlots(input: {
  readonly currentTime?: string;
  readonly dayIndex: number;
  readonly hourlyCodes: readonly number[];
  readonly hourlyRain: readonly number[];
  readonly hourlyTemps: readonly number[];
  readonly hourlyTimes: readonly string[];
  readonly hourlyWinds?: readonly number[];
  readonly period?: string;
}): readonly WeatherHourlySlotV1[] {
  const {
    currentTime,
    dayIndex,
    hourlyCodes,
    hourlyRain,
    hourlyTemps,
    hourlyTimes,
    hourlyWinds,
    period,
  } = input;
  const total = Math.min(
    hourlyTimes.length,
    hourlyTemps.length,
    hourlyRain.length,
    hourlyCodes.length,
  );
  if (total === 0) return [];

  // Default future days to prime daytime visiting hours (09:00–14:00) instead
  // of midnight–5am when no period was requested.
  let startIndex = dayIndex > 0 ? dayIndex * 24 + 9 : dayIndex * 24;
  const periodLower = (period ?? "").toLowerCase();
  if (periodLower.includes("evening") || periodLower.includes("tonight")) {
    startIndex = dayIndex * 24 + 16;
  } else if (periodLower.includes("afternoon")) {
    startIndex = dayIndex * 24 + 12;
  } else if (periodLower.includes("morning")) {
    startIndex = dayIndex * 24 + 8;
  } else if (dayIndex === 0 && currentTime) {
    const currentPrefix = currentTime.slice(0, 13);
    const idx = hourlyTimes.findIndex((t) => t.startsWith(currentPrefix));
    if (idx >= 0) startIndex = idx;
  }
  startIndex = Math.max(0, Math.min(startIndex, Math.max(0, total - 6)));

  const slots: WeatherHourlySlotV1[] = [];
  for (let offset = 0; offset < 6 && startIndex + offset < total; offset += 1) {
    const idx = startIndex + offset;
    const rawTime = hourlyTimes[idx] ?? "";
    const hhmm = rawTime.includes("T") ? rawTime.slice(11, 16) : rawTime;
    const wmo = describeWmoWeatherCode(Number(hourlyCodes[idx] ?? 0));
    const rainPct = Math.max(
      0,
      Math.min(100, Math.round(Number(hourlyRain[idx] ?? 0))),
    );
    const windVal = hourlyWinds?.[idx];
    slots.push({
      icon: normalizeWeatherIconForRainPct(wmo.icon, rainPct),
      rainPct,
      tempC: Math.round(Number(hourlyTemps[idx] ?? 0)),
      time: hhmm || `${offset}:00`,
      ...(typeof windVal === "number" && Number.isFinite(windVal)
        ? { windKmh: Math.max(0, Math.round(windVal)) }
        : {}),
    });
  }
  return slots;
}

import {
  containsPersonOrSpatialShopClauseV1,
  isBareAmbiguousChainBrandV1,
} from "./everyday-public-prefetch.js";

export interface WeatherRegionalPreferencesInputV1 {
  readonly dateFormat?: "auto" | "dmy" | "iso" | "mdy";
  readonly regionCountry?: string;
  readonly unitSystem?: "auto" | "metric" | "uk" | "us";
}

const WEATHER_WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

/**
 * Turns the asked-for day into an index of the seven-day forecast, counted
 * from the place's own first forecast date rather than this computer's clock.
 */
export function resolveWeatherDayIndexV1(
  day: string,
  firstForecastDate: string | undefined,
): number {
  if (day === "tomorrow") return 1;
  if (day === "day_after") return 2;
  const today = new Date(`${firstForecastDate ?? ""}T00:00:00Z`).getUTCDay();
  if (Number.isNaN(today)) return 0;
  // A weekend already under way starts today.
  if (day === "weekend") return today === 0 ? 0 : 6 - today;
  const wanted = WEATHER_WEEKDAYS.findIndex((name) => name === day);
  return wanted < 0 ? 0 : (wanted - today + 7) % 7;
}

export function buildWeatherTools(options?: {
  readonly fetchImplementation?: typeof fetch;
  readonly regionalPreferences?: WeatherRegionalPreferencesInputV1;
}): readonly TrustedChatToolV1[] {
  const fetchImpl = options?.fetchImplementation ?? fetch;
  const regionalPrefs = options?.regionalPreferences;

  const forecastTool: TrustedChatToolV1 = {
    applicableClassifications: NON_RESTRICTED_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "Fast (<200ms) live weather forecast lookup for any town, city, or postcode via Open-Meteo. Use this ONCE for any weather or day-out question (never open a browser for weather). Teyrin automatically displays the visual Weather Forecast Card from this tool result, so write a warm, practical plain-English summary without hand-typing raw JSON.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          day: {
            description:
              'Which day to focus on: "today", "tomorrow", "day_after", a weekday name such as "saturday" (the next one within 7 days), or "weekend" (defaults to "today"). The result also lists the rest of the week.',
            enum: [
              "today",
              "tomorrow",
              "day_after",
              ...WEATHER_WEEKDAYS,
              "weekend",
            ],
            type: "string",
          },
          location: {
            description:
              'Town, city, or area name (e.g. "Blackpool", "Bristol", "York", "London, UK").',
            type: "string",
          },
          period: {
            description:
              'Optional time of day focus: "morning", "afternoon", "evening", or "tonight".',
            type: "string",
          },
        },
        required: ["location"],
        type: "object",
      },
      name: "weather.forecast",
    },
    deriveResultClassification: (record) => record.classification ?? "public",
    effectClass: "read",
    isEligible: () => true,
    label: "Checking weather forecast…",
    maxResultBytes: WEATHER_MAX_RESULT_BYTES,
    name: "weather.forecast",
    execute: async (
      args: JsonObject,
      signal?: AbortSignal,
    ): Promise<TrustedChatToolResultV1> => {
      const rawLocation =
        typeof args["location"] === "string" ? args["location"].trim() : "";
      if (!rawLocation || rawLocation.length > 120) {
        return {
          classification: "public",
          content:
            "Please provide a valid city or town name for weather.forecast.",
          status: "error",
        };
      }
      if (containsPersonOrSpatialShopClauseV1(rawLocation)) {
        return {
          classification: "public",
          content:
            "Cannot look up weather using a person's name or shop description. Please ask the user which town or branch they mean.",
          status: "error",
        };
      }
      if (isBareAmbiguousChainBrandV1(rawLocation)) {
        return {
          classification: "public",
          content: `"${rawLocation}" has many branches. Please ask the user which town or branch they mean before checking the weather.`,
          status: "error",
        };
      }
      const dayArg =
        typeof args["day"] === "string"
          ? args["day"].trim().toLowerCase()
          : "today";
      const periodArg =
        typeof args["period"] === "string" ? args["period"].trim() : undefined;
      const preferredCountryCode =
        typeof args["preferredCountryCode"] === "string" &&
        args["preferredCountryCode"].trim()
          ? args["preferredCountryCode"].trim()
          : regionalPrefs?.regionCountry &&
              regionalPrefs.regionCountry !== "AUTO" &&
              /^[A-Z]{2}$/iu.test(regionalPrefs.regionCountry)
            ? regionalPrefs.regionCountry.toUpperCase()
            : inferPreferredCountryCodeV1();
      const effectiveUnits = resolveWeatherUnitSystem(
        regionalPrefs?.unitSystem,
        preferredCountryCode,
      );
      const requireExactNameMatch = args["requireExactNameMatch"] === true;
      const rejectForeignOnlyIfUnspecified =
        args["rejectForeignOnlyIfUnspecified"] === true;

      const combinedSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(WEATHER_TIMEOUT_MS)])
        : AbortSignal.timeout(WEATHER_TIMEOUT_MS);

      try {
        const parsedQuery = parseWeatherLocationQueryV1(rawLocation);
        const parsedBaseNorm = normalizePlaceTokenText(
          parsedQuery.basePlace,
        ).replace(/^the\s+/u, "");
        const directNationOrCrownFallback =
          parsedQuery.isStandaloneCountryOrNation &&
          STANDALONE_UK_NATION_AND_CROWN_NAMES.has(parsedBaseNorm)
            ? resolveVerifiedPublicWeatherFallbackV1(rawLocation, {
                ...(preferredCountryCode ? { preferredCountryCode } : {}),
              })
            : undefined;
        const directUkFallback =
          directNationOrCrownFallback ??
          (parsedQuery.explicitCountryCode === "GB" ||
          (!parsedQuery.explicitCountryCode && preferredCountryCode === "GB")
            ? resolveVerifiedPublicWeatherFallbackV1(rawLocation, {
                ...(preferredCountryCode ? { preferredCountryCode } : {}),
              })
            : undefined);

        let place: OpenMeteoGeocodingResultV1 | undefined;
        let cardLocationOverride: string | undefined;

        if (!directUkFallback) {
          const searchName =
            parsedQuery.explicitCountryCode ||
            parsedQuery.explicitAdminHint ||
            parsedQuery.alternateMatches
              ? parsedQuery.basePlace
              : rawLocation;
          const geoUrl = new URL(
            "https://geocoding-api.open-meteo.com/v1/search",
          );
          geoUrl.searchParams.set("name", searchName);
          geoUrl.searchParams.set("count", PLACE_LOOKUP_COUNT);
          geoUrl.searchParams.set("language", "en");
          geoUrl.searchParams.set("format", "json");

          const geoRes = await fetchImpl(geoUrl.toString(), {
            headers: { accept: "application/json" },
            method: "GET",
            signal: combinedSignal,
          });
          if (!geoRes.ok) {
            return {
              classification: "public",
              content: `Weather geocoding failed (HTTP ${geoRes.status}).`,
              status: "error",
            };
          }
          const geoJson = (await geoRes.json()) as {
            readonly results?: readonly OpenMeteoGeocodingResultV1[];
          };
          place = selectOpenMeteoLocationCandidateV1(
            rawLocation,
            geoJson.results ?? [],
            {
              ...(preferredCountryCode ? { preferredCountryCode } : {}),
              rejectForeignOnlyIfUnspecified,
              requireExactNameMatch,
            },
          );
        }
        if (!place) {
          const verifiedFallback =
            directUkFallback ??
            resolveVerifiedPublicWeatherFallbackV1(rawLocation, {
              ...(preferredCountryCode ? { preferredCountryCode } : {}),
            });
          if (verifiedFallback) {
            const fallbackGeoUrl = new URL(
              "https://geocoding-api.open-meteo.com/v1/search",
            );
            fallbackGeoUrl.searchParams.set(
              "name",
              verifiedFallback.lookupName,
            );
            fallbackGeoUrl.searchParams.set("count", PLACE_LOOKUP_COUNT);
            fallbackGeoUrl.searchParams.set("language", "en");
            fallbackGeoUrl.searchParams.set("format", "json");
            const fallbackGeoRes = await fetchImpl(fallbackGeoUrl.toString(), {
              headers: { accept: "application/json" },
              method: "GET",
              signal: combinedSignal,
            });
            if (fallbackGeoRes.ok) {
              const fallbackGeoJson = (await fallbackGeoRes.json()) as {
                readonly results?: readonly OpenMeteoGeocodingResultV1[];
              };
              place =
                selectOpenMeteoLocationCandidateV1(
                  verifiedFallback.lookupName,
                  fallbackGeoJson.results ?? [],
                  {
                    preferredCountryCode: verifiedFallback.countryCode,
                    rejectForeignOnlyIfUnspecified: true,
                    requireExactNameMatch: true,
                  },
                ) ??
                (["JE", "GG", "IM"].includes(verifiedFallback.countryCode)
                  ? selectOpenMeteoLocationCandidateV1(
                      verifiedFallback.lookupName,
                      fallbackGeoJson.results ?? [],
                      {
                        preferredCountryCode: "GB",
                        rejectForeignOnlyIfUnspecified: true,
                        requireExactNameMatch: true,
                      },
                    )
                  : undefined);
              if (place) {
                cardLocationOverride = verifiedFallback.cardLocation;
              }
            }
          }
        }
        // "Lewisham, London": look up the first part, keep matches in the rest.
        const [namedPlace = "", namedArea = ""] = rawLocation
          .split(",")
          .map((part) => part.trim());
        const areaNorm = normalizePlaceTokenText(namedArea);
        if (!place && namedPlace && areaNorm) {
          const partUrl = new URL(
            "https://geocoding-api.open-meteo.com/v1/search",
          );
          partUrl.searchParams.set("name", namedPlace);
          partUrl.searchParams.set("count", PLACE_LOOKUP_COUNT);
          partUrl.searchParams.set("language", "en");
          partUrl.searchParams.set("format", "json");
          const partRes = await fetchImpl(partUrl.toString(), {
            headers: { accept: "application/json" },
            method: "GET",
            signal: combinedSignal,
          });
          if (partRes.ok) {
            const partJson = (await partRes.json()) as {
              readonly results?: readonly OpenMeteoGeocodingResultV1[];
            };
            place = selectOpenMeteoLocationCandidateV1(
              namedPlace,
              (partJson.results ?? []).filter((candidate) =>
                [candidate.admin1, candidate.admin2, candidate.country].some(
                  (area) =>
                    ` ${normalizePlaceTokenText(area ?? "")} `.includes(
                      ` ${areaNorm} `,
                    ),
                ),
              ),
              {
                ...(preferredCountryCode ? { preferredCountryCode } : {}),
                requireExactNameMatch: true,
              },
            );
          }
        }
        if (!place) {
          return {
            classification: "public",
            content: `Could not find a location matching "${rawLocation}".`,
            status: "error",
          };
        }

        const forecastUrl = new URL("https://api.open-meteo.com/v1/forecast");
        forecastUrl.searchParams.set("latitude", String(place.latitude));
        forecastUrl.searchParams.set("longitude", String(place.longitude));
        forecastUrl.searchParams.set(
          "current",
          "temperature_2m,apparent_temperature,wind_speed_10m,weather_code",
        );
        forecastUrl.searchParams.set(
          "hourly",
          "temperature_2m,apparent_temperature,precipitation_probability,weather_code,wind_speed_10m",
        );
        forecastUrl.searchParams.set(
          "daily",
          "temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code,wind_speed_10m_max",
        );
        forecastUrl.searchParams.set("timezone", "auto");
        forecastUrl.searchParams.set("forecast_days", "7");

        const forecastRes = await fetchImpl(forecastUrl.toString(), {
          headers: { accept: "application/json" },
          method: "GET",
          signal: combinedSignal,
        });
        if (!forecastRes.ok) {
          return {
            classification: "public",
            content: `Weather forecast lookup failed (HTTP ${forecastRes.status}).`,
            status: "error",
          };
        }

        const data = (await forecastRes.json()) as {
          readonly current?: {
            readonly apparent_temperature?: number;
            readonly temperature_2m?: number;
            readonly time?: string;
            readonly weather_code?: number;
            readonly wind_speed_10m?: number;
          };
          readonly daily?: {
            readonly precipitation_probability_max?: readonly number[];
            readonly temperature_2m_max?: readonly number[];
            readonly temperature_2m_min?: readonly number[];
            readonly time?: readonly string[];
            readonly weather_code?: readonly number[];
            readonly wind_speed_10m_max?: readonly number[];
          };
          readonly hourly?: {
            readonly apparent_temperature?: readonly number[];
            readonly precipitation_probability?: readonly number[];
            readonly temperature_2m?: readonly number[];
            readonly time?: readonly string[];
            readonly weather_code?: readonly number[];
            readonly wind_speed_10m?: readonly number[];
          };
        };

        const locationLabel =
          cardLocationOverride ??
          [place.name, place.admin1, place.country]
            .filter(
              (part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx,
            )
            .slice(0, 2)
            .join(", ");

        const dayIndex = resolveWeatherDayIndexV1(
          dayArg,
          data.daily?.time?.[0],
        );
        if (
          dayIndex > 2 &&
          data.daily?.temperature_2m_max?.[dayIndex] == null
        ) {
          return {
            classification: "public",
            content: `No forecast is available for ${dayArg} yet.`,
            status: "error",
          };
        }
        const dailyMin = Math.round(
          Number(
            data.daily?.temperature_2m_min?.[dayIndex] ??
              data.current?.temperature_2m ??
              0,
          ),
        );
        const dailyMax = Math.round(
          Number(
            data.daily?.temperature_2m_max?.[dayIndex] ??
              data.current?.temperature_2m ??
              0,
          ),
        );
        const dailyCode = Number(
          data.daily?.weather_code?.[dayIndex] ??
            data.current?.weather_code ??
            0,
        );
        const rawDailyMaxRain =
          data.daily?.precipitation_probability_max?.[dayIndex];
        const currentTemp = Math.round(
          Number(data.current?.temperature_2m ?? dailyMax),
        );
        const currentFeelsLike = Math.round(
          Number(data.current?.apparent_temperature ?? currentTemp),
        );
        const currentWindKmh = Math.round(
          Number(data.current?.wind_speed_10m ?? 0),
        );
        const weatherDesc = describeWmoWeatherCode(dailyCode);
        const dateLabel =
          dayIndex === 0
            ? `Today · ${formatDateLabel(data.daily?.time?.[0], regionalPrefs?.dateFormat)}`
            : dayIndex === 1
              ? `Tomorrow · ${formatDateLabel(data.daily?.time?.[1], regionalPrefs?.dateFormat)}`
              : formatDateLabel(
                  data.daily?.time?.[dayIndex],
                  regionalPrefs?.dateFormat,
                );

        const hourlyTimes = data.hourly?.time ?? [];
        const hourlyRain = data.hourly?.precipitation_probability ?? [];
        const hourlyWinds = data.hourly?.wind_speed_10m ?? [];
        const hourlyFeels = data.hourly?.apparent_temperature ?? [];

        const hourly = selectHourlySlots({
          ...(data.current?.time ? { currentTime: data.current.time } : {}),
          dayIndex,
          hourlyCodes: data.hourly?.weather_code ?? [],
          hourlyRain,
          hourlyTemps: data.hourly?.temperature_2m ?? [],
          hourlyTimes,
          hourlyWinds,
          ...(periodArg ? { period: periodArg } : {}),
        });

        // Compute daytime wind, feels-like, and best window strictly from the
        // target day's hourly forecast so tomorrow never mixes in today's wind.
        const dayStart = dayIndex * 24;
        const daySlotsForWindow: { hour: number; rainPct: number }[] = [];
        const dayWinds: number[] = [];
        const dayFeels: number[] = [];
        for (let h = 0; h < 24; h += 1) {
          const idx = dayStart + h;
          if (idx >= hourlyTimes.length) break;
          const rainVal = Number(hourlyRain[idx] ?? 0);
          daySlotsForWindow.push({
            hour: h,
            rainPct: Math.max(0, Math.min(100, Math.round(rainVal))),
          });
          if (h >= 9 && h <= 17) {
            const w = hourlyWinds[idx];
            if (typeof w === "number" && Number.isFinite(w)) {
              dayWinds.push(Math.round(w));
            }
            const f = hourlyFeels[idx];
            if (typeof f === "number" && Number.isFinite(f)) {
              dayFeels.push(Math.round(f));
            }
          }
        }
        const bestWindow = computeBestWeatherWindow(daySlotsForWindow);
        // The hours people are up and about: rain at 3am is no reason to say
        // "86%" above a dry-looking day.
        const wakingFrom =
          dayIndex === 0 && data.current?.time
            ? Math.min(21, Number(data.current.time.slice(11, 13)) || 0)
            : 7;
        const wakingSlots = daySlotsForWindow.filter(
          (slot) => slot.hour >= wakingFrom && slot.hour <= 21,
        );
        const wettest = wakingSlots.reduce<
          (typeof wakingSlots)[number] | undefined
        >(
          (most, slot) => (!most || slot.rainPct > most.rainPct ? slot : most),
          undefined,
        );
        const dailyMaxRain = wettest
          ? wettest.rainPct
          : typeof rawDailyMaxRain === "number" &&
              Number.isFinite(rawDailyMaxRain)
            ? Math.max(0, Math.min(100, Math.round(rawDailyMaxRain)))
            : daySlotsForWindow.length > 0
              ? Math.max(...daySlotsForWindow.map((slot) => slot.rainPct))
              : 0;

        // Say when, if the wettest hour is not among the hours shown.
        const wettestTime =
          wettest &&
          wettest.rainPct >= LOW_RAIN_PROBABILITY_THRESHOLD_PCT &&
          wettest.rainPct > Math.max(0, ...hourly.map((slot) => slot.rainPct))
            ? ` around ${formatHourShort(`${String(wettest.hour).padStart(2, "0")}:00`)}`
            : "";

        const formatNumericTempRange = (
          minVal: number,
          maxVal: number,
          unit: string,
        ): string => {
          if (minVal === maxVal) return `${minVal}${unit}`;
          return maxVal < 0
            ? `${minVal} to ${maxVal}${unit}`
            : `${minVal}–${maxVal}${unit}`;
        };
        const formatFormattedTempRange = (
          minText: string,
          maxText: string,
        ): string => {
          if (minText === maxText) return minText;
          return maxText.trimStart().startsWith("-")
            ? `${minText} to ${maxText}`
            : `${minText}–${maxText}`;
        };

        let windSummary: string;
        if (dayIndex === 0) {
          windSummary = `Wind ${currentWindKmh} km/h · feels like ${currentFeelsLike}°C`;
        } else {
          const maxWind =
            dayWinds.length > 0
              ? Math.max(...dayWinds)
              : Math.round(
                  Number(data.daily?.wind_speed_10m_max?.[dayIndex] ?? 0),
                );
          const minWind = dayWinds.length > 0 ? Math.min(...dayWinds) : maxWind;
          const windPart =
            maxWind > 0
              ? minWind !== maxWind
                ? `Wind ${minWind}–${maxWind} km/h`
                : `Wind ~${maxWind} km/h`
              : "Light wind";
          const feelsMin = dayFeels.length > 0 ? Math.min(...dayFeels) : 0;
          const feelsMax = dayFeels.length > 0 ? Math.max(...dayFeels) : 0;
          const feelsPart =
            dayFeels.length > 0
              ? ` · feels like ${formatNumericTempRange(feelsMin, feelsMax, "°C")}`
              : "";
          windSummary = `${windPart}${feelsPart}`;
        }

        const card: WeatherCardPayloadV1 = {
          ...(bestWindow ? { bestWindow } : {}),
          dateLabel,
          hourly,
          location: locationLabel || rawLocation,
          schemaVersion: 1,
          summary: `${formatWeatherCardSummary(weatherDesc, dailyMaxRain)}${wettestTime}`,
          tempRangeC: formatNumericTempRange(dailyMin, dailyMax, "°C"),
          windSummary,
        };

        const hourlySummaryLine = hourly
          .map(
            (slot) =>
              `${formatHourShort(slot.time)}: ${formatTempForUnits(slot.tempC, effectiveUnits)} (${slot.rainPct}% rain)`,
          )
          .join(", ");
        const textWindSummary = (() => {
          if (dayIndex === 0) {
            return `Wind ${formatSpeedForUnits(currentWindKmh, effectiveUnits)} · feels like ${formatTempForUnits(currentFeelsLike, effectiveUnits)}`;
          }
          const maxWind =
            dayWinds.length > 0
              ? Math.max(...dayWinds)
              : Math.round(
                  Number(data.daily?.wind_speed_10m_max?.[dayIndex] ?? 0),
                );
          const minWind = dayWinds.length > 0 ? Math.min(...dayWinds) : maxWind;
          const speedText =
            effectiveUnits === "uk" || effectiveUnits === "us"
              ? minWind !== maxWind
                ? `Wind ${Math.round(minWind * 0.621371)}–${Math.round(maxWind * 0.621371)} mph`
                : `Wind ~${Math.round(maxWind * 0.621371)} mph`
              : minWind !== maxWind
                ? `Wind ${minWind}–${maxWind} km/h`
                : `Wind ~${maxWind} km/h`;
          const feelsMinText =
            dayFeels.length > 0
              ? formatTempForUnits(Math.min(...dayFeels), effectiveUnits)
              : "";
          const feelsMaxText =
            dayFeels.length > 0
              ? formatTempForUnits(Math.max(...dayFeels), effectiveUnits)
              : "";
          const feelsText =
            dayFeels.length > 0
              ? ` · feels like ${formatFormattedTempRange(feelsMinText, feelsMaxText)}`
              : "";
          return `${maxWind > 0 ? speedText : "Light wind"}${feelsText}`;
        })();
        const textTempRange = formatFormattedTempRange(
          formatTempForUnits(dailyMin, effectiveUnits),
          formatTempForUnits(dailyMax, effectiveUnits),
        );
        const conditionsLine =
          dayIndex === 0
            ? `Current: ${formatTempForUnits(currentTemp, effectiveUnits)} (feels like ${formatTempForUnits(currentFeelsLike, effectiveUnits)}), wind ${formatSpeedForUnits(currentWindKmh, effectiveUnits)}.`
            : `Daytime conditions: ${textWindSummary}.`;

        const weekDates = data.daily?.time ?? [];
        const weekLines =
          weekDates.length > 3
            ? weekDates.flatMap((date, index) => {
                const min = data.daily?.temperature_2m_min?.[index];
                const max = data.daily?.temperature_2m_max?.[index];
                if (typeof min !== "number" || typeof max !== "number") {
                  return [];
                }
                const sky = describeWmoWeatherCode(
                  Number(data.daily?.weather_code?.[index] ?? 0),
                );
                const rain = Math.round(
                  Number(
                    data.daily?.precipitation_probability_max?.[index] ?? 0,
                  ),
                );
                return [
                  `- ${formatDateLabel(date, regionalPrefs?.dateFormat)}: ${formatFormattedTempRange(formatTempForUnits(Math.round(min), effectiveUnits), formatTempForUnits(Math.round(max), effectiveUnits))}, ${formatWeatherCardSummary(sky, rain)}`,
                ];
              })
            : [];

        const content = [
          `Live weather for ${card.location} (${card.dateLabel}):`,
          conditionsLine,
          `Day range: ${textTempRange}, ${card.summary}.`,
          ...(hourlySummaryLine ? [`Hourly: ${hourlySummaryLine}.`] : []),
          ...(bestWindow ? [bestWindow] : []),
          ...(weekLines.length > 0
            ? [
                dayArg === "weekend"
                  ? "Day by day (cover each remaining day of this weekend):"
                  : "Day by day (use only if asked):",
                ...weekLines,
              ]
            : []),
          "",
          "Teyrin renders the visual Weather Forecast Card automatically from this block:",
          "```teyrin-weather",
          JSON.stringify(card),
          "```",
        ].join("\n");

        return {
          classification: "public",
          content,
          status: "success",
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Weather lookup failed.";
        return {
          classification: "public",
          content: `Weather lookup failed: ${message}`,
          status: "error",
        };
      }
    },
  };

  return [forecastTool];
}
