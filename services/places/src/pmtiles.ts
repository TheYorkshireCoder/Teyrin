/**
 * Reads single tiles out of one big PMTiles (version 3) file, fetching only
 * the few kilobytes each tile needs.
 * Format: https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md
 */
const HEADER_BYTES = 127;
const FIRST_READ_BYTES = 16_384;
const GZIP = 2;
const VECTOR_TILE = 1;
const MAX_DEPTH = 4;
const MAX_KEPT_DIRECTORIES = 64;

export type ReadRange = (
  offset: number,
  length: number,
) => Promise<Uint8Array | undefined>;

interface Directory {
  readonly ids: Float64Array;
  readonly lengths: Float64Array;
  readonly offsets: Float64Array;
  readonly runs: Float64Array;
}

interface Header {
  readonly leavesOffset: number;
  readonly maxZoom: number;
  readonly minZoom: number;
  readonly root: Directory;
  readonly tilesOffset: number;
}

/** Tiles are numbered along a Hilbert curve, one zoom level after another. */
export function tileId(z: number, x: number, y: number): number {
  let id = (4 ** z - 1) / 3;
  let tx = x;
  let ty = y;
  for (let side = 2 ** (z - 1); side >= 1; side /= 2) {
    const rx = (tx & side) > 0 ? 1 : 0;
    const ry = (ty & side) > 0 ? 1 : 0;
    id += side * side * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        tx = side - 1 - (tx & (side - 1));
        ty = side - 1 - (ty & (side - 1));
      }
      [tx, ty] = [ty, tx];
    }
  }
  return id;
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function parseDirectory(bytes: Uint8Array): Directory {
  let at = 0;
  const next = () => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = bytes[at];
      if (byte === undefined) throw new Error("The map index is cut short.");
      at += 1;
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
  };
  const count = next();
  if (count > bytes.length) throw new Error("The map index is not valid.");
  const column = () => new Float64Array(count);
  const [ids, runs, lengths, offsets] = [
    column(),
    column(),
    column(),
    column(),
  ];
  let id = 0;
  for (let i = 0; i < count; i += 1) ids[i] = id += next();
  for (let i = 0; i < count; i += 1) runs[i] = next();
  for (let i = 0; i < count; i += 1) lengths[i] = next();
  for (let i = 0; i < count; i += 1) {
    const value = next();
    offsets[i] =
      value === 0 && i > 0 ? offsets[i - 1]! + lengths[i - 1]! : value - 1;
  }
  return { ids, lengths, offsets, runs };
}

/** The last entry that starts at or before this tile. */
function findEntry(directory: Directory, id: number): number {
  let low = 0;
  let high = directory.ids.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (directory.ids[middle]! <= id) low = middle + 1;
    else high = middle - 1;
  }
  return high;
}

export class TileArchive {
  readonly #directories = new Map<number, Promise<Directory>>();
  #header: Promise<Header> | undefined;
  readonly #read: ReadRange;

  public constructor(read: ReadRange) {
    this.#read = read;
  }

  /** The gzipped vector tile, or undefined where the map has nothing. */
  public async tile(
    z: number,
    x: number,
    y: number,
  ): Promise<Uint8Array | undefined> {
    this.#header ??= this.#readHeader();
    const header = await this.#header.catch((error: unknown) => {
      this.#header = undefined;
      throw error;
    });
    if (z < header.minZoom || z > header.maxZoom) return undefined;
    const id = tileId(z, x, y);
    let directory = header.root;
    for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
      const index = findEntry(directory, id);
      if (index < 0) return undefined;
      const run = directory.runs[index]!;
      const offset = directory.offsets[index]!;
      const length = directory.lengths[index]!;
      if (run > 0) {
        return id < directory.ids[index]! + run
          ? this.#bytes(header.tilesOffset + offset, length)
          : undefined;
      }
      directory = await this.#leaf(header.leavesOffset + offset, length);
    }
    return undefined;
  }

  async #bytes(offset: number, length: number): Promise<Uint8Array> {
    const bytes = await this.#read(offset, length);
    if (!bytes || bytes.length < length) {
      throw new Error("The map file is shorter than its index says.");
    }
    return bytes;
  }

  #leaf(offset: number, length: number): Promise<Directory> {
    const known = this.#directories.get(offset);
    if (known) {
      // Used again, so it is the last to be dropped.
      this.#directories.delete(offset);
      this.#directories.set(offset, known);
      return known;
    }
    const started = this.#bytes(offset, length)
      .then(gunzip)
      .then(parseDirectory);
    started.catch(() => this.#directories.delete(offset));
    this.#directories.set(offset, started);
    if (this.#directories.size > MAX_KEPT_DIRECTORIES) {
      this.#directories.delete(this.#directories.keys().next().value!);
    }
    return started;
  }

  async #readHeader(): Promise<Header> {
    const bytes = await this.#read(0, FIRST_READ_BYTES);
    if (
      !bytes ||
      bytes.length < HEADER_BYTES ||
      new TextDecoder().decode(bytes.subarray(0, 7)) !== "PMTiles" ||
      bytes[7] !== 3
    ) {
      throw new Error("This is not a version 3 PMTiles file.");
    }
    if (bytes[97] !== GZIP || bytes[98] !== GZIP || bytes[99] !== VECTOR_TILE) {
      throw new Error("The map must hold gzipped vector tiles.");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const number = (at: number) => Number(view.getBigUint64(at, true));
    const rootOffset = number(8);
    const rootLength = number(16);
    const root =
      rootOffset + rootLength <= bytes.length
        ? bytes.subarray(rootOffset, rootOffset + rootLength)
        : await this.#bytes(rootOffset, rootLength);
    return {
      leavesOffset: number(40),
      maxZoom: bytes[101]!,
      minZoom: bytes[100]!,
      root: parseDirectory(await gunzip(root)),
      tilesOffset: number(56),
    };
  }
}
