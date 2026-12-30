/**
 * Draws Teyrin's own map: small tiles of shapes (Mapbox vector tiles, with
 * Protomaps' layers of OpenStreetMap data) on a canvas, in the app's colours.
 */
export const VECTOR_TILE_MAX_ZOOM = 15;

type Geometry = Uint32Array | readonly number[];

interface Feature {
  readonly geometry: Geometry;
  readonly properties: Readonly<Record<string, string | number | boolean>>;
  readonly type: number;
}

interface Layer {
  readonly extent: number;
  readonly features: readonly Feature[];
}

class Reader {
  at = 0;
  readonly #bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get done(): boolean {
    return this.at >= this.#bytes.length;
  }

  varint(): number {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = this.#bytes[this.at];
      if (byte === undefined) throw new Error("The map tile is cut short.");
      this.at += 1;
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
  }

  bytes(): Uint8Array {
    const length = this.varint();
    const start = this.at;
    this.at += length;
    if (this.at > this.#bytes.length) {
      throw new Error("The map tile is cut short.");
    }
    return this.#bytes.subarray(start, this.at);
  }

  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.at += 8;
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.at += 4;
    else throw new Error("The map tile is not valid.");
  }
}

const text = new TextDecoder();

function readNumbers(bytes: Uint8Array): number[] {
  const reader = new Reader(bytes);
  const values: number[] = [];
  while (!reader.done) values.push(reader.varint());
  return values;
}

function readValue(bytes: Uint8Array): string | number | boolean {
  const reader = new Reader(bytes);
  let value: string | number | boolean = "";
  while (!reader.done) {
    const key = reader.varint();
    const field = key >> 3;
    const view = () => new DataView(bytes.buffer, bytes.byteOffset + reader.at);
    if (field === 1) value = text.decode(reader.bytes());
    else if (field === 2) {
      value = view().getFloat32(0, true);
      reader.at += 4;
    } else if (field === 3) {
      value = view().getFloat64(0, true);
      reader.at += 8;
    } else if (field === 4 || field === 5) value = reader.varint();
    else if (field === 6) {
      const raw = reader.varint();
      value = raw % 2 === 0 ? raw / 2 : -(raw + 1) / 2;
    } else if (field === 7) value = reader.varint() === 1;
    else reader.skip(key & 7);
  }
  return value;
}

function readLayer(bytes: Uint8Array): readonly [string, Layer] {
  const reader = new Reader(bytes);
  let name = "";
  let extent = 4_096;
  const keys: string[] = [];
  const values: (string | number | boolean)[] = [];
  const raw: Uint8Array[] = [];
  while (!reader.done) {
    const key = reader.varint();
    const field = key >> 3;
    if (field === 1) name = text.decode(reader.bytes());
    else if (field === 2) raw.push(reader.bytes());
    else if (field === 3) keys.push(text.decode(reader.bytes()));
    else if (field === 4) values.push(readValue(reader.bytes()));
    else if (field === 5) extent = reader.varint();
    else reader.skip(key & 7);
  }
  const features = raw.map((entry): Feature => {
    const part = new Reader(entry);
    let type = 0;
    let geometry: Geometry = [];
    const properties: Record<string, string | number | boolean> = {};
    while (!part.done) {
      const key = part.varint();
      const field = key >> 3;
      if (field === 2) {
        const tags = readNumbers(part.bytes());
        for (let i = 0; i + 1 < tags.length; i += 2) {
          const label = keys[tags[i]!];
          const value = values[tags[i + 1]!];
          if (label !== undefined && value !== undefined) {
            properties[label] = value;
          }
        }
      } else if (field === 3) type = part.varint();
      else if (field === 4) geometry = readNumbers(part.bytes());
      else part.skip(key & 7);
    }
    return { geometry, properties, type };
  });
  return [name, { extent, features }];
}

export function readVectorTile(bytes: Uint8Array): ReadonlyMap<string, Layer> {
  const reader = new Reader(bytes);
  const layers = new Map<string, Layer>();
  while (!reader.done) {
    const key = reader.varint();
    if (key >> 3 === 3) {
      const [name, layer] = readLayer(reader.bytes());
      layers.set(name, layer);
    } else reader.skip(key & 7);
  }
  return layers;
}

