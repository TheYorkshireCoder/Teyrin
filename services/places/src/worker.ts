import { copyMap, readCurrentMap } from "./map-copy.js";
import { TileArchive } from "./pmtiles.js";
import { isWikipediaLanguage, readQuestion } from "./wikipedia.js";

interface Env {
  readonly LOOKUPS: RateLimit;
  /** Only tests change these three. */
  readonly MAP_PART_BYTES?: string;
  readonly MAP_SOURCE?: string;
  readonly STORE: R2Bucket;
  readonly TILES: RateLimit;
  readonly WIKIPEDIA_ORIGIN?: string;
}

const MAP_SOURCE = "https://build.protomaps.com";
const USER_AGENT = "TeyrinPlaces/1.0 (+https://teyrin.app)";
const TILE_ROUTE = /^\/v1\/tiles\/(\d{1,2})\/(\d{1,5})\/(\d{1,5})$/u;
const WIKIPEDIA_ROUTE = /^\/v1\/wikipedia\/([a-z]{2,3})$/u;
const MAX_ZOOM = 15;
const DAY_SECONDS = 24 * 60 * 60;
const TILE_CACHE = `public, max-age=${7 * DAY_SECONDS}`;
const ANSWER_CACHE = `public, max-age=${DAY_SECONDS}`;
/** Places move slowly. An older answer is still used if Wikipedia is busy. */
const FRESH_FOR_MS = 30 * DAY_SECONDS * 1_000;
const MAX_ANSWER_BYTES = 1_000_000;
const CHECK_MAP_EVERY_MS = 10 * 60_000;

function answer(
  status: number,
  error: string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return Response.json(
    { error },
    { headers: { "Cache-Control": "no-store", ...headers }, status },
  );
}

let open: { archive: TileArchive; checkedAt: number; key: string } | undefined;

async function openMap(env: Env): Promise<TileArchive | undefined> {
  const now = Date.now();
  if (open && now - open.checkedAt < CHECK_MAP_EVERY_MS) return open.archive;
  const current = await readCurrentMap(env.STORE);
  if (!current) return undefined;
  if (open?.key === current.key) {
    open.checkedAt = now;
    return open.archive;
  }
  const { key } = current;
  const archive = new TileArchive(async (offset, length) => {
    const found = await env.STORE.get(key, { range: { length, offset } });
    return found ? new Uint8Array(await found.arrayBuffer()) : undefined;
  });
  open = { archive, checkedAt: now, key };
  return archive;
}

async function sendTile(
  env: Env,
  z: number,
  x: number,
  y: number,
): Promise<Response> {
  if (z > MAX_ZOOM || x >= 2 ** z || y >= 2 ** z) {
    return answer(404, "not_found");
  }
  const archive = await openMap(env);
  if (!archive) return answer(503, "map_not_ready");
  let tile: Uint8Array | undefined;
  try {
    tile = await archive.tile(z, x, y);
  } catch {
    // The map may just have been swapped for a newer one: look again.
    open = undefined;
    tile = await (await openMap(env))?.tile(z, x, y);
  }
  if (!tile) {
    return new Response(null, {
      headers: { "Cache-Control": TILE_CACHE },
      status: 204,
    });
  }
  return new Response(tile as Uint8Array<ArrayBuffer>, {
    encodeBody: "manual",
    headers: {
      "Cache-Control": TILE_CACHE,
      "Content-Encoding": "gzip",
      "Content-Type": "application/vnd.mapbox-vector-tile",
    },
  });
}

let wikipediaQuietUntil = 0;
const RETRY_AFTER_MS = 400;

function isIncomplete(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    return (
      !parsed ||
      typeof parsed !== "object" ||
      "error" in parsed ||
      "warnings" in parsed
    );
  } catch {
    return true;
  }
}

