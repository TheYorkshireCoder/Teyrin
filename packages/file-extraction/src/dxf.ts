/*
 * CAD drawings in the DXF exchange format, which AutoCAD, Revit, ArchiCAD,
 * BricsCAD, QCAD and most others can save. Everything on the drawing is laid
 * out in one plane, so its layers, blocks, sizes and words can be read, and a
 * page can be drawn from it at a true scale to look at and measure.
 */
import type { ExtractedUnit, ExtractionResult } from "./types.js";

const MAX_GROUPS = 12_000_000;
const MAX_POINTS = 1_500_000;
const MAX_DEPTH = 12;

type Matrix = readonly [number, number, number, number, number, number];
type Point = readonly [number, number];
type Group = readonly [code: number, value: string];

interface Entity {
  readonly children: readonly Entity[];
  readonly groups: readonly Group[];
  readonly type: string;
}
export interface DxfPathV1 {
  readonly closed: boolean;
  readonly layer: string;
  readonly points: readonly Point[];
}
export interface DxfTextV1 {
  readonly angle: number;
  readonly at: Point;
  readonly height: number;
  readonly layer: string;
  readonly text: string;
}
export interface DxfDrawingV1 {
  readonly blocks: ReadonlyMap<string, number>;
  readonly cut: boolean;
  readonly dimensions: readonly {
    readonly size: number;
    readonly text: string;
  }[];
  /** Kinds of thing that are on the drawing but not laid out here. */
  readonly ignored: ReadonlyMap<string, number>;
  /** Millimetres in one drawing unit. */
  readonly millimetres: number;
  readonly paths: readonly DxfPathV1[];
  readonly texts: readonly DxfTextV1[];
  readonly unitName: string;
  readonly unitStated: boolean;
}

const UNITS: Readonly<Record<number, readonly [string, number]>> = {
  1: ["inches", 25.4],
  10: ["yards", 914.4],
  14: ["decimetres", 100],
  2: ["feet", 304.8],
  21: ["US survey feet", 304.800_61],
  4: ["millimetres", 1],
  5: ["centimetres", 10],
  6: ["metres", 1_000],
  7: ["kilometres", 1_000_000],
};
/** What Windows calls the alphabets, as DXF files before 2007 are written. */
const CODE_PAGES: Readonly<Record<string, string>> = {
  "1361": "euc-kr",
  "874": "windows-874",
  "932": "shift_jis",
  "936": "gb18030",
  "949": "euc-kr",
  "950": "big5",
};

const head = (bytes: Uint8Array) =>
  Buffer.from(bytes.subarray(0, 8_192)).toString("latin1");

export function isDxf(bytes: Uint8Array): boolean {
  return /^(?:\uFEFF|ï»¿)?(?:\s*999\r?\n[^\n]*\n)*\s*0\r?\n\s*SECTION\s*\r?\n/u.test(
    head(bytes),
  );
}

function decode(bytes: Uint8Array): string {
  const start = head(bytes);
  const version = /\$ACADVER\s+1\s+AC(\d+)/u.exec(start)?.[1];
  const page = /\$DWGCODEPAGE\s+3\s+(?:ANSI_|DOS)?(\w+)/iu.exec(start)?.[1];
  if (!version || Number(version) >= 1021)
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      // Some programs say 2007 and write the older way.
    }
  const label =
    CODE_PAGES[page ?? ""] ??
    (/^125[0-8]$/u.test(page ?? "") ? `windows-${page}` : "windows-1252");
  return new TextDecoder(label).decode(bytes);
}

function readGroups(text: string): Group[] {
  const groups: Group[] = [];
  let at = 0;
  const line = () => {
    const end = text.indexOf("\n", at);
    const value = text.slice(at, end < 0 ? undefined : end);
    at = end < 0 ? text.length : end + 1;
    return value.endsWith("\r") ? value.slice(0, -1) : value;
  };
  while (at < text.length) {
    const code = Number.parseInt(line(), 10);
    if (Number.isNaN(code)) continue;
    groups.push([code, line()]);
    if (groups.length > MAX_GROUPS)
      throw new TypeError("This DXF file is too large to read.");
  }
  return groups;
}

const first = (entity: Entity, code: number): string | undefined =>
  entity.groups.find((one) => one[0] === code)?.[1];