/** Walks the pen through a shape. Positions run from 0 to 1 across a tile. */
function trace(
  geometry: Geometry,
  extent: number,
  pen: {
    readonly close: () => void;
    readonly line: (x: number, y: number) => void;
    readonly move: (x: number, y: number) => void;
  },
): void {
  let x = 0;
  let y = 0;
  for (let i = 0; i < geometry.length;) {
    const command = geometry[i]!;
    i += 1;
    const kind = command & 7;
    if (kind === 7) {
      pen.close();
      continue;
    }
    if (kind !== 1 && kind !== 2) return;
    for (let n = command >> 3; n > 0 && i + 1 < geometry.length; n -= 1) {
      const dx = geometry[i]!;
      const dy = geometry[i + 1]!;
      i += 2;
      x += (dx >>> 1) ^ -(dx & 1);
      y += (dy >>> 1) ^ -(dy & 1);
      if (kind === 1) pen.move(x / extent, y / extent);
      else pen.line(x / extent, y / extent);
    }
  }
}

const GREEN = new Set([
  "allotments",
  "camp_site",
  "cemetery",
  "dog_park",
  "forest",
  "garden",
  "golf_course",
  "grass",
  "grassland",
  "meadow",
  "national_park",
  "nature_reserve",
  "orchard",
  "park",
  "pitch",
  "playground",
  "protected_area",
  "recreation_ground",
  "scrub",
  "village_green",
  "wood",
  "zoo",
]);
const SAND = new Set(["beach", "sand"]);
const ROAD_KINDS = ["path", "minor_road", "major_road", "highway"] as const;
type RoadKind = (typeof ROAD_KINDS)[number];

interface PlaceLabel {
  readonly fromZoom: number;
  readonly name: string;
  readonly rank: number;
  readonly size: number;
  readonly toZoom: number;
  readonly x: number;
  readonly y: number;
}

interface RoadLabel {
  readonly fromZoom: number;
  readonly length: number;
  readonly name: string;
  readonly x1: number;
  readonly x2: number;
  readonly y1: number;
  readonly y2: number;
}

