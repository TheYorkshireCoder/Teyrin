import {
  documentWords,
  isNumericText,
  isRightToLeft,
  isTotalLabel,
  paperOf,
  type PaperV1,
} from "./locale.js";
import { renderChartSvg } from "./charts-svg.js";
import { renderDiagramSvg } from "./diagram-svg.js";
import {
  normalizeDocumentBlocks,
  resolveDocumentPalette,
  type DocumentPaletteTokensV1,
} from "./document-normalize.js";
import { chartValueText, DOCUMENT_THEME, inlineMarks } from "./docx.js";
import type {
  DocumentBlockV1,
  DocumentBrandProfileV1,
  DocumentCoverPageV1,
  DocumentDiagramStepV1,
  DocumentDiagramTypeV1,
  DocumentPaletteNameV1,
  DocumentTemplateV1,
} from "./plan.js";
import { chartColorsFor } from "./xlsx.js";

/*
 * A print-ready HTML page for a document plan, in the shared template design system.
 * Rendered to PDF by a sandboxed browser with scripts off, so it carries no script
 * and loads nothing from the network.
 */

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function inline(text: string): string {
  return inlineMarks(text)
    .map((piece) => {
      const safe = escapeHtml(piece.text).replace(/\n/gu, "<br>");
      let html = safe;
      if (piece.bold) html = `<strong>${html}</strong>`;
      if (piece.italic) html = `<em>${html}</em>`;
      if (piece.highlight) html = `<mark>${html}</mark>`;
      return html;
    })
    .join("");
}

