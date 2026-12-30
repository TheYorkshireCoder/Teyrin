import { useEffect, useState } from "react";

export type UnitSystem = "auto" | "metric" | "uk" | "us";
export type ResolvedUnitSystem = "metric" | "uk" | "us";
export type RegionalCurrencyDisplay =
  "AUD" | "AUTO" | "CAD" | "EUR" | "GBP" | "USD";
export type ResolvedCurrencyCode = "AUD" | "CAD" | "EUR" | "GBP" | "USD";
export type RegionalDateFormat = "auto" | "dmy" | "iso" | "mdy";

export interface RegionalPreferences {
  readonly schemaVersion: 1;
  readonly unitSystem: UnitSystem;
  readonly regionCountry: string;
  readonly currencyDisplay: RegionalCurrencyDisplay;
  readonly dateFormat: RegionalDateFormat;
}

export const DEFAULT_REGIONAL_PREFERENCES: RegionalPreferences = {
  currencyDisplay: "AUTO",
  dateFormat: "auto",
  regionCountry: "AUTO",
  schemaVersion: 1,
  unitSystem: "auto",
};

export const SUPPORTED_REGIONS: readonly {
  readonly code: string;
  readonly label: string;
}[] = [
  { code: "AUTO", label: "Auto (from device)" },
  { code: "GB", label: "United Kingdom" },
  { code: "US", label: "United States" },
  { code: "CA", label: "Canada" },
  { code: "AU", label: "Australia" },
  { code: "IE", label: "Ireland" },
  { code: "NZ", label: "New Zealand" },
  { code: "DE", label: "Germany" },
  { code: "FR", label: "France" },
  { code: "ES", label: "Spain" },
  { code: "IT", label: "Italy" },
  { code: "NL", label: "Netherlands" },
  { code: "SE", label: "Sweden" },
  { code: "CH", label: "Switzerland" },
  { code: "IN", label: "India" },
  { code: "JP", label: "Japan" },
  { code: "SG", label: "Singapore" },
];

export const SUPPORTED_CURRENCIES: readonly {
  readonly code: RegionalCurrencyDisplay;
  readonly label: string;
}[] = [
  { code: "AUTO", label: "Auto (from region)" },
  { code: "GBP", label: "GBP (£)" },
  { code: "USD", label: "USD ($)" },
  { code: "EUR", label: "EUR (€)" },
  { code: "AUD", label: "AUD (A$)" },
  { code: "CAD", label: "CAD (CA$)" },
];

const STORAGE_KEY = "teyrin.preferences.regional.v1";
const CHANGE_EVENT = "teyrin:regional-prefs-changed";
const EUROZONE_CODES = new Set([
  "AT",
  "BE",
  "CY",
  "DE",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PT",
  "SI",
  "SK",
]);

function normalizePrefs(
  raw: unknown,
  base: RegionalPreferences = DEFAULT_REGIONAL_PREFERENCES,
): RegionalPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const r = raw as Record<string, unknown>;
  const unit = r["unitSystem"];
  const country =
    typeof r["regionCountry"] === "string"
      ? r["regionCountry"].trim().toUpperCase()
      : "";
  const curr =
    typeof r["currencyDisplay"] === "string"
      ? r["currencyDisplay"].trim().toUpperCase()
      : "";
  const dateFmt = r["dateFormat"];
  return {
    currencyDisplay:
      curr === "AUTO" ||
      curr === "GBP" ||
      curr === "USD" ||
      curr === "EUR" ||
      curr === "AUD" ||
      curr === "CAD"
        ? curr
        : base.currencyDisplay,
    dateFormat:
      dateFmt === "auto" ||
      dateFmt === "dmy" ||
      dateFmt === "mdy" ||
      dateFmt === "iso"
        ? dateFmt
        : base.dateFormat,
    regionCountry:
      country === "AUTO" || /^[A-Z]{2}$/u.test(country)
        ? country
        : base.regionCountry,
    schemaVersion: 1,
    unitSystem:
      unit === "auto" || unit === "uk" || unit === "metric" || unit === "us"
        ? unit
        : base.unitSystem,
  };
}

export function readCachedRegionalPreferences(): RegionalPreferences {
  if (typeof window === "undefined") return DEFAULT_REGIONAL_PREFERENCES;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_REGIONAL_PREFERENCES;
    return normalizePrefs(JSON.parse(raw));
  } catch {
    return DEFAULT_REGIONAL_PREFERENCES;
  }
}

function writeCachedRegionalPreferences(prefs: RegionalPreferences): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota/access errors.
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: prefs }));
}

