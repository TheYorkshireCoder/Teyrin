import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

import {
  isCodingPlanRequest,
  resolveAutoChatMode,
} from "../src/main/chat-auto-mode.js";
import {
  createMapTileStoreV1,
  parseMapTileRequestV1,
} from "../src/main/map-tiles.js";
import {
  buildPlaceMapCardV1,
  fetchNearbyPlacesV1,
  findSettlementsV1,
  mapForAnswerV1,
  matchPlacesInAnswerV1,
  resetPlaceMapStateForTestsV1,
} from "../src/main/place-map.js";
import {
  askPlacesServiceV1,
  placesServiceAddressV1,
  PLACES_SERVICE_URL,
  usePlacesServiceV1,
  withPlacesServiceV1,
} from "../src/main/places-service.js";
import {
  mergeValidatedRichCardsIntoReply,
  phoneReadableAnswerV1,
} from "../src/main/rich-answer-cards.js";
import {
  isWikipediaPausedV1,
  noteWikipediaResponseV1,
  resetWikipediaPauseForTestsV1,
} from "../src/main/wikipedia-pause.js";
import { extractTownSubjectV1 } from "../src/main/town-subject.js";

beforeEach(() => {
  resetPlaceMapStateForTestsV1();
  resetWikipediaPauseForTestsV1();
  usePlacesServiceV1(undefined);
});

const HEXHAM = {
  language: "en",
  places: [
    { lat: 54.971, lon: -2.102, title: "Hexham Abbey" },
    { lat: 54.9711, lon: -2.0995, title: "Hexham Old Gaol" },
    { lat: 54.97, lon: -2.101, title: "Hexham" },
    { lat: 54.96, lon: -2.12, title: "Battle of Hexham" },
    { lat: 54.975, lon: -2.02, title: "Corbridge" },
  ],
  town: "Hexham",
};

const json = (query: unknown) =>
  new Response(JSON.stringify({ query }), { status: 200 });

test("a town is found in outing questions, and a person never is", () => {
  const expected: readonly (readonly [string, string | undefined])[] = [
    ["What is there to do in Hexham", "Hexham"],
    ["Plan a 3 day trip to Edinburgh with two kids aged 6 and 9", "Edinburgh"],
    ["places to eat in newcastle upon tyne tomorrow", "Newcastle upon Tyne"],
    ["Plan a weekend in York", "York"],
    ["trip to Priya's", undefined],
    ["visiting my mum in Leeds", undefined],
    ["things to do in the garden", undefined],
    ["a day in court", undefined],
    ["Fix the bug in the parser", undefined],
  ];
  for (const [prompt, town] of expected) {
    assert.equal(extractTownSubjectV1(prompt)?.town, town, prompt);
  }
});

test("the same question works in other languages", () => {
  const expected: readonly (readonly [string, string, string])[] = [
    ["¿Qué ver en Sevilla con niños?", "es", "Sevilla"],
    ["Que faire à Lyon ce week-end ?", "fr", "Lyon"],
    ["Was kann man in Köln machen?", "de", "Köln"],
    ["Cosa vedere a Firenze", "it", "Firenze"],
    ["O que fazer em Lisboa", "pt", "Lisboa"],
    ["Wat te doen in Utrecht", "nl", "Utrecht"],
    ["東京で何をする？", "ja", "東京"],
    ["京都の観光スポット", "ja", "京都"],
    ["서울에서 할 일", "ko", "서울"],
    ["北京有什么好玩的", "zh", "北京"],
  ];
  for (const [prompt, language, town] of expected) {
    const subject = extractTownSubjectV1(prompt);
    assert.equal(subject?.language, language, prompt);
    assert.equal(subject?.town.toLowerCase(), town.toLowerCase(), prompt);
  }
});

test("a state or country picks between towns of the same name", () => {
  const subject = extractTownSubjectV1(
    "What is there to do in Cambridge, Massachusetts?",
  );
  assert.equal(subject?.town, "Cambridge");
  assert.equal(subject?.region, "Massachusetts");
});

test("only places the answer names are pinned, in the order it names them", () => {
  const matched = matchPlacesInAnswerV1(
    "Drive to **Corbridge**, or see the **Old Gaol** then **Hexham Abbey**. The Battle of Hexham was in 1464.",
    HEXHAM,
  );
  assert.deepEqual(
    matched.map((place) => place.title),
    ["Corbridge", "Hexham Old Gaol", "Hexham Abbey"],
  );
});

