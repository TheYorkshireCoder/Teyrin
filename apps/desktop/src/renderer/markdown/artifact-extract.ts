import { parseMarkdown } from "./parser";

export type InteractiveArtifactKind = "html" | "svg" | "chart";

export interface InteractiveArtifactPayload {
  readonly id: string;
  readonly title: string;
  readonly kind: InteractiveArtifactKind;
  readonly code: string;
  readonly language?: string;
}

export interface ChartDataset {
  readonly label?: string;
  readonly data: readonly number[];
  readonly color?: string;
}

export interface ChartSpec {
  readonly type: "bar" | "line" | "pie";
  readonly title?: string;
  readonly labels: readonly string[];
  readonly datasets: readonly ChartDataset[];
  readonly unit?: string;
}

export interface ArtifactThemeTokens {
  readonly isDark: boolean;
  readonly canvas: string;
  readonly surface: string;
  readonly surfaceSunken: string;
  readonly border: string;
  readonly ink: string;
  readonly muted: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly success: string;
  readonly warning: string;
  readonly danger: string;
  readonly series: readonly string[];
  readonly fontUi: string;
  readonly fontMono: string;
}

export const ARTIFACT_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";

const PREVIEWABLE_LANGUAGES = new Set([
  "html",
  "htm",
  "svg",
  "artifact",
  "chart",
  "json",
  "xml",
]);

function stableHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function sanitizeSafeCssColor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 48) return undefined;
  if (/^[a-zA-Z0-9(),.%\s/+_-]+$/u.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function extractTitleFromMarkup(code: string, fallback: string): string {
  const titleMatch = /<title[^>]*>([^<]{1,120})<\/title>/iu.exec(code);
  if (titleMatch?.[1]?.trim()) {
    return titleMatch[1].trim();
  }
  const h1Match = /<h1[^>]*>([^<]{1,120})<\/h1>/iu.exec(code);
  if (h1Match?.[1]?.trim()) {
    return h1Match[1].trim();
  }
  return fallback;
}

export function isInteractiveArtifactPayload(
  value: unknown,
): value is InteractiveArtifactPayload {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    typeof rec.title === "string" &&
    typeof rec.code === "string" &&
    (rec.kind === "html" || rec.kind === "svg" || rec.kind === "chart")
  );
}

export function parseChartSpec(code: string): ChartSpec | null {
  const trimmed = code.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const rawType =
    typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
  if (rawType !== "bar" && rawType !== "line" && rawType !== "pie") {
    return null;
  }
  if (!Array.isArray(obj.labels) || obj.labels.length === 0) {
    return null;
  }
  const labels = obj.labels
    .map((item) =>
      typeof item === "string" || typeof item === "number"
        ? String(item).trim()
        : "",
    )
    .filter((label) => label.length > 0);
  if (labels.length === 0) return null;

  const datasets: ChartDataset[] = [];
  if (Array.isArray(obj.datasets)) {
    for (const rawDataset of obj.datasets) {
      if (!rawDataset || typeof rawDataset !== "object") continue;
      const ds = rawDataset as Record<string, unknown>;
      if (!Array.isArray(ds.data)) continue;
      const data = ds.data
        .map((n) => (typeof n === "number" ? n : Number(n)))
        .filter((n) => Number.isFinite(n));
      if (data.length === 0) continue;
      const color = sanitizeSafeCssColor(
        typeof ds.color === "string"
          ? ds.color
          : typeof ds.backgroundColor === "string"
            ? ds.backgroundColor
            : undefined,
      );
      datasets.push({
        ...(typeof ds.label === "string" && ds.label.trim()
          ? { label: ds.label.trim() }
          : {}),
        data,
        ...(color ? { color } : {}),
      });
    }
  } else if (Array.isArray(obj.values)) {
    const data = obj.values
      .map((n) => (typeof n === "number" ? n : Number(n)))
      .filter((n) => Number.isFinite(n));
    if (data.length > 0) {
      datasets.push({
        ...(typeof obj.label === "string" && obj.label.trim()
          ? { label: obj.label.trim() }
          : {}),
        data,
      });
    }
  }

  if (datasets.length === 0) return null;

  return {
    type: rawType,
    ...(typeof obj.title === "string" && obj.title.trim()
      ? { title: obj.title.trim() }
      : {}),
    labels,
    datasets,
    ...(typeof obj.unit === "string" && obj.unit.trim()
      ? { unit: obj.unit.trim() }
      : {}),
  };
}