function regionalBridge():
  | {
      readonly getRegional?: () => Promise<RegionalPreferences>;
      readonly setRegional?: (
        patch: Partial<Omit<RegionalPreferences, "schemaVersion">>,
      ) => Promise<RegionalPreferences>;
    }
  | undefined {
  return (
    window.teyrin as
      | {
          readonly preferences?: {
            readonly getRegional?: () => Promise<RegionalPreferences>;
            readonly setRegional?: (
              patch: Partial<Omit<RegionalPreferences, "schemaVersion">>,
            ) => Promise<RegionalPreferences>;
          };
        }
      | undefined
  )?.preferences;
}

export async function hydrateRegionalPreferencesFromMain(): Promise<RegionalPreferences> {
  const cached = readCachedRegionalPreferences();
  try {
    const remote = await regionalBridge()?.getRegional?.();
    if (remote) {
      const normalized = normalizePrefs(remote, cached);
      writeCachedRegionalPreferences(normalized);
      return normalized;
    }
  } catch {
    // Keep cached local preference when IPC bridge is unavailable.
  }
  return cached;
}

export async function saveRegionalPreferences(
  patch: Partial<Omit<RegionalPreferences, "schemaVersion">>,
): Promise<RegionalPreferences> {
  const optimistic = normalizePrefs(patch, readCachedRegionalPreferences());
  writeCachedRegionalPreferences(optimistic);
  try {
    const saved = await regionalBridge()?.setRegional?.(patch);
    if (saved) {
      const normalized = normalizePrefs(saved, optimistic);
      writeCachedRegionalPreferences(normalized);
      return normalized;
    }
  } catch {
    // Optimistic localStorage copy remains active if main IPC fails.
  }
  return optimistic;
}

export function useRegionalPreferences(): RegionalPreferences {
  const [prefs, setPrefs] = useState<RegionalPreferences>(() =>
    readCachedRegionalPreferences(),
  );
  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<RegionalPreferences>).detail;
      setPrefs(
        detail ? normalizePrefs(detail) : readCachedRegionalPreferences(),
      );
    };
    window.addEventListener(CHANGE_EVENT, onChange);
    return () => {
      window.removeEventListener(CHANGE_EVENT, onChange);
    };
  }, []);
  return prefs;
}

export function detectDeviceCountryCode(): string | undefined {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions();
    if (resolved.timeZone === "Europe/London") return "GB";
    if (resolved.timeZone.startsWith("America/")) {
      if (
        /Toronto|Vancouver|Montreal|Edmonton|Winnipeg|Halifax|St_Johns/u.test(
          resolved.timeZone,
        )
      ) {
        return "CA";
      }
      if (
        /New_York|Chicago|Denver|Los_Angeles|Phoenix|Anchorage|Honolulu|Detroit|Indianapolis/u.test(
          resolved.timeZone,
        )
      ) {
        return "US";
      }
    }
    if (resolved.timeZone.startsWith("Australia/")) return "AU";
    if (resolved.timeZone.startsWith("Pacific/Auckland")) return "NZ";
    if (resolved.locale) {
      const loc = new Intl.Locale(resolved.locale.replace(/_/gu, "-"));
      if (loc.region && /^[A-Z]{2}$/u.test(loc.region)) return loc.region;
    }
  } catch {
    // Ignore Intl errors.
  }
  return undefined;
}

export function resolveEffectiveCountryCode(
  prefs: RegionalPreferences,
): string | undefined {
  if (
    prefs.regionCountry !== "AUTO" &&
    /^[A-Z]{2}$/u.test(prefs.regionCountry)
  ) {
    return prefs.regionCountry;
  }
  return detectDeviceCountryCode();
}

export function resolveEffectiveUnitSystem(
  prefs: RegionalPreferences,
): ResolvedUnitSystem {
  if (prefs.unitSystem !== "auto") return prefs.unitSystem;
  const country = resolveEffectiveCountryCode(prefs);
  if (country === "US" || country === "LR" || country === "MM") return "us";
  if (country === "GB") return "uk";
  return "metric";
}

export function resolveCurrencyCode(
  prefs: RegionalPreferences,
): ResolvedCurrencyCode {
  if (prefs.currencyDisplay !== "AUTO") return prefs.currencyDisplay;
  const country = resolveEffectiveCountryCode(prefs);
  if (country === "GB") return "GBP";
  if (country === "AU") return "AUD";
  if (country === "CA") return "CAD";
  if (country && EUROZONE_CODES.has(country)) return "EUR";
  return "USD";
}

export function currencySymbolFor(code: ResolvedCurrencyCode): string {
  switch (code) {
    case "GBP":
      return "£";
    case "EUR":
      return "€";
    case "AUD":
      return "A$";
    case "CAD":
      return "CA$";
    default:
      return "$";
  }
}