async function sendWikipedia(
  env: Env,
  context: ExecutionContext,
  language: string,
  question: URLSearchParams,
): Promise<Response> {
  const asked = `${language}?${question.toString()}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(asked),
  );
  const key = `wikipedia/${language}/${[...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}.json`;
  const reply = (body: string, keep = true) =>
    new Response(body, {
      headers: {
        "Cache-Control": keep ? ANSWER_CACHE : "no-store",
        "Content-Type": "application/json; charset=utf-8",
      },
    });

  const saved = await env.STORE.get(key);
  if (saved && Date.now() - saved.uploaded.getTime() < FRESH_FOR_MS) {
    return reply(await saved.text());
  }
  const older = async (status: number, wait?: string) =>
    saved
      ? reply(await saved.text())
      : answer(status, "wikipedia_unavailable", {
          ...(wait ? { "Retry-After": wait } : {}),
        });
  const quietFor = Math.ceil((wikipediaQuietUntil - Date.now()) / 1_000);
  if (quietFor > 0) return older(503, String(quietFor));

  const ask = () =>
    fetch(
      `${env.WIKIPEDIA_ORIGIN ?? `https://${language}.wikipedia.org`}/w/api.php?${question.toString()}`,
      {
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(6_000),
      },
    );
  let response: Response;
  let body: string;
  try {
    response = await ask();
    body = await response.text();
    if (response.ok && isIncomplete(body)) {
      // Its search is often too busy for a moment, and says so with a 200.
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
      response = await ask();
      body = await response.text();
    }
  } catch {
    return older(504);
  }
  if (response.status === 429 || response.status === 503) {
    const wait = Math.min(
      900,
      Number(response.headers.get("Retry-After")) || 60,
    );
    wikipediaQuietUntil = Date.now() + wait * 1_000;
    return older(503, String(wait));
  }
  if (!response.ok || body.length > MAX_ANSWER_BYTES) return older(502);
  // An error, or half an answer, is passed on once and never kept.
  if (isIncomplete(body)) return saved ? older(502) : reply(body, false);
  context.waitUntil(env.STORE.put(key, body));
  return reply(body);
}

export default {
  async fetch(request, env, context): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      const map = await readCurrentMap(env.STORE);
      return Response.json({ map: map?.build ?? null, ok: true });
    }
    if (request.method !== "GET") return answer(405, "get_required");
    // Only the Teyrin apps ask here, and none of them is a web page.
    if (request.headers.has("Origin")) return answer(403, "no_web_pages");
    const tile = TILE_ROUTE.exec(url.pathname);
    const language = WIKIPEDIA_ROUTE.exec(url.pathname)?.[1];
    const question =
      language && isWikipediaLanguage(language)
        ? readQuestion(url.searchParams)
        : undefined;
    if (!tile && !language) return answer(404, "not_found");
    if (language && !question) return answer(400, "question_not_allowed");

    const { success } = await (tile ? env.TILES : env.LOOKUPS).limit({
      key: request.headers.get("CF-Connecting-IP") ?? "unknown",
    });
    if (!success) {
      return answer(429, "too_many_requests", { "Retry-After": "60" });
    }

    // Kept close to where people are, in the city that asked.
    const near = new Request(
      `${url.origin}${url.pathname}${question ? `?${question.toString()}` : ""}`,
    );
    const cached = await caches.default.match(near);
    if (cached) return cached;
    const response = tile
      ? await sendTile(env, Number(tile[1]), Number(tile[2]), Number(tile[3]))
      : await sendWikipedia(env, context, language!, question!);
    if (
      response.status === 200 &&
      response.headers.get("Cache-Control") !== "no-store"
    ) {
      context.waitUntil(caches.default.put(near, response.clone()));
    }
    return response;
  },

  async scheduled(_event, env): Promise<void> {
    await copyMap({
      fetch: (input, init) => fetch(input, init),
      now: () => Date.now(),
      ...(env.MAP_PART_BYTES ? { partBytes: Number(env.MAP_PART_BYTES) } : {}),
      source: env.MAP_SOURCE ?? MAP_SOURCE,
      store: env.STORE,
    });
  },
} satisfies ExportedHandler<Env>;
