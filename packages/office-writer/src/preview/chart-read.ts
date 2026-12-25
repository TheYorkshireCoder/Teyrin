/** Reads a chart part back into the plan the chart drawer understands. */
import { renderChartSvg } from "../charts-svg.js";
import type { ChartPlanV1, ChartSeriesPlanV1, ChartTypeV1 } from "../plan.js";
import {
  attr,
  child,
  children,
  cssColor,
  descendants,
  drawnColor,
  named,
  type PackageReader,
  type ThemeV1,
  type XmlElement,
} from "./package.js";

const MAX_POINTS = 200;
const MAX_SERIES = 12;

/** Values a chart points at but does not hold, by "Sheet!A1:A9". */
export type ChartRangeReader = (
  range: string,
) => readonly (number | string)[] | undefined;

export interface ReadChartV1 {
  readonly axisColor?: string;
  readonly background?: string;
  readonly palette: readonly string[];
  readonly plan: ChartPlanV1;
  readonly textColor?: string;
}

function points(
  holder: XmlElement | undefined,
  read: ChartRangeReader | undefined,
): string[] {
  if (!holder) return [];
  const cache =
    descendants(holder, "strCache")[0] ??
    descendants(holder, "numCache")[0] ??
    descendants(holder, "strLit")[0] ??
    descendants(holder, "numLit")[0] ??
    descendants(holder, "lvl")[0];
  const out: string[] = [];
  for (const pt of children(cache, "pt")) {
    const index = Number(attr(pt, "idx") ?? out.length);
    if (Number.isInteger(index) && index >= 0 && index < MAX_POINTS)
      out[index] = child(pt, "v")?.textContent ?? "";
  }
  if (out.length > 0) return Array.from(out, (value) => value ?? "");
  const range = descendants(holder, "f")[0]?.textContent;
  return range ? (read?.(range) ?? []).slice(0, MAX_POINTS).map(String) : [];
}

function plainText(holder: XmlElement | undefined): string {
  return descendants(holder, "t")
    .map((t) => t.textContent ?? "")
    .join("")
    .trim();
}

function textColor(
  holder: XmlElement | undefined,
  theme: ThemeV1,
): string | undefined {
  const fill = descendants(holder, "solidFill")[0];
  const color = drawnColor(fill, theme);
  return color && cssColor(color);
}

const KINDS: Readonly<Record<string, ChartTypeV1>> = {
  area3DChart: "area",
  areaChart: "area",
  bar3DChart: "bar",
  barChart: "bar",
  doughnutChart: "donut",
  line3DChart: "line",
  lineChart: "line",
  ofPieChart: "pie",
  pie3DChart: "pie",
  pieChart: "pie",
  radarChart: "line",
  scatterChart: "scatter",
};