function tableHtml(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  className = "",
  highlightRows?: readonly number[],
): string {
  const highlighted = new Set(highlightRows ?? []);
  const numeric = columns.map((_, index) => {
    const values = rows
      .map((row) => (row[index] ?? "").trim())
      .filter((value) => value !== "" && value !== "-" && value !== "—");
    return values.length > 0 && values.every(isNumericText);
  });
  const totalAt = isTotalLabel(rows.at(-1)?.[0] ?? "") ? rows.length - 1 : -1;
  const cls = (index: number) => (numeric[index] ? ' class="num"' : "");
  return [
    `<table${className ? ` class="${className}"` : ""}><thead><tr>`,
    ...columns.map(
      (column, index) => `<th${cls(index)}>${inline(column)}</th>`,
    ),
    "</tr></thead><tbody>",
    ...rows.map((row, rowIndex) => {
      const classes = [
        rowIndex === totalAt ? "total" : "",
        highlighted.has(rowIndex + 1) ? "row-highlight" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `<tr${classes ? ` class="${classes}"` : ""}>${row.map((cell, index) => `<td${cls(index)}>${inline(cell)}</td>`).join("")}</tr>`;
    }),
    "</tbody></table>",
  ].join("");
}

/** Steps as numbered cards. Text wraps, so nothing is ever cut short. */
function stepCardsHtml(
  diagramType: DocumentDiagramTypeV1,
  steps: readonly DocumentDiagramStepV1[],
): string {
  const columns =
    steps.length <= 4 ? Math.max(1, steps.length) : steps.length <= 6 ? 3 : 4;
  return `<ol class="step-strip" style="grid-template-columns: repeat(${columns}, minmax(0, 1fr))" aria-label="${escapeHtml(diagramType)}">${steps
    .map((step, index) => {
      const detail = step.detail ?? step.status;
      return `<li class="step-card"><div class="step-head"><span class="step-number">${index + 1}</span>${step.date ? `<span class="step-date">${inline(step.date)}</span>` : ""}</div><div class="step-label">${inline(step.label)}</div>${detail ? `<div class="step-detail">${inline(detail)}</div>` : ""}</li>`;
    })
    .join("")}</ol>`;
}

const BULLET_GLYPHS: Readonly<Record<string, string>> = {
  arrow: "➢",
  check: "✓",
  dash: "–",
  dot: "•",
  square: "▪",
};

function blockHtml(
  block: DocumentBlockV1,
  palette: DocumentPaletteTokensV1,
  language?: string,
  bannerHeadings = false,
): string {
  switch (block.type) {
    case "heading": {
      const isBanner =
        block.level === 1 && (block.banner === true || bannerHeadings);
      return `<h${block.level + 1}${isBanner ? ' class="heading-banner"' : ""}>${inline(block.text)}</h${block.level + 1}>`;
    }
    case "paragraph": {
      const styles = [
        block.align ? `text-align:${block.align}` : "",
        block.textColor ? `color:#${block.textColor}` : "",
        block.bold ? "font-weight:700" : "",
        block.underline ? "text-decoration:underline" : "",
        block.highlight && block.highlight !== "none"
          ? `background:#${block.highlight === "yellow" ? "FEF08A" : block.highlight === "green" ? "BBF7D0" : block.highlight === "cyan" ? "A5F3FC" : block.highlight === "magenta" ? "F5D0FE" : block.highlight === "red" ? "FECACA" : "E5E7EB"};padding:1pt 3pt`
          : "",
      ]
        .filter(Boolean)
        .join(";");
      return block.text
        .split(/\n{2,}/u)
        .map(
          (text) =>
            `<p${styles ? ` style="${styles}"` : ""}>${inline(text)}</p>`,
        )
        .join("");
    }
    case "quote":
      return `<blockquote>${inline(block.text)}</blockquote>`;
    case "bullets": {
      const glyph = block.bulletStyle
        ? BULLET_GLYPHS[block.bulletStyle]
        : undefined;
      if (glyph && block.bulletStyle !== "dot") {
        return `<ul class="custom-bullets">${block.items.map((item) => `<li><span class="bullet-glyph">${glyph}</span><span>${inline(item)}</span></li>`).join("")}</ul>`;
      }
      return `<ul>${block.items.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`;
    }
    case "numbered":
      return `<ol>${block.items.map((item) => `<li>${inline(item)}</li>`).join("")}</ol>`;
    case "table":
      return tableHtml(
        block.columns,
        block.rows,
        block.bordered ? "table-bordered" : "",
        block.highlightRows,
      );
    case "key_value":
      return [
        block.title ? `<h4>${inline(block.title)}</h4>` : "",
        `<table class="key-value${block.bordered ? " table-bordered" : ""}"><tbody>`,
        ...block.items.map(
          (item) =>
            `<tr><th class="kv-label">${inline(item.label)}</th><td class="kv-value">${inline(item.value)}</td></tr>`,
        ),
        "</tbody></table>",
      ].join("");
    case "page_break":
      return '<div class="page-break"></div>';
    case "metrics":
      return `<div class="metric-strip">${block.items
        .map(
          (item) =>
            `<div class="metric-card"><div class="metric-label">${inline(item.label)}</div><div class="metric-value">${inline(item.value)}${item.unit ? ` <span class="metric-unit">${inline(item.unit)}</span>` : ""}</div>${item.delta ? `<div class="metric-delta">${inline(item.delta)}</div>` : ""}${item.sourceRef ? `<div class="metric-source">${inline(item.sourceRef)}</div>` : ""}</div>`,
        )
        .join("")}</div>`;
    case "figure": {
      const chartSvg = block.chart
        ? `<div class="figure-chart">${renderChartSvg(
            { ...block.chart, title: undefined },
            {
              height: 250,
              ...(language ? { language } : {}),
              mutedColor: `#${palette.muted}`,
              palette: chartColorsFor(palette.accent).map((c) => `#${c}`),
              titleColor: `#${palette.navy}`,
            },
          )}</div>`
        : "";
      const fallbackTable =
        block.chart && block.chart.series.length > 0
          ? tableHtml(
              [
                block.chart.xAxisLabel ?? "Category",
                ...block.chart.series.map((s) => s.name),
              ],
              block.chart.categories.map((cat, idx) => [
                cat,
                ...block.chart!.series.map((s) =>
                  chartValueText(s.values[idx], block.chart!, language),
                ),
              ]),
              "figure-data",
            )
          : "";
      return [
        '<figure class="doc-figure">',
        `<figcaption><strong>${inline(block.title)}</strong></figcaption>`,
        block.summaryText ? `<p>${inline(block.summaryText)}</p>` : "",
        chartSvg,
        fallbackTable,
        block.caption || block.sourceRef
          ? `<p class="figure-meta">${escapeHtml([block.caption, block.sourceRef ? `Source: ${block.sourceRef}` : undefined].filter(Boolean).join(" • "))}</p>`
          : "",
        "</figure>",
      ].join("");
    }
    case "section_break":
      return block.label
        ? `<div class="section-break"><span>${inline(block.label)}</span></div>`
        : '<hr class="section-break-rule">';
    case "sources":
      return `<section class="doc-sources"><h3>${inline(block.title ?? "Sources")}</h3><ul>${block.items
        .map(
          (item) =>
            `<li><strong>${inline(item.label)}:</strong> ${inline(item.reference)}${item.revision ? ` (${escapeHtml(item.revision)})` : ""}${item.url ? ` — ${escapeHtml(item.url)}` : ""}</li>`,
        )
        .join("")}</ul></section>`;
    case "callout":
      return `<aside class="doc-callout doc-callout--${block.tone ?? "info"}">${block.title ? `<div class="doc-callout__title">${inline(block.title)}</div>` : ""}<p>${inline(block.text)}</p></aside>`;
    case "diagram": {
      const svg = renderDiagramSvg(
        block.diagramType,
        block.steps,
        palette,
        block.title,
      );
      return [
        '<figure class="doc-figure doc-diagram">',
        block.title
          ? `<figcaption><strong>${inline(block.title)}</strong></figcaption>`
          : "",
        svg
          ? `<div class="diagram-svg">${svg}</div>`
          : stepCardsHtml(block.diagramType, block.steps),
        block.caption || block.sourceRef
          ? `<p class="figure-meta">${escapeHtml([block.caption, block.sourceRef ? `Source: ${block.sourceRef}` : undefined].filter(Boolean).join(" • "))}</p>`
          : "",
        "</figure>",
      ].join("");
    }
    case "image":
      return [
        '<figure class="doc-figure doc-image">',
        block.dataUrl
          ? `<img src="${escapeHtml(block.dataUrl)}" alt="${escapeHtml(block.altText ?? block.caption ?? "Embedded visual")}" />`
          : "",
        block.caption || block.sourceRef
          ? `<p class="figure-meta">${escapeHtml([block.caption, block.sourceRef ? `Source: ${block.sourceRef}` : undefined].filter(Boolean).join(" • "))}</p>`
          : "",
        "</figure>",
      ].join("");
    case "appendix":
      return `<section class="doc-appendix"><h2>${inline(block.title)}</h2>${block.blocks.map((inner) => blockHtml(inner, palette, language, bannerHeadings)).join("")}</section>`;
  }
}

export function documentStylesheet(
  palette: DocumentPaletteTokensV1 = DOCUMENT_THEME,
  brandProfile?: DocumentBrandProfileV1,
  paper: PaperV1 = "A4",
): string {
  const t = palette;
  const margins = brandProfile?.marginsMm;
  const topMm = margins?.top ?? 22;
  const rightMm = margins?.right ?? 20;
  const bottomMm = margins?.bottom ?? 24;
  const leftMm = margins?.left ?? 20;
  const bodyFontCss = brandProfile?.bodyFont
    ? `"${brandProfile.bodyFont.replace(/"/gu, "")}", "Segoe UI", -apple-system, BlinkMacSystemFont, Calibri, Arial, sans-serif`
    : `"Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Calibri, Arial, sans-serif`;
  const headingFontCss = brandProfile?.headingFont
    ? `"${brandProfile.headingFont.replace(/"/gu, "")}", ${bodyFontCss}`
    : bodyFontCss;
  return `
@page { size: ${paper}; margin: ${topMm}mm ${rightMm}mm ${bottomMm}mm ${leftMm}mm; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body {
  margin: 0;
  color: #${t.body};
  font-family: ${bodyFontCss};
  font-size: 10.5pt;
  line-height: 1.55;
  font-kerning: normal;
  font-variant-numeric: tabular-nums;
}
h1, h2, h3, h4 { font-family: ${headingFontCss}; }
.doc-brand-bar { display: flex; align-items: center; justify-content: space-between; gap: 10pt; margin-bottom: 10pt; }
.doc-brand-logo { max-height: 28pt; max-width: 140pt; object-fit: contain; }
.doc-brand-name { font-size: 9pt; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #${t.muted}; }
.doc-cover { min-height: 236mm; display: flex; flex-direction: column; justify-content: center; padding: 24pt 0; page-break-after: always; break-after: page; border-bottom: 3pt solid #${t.accent}; }
.doc-cover__badge { display: inline-block; width: fit-content; padding: 3pt 9pt; margin-bottom: 12pt; border-radius: 4pt; background: #${t.accentSoft}; color: #${t.accent}; font-size: 8.5pt; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; }
.doc-cover h1 { margin: 0 0 10pt; color: #${t.navy}; font-size: 38pt; letter-spacing: -0.02em; line-height: 1.12; }
.doc-cover .subtitle { margin: 0 0 18pt; color: #${t.muted}; font-size: 14pt; }
.doc-cover__meta { margin-top: 24pt; padding-top: 12pt; border-top: 0.75pt solid #${t.rule}; display: grid; gap: 4pt; font-size: 9.5pt; color: #${t.muted}; }
.doc-toc { margin: 0 0 18pt; padding: 10pt 12pt; background: #${t.tableStripe}; border: 0.75pt solid #${t.rule}; border-radius: 5pt; break-inside: avoid; }
.doc-toc h2 { margin: 0 0 6pt; border: 0; font-size: 12pt; }
.doc-toc ul { margin: 0; padding: 0; list-style: none; }
.doc-toc li { margin: 0; padding: 3pt 0; border-top: 0.5pt solid #${t.rule}; }
.doc-toc li:first-child { border-top: 0; }
.doc-toc a { color: #${t.navy}; font-weight: 600; text-decoration: none; }
.doc-toc .toc-2 { padding-left: 12pt; }
.doc-toc .toc-2 a { font-weight: 400; color: #${t.body}; }
.doc-title { margin: 0 0 18pt; padding-bottom: 12pt; border-bottom: 2.5pt solid #${t.accent}; }
.doc-title h1 { margin: 0; color: #${t.navy}; font-size: 26pt; line-height: 1.15; letter-spacing: -0.01em; font-weight: 700; }
.doc-title .subtitle { margin: 6pt 0 0; color: #${t.muted}; font-size: 13pt; line-height: 1.35; }
h2 { margin: 20pt 0 6pt; padding-bottom: 4pt; border-bottom: 0.75pt solid #${t.rule}; color: #${t.navy}; font-size: 15pt; line-height: 1.25; break-after: avoid; }
h3 { margin: 14pt 0 4pt; color: #${t.accent}; font-size: 12.5pt; line-height: 1.3; break-after: avoid; }
h4 { margin: 12pt 0 3pt; color: #${t.navy}; font-size: 11pt; break-after: avoid; }
p { margin: 0 0 7pt; orphans: 3; widows: 3; }
strong { color: #${t.navy}; }
ul, ol { margin: 0 0 9pt; padding-inline-start: 18pt; }
li { margin: 0 0 3pt; padding-left: 2pt; }
ul li::marker { color: #${t.accent}; }
ol li::marker { color: #${t.accent}; font-weight: 700; }
blockquote {
  margin: 10pt 0 12pt; padding: 9pt 12pt;
  border-left: 3pt solid #${t.accent}; border-radius: 0 4pt 4pt 0;
  background: #${t.accentSoft}; color: #${t.navy}; font-style: italic;
  break-inside: avoid;
}
.doc-callout { margin: 10pt 0 12pt; padding: 9pt 12pt; border-left: 3.5pt solid #${t.accent}; border-radius: 0 5pt 5pt 0; background: #${t.accentSoft}; break-inside: avoid; }
.doc-callout--warning { border-left-color: #B45309; background: #FEF3C7; }
.doc-callout--danger { border-left-color: #B91C1C; background: #FEF2F2; }
.doc-callout--danger .doc-callout__title { color: #991B1B; }
.doc-callout--success { border-left-color: #15803D; background: #ECFDF5; }
mark { background: #FEF08A; color: inherit; padding: 0 2pt; }
.heading-banner { padding: 7pt 10pt; background: #${t.accentSoft}; border: 0.75pt solid #${t.accent}; border-left: 4pt solid #${t.navy}; border-radius: 2pt; }
.custom-bullets { list-style: none; padding-inline-start: 0; }
.custom-bullets li { display: flex; gap: 6pt; padding-left: 0; }
.bullet-glyph { color: #${t.accent}; font-weight: 700; min-width: 12pt; }
.table-bordered th, .table-bordered td { border: 0.75pt solid #${t.rule}; }
.key-value th.kv-label { width: 32%; background: transparent; color: #${t.navy}; border-radius: 0; font-weight: 700; padding: 4pt 8pt; }
.key-value td.kv-value { padding: 4pt 8pt; }
.key-value.table-bordered th.kv-label { background: #${t.tableStripe}; }
tr.row-highlight td { background: #FEF08A !important; }
.diagram-svg svg { display: block; max-width: 100%; height: auto; margin: 6pt auto; }
.page-break { break-before: page; page-break-before: always; }
.doc-cover__client-logo { max-height: 70pt; max-width: 240pt; object-fit: contain; margin: 20pt auto; display: block; }
.doc-cover__address { font-size: 9pt; color: #${t.muted}; margin-bottom: 12pt; line-height: 1.4; }
.doc-cover__control { margin-top: 24pt; width: 100%; border-collapse: collapse; font-size: 9.5pt; }
.doc-cover__control th, .doc-cover__control td { border: 0.75pt solid #${t.rule}; padding: 5pt 8pt; text-align: start; }
.doc-cover__control th { width: 34%; background: #${t.tableStripe}; color: #${t.navy}; font-weight: 700; }
.doc-callout p:last-child { margin-bottom: 0; }
.doc-callout__title { font-weight: 700; font-size: 10pt; color: #${t.navy}; margin-bottom: 3pt; }
table { width: 100%; margin: 6pt 0 14pt; border-collapse: collapse; font-size: 9.5pt; }
thead { display: table-header-group; }
th { padding: 6pt 8pt; background: #${t.tableHeader}; color: #fff; font-weight: 600; text-align: start; }
th:first-child { border-top-left-radius: 3pt; }
th:last-child { border-top-right-radius: 3pt; }
td { padding: 5.5pt 8pt; border-bottom: 0.75pt solid #${t.rule}; vertical-align: top; }
tbody tr:nth-child(even) td { background: #${t.tableStripe}; }
tr { break-inside: avoid; }
.num { text-align: end; }
tbody tr.total td { background: #${t.accentSoft}; border-top: 1pt solid #${t.navy}; color: #${t.navy}; font-weight: 700; }
.figure-data { font-size: 8.5pt; }
.figure-data th { background: #${t.tableStripe}; color: #${t.navy}; border-radius: 0; }
.figure-data tbody tr:nth-child(even) td { background: transparent; }
.metric-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(110pt, 1fr)); gap: 8pt; margin: 10pt 0 14pt; break-inside: avoid; }
.metric-card { padding: 8pt 10pt; border-radius: 5pt; background: #${t.accentSoft}; border: 0.75pt solid #${t.rule}; }
.metric-label { font-size: 8pt; text-transform: uppercase; letter-spacing: 0.04em; color: #${t.muted}; }
.metric-value { margin-top: 2pt; font-size: 16pt; font-weight: 700; color: #${t.navy}; }
.metric-unit, .metric-delta { font-size: 8.5pt; color: #${t.accent}; font-weight: 600; }
.metric-source, .figure-meta { font-size: 8pt; color: #${t.muted}; margin-top: 3pt; }
.doc-figure { margin: 14pt 0 16pt; padding: 0; }
.doc-figure figcaption { break-after: avoid; }
.figure-chart, .doc-image, .doc-diagram { break-inside: avoid; }
.step-strip { display: grid; gap: 8pt; margin: 8pt 0 4pt; padding: 0; list-style: none; }
.step-card { margin: 0; padding: 8pt 10pt 9pt; border: 0.75pt solid #${t.rule}; border-top: 2pt solid #${t.accent}; border-radius: 4pt; background: #${t.accentSoft}; }
.step-head { display: flex; align-items: center; justify-content: space-between; gap: 6pt; }
.step-number { display: grid; place-items: center; width: 15pt; height: 15pt; border-radius: 50%; background: #${t.accent}; color: #fff; font-size: 8pt; font-weight: 700; }
.step-date { color: #${t.accent}; font-size: 8.5pt; font-weight: 600; }
.step-label { margin-top: 5pt; color: #${t.navy}; font-size: 10pt; font-weight: 700; line-height: 1.3; }
.step-detail { margin-top: 2pt; font-size: 9pt; line-height: 1.4; }
.figure-chart { margin: 8pt 0; }
.doc-image img { max-width: 100%; height: auto; border-radius: 4pt; display: block; margin: 4pt 0; }
.section-break { margin: 16pt 0 10pt; padding-top: 8pt; border-top: 0.75pt solid #${t.rule}; font-size: 8.5pt; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #${t.muted}; }
.section-break-rule { border: 0; border-top: 0.75pt solid #${t.rule}; margin: 16pt 0; }
.doc-sources { margin-top: 16pt; padding-top: 8pt; border-top: 0.75pt solid #${t.rule}; font-size: 9pt; color: #${t.muted}; }
@media print {
  .doc-figure { margin: 10pt 0 12pt; }
  .figure-chart { margin: 4pt 0; }
  .figure-chart svg { display: block; max-height: 70mm; margin: auto; }
  .metric-strip, table { margin: 5pt 0 8pt; }
  .metric-card { padding: 5pt 8pt; }
  th, td { padding: 3.5pt 6pt; }
  table:has(tbody tr:last-child:nth-child(-n+5)) { break-inside: avoid; }
}
.doc-appendix { break-before: page; page-break-before: always; padding-top: 6pt; }
`;
}

