import assert from "node:assert/strict";
import test from "node:test";

import {
  buildWeatherTools,
  describeWmoWeatherCode,
  formatWeatherCardSummary,
  inferPreferredCountryCodeV1,
  normalizeWeatherIconForRainPct,
  resolveWeatherDayIndexV1,
  selectOpenMeteoLocationCandidateV1,
  type OpenMeteoGeocodingResultV1,
} from "../src/main/weather-tools.js";
import { validateWeatherCardPayload } from "../src/main/rich-answer-cards.js";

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

test("Smaller Point #6: weather card never emits rain icon or 'Rain · up to 11% rain chance' headline below 20% rain probability", async () => {
  assert.equal(normalizeWeatherIconForRainPct("rain", 0), "cloud");
  assert.equal(normalizeWeatherIconForRainPct("rain", 11), "cloud");
  assert.equal(normalizeWeatherIconForRainPct("rain", 19), "cloud");
  assert.equal(normalizeWeatherIconForRainPct("rain", 20), "rain");
  assert.equal(
    formatWeatherCardSummary({ icon: "rain", label: "Rain" }, 11),
    "Mostly dry · up to 11% rain chance",
  );
  assert.equal(
    formatWeatherCardSummary({ icon: "rain", label: "Light drizzle" }, 0),
    "Mostly dry",
  );
  assert.equal(
    formatWeatherCardSummary({ icon: "rain", label: "Rain showers" }, 25),
    "Rain showers · up to 25% rain chance",
  );

  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith("https://geocoding-api.open-meteo.com/v1/search")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              admin1: "England",
              country: "United Kingdom",
              latitude: 55.4134,
              longitude: -1.7069,
              name: "Alnwick",
            },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    const hours = Array.from({ length: 48 }, (_, idx) => {
      const day = idx < 24 ? "2026-12-29" : "2026-12-30";
      const hh = String(idx % 24).padStart(2, "0");
      return `${day}T${hh}:00`;
    });
    return new Response(
      JSON.stringify({
        current: {
          apparent_temperature: 4.5,
          temperature_2m: 6.0,
          time: "2026-12-29T10:00",
          weather_code: 61,
          wind_speed_10m: 14,
        },
        daily: {
          precipitation_probability_max: [11, 0],
          temperature_2m_max: [7.4, 8.1],
          temperature_2m_min: [3.2, 2.9],
          time: ["2026-12-29", "2026-12-30"],
          weather_code: [61, 80],
          wind_speed_10m_max: [18, 12],
        },
        hourly: {
          apparent_temperature: hours.map(() => 4),
          precipitation_probability: hours.map((_, idx) =>
            idx < 24 ? (idx % 2 === 0 ? 0 : 11) : 0,
          ),
          temperature_2m: hours.map(() => 6.5),
          time: hours,
          weather_code: hours.map((_, idx) =>
            idx < 24 ? (idx % 2 === 0 ? 51 : 61) : 80,
          ),
          wind_speed_10m: hours.map(() => 15),
        },
      }),
      { headers: { "content-type": "application/json" }, status: 200 },
    );
  };

  const [tool] = buildWeatherTools({ fetchImplementation: fetchImpl });
  assert.ok(tool);

  // Day 0: WMO rain/drizzle codes with 0%/11% rain probability -> cloud icons + "Mostly dry" headline!
  const todayResult = await tool.execute(
    { day: "today", location: "Alnwick" },
    undefined,
  );
  assert.equal(todayResult.status, "success");
  const todayMatch = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(
    todayResult.content,
  );
  assert.ok(todayMatch?.[1]);
  const todayCard = JSON.parse(todayMatch[1]) as {
    hourly: { icon: string; rainPct: number }[];
    summary: string;
  };
  assert.equal(todayCard.summary, "Mostly dry · up to 11% rain chance");
  assert.ok(
    todayCard.hourly.every((slot) => slot.icon !== "rain"),
    `No slot below 20% rain chance may have a rain icon: ${JSON.stringify(todayCard.hourly)}`,
  );

  // Day 1: WMO rain showers code with 0% rain probability -> cloud icons + "Mostly dry"!
  const tomorrowResult = await tool.execute(
    {
      day: "tomorrow",
      location: "Alnwick",
    },
    undefined,
  );
  const tomorrowMatch = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(
    tomorrowResult.content,
  );
  assert.ok(tomorrowMatch?.[1]);
  const tomorrowCard = JSON.parse(tomorrowMatch[1]) as {
    hourly: { icon: string; rainPct: number }[];
    summary: string;
  };
  assert.equal(tomorrowCard.summary, "Mostly dry");
  assert.ok(tomorrowCard.hourly.every((slot) => slot.icon === "cloud"));

  // validateWeatherCardPayload also normalizes contradictory low-rain payloads!
  const normalized = validateWeatherCardPayload({
    bestWindow: "Mostly dry through the day",
    dateLabel: "Tomorrow · Wed 30 Dec",
    hourly: [
      { icon: "rain", rainPct: 0, tempC: 6, time: "09:00" },
      { icon: "rain", rainPct: 11, tempC: 7, time: "10:00" },
    ],
    location: "Alnwick, England",
    schemaVersion: 1,
    summary: "Rain · up to 11% rain chance",
    tempRangeC: "3–8°C",
    windSummary: "Wind ~15 km/h",
  });
  assert.ok(normalized);
  assert.equal(normalized.summary, "Mostly dry · up to 11% rain chance");
  assert.deepEqual(
    normalized.hourly.map((slot) => slot.icon),
    ["cloud", "cloud"],
  );
});

