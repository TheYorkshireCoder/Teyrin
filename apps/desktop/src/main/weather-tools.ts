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
}

export interface WeatherCardPayloadV1 {
  readonly dateLabel: string;
  readonly hourly: readonly WeatherHourlySlotV1[];
  readonly location: string;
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
  if (code === 85 || code === 86) {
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

function selectHourlySlots(input: {
  readonly currentTime?: string;
  readonly dayIndex: number;
  readonly hourlyCodes: readonly number[];
  readonly hourlyRain: readonly number[];
  readonly hourlyTemps: readonly number[];
  readonly hourlyTimes: readonly string[];
  readonly period?: string;
}): readonly WeatherHourlySlotV1[] {
  const {
    currentTime,
    dayIndex,
    hourlyCodes,
    hourlyRain,
    hourlyTemps,
    hourlyTimes,
    period,
  } = input;
  const total = Math.min(
    hourlyTimes.length,
    hourlyTemps.length,
    hourlyRain.length,
    hourlyCodes.length,
  );
  if (total === 0) return [];

  let startIndex = dayIndex * 24;
  const periodLower = (period ?? "").toLowerCase();
  if (periodLower.includes("evening") || periodLower.includes("tonight")) {
    startIndex = dayIndex * 24 + 16;
  } else if (periodLower.includes("afternoon")) {
    startIndex = dayIndex * 24 + 12;
  } else if (periodLower.includes("morning")) {
    startIndex = dayIndex * 24 + 7;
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
    slots.push({
      icon: wmo.icon,
      rainPct: Math.max(
        0,
        Math.min(100, Math.round(Number(hourlyRain[idx] ?? 0))),
      ),
      tempC: Math.round(Number(hourlyTemps[idx] ?? 0)),
      time: hhmm || `${offset}:00`,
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
        "Fast (<200ms) live weather forecast lookup for any town, city, or postcode via Open-Meteo. Use this ONCE for any weather question (never open a browser for weather) and include the returned ```teyrin-weather block verbatim in your reply, followed by a warm, concise plain-English summary.",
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
              'Town, city, or area name (e.g. "Blackpool", "Bristol", "London, UK").',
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
          "temperature_2m,precipitation_probability,weather_code,wind_speed_10m",
        );
        forecastUrl.searchParams.set(
          "daily",
          "temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code",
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
          };
          readonly hourly?: {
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
        const feelsLike = Math.round(
          Number(data.current?.apparent_temperature ?? currentTemp),
        );
        const windKmh = Math.round(Number(data.current?.wind_speed_10m ?? 0));
        const weatherDesc = describeWmoWeatherCode(dailyCode);
        const dateLabel =
          dayIndex === 0
            ? `Today · ${formatDateLabel(data.daily?.time?.[0])}`
            : dayIndex === 1
              ? `Tomorrow · ${formatDateLabel(data.daily?.time?.[1])}`
              : formatDateLabel(data.daily?.time?.[dayIndex]);

        const hourly = selectHourlySlots({
          ...(data.current?.time ? { currentTime: data.current.time } : {}),
          dayIndex,
          hourlyCodes: data.hourly?.weather_code ?? [],
          hourlyRain: data.hourly?.precipitation_probability ?? [],
          hourlyTemps: data.hourly?.temperature_2m ?? [],
          hourlyTimes: data.hourly?.time ?? [],
          ...(periodArg ? { period: periodArg } : {}),
        });

        const card: WeatherCardPayloadV1 = {
          dateLabel,
          hourly,
          location: locationLabel || rawLocation,
          summary: `${weatherDesc.label} · up to ${dailyMaxRain}% rain chance`,
          tempRangeC: `${dailyMin}–${dailyMax}°C`,
          windSummary: `Wind ${windKmh} km/h · feels like ${feelsLike}°C`,
        };

        const content = [
          `Live weather for ${card.location} (${card.dateLabel}):`,
          `Current: ${currentTemp}°C (feels like ${feelsLike}°C), wind ${windKmh} km/h.`,
          `Day range: ${card.tempRangeC}, ${card.summary}.`,
          "",
          "Include the following block verbatim in your response so Teyrin renders the visual Weather Forecast Card:",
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
