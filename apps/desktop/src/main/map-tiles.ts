import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

import { askPlacesServiceV1 } from "./places-service.js";

// OpenStreetMap's tile rules: name the app, send no referrer, keep each tile
// for at least seven days, and only fetch what is on screen.
const TILE_ORIGIN = "https://tile.openstreetmap.org";
const USER_AGENT = "TeyrinDesktop/1.0 (+https://teyrin.app)";
const KEEP_FOR_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_TILE_BYTES = 256 * 1_024;
const MAX_VECTOR_TILE_BYTES = 4 * 1_024 * 1_024;
const MAX_STORED_TILES = 1_500;
const MAX_ZOOM = 17;
const pack = promisify(gzip);
const unpack = promisify(gunzip);
const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

export interface MapTileRequestV1 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export function parseMapTileRequestV1(
  value: unknown,
): MapTileRequestV1 | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { x, y, z } = value as Record<string, unknown>;
  if (
    !Number.isInteger(z) ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    (z as number) < 2 ||
    (z as number) > MAX_ZOOM
  ) {
    return undefined;
  }
  const side = 2 ** (z as number);
  if ((x as number) < 0 || (y as number) < 0) return undefined;
  if ((x as number) >= side || (y as number) >= side) return undefined;
  return { x: x as number, y: y as number, z: z as number };
}

function toDataUrl(bytes: Buffer): string {
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

export interface MapTileStoreV1 {
  /** A square of OpenStreetMap's own picture map. */
  readonly picture: (request: MapTileRequestV1) => Promise<string | null>;
  /**
   * The shapes in one square of Teyrin's own map. Empty where there is nothing
   * but sea, and null when that map is not available.
   */
  readonly shapes: (request: MapTileRequestV1) => Promise<Uint8Array | null>;
}

export function createMapTileStoreV1(options: {
  readonly directory: string;
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => number;
}): MapTileStoreV1 {
  const now = options.now ?? Date.now;
  let sinceTidy = 0;

  const tidy = async () => {
    const names = await readdir(options.directory);
    if (names.length <= MAX_STORED_TILES) return;
    const aged = await Promise.all(
      names.map(async (name) => ({
        at: (await stat(join(options.directory, name))).mtimeMs,
        name,
      })),
    );
    aged.sort((a, b) => a.at - b.at);
    await Promise.all(
      aged
        .slice(0, names.length - MAX_STORED_TILES)
        .map(({ name }) => rm(join(options.directory, name), { force: true })),
    );
  };

  /** The stored copy while it is fresh, then a new one, then an old one. */
  const load = async (
    path: string,
    fetchBytes: () => Promise<Buffer | undefined>,
  ): Promise<Buffer | undefined> => {
    const file = join(
      options.directory,
      `${createHash("sha256").update(path).digest("hex").slice(0, 32)}${path.slice(path.lastIndexOf("."))}`,
    );
    const stored = await readFile(file).catch(() => undefined);
    if (stored) {
      const info = await stat(file).catch(() => undefined);
      if (info && now() - info.mtimeMs < KEEP_FOR_MS) return stored;
    }
    try {
      const bytes = await fetchBytes();
      if (bytes) {
        await mkdir(options.directory, { recursive: true });
        await writeFile(file, bytes);
        sinceTidy += 1;
        if (sinceTidy >= 100) {
          sinceTidy = 0;
          await tidy();
        }
        return bytes;
      }
    } catch {
      // An old copy is better than a hole in the map.
    }
    return stored;
  };

  const picture = async ({ x, y, z }: MapTileRequestV1) => {
    const path = `${z}/${x}/${y}.png`;
    const bytes = await load(path, async () => {
      const response = await (options.fetchImplementation ?? fetch)(
        `${TILE_ORIGIN}/${path}`,
        {
          headers: { accept: "image/png", "user-agent": USER_AGENT },
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: AbortSignal.timeout(6_000),
        },
      );
      if (!response.ok) return undefined;
      const found = Buffer.from(await response.arrayBuffer());
      return found.length <= MAX_TILE_BYTES &&
        found.subarray(0, 4).equals(PNG_START)
        ? found
        : undefined;
    });
    return bytes ? toDataUrl(bytes) : null;
  };

  const shapes = async ({ x, y, z }: MapTileRequestV1) => {
    const bytes = await load(`${z}/${x}/${y}.mvt`, async () => {
      const response = await askPlacesServiceV1(`/v1/tiles/${z}/${x}/${y}`, {
        fetchImplementation: options.fetchImplementation ?? fetch,
        timeoutMs: 5_000,
      });
      if (!response) return undefined;
      const found = Buffer.from(await response.arrayBuffer());
      return found.length <= MAX_VECTOR_TILE_BYTES
        ? await pack(found)
        : undefined;
    });
    if (!bytes) return null;
    // A plain copy, as a pooled Buffer would send its neighbours along too.
    return new Uint8Array(await unpack(bytes));
  };

  return { picture: shareRequests(picture), shapes: shareRequests(shapes) };
}

/** Two maps asking for the same square at once share one request. */
function shareRequests<Result>(
  load: (request: MapTileRequestV1) => Promise<Result>,
): (request: MapTileRequestV1) => Promise<Result> {
  const inFlight = new Map<string, Promise<Result>>();
  return (request) => {
    const key = `${request.z}/${request.x}/${request.y}`;
    const running = inFlight.get(key);
    if (running) return running;
    const started = load(request).finally(() => inFlight.delete(key));
    inFlight.set(key, started);
    return started;
  };
}
