import { memo } from "react";
import type { ReactNode } from "react";

import {
  celsiusToFahrenheit,
  formatWeatherSlotWind,
  formatWeatherTempRange,
  formatWeatherWindSummary,
  resolveEffectiveUnitSystem,
  useRegionalPreferences,
  type ResolvedUnitSystem,
} from "../utils/regional";

type WeatherIconKind =
  "sun" | "partly_cloudy" | "cloud" | "rain" | "storm" | "snow" | "fog";

interface WeatherHourlySlot {
  readonly icon: WeatherIconKind;
  readonly rainPct: number;
  readonly tempC: number;
  readonly time: string;
  readonly windKmh?: number;
  readonly windMph?: number;
}

function formatHourShort(raw: string): string {
  const match = /^(\d{1,2}):00$/u.exec(raw.trim());
  if (!match) return raw;
  const hour = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(hour)) return raw;
  if (hour === 0) return "12am";
  if (hour < 12) return `${hour}am`;
  if (hour === 12) return "12pm";
  return `${hour - 12}pm`;
}

interface WeatherCardData {
  readonly bestWindow?: string;
  readonly dateLabel: string;
  readonly hourly: readonly WeatherHourlySlot[];
  readonly location: string;
  readonly summary: string;
  readonly tempRangeC: string;
  readonly windSummary?: string;
}

function isWeatherIcon(value: unknown): value is WeatherIconKind {
  return (
    value === "sun" ||
    value === "partly_cloudy" ||
    value === "cloud" ||
    value === "rain" ||
    value === "storm" ||
    value === "snow" ||
    value === "fog"
  );
}

const LOW_RAIN_PROBABILITY_THRESHOLD_PCT = 20;
const LEADING_RAIN_SUMMARY_RE =
  /^(?:light\s+drizzle|heavy\s+drizzle|freezing\s+drizzle|drizzle|rain\s+showers?|light\s+rain|heavy\s+rain|freezing\s+rain|showers?|rain)\b/iu;

function normalizeSlotIcon(
  icon: WeatherIconKind,
  rainPct: number,
): WeatherIconKind {
  return rainPct < LOW_RAIN_PROBABILITY_THRESHOLD_PCT && icon === "rain"
    ? "cloud"
    : icon;
}

function normalizeSummaryText(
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

function parseWeatherCardData(
  raw: string,
  unitSystem: ResolvedUnitSystem,
): WeatherCardData | null {
  try {
    const parsed = JSON.parse(raw.trim()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj["location"] !== "string" ||
      typeof obj["dateLabel"] !== "string" ||
      typeof obj["tempRangeC"] !== "string" ||
      typeof obj["summary"] !== "string" ||
      !Array.isArray(obj["hourly"])
    ) {
      return null;
    }
    const hourly: WeatherHourlySlot[] = [];
    for (const entry of obj["hourly"].slice(0, 8)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return null;
      }
      const slot = entry as Record<string, unknown>;
      if (
        typeof slot["time"] !== "string" ||
        typeof slot["tempC"] !== "number" ||
        !Number.isFinite(slot["tempC"]) ||
        typeof slot["rainPct"] !== "number" ||
        !Number.isFinite(slot["rainPct"])
      ) {
        return null;
      }
      const rainPct = Math.max(0, Math.min(100, Math.round(slot["rainPct"])));
      const rawIcon = isWeatherIcon(slot["icon"])
        ? slot["icon"]
        : "partly_cloudy";
      hourly.push({
        icon: normalizeSlotIcon(rawIcon, rainPct),
        rainPct,
        tempC: Math.round(slot["tempC"]),
        time: slot["time"],
        ...(typeof slot["windKmh"] === "number" &&
        Number.isFinite(slot["windKmh"])
          ? { windKmh: Math.max(0, Math.round(slot["windKmh"])) }
          : {}),
        ...(typeof slot["windMph"] === "number" &&
        Number.isFinite(slot["windMph"])
          ? { windMph: Math.max(0, Math.round(slot["windMph"])) }
          : {}),
      });
    }
    if (hourly.length === 0) return null;
    const maxHourlyRainPct = hourly.reduce(
      (max, slot) => Math.max(max, slot.rainPct),
      0,
    );
    return {
      ...(typeof obj["bestWindow"] === "string" && obj["bestWindow"].trim()
        ? { bestWindow: obj["bestWindow"].trim() }
        : {}),
      dateLabel: obj["dateLabel"],
      hourly,
      location: obj["location"],
      summary: normalizeSummaryText(obj["summary"], maxHourlyRainPct),
      tempRangeC: formatWeatherTempRange(obj["tempRangeC"], unitSystem),
      ...(typeof obj["windSummary"] === "string" && obj["windSummary"].trim()
        ? {
            windSummary: formatWeatherWindSummary(
              obj["windSummary"],
              unitSystem,
            ),
          }
        : {}),
    };
  } catch {
    return null;
  }
}

