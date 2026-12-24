import { useEffect, useMemo, useState } from "react";

import "../styles/wave-c-features.css";

import { Icon } from "../components";
import {
  buildSandboxedArtifactDocument,
  formatChartRowsAsCsv,
  formatChartSpecAsCsv,
  getArtifactDownloadInfo,
  parseChartSpec,
  readHostArtifactThemeTokens,
  type ArtifactThemeTokens,
  type InteractiveArtifactPayload,
} from "../markdown/artifact-extract";
import { tokenizeCode } from "../markdown/syntax-highlight";
import { formatArtifactDisplayFilename } from "../utils/artifact-filename";

export interface ArtifactPreviewPanePageV1 {
  readonly dataUrl: string;
  readonly page: number;
}

export interface ArtifactPreviewPaneProps {
  readonly artifact: InteractiveArtifactPayload;
  readonly onClose?: () => void;
  readonly onCopyCode?: (code: string) => void;
  readonly previewPages?: readonly ArtifactPreviewPanePageV1[];
}

const SAFE_PANE_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/u;

function isSafePaneImageUrl(url: string): boolean {
  return url.startsWith("blob:") || SAFE_PANE_IMAGE_RE.test(url);
}

function artifactKindLabel(kind: InteractiveArtifactPayload["kind"]): string {
  switch (kind) {
    case "svg":
      return "SVG";
    case "chart":
      return "Chart";
    default:
      return "HTML";
  }
}