export function detectPreviewableArtifact(
  code: string,
  language: string,
  indexHint = 0,
): InteractiveArtifactPayload | null {
  const normalizedLang = language.trim().toLowerCase();
  const trimmed = code.trim();
  if (!trimmed || !PREVIEWABLE_LANGUAGES.has(normalizedLang)) {
    return null;
  }

  if (normalizedLang === "chart" || normalizedLang === "json") {
    const spec = parseChartSpec(trimmed);
    if (!spec) return null;
    const title =
      spec.title ??
      `${spec.type.charAt(0).toUpperCase()}${spec.type.slice(1)} chart`;
    return {
      id: `artifact-chart-${stableHash(trimmed)}-${indexHint}`,
      title,
      kind: "chart",
      code: trimmed,
      language: normalizedLang,
    };
  }

  if (
    normalizedLang === "svg" ||
    (normalizedLang === "xml" && /<svg[\s>]/iu.test(trimmed))
  ) {
    if (!/<svg[\s>]/iu.test(trimmed)) return null;
    return {
      id: `artifact-svg-${stableHash(trimmed)}-${indexHint}`,
      title: extractTitleFromMarkup(trimmed, "SVG graphic"),
      kind: "svg",
      code: trimmed,
      language: "svg",
    };
  }

  if (normalizedLang === "artifact") {
    const chartSpec = parseChartSpec(trimmed);
    if (chartSpec) {
      return {
        id: `artifact-chart-${stableHash(trimmed)}-${indexHint}`,
        title: chartSpec.title ?? "Interactive chart",
        kind: "chart",
        code: trimmed,
        language: "chart",
      };
    }
    if (/^<svg[\s>]/iu.test(trimmed)) {
      return {
        id: `artifact-svg-${stableHash(trimmed)}-${indexHint}`,
        title: extractTitleFromMarkup(trimmed, "SVG graphic"),
        kind: "svg",
        code: trimmed,
        language: "svg",
      };
    }
    return {
      id: `artifact-html-${stableHash(trimmed)}-${indexHint}`,
      title: extractTitleFromMarkup(trimmed, "Interactive artifact"),
      kind: "html",
      code: trimmed,
      language: "html",
    };
  }

  if (normalizedLang === "html" || normalizedLang === "htm") {
    if (!/<[a-z][a-z0-9-]*/iu.test(trimmed)) return null;
    return {
      id: `artifact-html-${stableHash(trimmed)}-${indexHint}`,
      title: extractTitleFromMarkup(trimmed, "HTML preview"),
      kind: "html",
      code: trimmed,
      language: "html",
    };
  }

  return null;
}

export function extractInteractiveArtifacts(
  markdown: string,
): readonly InteractiveArtifactPayload[] {
  const blocks = parseMarkdown(markdown);
  const out: InteractiveArtifactPayload[] = [];
  blocks.forEach((block, idx) => {
    if (block.kind !== "code" || !block.closed) return;
    const detected = detectPreviewableArtifact(block.code, block.language, idx);
    if (detected) out.push(detected);
  });
  return out;
}