function WeatherSvgIcon({
  kind,
  size = 22,
}: {
  readonly kind: WeatherIconKind;
  readonly size?: number;
}) {
  const common = {
    "aria-hidden": true as const,
    className: `weather-card__svg weather-card__svg--${kind}`,
    fill: "none",
    height: size,
    viewBox: "0 0 24 24",
    width: size,
  };
  switch (kind) {
    case "sun":
      return (
        <svg {...common}>
          <circle
            cx="12"
            cy="12"
            r="4.5"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path
            d="M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.8"
          />
        </svg>
      );
    case "partly_cloudy":
      return (
        <svg {...common}>
          <circle
            cx="9"
            cy="8.5"
            r="3.2"
            stroke="currentColor"
            strokeWidth="1.7"
          />
          <path
            d="M9 3v1.3M3.5 8.5h1.3M5.1 4.6l.9.9M12.9 4.6l-.9.9"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.6"
          />
          <path
            d="M8.5 18.5h8.2a3.3 3.3 0 0 0 .3-6.6 4.4 4.4 0 0 0-8.4-1.1A3.2 3.2 0 0 0 8.5 18.5Z"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeWidth="1.7"
          />
        </svg>
      );
    case "rain":
      return (
        <svg {...common}>
          <path
            d="M6.8 14.5h10.4a3.3 3.3 0 0 0 .4-6.6 4.7 4.7 0 0 0-9-1.2 3.5 3.5 0 0 0-1.8 7.8Z"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeWidth="1.7"
          />
          <path
            d="M8.5 17.5l-1 2.5M12.5 17.5l-1 2.5M16.5 17.5l-1 2.5"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.7"
          />
        </svg>
      );
    case "storm":
      return (
        <svg {...common}>
          <path
            d="M6.8 14h10.4a3.3 3.3 0 0 0 .4-6.6 4.7 4.7 0 0 0-9-1.2 3.5 3.5 0 0 0-1.8 7.8Z"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeWidth="1.7"
          />
          <path
            d="M12.5 14l-2 4h2.5l-1.5 3.5"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.7"
          />
        </svg>
      );
    case "snow":
      return (
        <svg {...common}>
          <path
            d="M6.8 14.5h10.4a3.3 3.3 0 0 0 .4-6.6 4.7 4.7 0 0 0-9-1.2 3.5 3.5 0 0 0-1.8 7.8Z"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeWidth="1.7"
          />
          <circle cx="9" cy="18.5" fill="currentColor" r="1.2" />
          <circle cx="12.5" cy="19.5" fill="currentColor" r="1.2" />
          <circle cx="16" cy="18.5" fill="currentColor" r="1.2" />
        </svg>
      );
    case "fog":
      return (
        <svg {...common}>
          <path
            d="M5 10h14M3.5 14h17M6 18h12"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.8"
          />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <path
            d="M6.8 17.5h10.4a3.5 3.5 0 0 0 .4-7 4.9 4.9 0 0 0-9.3-1.2 3.6 3.6 0 0 0-1.5 8.2Z"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeWidth="1.7"
          />
        </svg>
      );
  }
}

export const WeatherCard = memo(function WeatherCard({
  closed,
  code,
  fallback,
}: {
  readonly closed: boolean;
  readonly code: string;
  readonly fallback: ReactNode;
}) {
  const regionalPrefs = useRegionalPreferences();
  const unitSystem = resolveEffectiveUnitSystem(regionalPrefs);
  if (!closed) {
    return (
      <div className="rich-card-loading" role="status">
        Loading weather forecast…
      </div>
    );
  }
  const data = parseWeatherCardData(code, unitSystem);
  if (!data) return <>{fallback}</>;
  const primaryIcon = data.hourly[0]?.icon ?? "partly_cloudy";

  return (
    <section
      aria-label={`Weather forecast for ${data.location}`}
      className="weather-card"
    >
      <div className="weather-card__header">
        <div className="weather-card__title-group">
          <h3 className="weather-card__location">{data.location}</h3>
          <span className="weather-card__date">{data.dateLabel}</span>
        </div>
        <div className="weather-card__hero">
          <WeatherSvgIcon kind={primaryIcon} size={28} />
          <span className="weather-card__range">{data.tempRangeC}</span>
        </div>
      </div>

      <div className="weather-card__meta">
        <span className="weather-card__summary">{data.summary}</span>
        {data.windSummary && (
          <span className="weather-card__wind">{data.windSummary}</span>
        )}
      </div>

      <div className="weather-card__hourly" role="list">
        {data.hourly.map((slot) => {
          const displayTemp =
            unitSystem === "us" ? celsiusToFahrenheit(slot.tempC) : slot.tempC;
          const unitLetter = unitSystem === "us" ? "F" : "C";
          const unitName = unitSystem === "us" ? "Fahrenheit" : "Celsius";
          const slotWind = formatWeatherSlotWind(slot, unitSystem);
          return (
            <div className="weather-card__slot" key={slot.time} role="listitem">
              <span className="weather-card__slot-time">
                {formatHourShort(slot.time)}
              </span>
              <WeatherSvgIcon kind={slot.icon} size={20} />
              <span
                aria-label={`${displayTemp} degrees ${unitName}`}
                className="weather-card__slot-temp"
              >
                {displayTemp}°{unitLetter}
              </span>
              <span
                aria-label={`${slot.rainPct}% chance of rain`}
                className="weather-card__slot-rain"
              >
                {slot.rainPct}% rain
              </span>
              {slotWind ? (
                <span className="weather-card__slot-wind">{slotWind}</span>
              ) : null}
            </div>
          );
        })}
      </div>

      {data.bestWindow && (
        <div className="weather-card__best-window">{data.bestWindow}</div>
      )}
    </section>
  );
});