test("the map sends only the town, and is remembered", async () => {
  const asked: string[] = [];
  const fetchImplementation = (async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url.search);
    if (url.searchParams.get("list") === "geosearch") {
      return json({
        geosearch: HEXHAM.places.map(({ lat, lon, title }) => ({
          lat,
          lon,
          title,
        })),
      });
    }
    return json({
      pages: [{ index: 1, title: "Hexham" }],
    });
  }) as typeof fetch;
  const options = { fetchImplementation };
  const found = await findSettlementsV1(
    { language: "en", town: "Hexham" },
    options,
  );
  assert.deepEqual(found, ["Hexham"]);
  const nearby = await fetchNearbyPlacesV1("Hexham", "en", "Hexham", options);
  assert.equal(nearby?.places.length, 5);
  await fetchNearbyPlacesV1("Hexham", "en", "Hexham", options);
  assert.equal(asked.length, 2);
  assert.match(asked[0]!, /gsrsearch=Hexham&/u);
});

test("towns are known by Wikipedia's own mark, whatever the language", async () => {
  const fetchImplementation = (async (input: string | URL) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "ru.wikipedia.org");
    return json({
      pages: [
        { description: "футбольный клуб", index: 1, title: "Казань (клуб)" },
        { coordinates: [{ type: "city" }], index: 2, title: "Казань" },
        { coordinates: [{ type: "city" }], index: 3, title: "Самара" },
      ],
    });
  }) as typeof fetch;
  assert.deepEqual(
    await findSettlementsV1(
      { language: "ru", town: "Казани" },
      { fetchImplementation },
    ),
    ["Казань"],
  );
});

test("names are found in writing that has no spaces", () => {
  const matched = matchPlacesInAnswerV1(
    "まず清水寺を見て、次に伏見稲荷大社へ行きます。",
    {
      language: "ja",
      places: [
        { lat: 34.99, lon: 135.78, title: "清水寺" },
        { lat: 34.96, lon: 135.77, title: "伏見稲荷大社" },
        { lat: 35.01, lon: 135.76, title: "京都市" },
      ],
      town: "京都市",
    },
  );
  assert.deepEqual(
    matched.map((place) => place.title),
    ["清水寺", "伏見稲荷大社"],
  );
});

test("the answer's own places settle which town was meant", async () => {
  const england = {
    language: "en",
    places: [{ lat: 52.2, lon: 0.12, title: "King's College Chapel" }],
    town: "Cambridge",
  };
  const fetchImplementation = (async (input: string | URL) =>
    new URL(String(input)).searchParams.get("list") === "geosearch"
      ? json({
          geosearch: [
            { lat: 42.374, lon: -71.116, title: "Harvard Yard" },
            { lat: 42.363, lon: -71.087, title: "MIT Museum" },
          ],
        })
      : json({ pages: [] })) as typeof fetch;
  const card = await mapForAnswerV1(
    "Walk through Harvard Yard, then see the MIT Museum.",
    { language: "en", town: "Cambridge" },
    ["Cambridge", "Cambridge, Massachusetts"],
    england,
    { fetchImplementation },
  );
  assert.match(card?.blockText ?? "", /Harvard Yard/u);
});

test("the shared server is asked first, and Wikipedia when it cannot help", async () => {
  usePlacesServiceV1("https://places.example/");
  const asked: string[] = [];
  let broken = false;
  const fetchImplementation = (async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url.hostname);
    return url.hostname === "places.example" && broken
      ? new Response("", { status: 503 })
      : json({ pages: [] });
  }) as typeof fetch;
  const shared = withPlacesServiceV1(fetchImplementation);
  const question = "https://fr.wikipedia.org/w/api.php?action=query";
  await shared(question);
  assert.deepEqual(asked, ["places.example"]);
  broken = true;
  await shared(question);
  await shared(question);
  assert.deepEqual(
    asked.slice(1),
    ["places.example", "fr.wikipedia.org", "fr.wikipedia.org"],
    "a server in trouble is left alone",
  );
  asked.length = 0;
  await shared("https://example.com/w/api.php");
  assert.deepEqual(asked, ["example.com"]);
});

