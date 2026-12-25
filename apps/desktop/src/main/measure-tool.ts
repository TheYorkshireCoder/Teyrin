/**
 * files.measure: lengths, areas and counts taken from a PDF drawing. The
 * model points at places on the page; the points are moved to the nearest
 * drawn corners, and the sums are done here from the drawing's scale.
 */
import type { DataClassification, JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import { DocumentRequestError } from "./chat-tools.js";
import type { PageMeasureV1, PagePointV1 } from "./file-page-view.js";

const POINT: JsonObject = {
  description: "[left, top] in percent of the page from its top left corner.",
  items: { maximum: 100, minimum: 0, type: "number" },
  maxItems: 2,
  minItems: 2,
  type: "array",
};

export const MEASURE_TOOL = {
  description:
    "Measure lengths, areas and counts from a PDF drawing. First look with files.view, closely enough to point at the exact corners. Points are moved to the nearest drawn corner, and the picture that comes back shows what was measured: look at it and correct any shape that missed. Give the scale printed on the drawing, and known with a written dimension from the same view to prove it: sheets are often printed at another size. A written dimension always comes before a measured one.",
  inputSchema: {
    additionalProperties: false,
    properties: {
      fileId: { maxLength: 100, minLength: 6, type: "string" },
      known: {
        additionalProperties: false,
        description: "A dimension written on the drawing, and its two ends.",
        properties: {
          from: POINT,
          millimetres: {
            description:
              "Its length in millimetres (1 ft = 304.8, 1 in = 25.4).",
            minimum: 1,
            type: "number",
          },
          to: POINT,
        },
        required: ["from", "to", "millimetres"],
        type: "object",
      },
      page: { maximum: 100_000, minimum: 1, type: "integer" },
      scale: {
        description:
          "The second number of the scale: 100 for 1:100, 48 for 1/4 inch = 1 foot.",
        maximum: 1_000_000,
        minimum: 0.01,
        type: "number",
      },
      shapes: {
        items: {
          additionalProperties: false,
          properties: {
            kind: {
              description:
                "length along the points, area inside them, or a count of them.",
              enum: ["length", "area", "count"],
              type: "string",
            },
            minus: {
              description: "For an opening: taken off the area total.",
              type: "boolean",
            },
            name: { maxLength: 120, minLength: 1, type: "string" },
            points: { items: POINT, maxItems: 400, minItems: 1, type: "array" },
          },
          required: ["name", "kind", "points"],
          type: "object",
        },
        maxItems: 60,
        minItems: 1,
        type: "array",
      },
    },
    required: ["fileId", "shapes"],
    type: "object",
  } satisfies JsonObject,
  name: "files.measure",
};

export interface MeasureRequestV1 {
  readonly fileId: string;
  readonly known?: { readonly millimetres: number };
  readonly page: number;
  readonly points: readonly (readonly PagePointV1[])[];
  readonly scale?: number;
  readonly shapes: readonly {
    readonly kind: "area" | "count" | "length";
    readonly minus: boolean;
    readonly name: string;
  }[];
}

export type FileMeasurerV1 = (
  fileId: string,
  request: {
    readonly page: number;
    readonly shapes: readonly (readonly PagePointV1[])[];
  },
  signal?: AbortSignal,
) => Promise<
  | {
      readonly classification: DataClassification;
      readonly displayName: string;
      readonly result: PageMeasureV1 | undefined;
    }
  | undefined
>;

const fail = (message: string): never => {
  throw new DocumentRequestError(message);
};
function point(value: unknown, where: string): PagePointV1 {
  const [left, top] = Array.isArray(value) ? (value as unknown[]) : [];
  if (
    typeof left !== "number" ||
    typeof top !== "number" ||
    !(left >= 0 && left <= 100 && top >= 0 && top <= 100)
  )
    return fail(`${where} must be [left, top], each from 0 to 100.`);
  return [left, top];
}

export function readMeasureRequest(raw: JsonObject): MeasureRequestV1 {
  const list = (value: unknown): readonly unknown[] => {
    if (typeof value === "string" && value.trimStart().startsWith("["))
      try {
        value = JSON.parse(value) as unknown;
      } catch {
        return [];
      }
    return Array.isArray(value) ? value : [];
  };
  const shapes = list(raw["shapes"]);
  if (shapes.length === 0 || shapes.length > 60)
    fail("Give 1 to 60 shapes to measure.");
  const points: PagePointV1[][] = [];
  const read = shapes.map((one, index) => {
    const shape = (one ?? {}) as Record<string, unknown>;
    const where = `shapes[${index}]`;
    const kind = shape["kind"];
    if (kind !== "area" && kind !== "count" && kind !== "length")
      return fail(`${where}.kind must be length, area or count.`);
    const own = list(shape["points"]).map((value, at) =>
      point(value, `${where}.points[${at}]`),
    );
    const least = kind === "area" ? 3 : kind === "length" ? 2 : 1;
    if (own.length < least || own.length > 400)
      fail(`${where} needs ${least} to 400 points.`);
    points.push(own);
    return {
      kind: kind as "area" | "count" | "length",
      minus: shape["minus"] === true,
      name:
        typeof shape["name"] === "string" && shape["name"].trim()
          ? shape["name"].trim().slice(0, 120)
          : `Shape ${index + 1}`,
    };
  });
  const known = raw["known"] as Record<string, unknown> | undefined;
  const real = known?.["millimetres"];
  if (known) {
    if (typeof real !== "number" || !(real > 0))
      fail("known.millimetres must be the written length in millimetres.");
    points.push([
      point(known["from"], "known.from"),
      point(known["to"], "known.to"),
    ]);
  }
  const scale = raw["scale"];
  const page = raw["page"];
  if (
    !known &&
    !(typeof scale === "number" && scale > 0) &&
    read.some((one) => one.kind !== "count")
  )
    fail(
      "Give the drawing's scale, or known with a written dimension and its two ends.",
    );
  return {
    fileId: String(raw["fileId"] ?? ""),
    ...(known ? { known: { millimetres: real as number } } : {}),
    page:
      typeof page === "number" && Number.isSafeInteger(page) && page > 0
        ? page
        : 1,
    points,
    ...(typeof scale === "number" && scale > 0 ? { scale } : {}),
    shapes: read,
  };
}

type Spot = { readonly exact: boolean; readonly x: number; readonly y: number };
const between = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);
export function pathLength(points: readonly Spot[]): number {
  return points
    .slice(1)
    .reduce((sum, one, index) => sum + between(points[index]!, one), 0);
}
export function insideArea(points: readonly Spot[]): number {
  return Math.abs(
    points.reduce((sum, one, index) => {
      const next = points[(index + 1) % points.length]!;
      return sum + one.x * next.y - next.x * one.y;
    }, 0) / 2,
  );
}