export function getDefaultArtifactThemeTokens(
  isDark: boolean,
): ArtifactThemeTokens {
  if (isDark) {
    return {
      isDark: true,
      canvas: "hsl(220 18% 7%)",
      surface: "hsl(222 18% 10%)",
      surfaceSunken: "hsl(220 21% 5%)",
      border: "hsl(222 18% 18%)",
      ink: "hsl(216 20% 95%)",
      muted: "hsl(219 14% 69%)",
      accent: "hsl(197 73% 66%)",
      accentSoft: "hsl(202 48% 14%)",
      success: "hsl(146 54% 63%)",
      warning: "hsl(39 77% 68%)",
      danger: "hsl(0 77% 74%)",
      series: [
        "hsl(197 73% 66%)",
        "hsl(146 54% 63%)",
        "hsl(39 77% 68%)",
        "hsl(276 68% 74%)",
        "hsl(0 77% 74%)",
        "hsl(177 56% 64%)",
      ],
      fontUi:
        '"Instrument Sans", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif',
      fontMono:
        '"Cascadia Mono", "JetBrains Mono", Consolas, ui-monospace, monospace',
    };
  }
  return {
    isDark: false,
    canvas: "hsl(45 25% 97%)",
    surface: "hsl(0 0% 100%)",
    surfaceSunken: "hsl(45 20% 94%)",
    border: "hsl(44 17% 88%)",
    ink: "hsl(60 4% 9%)",
    muted: "hsl(51 4% 31%)",
    accent: "hsl(196 78% 26%)",
    accentSoft: "hsl(195 50% 93%)",
    success: "hsl(148 57% 27%)",
    warning: "hsl(38 89% 29%)",
    danger: "hsl(0 54% 43%)",
    series: [
      "hsl(196 78% 26%)",
      "hsl(148 57% 32%)",
      "hsl(32 82% 42%)",
      "hsl(281 56% 42%)",
      "hsl(0 58% 46%)",
      "hsl(184 74% 30%)",
    ],
    fontUi:
      '"Instrument Sans", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif',
    fontMono:
      '"Cascadia Mono", "JetBrains Mono", Consolas, ui-monospace, monospace',
  };
}

export function readHostArtifactThemeTokens(): ArtifactThemeTokens {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return getDefaultArtifactThemeTokens(false);
  }
  const root = document.documentElement;
  const attrTheme = root.getAttribute("data-theme");
  const isDark =
    attrTheme === "dark" ||
    (attrTheme !== "light" &&
      window.matchMedia?.("(prefers-color-scheme: dark)").matches === true);
  const fallback = getDefaultArtifactThemeTokens(isDark);
  const style = window.getComputedStyle(root);
  const readVar = (name: string, fb: string): string => {
    const val = style.getPropertyValue(name).trim();
    return val || fb;
  };
  return {
    isDark,
    canvas: readVar("--teyrin-canvas", fallback.canvas),
    surface: readVar("--teyrin-surface", fallback.surface),
    surfaceSunken: readVar("--teyrin-surface-sunken", fallback.surfaceSunken),
    border: readVar("--teyrin-border", fallback.border),
    ink: readVar("--teyrin-ink", fallback.ink),
    muted: readVar("--teyrin-muted", fallback.muted),
    accent: readVar("--teyrin-accent", fallback.accent),
    accentSoft: readVar("--teyrin-accent-soft", fallback.accentSoft),
    success: readVar("--teyrin-success", fallback.success),
    warning: readVar("--teyrin-warning", fallback.warning),
    danger: readVar("--teyrin-danger", fallback.danger),
    series: [
      readVar("--teyrin-accent", fallback.series[0]!),
      readVar("--teyrin-success", fallback.series[1]!),
      readVar("--teyrin-warning", fallback.series[2]!),
      readVar("--teyrin-syn-keyword", fallback.series[3]!),
      readVar("--teyrin-danger", fallback.series[4]!),
      readVar("--teyrin-syn-type", fallback.series[5]!),
    ],
    fontUi: readVar("--teyrin-font-ui", fallback.fontUi),
    fontMono: readVar("--teyrin-font-mono", fallback.fontMono),
  };
}

function formatNumber(value: number, unit?: string): string {
  const formatted = Number.isInteger(value)
    ? value.toLocaleString("en-US")
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return unit ? `${formatted} ${unit}` : formatted;
}

