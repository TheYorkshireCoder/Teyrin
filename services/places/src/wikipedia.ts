/**
 * The few kinds of question the Teyrin apps ask Wikipedia about places. A
 * question that is not one of these is refused, so this cannot be used to
 * reach anything else.
 */
const NUMBER = /^\d{1,5}$/u;
const TEXT_LIMIT = 1_600;
const oneOf =
  (...allowed: readonly string[]) =>
  (value: string) =>
    allowed.includes(value);
const anyOf =
  (...allowed: readonly string[]) =>
  (value: string) =>
    value.split("|").every((part) => allowed.includes(part));
const number = (value: string) => NUMBER.test(value);
const text = (value: string) =>
  value.trim().length > 0 && value.length <= TEXT_LIMIT;

const PARAMETERS: Readonly<Record<string, (value: string) => boolean>> = {
  action: oneOf("query"),
  colimit: number,
  coprop: anyOf("country", "region", "type"),
  format: oneOf("json"),
  formatversion: oneOf("2"),
  generator: oneOf("search"),
  gslimit: number,
  gspage: text,
  gsradius: number,
  gsrlimit: number,
  gsrsearch: text,
  iiprop: anyOf("extmetadata", "mime", "size", "url"),
  iiurlwidth: number,
  imlimit: number,
  inprop: oneOf("url"),
  list: oneOf("geosearch", "search"),
  pilimit: number,
  pithumbsize: number,
  prop: anyOf(
    "coordinates",
    "description",
    "imageinfo",
    "images",
    "info",
    "pageimages",
  ),
  redirects: oneOf("1"),
  srlimit: number,
  srsearch: text,
  titles: text,
};

export function isWikipediaLanguage(value: string): boolean {
  return /^[a-z]{2,3}$/u.test(value);
}

/** The same question always reads the same, so one saved answer serves all. */
export function readQuestion(
  search: URLSearchParams,
): URLSearchParams | undefined {
  const pairs = [...search];
  if (
    search.get("action") !== "query" ||
    search.get("format") !== "json" ||
    new Set(pairs.map(([key]) => key)).size !== pairs.length ||
    !pairs.every(
      ([key, value]) =>
        Object.hasOwn(PARAMETERS, key) && PARAMETERS[key]!(value),
    )
  ) {
    return undefined;
  }
  return new URLSearchParams(
    pairs
      .map(([key, value]): [string, string] => [
        key,
        value.normalize("NFC").replace(/\s+/gu, " ").trim(),
      ])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}
