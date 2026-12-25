/*
 * What changes from country to country in ordinary paperwork. Anything not
 * listed falls back to the usual answer: A4 paper, and no guess at a currency.
 */

const EURO =
  "AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK AD MC ME SM VA XK";

const CURRENCIES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(EURO.split(" ").map((code) => [code, "EUR"])),
  AE: "AED",
  AR: "ARS",
  AU: "AUD",
  BD: "BDT",
  BH: "BHD",
  BR: "BRL",
  CA: "CAD",
  CH: "CHF",
  CL: "CLP",
  CN: "CNY",
  CO: "COP",
  CZ: "CZK",
  DK: "DKK",
  EG: "EGP",
  GB: "GBP",
  GH: "GHS",
  HK: "HKD",
  HU: "HUF",
  ID: "IDR",
  IL: "ILS",
  IN: "INR",
  IS: "ISK",
  JO: "JOD",
  JP: "JPY",
  KE: "KES",
  KR: "KRW",
  KW: "KWD",
  LK: "LKR",
  MA: "MAD",
  MX: "MXN",
  MY: "MYR",
  NG: "NGN",
  NO: "NOK",
  NZ: "NZD",
  OM: "OMR",
  PE: "PEN",
  PH: "PHP",
  PK: "PKR",
  PL: "PLN",
  QA: "QAR",
  RO: "RON",
  SA: "SAR",
  SE: "SEK",
  SG: "SGD",
  TH: "THB",
  TN: "TND",
  TR: "TRY",
  TW: "TWD",
  UA: "UAH",
  US: "USD",
  VN: "VND",
  ZA: "ZAR",
};

/** Places that print on Letter paper, and Tabloid for large sheets. */
const LETTER = new Set("US CA MX PH CL CO VE GT CR PA SV NI PR DO".split(" "));

export type PaperV1 = "A4" | "Letter";

/** The country part of a locale or region code: "GB" from en-GB or GB-SCT. */
export function countryOf(code: string | undefined): string | undefined {
  const part = code
    ?.split(/[-_]/u)
    .find(
      (one, index) =>
        /^[A-Z]{2}$/u.test(one) || (index > 0 && /^[a-z]{2}$/u.test(one)),
    );
  return part?.toUpperCase() === "UK" ? "GB" : part?.toUpperCase();
}

export function currencyOf(country: string | undefined): string | undefined {
  return country ? CURRENCIES[country] : undefined;
}

export function paperOf(country: string | undefined): PaperV1 {
  return country && LETTER.has(country) ? "Letter" : "A4";
}

/** How many decimals a currency has: 2 for euros, 0 for yen, 3 for dinars. */
export function currencyDecimals(currency: string): number {
  return (
    new Intl.NumberFormat("en", {
      currency,
      style: "currency",
    }).resolvedOptions().maximumFractionDigits ?? 2
  );
}

export function isCurrency(value: string): boolean {
  return (
    /^[A-Z]{3}$/u.test(value) &&
    (Intl.supportedValuesOf("currency").includes(value) ||
      Object.values(CURRENCIES).includes(value))
  );
}

/** The sign people write, such as £, or the code where there is none. */
export function currencySymbol(currency: string): string {
  return (
    new Intl.NumberFormat("en", {
      currency,
      currencyDisplay: "narrowSymbol",
      style: "currency",
    })
      .formatToParts(0)
      .find((part) => part.type === "currency")?.value ?? currency
  );
}

/** How figures are written in a document's language, in everyday digits. */
export function numberLocale(language: string | undefined): string {
  if (!language || /^en$/iu.test(language)) return "en-GB";
  try {
    return new Intl.NumberFormat(`${language}-u-nu-latn`).resolvedOptions()
      .locale;
  } catch {
    return "en-GB";
  }
}

/** Puts a currency sign on the side of the figure its readers expect. */
export function withSign(
  figure: string,
  sign: string,
  language: string | undefined,
): string {
  if (!language || /^en\b/iu.test(language)) return `${sign}${figure}`;
  const parts = new Intl.NumberFormat(numberLocale(language), {
    currency: "EUR",
    style: "currency",
  }).formatToParts(1);
  return parts.findIndex((part) => part.type === "currency") >
    parts.findIndex((part) => part.type === "integer")
    ? `${figure}\u00a0${sign}`
    : `${sign}${figure}`;
}

