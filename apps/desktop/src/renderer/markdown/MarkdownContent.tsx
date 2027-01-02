import { memo, useMemo, useState } from "react";
import type { MouseEvent, ReactNode } from "react";

import "../styles/wave-c-features.css";

import {
  detectPreviewableArtifact,
  type InteractiveArtifactPayload,
} from "./artifact-extract";
import { mathFenceExpression } from "./math-fence";
import { MathRender } from "./math-render";
import { MermaidBlock } from "./mermaid-block";
import { AnswerCards } from "./AnswerCards";
import { BarsCard } from "./BarsCard";
import { ChartCard } from "./ChartCard";
import { MadePictureCard } from "./MadePictureCard";
import { MapCard } from "./MapCard";
import { GalleryCard } from "./GalleryCard";
import { WeatherCard } from "./WeatherCard";
import { groupInlineCitations, parseMarkdown, sanitizeLinkUrl } from "./parser";
import { sanitizeUnverifiedSourceTagsOutsideCodeV1 } from "./inline-parser";
import type { InlineNode, ListItemNode, MarkdownBlock } from "./parser";
import { tokenizeCode } from "./syntax-highlight";

export type { InteractiveArtifactPayload };

const SEVERITY_PREFIX = /^\[(critical|high|medium|low|info)\]\s*(.*)$/iu;

export interface MarkdownContentProps {
  readonly content: string;
  readonly streaming?: boolean;
  readonly className?: string;
  readonly citationLabels?: Readonly<Record<string, string>>;
  readonly citationLocators?: Readonly<Record<string, string>>;
  readonly citationTitles?: Readonly<Record<string, string>>;
  readonly onCitationClick?: (citeId: string) => void;
  readonly onOpenLink?: (url: string) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onOpenArtifact?: (artifact: InteractiveArtifactPayload) => void;
  readonly onAskAboutSelection?: (promptText: string) => void;
}

interface RenderCallbacks {
  readonly citationLabels?: Readonly<Record<string, string>>;
  readonly citationLocators?: Readonly<Record<string, string>>;
  readonly citationTitles?: Readonly<Record<string, string>>;
  readonly onCitationClick?: (citeId: string) => void;
  readonly onOpenLink?: (url: string) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onOpenArtifact?: (artifact: InteractiveArtifactPayload) => void;
  readonly onAskAboutSelection?: (promptText: string) => void;
}

function renderInlines(
  nodes: readonly InlineNode[],
  cb: RenderCallbacks,
  prefix: string,
): ReactNode[] {
  const visible = groupInlineCitations(nodes, cb);
  return visible.map((node, index) => {
    const key = `${prefix}-${index}`;
    switch (node.kind) {
      case "text":
        return <span key={key}>{node.value}</span>;
      case "strong":
        return (
          <strong key={key}>
            {renderInlines(node.children, cb, `${key}-b`)}
          </strong>
        );
      case "em":
        return (
          <em key={key}>{renderInlines(node.children, cb, `${key}-i`)}</em>
        );
      case "del":
        return (
          <del key={key}>{renderInlines(node.children, cb, `${key}-d`)}</del>
        );
      case "code":
        return (
          <code key={key} className="md-inline-code">
            {node.value}
          </code>
        );
      case "math":
        return <MathRender key={key} expression={node.expression} />;
      case "break":
        return <br key={key} />;
      case "link": {
        const safeHref = sanitizeLinkUrl(node.href);
        if (!safeHref) {
          return (
            <span key={key}>
              {renderInlines(node.children, cb, `${key}-a`)}
            </span>
          );
        }
        const isFragment = safeHref.startsWith("#");
        const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
          if (isFragment) return;
          if (cb.onOpenLink) {
            event.preventDefault();
            cb.onOpenLink(safeHref);
          }
        };
        return (
          <a
            key={key}
            href={safeHref}
            className="md-link"
            target={isFragment ? undefined : "_blank"}
            rel={isFragment ? undefined : "noopener noreferrer"}
            onClick={handleClick}
          >
            {renderInlines(node.children, cb, `${key}-a`)}
          </a>
        );
      }
      case "citation_group": {
        if (node.unverified) {
          return (
            <span
              key={key}
              className="md-cite-chip md-cite-chip--unverified"
              aria-label={node.accessibleLabel}
              data-cite-unverified="true"
              title={node.accessibleLabel}
            >
              <span className="md-cite-chip__label">{node.primaryLabel}</span>
            </span>
          );
        }
        const primaryId = node.sources[0]?.citeId ?? "";
        return (
          <button
            key={key}
            type="button"
            className="md-cite-chip"
            aria-label={node.accessibleLabel}
            data-cite-count={node.sources.length}
            data-cite-ids={node.sources.map((s) => s.citeId).join(",")}
            title={node.accessibleLabel}
            onClick={() => cb.onCitationClick?.(primaryId)}
          >
            <span className="md-cite-chip__label">{node.primaryLabel}</span>
            {node.extraCount > 0 && (
              <>
                {" "}
                <span className="md-cite-chip__extra">+{node.extraCount}</span>
              </>
            )}
          </button>
        );
      }
    }
  });
}

/** The visible text of inline nodes, for sorting and copying tables. */
function inlineText(nodes: readonly InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.kind) {
        case "text":
        case "code":
          return node.value;
        case "math":
          return node.expression;
        case "strong":
        case "em":
        case "del":
        case "link":
          return inlineText(node.children);
        case "break":
          return " ";
        default:
          return "";
      }
    })
    .join("");
}

const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  bash: "Bash",
  c: "C",
  cpp: "C++",
  cs: "C#",
  csharp: "C#",
  css: "CSS",
  diff: "Diff",
  go: "Go",
  html: "HTML",
  java: "Java",
  js: "JavaScript",
  javascript: "JavaScript",
  json: "JSON",
  jsx: "JSX",
  kotlin: "Kotlin",
  kt: "Kotlin",
  md: "Markdown",
  markdown: "Markdown",
  php: "PHP",
  powershell: "PowerShell",
  ps1: "PowerShell",
  py: "Python",
  python: "Python",
  rb: "Ruby",
  ruby: "Ruby",
  rs: "Rust",
  rust: "Rust",
  sh: "Shell",
  shell: "Shell",
  sql: "SQL",
  swift: "Swift",
  toml: "TOML",
  ts: "TypeScript",
  tsx: "TSX",
  typescript: "TypeScript",
  xml: "XML",
  yaml: "YAML",
  yml: "YAML",
  zsh: "Zsh",
};

function languageName(language: string): string {
  const key = language.trim().toLowerCase();
  if (!key) return "Text";
  return LANGUAGE_NAMES[key] ?? language;
}

/** Long code folds to this many lines until the reader asks for all of it. */
const CODE_FOLD_LINES = 28;

const CALLOUT_RE = /^\[!(note|tip|important|warning|caution)\][ \t]*/iu;
const CALLOUT_TITLES: Readonly<Record<string, string>> = {
  caution: "Caution",
  important: "Important",
  note: "Note",
  tip: "Tip",
  warning: "Warning",
};

/**
 * GitHub-style callouts: a quote whose first line is `[!NOTE]`, `[!TIP]`,
 * `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]`. Returns the kind and the
 * quote's blocks with the marker removed.
 */
