import { setTimeout as delay } from "node:timers/promises";

import {
  isAllowedGalleryImageUrl,
  validateMapCardPayload,
  type MapCardPlaceV1,
  type ValidatedRichCardV1,
} from "./rich-answer-cards.js";
import { withPlacesServiceV1 } from "./places-service.js";
import type { TownSubjectV1 } from "./town-subject.js";
import {
  isWikipediaPausedV1,
  noteWikipediaResponseV1,
} from "./wikipedia-pause.js";

const USER_AGENT = "TeyrinDesktop/1.0 (https://teyrin.app)";
const LOOKUP_TIMEOUT_MS = 6_000;
const RETRY_AFTER_MS = 400;
const DETAILS_TIMEOUT_MS = 1_200;
const SEARCH_RADIUS_METRES = 10_000;
const SEARCH_LIMIT = 500;
const MAX_PINS = 10;

const SETTLEMENT_DESCRIPTION =
  /\b(?:city|town|village|capital|resort|island|borough|suburb|settlement|municipality|commune|parish|district|port|area)\b/iu;
const SETTLEMENT_TYPE = /^(?:city|adm)/u;
/** Scripts that put no spaces between words, and need fewer letters. */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const NOT_A_VISITABLE_TITLE =
  /^(?:\d{4}\b|battle|bombing|death|demographics|geography|history|list|murder|siege|timeline|transport)\b/iu;

export interface NearbyPlacesV1 {
  readonly language: string;
  readonly places: readonly {
    readonly lat: number;
    readonly lon: number;
    readonly title: string;
  }[];
  readonly town: string;
}

const knownTowns = new Map<string, NearbyPlacesV1>();
const MAX_KNOWN_TOWNS = 20;

export function resetPlaceMapStateForTestsV1(): void {
  knownTowns.clear();
}

async function askWikipedia(
  language: string,
  parameters: Readonly<Record<string, string>>,
  fetchImplementation: typeof fetch,
  signal: AbortSignal,
): Promise<unknown> {
  if (isWikipediaPausedV1()) return undefined;
  const url = new URL(`https://${language}.wikipedia.org/w/api.php`);
  for (const [key, value] of Object.entries({
    action: "query",
    format: "json",
    formatversion: "2",
    ...parameters,
  })) {
    url.searchParams.set(key, value);
  }
  for (let attempt = 1; ; attempt += 1) {
    const response = await withPlacesServiceV1(fetchImplementation)(url, {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      method: "GET",
      signal,
    });
    noteWikipediaResponseV1(response);
    if (!response.ok) return undefined;
    const body = (await response.json()) as {
      readonly error?: unknown;
      readonly query?: unknown;
    };
    // Its search is often too busy for a moment, and says so with a 200.
    if (!body.error || attempt === 3) return body.query;
    await delay(attempt * RETRY_AFTER_MS, undefined, { signal });
  }
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function isCoordinate(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Math.abs(lat) <= 85 &&
    Math.abs(lon) <= 180
  );
}

/** Long enough to be the same name with a different ending. */
function isSameName(title: string, town: string): boolean {
  if (title.startsWith(town)) return true;
  let shared = 0;
  while (shared < town.length && title[shared] === town[shared]) shared += 1;
  // "Казани" is how a sentence writes "Казань".
  return shared >= 4 && shared >= town.length - 2 && title.length <= shared + 3;
}

/**
 * The towns that a name could mean, likeliest first. Sends the town's name,
 * and nothing else from the chat.
 */
export async function findSettlementsV1(
  subject: TownSubjectV1,
  options?: LookupOptions,
): Promise<readonly string[]> {
  const { language, region, town } = subject;
  const search = async (words: string) => {
    const found = (await askWikipedia(
      language,
      {
        coprop: "type",
        generator: "search",
        gsrlimit: "6",
        gsrsearch: words,
        prop: "coordinates|description",
      },
      options?.fetchImplementation ?? fetch,
      withTimeout(options?.signal, LOOKUP_TIMEOUT_MS),
    )) as
      | {
          readonly pages?: readonly {
            readonly coordinates?: readonly { readonly type?: string | null }[];
            readonly description?: string;
            readonly index?: number;
            readonly title?: string;
          }[];
        }
      | undefined;
    const wanted = town.toLowerCase();
    return [...(found?.pages ?? [])]
      .sort((a, b) => (a.index ?? 99) - (b.index ?? 99))
      .flatMap((page) => {
        const title = page.title?.toLowerCase() ?? "";
        if (!page.title || !isSameName(title, wanted)) return [];
        // Every Wikipedia marks its towns alike. An exact title is enough when
        // a busy reply leaves that out.
        const isTown =
          SETTLEMENT_TYPE.test(page.coordinates?.[0]?.type ?? "") ||
          SETTLEMENT_DESCRIPTION.test(page.description ?? "") ||
          (title === wanted &&
            (Boolean(page.coordinates) || !page.description));
        return isTown ? [page.title] : [];
      });
  };
  try {
    const exact = region ? await search(`${town}, ${region}`) : [];
    return exact.length > 0 ? exact : await search(town);
  } catch {
    return [];
  }
}