/** One tile, made ready once so that dragging the map stays smooth. */
export interface PreparedTile {
  readonly borders: Path2D;
  readonly buildings: Path2D;
  readonly ferries: Path2D;
  readonly green: Path2D;
  readonly land: Path2D;
  readonly places: readonly PlaceLabel[];
  readonly rails: Path2D;
  readonly rivers: Path2D;
  readonly roadNames: readonly RoadLabel[];
  readonly roads: Readonly<Record<RoadKind, Path2D>>;
  readonly sand: Path2D;
  readonly water: Path2D;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const PLACE_STYLES: Readonly<
  Record<string, Pick<PlaceLabel, "fromZoom" | "size" | "toZoom">>
> = {
  city: { fromZoom: 3, size: 14, toZoom: 15 },
  country: { fromZoom: 2, size: 13, toZoom: 6 },
  hamlet: { fromZoom: 14, size: 11, toZoom: 18 },
  neighbourhood: { fromZoom: 14, size: 11, toZoom: 18 },
  quarter: { fromZoom: 13, size: 11, toZoom: 18 },
  suburb: { fromZoom: 12, size: 11, toZoom: 18 },
  town: { fromZoom: 9, size: 13, toZoom: 16 },
  village: { fromZoom: 11, size: 12, toZoom: 18 },
};

/** The name in the reader's language where the map has one. */
export function nameFor(
  properties: Readonly<Record<string, unknown>>,
  language: string,
): string | undefined {
  const own = properties["name"];
  const chosen =
    properties[`name:${language}`] ??
    // A name in letters the reader may not know. English is the usual bridge.
    (properties["script"] ? properties["name:en"] : undefined) ??
    own;
  return typeof chosen === "string" && chosen.trim()
    ? chosen.trim()
    : undefined;
}

export function prepareTile(
  bytes: Uint8Array,
  at: { readonly x: number; readonly y: number; readonly z: number },
  language: string,
): PreparedTile {
  const layers = readVectorTile(bytes);
  const path = () => new Path2D();
  const tile = {
    borders: path(),
    buildings: path(),
    ferries: path(),
    green: path(),
    land: path(),
    rails: path(),
    rivers: path(),
    roads: {
      highway: path(),
      major_road: path(),
      minor_road: path(),
      path: path(),
    },
    sand: path(),
    water: path(),
  };
  const each = (
    name: string,
    draw: (feature: Feature, kind: string) => Path2D | undefined,
  ) => {
    const layer = layers.get(name);
    if (!layer) return;
    for (const feature of layer.features) {
      const target = draw(feature, String(feature.properties["kind"] ?? ""));
      if (!target) continue;
      trace(feature.geometry, layer.extent, {
        close: () => target.closePath(),
        line: (x, y) => target.lineTo(x, y),
        move: (x, y) => target.moveTo(x, y),
      });
    }
  };
  const area = (feature: Feature) => feature.type === 3;
  const ground = (feature: Feature, kind: string) =>
    !area(feature)
      ? undefined
      : GREEN.has(kind)
        ? tile.green
        : SAND.has(kind)
          ? tile.sand
          : undefined;
  each("earth", (feature) => (area(feature) ? tile.land : undefined));
  each("landcover", ground);
  each("landuse", ground);
  each("water", (feature) => (area(feature) ? tile.water : tile.rivers));
  each("buildings", (feature, kind) =>
    area(feature) && kind !== "address" ? tile.buildings : undefined,
  );
  each("boundaries", (_feature, kind) =>
    kind === "country" || kind === "region" ? tile.borders : undefined,
  );
  each("roads", (feature, kind) => {
    if (feature.type !== 2) return undefined;
    if (kind === "rail") {
      // Stretches under a town would look like railways on its streets.
      return feature.properties["is_tunnel"] ? undefined : tile.rails;
    }
    if (kind === "ferry") return tile.ferries;
    return Object.hasOwn(tile.roads, kind)
      ? tile.roads[kind as RoadKind]
      : undefined;
  });

  const places: PlaceLabel[] = [];
  const placeLayer = layers.get("places");
  for (const { geometry, properties } of placeLayer?.features ?? []) {
    const kind = String(properties["kind"]);
    const detail = String(properties["kind_detail"] ?? kind);
    const style =
      PLACE_STYLES[kind === "country" ? kind : detail] ??
      (kind === "macrohood" ? PLACE_STYLES["quarter"] : undefined);
    const name = nameFor(properties, language);
    if (!style || !name) continue;
    const rank = Number(properties["population_rank"] ?? 0);
    trace(geometry, placeLayer!.extent, {
      close: () => undefined,
      line: () => undefined,
      move: (x, y) => {
        // Outside the tile's own edge its neighbour has the same label.
        if (x < 0 || y < 0 || x >= 1 || y >= 1) return;
        places.push({ ...style, name, rank: rank + style.size, x, y });
      },
    });
  }

  const roadNames: RoadLabel[] = [];
  const roadLayer = layers.get("roads");
  for (const { geometry, properties, type } of roadLayer?.features ?? []) {
    const kind = String(properties["kind"]);
    if (type !== 2 || !Object.hasOwn(tile.roads, kind) || kind === "path") {
      continue;
    }
    const name = nameFor(properties, language);
    if (!name) continue;
    let lastX = 0;
    let lastY = 0;
    let best: Omit<RoadLabel, "fromZoom" | "name"> | undefined;
    trace(geometry, roadLayer!.extent, {
      close: () => undefined,
      line: (x, y) => {
        const length = Math.hypot(x - lastX, y - lastY);
        if (!best || length > best.length) {
          best = { length, x1: lastX, x2: x, y1: lastY, y2: y };
        }
        lastX = x;
        lastY = y;
      },
      move: (x, y) => {
        lastX = x;
        lastY = y;
      },
    });
    if (best) {
      const fromZoom = kind === "minor_road" ? 16 : 14;
      roadNames.push({ ...best, fromZoom, name });
    }
  }
  return { ...at, ...tile, places, roadNames };
}

export interface MapColours {
  readonly border: string;
  readonly building: string;
  readonly font: string;
  readonly green: string;
  readonly halo: string;
  readonly label: string;
  readonly land: string;
  readonly quietLabel: string;
  readonly rail: string;
  readonly road: string;
  readonly roadEdge: string;
  readonly roadMajor: string;
  readonly sand: string;
  readonly water: string;
}

export function readMapColours(element: Element): MapColours {
  const style = getComputedStyle(element);
  const token = (name: string) =>
    style.getPropertyValue(`--teyrin-map-${name}`).trim();
  return {
    border: token("border"),
    building: token("building"),
    font: style.fontFamily,
    green: token("green"),
    halo: token("land"),
    label: token("label"),
    land: token("land"),
    quietLabel: token("quiet-label"),
    rail: token("rail"),
    road: token("road"),
    roadEdge: token("road-edge"),
    roadMajor: token("road-major"),
    sand: token("sand"),
    water: token("water"),
  };
}

function roadWidth(kind: RoadKind, zoom: number): number {
  const at15 = { highway: 7, major_road: 5, minor_road: 2.6, path: 0.9 }[kind];
  return Math.max(kind === "path" ? 0 : 0.5, at15 * 1.45 ** (zoom - 15));
}

interface Box {
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
}

/** `left` and `top` are the corner of the view on the whole world map. */
export function drawVectorMap(
  context: CanvasRenderingContext2D,
  tiles: readonly PreparedTile[],
  view: {
    readonly colours: MapColours;
    readonly height: number;
    readonly left: number;
    /** Places the words must leave clear, such as the numbered pins. */
    readonly pins: readonly { readonly x: number; readonly y: number }[];
    readonly scale: number;
    readonly top: number;
    readonly width: number;
    readonly zoom: number;
  },
): void {
  const { colours, height, scale, width, zoom } = view;
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);
  context.lineCap = "round";
  context.lineJoin = "round";
  const placed = tiles.map((tile) => {
    const size = 256 * 2 ** (zoom - tile.z);
    return {
      size,
      tile,
      x: tile.x * size - view.left,
      y: tile.y * size - view.top,
    };
  });
  const onEach = (draw: (tile: PreparedTile, size: number) => void) => {
    for (const { size, tile, x, y } of placed) {
      context.setTransform(
        size * scale,
        0,
        0,
        size * scale,
        x * scale,
        y * scale,
      );
      draw(tile, size);
    }
  };
  const fill = (colour: string, pick: (tile: PreparedTile) => Path2D) => {
    context.fillStyle = colour;
    onEach((tile) => context.fill(pick(tile)));
  };
  const stroke = (
    colour: string,
    lineWidth: number,
    pick: (tile: PreparedTile) => Path2D,
    dash: readonly number[] = [],
  ) => {
    if (lineWidth <= 0) return;
    context.strokeStyle = colour;
    onEach((tile, size) => {
      context.lineWidth = lineWidth / size;
      context.setLineDash(dash.map((length) => length / size));
      context.stroke(pick(tile));
    });
    context.setLineDash([]);
  };