function buildBarChartSvg(spec: ChartSpec, theme: ArtifactThemeTokens): string {
  const width = 640;
  const height = 340;
  const padLeft = 58;
  const padRight = 20;
  const padTop = 22;
  const padBottom = 52;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const allValues = spec.datasets.flatMap((ds) => ds.data);
  const rawMax = Math.max(0, ...allValues);
  const rawMin = Math.min(0, ...allValues);
  const span = rawMax - rawMin || 1;
  const maxVal = rawMax > 0 ? rawMax * 1.12 : 1;
  const minVal = rawMin < 0 ? rawMin * 1.12 : 0;
  const range = maxVal - minVal || span;
  const yFor = (val: number) => padTop + ((maxVal - val) / range) * plotH;
  const zeroY = yFor(0);

  const gridLines: string[] = [];
  const tickCount = 4;
  for (let t = 0; t <= tickCount; t += 1) {
    const val = minVal + (range * t) / tickCount;
    const y = yFor(val);
    gridLines.push(
      `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="grid-line" />` +
        `<text x="${padLeft - 8}" y="${(y + 4).toFixed(1)}" class="axis-label axis-label--y">${escapeHtml(formatNumber(Math.round(val * 100) / 100))}</text>`,
    );
  }

  const groupCount = spec.labels.length;
  const dsCount = spec.datasets.length;
  const groupW = plotW / Math.max(1, groupCount);
  const innerPad = Math.min(18, groupW * 0.2);
  const barGap = dsCount > 1 ? 4 : 0;
  const barW = Math.max(
    6,
    (groupW - innerPad * 2 - barGap * (dsCount - 1)) / Math.max(1, dsCount),
  );

  const bars: string[] = [];
  const xLabels: string[] = [];
  spec.labels.forEach((label, idx) => {
    const gx = padLeft + idx * groupW;
    const labelX = gx + groupW / 2;
    const shortLabel = label.length > 14 ? `${label.slice(0, 13)}…` : label;
    xLabels.push(
      `<text x="${labelX.toFixed(1)}" y="${height - 20}" class="axis-label axis-label--x">${escapeHtml(shortLabel)}</text>`,
    );
    spec.datasets.forEach((ds, dsIdx) => {
      const val = ds.data[idx] ?? 0;
      const color = ds.color ?? theme.series[dsIdx % theme.series.length]!;
      const x = gx + innerPad + dsIdx * (barW + barGap);
      const valY = yFor(val);
      const rectY = Math.min(valY, zeroY);
      const rectH = Math.max(2, Math.abs(zeroY - valY));
      const seriesLabel = ds.label ?? `Series ${dsIdx + 1}`;
      bars.push(
        `<rect class="chart-hit chart-bar" tabindex="0" x="${x.toFixed(1)}" y="${rectY.toFixed(1)}" width="${barW.toFixed(1)}" height="${rectH.toFixed(1)}" rx="4" fill="${escapeHtml(color)}" data-label="${escapeHtml(label)}" data-series="${escapeHtml(seriesLabel)}" data-value="${escapeHtml(formatNumber(val, spec.unit))}" />`,
      );
    });
  });

  return `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(spec.title ?? "Bar chart")}">${gridLines.join("")}<line x1="${padLeft}" y1="${zeroY.toFixed(1)}" x2="${width - padRight}" y2="${zeroY.toFixed(1)}" class="axis-zero" />${bars.join("")}${xLabels.join("")}</svg>`;
}