const numberOf = (entity: Entity, code: number, usual = 0): number => {
  const value = Number.parseFloat(first(entity, code) ?? "");
  return Number.isFinite(value) ? value : usual;
};

/** Entities one after another; what belongs to a polyline or insert is its child. */
function readEntities(groups: readonly Group[]): Entity[] {
  const flat: { groups: Group[]; type: string }[] = [];
  for (const group of groups)
    if (group[0] === 0) flat.push({ groups: [], type: group[1].trim() });
    else flat.at(-1)?.groups.push(group);
  const made: Entity[] = [];
  let holder: Entity[] | undefined;
  for (const one of flat) {
    if (one.type === "SEQEND") {
      holder = undefined;
      continue;
    }
    if (holder && (one.type === "VERTEX" || one.type === "ATTRIB")) {
      holder.push({ ...one, children: [] });
      continue;
    }
    holder = undefined;
    const children: Entity[] = [];
    if (
      one.type === "POLYLINE" ||
      (one.type === "INSERT" &&
        one.groups.some(([code, value]) => code === 66 && value.trim() === "1"))
    )
      holder = children;
    made.push({ ...one, children });
  }
  return made;
}

const times = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const moved = (m: Matrix, x: number, y: number): Point => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];
const RADIANS = Math.PI / 180;

/** Points along an arc, close enough that a length is right to 0.1%. */
function arc(
  x: number,
  y: number,
  radius: number,
  from: number,
  sweep: number,
): [number, number][] {
  const steps = Math.max(2, Math.ceil(Math.abs(sweep) / (5 * RADIANS)));
  return Array.from({ length: steps + 1 }, (_, step) => {
    const angle = from + (sweep * step) / steps;
    return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];
  });
}

/** Corners joined by lines, or by arcs where a corner has a bulge. */
function bulged(
  corners: readonly {
    readonly bulge: number;
    readonly x: number;
    readonly y: number;
  }[],
  closed: boolean,
): [number, number][] {
  const points: [number, number][] = [];
  corners.forEach((one, index) => {
    points.push([one.x, one.y]);
    const next = corners[index + 1] ?? (closed ? corners[0] : undefined);
    if (!next || !one.bulge) return;
    const sweep = 4 * Math.atan(one.bulge);
    const chord = Math.hypot(next.x - one.x, next.y - one.y);
    if (!chord) return;
    const radius = chord / (2 * Math.sin(sweep / 2));
    const middle = Math.atan2(next.y - one.y, next.x - one.x);
    const from = middle - Math.PI / 2 - sweep / 2;
    const x = one.x - radius * Math.cos(from);
    const y = one.y - radius * Math.sin(from);
    points.push(...arc(x, y, radius, from, sweep).slice(1, -1));
  });
  return points;
}