  context.fillStyle = colours.water;
  onEach(() => context.fillRect(0, 0, 1, 1));
  fill(colours.land, (tile) => tile.land);
  fill(colours.sand, (tile) => tile.sand);
  fill(colours.green, (tile) => tile.green);
  fill(colours.water, (tile) => tile.water);
  stroke(
    colours.water,
    Math.max(0.8, 1.6 * 1.4 ** (zoom - 14)),
    (tile) => tile.rivers,
  );
  if (zoom >= 14) fill(colours.building, (tile) => tile.buildings);
  stroke(colours.rail, 1, (tile) => tile.ferries, [5, 4]);
  if (zoom >= 15) {
    stroke(
      colours.roadEdge,
      roadWidth("path", zoom),
      (tile) => tile.roads.path,
      [3, 2],
    );
  }
  const drivable = ROAD_KINDS.filter(
    (kind) => kind !== "path" && (kind !== "minor_road" || zoom >= 12),
  );
  for (const kind of drivable) {
    stroke(
      colours.roadEdge,
      roadWidth(kind, zoom) + 1.4,
      (tile) => tile.roads[kind],
    );
  }
  for (const kind of drivable) {
    stroke(
      kind === "highway" ? colours.roadMajor : colours.road,
      roadWidth(kind, zoom),
      (tile) => tile.roads[kind],
    );
  }
  if (zoom >= 10) stroke(colours.rail, 1.2, (tile) => tile.rails);
  stroke(colours.border, 1.2, (tile) => tile.borders, [5, 3]);

  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.textAlign = "center";
  context.textBaseline = "middle";
  const taken: Box[] = view.pins.map(({ x, y }) => ({
    bottom: y + 16,
    left: x - 16,
    right: x + 16,
    top: y - 16,
  }));
  const claim = (box: Box): boolean => {
    if (
      box.left < 2 ||
      box.top < 2 ||
      box.right > width - 2 ||
      box.bottom > height - 2 ||
      taken.some(
        (other) =>
          box.left < other.right &&
          box.right > other.left &&
          box.top < other.bottom &&
          box.bottom > other.top,
      )
    ) {
      return false;
    }
    taken.push(box);
    return true;
  };
  const write = (name: string, x: number, y: number) => {
    context.strokeStyle = colours.halo;
    context.lineWidth = 3;
    context.strokeText(name, x, y);
    context.fillText(name, x, y);
  };