function buildLineChartSvg(
  spec: ChartSpec,
  theme: ArtifactThemeTokens,
): string {
  const width = 640;
  const height = 340;
  const padLeft = 58;
  const padRight = 24;
  const padTop = 24;
  const padBottom = 52;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const allValues = spec.datasets.flatMap((ds) => ds.data);
  const rawMax = Math.max(...allValues);
  const rawMin = Math.min(0, ...allValues);
  const maxVal =
    rawMax === rawMin ? rawMax + 1 : rawMax + (rawMax - rawMin) * 0.1;
  const minVal = rawMin;
  const range = maxVal - minVal || 1;
  const yFor = (val: number) => padTop + ((maxVal - val) / range) * plotH;
  const xFor = (idx: number) =>
    spec.labels.length === 1
      ? padLeft + plotW / 2
      : padLeft + (idx / (spec.labels.length - 1)) * plotW;

  const gridLines: string[] = [];
  for (let t = 0; t <= 4; t += 1) {
    const val = minVal + (range * t) / 4;
    const y = yFor(val);
    gridLines.push(
      `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="grid-line" />` +
        `<text x="${padLeft - 8}" y="${(y + 4).toFixed(1)}" class="axis-label axis-label--y">${escapeHtml(formatNumber(Math.round(val * 100) / 100))}</text>`,
    );
  }

  const xLabels = spec.labels.map((label, idx) => {
    const shortLabel = label.length > 14 ? `${label.slice(0, 13)}…` : label;
    return `<text x="${xFor(idx).toFixed(1)}" y="${height - 20}" class="axis-label axis-label--x">${escapeHtml(shortLabel)}</text>`;
  });

  const paths: string[] = [];
  const points: string[] = [];
  spec.datasets.forEach((ds, dsIdx) => {
    const color = ds.color ?? theme.series[dsIdx % theme.series.length]!;
    const seriesLabel = ds.label ?? `Series ${dsIdx + 1}`;
    const coords = spec.labels.map((label, idx) => {
      const val = ds.data[idx] ?? 0;
      return { x: xFor(idx), y: yFor(val), val, label };
    });
    const d = coords
      .map(
        (pt, idx) =>
          `${idx === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`,
      )
      .join(" ");
    paths.push(
      `<path d="${d}" fill="none" stroke="${escapeHtml(color)}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />`,
    );
    coords.forEach((pt) => {
      points.push(
        `<circle class="chart-hit chart-point" tabindex="0" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="5" fill="${escapeHtml(color)}" stroke="${escapeHtml(theme.surface)}" stroke-width="2" data-label="${escapeHtml(pt.label)}" data-series="${escapeHtml(seriesLabel)}" data-value="${escapeHtml(formatNumber(pt.val, spec.unit))}" />`,
      );
    });
  });

  return `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(spec.title ?? "Line chart")}">${gridLines.join("")}${paths.join("")}${points.join("")}${xLabels.join("")}</svg>`;
}