/** What was measured, in metres and feet, with everything that needs a look. */
export function describeMeasure(
  request: MeasureRequestV1,
  displayName: string,
  result: PageMeasureV1,
): string {
  const { known, scale, shapes } = request;
  const proof = known ? result.shapes.at(-1)! : undefined;
  const paper = proof ? between(proof[0]!, proof[1]!) : 0;
  if (known && paper < 1)
    fail("The two ends of the known dimension are in the same place.");
  const proved = known ? known.millimetres / paper : undefined;
  const used = proved ?? scale ?? 1;
  const shown = (one: number) => `1:${Number(one.toPrecision(4))}`;
  const notes: string[] = [];
  if (proved && scale) {
    const off = Math.abs(proved - scale) / scale;
    notes.push(
      off <= 0.015
        ? `The written dimension proves the scale of ${shown(scale)}.`
        : `The written dimension gives ${shown(proved)}, not ${shown(scale)}: either the sheet was printed at another size, or an end of the dimension was missed. ${shown(proved)} was used. Check the picture.`,
    );
  } else if (proved)
    notes.push(
      `Scale worked out from the written dimension: ${shown(proved)}.`,
    );
  else if (shapes.some((one) => one.kind !== "count"))
    notes.push(
      `The scale of ${shown(used)} was taken on trust. Measure again with known, using a written dimension, before relying on this.`,
    );
  if (result.scales.length > 1)
    notes.push(
      `More than one scale is printed on this page (${result.scales.join(", ")}): make sure of the one for this view.`,
    );
  const metres = (value: number) => value.toFixed(value < 10 ? 3 : 2);
  let total = 0;
  let areas = 0;
  let loose = 0;
  const lines = shapes.map((shape, index) => {
    const points = result.shapes[index]!;
    const missed = points.filter((one) => !one.exact).length;
    if (shape.kind === "count")
      return `${index + 1}. ${shape.name}: ${points.length}`;
    loose += missed;
    const note = missed
      ? ` (${missed} of ${points.length} points met no drawn corner)`
      : "";
    if (shape.kind === "length") {
      const length = (pathLength(points) * used) / 1_000;
      return `${index + 1}. ${shape.name}: ${metres(length)} m (${(length / 0.3048).toFixed(2)} ft)${note}`;
    }
    const area = (insideArea(points) * used * used) / 1_000_000;
    const round = (pathLength([...points, points[0]!]) * used) / 1_000;
    total += shape.minus ? -area : area;
    areas += 1;
    return `${index + 1}. ${shape.name}: ${shape.minus ? "less " : ""}${metres(area)} m² (${(area / 0.092_903_04).toFixed(1)} ft²), ${metres(round)} m round${note}`;
  });
  return [
    `Measured on ${displayName}, page ${request.page}:`,
    ...lines,
    ...(areas > 1
      ? [
          `Total area: ${metres(total)} m² (${(total / 0.092_903_04).toFixed(1)} ft²)`,
        ]
      : []),
    ...notes,
    ...(loose
      ? [
          "Points that met no corner are only as close as they were pointed at. Zoom in with files.view and point again if they matter.",
        ]
      : []),
    "The picture shows each shape by its number. Check that every line sits where it should, and tell the person these are measured figures to be checked before ordering or pricing.",
  ].join("\n");
}