test("Finding 1: inferPreferredCountryCodeV1 resolves locale region with timezone fallback", () => {
  assert.equal(inferPreferredCountryCodeV1({ locale: "en-GB" }), "GB");
  assert.equal(inferPreferredCountryCodeV1({ locale: "en-US" }), "US");
  assert.equal(inferPreferredCountryCodeV1({ locale: "en-AU" }), "AU");
  assert.equal(
    inferPreferredCountryCodeV1({
      locale: "en-US",
      timeZone: "Europe/London",
    }),
    "GB",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ locale: "en-AU", timeZone: "UTC" }),
    "AU",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ locale: "en", timeZone: "Europe/London" }),
    "GB",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "Europe/London" }),
    "GB",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "Europe/Dublin" }),
    "IE",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "America/Toronto" }),
    "CA",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "America/New_York" }),
    "US",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "Australia/Sydney" }),
    "AU",
  );
});

test("Finding 1: UK-accurate weather geocoding resolves Newcastle, Cornwall, Durham, Northumberland, Scotland, Lincoln, and Richmond to GB, honours explicit foreign places, and never matches 'bread' to 'Bready'", async () => {
  const ukCases: readonly {
    readonly expectedCountryCode: string;
    readonly expectedNamePart: string;
    readonly query: string;
    readonly results: readonly OpenMeteoGeocodingResultV1[];
  }[] = [
    {
      expectedCountryCode: "GB",
      expectedNamePart: "Newcastle upon Tyne",
      query: "Newcastle",
      results: [
        {
          admin1: "New South Wales",
          country: "Australia",
          country_code: "AU",
          feature_code: "PPL",
          latitude: -32.92715,
          longitude: 151.77647,
          name: "Newcastle",
          population: 308308,
        },
        {
          admin1: "England",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "PPLA2",
          latitude: 54.97328,
          longitude: -1.61396,
          name: "Newcastle upon Tyne",
          population: 300196,
        },
        {
          admin1: "Northern Ireland",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "PPL",
          latitude: 54.212,
          longitude: -5.8898,
          name: "Newcastle",
          population: 7672,
        },
      ],
    },
    {
      expectedCountryCode: "GB",
      expectedNamePart: "Cornwall",
      query: "Cornwall",
      results: [
        {
          admin1: "Pennsylvania",
          country: "United States",
          country_code: "US",
          feature_code: "PPL",
          latitude: 40.2737,
          longitude: -76.4055,
          name: "Cornwall",
          population: 4604,
        },
        {
          admin1: "Ontario",
          country: "Canada",
          country_code: "CA",
          feature_code: "PPL",
          latitude: 45.018,
          longitude: -74.728,
          name: "Cornwall",
          population: 47845,
        },
        {
          admin1: "England",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "ADM2",
          latitude: 50.4167,
          longitude: -4.75,
          name: "Cornwall",
          population: 568210,
        },
      ],
    },
    {
      expectedCountryCode: "GB",
      expectedNamePart: "Durham",
      query: "Durham",
      results: [
        {
          admin1: "North Carolina",
          country: "United States",
          country_code: "US",
          feature_code: "PPLA2",
          latitude: 35.994,
          longitude: -78.8986,
          name: "Durham",
          population: 283506,
        },
        {
          admin1: "England",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "PPLA2",
          latitude: 54.7768,
          longitude: -1.5757,
          name: "Durham",
          population: 50510,
        },
      ],
    },
    {
      expectedCountryCode: "GB",
      expectedNamePart: "Northumberland",
      query: "Northumberland",
      results: [
        {
          admin1: "Pennsylvania",
          country: "United States",
          country_code: "US",
          feature_code: "PPL",
          latitude: 40.8917,
          longitude: -76.7975,
          name: "Northumberland",
          population: 3804,
        },
        {
          admin1: "England",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "ADM2",
          latitude: 55.25,
          longitude: -2.0,
          name: "Northumberland",
          population: 320274,
        },
      ],
    },
    {
      expectedCountryCode: "GB",
      expectedNamePart: "Scotland",
      query: "Scotland",
      results: [
        {
          admin1: "Pennsylvania",
          country: "United States",
          country_code: "US",
          feature_code: "PPL",
          latitude: 39.9706,
          longitude: -77.5858,
          name: "Scotland",
          population: 1395,
        },
        {
          admin1: "Scotland",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "ADM1",
          latitude: 56.0,
          longitude: -4.0,
          name: "Scotland",
          population: 5454000,
        },
      ],
    },
    {
      expectedCountryCode: "GB",
      expectedNamePart: "Lincoln",
      query: "Lincoln",
      results: [
        {
          admin1: "Nebraska",
          country: "United States",
          country_code: "US",
          feature_code: "PPLA",
          latitude: 40.8,
          longitude: -96.667,
          name: "Lincoln",
          population: 291082,
        },
        {
          admin1: "England",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "PPLA2",
          latitude: 53.2268,
          longitude: -0.5379,
          name: "Lincoln",
          population: 103813,
        },
      ],
    },
    {
      expectedCountryCode: "GB",
      expectedNamePart: "Richmond",
      query: "Richmond",
      results: [
        {
          admin1: "Virginia",
          country: "United States",
          country_code: "US",
          feature_code: "PPLA",
          latitude: 37.5538,
          longitude: -77.4603,
          name: "Richmond",
          population: 226610,
        },
        {
          admin1: "England",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "PPL",
          latitude: 51.4613,
          longitude: -0.3037,
          name: "Richmond",
          population: 21469,
        },
      ],
    },
  ];

  for (const item of ukCases) {
    const picked = selectOpenMeteoLocationCandidateV1(
      item.query,
      item.results,
      {
        preferredCountryCode: "GB",
        rejectForeignOnlyIfUnspecified: true,
        requireExactNameMatch: true,
      },
    );
    assert.ok(picked, `Expected UK match for ${item.query}`);
    assert.equal(picked.country_code, item.expectedCountryCode);
    assert.equal(picked.name, item.expectedNamePart);
  }

  // Explicit foreign qualifiers MUST resolve abroad even with preferredCountryCode: "GB"!
  const newcastleAu = selectOpenMeteoLocationCandidateV1(
    "Newcastle, Australia",
    ukCases[0]!.results,
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(newcastleAu?.country_code, "AU");

  const durhamNc = selectOpenMeteoLocationCandidateV1(
    "Durham, NC",
    ukCases[2]!.results,
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(durhamNc?.country_code, "US");
  assert.equal(durhamNc?.admin1, "North Carolina");

  // "bread" MUST NEVER match "Bready"!
  const breadMatch = selectOpenMeteoLocationCandidateV1(
    "bread",
    [
      {
        admin1: "Northern Ireland",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 54.93,
        longitude: -7.41,
        name: "Bready",
        population: 600,
      },
    ],
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(breadMatch, undefined);

  // Foreign-only candidate without user naming abroad declines when rejectForeignOnlyIfUnspecified: true
  const foreignOnly = selectOpenMeteoLocationCandidateV1(
    "Springfield",
    [
      {
        admin1: "Illinois",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA",
        latitude: 39.8,
        longitude: -89.64,
        name: "Springfield",
        population: 114394,
      },
    ],
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(foreignOnly, undefined);

  // Verify weather.forecast tool asks for enough namesakes and picks Newcastle upon Tyne (GB) over Newcastle (AU)
  let seenGeoUrl = "";
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith("https://geocoding-api.open-meteo.com/v1/search")) {
      seenGeoUrl = url;
      return new Response(JSON.stringify({ results: ukCases[0]!.results }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }
    const hours = Array.from({ length: 48 }, (_, idx) => {
      const day = idx < 24 ? "2026-12-29" : "2026-12-30";
      return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
    });
    return new Response(
      JSON.stringify({
        current: {
          apparent_temperature: 5,
          temperature_2m: 7,
          time: "2026-12-29T12:00",
          weather_code: 2,
          wind_speed_10m: 15,
        },
        daily: {
          precipitation_probability_max: [15, 25],
          temperature_2m_max: [8, 9],
          temperature_2m_min: [3, 4],
          time: ["2026-12-29", "2026-12-30"],
          weather_code: [2, 51],
          wind_speed_10m_max: [18, 20],
        },
        hourly: {
          apparent_temperature: hours.map(() => 5),
          precipitation_probability: hours.map(() => 20),
          temperature_2m: hours.map(() => 7),
          time: hours,
          weather_code: hours.map(() => 2),
          wind_speed_10m: hours.map(() => 15),
        },
      }),
      { headers: { "content-type": "application/json" }, status: 200 },
    );
  };
  const [tool] = buildWeatherTools({ fetchImplementation: fetchImpl });
  assert.ok(tool);
  const res = await tool.execute(
    {
      day: "tomorrow",
      location: "Newcastle",
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
    undefined,
  );
  assert.equal(res.status, "success");
  assert.match(seenGeoUrl, /[?&]count=100(?:&|$)/u);
  assert.ok(
    res.content.includes("Newcastle upon Tyne, England"),
    `Expected UK Newcastle upon Tyne, got: ${res.content}`,
  );
});

test("Wave 7 Claude F1 & Codex F4: famous global cities & national capitals beat tiny local namesakes while comparable local cities stay local, Northumberland Park is rejected, and Gibside / Northumberland / Cornwall resolve with explicit nearby forecast labels", async () => {
  // 1. UK user (preferredCountryCode: "GB") saved real Open-Meteo response shapes:
  const newYorkPicked = selectOpenMeteoLocationCandidateV1(
    "New York",
    [
      {
        admin1: "New York",
        country: "United States",
        country_code: "US",
        feature_code: "PPL",
        latitude: 40.71427,
        longitude: -74.00597,
        name: "New York",
        population: 8804190,
      },
      {
        admin1: "England",
        admin2: "Lincolnshire",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 53.0789,
        longitude: -0.1408,
        name: "New York",
        population: 150,
      },
      {
        admin1: "England",
        admin2: "North Tyneside",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 55.025,
        longitude: -1.486,
        name: "New York",
      },
    ],
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(newYorkPicked?.country_code, "US");
  assert.equal(newYorkPicked?.admin1, "New York");

  const sydneyPicked = selectOpenMeteoLocationCandidateV1(
    "Sydney",
    [
      {
        admin1: "New South Wales",
        country: "Australia",
        country_code: "AU",
        feature_code: "PPLA",
        latitude: -33.86785,
        longitude: 151.20732,
        name: "Sydney",
        population: 4627345,
      },
      {
        admin1: "England",
        admin2: "Cheshire East",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 53.098,
        longitude: -2.417,
        name: "Sydney",
      },
    ],
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(sydneyPicked?.country_code, "AU");

  const melbournePicked = selectOpenMeteoLocationCandidateV1(
    "Melbourne",
    [
      {
        admin1: "Victoria",
        country: "Australia",
        country_code: "AU",
        feature_code: "PPLA",
        latitude: -37.814,
        longitude: 144.96332,
        name: "Melbourne",
        population: 4246375,
      },
      {
        admin1: "England",
        admin2: "Derbyshire",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 52.8225,
        longitude: -1.4258,
        name: "Melbourne",
        population: 4843,
      },
    ],
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(melbournePicked?.country_code, "AU");

  const birminghamGbPicked = selectOpenMeteoLocationCandidateV1(
    "Birmingham",
    [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA2",
        latitude: 52.48142,
        longitude: -1.89983,
        name: "Birmingham",
        population: 1144919,
      },
      {
        admin1: "Alabama",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA2",
        latitude: 33.52066,
        longitude: -86.80249,
        name: "Birmingham",
        population: 200733,
      },
    ],
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(birminghamGbPicked?.country_code, "GB");

  // Boston (675k US vs 45k Lincolnshire = ~15x) declines fast shortcut so AI disambiguates
  const bostonAmbiguous = selectOpenMeteoLocationCandidateV1(
    "Boston",
    [
      {
        admin1: "Massachusetts",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA",
        latitude: 42.35843,
        longitude: -71.05977,
        name: "Boston",
        population: 675647,
      },
      {
        admin1: "England",
        admin2: "Lincolnshire",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 52.9763,
        longitude: -0.0266,
        name: "Boston",
        population: 45339,
      },
    ],
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(bostonAmbiguous, undefined);

  // Tokyo (no local GB match at all, PPLC capital) resolves to Tokyo JP!
  const tokyoPicked = selectOpenMeteoLocationCandidateV1(
    "Tokyo",
    [
      {
        admin1: "Tokyo",
        country: "Japan",
        country_code: "JP",
        feature_code: "PPLC",
        latitude: 35.6895,
        longitude: 139.69171,
        name: "Tokyo",
        population: 8336599,
      },
    ],
    {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
  );
  assert.equal(tokyoPicked?.country_code, "JP");

  // 2. US user (preferredCountryCode: "US") saved real Open-Meteo response shapes:
  const usCapitalCases: readonly {
    readonly expectedCountry: string;
    readonly query: string;
    readonly results: readonly OpenMeteoGeocodingResultV1[];
  }[] = [
    {
      expectedCountry: "GB",
      query: "London",
      results: [
        {
          admin1: "England",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "PPLC",
          latitude: 51.50853,
          longitude: -0.12574,
          name: "London",
          population: 8961989,
        },
        {
          admin1: "Ohio",
          country: "United States",
          country_code: "US",
          feature_code: "PPLA2",
          latitude: 39.88645,
          longitude: -83.44825,
          name: "London",
          population: 10331,
        },
      ],
    },
    {
      expectedCountry: "FR",
      query: "Paris",
      results: [
        {
          admin1: "Île-de-France",
          country: "France",
          country_code: "FR",
          feature_code: "PPLC",
          latitude: 48.85341,
          longitude: 2.3488,
          name: "Paris",
          population: 2138551,
        },
        {
          admin1: "Texas",
          country: "United States",
          country_code: "US",
          feature_code: "PPLA2",
          latitude: 33.66094,
          longitude: -95.55551,
          name: "Paris",
          population: 24476,
        },
      ],
    },
    {
      expectedCountry: "IT",
      query: "Rome",
      results: [
        {
          admin1: "Latium",
          country: "Italy",
          country_code: "IT",
          feature_code: "PPLC",
          latitude: 41.89193,
          longitude: 12.51133,
          name: "Rome",
          population: 2318895,
        },
        {
          admin1: "Georgia",
          country: "United States",
          country_code: "US",
          feature_code: "PPLA2",
          latitude: 34.25704,
          longitude: -85.16467,
          name: "Rome",
          population: 37713,
        },
      ],
    },
    {
      expectedCountry: "GR",
      query: "Athens",
      results: [
        {
          admin1: "Attica",
          country: "Greece",
          country_code: "GR",
          feature_code: "PPLC",
          latitude: 37.98376,
          longitude: 23.72784,
          name: "Athens",
          population: 664046,
        },
        {
          admin1: "Georgia",
          country: "United States",
          country_code: "US",
          feature_code: "PPLA2",
          latitude: 33.96095,
          longitude: -83.37794,
          name: "Athens",
          population: 127315,
        },
      ],
    },
    {
      expectedCountry: "IE",
      query: "Dublin",
      results: [
        {
          admin1: "Leinster",
          country: "Ireland",
          country_code: "IE",
          feature_code: "PPLC",
          latitude: 53.33306,
          longitude: -6.24889,
          name: "Dublin",
          population: 1024027,
        },
        {
          admin1: "California",
          country: "United States",
          country_code: "US",
          feature_code: "PPL",
          latitude: 37.70215,
          longitude: -121.93579,
          name: "Dublin",
          population: 72589,
        },
      ],
    },
    {
      expectedCountry: "US",
      query: "Birmingham",
      results: [
        {
          admin1: "England",
          country: "United Kingdom",
          country_code: "GB",
          feature_code: "PPLA2",
          latitude: 52.48142,
          longitude: -1.89983,
          name: "Birmingham",
          population: 1144919,
        },
        {
          admin1: "Alabama",
          country: "United States",
          country_code: "US",
          feature_code: "PPLA2",
          latitude: 33.52066,
          longitude: -86.80249,
          name: "Birmingham",
          population: 200733,
        },
      ],
    },
  ];
  for (const item of usCapitalCases) {
    const picked = selectOpenMeteoLocationCandidateV1(
      item.query,
      item.results,
      {
        preferredCountryCode: "US",
        rejectForeignOnlyIfUnspecified: true,
        requireExactNameMatch: true,
      },
    );
    assert.equal(
      picked?.country_code,
      item.expectedCountry,
      `US user query "${item.query}" expected ${item.expectedCountry}, got ${picked?.country_code}`,
    );
  }

  // 3. Real live Open-Meteo response shapes for "Gibside" (empty results),
  //    "Northumberland" (Northumberland Park in Greater London + Northumberland PA),
  //    and "Cornwall" (no GB entry returned by live search):
  const realNorthumberlandCandidates: readonly OpenMeteoGeocodingResultV1[] = [
    {
      admin1: "England",
      admin2: "Greater London",
      country: "United Kingdom",
      country_code: "GB",
      feature_code: "PPLX",
      latitude: 51.6016,
      longitude: -0.0594,
      name: "Northumberland Park",
      population: 14429,
    },
    {
      admin1: "Pennsylvania",
      country: "United States",
      country_code: "US",
      feature_code: "PPL",
      latitude: 40.89175,
      longitude: -76.79746,
      name: "Northumberland",
      population: 3804,
    },
  ];
  // Direct candidate selector MUST reject "Northumberland Park" in London!
  assert.equal(
    selectOpenMeteoLocationCandidateV1(
      "Northumberland",
      realNorthumberlandCandidates,
      {
        preferredCountryCode: "GB",
        rejectForeignOnlyIfUnspecified: true,
        requireExactNameMatch: true,
      },
    ),
    undefined,
  );

  const geoQueriesSeen: string[] = [];
  const makeForecastResponse = () => {
    const hours = Array.from({ length: 48 }, (_, idx) => {
      const day = idx < 24 ? "2026-12-29" : "2026-12-30";
      return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
    });
    return new Response(
      JSON.stringify({
        current: {
          apparent_temperature: 4,
          temperature_2m: 6,
          time: "2026-12-29T12:00",
          weather_code: 2,
          wind_speed_10m: 14,
        },
        daily: {
          precipitation_probability_max: [20, 35],
          temperature_2m_max: [7, 8],
          temperature_2m_min: [3, 4],
          time: ["2026-12-29", "2026-12-30"],
          weather_code: [2, 51],
          wind_speed_10m_max: [16, 20],
        },
        hourly: {
          apparent_temperature: hours.map(() => 4),
          precipitation_probability: hours.map(() => 25),
          temperature_2m: hours.map(() => 7),
          time: hours,
          weather_code: hours.map(() => 2),
          wind_speed_10m: hours.map(() => 16),
        },
      }),
      { headers: { "content-type": "application/json" }, status: 200 },
    );
  };

  const [fallbackTool] = buildWeatherTools({
    fetchImplementation: async (input) => {
      const parsedUrl = new URL(String(input));
      if (parsedUrl.hostname === "geocoding-api.open-meteo.com") {
        const name = parsedUrl.searchParams.get("name") ?? "";
        geoQueriesSeen.push(name);
        if (name.toLowerCase() === "gibside") {
          return Response.json({ results: [] });
        }
        if (name.toLowerCase() === "rowlands gill") {
          return Response.json({
            results: [
              {
                admin1: "England",
                admin2: "Gateshead",
                country: "United Kingdom",
                country_code: "GB",
                feature_code: "PPL",
                latitude: 54.9228,
                longitude: -1.7512,
                name: "Rowlands Gill",
                population: 6120,
              },
            ],
          });
        }
        if (name.toLowerCase() === "northumberland") {
          return Response.json({ results: realNorthumberlandCandidates });
        }
        if (name.toLowerCase() === "alnwick") {
          return Response.json({
            results: [
              {
                admin1: "England",
                admin2: "Northumberland",
                country: "United Kingdom",
                country_code: "GB",
                feature_code: "PPL",
                latitude: 55.4134,
                longitude: -1.7069,
                name: "Alnwick",
                population: 8116,
              },
            ],
          });
        }
        if (name.toLowerCase() === "cornwall") {
          return Response.json({
            results: [
              {
                admin1: "Ontario",
                country: "Canada",
                country_code: "CA",
                feature_code: "PPL",
                latitude: 45.018,
                longitude: -74.728,
                name: "Cornwall",
                population: 47845,
              },
            ],
          });
        }
        if (name.toLowerCase() === "truro") {
          return Response.json({
            results: [
              {
                admin1: "England",
                admin2: "Cornwall",
                country: "United Kingdom",
                country_code: "GB",
                feature_code: "PPLA2",
                latitude: 50.26526,
                longitude: -5.05436,
                name: "Truro",
                population: 21555,
              },
            ],
          });
        }
      }
      return makeForecastResponse();
    },
  });
  assert.ok(fallbackTool);

  const extractCardLocation = (content: string): string => {
    const match = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(content);
    assert.ok(match?.[1], `Expected teyrin-weather card in: ${content}`);
    return (JSON.parse(match[1]) as { location: string }).location;
  };

  const gibsideRes = await fallbackTool.execute(
    {
      day: "tomorrow",
      location: "Gibside",
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
    undefined,
  );
  assert.equal(gibsideRes.status, "success");
  assert.equal(
    extractCardLocation(gibsideRes.content),
    "Gibside (near Rowlands Gill)",
  );

  const northumberlandRes = await fallbackTool.execute(
    {
      day: "tomorrow",
      location: "Northumberland",
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
    undefined,
  );
  assert.equal(northumberlandRes.status, "success");
  assert.equal(
    extractCardLocation(northumberlandRes.content),
    "Northumberland (Alnwick forecast)",
  );
  assert.equal(
    northumberlandRes.content.includes("Northumberland Park"),
    false,
  );

  const cornwallRes = await fallbackTool.execute(
    {
      day: "tomorrow",
      location: "Cornwall",
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    },
    undefined,
  );
  assert.equal(cornwallRes.status, "success");
  assert.equal(
    extractCardLocation(cornwallRes.content),
    "Cornwall (Truro forecast)",
  );
  assert.ok(geoQueriesSeen.includes("Rowlands Gill"));
  assert.ok(geoQueriesSeen.includes("Alnwick"));
  assert.ok(geoQueriesSeen.includes("Truro"));
});

test("Claude Wave 7 Finding 4: UK constituent nations & Crown Dependencies resolve to verified capitals (never 'Wales, England' or 'Jersey City, New Jersey') and Perth/Kingston decline shortcut as ambiguous", async () => {
  // 1. Ambiguous UK vs global namesakes ("Perth", "Kingston") return undefined in UK strict shortcut mode:
  const perthCandidates: readonly OpenMeteoGeocodingResultV1[] = [
    {
      admin1: "Western Australia",
      country: "Australia",
      country_code: "AU",
      feature_code: "PPLA",
      latitude: -31.95224,
      longitude: 115.8614,
      name: "Perth",
      population: 2141834,
    },
    {
      admin1: "Scotland",
      admin2: "Perth and Kinross",
      country: "United Kingdom",
      country_code: "GB",
      feature_code: "PPLA2",
      latitude: 56.39522,
      longitude: -3.43139,
      name: "Perth",
      population: 47430,
    },
  ];
  assert.equal(
    selectOpenMeteoLocationCandidateV1("Perth", perthCandidates, {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    }),
    undefined,
    "Unqualified 'Perth' must return undefined in UK strict shortcut mode instead of picking Western Australia",
  );
  assert.equal(
    selectOpenMeteoLocationCandidateV1("Perth, Scotland", perthCandidates, {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    })?.country_code,
    "GB",
  );
  assert.equal(
    selectOpenMeteoLocationCandidateV1("Perth, Australia", perthCandidates, {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    })?.country_code,
    "AU",
  );

  const kingstonCandidates: readonly OpenMeteoGeocodingResultV1[] = [
    {
      admin1: "Kingston",
      country: "Jamaica",
      country_code: "JM",
      feature_code: "PPLC",
      latitude: 17.99702,
      longitude: -76.79358,
      name: "Kingston",
      population: 937700,
    },
    {
      admin1: "England",
      admin2: "Greater London",
      country: "United Kingdom",
      country_code: "GB",
      feature_code: "PPLX",
      latitude: 51.41233,
      longitude: -0.30069,
      name: "Kingston upon Thames",
      population: 160436,
    },
  ];
  assert.equal(
    selectOpenMeteoLocationCandidateV1("Kingston", kingstonCandidates, {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    }),
    undefined,
    "Unqualified 'Kingston' must return undefined in UK strict shortcut mode instead of picking Kingston, Jamaica",
  );
  assert.equal(
    selectOpenMeteoLocationCandidateV1(
      "Kingston, Jamaica",
      kingstonCandidates,
      {
        preferredCountryCode: "GB",
        rejectForeignOnlyIfUnspecified: true,
        requireExactNameMatch: true,
      },
    )?.country_code,
    "JM",
  );

  // 2. Direct candidate selector MUST reject "Wales, England" (Rotherham village) and "Jersey City, New Jersey":
  const realWalesResults: readonly OpenMeteoGeocodingResultV1[] = [
    {
      admin1: "England",
      admin2: "Rotherham",
      country: "United Kingdom",
      country_code: "GB",
      feature_code: "PPL",
      latitude: 53.3389,
      longitude: -1.2819,
      name: "Wales",
      population: 6320,
    },
    {
      admin1: "Alaska",
      country: "United States",
      country_code: "US",
      feature_code: "PPL",
      latitude: 65.60917,
      longitude: -168.0875,
      name: "Wales",
      population: 145,
    },
  ];
  assert.equal(
    selectOpenMeteoLocationCandidateV1("Wales", realWalesResults, {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    }),
    undefined,
  );

  const realJerseyResults: readonly OpenMeteoGeocodingResultV1[] = [
    {
      admin1: "New Jersey",
      country: "United States",
      country_code: "US",
      feature_code: "PPLA2",
      latitude: 40.72816,
      longitude: -74.07764,
      name: "Jersey City",
      population: 292449,
    },
    {
      admin1: "Georgia",
      country: "United States",
      country_code: "US",
      feature_code: "PPL",
      latitude: 33.7165,
      longitude: -83.80378,
      name: "Jersey",
      population: 146,
    },
  ];
  assert.equal(
    selectOpenMeteoLocationCandidateV1("Jersey", realJerseyResults, {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    }),
    undefined,
  );

  // 3. End-to-end buildWeatherTools verification across all 6 UK nations & Crown Dependencies:
  const makeForecast = () => {
    const hours = Array.from({ length: 48 }, (_, idx) => {
      const day = idx < 24 ? "2026-12-29" : "2026-12-30";
      return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
    });
    return Response.json({
      current: {
        apparent_temperature: 7,
        temperature_2m: 9,
        time: "2026-12-29T12:00",
        weather_code: 2,
        wind_speed_10m: 15,
      },
      daily: {
        precipitation_probability_max: [15, 25],
        temperature_2m_max: [10, 11],
        temperature_2m_min: [5, 6],
        time: ["2026-12-29", "2026-12-30"],
        weather_code: [2, 2],
        wind_speed_10m_max: [18, 20],
      },
      hourly: {
        apparent_temperature: hours.map(() => 7),
        precipitation_probability: hours.map(() => 15),
        temperature_2m: hours.map(() => 9),
        time: hours,
        weather_code: hours.map(() => 2),
        wind_speed_10m: hours.map(() => 15),
      },
    });
  };

  const geocodingFixtures: Readonly<
    Record<string, readonly OpenMeteoGeocodingResultV1[]>
  > = {
    belfast: [
      {
        admin1: "Northern Ireland",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA",
        latitude: 54.59682,
        longitude: -5.92541,
        name: "Belfast",
        population: 345418,
      },
    ],
    cardiff: [
      {
        admin1: "Wales",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA",
        latitude: 51.48,
        longitude: -3.18,
        name: "Cardiff",
        population: 447287,
      },
    ],
    douglas: [
      {
        country: "Isle of Man",
        country_code: "IM",
        feature_code: "PPLC",
        latitude: 54.15,
        longitude: -4.48333,
        name: "Douglas",
        population: 26997,
      },
    ],
    edinburgh: [
      {
        admin1: "Scotland",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA",
        latitude: 55.95206,
        longitude: -3.19648,
        name: "Edinburgh",
        population: 506520,
      },
    ],
    guernsey: [
      {
        admin1: "Wyoming",
        country: "United States",
        country_code: "US",
        feature_code: "PPL",
        latitude: 42.26969,
        longitude: -104.74163,
        name: "Guernsey",
        population: 1130,
      },
    ],
    "isle of man": [],
    jersey: realJerseyResults,
    "northern ireland": [],
    "saint helier": [
      {
        country: "Jersey",
        country_code: "JE",
        feature_code: "PPLC",
        latitude: 49.18804,
        longitude: -2.10491,
        name: "Saint Helier",
        population: 35822,
      },
    ],
    "saint peter port": [
      {
        country: "Guernsey",
        country_code: "GG",
        feature_code: "PPLC",
        latitude: 49.45981,
        longitude: -2.53527,
        name: "Saint Peter Port",
        population: 18958,
      },
    ],
    scotland: [
      {
        admin1: "South Dakota",
        country: "United States",
        country_code: "US",
        feature_code: "PPL",
        latitude: 43.1497,
        longitude: -97.7167,
        name: "Scotland",
        population: 841,
      },
    ],
    wales: realWalesResults,
  };

  const [nationTool] = buildWeatherTools({
    fetchImplementation: async (input) => {
      const parsedUrl = new URL(String(input));
      if (parsedUrl.hostname === "geocoding-api.open-meteo.com") {
        const key = (parsedUrl.searchParams.get("name") ?? "").toLowerCase();
        return Response.json({ results: geocodingFixtures[key] ?? [] });
      }
      return makeForecast();
    },
  });
  assert.ok(nationTool);

  const expectedCards: readonly [string, string][] = [
    ["Wales", "Wales (Cardiff forecast)"],
    ["Scotland", "Scotland (Edinburgh forecast)"],
    ["Northern Ireland", "Northern Ireland (Belfast forecast)"],
    ["Jersey", "Jersey (St Helier)"],
    ["Guernsey", "Guernsey (St Peter Port)"],
    ["Isle of Man", "Isle of Man (Douglas)"],
  ];
  for (const [query, expectedLocation] of expectedCards) {
    const res = await nationTool.execute(
      {
        day: "tomorrow",
        location: query,
        preferredCountryCode: "GB",
        rejectForeignOnlyIfUnspecified: true,
        requireExactNameMatch: true,
      },
      undefined,
    );
    assert.equal(res.status, "success", `Expected success for "${query}"`);
    const cardMatch = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(res.content);
    assert.ok(cardMatch?.[1]);
    const parsedCard = JSON.parse(cardMatch[1]) as { location: string };
    assert.equal(parsedCard.location, expectedLocation);
    assert.equal(res.content.includes("Wales, England"), false);
    assert.equal(res.content.includes("Jersey City"), false);
  }
});

test("Wave 9 SP #2: direct AI weather.forecast({ location: 'Cornwall' | 'Lake District' }) with GB preference and default rejectForeignOnlyIfUnspecified: false uses UK fallbacks instead of Ontario or California", async () => {
  const makeForecast = () => {
    const hours = Array.from({ length: 48 }, (_, idx) => {
      const day = idx < 24 ? "2026-12-29" : "2026-12-30";
      return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
    });
    return Response.json({
      current: {
        apparent_temperature: 6,
        temperature_2m: 8,
        time: "2026-12-29T12:00",
        weather_code: 2,
        wind_speed_10m: 14,
      },
      daily: {
        precipitation_probability_max: [15, 25],
        temperature_2m_max: [9, 10],
        temperature_2m_min: [4, 5],
        time: ["2026-12-29", "2026-12-30"],
        weather_code: [2, 3],
        wind_speed_10m_max: [18, 22],
      },
      hourly: {
        apparent_temperature: hours.map(() => 6),
        precipitation_probability: hours.map(() => 15),
        temperature_2m: hours.map(() => 8),
        time: hours,
        weather_code: hours.map(() => 2),
        wind_speed_10m: hours.map(() => 16),
      },
    });
  };

  const geoLookups: string[] = [];
  const [directTool] = buildWeatherTools({
    fetchImplementation: async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "geocoding-api.open-meteo.com") {
        const name = url.searchParams.get("name") ?? "";
        geoLookups.push(name);
        if (name.toLowerCase() === "cornwall") {
          return Response.json({
            results: [
              {
                admin1: "Ontario",
                country: "Canada",
                country_code: "CA",
                feature_code: "PPL",
                latitude: 45.018,
                longitude: -74.728,
                name: "Cornwall",
                population: 47845,
              },
            ],
          });
        }
        if (name.toLowerCase() === "lake district") {
          return Response.json({
            results: [
              {
                admin1: "California",
                country: "United States",
                country_code: "US",
                feature_code: "PPL",
                latitude: 38.77,
                longitude: -120.03,
                name: "Lake District",
                population: 1200,
              },
            ],
          });
        }
        if (name.toLowerCase() === "truro") {
          return Response.json({
            results: [
              {
                admin1: "England",
                admin2: "Cornwall",
                country: "United Kingdom",
                country_code: "GB",
                feature_code: "PPLA2",
                latitude: 50.26526,
                longitude: -5.05436,
                name: "Truro",
                population: 21555,
              },
            ],
          });
        }
        if (name.toLowerCase() === "keswick") {
          return Response.json({
            results: [
              {
                admin1: "England",
                admin2: "Cumbria",
                country: "United Kingdom",
                country_code: "GB",
                feature_code: "PPL",
                latitude: 54.6013,
                longitude: -3.1347,
                name: "Keswick",
                population: 4821,
              },
            ],
          });
        }
      }
      return makeForecast();
    },
  });
  assert.ok(directTool);

  const extractLocation = (content: string) => {
    const match = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(content);
    assert.ok(match?.[1]);
    return (JSON.parse(match[1]) as { location: string }).location;
  };

  // Direct AI tool calls omit rejectForeignOnlyIfUnspecified (defaults to false!):
  const cornwallDirect = await directTool.execute(
    { location: "Cornwall", preferredCountryCode: "GB" },
    undefined,
  );
  assert.equal(cornwallDirect.status, "success");
  assert.equal(
    extractLocation(cornwallDirect.content),
    "Cornwall (Truro forecast)",
  );
  assert.equal(cornwallDirect.content.includes("Ontario"), false);

  const lakeDistrictDirect = await directTool.execute(
    { location: "Lake District", preferredCountryCode: "GB" },
    undefined,
  );
  assert.equal(lakeDistrictDirect.status, "success");
  assert.equal(
    extractLocation(lakeDistrictDirect.content),
    "Lake District (Keswick forecast)",
  );
  assert.equal(lakeDistrictDirect.content.includes("California"), false);

  // Explicit foreign qualifier still works when requested:
  const cornwallCanada = await directTool.execute(
    { location: "Cornwall, Ontario", preferredCountryCode: "GB" },
    undefined,
  );
  assert.equal(cornwallCanada.status, "success");
  assert.ok(cornwallCanada.content.includes("Ontario"));
});

test("weather.forecast answers for a named day or the weekend, not just the next three days", async () => {
  // 30 December 2026 is a Wednesday.
  const today = "2026-12-30";
  assert.equal(resolveWeatherDayIndexV1("today", today), 0);
  assert.equal(resolveWeatherDayIndexV1("tomorrow", today), 1);
  assert.equal(resolveWeatherDayIndexV1("wednesday", today), 0);
  assert.equal(resolveWeatherDayIndexV1("tuesday", today), 6);
  assert.equal(resolveWeatherDayIndexV1("weekend", today), 3);
  assert.equal(resolveWeatherDayIndexV1("weekend", "2027-01-02"), 0);
  assert.equal(resolveWeatherDayIndexV1("weekend", "2027-01-03"), 0);
  assert.equal(resolveWeatherDayIndexV1("weekend", undefined), 0);

  const dates = Array.from({ length: 7 }, (_, day) =>
    new Date(Date.UTC(2026, 11, 30 + day)).toISOString().slice(0, 10),
  );
  const perHour = <T>(value: (day: number) => T): T[] =>
    dates.flatMap((_, day) => Array.from({ length: 24 }, () => value(day)));
  const forecast =
    (days: number): typeof fetch =>
    async (input) => {
      const url = String(input);
      if (url.includes("geocoding-api")) {
        return Response.json({
          results: [
            {
              admin1: "England",
              country: "United Kingdom",
              country_code: "GB",
              latitude: 53.96,
              longitude: -1.08,
              name: "York",
            },
          ],
        });
      }
      assert.equal(new URL(url).searchParams.get("forecast_days"), "7");
      const slots = days * 24;
      return Response.json({
        current: { temperature_2m: 1, time: "2026-12-30T12:00" },
        daily: {
          precipitation_probability_max: dates.map(() => 5).slice(0, days),
          temperature_2m_max: dates.map((_, day) => 10 + day).slice(0, days),
          temperature_2m_min: dates.map((_, day) => day).slice(0, days),
          time: dates.slice(0, days),
          weather_code: dates.map(() => 0).slice(0, days),
        },
        hourly: {
          precipitation_probability: perHour(() => 5).slice(0, slots),
          temperature_2m: perHour((day) => 10 + day).slice(0, slots),
          time: dates
            .flatMap((date) =>
              Array.from(
                { length: 24 },
                (_, hour) => `${date}T${String(hour).padStart(2, "0")}:00`,
              ),
            )
            .slice(0, slots),
          weather_code: perHour(() => 0).slice(0, slots),
          wind_speed_10m: perHour(() => 5).slice(0, slots),
        },
      });
    };
  const ask = async (day: string, days = 7) => {
    const [tool] = buildWeatherTools({
      fetchImplementation: forecast(days),
      regionalPreferences: { regionCountry: "GB", unitSystem: "uk" },
    });
    return tool!.execute({ day, location: "York" }, undefined);
  };
  const weekend = await ask("weekend");
  assert.equal(weekend.status, "success");
  // Saturday 2 January is the fourth day: 3 to 13 degrees.
  assert.match(weekend.content, /"tempRangeC":"3–13°C"/u);
  assert.match(weekend.content, /cover each remaining day of this weekend/u);
  assert.match(weekend.content, /\n- [^\n]*Sun[^\n]*4°C–14°C/u);
  assert.equal((await ask("saturday", 3)).status, "error");
});