export function ArtifactPreviewPane({
  artifact,
  onClose,
  onCopyCode,
  previewPages,
}: ArtifactPreviewPaneProps) {
  const [viewMode, setViewMode] = useState<"preview" | "table" | "code">(
    "preview",
  );
  const [tableFilter, setTableFilter] = useState("");
  const [tableSort, setTableSort] = useState<{
    readonly column: number;
    readonly dir: 1 | -1;
  } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [copied, setCopied] = useState(false);
  const [themeTokens, setThemeTokens] = useState<ArtifactThemeTokens>(() =>
    readHostArtifactThemeTokens(),
  );
  const safePages = useMemo(
    () =>
      (previewPages ?? []).filter((entry) => isSafePaneImageUrl(entry.dataUrl)),
    [previewPages],
  );

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") {
      return undefined;
    }
    const syncTheme = () => {
      setThemeTokens(readHostArtifactThemeTokens());
    };
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", syncTheme);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.("change", syncTheme);
    };
  }, []);

  const srcDoc = useMemo(
    () => buildSandboxedArtifactDocument(artifact, themeTokens),
    [artifact, themeTokens],
  );

  const codeLanguage =
    artifact.language ??
    (artifact.kind === "chart"
      ? "json"
      : artifact.kind === "svg"
        ? "xml"
        : "html");

  const codeTokens = useMemo(
    () => tokenizeCode(artifact.code, codeLanguage),
    [artifact.code, codeLanguage],
  );

  const chartSpec = useMemo(
    () => (artifact.kind === "chart" ? parseChartSpec(artifact.code) : null),
    [artifact.code, artifact.kind],
  );

  useEffect(() => {
    setTableFilter("");
    setTableSort(null);
    setViewMode((prev) => (prev === "table" && !chartSpec ? "preview" : prev));
  }, [artifact.id, chartSpec]);

  const chartTableColumns = useMemo(
    () =>
      chartSpec
        ? [
            "Category",
            ...chartSpec.datasets.map(
              (ds, idx) => ds.label ?? `Series ${idx + 1}`,
            ),
          ]
        : [],
    [chartSpec],
  );

  const filteredSortedChartRows = useMemo(() => {
    if (!chartSpec) return [];
    const baseRows: (string | number | null)[][] = chartSpec.labels.map(
      (label, rowIdx) => [
        label,
        ...chartSpec.datasets.map((ds) =>
          typeof ds.data[rowIdx] === "number" ? ds.data[rowIdx]! : null,
        ),
      ],
    );
    const query = tableFilter.trim().toLowerCase();
    const filtered = !query
      ? baseRows
      : baseRows.filter((row) =>
          row.some((cell) =>
            String(cell ?? "")
              .toLowerCase()
              .includes(query),
          ),
        );
    if (!tableSort) return filtered;
    return [...filtered].sort((left, right) => {
      const av = left[tableSort.column];
      const bv = right[tableSort.column];
      if (typeof av === "number" && typeof bv === "number") {
        return tableSort.dir * (av - bv);
      }
      return (
        tableSort.dir *
        String(av ?? "").localeCompare(String(bv ?? ""), undefined, {
          numeric: true,
          sensitivity: "base",
        })
      );
    });
  }, [chartSpec, tableFilter, tableSort]);

  const downloadExtension = artifact.kind === "svg" ? ".svg" : ".html";
  const displayTitle = formatArtifactDisplayFilename(artifact.title);
  const downloadFilename = formatArtifactDisplayFilename(
    artifact.title,
    downloadExtension,
  );

  function triggerCsvDownload(csv: string, suffix = "") {
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = formatArtifactDisplayFilename(
      `${artifact.title}${suffix}`,
      ".csv",
    );
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function handleExportCsv() {
    if (!chartSpec) return;
    triggerCsvDownload(formatChartSpecAsCsv(chartSpec));
  }

  function handleExportViewCsv() {
    if (!chartSpec) return;
    triggerCsvDownload(
      formatChartRowsAsCsv(chartTableColumns, filteredSortedChartRows),
      "-view",
    );
  }

  function formatChartCell(value: string | number | null | undefined): string {
    if (value === null || value === undefined) return "—";
    if (typeof value === "number") {
      const formatted = Number.isInteger(value)
        ? value.toLocaleString("en-GB")
        : value.toLocaleString("en-GB", { maximumFractionDigits: 2 });
      return chartSpec?.unit ? `${formatted} ${chartSpec.unit}` : formatted;
    }
    return value;
  }

  function handleCopy() {
    if (onCopyCode) {
      onCopyCode(artifact.code);
    } else if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(artifact.code);
    }
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1600);
  }

  function handleDownload() {
    const info = getArtifactDownloadInfo(artifact, themeTokens);
    const blob = new Blob([info.content], { type: info.mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = formatArtifactDisplayFilename(
      info.filename,
      downloadExtension,
    );
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="artifact-preview">
      <header className="artifact-preview__toolbar">
        <div className="artifact-preview__title-row">
          <div className="artifact-preview__heading-group">
            <h2 className="artifact-preview__title" title={displayTitle}>
              {displayTitle}
            </h2>
            <span className="pill pill--accent">
              {artifactKindLabel(artifact.kind)}
            </span>
          </div>
          {onClose && (
            <button
              aria-label="Close artifact preview"
              className="icon-button"
              onClick={onClose}
              title="Close"
              type="button"
            >
              <Icon name="close" />
            </button>
          )}
        </div>

        <div className="artifact-preview__controls">
          <div
            aria-label="Artifact view mode"
            className="artifact-preview__segmented"
            role="group"
          >
            <button
              aria-pressed={viewMode === "preview"}
              className={
                viewMode === "preview"
                  ? "artifact-preview__seg-btn artifact-preview__seg-btn--active"
                  : "artifact-preview__seg-btn"
              }
              onClick={() => setViewMode("preview")}
              type="button"
            >
              Preview
            </button>
            {chartSpec && (
              <button
                aria-pressed={viewMode === "table"}
                className={
                  viewMode === "table"
                    ? "artifact-preview__seg-btn artifact-preview__seg-btn--active"
                    : "artifact-preview__seg-btn"
                }
                data-testid="artifact-view-table"
                onClick={() => setViewMode("table")}
                type="button"
              >
                Table
              </button>
            )}
            <button
              aria-pressed={viewMode === "code"}
              className={
                viewMode === "code"
                  ? "artifact-preview__seg-btn artifact-preview__seg-btn--active"
                  : "artifact-preview__seg-btn"
              }
              onClick={() => setViewMode("code")}
              type="button"
            >
              Code
            </button>
          </div>

          <div className="artifact-preview__actions">
            <button
              aria-label="Reload preview"
              className="text-button artifact-preview__action-btn"
              onClick={() => {
                setViewMode("preview");
                setReloadKey((count) => count + 1);
              }}
              title="Reload preview"
              type="button"
            >
              <Icon name="refresh" />
              <span>Reload</span>
            </button>
            <button
              aria-label="Copy source code"
              className="text-button artifact-preview__action-btn"
              onClick={handleCopy}
              title="Copy source"
              type="button"
            >
              <Icon name={copied ? "check" : "copy"} />
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
            {chartSpec && (
              <button
                aria-label={`Export ${displayTitle} as CSV`}
                className="text-button artifact-preview__action-btn"
                data-testid="artifact-export-csv"
                onClick={handleExportCsv}
                title="Export chart data as CSV"
                type="button"
              >
                <Icon name="file" />
                <span>Export CSV</span>
              </button>
            )}
            <button
              aria-label={`Download ${downloadFilename}`}
              className="secondary-button artifact-preview__download-btn"
              onClick={handleDownload}
              title={`Download ${downloadFilename}`}
              type="button"
            >
              <Icon name="file" />
              <span>Download {downloadExtension}</span>
            </button>
          </div>
        </div>
      </header>

      <div className="artifact-preview__stage">
        {viewMode === "preview" ? (
          safePages.length > 0 ? (
            <div
              className="artifact-drawer__gallery artifact-preview__gallery"
              data-testid="artifact-pane-gallery"
            >
              {safePages.map((entry) => (
                <figure className="artifact-drawer__page-card" key={entry.page}>
                  <figcaption className="artifact-drawer__page-caption">
                    <span>
                      Page {entry.page} of {safePages.length}
                    </span>
                  </figcaption>
                  <img
                    alt={`Page ${entry.page} of ${displayTitle}`}
                    className="artifact-drawer__page-img"
                    src={entry.dataUrl}
                  />
                </figure>
              ))}
            </div>
          ) : (
            <iframe
              className="artifact-preview__iframe"
              key={`${artifact.id}-${reloadKey}`}
              referrerPolicy="no-referrer"
              sandbox="allow-scripts"
              srcDoc={srcDoc}
              title={displayTitle}
            />
          )
        ) : viewMode === "table" && chartSpec ? (
          <div className="artifact-preview__table-panel">
            <div className="artifact-preview__table-toolbar">
              <input
                aria-label="Filter chart table rows"
                className="md-table-filter"
                data-testid="artifact-table-filter"
                onChange={(e) => setTableFilter(e.target.value)}
                placeholder="Filter categories…"
                type="search"
                value={tableFilter}
              />
              <button
                className="text-button artifact-preview__action-btn"
                data-testid="artifact-table-reset"
                onClick={() => {
                  setTableFilter("");
                  setTableSort(null);
                }}
                type="button"
              >
                Reset view
              </button>
              <button
                className="text-button artifact-preview__action-btn"
                data-testid="artifact-table-export-view-csv"
                onClick={handleExportViewCsv}
                type="button"
              >
                Export view CSV
              </button>
              <span
                aria-live="polite"
                className="muted artifact-preview__table-status"
                data-testid="artifact-table-status"
                role="status"
              >
                {filteredSortedChartRows.length} of {chartSpec.labels.length}{" "}
                rows
              </span>
            </div>
            <div className="artifact-preview__table-wrap">
              <table
                className="artifact-preview__data-table"
                data-testid="artifact-data-table"
              >
                <thead>
                  <tr>
                    {chartTableColumns.map((col, colIdx) => {
                      const isSorted = tableSort?.column === colIdx;
                      return (
                        <th
                          aria-sort={
                            isSorted
                              ? tableSort.dir === 1
                                ? "ascending"
                                : "descending"
                              : "none"
                          }
                          className={colIdx > 0 ? "num" : undefined}
                          key={`${col}-${colIdx}`}
                        >
                          <button
                            className="md-table-sort"
                            data-testid={`artifact-table-sort-${colIdx}`}
                            onClick={() =>
                              setTableSort((prev) =>
                                !prev || prev.column !== colIdx
                                  ? { column: colIdx, dir: 1 }
                                  : prev.dir === 1
                                    ? { column: colIdx, dir: -1 }
                                    : null,
                              )
                            }
                            type="button"
                          >
                            {col}{" "}
                            <span aria-hidden="true">
                              {isSorted
                                ? tableSort.dir === 1
                                  ? "↑"
                                  : "↓"
                                : "↕"}
                            </span>
                          </button>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {filteredSortedChartRows.map((row, rowIdx) => (
                    <tr key={`${String(row[0] ?? "")}-${rowIdx}`}>
                      {row.map((cell, cellIdx) => (
                        <td
                          className={cellIdx > 0 ? "num" : undefined}
                          key={cellIdx}
                        >
                          {formatChartCell(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="artifact-preview__code-wrap">
            <pre className="md-code-pre artifact-preview__code">
              <code>
                {codeTokens.map((tok, idx) => (
                  <span className={`syn-${tok.type}`} key={idx}>
                    {tok.value}
                  </span>
                ))}
              </code>
            </pre>
          </div>
        )}
      </div>

      <footer className="artifact-preview__footer">
        <span className="artifact-preview__sandbox-badge">
          <Icon className="artifact-preview__shield" name="shield" />
          <span>Sandboxed preview · No network or app access</span>
        </span>
      </footer>
    </div>
  );
}
