import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type { DataClassification, JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

const WEATHER_TIMEOUT_MS = 6_000;
const WEATHER_MAX_RESULT_BYTES = 16_384;
const NON_RESTRICTED_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
];

export type WeatherIconKind =
  "sun" | "partly_cloudy" | "cloud" | "rain" | "storm" | "snow" | "fog";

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

function formatDateLabel(isoDate: string | undefined): string {
  if (!isoDate) return "Today";
  const parsed = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
    weekday: "short",
  });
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
    const windVal = hourlyWinds?.[idx];
    slots.push({
      icon: wmo.icon,
      rainPct: Math.max(
        0,
        Math.min(100, Math.round(Number(hourlyRain[idx] ?? 0))),
      ),
      tempC: Math.round(Number(hourlyTemps[idx] ?? 0)),
      time: hhmm || `${offset}:00`,
      ...(typeof windVal === "number" && Number.isFinite(windVal)
        ? { windKmh: Math.max(0, Math.round(windVal)) }
        : {}),
    });
  }
  return slots;
}

export function buildWeatherTools(options?: {
  readonly fetchImplementation?: typeof fetch;
}): readonly TrustedChatToolV1[] {
  const fetchImpl = options?.fetchImplementation ?? fetch;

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
              'Which day to focus on: "today", "tomorrow", or "day_after" (defaults to "today").',
            enum: ["today", "tomorrow", "day_after"],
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
      const dayArg =
        typeof args["day"] === "string"
          ? args["day"].trim().toLowerCase()
          : "today";
      const dayIndex =
        dayArg === "tomorrow" ? 1 : dayArg === "day_after" ? 2 : 0;
      const periodArg =
        typeof args["period"] === "string" ? args["period"].trim() : undefined;

      const combinedSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(WEATHER_TIMEOUT_MS)])
        : AbortSignal.timeout(WEATHER_TIMEOUT_MS);

      try {
        const geoUrl = new URL(
          "https://geocoding-api.open-meteo.com/v1/search",
        );
        geoUrl.searchParams.set("name", rawLocation);
        geoUrl.searchParams.set("count", "1");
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
          readonly results?: readonly {
            readonly admin1?: string;
            readonly country?: string;
            readonly latitude: number;
            readonly longitude: number;
            readonly name: string;
          }[];
        };
        const place = geoJson.results?.[0];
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
        forecastUrl.searchParams.set("forecast_days", "3");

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

        const locationLabel = [place.name, place.admin1, place.country]
          .filter(
            (part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx,
          )
          .slice(0, 2)
          .join(", ");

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
        const dailyMaxRain = Math.round(
          Number(data.daily?.precipitation_probability_max?.[dayIndex] ?? 0),
        );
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
            ? `Today · ${formatDateLabel(data.daily?.time?.[0])}`
            : dayIndex === 1
              ? `Tomorrow · ${formatDateLabel(data.daily?.time?.[1])}`
              : formatDateLabel(data.daily?.time?.[dayIndex]);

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
          const feelsPart =
            dayFeels.length > 0
              ? ` · feels like ${Math.min(...dayFeels)}–${Math.max(...dayFeels)}°C`
              : "";
          windSummary = `${windPart}${feelsPart}`;
        }

        const card: WeatherCardPayloadV1 = {
          ...(bestWindow ? { bestWindow } : {}),
          dateLabel,
          hourly,
          location: locationLabel || rawLocation,
          schemaVersion: 1,
          summary: `${weatherDesc.label} · up to ${dailyMaxRain}% rain chance`,
          tempRangeC: `${dailyMin}–${dailyMax}°C`,
          windSummary,
        };

        const hourlySummaryLine = hourly
          .map(
            (slot) =>
              `${formatHourShort(slot.time)}: ${slot.tempC}°C (${slot.rainPct}% rain)`,
          )
          .join(", ");
        const conditionsLine =
          dayIndex === 0
            ? `Current: ${currentTemp}°C (feels like ${currentFeelsLike}°C), wind ${currentWindKmh} km/h.`
            : `Daytime conditions: ${windSummary}.`;

        const content = [
          `Live weather for ${card.location} (${card.dateLabel}):`,
          conditionsLine,
          `Day range: ${card.tempRangeC}, ${card.summary}.`,
          ...(hourlySummaryLine ? [`Hourly: ${hourlySummaryLine}.`] : []),
          ...(bestWindow ? [bestWindow] : []),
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