test("someone stopping an answer is not taken as a broken server", async () => {
  usePlacesServiceV1("https://places.example");
  const stop = new AbortController();
  stop.abort();
  const fetchImplementation = (async (_input: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return new Response("ok");
  }) as typeof fetch;
  assert.equal(
    await askPlacesServiceV1("/a", {
      fetchImplementation,
      signal: stop.signal,
    }),
    undefined,
  );
  assert.ok(await askPlacesServiceV1("/a", { fetchImplementation }));
});

test("only a developer's own computer can stand in for the server", () => {
  const address = (value: string) =>
    placesServiceAddressV1({ TEYRIN_PLACES_URL: value });
  assert.equal(address("http://127.0.0.1:8799"), "http://127.0.0.1:8799");
  assert.equal(address("https://evil.example"), PLACES_SERVICE_URL);
  assert.equal(address("http://127.0.0.1:1@evil.example"), PLACES_SERVICE_URL);
});

test("after being told to slow down, Wikipedia is left alone", async () => {
  let calls = 0;
  const fetchImplementation = (async () => {
    calls += 1;
    return new Response("slow down", { status: 429 });
  }) as typeof fetch;
  await fetchNearbyPlacesV1("Hexham", "en", "Hexham", { fetchImplementation });
  await fetchNearbyPlacesV1("York", "en", "York", { fetchImplementation });
  assert.equal(calls, 1);
});

test("a moment of Wikipedia being too busy does not cost the map", async () => {
  let calls = 0;
  const fetchImplementation = (async () => {
    calls += 1;
    return calls === 1
      ? new Response('{"error":{"code":"cirrussearch-too-busy-error"}}')
      : json({ geosearch: HEXHAM.places });
  }) as typeof fetch;
  const nearby = await fetchNearbyPlacesV1("Hexham", "en", "Hexham", {
    fetchImplementation,
  });
  assert.equal(nearby?.places.length, 5);
  assert.equal(calls, 2);
});

test("the wait Wikipedia asks for is kept, within reason", () => {
  const busy = (after: string) =>
    new Response("", { headers: { "retry-after": after }, status: 429 });
  noteWikipediaResponseV1(busy("120"), 1_000);
  assert.equal(isWikipediaPausedV1(120_000), true);
  assert.equal(isWikipediaPausedV1(122_000), false);
  noteWikipediaResponseV1(busy("999999"), 1_000);
  assert.equal(isWikipediaPausedV1(16 * 60_000), false);
});