function buildPieChartSvg(spec: ChartSpec, theme: ArtifactThemeTokens): string {
  const width = 420;
  const height = 300;
  const cx = width / 2;
  const cy = height / 2;
  const radius = 112;
  const primary = spec.datasets[0]!;
  const values = spec.labels.map((_, idx) =>
    Math.max(0, primary.data[idx] ?? 0),
  );
  const total = values.reduce((acc, v) => acc + v, 0) || 1;

  let startAngle = -Math.PI / 2;
  const slices: string[] = [];

  spec.labels.forEach((label, idx) => {
    const value = values[idx] ?? 0;
    const fraction = value / total;
    const sweep = fraction * Math.PI * 2;
    const endAngle = startAngle + sweep;
    const color = theme.series[idx % theme.series.length]!;
    const pct = `${(fraction * 100).toFixed(1)}%`;

    if (fraction >= 0.9999) {
      slices.push(
        `<circle class="chart-hit chart-slice" tabindex="0" cx="${cx}" cy="${cy}" r="${radius}" fill="${escapeHtml(color)}" stroke="${escapeHtml(theme.surface)}" stroke-width="2" data-label="${escapeHtml(label)}" data-series="${escapeHtml(primary.label ?? "Share")}" data-value="${escapeHtml(`${formatNumber(value, spec.unit)} (${pct})`)}"/>`,
      );
    } else if (value > 0) {
      const x1 = cx + radius * Math.cos(startAngle);
      const y1 = cy + radius * Math.sin(startAngle);
      const x2 = cx + radius * Math.cos(endAngle);
      const y2 = cy + radius * Math.sin(endAngle);
      const largeArc = sweep > Math.PI ? 1 : 0;
      const d = `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
      slices.push(
        `<path class="chart-hit chart-slice" tabindex="0" d="${d}" fill="${escapeHtml(color)}" stroke="${escapeHtml(theme.surface)}" stroke-width="2" data-label="${escapeHtml(label)}" data-series="${escapeHtml(primary.label ?? "Share")}" data-value="${escapeHtml(`${formatNumber(value, spec.unit)} (${pct})`)}" />`,
      );
    }
    startAngle = endAngle;
  });

  return `<svg class="chart-svg chart-svg--pie" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(spec.title ?? "Pie chart")}">${slices.join("")}</svg>`;
}

function neutraliseCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/u.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}

/** Formats arbitrary chart table rows as RFC-4180 CSV with spreadsheet formula-injection neutralisation. */
export function formatChartRowsAsCsv(
  columns: readonly string[],
  rows: readonly (readonly (string | number | null)[])[],
): string {
  return [columns, ...rows]
    .map((row) => row.map((cell) => neutraliseCsvCell(cell)).join(","))
    .join("\r\n");
}

/** Formats a chart specification as RFC-4180 CSV with spreadsheet formula-injection neutralisation. */
export function formatChartSpecAsCsv(spec: ChartSpec): string {
  const header = [
    "Category",
    ...spec.datasets.map((ds, idx) => ds.label ?? `Series ${idx + 1}`),
  ];
  const rows = spec.labels.map((label, rowIdx) => [
    label,
    ...spec.datasets.map((ds) => ds.data[rowIdx] ?? null),
  ]);
  return formatChartRowsAsCsv(header, rows);
}

export function buildChartHtmlDocument(
  spec: ChartSpec,
  theme: ArtifactThemeTokens,
): string {
  const svgMarkup =
    spec.type === "pie"
      ? buildPieChartSvg(spec, theme)
      : spec.type === "line"
        ? buildLineChartSvg(spec, theme)
        : buildBarChartSvg(spec, theme);

  const legendItems =
    spec.type === "pie"
      ? spec.labels.map((label, idx) => ({
          label,
          color: theme.series[idx % theme.series.length]!,
        }))
      : spec.datasets.map((ds, idx) => ({
          label: ds.label ?? `Series ${idx + 1}`,
          color: ds.color ?? theme.series[idx % theme.series.length]!,
        }));

  const legendHtml = legendItems
    .map(
      (item) =>
        `<span class="legend-item"><span class="legend-dot" style="background:${escapeHtml(item.color)}"></span><span>${escapeHtml(item.label)}</span></span>`,
    )
    .join("");

  const seriesHeaders = spec.datasets.map(
    (ds, idx) => ds.label ?? `Series ${idx + 1}`,
  );
  const staticTableRowsHtml = spec.labels
    .map((label, rowIdx) => {
      const cells = spec.datasets
        .map((ds) => {
          const val = ds.data[rowIdx];
          return `<td class="num">${escapeHtml(typeof val === "number" ? formatNumber(val, spec.unit) : "—")}</td>`;
        })
        .join("");
      return `<tr><td>${escapeHtml(label)}</td>${cells}</tr>`;
    })
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(spec.title ?? "Chart")}</title>
  <style>
    :root {
      color-scheme: ${theme.isDark ? "dark" : "light"};
      --bg: ${theme.canvas};
      --surface: ${theme.surface};
      --sunken: ${theme.surfaceSunken};
      --border: ${theme.border};
      --ink: ${theme.ink};
      --muted: ${theme.muted};
      --accent: ${theme.accent};
      --font-ui: ${theme.fontUi};
      --font-mono: ${theme.fontMono};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 18px;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--font-ui);
    }
    .chart-shell {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 16px;
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--surface);
    }
    .chart-title {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      color: var(--ink);
    }
    .chart-svg {
      width: 100%;
      height: auto;
      display: block;
    }
    .chart-svg--pie {
      max-width: 380px;
      margin: 0 auto;
    }
    .grid-line {
      stroke: var(--border);
      stroke-width: 1;
      stroke-dasharray: 3 3;
    }
    .axis-zero {
      stroke: var(--border);
      stroke-width: 1.4;
    }
    .axis-label {
      fill: var(--muted);
      font-size: 11px;
      font-family: var(--font-ui);
    }
    .axis-label--y {
      text-anchor: end;
    }
    .axis-label--x {
      text-anchor: middle;
    }
    .chart-hit {
      cursor: pointer;
      transition: opacity 120ms ease, transform 120ms ease;
    }
    .chart-hit:hover,
    .chart-hit:focus {
      opacity: 0.84;
      outline: none;
    }
    .chart-legend {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      padding-top: 4px;
      font-size: 12px;
      color: var(--muted);
    }
    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .legend-dot {
      width: 9px;
      height: 9px;
      border-radius: 999px;
      display: inline-block;
    }
    .chart-table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    .chart-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }
    .chart-table th,
    .chart-table td {
      padding: 7px 10px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      white-space: nowrap;
    }
    .chart-table th {
      background: var(--sunken);
      font-weight: 600;
    }
    .chart-table .num {
      text-align: right;
    }
    .chart-tooltip {
      position: fixed;
      pointer-events: none;
      opacity: 0;
      transform: translate(-50%, -115%);
      padding: 6px 10px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      color: var(--ink);
      font-size: 12px;
      line-height: 1.35;
      white-space: nowrap;
      transition: opacity 100ms ease;
      z-index: 10;
    }
    .chart-tooltip[data-visible="true"] {
      opacity: 1;
    }
    .chart-tooltip strong {
      display: block;
      font-weight: 600;
    }
    .chart-tooltip span {
      color: var(--muted);
      font-family: var(--font-mono);
      font-size: 11px;
    }
  </style>