function detectCallout(
  blocks: readonly MarkdownBlock[],
): { kind: string; blocks: readonly MarkdownBlock[] } | null {
  const first = blocks[0];
  if (!first || first.kind !== "paragraph") return null;
  const lead = first.children[0];
  if (!lead || lead.kind !== "text") return null;
  const match = CALLOUT_RE.exec(lead.value);
  if (!match) return null;
  const kind = match[1]!.toLowerCase();
  const rest = lead.value.slice(match[0].length).replace(/^\n+/u, "");
  const remaining: InlineNode[] = [
    ...(rest ? [{ kind: "text" as const, value: rest }] : []),
    ...first.children.slice(1),
  ];
  while (remaining[0]?.kind === "break") remaining.shift();
  const firstBlock: MarkdownBlock[] =
    remaining.length > 0 ? [{ ...first, children: remaining }] : [];
  return { kind, blocks: [...firstBlock, ...blocks.slice(1)] };
}

type TableBlock = Extract<MarkdownBlock, { kind: "table" }>;

function compareCells(left: string, right: string): number {
  const a = Number(left.replace(/[,%$£€\s]/gu, ""));
  const b = Number(right.replace(/[,%$£€\s]/gu, ""));
  if (left.trim() && right.trim() && Number.isFinite(a) && Number.isFinite(b))
    return a - b;
  return left.localeCompare(right, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function csvCell(value: string): string {
  return /[",\n]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value;
}

function parseTableCellNumber(text: string): number | null {
  const cleaned = text.trim().replace(/[£$€,]/gu, "");
  const match =
    /^([+-]?\d+(?:\.\d+)?)(?:\s*(?:%|hrs?|hours?|days?|gb|mb|kg|m)?)?$/iu.exec(
      cleaned,
    );
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : null;
}

function formatLinearMetric(
  value: number,
  currency?: string,
  unit?: string,
): string {
  const abs = Math.abs(value);
  const formatted = abs.toLocaleString("en-GB", {
    maximumFractionDigits: Number.isInteger(abs) && !currency ? 0 : 2,
    minimumFractionDigits: currency ? 2 : 0,
  });
  const sign = value < 0 ? "-" : "";
  if (currency) return `${sign}${currency}${formatted}`;
  if (unit === "%") return `${sign}${formatted}%`;
  return unit ? `${sign}${formatted} ${unit}` : `${sign}${formatted}`;
}

const CHART_SERIES_COLORS = [
  "var(--teyrin-accent)",
  "var(--teyrin-success)",
  "var(--teyrin-warning)",
  "var(--teyrin-important-callout)",
] as const;

const RANK_OR_INDEX_HEADER_RE =
  /^(?:rank|#|no\.?|number|order|position|pos\.?|index)$/iu;
const PURE_INT_RE = /^\d+$/u;

function isRankOrIndexColumn(
  headerText: string,
  rows: readonly (readonly (readonly InlineNode[])[])[],
  colIdx: number,
): boolean {
  if (RANK_OR_INDEX_HEADER_RE.test(headerText.trim())) {
    return true;
  }
  const nonEmpty = rows
    .slice(0, 50)
    .map((r) => inlineText(r[colIdx] ?? []).trim())
    .filter((v) => v.length > 0);
  if (nonEmpty.length < 2) return false;
  return nonEmpty.every(
    (value, idx) => PURE_INT_RE.test(value) && Number(value) === idx + 1,
  );
}

const TABLE_INITIAL_ROW_CAP = 25;

/** A table the reader can filter, sort by column, view as chart, select cells from, and export. */
const TableView = memo(function TableView({
  block,
  callbacks,
}: {
  readonly block: TableBlock;
  readonly callbacks: RenderCallbacks;
}) {
  const [sort, setSort] = useState<{ column: number; dir: 1 | -1 } | null>(
    null,
  );
  const [filterText, setFilterText] = useState("");
  const [showAllRows, setShowAllRows] = useState(false);
  const [viewMode, setViewMode] = useState<"chart" | "table">("table");
  const [selectedCells, setSelectedCells] = useState<readonly string[]>([]);
  const [copied, setCopied] = useState(false);
  const [copiedDoc, setCopiedDoc] = useState(false);

  const rankColumns = useMemo(() => {
    const set = new Set<number>();
    for (let c = 0; c < block.headers.length; c += 1) {
      if (
        isRankOrIndexColumn(inlineText(block.headers[c] ?? []), block.rows, c)
      ) {
        set.add(c);
      }
    }
    return set;
  }, [block.headers, block.rows]);

  const numericColumns = useMemo(() => {
    const indices: number[] = [];
    for (let c = 0; c < block.headers.length; c += 1) {
      if (rankColumns.has(c)) continue;
      let hasNumber = false;
      for (const row of block.rows.slice(0, 50)) {
        if (parseTableCellNumber(inlineText(row[c] ?? [])) !== null) {
          hasNumber = true;
          break;
        }
      }
      if (hasNumber) indices.push(c);
    }
    return indices.slice(0, 4);
  }, [block.headers, block.rows, rankColumns]);

  const chartLabelColIdx = useMemo(() => {
    for (let c = 0; c < block.headers.length; c += 1) {
      if (!rankColumns.has(c) && !numericColumns.includes(c)) {
        return c;
      }
    }
    for (let c = 0; c < block.headers.length; c += 1) {
      if (!rankColumns.has(c)) return c;
    }
    return 0;
  }, [block.headers, numericColumns, rankColumns]);

  const rows = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    const indexed = block.rows
      .map((row, index) => ({ index, row }))
      .filter(({ row }) =>
        !query
          ? true
          : row.some((cell) => inlineText(cell).toLowerCase().includes(query)),
      );
    if (!sort) return indexed;
    return [...indexed].sort(
      (left, right) =>
        sort.dir *
        compareCells(
          inlineText(left.row[sort.column] ?? []),
          inlineText(right.row[sort.column] ?? []),
        ),
    );
  }, [block.rows, filterText, sort]);

  const hasMoreRows = rows.length > TABLE_INITIAL_ROW_CAP;
  const visibleRows =
    hasMoreRows && !showAllRows ? rows.slice(0, TABLE_INITIAL_ROW_CAP) : rows;

  const chartMaxAbs = useMemo(() => {
    let maxAbs = 1;
    for (const { row } of visibleRows) {
      for (const colIdx of numericColumns) {
        const val = parseTableCellNumber(inlineText(row[colIdx] ?? []));
        if (val !== null) {
          maxAbs = Math.max(maxAbs, Math.abs(val));
        }
      }
    }
    return maxAbs;
  }, [numericColumns, visibleRows]);

  const align = (column: number) =>
    block.alignments[column]
      ? `md-align--${block.alignments[column]}`
      : undefined;

  const handleCopy = () => {
    const lines = [
      block.headers.map((cell) => csvCell(inlineText(cell))).join(","),
      ...rows.map(({ row }) =>
        row.map((cell) => csvCell(inlineText(cell))).join(","),
      ),
    ];
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(lines.join("\n"));
    }
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1600);
  };

  const handleExportCsv = () => {
    const lines = [
      block.headers.map((cell) => csvCell(inlineText(cell))).join(","),
      ...rows.map(({ row }) =>
        row.map((cell) => csvCell(inlineText(cell))).join(","),
      ),
    ];
    if (typeof Blob !== "undefined" && typeof URL !== "undefined") {
      const blob = new Blob([lines.join("\n")], {
        type: "text/csv;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "teyrin-table-export.csv";
      anchor.click();
      globalThis.setTimeout(() => URL.revokeObjectURL(url), 500);
    }
  };

  const handleCopyMarkdown = () => {
    const headerLine = `| ${block.headers.map((h) => inlineText(h)).join(" | ")} |`;
    const sepLine = `| ${block.headers.map(() => "---").join(" | ")} |`;
    const bodyLines = rows.map(
      ({ row }) => `| ${row.map((c) => inlineText(c)).join(" | ")} |`,
    );
    const md = [headerLine, sepLine, ...bodyLines].join("\n");
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(md);
    }
    setCopiedDoc(true);
    globalThis.setTimeout(() => setCopiedDoc(false), 1600);
  };

  const toggleCell = (rowIndex: number, colIndex: number) => {
    const key = `${rowIndex}:${colIndex}`;
    setSelectedCells((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const handleAskSelection = () => {
    if (!callbacks.onAskAboutSelection || selectedCells.length === 0) return;
    const parts = selectedCells
      .map((key) => {
        const [rStr, cStr] = key.split(":");
        const rIdx = Number.parseInt(rStr ?? "", 10);
        const cIdx = Number.parseInt(cStr ?? "", 10);
        const row = block.rows[rIdx];
        if (!row) return null;
        const rowIdentity = inlineText(row[0] ?? "").trim();
        const colLabel =
          inlineText(block.headers[cIdx] ?? []) || `Column ${cIdx + 1}`;
        const cellValue = inlineText(row[cIdx] ?? []) || "(empty)";
        const sourcePrefix =
          rowIdentity && cIdx !== 0 ? `${rowIdentity} · ` : "";
        return `${sourcePrefix}${colLabel}: ${cellValue} (row ${rIdx + 1})`;
      })
      .filter((entry): entry is string => entry !== null);
    if (parts.length === 0) return;
    callbacks.onAskAboutSelection(
      `Look closer at these selected table values: ${parts.join("; ")}`,
    );
  };

  return (
    <div className="md-table-wrap">
      <div className="md-table-toolbar">
        <span className="md-table-meta">
          {filterText.trim()
            ? `${rows.length} of ${block.rows.length} row${block.rows.length === 1 ? "" : "s"}`
            : `${block.rows.length} row${block.rows.length === 1 ? "" : "s"}`}
        </span>
        <div className="md-table-controls">
          {block.rows.length > 4 && (
            <input
              aria-label="Filter table rows"
              className="md-table-filter"
              data-testid="table-filter-input"
              onChange={(event) => setFilterText(event.target.value)}
              placeholder="Filter rows…"
              type="search"
              value={filterText}
            />
          )}
          {numericColumns.length > 0 && (
            <div
              className="md-table-view-toggle"
              role="group"
              aria-label="Table display mode"
            >
              <button
                aria-pressed={viewMode === "table"}
                className={
                  viewMode === "table"
                    ? "md-seg-btn md-seg-btn--active"
                    : "md-seg-btn"
                }
                data-testid="table-view-table-btn"
                onClick={() => setViewMode("table")}
                type="button"
              >
                Table
              </button>
              <button
                aria-pressed={viewMode === "chart"}
                className={
                  viewMode === "chart"
                    ? "md-seg-btn md-seg-btn--active"
                    : "md-seg-btn"
                }
                data-testid="table-view-chart-btn"
                onClick={() => setViewMode("chart")}
                type="button"
              >
                Chart
              </button>
            </div>
          )}
          {selectedCells.length > 0 && callbacks.onAskAboutSelection && (
            <button
              className="md-action-btn md-table-ask"
              data-testid="table-ask-selection-btn"
              onClick={handleAskSelection}
              type="button"
            >
              Ask about selection ({selectedCells.length})
            </button>
          )}
          <button
            className="md-action-btn"
            data-testid="table-copy-doc-btn"
            onClick={handleCopyMarkdown}
            type="button"
          >
            {copiedDoc ? "Copied Markdown" : "Copy to doc"}
          </button>
          <button
            className="md-action-btn"
            data-testid="table-export-csv-btn"
            onClick={handleExportCsv}
            type="button"
          >
            Export CSV
          </button>
          <button
            className="md-action-btn md-table-copy"
            onClick={handleCopy}
            type="button"
          >
            {copied ? "Copied" : "Copy as CSV"}
          </button>
        </div>
      </div>
      {viewMode === "chart" && numericColumns.length > 0 ? (
        <div className="md-table-chart" data-testid="table-inline-chart">
          <div className="work-studio__chart-legend">
            {numericColumns.map((colIdx, sIdx) => (
              <span
                className="work-studio__legend-item"
                key={`legend-${colIdx}`}
              >
                <span
                  className="work-studio__legend-swatch"
                  style={{
                    backgroundColor:
                      CHART_SERIES_COLORS[sIdx % CHART_SERIES_COLORS.length],
                  }}
                />
                {inlineText(block.headers[colIdx] ?? [])}
              </span>
            ))}
          </div>
          <div className="work-studio__bars">
            {visibleRows.map(({ index, row }) => {
              const label =
                inlineText(row[chartLabelColIdx] ?? []).trim() ||
                `Row ${index + 1}`;
              return (
                <div
                  className="work-studio__bar-group"
                  key={`chart-row-${index}`}
                >
                  <span className="work-studio__bar-label" title={label}>
                    {label}
                  </span>
                  <div className="work-studio__bar-series-list">
                    {numericColumns.map((colIdx, sIdx) => {
                      const rawText = inlineText(row[colIdx] ?? []);
                      const val = parseTableCellNumber(rawText);
                      const pct =
                        val === null
                          ? 0
                          : Math.max(
                              3,
                              Math.round((Math.abs(val) / chartMaxAbs) * 100),
                            );
                      const isNeg = val !== null && val < 0;
                      return (
                        <div
                          className="work-studio__bar-row"
                          key={`bar-${index}-${colIdx}`}
                        >
                          <div className="work-studio__bar-track">
                            <div
                              className={
                                isNeg
                                  ? "work-studio__bar-fill work-studio__bar-fill--negative"
                                  : "work-studio__bar-fill"
                              }
                              style={{
                                backgroundColor: isNeg
                                  ? "var(--teyrin-danger)"
                                  : CHART_SERIES_COLORS[
                                      sIdx % CHART_SERIES_COLORS.length
                                    ],
                                width: `${pct}%`,
                              }}
                            />
                          </div>
                          <span className="work-studio__bar-val">
                            {rawText || "—"}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="md-table-scroll">
          <table className="md-table">
            <thead>
              <tr>
                {block.headers.map((cell, cIdx) => {
                  const active = sort?.column === cIdx;
                  return (
                    <th
                      aria-sort={
                        active
                          ? sort.dir === 1
                            ? "ascending"
                            : "descending"
                          : "none"
                      }
                      className={align(cIdx)}
                      key={`th-${cIdx}`}
                    >
                      <button
                        className="md-table-sort"
                        onClick={() =>
                          setSort(
                            !active
                              ? { column: cIdx, dir: 1 }
                              : sort.dir === 1
                                ? { column: cIdx, dir: -1 }
                                : null,
                          )
                        }
                        title="Sort by this column"
                        type="button"
                      >
                        {renderInlines(cell, callbacks, `th-${cIdx}`)}
                        <span
                          aria-hidden="true"
                          className="md-table-sort__icon"
                        >
                          {active ? (sort.dir === 1 ? "↑" : "↓") : "↕"}
                        </span>
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(({ index, row }) => {
                const rowIdentity = inlineText(row[0] ?? []).trim();
                return (
                  <tr key={`tr-${index}`}>
                    {row.map((cell, cIdx) => {
                      const selected = selectedCells.includes(
                        `${index}:${cIdx}`,
                      );
                      const cellClass = [
                        align(cIdx),
                        selected ? "md-table-cell--selected" : "",
                      ]
                        .filter(Boolean)
                        .join(" ");
                      return (
                        <td
                          className={cellClass || undefined}
                          data-row-id={rowIdentity || undefined}
                          data-selected={selected ? "true" : undefined}
                          data-testid={`table-cell-${index}-${cIdx}`}
                          key={`td-${index}-${cIdx}`}
                          onClick={(event) => {
                            const target = event.target as HTMLElement | null;
                            if (target?.closest("a,button")) return;
                            toggleCell(index, cIdx);
                          }}
                        >
                          {renderInlines(
                            cell,
                            callbacks,
                            `td-${index}-${cIdx}`,
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {hasMoreRows && (
        <div className="md-table-footer">
          <button
            className="md-action-btn"
            data-testid="table-expand-btn"
            onClick={() => setShowAllRows((prev) => !prev)}
            type="button"
          >
            {showAllRows
              ? "Show first 25 rows"
              : `Show all ${rows.length} rows`}
          </button>
        </div>
      )}
    </div>
  );
});

interface StructuredAnswerItem {
  readonly label: string;
  readonly value: string;
  readonly delta?: string;
}

interface StructuredAnswerChartSeries {
  readonly name: string;
  readonly values: readonly (number | null)[];
  readonly unit?: string;
  readonly currency?: string;
}

interface StructuredAnswerChart {
  readonly title?: string;
  readonly categories: readonly string[];
  readonly series: readonly StructuredAnswerChartSeries[];
}

interface StructuredAnswerAssumption {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly unit?: string;
  readonly currency?: string;
}

interface StructuredAnswerCalculation {
  readonly id: string;
  readonly label: string;
  readonly baseValue: number;
  readonly unit?: string;
  readonly currency?: string;
  readonly weights: Readonly<Record<string, number>>;
}

interface StructuredAnswerEvidence {
  readonly title: string;
  readonly source?: string;
  readonly excerpt: string;
}

interface StructuredAnswerRevision {
  readonly revision: number;
  readonly label: string;
  readonly summary: string;
}

interface StructuredAnswerData {
  readonly version?: number;
  readonly kind?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly status?: string;
  readonly metrics?: readonly StructuredAnswerItem[];
  readonly items?: readonly StructuredAnswerItem[];
  readonly steps?: readonly string[];
  readonly citations?: readonly string[];
  readonly sources?: readonly string[];
  readonly chart?: StructuredAnswerChart;
  readonly assumptions?: readonly StructuredAnswerAssumption[];
  readonly calculations?: readonly StructuredAnswerCalculation[];
  readonly evidence?: readonly StructuredAnswerEvidence[];
  readonly revisions?: readonly StructuredAnswerRevision[];
}

function parseStructuredAnswer(raw: string): StructuredAnswerData | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const candidate = parsed as Record<string, unknown>;
    const hasContent =
      typeof candidate.title === "string" ||
      typeof candidate.summary === "string" ||
      typeof candidate.kind === "string" ||
      Array.isArray(candidate.metrics) ||
      Array.isArray(candidate.items) ||
      Array.isArray(candidate.steps) ||
      Boolean(candidate.chart) ||
      Array.isArray(candidate.assumptions);
    if (!hasContent) return null;
    const toStringList = (input: unknown): readonly string[] | undefined =>
      Array.isArray(input)
        ? input.filter((item): item is string => typeof item === "string")
        : undefined;
    const toItemList = (
      input: unknown,
    ): readonly StructuredAnswerItem[] | undefined =>
      Array.isArray(input)
        ? input
            .filter(
              (item): item is Record<string, unknown> =>
                Boolean(item) &&
                typeof item === "object" &&
                !Array.isArray(item),
            )
            .filter(
              (item) =>
                typeof item.label === "string" &&
                typeof item.value === "string",
            )
            .map((item) => ({
              label: item.label as string,
              value: item.value as string,
              ...(typeof item.delta === "string" ? { delta: item.delta } : {}),
            }))
        : undefined;

    let chart: StructuredAnswerChart | undefined;
    if (
      candidate.chart &&
      typeof candidate.chart === "object" &&
      !Array.isArray(candidate.chart)
    ) {
      const ch = candidate.chart as Record<string, unknown>;
      const cats = Array.isArray(ch.categories)
        ? ch.categories.filter((c): c is string => typeof c === "string")
        : [];
      const rawSeries = Array.isArray(ch.series) ? ch.series : [];
      const series: StructuredAnswerChartSeries[] = [];
      for (const s of rawSeries) {
        if (!s || typeof s !== "object" || Array.isArray(s)) continue;
        const sr = s as Record<string, unknown>;
        if (typeof sr.name !== "string" || !Array.isArray(sr.values)) continue;
        series.push({
          name: sr.name,
          values: sr.values.map((v) =>
            typeof v === "number" && Number.isFinite(v) ? v : null,
          ),
          ...(typeof sr.unit === "string" ? { unit: sr.unit } : {}),
          ...(typeof sr.currency === "string" ? { currency: sr.currency } : {}),
        });
      }
      if (cats.length > 0 && series.length > 0) {
        chart = {
          ...(typeof ch.title === "string" ? { title: ch.title } : {}),
          categories: cats,
          series,
        };
      }
    }

    const assumptions: StructuredAnswerAssumption[] | undefined = Array.isArray(
      candidate.assumptions,
    )
      ? candidate.assumptions
          .filter(
            (a): a is Record<string, unknown> =>
              Boolean(a) && typeof a === "object" && !Array.isArray(a),
          )
          .filter(
            (a) =>
              typeof a.id === "string" &&
              typeof a.label === "string" &&
              typeof a.value === "number" &&
              Number.isFinite(a.value) &&
              typeof a.min === "number" &&
              Number.isFinite(a.min) &&
              typeof a.max === "number" &&
              Number.isFinite(a.max),
          )
          .map((a) => ({
            id: a.id as string,
            label: a.label as string,
            max: a.max as number,
            min: a.min as number,
            value: a.value as number,
            ...(typeof a.step === "number" && Number.isFinite(a.step)
              ? { step: a.step }
              : {}),
            ...(typeof a.unit === "string" ? { unit: a.unit } : {}),
            ...(typeof a.currency === "string" ? { currency: a.currency } : {}),
          }))
      : undefined;

    const calculations: StructuredAnswerCalculation[] | undefined =
      Array.isArray(candidate.calculations)
        ? candidate.calculations
            .filter(
              (c): c is Record<string, unknown> =>
                Boolean(c) && typeof c === "object" && !Array.isArray(c),
            )
            .filter(
              (c) =>
                typeof c.id === "string" &&
                typeof c.label === "string" &&
                typeof c.baseValue === "number" &&
                Number.isFinite(c.baseValue) &&
                Boolean(c.weights) &&
                typeof c.weights === "object" &&
                !Array.isArray(c.weights),
            )
            .map((c) => {
              const weights: Record<string, number> = {};
              for (const [k, v] of Object.entries(
                c.weights as Record<string, unknown>,
              )) {
                if (typeof v === "number" && Number.isFinite(v)) {
                  weights[k] = v;
                }
              }
              return {
                baseValue: c.baseValue as number,
                id: c.id as string,
                label: c.label as string,
                ...(typeof c.currency === "string"
                  ? { currency: c.currency }
                  : {}),
                ...(typeof c.unit === "string" ? { unit: c.unit } : {}),
                weights,
              };
            })
        : undefined;

    const evidence: StructuredAnswerEvidence[] | undefined = Array.isArray(
      candidate.evidence,
    )
      ? candidate.evidence
          .filter(
            (e): e is Record<string, unknown> =>
              Boolean(e) && typeof e === "object" && !Array.isArray(e),
          )
          .filter(
            (e) => typeof e.title === "string" && typeof e.excerpt === "string",
          )
          .map((e) => ({
            excerpt: e.excerpt as string,
            title: e.title as string,
            ...(typeof e.source === "string" ? { source: e.source } : {}),
          }))
      : undefined;

    const revisions: StructuredAnswerRevision[] | undefined = Array.isArray(
      candidate.revisions,
    )
      ? candidate.revisions
          .filter(
            (r): r is Record<string, unknown> =>
              Boolean(r) && typeof r === "object" && !Array.isArray(r),
          )
          .filter(
            (r) =>
              typeof r.revision === "number" &&
              Number.isFinite(r.revision) &&
              typeof r.label === "string" &&
              typeof r.summary === "string",
          )
          .map((r) => ({
            label: r.label as string,
            revision: r.revision as number,
            summary: r.summary as string,
          }))
      : undefined;

    return {
      ...(typeof candidate.version === "number"
        ? { version: candidate.version }
        : {}),
      ...(typeof candidate.kind === "string" ? { kind: candidate.kind } : {}),
      ...(typeof candidate.title === "string"
        ? { title: candidate.title }
        : {}),
      ...(typeof candidate.summary === "string"
        ? { summary: candidate.summary }
        : {}),
      ...(typeof candidate.status === "string"
        ? { status: candidate.status }
        : {}),
      metrics: toItemList(candidate.metrics),
      items: toItemList(candidate.items),
      steps: toStringList(candidate.steps),
      citations: toStringList(candidate.citations),
      sources: toStringList(candidate.sources),
      ...(chart ? { chart } : {}),
      ...(assumptions && assumptions.length > 0 ? { assumptions } : {}),
      ...(calculations && calculations.length > 0 ? { calculations } : {}),
      ...(evidence && evidence.length > 0 ? { evidence } : {}),
      ...(revisions && revisions.length > 0 ? { revisions } : {}),
    };
  } catch {
    return null;
  }
}

const StructuredAnswerCard = memo(function StructuredAnswerCard({
  code,
  closed,
  fallback,
  onAskAboutSelection,
}: {
  readonly code: string;
  readonly closed: boolean;
  readonly fallback: ReactNode;
  readonly onAskAboutSelection?: (promptText: string) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [assumptionDrafts, setAssumptionDrafts] = useState<
    Readonly<Record<string, number>>
  >({});
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null);
  const [copiedDoc, setCopiedDoc] = useState(false);

  const data = useMemo(
    () => (closed ? parseStructuredAnswer(code) : null),
    [closed, code],
  );
  if (!data) return <>{fallback}</>;

  const metricRows = data.metrics ?? data.items ?? [];
  const sourceList = data.citations ?? data.sources ?? [];

  const effectiveAssumptions = (data.assumptions ?? []).reduce<
    Record<string, number>
  >((acc, item) => {
    acc[item.id] = assumptionDrafts[item.id] ?? item.value;
    return acc;
  }, {});

  const computedCalcs = (data.calculations ?? []).map((calc) => {
    let val = calc.baseValue;
    for (const [k, weight] of Object.entries(calc.weights)) {
      val += (effectiveAssumptions[k] ?? 0) * weight;
    }
    return {
      ...calc,
      formattedValue: formatLinearMetric(val, calc.currency, calc.unit),
      numericValue: val,
    };
  });

  const activeRevision =
    data.revisions?.find((r) => r.revision === selectedRevision) ??
    data.revisions?.at(-1);

  const chartSeriesUnitCount = new Set(
    (data.chart?.series ?? []).map(
      (s) => `${s.currency ?? ""}:${s.unit ?? ""}`,
    ),
  ).size;
  const chartSeriesMaxAbs = (data.chart?.series ?? []).map((s) =>
    Math.max(1, ...s.values.map((v) => (v === null ? 0 : Math.abs(v)))),
  );
  const chartMaxAbs = data.chart ? Math.max(1, ...chartSeriesMaxAbs) : 1;

  const handleCopyToDoc = () => {
    const lines = [
      `## ${data.title ?? "Structured answer"}`,
      ...(data.summary ? [data.summary] : []),
      ...metricRows.map((m) => `- **${m.label}**: ${m.value}`),
      ...computedCalcs.map((c) => `- **${c.label}**: ${c.formattedValue}`),
    ].join("\n");
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(lines);
    }
    setCopiedDoc(true);
    globalThis.setTimeout(() => setCopiedDoc(false), 1600);
  };

  const handleExportJson = () => {
    const payload = JSON.stringify(
      {
        ...data,
        assumptions: data.assumptions?.map((a) => ({
          ...a,
          value: effectiveAssumptions[a.id] ?? a.value,
        })),
        computedCalculations: computedCalcs.map((c) => ({
          id: c.id,
          label: c.label,
          value: c.numericValue,
        })),
      },
      null,
      2,
    );
    if (typeof Blob !== "undefined" && typeof URL !== "undefined") {
      const blob = new Blob([payload], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "teyrin-structured-view.json";
      anchor.click();
      globalThis.setTimeout(() => URL.revokeObjectURL(url), 500);
    }
  };

  return (
    <section
      aria-label={data.title ?? "Structured answer"}
      className="structured-answer-card"
      data-testid="structured-answer-card"
    >
      <div className="structured-answer-card__head">
        <div className="structured-answer-card__title">
          {data.kind && <span className="pill">{data.kind}</span>}
          <strong>{data.title ?? "Structured answer"}</strong>
          {data.status && <span className="pill">{data.status}</span>}
        </div>
        <div className="md-table-controls">
          <button
            className="md-action-btn"
            data-testid="structured-answer-copy-doc"
            onClick={handleCopyToDoc}
            type="button"
          >
            {copiedDoc ? "Copied" : "Copy to doc"}
          </button>
          <button
            className="md-action-btn"
            data-testid="structured-answer-export"
            onClick={handleExportJson}
            type="button"
          >
            Export view
          </button>
          {onAskAboutSelection && (
            <button
              className="md-action-btn"
              data-testid="structured-answer-regenerate"
              onClick={() =>
                onAskAboutSelection(
                  `Regenerate and update "${data.title ?? "Structured answer"}" using updated assumptions.`,
                )
              }
              type="button"
            >
              Regenerate section
            </button>
          )}
          <button
            className="md-action-btn"
            data-testid="structured-answer-raw-toggle"
            onClick={() => setShowRaw((prev) => !prev)}
            type="button"
          >
            {showRaw ? "View card" : "View raw data"}
          </button>
        </div>
      </div>

      {showRaw ? (
        <pre className="structured-answer-card__raw">
          <code>{code}</code>
        </pre>
      ) : (
        <div className="structured-answer-card__body">
          {data.summary && (
            <p className="structured-answer-card__summary">{data.summary}</p>
          )}
          {(metricRows.length > 0 || computedCalcs.length > 0) && (
            <div className="structured-answer-card__grid">
              {metricRows.map((item, idx) => (
                <div
                  className="structured-answer-card__metric"
                  key={`m-${idx}`}
                >
                  <span className="muted">{item.label}</span>
                  <strong>{item.value}</strong>
                  {item.delta && <span className="pill">{item.delta}</span>}
                </div>
              ))}
              {computedCalcs.map((calc) => (
                <div
                  className="structured-answer-card__metric"
                  data-testid={`structured-answer-calc-${calc.id}`}
                  key={calc.id}
                >
                  <span className="muted">{calc.label}</span>
                  <strong>{calc.formattedValue}</strong>
                  <span className="pill">Linked calculation</span>
                </div>
              ))}
            </div>
          )}

          {data.assumptions && data.assumptions.length > 0 && (
            <div
              className="structured-answer-card__assumptions"
              data-testid="structured-answer-assumptions"
            >
              <div className="structured-answer-card__assumptions-head">
                <span className="work-studio__eyebrow">
                  Assumption controls
                </span>
                {Object.keys(assumptionDrafts).length > 0 && (
                  <button
                    className="md-action-btn"
                    data-testid="structured-answer-assumptions-reset"
                    onClick={() => setAssumptionDrafts({})}
                    type="button"
                  >
                    Reset
                  </button>
                )}
              </div>
              {data.assumptions.map((item) => {
                const current = effectiveAssumptions[item.id] ?? item.value;
                return (
                  <label
                    className="structured-answer-card__assumption-row"
                    key={item.id}
                  >
                    <div className="structured-answer-card__assumption-meta">
                      <span>{item.label}</span>
                      <strong>
                        {formatLinearMetric(current, item.currency, item.unit)}
                      </strong>
                    </div>
                    <input
                      aria-label={item.label}
                      data-testid={`structured-answer-assumption-${item.id}`}
                      max={item.max}
                      min={item.min}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        if (Number.isFinite(val)) {
                          setAssumptionDrafts((prev) => ({
                            ...prev,
                            [item.id]: val,
                          }));
                        }
                      }}
                      step={item.step ?? 1}
                      type="range"
                      value={current}
                    />
                  </label>
                );
              })}
            </div>
          )}

          {data.chart && (
            <div
              className="structured-answer-card__chart"
              data-testid="structured-answer-chart"
            >
              {data.chart.title && (
                <span className="work-studio__eyebrow">{data.chart.title}</span>
              )}
              <div className="work-studio__chart-legend">
                {data.chart.series.map((s, sIdx) => (
                  <span className="work-studio__legend-item" key={s.name}>
                    <span
                      className="work-studio__legend-swatch"
                      style={{
                        backgroundColor:
                          CHART_SERIES_COLORS[
                            sIdx % CHART_SERIES_COLORS.length
                          ],
                      }}
                    />
                    {s.name}
                  </span>
                ))}
              </div>
              <div className="work-studio__bars">
                {data.chart.categories.map((cat, catIdx) => (
                  <div
                    className="work-studio__bar-group"
                    key={`${cat}-${catIdx}`}
                  >
                    <span className="work-studio__bar-label" title={cat}>
                      {cat}
                    </span>
                    <div className="work-studio__bar-series-list">
                      {data.chart!.series.map((s, sIdx) => {
                        const val = s.values[catIdx];
                        const denom =
                          chartSeriesUnitCount > 1
                            ? (chartSeriesMaxAbs[sIdx] ?? chartMaxAbs)
                            : chartMaxAbs;
                        const pct =
                          val === null || val === undefined
                            ? 0
                            : Math.max(
                                3,
                                Math.round((Math.abs(val) / denom) * 100),
                              );
                        const isNeg =
                          val !== null && val !== undefined && val < 0;
                        return (
                          <div className="work-studio__bar-row" key={s.name}>
                            <div className="work-studio__bar-track">
                              <div
                                className={
                                  isNeg
                                    ? "work-studio__bar-fill work-studio__bar-fill--negative"
                                    : "work-studio__bar-fill"
                                }
                                style={{
                                  backgroundColor: isNeg
                                    ? "var(--teyrin-danger)"
                                    : CHART_SERIES_COLORS[
                                        sIdx % CHART_SERIES_COLORS.length
                                      ],
                                  width: `${pct}%`,
                                }}
                              />
                            </div>
                            <span className="work-studio__bar-val">
                              {val === null || val === undefined
                                ? "Missing"
                                : formatLinearMetric(val, s.currency, s.unit)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {data.steps && data.steps.length > 0 && (
            <ol className="structured-answer-card__steps">
              {data.steps.map((step, idx) => (
                <li key={idx}>{step}</li>
              ))}
            </ol>
          )}

          {data.evidence && data.evidence.length > 0 && (
            <div
              className="structured-answer-card__evidence"
              data-testid="structured-answer-evidence"
            >
              <span className="work-studio__eyebrow">Expandable evidence</span>
              {data.evidence.map((ev, idx) => (
                <details
                  className="structured-answer-card__evidence-item"
                  key={idx}
                >
                  <summary>
                    {ev.title}
                    {ev.source ? ` (${ev.source})` : ""}
                  </summary>
                  <p className="structured-answer-card__evidence-detail">
                    {ev.excerpt}
                  </p>
                </details>
              ))}
            </div>
          )}

          {data.revisions && data.revisions.length > 0 && (
            <div
              className="structured-answer-card__revisions"
              data-testid="structured-answer-revisions"
            >
              <div className="structured-answer-card__assumptions-head">
                <span className="work-studio__eyebrow">Revision history</span>
                <select
                  aria-label="Select revision"
                  className="work-studio__select"
                  data-testid="structured-answer-revision-select"
                  onChange={(e) => setSelectedRevision(Number(e.target.value))}
                  value={activeRevision?.revision ?? ""}
                >
                  {data.revisions.map((r) => (
                    <option key={r.revision} value={r.revision}>
                      Rev {r.revision}: {r.label}
                    </option>
                  ))}
                </select>
              </div>
              {activeRevision && (
                <p
                  className="muted"
                  style={{ margin: 0, fontSize: "var(--teyrin-text-xs)" }}
                >
                  {activeRevision.summary}
                </p>
              )}
            </div>
          )}

          {sourceList.length > 0 && (
            <div className="structured-answer-card__sources">
              {sourceList.map((src, idx) => (
                <span className="pill" key={idx}>
                  {src}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
});

const CodeBlockView = memo(function CodeBlockView({
  code,
  language,
  closed,
  blockIndex,
  onCopyCode,
  onOpenArtifact,
}: {
  readonly code: string;
  readonly language: string;
  readonly closed: boolean;
  readonly blockIndex: number;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onOpenArtifact?: (artifact: InteractiveArtifactPayload) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const lineCount = useMemo(() => code.split("\n").length, [code]);
  const foldable = closed && lineCount > CODE_FOLD_LINES + 6;
  const folded = foldable && !expanded;
  const shownCode = useMemo(
    () =>
      folded ? code.split("\n").slice(0, CODE_FOLD_LINES).join("\n") : code,
    [code, folded],
  );
  const tokens = useMemo(
    () => tokenizeCode(shownCode, language),
    [shownCode, language],
  );
  const previewArtifact = useMemo(
    () =>
      closed ? detectPreviewableArtifact(code, language, blockIndex) : null,
    [blockIndex, closed, code, language],
  );

  const handleCopy = () => {
    if (onCopyCode) {
      onCopyCode(code, language);
    } else if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(code);
    }
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div
      className={`md-code-block${wrap ? " md-code-block--wrap" : ""}${folded ? " md-code-block--folded" : ""}`}
    >
      <div className="md-code-header">
        <span className="md-code-lang">
          {languageName(language)}
          {closed && lineCount > 1 && (
            <span className="md-code-lines">{lineCount} lines</span>
          )}
        </span>
        <div className="md-code-actions">
          <button
            aria-pressed={wrap}
            className="md-action-btn md-action-btn--quiet"
            onClick={() => setWrap((value) => !value)}
            type="button"
          >
            Wrap
          </button>
          {previewArtifact && onOpenArtifact && (
            <button
              aria-label={`Open preview for ${previewArtifact.title}`}
              className="md-preview-pill"
              onClick={() => onOpenArtifact(previewArtifact)}
              type="button"
            >
              Open preview
            </button>
          )}
          <button type="button" className="md-copy-btn" onClick={handleCopy}>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
      <pre className="md-code-pre">
        <code>
          {tokens.map((tok, idx) => (
            <span key={idx} className={`syn-${tok.type}`}>
              {tok.value}
            </span>
          ))}
        </code>
      </pre>
      {foldable && (
        <button
          className="md-code-fold"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          {expanded ? "Show less" : `Show all ${lineCount} lines`}
        </button>
      )}
    </div>
  );
});

function renderListItem(
  item: ListItemNode,
  cb: RenderCallbacks,
  key: string,
): ReactNode {
  const isTask = item.checked !== undefined;
  let inlineNodes = item.children;
  let severityTag: string | undefined;

  if (!isTask && inlineNodes.length > 0 && inlineNodes[0]!.kind === "text") {
    const match = SEVERITY_PREFIX.exec(inlineNodes[0]!.value);
    if (match) {
      severityTag = match[1]!.toLowerCase();
      inlineNodes = [
        { kind: "text", value: match[2]! },
        ...inlineNodes.slice(1),
      ];
    }
  }

  return (
    <li
      key={key}
      className={isTask ? "md-list-item md-task-item" : "md-list-item"}
    >
      {isTask && (
        <span
          className={
            item.checked ? "md-task-box md-task-box--checked" : "md-task-box"
          }
          role="checkbox"
          aria-checked={item.checked}
          aria-label={item.checked ? "Completed task" : "Incomplete task"}
        >
          {item.checked ? "\u2713" : ""}
        </span>
      )}
      <span className="md-list-item-body">
        {severityTag && (
          <span className={`md-severity md-severity--${severityTag}`}>
            {severityTag}
          </span>
        )}
        {renderInlines(inlineNodes, cb, `${key}-in`)}
        {item.subBlocks.length > 0 && (
          <div className="md-list-subblocks">
            {item.subBlocks.map((sub, subIdx) => (
              <MarkdownBlockView
                key={`${key}-sub-${subIdx}`}
                block={sub}
                blockIndex={subIdx}
                callbacks={cb}
                isActiveStreaming={false}
                isStreaming={false}
              />
            ))}
          </div>
        )}
      </span>
    </li>
  );
}

/**
 * Models often write a bold title on its own line with the text straight
 * under it. Markdown joins the two; readers see a title.
 */
function splitTitledParagraph(children: readonly InlineNode[]): {
  readonly rest: readonly InlineNode[];
  readonly title: InlineNode;
} | null {
  const [title, next, ...others] = children;
  if (title?.kind !== "strong" || next?.kind !== "text") return null;
  if (!/^[ \t]*\n/u.test(next.value)) return null;
  const value = next.value.trimStart();
  const rest = value ? [{ ...next, value }, ...others] : others;
  return rest.length > 0 ? { rest, title } : null;
}

interface BlockViewProps {
  readonly block: MarkdownBlock;
  readonly blockIndex: number;
  readonly callbacks: RenderCallbacks;
  readonly isActiveStreaming: boolean;
  readonly isStreaming: boolean;
}

const MarkdownBlockView = memo(
  function MarkdownBlockView({
    block,
    blockIndex,
    callbacks,
    isActiveStreaming,
    isStreaming,
  }: BlockViewProps) {
    const cursor = isActiveStreaming ? (
      <span className="md-stream-cursor" aria-hidden="true" />
    ) : null;

    switch (block.kind) {
      case "heading": {
        const Tag = `h${block.level}` as
          "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        return (
          <Tag className={`md-heading md-heading--${block.level}`}>
            {renderInlines(block.children, callbacks, "h")}
            {cursor}
          </Tag>
        );
      }
      case "paragraph": {
        const titled = splitTitledParagraph(block.children);
        if (titled) {
          return (
            <>
              <p className="md-paragraph md-paragraph--title">
                {renderInlines([titled.title], callbacks, "pt")}
              </p>
              <p className="md-paragraph md-paragraph--titled">
                {renderInlines(titled.rest, callbacks, "p")}
                {cursor}
              </p>
            </>
          );
        }
        return (
          <p className="md-paragraph">
            {renderInlines(block.children, callbacks, "p")}
            {cursor}
          </p>
        );
      }
      case "code": {
        const codeBlock = (
          <CodeBlockView
            blockIndex={blockIndex}
            closed={block.closed}
            code={block.code}
            language={block.language}
            onCopyCode={callbacks.onCopyCode}
            onOpenArtifact={callbacks.onOpenArtifact}
          />
        );
        const mathExpression = block.closed
          ? mathFenceExpression(block.language, block.code)
          : null;
        if (mathExpression) {
          return <MathRender expression={mathExpression} display />;
        }
        if (block.language.trim().toLowerCase() === "teyrin-weather") {
          return (
            <WeatherCard
              closed={block.closed}
              code={block.code}
              fallback={codeBlock}
            />
          );
        }
        if (block.language.trim().toLowerCase() === "teyrin-gallery") {
          return (
            <GalleryCard
              closed={block.closed}
              code={block.code}
              fallback={codeBlock}
              {...(callbacks.onOpenLink
                ? { onOpenLink: callbacks.onOpenLink }
                : {})}
            />
          );
        }
        if (block.language.trim().toLowerCase() === "teyrin-map") {
          return (
            <MapCard
              closed={block.closed}
              code={block.code}
              onOpenLink={callbacks.onOpenLink}
            />
          );
        }
        if (block.language.trim().toLowerCase() === "teyrin-generated-image") {
          return <MadePictureCard closed={block.closed} code={block.code} />;
        }
        if (block.language.trim().toLowerCase() === "teyrin-chart") {
          return (
            <ChartCard
              closed={block.closed}
              code={block.code}
              fallback={codeBlock}
            />
          );
        }
        if (block.language.trim().toLowerCase() === "teyrin-cards") {
          return (
            <AnswerCards
              closed={block.closed}
              code={block.code}
              fallback={codeBlock}
              streaming={isStreaming}
              {...(callbacks.onOpenLink
                ? { onOpenLink: callbacks.onOpenLink }
                : {})}
            />
          );
        }
        if (block.language.trim().toLowerCase() === "teyrin-bars") {
          return (
            <BarsCard
              closed={block.closed}
              code={block.code}
              fallback={codeBlock}
            />
          );
        }
        if (block.language.trim().toLowerCase() === "teyrin-answer") {
          return (
            <StructuredAnswerCard
              closed={block.closed}
              code={block.code}
              fallback={codeBlock}
              onAskAboutSelection={callbacks.onAskAboutSelection}
            />
          );
        }
        return codeBlock;
      }
      case "mermaid":
        return (
          <MermaidBlock
            code={block.code}
            closed={block.closed}
            onCopyCode={
              callbacks.onCopyCode
                ? (c) => callbacks.onCopyCode?.(c, "mermaid")
                : undefined
            }
          />
        );
      case "math":
        return <MathRender expression={block.expression} display />;
      case "thematic_break":
        return <hr className="md-hr" />;
      case "blockquote": {
        const callout = detectCallout(block.blocks);
        if (callout) {
          return (
            <div
              className={`md-callout md-callout--${callout.kind}`}
              role="note"
            >
              <div className="md-callout__title">
                <span aria-hidden="true" className="md-callout__icon" />
                {CALLOUT_TITLES[callout.kind]}
              </div>
              {callout.blocks.map((inner, idx) => (
                <MarkdownBlockView
                  key={`co-${idx}`}
                  block={inner}
                  blockIndex={idx}
                  callbacks={callbacks}
                  isActiveStreaming={
                    isActiveStreaming && idx === callout.blocks.length - 1
                  }
                  isStreaming={isStreaming}
                />
              ))}
            </div>
          );
        }
        return (
          <blockquote className="md-blockquote">
            {block.blocks.map((inner, idx) => (
              <MarkdownBlockView
                key={`bq-${idx}`}
                block={inner}
                blockIndex={idx}
                callbacks={callbacks}
                isActiveStreaming={
                  isActiveStreaming && idx === block.blocks.length - 1
                }
                isStreaming={isStreaming}
              />
            ))}
          </blockquote>
        );
      }
      case "list": {
        const ListTag = block.ordered ? "ol" : "ul";
        const hasTasks = block.items.some((it) => it.checked !== undefined);
        return (
          <ListTag
            className={hasTasks ? "md-list md-list--tasks" : "md-list"}
            start={block.ordered && block.start !== 1 ? block.start : undefined}
          >
            {block.items.map((item, idx) =>
              renderListItem(item, callbacks, `li-${idx}`),
            )}
          </ListTag>
        );
      }
      case "table":
        return <TableView block={block} callbacks={callbacks} />;
    }
  },
  (prev, next) =>
    prev.block.kind === next.block.kind &&
    prev.block.raw === next.block.raw &&
    prev.blockIndex === next.blockIndex &&
    prev.isActiveStreaming === next.isActiveStreaming &&
    prev.isStreaming === next.isStreaming &&
    prev.callbacks.citationLabels === next.callbacks.citationLabels &&
    prev.callbacks.citationLocators === next.callbacks.citationLocators &&
    prev.callbacks.citationTitles === next.callbacks.citationTitles &&
    prev.callbacks.onCitationClick === next.callbacks.onCitationClick &&
    prev.callbacks.onOpenLink === next.callbacks.onOpenLink &&
    prev.callbacks.onCopyCode === next.callbacks.onCopyCode &&
    prev.callbacks.onOpenArtifact === next.callbacks.onOpenArtifact &&
    prev.callbacks.onAskAboutSelection === next.callbacks.onAskAboutSelection,
);

export const MarkdownContent = memo(function MarkdownContent({
  content,
  streaming = false,
  className,
  citationLabels,
  citationLocators,
  citationTitles,
  onCitationClick,
  onOpenLink,
  onCopyCode,
  onOpenArtifact,
  onAskAboutSelection,
}: MarkdownContentProps) {
  const validCitationSourceIds = useMemo(() => {
    if (!citationLabels && !citationLocators && !citationTitles) {
      return undefined;
    }
    const ids = new Set<string>();
    for (const map of [citationLabels, citationLocators, citationTitles]) {
      if (!map) continue;
      for (const key of Object.keys(map)) {
        if (key.trim()) ids.add(key.trim());
      }
    }
    return ids;
  }, [citationLabels, citationLocators, citationTitles]);

  const sanitizedContent = useMemo(
    () =>
      sanitizeUnverifiedSourceTagsOutsideCodeV1(content, {
        enforceValidCiteIds:
          validCitationSourceIds !== undefined &&
          validCitationSourceIds.size > 0,
        ...(validCitationSourceIds
          ? { validSourceIds: validCitationSourceIds }
          : {}),
      }),
    [content, validCitationSourceIds],
  );

  const blocks = useMemo(
    () =>
      parseMarkdown(
        sanitizedContent,
        streaming ? { streaming: true } : undefined,
      ),
    [sanitizedContent, streaming],
  );
  const callbacks = useMemo<RenderCallbacks>(
    () => ({
      citationLabels,
      citationLocators,
      citationTitles,
      onCitationClick,
      onOpenLink,
      onCopyCode,
      onOpenArtifact,
      onAskAboutSelection,
    }),
    [
      citationLabels,
      citationLocators,
      citationTitles,
      onAskAboutSelection,
      onCitationClick,
      onOpenLink,
      onCopyCode,
      onOpenArtifact,
    ],
  );

  return (
    <div
      className={className ? `md-content ${className}` : "md-content"}
      data-streaming={streaming ? "true" : undefined}
    >
      {blocks.map((block, index) => (
        <MarkdownBlockView
          key={`${block.kind}-${index}`}
          block={block}
          blockIndex={index}
          callbacks={callbacks}
          isActiveStreaming={streaming && index === blocks.length - 1}
          isStreaming={streaming}
        />
      ))}
    </div>
  );
});
