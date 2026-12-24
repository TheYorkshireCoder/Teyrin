import assert from "node:assert/strict";
import test from "node:test";

import {
  buildWeatherTools,
  describeWmoWeatherCode,
} from "../src/main/weather-tools.js";

test("weather.forecast returns concise forecast text and a valid teyrin-weather card block", async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith("https://geocoding-api.open-meteo.com/v1/search")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              admin1: "England",
              country: "United Kingdom",
              latitude: 53.8175,
              longitude: -3.0357,
              name: "Blackpool",
            },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    if (url.startsWith("https://api.open-meteo.com/v1/forecast")) {
      const hours = Array.from({ length: 24 }, (_, h) => {
        const hh = String(h).padStart(2, "0");
        return `2026-11-28T${hh}:00`;
      });
      return new Response(
        JSON.stringify({
          current: {
            apparent_temperature: 6.2,
            temperature_2m: 8.4,
            time: "2026-11-28T15:00",
            weather_code: 2,
            wind_speed_10m: 18.5,
          },
          daily: {
            precipitation_probability_max: [35],
            temperature_2m_max: [10.1],
            temperature_2m_min: [5.8],
            time: ["2026-11-28"],
            weather_code: [2],
          },
          hourly: {
            precipitation_probability: Array.from({ length: 24 }, (_, h) =>
              h >= 16 ? 25 : 10,
            ),
            temperature_2m: Array.from({ length: 24 }, (_, h) =>
              h >= 18 ? 7.1 : 9.2,
            ),
            time: hours,
            weather_code: Array.from({ length: 24 }, (_, h) =>
              h >= 19 ? 61 : 2,
            ),
            wind_speed_10m: Array.from({ length: 24 }, () => 18),
          },
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const [tool] = buildWeatherTools({ fetchImplementation: fetchImpl });
  assert.ok(tool);
  assert.equal(tool.name, "weather.forecast");
  assert.deepEqual(tool.applicableClassifications, [
    "public",
    "internal",
    "confidential",
  ]);

  const result = await tool.execute(
    {
      day: "today",
      location: "Blackpool",
      period: "evening",
    },
    undefined,
  );
  assert.equal(result.status, "success");
  assert.equal(result.classification, "public");
  assert.equal(calls.length, 2);

  const match = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(result.content);
  assert.ok(match?.[1], "expected teyrin-weather JSON block");
  const card = JSON.parse(match[1]) as {
    dateLabel: string;
    hourly: { icon: string; rainPct: number; tempC: number; time: string }[];
    location: string;
    summary: string;
    tempRangeC: string;
    windSummary: string;
  };
  assert.equal(card.location, "Blackpool, England");
  assert.equal(card.tempRangeC, "6–10°C");
  assert.equal(card.hourly.length, 6);
  assert.equal(card.hourly[0]?.time, "16:00");
  assert.equal(card.hourly[3]?.icon, "rain");
  assert.equal(describeWmoWeatherCode(95).icon, "storm");
});