export function currencyLocaleFor(code: ResolvedCurrencyCode): string {
  switch (code) {
    case "GBP":
      return "en-GB";
    case "EUR":
      return "en-IE";
    case "AUD":
      return "en-AU";
    case "CAD":
      return "en-CA";
    default:
      return "en-US";
  }
}

/**
 * Resolves the active display currency for costs and budgets. Keeps "USD" on
 * "AUTO" so API billing currency stays truthful unless the user picks another
 * display currency in Region & Units (or an explicit override is passed).
 */
export function resolveActiveDisplayCurrency(
  explicit?: ResolvedCurrencyCode | "AUTO",
  prefs: RegionalPreferences = readCachedRegionalPreferences(),
): ResolvedCurrencyCode {
  if (prefs.currencyDisplay !== "AUTO") return prefs.currencyDisplay;
  if (explicit && explicit !== "AUTO") return explicit;
  return "USD";
}

export function resolveCurrencySymbol(prefs: RegionalPreferences): string {
  return currencySymbolFor(resolveCurrencyCode(prefs));
}

export function celsiusToFahrenheit(c: number): number {
  return Math.round((c * 9) / 5 + 32);
}

export function kmhToMph(kmh: number): number {
  return Math.round(kmh * 0.621371);
}

export function mphToKmh(mph: number): number {
  return Math.round(mph / 0.621371);
}

export function formatWeatherTempValue(
  tempC: number,
  unitSystem: ResolvedUnitSystem,
): string {
  return unitSystem === "us"
    ? `${celsiusToFahrenheit(tempC)}°F`
    : `${Math.round(tempC)}°C`;
}

function joinTempRange(
  lo: number,
  hi: number,
  unit: string,
  defaultDash = "–",
): string {
  if (hi < 0) return `${lo} to ${hi}${unit}`;
  return `${lo}${defaultDash}${hi}${unit}`;
}

export function formatWeatherTempRange(
  rawRange: string,
  unitSystem: ResolvedUnitSystem,
): string {
  const trimmed = rawRange.trim();
  if (!trimmed) return trimmed;
  if (unitSystem === "us") {
    const converted = trimmed.replace(
      /(?<![\d.])(-?\d+(?:\.\d+)?)\s*(?:°\s*C|°)?\s*(–|-|to)\s*(-?\d+(?:\.\d+)?)\s*(°\s*C|°)(?![A-Za-z%F])/giu,
      (_m, a: string, _dash: string, b: string) =>
        joinTempRange(
          celsiusToFahrenheit(Number(a)),
          celsiusToFahrenheit(Number(b)),
          "°F",
        ),
    );
    if (converted !== trimmed) return converted;
    const single = trimmed.replace(
      /(?<![\d.])(-?\d+(?:\.\d+)?)\s*(?:°\s*C|°)(?![A-Za-z%F])/giu,
      (_m, a: string) => `${celsiusToFahrenheit(Number(a))}°F`,
    );
    if (single !== trimmed) return single;
    const bare = /^(-?\d+(?:\.\d+)?)\s*(–|-|to)\s*(-?\d+(?:\.\d+)?)$/iu.exec(
      trimmed,
    );
    if (bare?.[1] && bare[3]) {
      return joinTempRange(
        celsiusToFahrenheit(Number(bare[1])),
        celsiusToFahrenheit(Number(bare[3])),
        "°F",
      );
    }
    const bareSingle = /^(-?\d+(?:\.\d+)?)\s*(?:°\s*C?|C)$/iu.exec(trimmed);
    if (bareSingle?.[1]) {
      return `${celsiusToFahrenheit(Number(bareSingle[1]))}°F`;
    }
    if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) {
      return `${celsiusToFahrenheit(Number(trimmed))}°F`;
    }
    return trimmed;
  }
  const normalizedNeg = trimmed.replace(
    /(?<![\d.])(-?\d+(?:\.\d+)?)\s*(–|-)\s*(-\d+(?:\.\d+)?)\s*(°\s*[CF]|°)(?![A-Za-z%])/giu,
    (_m, a: string, _dash: string, b: string, unit: string) =>
      `${a} to ${b}${unit === "°" ? "°C" : unit.replace(/\s+/gu, "")}`,
  );
  if (normalizedNeg !== trimmed) return normalizedNeg;
  if (/°\s*[CF]\b/iu.test(trimmed)) return trimmed;
  if (/°$/u.test(trimmed)) return `${trimmed}C`;
  if (/\d$/u.test(trimmed)) return `${trimmed}°C`;
  return trimmed;
}