</head>
<body>
  <div class="chart-shell">
    ${spec.title ? `<h1 class="chart-title">${escapeHtml(spec.title)}</h1>` : ""}
    ${svgMarkup}
    <div class="chart-legend">${legendHtml}</div>
    <noscript>
      <div class="chart-table-wrap">
        <table class="chart-table">
          <thead><tr>${["Category", ...seriesHeaders].map((col, idx) => `<th${idx > 0 ? ' class="num"' : ""}>${escapeHtml(col)}</th>`).join("")}</tr></thead>
          <tbody>${staticTableRowsHtml}</tbody>
        </table>
      </div>
    </noscript>
    <div class="chart-tooltip" id="teyrin-chart-tip" role="status" aria-live="polite"></div>
  </div>
  <script>
    (function () {
      var tip = document.getElementById("teyrin-chart-tip");
      if (!tip) return;
      function show(el, x, y) {
        var label = el.getAttribute("data-label") || "";
        var series = el.getAttribute("data-series") || "";
        var value = el.getAttribute("data-value") || "";
        tip.innerHTML = "";
        var title = document.createElement("strong");
        title.textContent = label;
        var detail = document.createElement("span");
        detail.textContent = series ? series + ": " + value : value;
        tip.appendChild(title);
        tip.appendChild(detail);
        tip.style.left = x + "px";
        tip.style.top = y + "px";
        tip.setAttribute("data-visible", "true");
      }
      function hide() {
        tip.setAttribute("data-visible", "false");
      }
      var targets = document.querySelectorAll(".chart-hit");
      for (var i = 0; i < targets.length; i += 1) {
        var el = targets[i];
        el.addEventListener("mousemove", function (ev) {
          show(ev.currentTarget, ev.clientX, ev.clientY);
        });
        el.addEventListener("mouseenter", function (ev) {
          show(ev.currentTarget, ev.clientX, ev.clientY);
        });
        el.addEventListener("focus", function (ev) {
          var rect = ev.currentTarget.getBoundingClientRect();
          show(ev.currentTarget, rect.left + rect.width / 2, rect.top);
        });
        el.addEventListener("mouseleave", hide);
        el.addEventListener("blur", hide);
      }
    })();
  </script>
</body>
</html>`;
}

function buildThemeStyleTag(theme: ArtifactThemeTokens): string {
  return `<style>