test("pictures from anywhere but Wikipedia are dropped, and the map goes last", async () => {
  const card = await buildPlaceMapCardV1(
    "See Hexham Abbey and the Old Gaol.",
    HEXHAM,
    {
      fetchImplementation: (async () =>
        json({
          pages: [
            {
              thumbnail: { source: "https://evil.example/pixel.png" },
              title: "Hexham Abbey",
            },
            {
              description: "Museum",
              thumbnail: { source: "https://upload.wikimedia.org/gaol.jpg" },
              title: "Hexham Old Gaol",
            },
          ],
        })) as typeof fetch,
    },
  );
  assert.ok(card);
  assert.doesNotMatch(card.blockText, /evil/u);
  assert.match(card.blockText, /upload\.wikimedia\.org\/gaol\.jpg/u);
  const merged = mergeValidatedRichCardsIntoReply("First.\n\nSecond.", [card]);
  assert.match(merged, /^First\.\n\nSecond\.\n\n```teyrin-map/u);
  assert.equal(mergeValidatedRichCardsIntoReply(merged, [card]), merged);
});

test("a map written by the model itself is removed", () => {
  assert.equal(
    mergeValidatedRichCardsIntoReply(
      'Here.\n\n```teyrin-map\n{"places":[{"name":"A","lat":1,"lon":1},{"name":"B","lat":2,"lon":2}]}\n```',
      [],
    ),
    "Here.",
  );
});

test("map squares are checked, stored and reused", async () => {
  for (const bad of [
    null,
    { x: 0, y: 0, z: 30 },
    { x: -1, y: 0, z: 5 },
    { x: 32, y: 0, z: 5 },
    { x: 1.5, y: 0, z: 5 },
    { x: "../a", y: 0, z: 5 },
  ]) {
    assert.equal(parseMapTileRequestV1(bad), undefined);
  }
  const directory = await mkdtemp(join(tmpdir(), "teyrin-tiles-"));
  try {
    let calls = 0;
    let now = Date.now();
    let working = true;
    const { picture: load } = createMapTileStoreV1({
      directory,
      fetchImplementation: (async (url: string) => {
        calls += 1;
        assert.equal(url, "https://tile.openstreetmap.org/5/3/4.png");
        return working
          ? new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]))
          : new Response("<html>", { status: 200 });
      }) as typeof fetch,
      now: () => now,
    });
    const tile = { x: 3, y: 4, z: 5 };
    const [first, second] = await Promise.all([load(tile), load(tile)]);
    assert.match(first!, /^data:image\/png;base64,/u);
    assert.equal(second, first);
    assert.equal(await load(tile), first);
    assert.equal(calls, 1);
    now += 8 * 24 * 60 * 60 * 1_000;
    working = false;
    assert.equal(await load(tile), first, "an old copy beats a hole");
    assert.equal(calls, 2);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("the shapes of Teyrin's own map are stored small and come back whole", async () => {
  usePlacesServiceV1("https://places.example");
  const directory = await mkdtemp(join(tmpdir(), "teyrin-tiles-"));
  try {
    const asked: string[] = [];
    const shapes = new Uint8Array(5_000).fill(7);
    const { shapes: load } = createMapTileStoreV1({
      directory,
      fetchImplementation: (async (url: string) => {
        asked.push(url);
        // The open sea has no shapes in it at all.
        return url.endsWith("/5/0/0")
          ? new Response(null, { status: 204 })
          : new Response(shapes);
      }) as typeof fetch,
    });
    assert.deepEqual(await load({ x: 3, y: 4, z: 5 }), shapes);
    assert.deepEqual(await load({ x: 3, y: 4, z: 5 }), shapes);
    assert.deepEqual(await load({ x: 0, y: 0, z: 5 }), new Uint8Array());
    assert.deepEqual(asked, [
      "https://places.example/v1/tiles/5/3/4",
      "https://places.example/v1/tiles/5/0/0",
    ]);
    const [stored] = await readdir(directory);
    assert.ok((await stat(join(directory, stored!))).size < 200);
    usePlacesServiceV1(undefined);
    assert.equal(await load({ x: 9, y: 9, z: 5 }), null);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("only software work becomes a plan to approve", () => {
  for (const prompt of [
    "Plan a 3 day trip to Edinburgh with two kids aged 6 and 9",
    "Plan a weekend in York",
    "Make me a meal plan for the week",
    "Create a workout plan for a beginner",
    "Can you plan a birthday party for a 7 year old?",
  ]) {
    assert.equal(resolveAutoChatMode(prompt, false), "ask", prompt);
    assert.notEqual(resolveAutoChatMode(prompt, true), "plan", prompt);
  }
  for (const prompt of [
    "Make a plan to refactor the billing module before editing.",
    "Write a migration plan for the database.",
    "Plan first, then wait for my approval before changing anything.",
  ]) {
    assert.ok(isCodingPlanRequest(prompt, false), prompt);
    assert.equal(resolveAutoChatMode(prompt, true), "plan", prompt);
  }
  assert.equal(resolveAutoChatMode("Plan the next step", true), "plan");
});

test("phones get a table and a list in place of the chart and map code", () => {
  assert.equal(phoneReadableAnswerV1("Plain | answer"), "Plain | answer");
  assert.equal(
    phoneReadableAnswerV1(
      [
        "Prices rose.",
        "```teyrin-chart",
        '{"type":"line","title":"Price","unit":"£","labels":["2024","2025"],"series":[{"name":"UK|GB","values":[1,null]}],"note":"Source: ONS"}',
        "```",
        "Then more.",
      ].join("\n"),
    ),
    "Prices rose.\n**Price** (£)\n\n| | UK\\|GB |\n| --- | ---: |\n| 2024 | 1 |\n| 2025 | – |\n\nSource: ONS\nThen more.",
  );
  assert.equal(
    phoneReadableAnswerV1(
      'See these.\n\n```teyrin-map\n{"title":"York","places":[{"name":"Minster","lat":1,"lon":1,"description":"Church","url":"https://en.wikipedia.org/wiki/York_Minster"},{"name":"Walls","lat":1,"lon":1}]}\n```',
    ),
    "See these.\n\n**York**\n\n1. [Minster](https://en.wikipedia.org/wiki/York_Minster) – Church\n2. Walls",
  );
  assert.equal(
    phoneReadableAnswerV1('Half.\n\n```teyrin-chart\n{"type":"li'),
    "Half.",
  );
});
