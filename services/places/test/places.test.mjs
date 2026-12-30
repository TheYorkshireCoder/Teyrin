import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { unstable_dev } from "wrangler";

import { TileArchive, tileId } from "../dist/pmtiles.js";
import { readQuestion } from "../dist/wikipedia.js";
import { bytesReader, makeMap, serveMap, startUpstream } from "./helpers.mjs";

const MAP = makeMap([
  { text: "world", x: 0, y: 0, z: 0 },
  // Four tiles of open sea stored once.
  { run: 4, text: "sea", x: 0, y: 0, z: 1 },
  { text: "tokyo", x: 14_552, y: 6_451, z: 14 },
  { text: "sydney", x: 15_073, y: 9_831, z: 14 },
  { text: "corner", x: 32_767, y: 32_767, z: 15 },
]);
const unzip = (bytes) => bytes && gunzipSync(bytes).toString();

test("tiles are numbered the way the map format says", () => {
  // Examples from the PMTiles specification.
  assert.equal(tileId(0, 0, 0), 0);
  assert.equal(tileId(1, 0, 0), 1);
  assert.equal(tileId(1, 0, 1), 2);
  assert.equal(tileId(1, 1, 1), 3);
  assert.equal(tileId(1, 1, 0), 4);
  assert.equal(tileId(2, 0, 0), 5);
  assert.equal(tileId(12, 3_423, 1_763), 19_078_479);
});

test("a tile is found with a few small reads, and gaps are gaps", async () => {
  const { read, reads } = bytesReader(MAP);
  const map = new TileArchive(read);
  assert.equal(unzip(await map.tile(14, 14_552, 6_451)), "tokyo");
  assert.equal(unzip(await map.tile(14, 15_073, 9_831)), "sydney");
  assert.equal(unzip(await map.tile(15, 32_767, 32_767)), "corner");
  assert.equal(unzip(await map.tile(1, 1, 0)), "sea");
  assert.equal(await map.tile(14, 0, 0), undefined);
  assert.equal(await map.tile(16, 0, 0), undefined);
  const before = reads.length;
  await map.tile(14, 14_552, 6_451);
  assert.equal(reads.length, before + 1, "the index is read once");
});

test("a file that is not a map is refused, and can be tried again", async () => {
  let file = Buffer.alloc(200);
  const map = new TileArchive(async (offset, length) =>
    file.subarray(offset, offset + length),
  );
  await assert.rejects(map.tile(0, 0, 0), /not a version 3/u);
  file = MAP;
  assert.equal(unzip(await map.tile(0, 0, 0)), "world");
});

test("only the apps' own kinds of place question are let through", () => {
  const ask = (text) => readQuestion(new URLSearchParams(text))?.toString();
  assert.equal(
    ask("list=search&action=query&srsearch=K%C3%B6ln&format=json&srlimit=3"),
    "action=query&format=json&list=search&srlimit=3&srsearch=K%C3%B6ln",
  );
  assert.equal(
    ask("action=query&coprop=type&format=json&prop=coordinates&titles=X"),
    "action=query&coprop=type&format=json&prop=coordinates&titles=X",
  );
  for (const refused of [
    "action=edit&format=json&titles=X",
    "action=query&format=json&titles=X&callback=run",
    "action=query&format=json&titles=X&titles=Y",
    "action=query&format=json&prop=revisions&titles=X",
    "action=query&format=json&titles=",
    "action=query&coprop=other&format=json&titles=X",
    `action=query&format=json&titles=${"x".repeat(1_601)}`,
    "action=query&format=json&__proto__=1",
    "format=json&titles=X",
  ]) {
    assert.equal(ask(refused), undefined, refused);
  }
});

/** The service itself, in Cloudflare's own runtime, on this computer. */
async function startService(vars) {
  const worker = await unstable_dev(
    fileURLToPath(new URL("../dist/worker.js", import.meta.url)),
    {
      config: fileURLToPath(new URL("../wrangler.toml", import.meta.url)),
      experimental: {
        disableExperimentalWarning: true,
        testMode: true,
        testScheduled: true,
      },
      ip: "127.0.0.1",
      local: true,
      logLevel: "none",
      persist: false,
      vars,
    },
  );
  const origin = `http://127.0.0.1:${worker.port}`;
  const ask = (path, init) => fetch(`${origin}${path}`, init);
  return {
    ask,
    build: async () => (await (await ask("/health")).json()).map,
    stop: () => worker.stop(),
  };
}

