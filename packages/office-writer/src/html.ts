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

function toneHex(
  tone: string | undefined,
  palette: DocumentPaletteTokensV1,
): { readonly bg: string; readonly fg: string; readonly solid: string } {
  switch (tone) {
    case "success":
      return { bg: "#ECFDF5", fg: "#166534", solid: "#15803D" };
    case "warning":
      return { bg: "#FEF3C7", fg: "#92400E", solid: "#D97706" };
    case "danger":
      return { bg: "#FEF2F2", fg: "#991B1B", solid: "#B91C1C" };
    case "muted":
      return { bg: "#F1F5F9", fg: "#475569", solid: "#64748B" };
    case "accent":
      return {
        bg: `#${palette.accentSoft}`,
        fg: `#${palette.accent}`,
        solid: `#${palette.accent}`,
      };
    default:
      return {
        bg: `#${palette.tableStripe}`,
        fg: `#${palette.navy}`,
        solid: `#${palette.navy}`,
      };
  }
}

function tableBadgeClass(cell: string): string {
  const upper = cell.trim().toUpperCase();
  if (/(?:URGENT|HIGH RISK|CRITICAL|BLOCKED|RED|OVERDUE|DANGER)/u.test(upper)) {
    return "doc-badge doc-badge--danger";
  }
  if (
    /(?:HIGH|VERY HIGH|APPLY NOW|QUICK WIN|PROOF|GOAL HIT|LIVE|DONE|PASS|SUCCESS)/u.test(
      upper,
    )
  ) {
    return "doc-badge doc-badge--success";
  }
  if (
    /(?:WAIT|WARN|MEDIUM|WEEK|JAN|Q[1-4]|CLAIM|PREP|REVIEW|AUDIT)/u.test(upper)
  ) {
    return "doc-badge doc-badge--warning";
  }
  if (/(?:SKIP|NONE|LOW|OPTIONAL|HOLD)/u.test(upper)) {
    return "doc-badge doc-badge--muted";
  }
  return "doc-badge doc-badge--accent";
}