export function readChart(
  reader: PackageReader,
  path: string | undefined,
  theme: ThemeV1,
  readRange?: ChartRangeReader,
): ReadChartV1 | undefined {
  const root = reader.xml(path);
  const chart = child(root, "chart");
  const plot = child(chart, "plotArea");
  const drawn = children(plot).filter((node) => KINDS[named(node)]);
  const first = drawn[0];
  if (!first) return undefined;

  const palette = [1, 2, 3, 4, 5, 6].map((n) => `#${theme[`accent${n}`]!}`);
  let categories: readonly string[] = [];
  const pointColors: string[] = [];
  const series: ChartSeriesPlanV1[] = [];
  for (const ser of drawn.flatMap((node) => children(node, "ser"))) {
    if (series.length >= MAX_SERIES) break;
    const labels = points(child(ser, "cat"), readRange);
    if (labels.length > categories.length) categories = labels;
    const values = points(child(ser, "val") ?? child(ser, "yVal"), readRange);
    const xValues = points(child(ser, "xVal"), readRange).map(Number);
    const tx = child(ser, "tx");
    const name =
      points(tx, readRange)[0] ??
      child(tx, "v")?.textContent ??
      `Series ${series.length + 1}`;
    const fill =
      drawnColor(child(ser, "spPr", "solidFill"), theme) ??
      drawnColor(child(ser, "spPr", "ln", "solidFill"), theme);
    for (const dPt of children(ser, "dPt")) {
      const color = drawnColor(child(dPt, "spPr", "solidFill"), theme);
      const index = Number(attr(child(dPt, "idx"), "val"));
      if (color && Number.isInteger(index) && index >= 0 && index < MAX_POINTS)
        pointColors[index] = `#${color.hex}`;
    }
    series.push({
      color: fill?.hex ?? palette[series.length % palette.length]!.slice(1),
      name,
      values: values.map((value) => {
        const number = value === "" ? 0 : Number(value);
        return Number.isFinite(number) ? number : 0;
      }),
      ...(xValues.length > 0 && xValues.every(Number.isFinite)
        ? { xValues }
        : {}),
    });
  }
  if (series.length === 0) return undefined;
  const longest = Math.max(...series.map((entry) => entry.values.length));
  if (categories.length < longest)
    categories = Array.from(
      { length: longest },
      (_, index) => categories[index] ?? String(index + 1),
    );

  let type = KINDS[named(first)]!;
  if (type === "bar") {
    if (attr(child(first, "barDir"), "val") === "bar") type = "horizontal_bar";
    else if (/stacked/iu.test(attr(child(first, "grouping"), "val") ?? ""))
      type = "stacked_bar";
  }
  const axis = child(plot, "valAx");
  const format = [
    attr(child(axis, "numFmt"), "formatCode") ?? "",
    ...descendants(first, "formatCode").map((node) => node.textContent ?? ""),
  ].join(" ");
  const currency = /\p{Sc}/u.exec(format.replace(/\[\$-[^\]]*\]/gu, ""))?.[0];
  const percent = !currency && format.includes("%");
  const autoTitle =
    series.length === 1 && attr(child(chart, "autoTitleDeleted"), "val") !== "1"
      ? series[0]!.name
      : "";
  const titleNode = child(chart, "title");
  const title = plainText(titleNode) || (titleNode ? autoTitle : "");
  const background = drawnColor(child(root, "spPr", "solidFill"), theme);
  const axisColor =
    textColor(child(axis, "txPr"), theme) ??
    textColor(child(child(plot, "catAx"), "txPr"), theme);
  const words =
    textColor(titleNode, theme) ??
    textColor(child(chart, "legend", "txPr"), theme);
  const slices = pointColors.filter(Boolean);
  return {
    ...(axisColor ? { axisColor } : {}),
    ...(background ? { background: cssColor(background) } : {}),
    palette: slices.length > 0 ? slices : palette,
    plan: {
      categories,
      ...(currency ? { currency } : {}),
      series: percent
        ? series.map((entry) => ({
            ...entry,
            values: entry.values.map((value) => value * 100),
          }))
        : series,
      showLegend: Boolean(child(chart, "legend")),
      ...(title ? { title } : {}),
      type,
      ...(percent ? { unit: "%" } : {}),
    },
    ...(words ? { textColor: words } : {}),
  };
}

export function chartSvg(
  chart: ReadChartV1,
  width: number,
  height: number,
  options: { readonly dark?: boolean } = {},
): string {
  return renderChartSvg(chart.plan, {
    ...(options.dark ? { gridColor: "rgba(148,163,184,.28)" } : {}),
    height: Math.round(height),
    mutedColor: chart.axisColor ?? (options.dark ? "#94A3B8" : "#6B7280"),
    palette: chart.palette,
    titleColor: chart.textColor ?? (options.dark ? "#E2E8F0" : "#1F2937"),
    width: Math.round(width),
    // A chart shown as a picture has no page to take its lettering from.
  }).replace(
    "<svg ",
    '<svg font-family="Calibri, Carlito, Helvetica, Arial, sans-serif" ',
  );
}