function renderBrandBarHtml(brandProfile?: DocumentBrandProfileV1): string {
  if (!brandProfile) return "";
  const showLogo =
    brandProfile.logoDataUrl && brandProfile.logoPlacement !== "none";
  if (!showLogo && !brandProfile.brandName) return "";
  const logoImg = showLogo
    ? `<img class="doc-brand-logo" src="${escapeHtml(brandProfile.logoDataUrl!)}" alt="${escapeHtml(brandProfile.brandName ?? "Brand logo")}">`
    : "";
  const nameSpan = brandProfile.brandName
    ? `<span class="doc-brand-name">${escapeHtml(brandProfile.brandName)}</span>`
    : "";
  const logoRight =
    brandProfile.logoPlacement === "cover_top_right" ||
    brandProfile.logoPlacement === "header_right";
  return `<div class="doc-brand-bar">${logoRight ? `${nameSpan}${logoImg}` : `${logoImg}${nameSpan}`}</div>`;
}

function renderCoverHtml(input: {
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly coverPage: DocumentCoverPageV1;
  readonly subtitle?: string;
  readonly title: string;
  readonly words: ReturnType<typeof documentWords>;
}): string {
  const c = input.coverPage;
  const names = input.words.cover;
  const meta = (
    ["organization", "author", "date", "version", "classification"] as const
  )
    .map((name) =>
      c[name]
        ? `<div>${names ? `<strong>${names[name]}:</strong> ` : ""}${inline(c[name])}</div>`
        : "",
    )
    .join("");
  const hasExplicitControlFields = Boolean(
    c.controlTable?.length ||
    c.documentNumber ||
    c.preparedBy ||
    c.approvedBy ||
    c.clientName,
  );
  const controlRows =
    c.controlTable && c.controlTable.length > 0
      ? c.controlTable
      : hasExplicitControlFields
        ? [
            c.documentNumber
              ? { label: "Document Number", value: c.documentNumber }
              : undefined,
            c.version ? { label: "Revision", value: c.version } : undefined,
            c.organization
              ? { label: "Organisation", value: c.organization }
              : undefined,
            c.preparedBy
              ? { label: "Prepared By", value: c.preparedBy }
              : c.author
                ? { label: "Author", value: c.author }
                : undefined,
            c.approvedBy
              ? { label: "Approved By", value: c.approvedBy }
              : undefined,
            c.clientName ? { label: "Client", value: c.clientName } : undefined,
            c.classification
              ? { label: "Classification", value: c.classification }
              : undefined,
            c.date ? { label: "Date", value: c.date } : undefined,
          ].filter(
            (e): e is { readonly label: string; readonly value: string } =>
              Boolean(e),
          )
        : [];
  const addressHtml = c.addressLines?.length
    ? `<div class="doc-cover__address">${c.addressLines.map((l) => escapeHtml(l)).join("<br>")}</div>`
    : "";
  const clientLogoHtml = c.clientLogoDataUrl
    ? `<img class="doc-cover__client-logo" src="${escapeHtml(c.clientLogoDataUrl)}" alt="${escapeHtml(c.clientName ?? "Client logo")}">`
    : "";
  const controlHtml =
    controlRows.length > 0
      ? `<table class="doc-cover__control"><tbody>${controlRows.map((row) => `<tr><th>${inline(row.label)}</th><td>${inline(row.value)}</td></tr>`).join("")}</tbody></table>`
      : "";
  return [
    '<section class="doc-cover">',
    renderBrandBarHtml(input.brandProfile),
    addressHtml,
    c.badge ? `<span class="doc-cover__badge">${inline(c.badge)}</span>` : "",
    `<h1>${inline(input.title)}</h1>`,
    input.subtitle ? `<p class="subtitle">${inline(input.subtitle)}</p>` : "",
    clientLogoHtml,
    controlHtml || (meta ? `<div class="doc-cover__meta">${meta}</div>` : ""),
    "</section>",
  ].join("");
}