  const labels = placed
    .flatMap(({ size, tile, x, y }) =>
      tile.places
        .filter((label) => zoom >= label.fromZoom && zoom <= label.toZoom)
        .map((label) => ({
          label,
          x: x + label.x * size,
          y: y + label.y * size,
        })),
    )
    .sort((a, b) => b.label.rank - a.label.rank);
  for (const { label, x, y } of labels) {
    const important = label.size >= 13;
    context.font = `${important ? 600 : 500} ${label.size}px ${colours.font}`;
    context.fillStyle = important ? colours.label : colours.quietLabel;
    const half = context.measureText(label.name).width / 2 + 4;
    const tall = label.size / 2 + 3;
    if (
      claim({
        bottom: y + tall,
        left: x - half,
        right: x + half,
        top: y - tall,
      })
    ) {
      write(label.name, x, y);
    }
  }

  context.font = `500 10px ${colours.font}`;
  context.fillStyle = colours.quietLabel;
  const named = new Set<string>();
  const roads = placed
    .flatMap(({ size, tile, x, y }) =>
      tile.roadNames
        .filter((road) => zoom >= road.fromZoom && road.length * size > 40)
        .map((road) => ({ road, size, x, y })),
    )
    .sort((a, b) => b.road.length * b.size - a.road.length * a.size);
  for (const { road, size, x, y } of roads) {
    if (named.has(road.name) || named.size >= 24) continue;
    const wide = context.measureText(road.name).width;
    if (road.length * size < wide + 8) continue;
    const middleX = x + ((road.x1 + road.x2) / 2) * size;
    const middleY = y + ((road.y1 + road.y2) / 2) * size;
    let angle = Math.atan2(road.y2 - road.y1, road.x2 - road.x1);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle < -Math.PI / 2) angle += Math.PI;
    const halfX = (Math.abs(Math.cos(angle)) * wide) / 2 + 6;
    const halfY = (Math.abs(Math.sin(angle)) * wide) / 2 + 6;
    if (
      !claim({
        bottom: middleY + halfY,
        left: middleX - halfX,
        right: middleX + halfX,
        top: middleY - halfY,
      })
    ) {
      continue;
    }
    named.add(road.name);
    context.save();
    context.translate(middleX, middleY);
    context.rotate(angle);
    write(road.name, 0, 0);
    context.restore();
  }
}