function tableHtml(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  className = "",
  highlightRows?: readonly number[],
  badgeColumns?: readonly number[],
): string {
  const highlighted = new Set(highlightRows ?? []);
  const badged = new Set(badgeColumns ?? []);
  const numeric = columns.map((_, index) => {
    if (badged.has(index)) return false;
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
      return `<tr${classes ? ` class="${classes}"` : ""}>${row
        .map((cell, index) => {
          const trimmed = cell.trim();
          const content =
            badged.has(index) &&
            trimmed.length > 0 &&
            trimmed !== "—" &&
            trimmed !== "-"
              ? `<span class="${tableBadgeClass(trimmed)}">${inline(trimmed)}</span>`
              : inline(cell);
          return `<td${cls(index)}>${content}</td>`;
        })
        .join("")}</tr>`;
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
        block.badgeColumns,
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
    case "card_grid": {
      const cols = block.columns ?? (block.cards.length === 3 ? 3 : 2);
      return [
        '<section class="doc-card-grid-wrap">',
        block.title
          ? `<h3 class="doc-block-title">${inline(block.title)}</h3>`
          : "",
        `<div class="doc-card-grid doc-card-grid--${cols}">`,
        ...block.cards.map((card) => {
          const colors = toneHex(card.tone, palette);
          return [
            `<article class="doc-exec-card" style="border-top-color:${colors.solid}">`,
            '<div class="doc-exec-card__head">',
            `<h4>${inline(card.title)}</h4>`,
            card.badge
              ? `<span class="doc-badge" style="background:${colors.bg};color:${colors.fg}">${inline(card.badge)}</span>`
              : "",
            "</div>",
            card.subtitle
              ? `<div class="doc-exec-card__sub">${inline(card.subtitle)}</div>`
              : "",
            card.body ? `<p>${inline(card.body)}</p>` : "",
            card.bullets?.length
              ? `<ul>${card.bullets.map((b) => `<li>${inline(b)}</li>`).join("")}</ul>`
              : "",
            "</article>",
          ].join("");
        }),
        "</div>",
        "</section>",
      ].join("");
    }
    case "allocation_bar": {
      const total = Math.max(
        1,
        block.items.reduce((sum, item) => sum + Math.max(0, item.value), 0),
      );
      if (block.variant === "horizontal") {
        const maxVal = Math.max(
          1,
          ...block.items.map((item) => Math.max(0, item.value)),
        );
        return [
          '<section class="doc-alloc doc-alloc--horizontal">',
          block.title
            ? `<div class="doc-alloc__title">${inline(block.title)}</div>`
            : "",
          block.subtitle
            ? `<div class="doc-alloc__sub">${inline(block.subtitle)}</div>`
            : "",
          '<div class="doc-hbar-list">',
          ...block.items.map((item) => {
            const colors = toneHex(item.tone, palette);
            const pct = Math.max(4, Math.min(100, (item.value / maxVal) * 100));
            return [
              '<div class="doc-hbar-row">',
              `<div class="doc-hbar-label">${inline(item.label)}</div>`,
              `<div class="doc-hbar-track"><div class="doc-hbar-fill" style="width:${pct.toFixed(1)}%;background:${colors.solid}"></div></div>`,
              `<div class="doc-hbar-val"><strong>${inline(item.displayValue ?? String(item.value))}</strong>${item.detail ? ` <span>${inline(item.detail)}</span>` : ""}</div>`,
              "</div>",
            ].join("");
          }),
          "</div>",
          "</section>",
        ].join("");
      }
      return [
        '<section class="doc-alloc doc-alloc--segmented">',
        block.title
          ? `<div class="doc-alloc__title">${inline(block.title)}</div>`
          : "",
        block.subtitle
          ? `<div class="doc-alloc__sub">${inline(block.subtitle)}</div>`
          : "",
        '<div class="doc-seg-bar">',
        ...block.items.map((item) => {
          const colors = toneHex(item.tone, palette);
          const pct = Math.max(4, (item.value / total) * 100);
          return `<div class="doc-seg-slice" style="flex:${pct.toFixed(2)} 1 0;background:${colors.solid}">${inline(item.displayValue ?? `${Math.round(pct)}%`)}</div>`;
        }),
        "</div>",
        `<div class="doc-seg-legend" style="grid-template-columns:repeat(${Math.min(5, block.items.length)},minmax(0,1fr))">`,
        ...block.items.map((item) => {
          const colors = toneHex(item.tone, palette);
          return [
            '<div class="doc-seg-item">',
            `<div class="doc-seg-item__title" style="color:${colors.solid}">${inline(item.label)}</div>`,
            item.detail
              ? `<div class="doc-seg-item__detail">${inline(item.detail)}</div>`
              : "",
            "</div>",
          ].join("");
        }),
        "</div>",
        "</section>",
      ].join("");
    }
    case "checklist":
      return [
        '<section class="doc-checklist">',
        block.title
          ? `<div class="doc-checklist__title">${inline(block.title)}</div>`
          : "",
        block.subtitle
          ? `<div class="doc-checklist__sub">${inline(block.subtitle)}</div>`
          : "",
        "<ul>",
        ...block.items.map(
          (item) =>
            `<li><span class="doc-check-box">${item.checked ? "☑" : "☐"}</span><span class="doc-check-body"><strong>${inline(item.text)}</strong>${item.detail ? ` <span class="doc-check-detail">${inline(item.detail)}</span>` : ""}</span>${item.tag ? `<span class="doc-badge doc-badge--muted">${inline(item.tag)}</span>` : ""}</li>`,
        ),
        "</ul>",
        "</section>",
      ].join("");
    case "code_block":
      return [
        `<figure class="doc-code doc-code--${block.theme ?? "dark"}">`,
        block.title
          ? `<figcaption class="doc-code__title">${inline(block.title)}${block.language ? ` <span>${escapeHtml(block.language)}</span>` : ""}</figcaption>`
          : "",
        `<pre><code>${escapeHtml(block.code)}</code></pre>`,
        "</figure>",
      ].join("");
    case "numbered_steps":
      return [
        '<section class="doc-steps">',
        block.title
          ? `<h3 class="doc-block-title">${inline(block.title)}</h3>`
          : "",
        '<ol class="doc-steps__list">',
        ...block.steps.map((step, index) => {
          const badge = step.badge ?? String(index + 1).padStart(2, "0");
          return [
            '<li class="doc-steps__item">',
            `<span class="doc-steps__num">${inline(badge)}</span>`,
            '<div class="doc-steps__body">',
            `<div class="doc-steps__label">${inline(step.label)}</div>`,
            step.detail
              ? `<div class="doc-steps__detail">${inline(step.detail)}</div>`
              : "",
            "</div>",
            "</li>",
          ].join("");
        }),
        "</ol>",
        "</section>",
      ].join("");
    case "architecture_layers":
      return [
        '<figure class="doc-arch">',
        block.title
          ? `<figcaption class="doc-block-title">${inline(block.title)}</figcaption>`
          : "",
        '<div class="doc-arch__stack">',
        ...block.layers.flatMap((layer, lIdx) => {
          const cols = Math.min(3, Math.max(1, layer.nodes.length));
          const arrow =
            lIdx > 0
              ? '<div class="doc-arch__arrow" aria-hidden="true">↓</div>'
              : "";
          const tier = [
            `<div class="doc-arch__tier" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">`,
            ...layer.nodes.map((node) => {
              const colors = toneHex(node.tone ?? layer.tone, palette);
              const isDark = (node.tone ?? layer.tone) === "primary";
              return [
                `<div class="doc-arch__node${isDark ? " doc-arch__node--dark" : ""}" style="${isDark ? `background:${colors.solid};border-color:${colors.solid};color:#fff` : `background:${colors.bg};border-color:#${palette.rule}`}">`,
                `<div class="doc-arch__node-title">${inline(node.title)}</div>`,
                node.subtitle
                  ? `<div class="doc-arch__node-sub">${inline(node.subtitle)}</div>`
                  : "",
                "</div>",
              ].join("");
            }),
            "</div>",
          ].join("");
          return arrow ? [arrow, tier] : [tier];
        }),
        "</div>",
        block.caption
          ? `<p class="figure-meta">${inline(block.caption)}</p>`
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
.doc-cover--dark {
  min-height: 248mm;
  margin: -22mm -20mm 0 -20mm;
  padding: 24mm 20mm 20mm 20mm;
  background: linear-gradient(155deg, #0D2238 0%, #${t.navy} 55%, #163350 100%);
  color: #F8FAFC;
  border-top: 6pt solid #D97706;
  border-bottom: 0;
  justify-content: space-between;
}
.doc-cover--dark .doc-brand-name { color: #F59E0B; }
.doc-cover--dark .doc-cover__eyebrow {
  font-size: 8.5pt;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: #F59E0B;
  margin: 0 0 10pt;
}
.doc-cover--dark h1 { color: #FFFFFF; font-size: 36pt; margin: 0 0 12pt; }
.doc-cover--dark .doc-cover__accent-rule {
  width: 54pt;
  height: 3.5pt;
  border-radius: 2pt;
  background: #F59E0B;
  margin: 2pt 0 16pt;
}
.doc-cover--dark .subtitle { color: #CBD5E1; font-size: 13.5pt; line-height: 1.45; max-width: 92%; }
.doc-cover--dark .doc-cover__badge {
  background: rgba(255, 255, 255, 0.08);
  color: #E2E8F0;
  border: 0.75pt solid rgba(255, 255, 255, 0.24);
}
.doc-cover__highlights {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8pt;
  margin: 14pt 0;
}
.doc-cover__pill {
  padding: 7pt 10pt;
  border-radius: 4pt;
  border: 0.75pt solid rgba(255, 255, 255, 0.2);
  background: rgba(255, 255, 255, 0.05);
  color: #E2E8F0;
  font-size: 9pt;
  font-weight: 600;
  text-align: center;
}
.doc-cover__kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(95pt, 1fr));
  gap: 10pt;
  margin: 16pt 0;
}
.doc-cover__kpi {
  padding: 10pt 11pt;
  border-radius: 5pt;
  background: rgba(255, 255, 255, 0.08);
  border: 0.75pt solid rgba(255, 255, 255, 0.16);
  border-top: 2.5pt solid #F59E0B;
}
.doc-cover__kpi-val { font-size: 17pt; font-weight: 800; color: #FFFFFF; line-height: 1.15; }
.doc-cover__kpi-lbl { margin-top: 4pt; font-size: 7.5pt; letter-spacing: 0.06em; text-transform: uppercase; color: #CBD5E1; line-height: 1.3; }
.doc-cover--dark .doc-cover__meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120pt, 1fr));
  gap: 12pt;
  border-top: 0.75pt solid rgba(255, 255, 255, 0.2);
  color: #E2E8F0;
}
.doc-cover--dark .doc-cover__meta strong {
  display: block;
  font-size: 7.5pt;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #F59E0B;
  margin-bottom: 2pt;
}
.doc-badge {
  display: inline-block;
  padding: 1.5pt 6pt;
  border-radius: 3pt;
  font-size: 7.5pt;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  white-space: nowrap;
}
.doc-badge--danger { background: #FEE2E2; color: #991B1B; }
.doc-badge--success { background: #DCFCE7; color: #166534; }
.doc-badge--warning { background: #FEF3C7; color: #92400E; }
.doc-badge--muted { background: #F1F5F9; color: #475569; }
.doc-badge--accent { background: #${t.accentSoft}; color: #${t.accent}; }
.doc-card-grid-wrap { margin: 10pt 0 14pt; }
.doc-block-title { margin: 0 0 8pt; color: #${t.navy}; font-size: 11.5pt; break-after: avoid; }
.doc-card-grid { display: grid; gap: 10pt; }
.doc-card-grid--2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.doc-card-grid--3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.doc-exec-card {
  padding: 10pt 11pt;
  border: 0.75pt solid #${t.rule};
  border-top: 3pt solid #${t.navy};
  border-radius: 5pt;
  background: #FFFFFF;
  break-inside: avoid;
}
.doc-exec-card__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 6pt; margin-bottom: 5pt; }
.doc-exec-card__head h4 { margin: 0; font-size: 10.5pt; color: #${t.navy}; line-height: 1.25; }
.doc-exec-card__sub { font-size: 8.5pt; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #${t.accent}; margin-bottom: 5pt; }
.doc-exec-card p { font-size: 9.2pt; margin: 0 0 5pt; }
.doc-exec-card ul { margin: 0; padding-inline-start: 14pt; font-size: 9pt; }
.doc-exec-card li { margin: 0 0 2.5pt; }
.doc-alloc { margin: 10pt 0 14pt; padding: 10pt 12pt; border: 0.75pt solid #${t.rule}; border-radius: 5pt; background: #${t.tableStripe}; break-inside: avoid; }
.doc-alloc__title { font-size: 10pt; font-weight: 700; color: #${t.navy}; margin-bottom: 2pt; }
.doc-alloc__sub { font-size: 8.5pt; color: #${t.muted}; margin-bottom: 8pt; }
.doc-seg-bar { display: flex; width: 100%; height: 22pt; border-radius: 4pt; overflow: hidden; gap: 2pt; margin-bottom: 8pt; }
.doc-seg-slice { display: flex; align-items: center; justify-content: center; color: #FFFFFF; font-size: 8.5pt; font-weight: 700; padding: 0 4pt; white-space: nowrap; overflow: hidden; }
.doc-seg-legend { display: grid; gap: 8pt; }
.doc-seg-item__title { font-size: 8.5pt; font-weight: 700; }
.doc-seg-item__detail { font-size: 8pt; color: #${t.muted}; line-height: 1.3; }
.doc-hbar-list { display: grid; gap: 6pt; }
.doc-hbar-row { display: grid; grid-template-columns: 120pt 1fr 145pt; align-items: center; gap: 8pt; font-size: 8.8pt; }
.doc-hbar-label { font-weight: 600; color: #${t.navy}; text-align: end; }
.doc-hbar-track { height: 11pt; border-radius: 3pt; background: #E2E8F0; overflow: hidden; }
.doc-hbar-fill { height: 100%; border-radius: 3pt; }
.doc-hbar-val { font-size: 8.5pt; color: #${t.body}; }
.doc-hbar-val span { color: #${t.muted}; }
.doc-checklist { margin: 10pt 0 14pt; padding: 10pt 12pt; border: 0.75pt solid #${t.rule}; border-left: 3.5pt solid #15803D; border-radius: 0 5pt 5pt 0; background: #F0FDF4; break-inside: avoid; }
.doc-checklist__title { font-size: 10pt; font-weight: 700; color: #${t.navy}; margin-bottom: 2pt; }
.doc-checklist__sub { font-size: 8.2pt; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: #166534; margin-bottom: 7pt; }
.doc-checklist ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 5pt; }
.doc-checklist li { display: flex; align-items: flex-start; gap: 7pt; margin: 0; padding: 0; font-size: 9.2pt; line-height: 1.4; }
.doc-check-box { font-size: 11pt; line-height: 1.15; color: #15803D; font-weight: 700; }
.doc-check-body { flex: 1; }
.doc-check-detail { font-weight: 400; color: #${t.body}; }
.doc-code { margin: 10pt 0 14pt; border-radius: 6pt; overflow: hidden; break-inside: avoid; }
.doc-code--dark { background: #0F242D; color: #E2E8F0; border: 0.75pt solid #1E3A47; }
.doc-code--light { background: #F8FAFC; color: #1E293B; border: 0.75pt solid #${t.rule}; }
.doc-code__title { display: flex; justify-content: space-between; align-items: center; padding: 6pt 11pt 0; font-size: 8.5pt; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; opacity: 0.8; }
.doc-code pre { margin: 0; padding: 10pt 12pt; overflow-x: auto; font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; font-size: 8.5pt; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
.doc-steps { margin: 10pt 0 14pt; }
.doc-steps__list { list-style: none; margin: 0; padding: 0; display: grid; gap: 7pt; }
.doc-steps__item { display: flex; align-items: flex-start; gap: 10pt; padding: 7pt 10pt; border: 0.75pt solid #${t.rule}; border-radius: 5pt; background: #FFFFFF; break-inside: avoid; }
.doc-steps__num { display: inline-flex; align-items: center; justify-content: center; min-width: 22pt; height: 22pt; padding: 0 5pt; border-radius: 5pt; background: #${t.accentSoft}; color: #${t.accent}; font-size: 9pt; font-weight: 800; }
.doc-steps__body { flex: 1; }
.doc-steps__label { font-size: 10pt; font-weight: 700; color: #${t.navy}; line-height: 1.25; }
.doc-steps__detail { margin-top: 2pt; font-size: 9pt; color: #${t.body}; line-height: 1.4; }
.doc-arch { margin: 12pt 0 16pt; break-inside: avoid; }
.doc-arch__stack { display: flex; flex-direction: column; gap: 4pt; }
.doc-arch__arrow { text-align: center; font-size: 12pt; font-weight: 700; color: #${t.accent}; line-height: 1; }
.doc-arch__tier { display: grid; gap: 8pt; }
.doc-arch__node { padding: 8pt 10pt; border-radius: 5pt; border: 0.75pt solid #${t.rule}; }
.doc-arch__node-title { font-size: 9.5pt; font-weight: 700; color: #${t.navy}; }
.doc-arch__node--dark .doc-arch__node-title { color: #FFFFFF; }
.doc-arch__node-sub { margin-top: 2pt; font-size: 8.5pt; color: #${t.muted}; line-height: 1.35; }
.doc-arch__node--dark .doc-arch__node-sub { color: #CBD5E1; }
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
  const isDarkHero = c.style === "executive_dark";
  const highlightsHtml = c.highlights?.length
    ? `<div class="doc-cover__highlights">${c.highlights.map((h) => `<div class="doc-cover__pill">${inline(h)}</div>`).join("")}</div>`
    : "";
  const kpisHtml = c.metrics?.length
    ? `<div class="doc-cover__kpis">${c.metrics
        .map(
          (m) =>
            `<div class="doc-cover__kpi"><div class="doc-cover__kpi-val">${inline(m.value)}${m.unit ? ` ${inline(m.unit)}` : ""}</div><div class="doc-cover__kpi-lbl">${inline(m.label)}</div></div>`,
        )
        .join("")}</div>`
    : "";
  return [
    `<section class="doc-cover${isDarkHero ? " doc-cover--dark" : ""}">`,
    "<div>",
    renderBrandBarHtml(input.brandProfile),
    addressHtml,
    c.badge ? `<span class="doc-cover__badge">${inline(c.badge)}</span>` : "",
    "</div>",
    "<div>",
    c.eyebrow
      ? `<div class="doc-cover__eyebrow">${inline(c.eyebrow)}</div>`
      : "",
    `<h1>${inline(input.title)}</h1>`,
    isDarkHero ? '<div class="doc-cover__accent-rule"></div>' : "",
    input.subtitle ? `<p class="subtitle">${inline(input.subtitle)}</p>` : "",
    highlightsHtml,
    kpisHtml,
    clientLogoHtml,
    "</div>",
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