export interface LookupOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly signal?: AbortSignal;
}

/** The well-known places within reach of one town. */
export async function fetchNearbyPlacesV1(
  settlement: string,
  language: string,
  town: string,
  options?: LookupOptions,
): Promise<NearbyPlacesV1 | undefined> {
  const knownKey = `${language}:${settlement}`;
  const known = knownTowns.get(knownKey);
  if (known) return known;
  const fetchImplementation = options?.fetchImplementation ?? fetch;
  const signal = withTimeout(options?.signal, LOOKUP_TIMEOUT_MS);
  try {
    const nearest = (await askWikipedia(
      language,
      {
        gslimit: String(SEARCH_LIMIT),
        gspage: settlement,
        gsradius: String(SEARCH_RADIUS_METRES),
        list: "geosearch",
      },
      fetchImplementation,
      signal,
    )) as
      | {
          readonly geosearch?: readonly {
            readonly lat?: number;
            readonly lon?: number;
            readonly title?: string;
          }[];
        }
      | undefined;
    const places = (nearest?.geosearch ?? []).flatMap((entry) =>
      entry.title && isCoordinate(entry.lat, entry.lon)
        ? [{ lat: entry.lat!, lon: entry.lon!, title: entry.title }]
        : [],
    );
    if (places.length >= SEARCH_LIMIT) {
      // A city centre uses up the whole list, so add the best-known places
      // further out. Without them the nearest ones still make a map.
      const best = (await askWikipedia(
        language,
        {
          colimit: String(SEARCH_LIMIT),
          generator: "search",
          gsrlimit: String(SEARCH_LIMIT),
          gsrsearch: `neartitle:"${SEARCH_RADIUS_METRES / 1_000}km,${settlement}"`,
          prop: "coordinates",
        },
        fetchImplementation,
        signal,
      ).catch(() => undefined)) as
        | {
            readonly pages?: readonly {
              readonly coordinates?: readonly {
                readonly lat?: number;
                readonly lon?: number;
              }[];
              readonly title?: string;
            }[];
          }
        | undefined;
      const titles = new Set(places.map((place) => place.title));
      for (const page of best?.pages ?? []) {
        const point = page.coordinates?.[0];
        if (
          !page.title ||
          titles.has(page.title) ||
          !isCoordinate(point?.lat, point?.lon)
        ) {
          continue;
        }
        titles.add(page.title);
        places.push({ lat: point!.lat!, lon: point!.lon!, title: page.title });
      }
    }
    if (places.length === 0) return undefined;
    const result = { language, places, town };
    if (knownTowns.size >= MAX_KNOWN_TOWNS) {
      const oldest = knownTowns.keys().next().value;
      if (oldest) knownTowns.delete(oldest);
    }
    knownTowns.set(knownKey, result);
    return result;
  } catch {
    return undefined;
  }
}

function escapeForPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The nearby places the answer really names, in the order it names them. */
export function matchPlacesInAnswerV1(
  answer: string,
  nearby: NearbyPlacesV1,
): readonly NearbyPlacesV1["places"][number][] {
  const town = nearby.town.toLowerCase();
  let text = answer
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/\]\([^)]*\)/gu, "] ")
    .replace(/\[\[[^\]]*\]\]/gu, " ")
    .replace(/[’]/gu, "'");
  const candidates = nearby.places
    .flatMap((place) => {
      const name = place.title
        .replace(/[’]/gu, "'")
        .replace(/\s*\([^)]*\)\s*$/u, "")
        .replace(/,.*$/u, "")
        .trim();
      const lower = name.toLowerCase();
      if (
        name.length < (UNSPACED_SCRIPT.test(name) ? 3 : 5) ||
        lower === town ||
        NOT_A_VISITABLE_TITLE.test(name)
      ) {
        return [];
      }
      const names = [name];
      // "Hexham Old Gaol" is usually written "the Old Gaol" in the answer.
      const rest = lower.startsWith(`${town} `)
        ? name.slice(town.length + 1).trim()
        : "";
      if (rest.split(" ").length >= 2) names.push(rest);
      return names.map((label) => ({ label, place }));
    })
    // Longest first, so "Hexham Abbey" is never also counted as a shorter name.
    .sort((a, b) => b.label.length - a.label.length);
  const matched = new Map<
    string,
    { readonly at: number; readonly place: NearbyPlacesV1["places"][number] }
  >();
  for (const { label, place } of candidates) {
    const word = escapeForPattern(label);
    const pattern = new RegExp(
      UNSPACED_SCRIPT.test(label)
        ? word
        : // Korean and Turkish join their endings on: "경복궁은", "Kulesi'ne".
          `(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}]${/\p{Script=Hangul}/u.test(label) ? "{3,}" : ""})`,
      // A one-word name must be written as a name, not as an ordinary word.
      label.includes(" ") ? "giu" : "gu",
    );
    const at = text.search(pattern);
    if (at < 0) continue;
    text = text.replace(pattern, (hit) => " ".repeat(hit.length));
    if (!matched.has(place.title)) matched.set(place.title, { at, place });
  }
  return [...matched.values()]
    .sort((a, b) => a.at - b.at)
    .slice(0, MAX_PINS)
    .map(({ place }) => place);
}

/** One confirmed place is enough for a useful map and directions. */
export async function buildPlaceMapCardV1(
  answer: string,
  nearby: NearbyPlacesV1,
  options?: {
    readonly fetchImplementation?: typeof fetch;
    readonly signal?: AbortSignal;
  },
): Promise<ValidatedRichCardV1 | undefined> {
  const matched = matchPlacesInAnswerV1(answer, nearby);
  if (matched.length === 0) return undefined;
  const details = new Map<
    string,
    { readonly description?: string; readonly imageUrl?: string }
  >();
  try {
    const query = (await askWikipedia(
      nearby.language,
      {
        pilimit: "20",
        pithumbsize: "320",
        prop: "pageimages|description",
        titles: matched.map((place) => place.title).join("|"),
      },
      options?.fetchImplementation ?? fetch,
      withTimeout(options?.signal, DETAILS_TIMEOUT_MS),
    )) as
      | {
          readonly pages?: readonly {
            readonly description?: string;
            readonly thumbnail?: { readonly source?: string };
            readonly title?: string;
          }[];
        }
      | undefined;
    for (const page of query?.pages ?? []) {
      if (!page.title) continue;
      const imageUrl = page.thumbnail?.source;
      details.set(page.title, {
        ...(page.description ? { description: page.description } : {}),
        ...(isAllowedGalleryImageUrl(imageUrl) ? { imageUrl } : {}),
      });
    }
  } catch {
    // The pins alone are still useful.
  }
  const places: MapCardPlaceV1[] = matched.map((place) => ({
    ...details.get(place.title),
    lat: place.lat,
    lon: place.lon,
    name: place.title.replace(/\s*\([^)]*\)\s*$/u, ""),
    url: `https://${nearby.language}.wikipedia.org/wiki/${encodeURIComponent(place.title.replace(/\s+/gu, "_"))}`,
  }));
  const payload = validateMapCardPayload({
    places,
    title: `Places in this answer · ${nearby.town}`,
  });
  if (!payload) return undefined;
  return {
    blockText: `\`\`\`teyrin-map\n${JSON.stringify(payload)}\n\`\`\``,
    dedupeKey: `map:${nearby.town.toLowerCase()}`,
    kind: "teyrin-map",
    payload,
  };
}

/**
 * The map for an answer. Many towns share a name, so when the answer's places
 * are nowhere near the likeliest one, the next is tried.
 */
export async function mapForAnswerV1(
  answer: string,
  subject: TownSubjectV1,
  settlements: readonly string[],
  first: NearbyPlacesV1 | undefined,
  options?: LookupOptions,
): Promise<ValidatedRichCardV1 | undefined> {
  for (const [index, settlement] of settlements.slice(0, 3).entries()) {
    const nearby =
      index === 0
        ? first
        : await fetchNearbyPlacesV1(
            settlement,
            subject.language,
            subject.town,
            options,
          );
    const card = nearby
      ? await buildPlaceMapCardV1(answer, nearby, options)
      : undefined;
    if (card) return card;
  }
  return undefined;
}