:root {
  color-scheme: ${theme.isDark ? "dark" : "light"};
  --teyrin-canvas: ${theme.canvas};
  --teyrin-surface: ${theme.surface};
  --teyrin-surface-sunken: ${theme.surfaceSunken};
  --teyrin-border: ${theme.border};
  --teyrin-ink: ${theme.ink};
  --teyrin-muted: ${theme.muted};
  --teyrin-accent: ${theme.accent};
  --teyrin-accent-soft: ${theme.accentSoft};
  --teyrin-success: ${theme.success};
  --teyrin-warning: ${theme.warning};
  --teyrin-danger: ${theme.danger};
  --teyrin-font-ui: ${theme.fontUi};
  --teyrin-font-mono: ${theme.fontMono};
}
</style>`;
}

export function buildSandboxedArtifactDocument(
  artifact: InteractiveArtifactPayload,
  theme: ArtifactThemeTokens = getDefaultArtifactThemeTokens(false),
): string {
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}" />`;

  if (artifact.kind === "chart") {
    const spec = parseChartSpec(artifact.code);
    if (spec) {
      return buildChartHtmlDocument(spec, theme);
    }
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  ${cspTag}
  <title>Invalid chart</title>
  ${buildThemeStyleTag(theme)}
  <style>
    body { margin: 0; padding: 20px; background: var(--teyrin-canvas); color: var(--teyrin-ink); font-family: var(--teyrin-font-ui); }
    .err { padding: 14px 16px; border: 1px solid var(--teyrin-danger); border-radius: 10px; background: var(--teyrin-surface); font-size: 13px; }
  </style>
</head>
<body>
  <div class="err">This chart block could not be parsed as valid chart JSON. Switch to <strong>Code</strong> to inspect it.</div>
</body>
</html>`;
  }

  if (artifact.kind === "svg") {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  ${cspTag}
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(artifact.title)}</title>
  ${buildThemeStyleTag(theme)}
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100%;
      background: var(--teyrin-canvas);
      color: var(--teyrin-ink);
      font-family: var(--teyrin-font-ui);
    }
    body {
      display: grid;
      place-items: center;
      padding: 20px;
    }
    .svg-stage {
      width: 100%;
      display: flex;
      justify-content: center;
      align-items: center;
      padding: 16px;
      border: 1px solid var(--teyrin-border);
      border-radius: 12px;
      background: var(--teyrin-surface);
      overflow: auto;
    }
    .svg-stage svg {
      max-width: 100%;
      height: auto;
      display: block;
    }
  </style>
</head>
<body>
  <div class="svg-stage">${artifact.code}</div>
</body>
</html>`;
  }

  const trimmed = artifact.code.trim();
  const hasFullDoc = /<!doctype\s+html|<html[\s>]/iu.test(trimmed);
  if (hasFullDoc) {
    if (/<head[\s>]/iu.test(trimmed)) {
      return trimmed.replace(
        /<head([^>]*)>/iu,
        `<head$1>\n  ${cspTag}\n  ${buildThemeStyleTag(theme)}`,
      );
    }
    if (/<html[^>]*>/iu.test(trimmed)) {
      return trimmed.replace(
        /<html([^>]*)>/iu,
        `<html$1>\n<head>\n  <meta charset="utf-8" />\n  ${cspTag}\n  ${buildThemeStyleTag(theme)}\n</head>`,
      );
    }
    return `<!doctype html>\n<html><head><meta charset="utf-8" />${cspTag}${buildThemeStyleTag(theme)}</head>${trimmed}</html>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  ${cspTag}
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(artifact.title)}</title>
  ${buildThemeStyleTag(theme)}
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 18px;
      background: var(--teyrin-canvas);
      color: var(--teyrin-ink);
      font-family: var(--teyrin-font-ui);
      line-height: 1.5;
    }
  </style>
</head>
<body>
${artifact.code}
</body>
</html>`;
}

export function getArtifactDownloadInfo(
  artifact: InteractiveArtifactPayload,
  theme?: ArtifactThemeTokens,
): {
  readonly filename: string;
  readonly mimeType: string;
  readonly content: string;
} {
  const slug =
    artifact.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 48) || "teyrin-artifact";

  if (artifact.kind === "svg") {
    return {
      filename: `${slug}.svg`,
      mimeType: "image/svg+xml;charset=utf-8",
      content: artifact.code,
    };
  }
  return {
    filename: `${slug}.html`,
    mimeType: "text/html;charset=utf-8",
    content: buildSandboxedArtifactDocument(artifact, theme),
  };
}