/** MTEXT and TEXT without their formatting codes. */
function plain(text: string): string {
  return text
    .replace(/\\U\+([0-9A-F]{4})/giu, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    )
    .replace(/\\[Pp](?![a-z]+[\d,;-])/gu, "\n")
    .replace(/\\S([^;^/#]*)[\^/#]\s*([^;]*);/gu, "$1/$2")
    .replace(/\\(?:[ACcFfHhQTWp][^;]*;|[LlOoKkNX~])/gu, (code) =>
      code === "\\~" ? " " : "",
    )
    .replace(/(?<!\\)[{}]/gu, "")
    .replace(/\\([\\{}])/gu, "$1")
    .replace(/%%d/giu, "°")
    .replace(/%%p/giu, "±")
    .replace(/%%c/giu, "Ø")
    .replace(/%%[uok]/giu, "")
    .replace(/[^\S\n]+/gu, " ")
    .trim();
}

export function readDxf(bytes: Uint8Array): DxfDrawingV1 {
  if (head(bytes).startsWith("AutoCAD Binary DXF"))
    throw new TypeError(
      "This is a binary DXF file. Save it again as an ordinary (ASCII) DXF, or as a PDF.",
    );
  const groups = readGroups(decode(bytes));
  const sections = new Map<string, Group[]>();
  let section: Group[] | undefined;
  groups.forEach(([code, value], index) => {
    const name = value.trim();
    if (code === 0 && name === "SECTION") {
      section = [];
      sections.set(groups[index + 1]?.[1].trim() ?? "", section);
    } else if (code === 0 && name === "ENDSEC") section = undefined;
    else section?.push(groups[index]!);
  });

  const header = sections.get("HEADER") ?? [];
  const setting = (name: string) => {
    const at = header.findIndex(
      ([code, value]) => code === 9 && value.trim() === name,
    );
    return at < 0 ? undefined : Number(header[at + 1]?.[1]);
  };
  const stated = UNITS[setting("$INSUNITS") ?? 0];
  const [unitName, millimetres] =
    stated ?? UNITS[setting("$MEASUREMENT") === 0 ? 1 : 4]!;

  // Layers that are switched off or frozen are not on the drawing.
  const hidden = new Set(
    readEntities(sections.get("TABLES") ?? [])
      .filter(
        (one) =>
          one.type === "LAYER" &&
          first(one, 2) !== undefined &&
          (numberOf(one, 62) < 0 || (numberOf(one, 70) & 1) === 1),
      )
      .map((one) => first(one, 2)!.trim()),
  );
  const blocks = new Map<string, { base: Point; entities: Entity[] }>();
  let block: { base: Point; entities: Entity[] } | undefined;
  for (const one of readEntities(sections.get("BLOCKS") ?? []))
    if (one.type === "BLOCK") {
      block = { base: [numberOf(one, 10), numberOf(one, 20)], entities: [] };
      blocks.set((first(one, 2) ?? "").trim(), block);
    } else if (one.type === "ENDBLK") block = undefined;
    else block?.entities.push(one);

  const paths: DxfPathV1[] = [];
  const texts: DxfTextV1[] = [];
  const dimensions: { size: number; text: string }[] = [];
  const placed = new Map<string, number>();
  const ignored = new Map<string, number>();
  let points = 0;
  let cut = false;

  const place = (
    entity: Entity,
    matrix: Matrix,
    around: string,
    depth: number,
  ): void => {
    const own = (first(entity, 8) ?? "0").trim();
    const layer = own === "0" ? around : own;
    if (hidden.has(layer) || cut) return;
    // Seen from below, as mirrored CAD objects are: left becomes right.
    const m: Matrix =
      numberOf(entity, 230, 1) < 0
        ? times(matrix, [-1, 0, 0, 1, 0, 0])
        : matrix;
    const draw = (list: readonly Point[], closed = false) => {
      points += list.length;
      if (points > MAX_POINTS) cut = true;
      else if (list.length > 1)
        paths.push({
          closed,
          layer,
          points: list.map(([x, y]) => moved(m, x, y)),
        });
    };
    const say = (one: Entity, words: string, height: number, angle: number) => {
      const text = plain(words);
      if (!text) return;
      const aligned = numberOf(one, 72) !== 0 && first(one, 11) !== undefined;
      const [x, y] = aligned
        ? [numberOf(one, 11), numberOf(one, 21)]
        : [numberOf(one, 10), numberOf(one, 20)];
      texts.push({
        angle: angle + Math.atan2(m[1], m[0]) / RADIANS,
        at: moved(m, x, y),
        height: height * Math.hypot(m[2], m[3]),
        layer,
        text,
      });
    };
    const x = numberOf(entity, 10);
    const y = numberOf(entity, 20);
    switch (entity.type) {
      case "LINE":
        draw([
          [x, y],
          [numberOf(entity, 11), numberOf(entity, 21)],
        ]);
        break;
      case "CIRCLE":
        draw(arc(x, y, numberOf(entity, 40), 0, 2 * Math.PI), true);
        break;
      case "ARC": {
        const from = numberOf(entity, 50) * RADIANS;
        let sweep = numberOf(entity, 51) * RADIANS - from;
        while (sweep <= 0) sweep += 2 * Math.PI;
        draw(arc(x, y, numberOf(entity, 40), from, sweep));
        break;
      }
      case "ELLIPSE": {
        const [ax, ay] = [numberOf(entity, 11), numberOf(entity, 21)];
        const ratio = numberOf(entity, 40, 1);
        const from = numberOf(entity, 41);
        const sweep = numberOf(entity, 42, 2 * Math.PI) - from;
        draw(
          arc(0, 0, 1, from, sweep).map(([c, s]) => [
            x + ax * c - ay * ratio * s,
            y + ay * c + ax * ratio * s,
          ]),
          Math.abs(sweep) > 2 * Math.PI - 1e-6,
        );
        break;
      }
      case "LWPOLYLINE": {
        const corners: { bulge: number; x: number; y: number }[] = [];
        for (const [code, value] of entity.groups) {
          const number = Number.parseFloat(value) || 0;
          if (code === 10) corners.push({ bulge: 0, x: number, y: 0 });
          else if (code === 20 && corners.length) corners.at(-1)!.y = number;
          else if (code === 42 && corners.length)
            corners.at(-1)!.bulge = number;
        }
        const closed = (numberOf(entity, 70) & 1) === 1;
        draw(bulged(corners, closed), closed);
        break;
      }
      case "POLYLINE": {
        const flags = numberOf(entity, 70);
        // Meshes have corners in no useful order.
        if (flags & (16 | 64)) {
          ignored.set("mesh", (ignored.get("mesh") ?? 0) + 1);
          break;
        }
        const closed = (flags & 1) === 1;
        const corners = entity.children
          .filter((one) => one.type === "VERTEX" && !(numberOf(one, 70) & 16))
          .map((one) => ({
            bulge: numberOf(one, 42),
            x: numberOf(one, 10),
            y: numberOf(one, 20),
          }));
        draw(bulged(corners, closed), closed);
        break;
      }
      case "SPLINE": {
        // The points it was drawn through, or else those that pull it.
        const read = (code: number) => {
          const list: [number, number][] = [];
          for (const [at, value] of entity.groups)
            if (at === code) list.push([Number.parseFloat(value) || 0, 0]);
            else if (at === code + 10 && list.length)
              list.at(-1)![1] = Number.parseFloat(value) || 0;
          return list;
        };
        const through = read(11);
        draw(
          through.length > 1 ? through : read(10),
          (numberOf(entity, 70) & 1) === 1,
        );
        break;
      }
      case "TEXT":
      case "ATTRIB":
        // An attribute can be hidden.
        if (entity.type !== "ATTRIB" || !(numberOf(entity, 70) & 1))
          say(
            entity,
            first(entity, 1) ?? "",
            numberOf(entity, 40, 2.5),
            numberOf(entity, 50),
          );
        break;
      case "MTEXT": {
        const words = entity.groups
          .filter(([code]) => code === 3 || code === 1)
          .map(([, value]) => value)
          .join("");
        const turned =
          first(entity, 11) !== undefined
            ? Math.atan2(numberOf(entity, 21), numberOf(entity, 11)) / RADIANS
            : numberOf(entity, 50);
        say(
          { ...entity, groups: entity.groups.filter(([code]) => code !== 72) },
          words,
          numberOf(entity, 40, 2.5),
          turned,
        );
        break;
      }
      case "DIMENSION": {
        const size = numberOf(entity, 42, Number.NaN);
        const words = plain(first(entity, 1) ?? "");
        const angular = [2, 5].includes(numberOf(entity, 70) & 7);
        if (Number.isFinite(size) && size > 0 && !angular)
          dimensions.push({ size: size * Math.hypot(m[0], m[1]), text: words });
        const drawn = blocks.get((first(entity, 2) ?? "").trim());
        if (drawn && depth < MAX_DEPTH)
          for (const one of drawn.entities) place(one, m, layer, depth + 1);
        break;
      }
      case "INSERT": {
        const name = (first(entity, 2) ?? "").trim();
        for (const one of entity.children) place(one, matrix, layer, depth + 1);
        const used = blocks.get(name);
        if (!used || depth >= MAX_DEPTH) break;
        const turn = numberOf(entity, 50) * RADIANS;
        const wide = numberOf(entity, 41, 1);
        const tall = numberOf(entity, 42, 1);
        const columns = Math.min(500, Math.max(1, numberOf(entity, 70, 1)));
        const rows = Math.min(500, Math.max(1, numberOf(entity, 71, 1)));
        if (!name.startsWith("*"))
          placed.set(name, (placed.get(name) ?? 0) + columns * rows);
        for (let row = 0; row < rows; row += 1)
          for (let column = 0; column < columns; column += 1) {
            const [ox, oy] = [
              column * numberOf(entity, 44),
              row * numberOf(entity, 45),
            ];
            const inside = times(
              times(m, [
                Math.cos(turn),
                Math.sin(turn),
                -Math.sin(turn),
                Math.cos(turn),
                x,
                y,
              ]),
              [
                wide,
                0,
                0,
                tall,
                ox - used.base[0] * wide,
                oy - used.base[1] * tall,
              ],
            );
            for (const one of used.entities)
              place(one, inside, layer, depth + 1);
          }
        break;
      }
      case "ATTDEF":
      case "POINT":
      case "SEQEND":
      case "VIEWPORT":
        break;
      default:
        ignored.set(
          entity.type.toLowerCase(),
          (ignored.get(entity.type.toLowerCase()) ?? 0) + 1,
        );
    }
  };
  const all = readEntities(sections.get("ENTITIES") ?? []);
  const onSheet = (one: Entity) => first(one, 67)?.trim() === "1";
  for (const one of all.filter((entity) => !onSheet(entity)))
    place(one, [1, 0, 0, 1, 0, 0], "0", 0);
  // The title block often sits on a sheet of its own: keep its words.
  const kept = paths.length;
  const sheet = texts.length;
  for (const one of all.filter(onSheet)) place(one, [1, 0, 0, 1, 0, 0], "0", 0);
  paths.length = Math.min(paths.length, kept || paths.length);
  for (let at = sheet; at < texts.length && kept; at += 1)
    texts[at] = { ...texts[at]!, height: 0 };
  return {
    blocks: placed,
    cut,
    dimensions,
    ignored,
    millimetres,
    paths,
    texts,
    unitName,
    unitStated: stated !== undefined,
  };
}

export function pathLengthOf({ closed, points }: DxfPathV1): number {
  let sum = 0;
  for (let at = 1; at < points.length; at += 1)
    sum += Math.hypot(
      points[at]![0] - points[at - 1]![0],
      points[at]![1] - points[at - 1]![1],
    );
  return closed
    ? sum +
        Math.hypot(
          points[0]![0] - points.at(-1)![0],
          points[0]![1] - points.at(-1)![1],
        )
    : sum;
}
export function pathAreaOf({ points }: DxfPathV1): number {
  // From its own first corner: map coordinates are too big to multiply.
  const [ox, oy] = points[0]!;
  let sum = 0;
  points.forEach(([x, y], at) => {
    const [nx, ny] = points[(at + 1) % points.length]!;
    sum += (x - ox) * (ny - oy) - (nx - ox) * (y - oy);
  });
  return Math.abs(sum / 2);
}
/** Closed, or drawn back to where it began. */
const isShape = (path: DxfPathV1): boolean => {
  if (path.points.length < 3) return false;
  if (path.closed) return true;
  const [a, b] = [path.points[0]!, path.points.at(-1)!];
  return (
    path.points.length > 3 &&
    Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6 * (1 + pathLengthOf(path))
  );
};

/** The edges of the drawing, without the odd line left far away from it. */
function edges(drawing: DxfDrawingV1) {
  const read = (axis: 0 | 1) => {
    const values = drawing.paths
      .flatMap((path) => path.points.map((point) => point[axis]))
      .concat(
        drawing.texts
          .filter((one) => one.height > 0)
          .map((one) => one.at[axis]),
      );
    const sorted = Float64Array.from(values).sort();
    if (!sorted.length) return [0, 1] as const;
    const at = (share: number) =>
      sorted[Math.floor((sorted.length - 1) * share)]!;
    const [low, high] = [at(0), at(1)];
    const [inner, outer] = [at(0.01), at(0.99)];
    const usual = outer - inner;
    return usual > 0 && high - low > 20 * usual
      ? ([inner - usual * 0.05, outer + usual * 0.05] as const)
      : ([low, high] as const);
  };
  const [left, right] = read(0);
  const [bottom, top] = read(1);
  return { bottom, left, right, top };
}

export function extractDxf(bytes: Uint8Array): ExtractionResult {
  const drawing = readDxf(bytes);
  const { millimetres: unit, paths, texts } = drawing;
  const metres = (value: number) =>
    ((value * unit) / 1_000).toFixed(3).replace(/\.?0+$/u, "") || "0";
  const square = (value: number) =>
    ((value * unit * unit) / 1_000_000).toFixed(3).replace(/\.?0+$/u, "") ||
    "0";
  const { bottom, left, right, top } = edges(drawing);
  const layers = new Map<
    string,
    { area: number; length: number; lines: number; shapes: number }
  >();
  for (const path of paths) {
    const layer = layers.get(path.layer) ?? {
      area: 0,
      length: 0,
      lines: 0,
      shapes: 0,
    };
    layer.length += pathLengthOf(path);
    if (isShape(path)) {
      layer.shapes += 1;
      layer.area += pathAreaOf(path);
    } else layer.lines += 1;
    layers.set(path.layer, layer);
  }
  const shapes = paths
    .filter(isShape)
    .map((path) => ({ area: pathAreaOf(path), path }))
    .sort((one, other) => other.area - one.area);
  const words = new Map<string, number>();
  for (const { text } of texts) words.set(text, (words.get(text) ?? 0) + 1);
  const parts: [string, readonly string[]][] = [
    [
      "Overview",
      [
        `CAD drawing (DXF), drawn in ${drawing.unitName}${drawing.unitStated ? "" : ", which the file doesn't say: check a known dimension before using any size"}.`,
        `Overall ${metres(right - left)} m wide and ${metres(top - bottom)} m high. Sizes below are at full size, in metres.`,
        "Layers (layer | open lines | closed shapes | total length m | total area of closed shapes m²):",
        ...[...layers]
          .sort((one, other) => one[0].localeCompare(other[0]))
          .map(
            ([name, one]) =>
              `${name} | ${one.lines} | ${one.shapes} | ${metres(one.length)} | ${square(one.area)}`,
          ),
        "A length counts every line on the layer, so a wall drawn with two faces counts twice, and an area counts shapes inside others as well.",
        ...(drawing.ignored.size
          ? [
              `On the drawing but not read: ${[...drawing.ignored].map(([name, count]) => `${count} ${name}`).join(", ")}.`,
            ]
          : []),
      ],
    ],
    [
      "Blocks",
      [...drawing.blocks]
        .sort((one, other) => one[0].localeCompare(other[0]))
        .map(([name, count]) => `${name} × ${count}`),
    ],
    [
      "Closed shapes",
      shapes.slice(0, 200).map(({ area, path }, index) => {
        const { points } = path;
        const x = points.reduce((sum, one) => sum + one[0], 0) / points.length;
        const y = points.reduce((sum, one) => sum + one[1], 0) / points.length;
        // The words written inside it, such as a room's name.
        const inside = texts
          .filter((one) => one.height > 0 && contains(points, one.at))
          .slice(0, 4)
          .map((one) => one.text.replace(/\n/gu, " ").slice(0, 60));
        return `${index + 1}. ${path.layer}: ${square(area)} m², ${metres(pathLengthOf(path))} m round, centre ${metres(x - left)}, ${metres(y - bottom)} m from the lower left${inside.length ? ` (${inside.join("; ")})` : ""}`;
      }),
    ],
    [
      "Dimensions",
      drawing.dimensions
        .slice(0, 1_000)
        .map(
          (one) =>
            `${metres(one.size)} m${one.text && one.text !== "<>" ? ` (written as ${one.text.replaceAll("<>", "the size")})` : ""}`,
        ),
    ],
    [
      "Text",
      [...words]
        .slice(0, 5_000)
        .map(([text, count]) => (count > 1 ? `${text} (× ${count})` : text)),
    ],
  ];
  const units: ExtractedUnit[] = parts.flatMap(([label, lines], index) =>
    lines.length
      ? [
          {
            index: index + 1,
            kind: "section" as const,
            label,
            text: lines.join("\n"),
          },
        ]
      : [],
  );
  const empty = paths.length === 0 && texts.length === 0;
  return {
    status: empty ? "unsupported" : "extracted",
    summary: empty
      ? "CAD drawing with nothing readable on it"
      : `CAD drawing, ${layers.size} layer${layers.size === 1 ? "" : "s"}, in ${drawing.unitName}`,
    units: empty ? [] : units,
    warnings: [
      ...(drawing.unitStated
        ? []
        : [`The drawing does not say its units; ${drawing.unitName} assumed.`]),
      ...(drawing.cut ? ["Only the first part of this drawing was read."] : []),
    ],
  };
}

function contains(points: readonly Point[], [x, y]: Point): boolean {
  let within = false;
  for (
    let at = 0, before = points.length - 1;
    at < points.length;
    before = at, at += 1
  ) {
    const [ax, ay] = points[at]!;
    const [bx, by] = points[before]!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax)
      within = !within;
  }
  return within;
}

const SCALES = [
  1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1_000, 1_250, 2_000, 2_500,
  5_000, 10_000, 20_000, 25_000, 50_000, 100_000,
];
const SHEET = [841, 594] as const;
const EDGE = 15;

/** The drawing as an A1 page at a true scale, to look at and measure. */
export function dxfToPdf(bytes: Uint8Array): Uint8Array | undefined {
  const drawing = readDxf(bytes);
  if (!drawing.paths.length) return undefined;
  const { bottom, left, right, top } = edges(drawing);
  const unit = drawing.millimetres;
  const wide = Math.max((right - left) * unit, 1);
  const high = Math.max((top - bottom) * unit, 1);
  const [across, up] = wide >= high ? SHEET : [SHEET[1], SHEET[0]];
  const need = Math.max(wide / (across - 2 * EDGE), high / (up - 3 * EDGE));
  const scale = SCALES.find((one) => one >= need) ?? Math.ceil(need);
  const points = 72 / 25.4;
  const size = (unit / scale) * points;
  const show = (value: number) => Number(value.toFixed(2)).toString();
  const at = ([x, y]: Point) =>
    `${show((x - left) * size + EDGE * points)} ${show((y - bottom) * size + 2 * EDGE * points)}`;
  // Letters the page's font lacks are drawn as "?"; the text is read apart.
  const letters = (text: string) =>
    [...text]
      .map((letter) => {
        const code = letter.codePointAt(0)!;
        return "\\()".includes(letter)
          ? `\\${letter}`
          : (code >= 32 && code < 127) || (code >= 160 && code < 256)
            ? letter
            : "?";
      })
      .join("");
  const write = (text: string, height: number, angle: number, spot: string) => {
    const [c, s] = [Math.cos(angle * RADIANS), Math.sin(angle * RADIANS)];
    return text
      .split("\n")
      .slice(0, 60)
      .map(
        (line, index) =>
          `BT /F1 ${show(height)} Tf ${show(c)} ${show(s)} ${show(-s)} ${show(c)} ${spot} Tm 0 ${show(-index * height * 1.4)} Td (${letters(line)}) Tj ET`,
      )
      .join("\n");
  };
  const body = [
    "0.4 w 1 J 1 j",
    ...drawing.paths.map(
      ({ closed, points: list }) =>
        `${at(list[0]!)} m ${list
          .slice(1)
          .map((one) => `${at(one)} l`)
          .join(" ")} ${closed ? "s" : "S"}`,
    ),
    ...drawing.texts
      .filter((one) => one.height > 0)
      .map((one) =>
        // Capital letters are about 0.72 of a font's size.
        write(
          one.text,
          Math.max(0.5, (one.height * size) / 0.72),
          one.angle,
          at(one.at),
        ),
      ),
    write(
      `Scale 1:${scale} on A1, drawn by Teyrin from a DXF file in ${drawing.unitName}`,
      9,
      0,
      `${show(EDGE * points)} ${show(EDGE * points)}`,
    ),
  ].join("\n");
  const stream = Buffer.from(body, "latin1");
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${show(across * points)} ${show(up * points)}]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>`,
    `<</Length ${stream.byteLength}>>stream\n${body}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>",
  ];
  const chunks = ["%PDF-1.4\n"];
  let length = chunks[0]!.length;
  const offsets = objects.map((one, index) => {
    const from = length;
    const text = `${index + 1} 0 obj${one}endobj\n`;
    chunks.push(text);
    length += text.length;
    return from;
  });
  chunks.push(
    `xref\n0 6\n0000000000 65535 f \n${offsets.map((one) => `${String(one).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${length}\n%%EOF`,
  );
  return new Uint8Array(Buffer.from(chunks.join(""), "latin1"));
}