export function formatWeatherWindSummary(
  raw: string,
  unitSystem: ResolvedUnitSystem,
): string {
  let out = raw.trim();
  if (!out) return out;
  const useMph = unitSystem === "uk" || unitSystem === "us";
  if (useMph) {
    out = out.replace(
      /(-?\d+)\s*(–|-)\s*(-?\d+)\s*km\/h/giu,
      (_m, a: string, dash: string, b: string) =>
        `${kmhToMph(Number(a))}${dash}${kmhToMph(Number(b))} mph`,
    );
    out = out.replace(
      /(-?\d+)\s*km\/h/giu,
      (_m, n: string) => `${kmhToMph(Number(n))} mph`,
    );
  } else {
    out = out.replace(
      /(-?\d+)\s*(–|-)\s*(-?\d+)\s*mph/giu,
      (_m, a: string, dash: string, b: string) =>
        `${mphToKmh(Number(a))}${dash}${mphToKmh(Number(b))} km/h`,
    );
    out = out.replace(
      /(-?\d+)\s*mph/giu,
      (_m, n: string) => `${mphToKmh(Number(n))} km/h`,
    );
  }
  if (unitSystem === "us") {
    out = out.replace(
      /(-?\d+)\s*(–|-)\s*(-?\d+)\s*°C/giu,
      (_m, a: string, dash: string, b: string) =>
        joinTempRange(
          celsiusToFahrenheit(Number(a)),
          celsiusToFahrenheit(Number(b)),
          "°F",
          dash,
        ),
    );
    out = out.replace(
      /(-?\d+)\s*°C/giu,
      (_m, n: string) => `${celsiusToFahrenheit(Number(n))}°F`,
    );
  } else {
    out = out.replace(
      /(?<![\d.])(-?\d+(?:\.\d+)?)\s*(–|-)\s*(-\d+(?:\.\d+)?)\s*°([CF])/giu,
      (_m, a: string, _dash: string, b: string, u: string) =>
        `${a} to ${b}°${u}`,
    );
  }
  if (!/\b(?:mph|km\/h|kph|m\/s|kt|knots)\b/iu.test(out) && /\d/u.test(out)) {
    return `${out} ${useMph ? "mph" : "km/h"}`;
  }
  return out;
}

export function formatWeatherSlotWind(
  slot: { readonly windKmh?: number; readonly windMph?: number },
  unitSystem: ResolvedUnitSystem,
): string | null {
  const useMph = unitSystem === "uk" || unitSystem === "us";
  if (useMph) {
    if (slot.windMph !== undefined) return `${slot.windMph} mph`;
    if (slot.windKmh !== undefined) return `${kmhToMph(slot.windKmh)} mph`;
    return null;
  }
  if (slot.windKmh !== undefined) return `${slot.windKmh} km/h`;
  if (slot.windMph !== undefined) return `${mphToKmh(slot.windMph)} km/h`;
  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localIsoDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function resolveRegionalDateLocale(
  prefs: RegionalPreferences = readCachedRegionalPreferences(),
): string | undefined {
  if (prefs.dateFormat === "dmy") return "en-GB";
  if (prefs.dateFormat === "mdy") return "en-US";
  if (prefs.dateFormat === "iso") return "sv-SE";
  return Intl.DateTimeFormat().resolvedOptions().timeZone === "Europe/London"
    ? "en-GB"
    : undefined;
}

export function formatRegionalDate(
  date: Date,
  prefs: RegionalPreferences = readCachedRegionalPreferences(),
  options?: Intl.DateTimeFormatOptions,
): string {
  if (Number.isNaN(date.getTime())) return "";
  if (prefs.dateFormat === "iso") {
    return localIsoDate(date);
  }
  return date.toLocaleDateString(
    resolveRegionalDateLocale(prefs),
    options ?? {
      day: "numeric",
      month: "short",
      year: "numeric",
    },
  );
}

export function formatRegionalDateTime(
  date: Date,
  prefs: RegionalPreferences = readCachedRegionalPreferences(),
  options?: Intl.DateTimeFormatOptions,
): string {
  if (Number.isNaN(date.getTime())) return "";
  if (prefs.dateFormat === "iso") {
    return `${localIsoDate(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }
  return date.toLocaleString(resolveRegionalDateLocale(prefs), options);
}

export function formatRegionalTime(
  date: Date,
  prefs: RegionalPreferences = readCachedRegionalPreferences(),
  options?: Intl.DateTimeFormatOptions,
): string {
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(
    resolveRegionalDateLocale(prefs),
    prefs.dateFormat === "iso" ? { ...options, hour12: false } : options,
  );
}