test("the map is copied over several runs, then left alone", async () => {
  const big = makeMap([{ text: "world", x: 0, y: 0, z: 0 }], {
    pad: 12 * 1_024 * 1_024,
  });
  const day = (back) =>
    new Date(Date.now() - back * 24 * 60 * 60_000)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "");
  let failing = true;
  const send = serveMap(big, {
    // Yesterday's map is not out yet.
    missing: ({ url }) => url.includes(day(1)),
  });
  const upstream = await startUpstream((request, response) => {
    // One piece drops out the first time round.
    if (failing && /bytes=5242880-/u.test(request.headers.range ?? "")) {
      return response.writeHead(500).end();
    }
    return send(request, response);
  });
  const service = await startService({
    MAP_PART_BYTES: String(5 * 1_024 * 1_024),
    MAP_SOURCE: upstream.origin,
  });
  try {
    await service.ask("/__scheduled");
    assert.equal(await service.build(), null, "a half map is never used");
    const firstRun = upstream.requests.length;
    failing = false;
    await service.ask("/__scheduled");
    assert.equal(await service.build(), day(2));
    assert.equal(
      upstream.requests.length,
      firstRun + 1,
      "only the missing piece is fetched again",
    );
    assert.equal(await (await service.ask("/v1/tiles/0/0/0")).text(), "world");
    await service.ask("/__scheduled");
    assert.equal(upstream.requests.length, firstRun + 1);
  } finally {
    await service.stop();
    upstream.stop();
  }
});

test("the running service sends tiles and shares each place answer", async () => {
  let wikipedia = (response) =>
    response
      .writeHead(200, { "Content-Type": "application/json" })
      .end('{"query":{"search":[{"title":"Köln"}]}}');
  const map = serveMap(MAP);
  const upstream = await startUpstream((request, response) =>
    request.url.startsWith("/w/")
      ? wikipedia(response)
      : map(request, response),
  );
  const { ask, build, stop } = await startService({
    MAP_SOURCE: upstream.origin,
    WIKIPEDIA_ORIGIN: upstream.origin,
  });
  const tileAt = "/v1/tiles/14/14552/6451";
  const question = (name) =>
    `/v1/wikipedia/de?action=query&format=json&list=search&srlimit=3&srsearch=${name}`;
  const asked = () =>
    upstream.requests.filter(({ url }) => url.startsWith("/w/")).length;
  try {
    assert.equal((await ask(tileAt)).status, 503, "no map yet");
    assert.equal((await ask("/__scheduled")).status, 200);
    assert.notEqual(await build(), null);

    const tile = await ask(tileAt);
    assert.equal(tile.status, 200);
    assert.equal(await tile.text(), "tokyo");
    assert.match(tile.headers.get("cache-control"), /max-age=604800/u);
    assert.equal((await ask("/v1/tiles/14/0/0")).status, 204);
    assert.equal((await ask("/v1/tiles/14/16384/0")).status, 404);
    assert.equal((await ask("/v1/tiles/16/0/0")).status, 404);

    const first = await ask(question("K%C3%B6ln"));
    assert.equal(first.status, 200);
    assert.equal((await first.json()).query.search[0].title, "Köln");
    // The same question in another order is the same question.
    const again = await ask(
      "/v1/wikipedia/de?srsearch=K%C3%B6ln&srlimit=3&list=search&format=json&action=query",
    );
    assert.equal(again.status, 200);
    assert.equal(asked(), 1);
    const [{ headers }] = upstream.requests.filter(({ url }) =>
      url.startsWith("/w/"),
    );
    assert.match(headers["user-agent"], /^TeyrinPlaces/u);
    assert.equal(headers["x-forwarded-for"], undefined);

    assert.equal((await ask("/v1/wikipedia/de?action=edit")).status, 400);
    assert.equal((await ask("/v1/other")).status, 404);
    assert.equal((await ask(tileAt, { method: "POST" })).status, 405);
    assert.equal(
      (await ask(tileAt, { headers: { Origin: "https://example.com" } }))
        .status,
      403,
    );

    // "Too busy" comes with a 200. Try once more, and never keep it.
    const good = wikipedia;
    const tooBusy = (response) =>
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end('{"error":{"code":"cirrussearch-too-busy-error"}}');
    let before = asked();
    wikipedia = tooBusy;
    const failed = await ask(question("Oslo"));
    assert.equal(failed.headers.get("cache-control"), "no-store");
    assert.ok((await failed.json()).error);
    assert.equal(asked(), before + 2);
    wikipedia = (response) => {
      wikipedia = good;
      tooBusy(response);
    };
    const recovered = await ask(question("Oslo"));
    assert.ok((await recovered.json()).query);
    assert.equal(asked(), before + 4);
    before = asked();

    // Told to slow down: say so, and do not ask again meanwhile.
    wikipedia = (response) =>
      response.writeHead(429, { "Retry-After": "120" }).end();
    const busy = await ask(question("Lima"));
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get("retry-after"), "120");
    assert.equal((await ask(question("Quito"))).status, 503);
    assert.equal(asked(), before + 1);
    assert.equal((await ask(question("K%C3%B6ln"))).status, 200);
  } finally {
    await stop();
    upstream.stop();
  }
});