/** A complete HTML page for a document plan, ready to print to PDF. */
export function buildDocumentHtml(input: {
  readonly blocks: readonly DocumentBlockV1[];
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly country?: string;
  readonly coverPage?: DocumentCoverPageV1;
  readonly includeTableOfContents?: boolean;
  readonly language?: string;
  readonly palette?: DocumentPaletteNameV1;
  readonly subtitle?: string;
  readonly template?: DocumentTemplateV1;
  readonly title: string;
}): string {
  const palette = resolveDocumentPalette(
    input.template,
    input.palette,
    input.brandProfile,
  );
  const words = documentWords(input.language, input.country);
  const blocks = normalizeDocumentBlocks(input.title, input.blocks);
  const headings = blocks.filter(
    (b): b is Extract<DocumentBlockV1, { readonly type: "heading" }> =>
      b.type === "heading" && b.level <= 2,
  );
  const tocHtml =
    input.includeTableOfContents && headings.length > 0
      ? `<nav class="doc-toc" aria-label="${words.contents}"><h2>${words.contents}</h2><ul>${headings
          .map(
            (h, index) =>
              `<li class="toc-${h.level}"><a href="#section-${index + 1}">${inline(h.text)}</a></li>`,
          )
          .join("")}</ul></nav>`
      : "";
  const headerHtml = input.coverPage
    ? renderCoverHtml({
        ...(input.brandProfile ? { brandProfile: input.brandProfile } : {}),
        coverPage: input.coverPage,
        ...(input.subtitle ? { subtitle: input.subtitle } : {}),
        title: input.title,
        words,
      })
    : [
        '<header class="doc-title">',
        renderBrandBarHtml(input.brandProfile),
        `<h1>${inline(input.title)}</h1>`,
        input.subtitle
          ? `<p class="subtitle">${inline(input.subtitle)}</p>`
          : "",
        "</header>",
      ].join("");

  let sectionNumber = 0;
  const bannerHeadings = input.brandProfile?.headingStyle === "banner";
  return [
    "<!DOCTYPE html>",
    `<html lang="${escapeHtml(input.language ?? "en")}" dir="${isRightToLeft(input.language) ? "rtl" : "ltr"}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`,
    `<title>${escapeHtml(input.title)}</title>`,
    `<style>${documentStylesheet(palette, input.brandProfile, paperOf(input.country))}</style>`,
    "</head><body>",
    headerHtml,
    tocHtml,
    ...blocks.map((block) => {
      if (block.type !== "heading" || block.level > 2)
        return blockHtml(block, palette, input.language, bannerHeadings);
      sectionNumber += 1;
      const isBanner =
        block.level === 1 && (block.banner === true || bannerHeadings);
      return `<h${block.level + 1} id="section-${sectionNumber}"${isBanner ? ' class="heading-banner"' : ""}>${inline(block.text)}</h${block.level + 1}>`;
    }),
    "</body></html>",
  ].join("");
}

/** Header and footer for the printed pages: title, and page X of Y. */
export function documentPrintChrome(
  title: string,
  language?: string,
): {
  readonly footerTemplate: string;
  readonly headerTemplate: string;
} {
  const t = DOCUMENT_THEME;
  const [before, between] = documentWords(language).page;
  const base = `font-family: 'Segoe UI', -apple-system, 'Helvetica Neue', Arial, sans-serif; font-size: 7.5pt; color: #${t.muted}; width: 100%; padding: 0 20mm;`;
  return {
    footerTemplate: `<div style="${base} text-align: right;">${before}<span class="pageNumber"></span>${between}<span class="totalPages"></span></div>`,
    headerTemplate: `<div style="${base} text-align: right;">${escapeHtml(title)}</div>`,
  };
}
