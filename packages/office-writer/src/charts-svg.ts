import { numberLocale, withSign } from "./locale.js";
import type { ChartPlanV1 } from "./plan.js";

const DEFAULT_SERIES_COLORS = [
  "#2B59C3",
  "#E07A5F",
  "#1B7A4A",
  "#D97706",
  "#6366F1",
  "#0EA5E9",
  "#8B5CF6",
  "#64748B",
] as const;

const GRAYSCALE_SERIES_COLORS = [
  "#111827",
  "#4B5563",
  "#6B7280",
  "#9CA3AF",
  "#1F2937",
  "#D1D5DB",
  "#374151",
  "#E5E7EB",
] as const;

const GRAYSCALE_DASH_ARRAYS = ["", "6 3", "2 2", "8 3 2 3"] as const;

export interface ChartSvgOptionsV1 {
  /** The language its figures are written in; English if left out. */
  readonly language?: string;
  readonly grayscale?: boolean;
  readonly gridColor?: string;
  readonly height?: number;
  readonly mutedColor?: string;
  readonly negativeColor?: string;
  readonly palette?: readonly string[];
  readonly positiveColor?: string;
  readonly titleColor?: string;
  readonly width?: number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function formatTickValue(
  value: number,
  currency?: string,
  unit?: string,
  language?: string,
): string {
  const safeValue = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(safeValue);
  const locale = numberLocale(language);
  const short = (divided: number, suffix: string) =>
    `${divided.toLocaleString(locale, { maximumFractionDigits: 1 })}${suffix}`;
  const compact =
    abs < 1_000_000
      ? abs.toLocaleString(locale, {
          maximumFractionDigits: abs >= 100 ? 0 : 2,
        })
      : !/^en\b/iu.test(locale)
        ? abs.toLocaleString(locale, {
            maximumFractionDigits: 1,
            notation: "compact",
          })
        : abs >= 1_000_000_000
          ? short(abs / 1_000_000_000, "B")
          : short(abs / 1_000_000, "M");
  const sign = safeValue < 0 ? "-" : "";
  if (currency) return `${sign}${withSign(compact, currency, language)}`;
  return unit === "%" ? `${sign}${compact}%` : `${sign}${compact}`;
}

/** Axis marks at round numbers: 0, 5,000, 10,000 rather than 0, 5,525. */
function niceTicks(low: number, high: number): readonly number[] {
  const rough = (high - low || 1) / 5;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step =
    [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough) ?? rough;
  const first = Math.floor(low / step + 1e-9);
  const last = Math.ceil(high / step - 1e-9);
  return Array.from({ length: Math.max(1, last - first) + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(12)),
  );
}

function seriesColor(
  chart: ChartPlanV1,
  index: number,
  palette: readonly string[],
  grayscale = false,
): string {
  if (grayscale) {
    return palette[index % palette.length]!;
  }
  const explicit = chart.series[index]?.color;
  if (explicit && /^#?[0-9A-Fa-f]{6}$/u.test(explicit)) {
    return explicit.startsWith("#") ? explicit : `#${explicit}`;
  }
  return palette[index % palette.length]!;
}

/** Renders any ChartPlanV1 chart type deterministically to accessible self-contained SVG. */
export function renderChartSvg(
  chart: ChartPlanV1,
  options: ChartSvgOptionsV1 = {},
): string {
  const grayscale = options.grayscale === true;
  const width = Math.max(240, options.width ?? 640);
  const height = Math.max(180, options.height ?? 320);
  const palette = grayscale
    ? GRAYSCALE_SERIES_COLORS
    : (options.palette ?? DEFAULT_SERIES_COLORS);
  const titleColor = options.titleColor ?? (grayscale ? "#111827" : "#14213D");
  const mutedColor = options.mutedColor ?? (grayscale ? "#4B5563" : "#6B7280");
  const gridColor = options.gridColor ?? (grayscale ? "#D1D5DB" : "#E5E7EB");
  const positiveColor =
    options.positiveColor ?? (grayscale ? "#111827" : "#1B7A4A");
  const negativeColor =
    options.negativeColor ?? (grayscale ? "#6B7280" : "#B42318");
  const barStrokeAttrs = grayscale
    ? ' stroke="#111827" stroke-width="0.9"'
    : "";

  const descText =
    chart.altText ??
    `${chart.type} chart showing ${chart.series.map((s) => s.name).join(", ")} across ${chart.categories.join(", ")}`;
  const hasFiniteData =
    chart.categories.length > 0 &&
    chart.series.length > 0 &&
    chart.series.some((s) => s.values.some((v) => Number.isFinite(v)));
  if (!hasFiniteData) {
    const emptyTitle = escapeXml(chart.title ?? "Chart");
    const emptyDesc = escapeXml(
      chart.altText ?? `${chart.title ?? "Chart"}: No data available.`,
    );
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="${emptyDesc}"><title>${emptyTitle}</title><desc>${emptyDesc}</desc><rect x="12" y="12" width="${width - 24}" height="${height - 24}" rx="6" fill="none" stroke="${gridColor}" stroke-dasharray="4 4"/><text x="${(width / 2).toFixed(1)}" y="${(height / 2).toFixed(1)}" text-anchor="middle" font-size="12" fill="${mutedColor}">No data available</text></svg>`;
  }

  const allFiniteNums = chart.series.flatMap((s) =>
    s.values.filter((v) => Number.isFinite(v)),
  );
  const sampleLabels = [
    formatTickValue(
      Math.min(0, ...allFiniteNums),
      chart.currency,
      chart.unit,
      options.language,
    ),
    formatTickValue(
      Math.max(0, ...allFiniteNums),
      chart.currency,
      chart.unit,
      options.language,
    ),
  ];
  const widestTickChars = Math.max(4, ...sampleLabels.map((l) => l.length));
  const dynamicLeftPad = Math.min(
    160,
    Math.max(64, Math.round(widestTickChars * 7.2 + 22)),
  );

  const showLegend =
    chart.showLegend ??
    (chart.series.length > 1 || chart.type === "pie" || chart.type === "donut");
  const topPad = chart.title ? 34 : 18;
  const bottomPad = (chart.xAxisLabel ? 54 : 38) + (showLegend ? 26 : 0);
  const leftPad =
    chart.type === "horizontal_bar" || chart.type === "gantt"
      ? Math.max(130, dynamicLeftPad)
      : dynamicLeftPad;
  const rightPad = 24;
  const plotW = Math.max(120, width - leftPad - rightPad);
  const plotH = Math.max(100, height - topPad - bottomPad);

  const elements: string[] = [];
  elements.push(`<title>${escapeXml(chart.title ?? "Chart")}</title>`);
  elements.push(`<desc>${escapeXml(descText)}</desc>`);

  if (chart.title) {
    elements.push(
      `<text x="${leftPad}" y="22" font-size="13" font-weight="700" fill="${titleColor}">${escapeXml(chart.title)}</text>`,
    );
  }

  if (chart.type === "pie" || chart.type === "donut") {
    const s = chart.series[0]!;
    const total = s.values.reduce((acc, v) => acc + Math.max(0, v), 0);
    const cx = Math.round(width * 0.36);
    const cy = topPad + Math.round(plotH / 2);
    const radius = Math.max(40, Math.min(plotW * 0.28, plotH * 0.44));
    const innerR = chart.type === "donut" ? Math.round(radius * 0.52) : 0;

    let angle = -Math.PI / 2;
    s.values.forEach((raw, idx) => {
      const val = Math.max(0, raw);
      const frac = total > 0 ? val / total : 1 / Math.max(1, s.values.length);
      const sweep = Math.max(0.001, frac * Math.PI * 2);
      const endAngle = angle + sweep;
      const x1 = cx + radius * Math.cos(angle);
      const y1 = cy + radius * Math.sin(angle);
      const x2 = cx + radius * Math.cos(endAngle);
      const y2 = cy + radius * Math.sin(endAngle);
      const largeArc = sweep > Math.PI ? 1 : 0;
      const color = palette[idx % palette.length]!;
      let d: string;
      if (innerR > 0) {
        const ix1 = cx + innerR * Math.cos(endAngle);
        const iy1 = cy + innerR * Math.sin(endAngle);
        const ix2 = cx + innerR * Math.cos(angle);
        const iy2 = cy + innerR * Math.sin(angle);
        d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${radius} ${radius} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${ix1.toFixed(1)} ${iy1.toFixed(1)} A ${innerR} ${innerR} 0 ${largeArc} 0 ${ix2.toFixed(1)} ${iy2.toFixed(1)} Z`;
      } else {
        d = `M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${radius} ${radius} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;
      }
      elements.push(
        `<path d="${d}" fill="${color}" stroke="#FFFFFF" stroke-width="1.5"/>`,
      );
      angle = endAngle;
    });

    // Right-hand slice legend with exact percentages
    const legendX = cx + radius + 28;
    chart.categories.forEach((cat, idx) => {
      const val = s.values[idx] ?? 0;
      const pct =
        total > 0 ? ((Math.max(0, val) / total) * 100).toFixed(1) : "0.0";
      const ly = topPad + 16 + idx * 20;
      if (ly < height - 10) {
        const color = palette[idx % palette.length]!;
        elements.push(
          `<rect x="${legendX}" y="${ly - 9}" width="10" height="10" rx="2" fill="${color}"/>`,
          `<text x="${legendX + 16}" y="${ly}" font-size="12" fill="${titleColor}">${escapeXml(cat)}: ${escapeXml(formatTickValue(val, chart.currency, chart.unit, options.language))} (${pct}%)</text>`,
        );
      }
    });
  } else if (chart.type === "horizontal_bar" || chart.type === "gantt") {
    const allNums =
      chart.type === "gantt"
        ? chart.series.flatMap((s) =>
            s.values.flatMap((dur, i) => {
              const start = s.startValues?.[i] ?? 0;
              return [start, start + dur];
            }),
          )
        : chart.series.flatMap((s) => s.values);
    const lowest = Math.min(0, ...allNums);
    const highest = Math.max(0, ...allNums);
    const ticks = niceTicks(lowest, highest > lowest ? highest : lowest + 1);
    const minVal = ticks[0]!;
    const span = ticks[ticks.length - 1]! - minVal || 1;
    const xPos = (v: number) => leftPad + ((v - minVal) / span) * plotW;
    const zeroX = xPos(0);

    for (const val of ticks) {
      const gx = xPos(val);
      elements.push(
        `<line x1="${gx.toFixed(1)}" y1="${topPad}" x2="${gx.toFixed(1)}" y2="${topPad + plotH}" stroke="${gridColor}" stroke-width="1"/>`,
        `<text x="${gx.toFixed(1)}" y="${topPad + plotH + 14}" text-anchor="middle" font-size="11.5" fill="${mutedColor}">${escapeXml(formatTickValue(val, chart.currency, chart.unit, options.language))}</text>`,
      );
    }
    elements.push(
      `<line x1="${zeroX.toFixed(1)}" y1="${topPad}" x2="${zeroX.toFixed(1)}" y2="${topPad + plotH}" stroke="${mutedColor}" stroke-width="1.2"/>`,
    );

    const catCount = Math.max(1, chart.categories.length);
    const groupH = plotH / catCount;
    const seriesCount = Math.max(1, chart.series.length);
    const barH = Math.max(5, Math.min(18, (groupH * 0.72) / seriesCount));

    chart.categories.forEach((cat, cIdx) => {
      const cy = topPad + cIdx * groupH + groupH / 2;
      elements.push(
        `<text x="${leftPad - 8}" y="${(cy + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="${titleColor}">${escapeXml(cat.slice(0, 22))}</text>`,
      );
      chart.series.forEach((s, sIdx) => {
        const val = s.values[cIdx] ?? 0;
        const start = chart.type === "gantt" ? (s.startValues?.[cIdx] ?? 0) : 0;
        const xA = xPos(start);
        const xB = xPos(start + val);
        const bx = Math.min(xA, xB);
        const bw = Math.max(2, Math.abs(xB - xA));
        const by = cy - (seriesCount * barH) / 2 + sIdx * barH;
        const color =
          val < 0 && chart.type !== "gantt"
            ? negativeColor
            : seriesColor(chart, sIdx, palette, grayscale);
        elements.push(
          `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(4, barH - 2).toFixed(1)}" rx="2" fill="${color}"${barStrokeAttrs}/>`,
        );
      });
    });
  } else {
    // Vertical Cartesian charts: bar, stacked_bar, comparison, line, area, waterfall, histogram, timeline, scatter
    const catCount = Math.max(1, chart.categories.length);
    let minVal = 0;
    let maxVal = 0;

    if (chart.type === "stacked_bar") {
      for (let i = 0; i < catCount; i += 1) {
        let posSum = 0;
        let negSum = 0;
        for (const s of chart.series) {
          const v = s.values[i] ?? 0;
          if (v >= 0) posSum += v;
          else negSum += v;
        }
        maxVal = Math.max(maxVal, posSum);
        minVal = Math.min(minVal, negSum);
      }
    } else if (chart.type === "waterfall") {
      let running = 0;
      for (const v of chart.series[0]?.values ?? []) {
        running += v;
        maxVal = Math.max(maxVal, running);
        minVal = Math.min(minVal, running);
      }
    } else {
      const nums = chart.series.flatMap((s) => s.values);
      minVal = Math.min(0, ...nums);
      maxVal = Math.max(0, ...nums);
    }
    if (chart.goalLine && Number.isFinite(chart.goalLine.value)) {
      minVal = Math.min(minVal, chart.goalLine.value);
      maxVal = Math.max(maxVal, chart.goalLine.value);
    }
    if (maxVal === minVal) maxVal = minVal + 1;
    const ticks = niceTicks(minVal, maxVal);
    minVal = ticks[0]!;
    maxVal = ticks[ticks.length - 1]!;
    const span = maxVal - minVal;
    const yPos = (v: number) => topPad + ((maxVal - v) / span) * plotH;
    const zeroY = yPos(0);

    for (const val of ticks) {
      const gy = yPos(val);
      elements.push(
        `<line x1="${leftPad}" y1="${gy.toFixed(1)}" x2="${leftPad + plotW}" y2="${gy.toFixed(1)}" stroke="${gridColor}" stroke-width="1"/>`,
        `<text x="${leftPad - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" font-size="11.5" fill="${mutedColor}">${escapeXml(formatTickValue(val, chart.currency, chart.unit, options.language))}</text>`,
      );
    }
    elements.push(
      `<line x1="${leftPad}" y1="${zeroY.toFixed(1)}" x2="${leftPad + plotW}" y2="${zeroY.toFixed(1)}" stroke="${mutedColor}" stroke-width="1.2"/>`,
    );

    const groupW = plotW / catCount;
    const xCenter = (idx: number) => leftPad + idx * groupW + groupW / 2;

    if (chart.type === "scatter") {
      chart.series.forEach((s, sIdx) => {
        const xs = s.xValues ?? s.values.map((_, i) => i + 1);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs, minX + 1);
        const spanX = maxX - minX || 1;
        const color = seriesColor(chart, sIdx, palette);
        s.values.forEach((v, i) => {
          const px =
            leftPad + 12 + (((xs[i] ?? i) - minX) / spanX) * (plotW - 24);
          const py = yPos(v);
          elements.push(
            `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.5" fill="${color}" stroke="#FFFFFF" stroke-width="1"/>`,
          );
        });
      });
    } else if (chart.type === "waterfall") {
      const vals = chart.series[0]?.values ?? [];
      let running = 0;
      const bw = Math.max(10, Math.min(44, groupW * 0.62));
      vals.forEach((v, i) => {
        const start = running;
        running += v;
        const yA = yPos(start);
        const yB = yPos(running);
        const by = Math.min(yA, yB);
        const bh = Math.max(2, Math.abs(yB - yA));
        const bx = xCenter(i) - bw / 2;
        const fill = v >= 0 ? positiveColor : negativeColor;
        elements.push(
          `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${fill}"/>`,
        );
      });
    } else if (
      chart.type === "line" ||
      chart.type === "area" ||
      chart.type === "timeline"
    ) {
      chart.series.forEach((s, sIdx) => {
        const color = seriesColor(chart, sIdx, palette, grayscale);
        const dashAttr =
          grayscale &&
          GRAYSCALE_DASH_ARRAYS[sIdx % GRAYSCALE_DASH_ARRAYS.length]
            ? ` stroke-dasharray="${GRAYSCALE_DASH_ARRAYS[sIdx % GRAYSCALE_DASH_ARRAYS.length]}"`
            : "";
        const pts = s.values.map(
          (v, i) => `${xCenter(i).toFixed(1)},${yPos(v).toFixed(1)}`,
        );
        if (chart.type === "area") {
          const firstX = xCenter(0).toFixed(1);
          const lastX = xCenter(s.values.length - 1).toFixed(1);
          elements.push(
            `<polygon points="${firstX},${zeroY.toFixed(1)} ${pts.join(" ")} ${lastX},${zeroY.toFixed(1)}" fill="${color}" fill-opacity="0.18"/>`,
          );
        }
        elements.push(
          `<polyline fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"${dashAttr} points="${pts.join(" ")}"/>`,
        );
        s.values.forEach((v, i) => {
          elements.push(
            `<circle cx="${xCenter(i).toFixed(1)}" cy="${yPos(v).toFixed(1)}" r="3.6" fill="${color}" stroke="#FFFFFF" stroke-width="1.2"/>`,
          );
        });
      });
    } else if (chart.type === "stacked_bar") {
      const bw = Math.max(10, Math.min(48, groupW * 0.62));
      for (let cIdx = 0; cIdx < catCount; cIdx += 1) {
        let posBase = 0;
        let negBase = 0;
        const bx = xCenter(cIdx) - bw / 2;
        chart.series.forEach((s, sIdx) => {
          const val = s.values[cIdx] ?? 0;
          const color = seriesColor(chart, sIdx, palette, grayscale);
          if (val >= 0) {
            const topY = yPos(posBase + val);
            const botY = yPos(posBase);
            elements.push(
              `<rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1.5, botY - topY).toFixed(1)}" fill="${color}"${barStrokeAttrs}/>`,
            );
            posBase += val;
          } else {
            const topY = yPos(negBase);
            const botY = yPos(negBase + val);
            elements.push(
              `<rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1.5, botY - topY).toFixed(1)}" fill="${color}"${barStrokeAttrs}/>`,
            );
            negBase += val;
          }
        });
      }
    } else {
      // bar, comparison, histogram
      const seriesCount = Math.max(1, chart.series.length);
      const slotW = groupW * (chart.type === "histogram" ? 0.92 : 0.72);
      const barW = Math.max(
        4,
        Math.min(
          72,
          slotW / seriesCount - (chart.type === "histogram" ? 0 : 2),
        ),
      );
      const totalBarsW =
        seriesCount * barW +
        (seriesCount - 1) * (chart.type === "histogram" ? 1 : 3);

      chart.categories.forEach((_, cIdx) => {
        const startX = xCenter(cIdx) - totalBarsW / 2;
        chart.series.forEach((s, sIdx) => {
          const val = s.values[cIdx] ?? 0;
          const bx =
            startX + sIdx * (barW + (chart.type === "histogram" ? 1 : 3));
          const valY = yPos(val);
          const by = Math.min(zeroY, valY);
          const bh = Math.max(2, Math.abs(zeroY - valY));
          const color =
            val < 0 && chart.series.length === 1
              ? negativeColor
              : seriesColor(chart, sIdx, palette, grayscale);
          elements.push(
            `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${color}"${barStrokeAttrs}/>`,
          );
        });
      });
    }

    // Category labels (compact/stride when narrow so ticks never collide)
    const maxCatChars =
      width < 420 || groupW < 54 ? 8 : Math.max(14, Math.floor(groupW / 7));
    const tickStride =
      width < 420 || groupW < 42
        ? Math.max(1, Math.ceil(catCount / Math.max(2, Math.floor(plotW / 58))))
        : 1;
    chart.categories.forEach((cat, cIdx) => {
      if (tickStride > 1 && cIdx % tickStride !== 0 && cIdx !== catCount - 1) {
        return;
      }
      const trimmedLabel =
        cat.length > maxCatChars
          ? `${cat.slice(0, Math.max(1, maxCatChars - 1))}…`
          : cat;
      elements.push(
        `<text x="${xCenter(cIdx).toFixed(1)}" y="${topPad + plotH + 15}" text-anchor="middle" font-size="11.5" fill="${mutedColor}">${escapeXml(trimmedLabel)}</text>`,
      );
    });

    if (chart.goalLine && Number.isFinite(chart.goalLine.value)) {
      const goalY = yPos(chart.goalLine.value);
      const rawGoalColor = chart.goalLine.color;
      const goalColor = grayscale
        ? "#111827"
        : rawGoalColor && /^#?[0-9A-Fa-f]{6}$/u.test(rawGoalColor)
          ? rawGoalColor.startsWith("#")
            ? rawGoalColor
            : `#${rawGoalColor}`
          : "#DC2626";
      elements.push(
        `<line x1="${leftPad}" y1="${goalY.toFixed(1)}" x2="${leftPad + plotW}" y2="${goalY.toFixed(1)}" stroke="${goalColor}" stroke-width="1.6" stroke-dasharray="5 4"/>`,
        `<text x="${(leftPad + plotW - 4).toFixed(1)}" y="${(goalY - 5).toFixed(1)}" text-anchor="end" font-size="10.5" font-weight="700" fill="${goalColor}">${escapeXml(chart.goalLine.label)}</text>`,
      );
    }
  }

  if (chart.xAxisLabel) {
    elements.push(
      `<text x="${leftPad + plotW / 2}" y="${topPad + plotH + 30}" text-anchor="middle" font-size="11.5" font-weight="600" fill="${mutedColor}">${escapeXml(chart.xAxisLabel)}</text>`,
    );
  }
  if (chart.yAxisLabel) {
    elements.push(
      `<text x="16" y="${topPad + plotH / 2}" transform="rotate(-90 16 ${topPad + plotH / 2})" text-anchor="middle" font-size="11.5" font-weight="600" fill="${mutedColor}">${escapeXml(chart.yAxisLabel)}</text>`,
    );
  }

  if (
    chart.annotations?.length &&
    chart.type !== "pie" &&
    chart.type !== "donut"
  ) {
    const annText = chart.annotations.map((a) => a.label).join(" · ");
    elements.push(
      `<text x="${leftPad + plotW}" y="22" text-anchor="end" font-size="9.5" fill="${mutedColor}">${escapeXml(annText)}</text>`,
    );
  }

  if (showLegend && chart.type !== "pie" && chart.type !== "donut") {
    const ly = height - 10;
    let lx = leftPad;
    chart.series.forEach((s, sIdx) => {
      const color = seriesColor(chart, sIdx, palette);
      if (lx + 110 <= width) {
        elements.push(
          `<rect x="${lx}" y="${ly - 9}" width="10" height="10" rx="2" fill="${color}"/>`,
          `<text x="${lx + 14}" y="${ly}" font-size="12" fill="${titleColor}">${escapeXml(s.name)}</text>`,
        );
        lx += Math.max(75, s.name.length * 6.8 + 26);
      }
    });
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="${escapeXml(descText)}">${elements.join("")}</svg>`;
}