const RIGHT_TO_LEFT = new Set("ar dv fa he ps sd ug ur yi".split(" "));
export const isRightToLeft = (language: string | undefined): boolean =>
  RIGHT_TO_LEFT.has(language?.split("-")[0]?.toLowerCase() ?? "");

const CONTENTS: Readonly<Record<string, string>> = {
  ar: "المحتويات",
  cs: "Obsah",
  da: "Indhold",
  de: "Inhalt",
  el: "Περιεχόμενα",
  es: "Índice",
  fa: "فهرست",
  fi: "Sisällys",
  fr: "Sommaire",
  he: "תוכן",
  hi: "विषय-सूची",
  hu: "Tartalom",
  id: "Daftar isi",
  it: "Indice",
  ja: "目次",
  ko: "목차",
  nb: "Innhold",
  nl: "Inhoud",
  no: "Innhold",
  pl: "Spis treści",
  pt: "Índice",
  ro: "Cuprins",
  ru: "Содержание",
  sv: "Innehåll",
  th: "สารบัญ",
  tr: "İçindekiler",
  uk: "Зміст",
  ur: "فہرست",
  vi: "Mục lục",
  zh: "目录",
};

/** The few words a document prints for itself, in its own language. */
export function documentWords(
  language: string | undefined,
  country?: string,
): {
  readonly contents: string;
  /** Undefined where only the value should be printed. */
  readonly cover?: {
    readonly author: string;
    readonly classification: string;
    readonly date: string;
    readonly organization: string;
    readonly version: string;
  };
  readonly page: readonly [before: string, between: string];
} {
  const spoken = language?.split("-")[0]?.toLowerCase() ?? "en";
  if (spoken !== "en")
    return { contents: CONTENTS[spoken] ?? "Contents", page: ["", " / "] };
  const american =
    /-US\b/iu.test(language ?? "") || ["PH", "US"].includes(country ?? "");
  return {
    contents: "Contents",
    cover: {
      author: "Prepared by",
      classification: "Classification",
      date: "Date",
      organization: american ? "Organization" : "Organisation",
      version: "Version",
    },
    page: ["Page ", " of "],
  };
}

/** Fonts with Chinese, Japanese and Korean letters that Office installs. */
export function eastAsianFont(
  language: string | undefined,
): string | undefined {
  if (/^zh-(?:hant|hk|mo|tw)\b/iu.test(language ?? ""))
    return "Microsoft JhengHei";
  return { ja: "Yu Gothic", ko: "Malgun Gothic", zh: "Microsoft YaHei" }[
    language?.split("-")[0]?.toLowerCase() ?? ""
  ];
}

// Signs, and the codes and short names written where a currency has no sign.
const MONEY =
  "(?:[A-Z]{1,3})?\\p{Sc}|[A-Z]{3}|kr\\.?|zł|Kč|Ft|lei|лв\\.?|руб\\.?|R|RM|Rp|Rs\\.?|S/\\.?|Fr\\.?|K|KSh|TSh|USh|د\\.إ|ر\\.س";
const DIGITS = "\\d[\\d.,'’\\u00a0\\u202f\\u2009٬٫ ]*";
const NUMERIC = new RegExp(
  `^[-+−(]?(?:(?:${MONEY})[\\s\\u00a0\\u202f]*[-−]?)?(?:${DIGITS}|[٠-٩۰-۹][٠-٩۰-۹٬٫,.]*)[\\s\\u00a0\\u202f]*(?:${MONEY}|[%٪])?[)]?$`,
  "u",
);
/** A figure as written anywhere: £1,250.00, 1.250,00 €, CHF 1'250.00, 12 %. */
export const isNumericText = (text: string): boolean =>
  NUMERIC.test(text.trim()) &&
  !/^\d{1,2}([.,])\d{1,2}\1\d{4}$/u.test(text.trim());

const TOTAL =
  /^(?:(?:grand|net|gross|sub)[\s-]*)?totals?(?!\p{L})|^(?:gesamt(?:summe|betrag)?|summe|zwischensumme|totale|totaal|total|suma|razem|summa|yhteensä|celkem|összesen|toplam|итого|всего|разом|jumlah|tổng(?:\s+cộng)?|합계|총계|合计|合計|总计|總計|小计|小計|المجموع|الإجمالي|סה"כ|סך הכל|कुल|รวม)(?!\p{L})/iu;
/** Whether a table's last row adds up the ones above it. */
export const isTotalLabel = (text: string): boolean =>
  TOTAL.test(text.replace(/\*/gu, "").trim());
