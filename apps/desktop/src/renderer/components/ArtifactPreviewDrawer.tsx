import { useEffect, useMemo, useRef, useState } from "react";

import { formatArtifactDisplayFilename } from "../utils/artifact-filename";
import { SYSTEM_OPEN_LABEL } from "../utils/platform-copy";

export { formatArtifactDisplayFilename };

export interface ArtifactPreviewPageV1 {
  readonly dataUrl: string;
  readonly page: number;
}

export interface PreviewableArtifactV1 {
  readonly dataUrl?: string;
  readonly downloadPath?: string;
  readonly fileName: string;
  readonly id: string;
  readonly initialPage?: number;
  readonly kind: string;
  readonly mimeType?: string;
  readonly previewPages?: readonly ArtifactPreviewPageV1[];
  readonly previewText?: string;
}

export interface ArtifactPreviewDrawerProps {
  readonly artifact: PreviewableArtifactV1 | null;
  readonly onClose: () => void;
  readonly onOpenExternal?: (artifact: PreviewableArtifactV1) => void;
  readonly onRevise?: (section?: string) => void;
  readonly onSaveAs?: (artifact: PreviewableArtifactV1) => void;
}

type PreviewCategory = "image" | "office" | "pdf";

const SAFE_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/u;

export function isSafeImagePreviewUrl(url: string | undefined): url is string {
  if (!url) return false;
  return url.startsWith("blob:") || SAFE_IMAGE_DATA_URL_RE.test(url);
}

interface PreviewPagesBridge {
  readonly artifacts?: {
    readonly listPreviewPages?: (
      artifactIdOrPath: string,
    ) => Promise<readonly ArtifactPreviewPageV1[]>;
  };
  readonly artifact?: {
    readonly listPreviewPages?: (
      artifactIdOrPath: string,
    ) => Promise<readonly ArtifactPreviewPageV1[]>;
  };
}

export async function fetchArtifactPreviewPages(
  artifactIdOrPath: string,
): Promise<readonly ArtifactPreviewPageV1[]> {
  if (!artifactIdOrPath || typeof window === "undefined") return [];
  const bridge = window.teyrin as PreviewPagesBridge | undefined;
  const loader =
    bridge?.artifacts?.listPreviewPages ?? bridge?.artifact?.listPreviewPages;
  if (!loader) return [];
  try {
    const raw = await loader(artifactIdOrPath);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (entry): entry is ArtifactPreviewPageV1 =>
          Boolean(entry) &&
          typeof entry.page === "number" &&
          Number.isFinite(entry.page) &&
          isSafeImagePreviewUrl(entry.dataUrl),
      )
      .slice()
      .sort((a, b) => a.page - b.page);
  } catch {
    return [];
  }
}

export function officeOpenAppLabel(
  fileName: string,
  formatOrKind?: string,
): string {
  const lower = fileName.toLowerCase();
  const fmt = (formatOrKind ?? "").toLowerCase();
  if (lower.endsWith(".pptx") || fmt === "pptx" || fmt === "presentation") {
    return "Open in PowerPoint";
  }
  if (lower.endsWith(".docx") || fmt === "docx" || fmt === "document") {
    return "Open in Word";
  }
  if (lower.endsWith(".xlsx") || fmt === "xlsx" || fmt === "spreadsheet") {
    return "Open in Excel";
  }
  if (
    lower.endsWith(".xml") ||
    lower.endsWith(".csv") ||
    lower.endsWith(".tsv") ||
    lower.endsWith(".json") ||
    lower.endsWith(".jsonl") ||
    lower.endsWith(".md") ||
    lower.endsWith(".html") ||
    lower.endsWith(".svg") ||
    fmt === "xml" ||
    fmt === "structured"
  ) {
    return "Open file";
  }
  return "Open in Office";
}

function classifyArtifact(artifact: PreviewableArtifactV1): PreviewCategory {
  const mime = (artifact.mimeType ?? "").toLowerCase();
  const kind = artifact.kind.toLowerCase();
  const lowerName = artifact.fileName.toLowerCase();

  if (
    mime === "application/pdf" ||
    kind === "pdf" ||
    lowerName.endsWith(".pdf")
  ) {
    return "pdf";
  }
  if (
    mime.startsWith("image/") ||
    kind === "image" ||
    /\.(?:png|jpe?g|webp|gif)$/u.test(lowerName)
  ) {
    return "image";
  }
  return "office";
}

function isSafePreviewUrl(
  url: string | undefined,
  category: PreviewCategory,
): url is string {
  if (!url) return false;
  if (url.startsWith("blob:")) return true;
  if (category === "pdf") {
    return /^data:application\/pdf;base64,[A-Za-z0-9+/=]+$/u.test(url);
  }
  if (category === "image") {
    return SAFE_IMAGE_DATA_URL_RE.test(url);
  }
  return false;
}

function splitPreviewPages(previewText: string): readonly string[] {
  const trimmed = previewText.trim();
  if (!trimmed) return [];
  if (trimmed.includes("\f")) {
    return trimmed
      .split("\f")
      .map((page) => page.trim())
      .filter((page) => page.length > 0);
  }
  const pageSections = trimmed.split(/(?=^Page\s+\d+\b)/gmu);
  if (pageSections.length > 1) {
    return pageSections
      .map((section) => section.trim())
      .filter((section) => section.length > 0);
  }
  return [trimmed];
}

function officeFormatBadge(artifact: PreviewableArtifactV1): string {
  const lower = artifact.fileName.toLowerCase();
  if (lower.endsWith(".pdf") || artifact.kind === "pdf") return "PDF";
  if (lower.endsWith(".docx") || artifact.kind === "document") return "Word";
  if (lower.endsWith(".xlsx") || artifact.kind === "spreadsheet")
    return "Excel";
  if (lower.endsWith(".pptx") || artifact.kind === "presentation")
    return "PowerPoint";
  if (lower.endsWith(".xml") || artifact.kind === "xml") return "XML";
  if (classifyArtifact(artifact) === "image") return "Image";
  return artifact.kind.toUpperCase();
}

export function ArtifactPreviewDrawer({
  artifact,
  onClose,
  onOpenExternal,
  onRevise,
  onSaveAs,
}: ArtifactPreviewDrawerProps) {
  const [pageIndex, setPageIndex] = useState(0);
  const [pdfViewMode, setPdfViewMode] = useState<"embed" | "pages" | "text">(
    "embed",
  );
  const [officeViewMode, setOfficeViewMode] = useState<"pages" | "text">(
    "pages",
  );
  const [imageZoomed, setImageZoomed] = useState(false);
  const [zoomedPageNum, setZoomedPageNum] = useState<number | null>(null);
  const [fetchedPages, setFetchedPages] = useState<
    readonly ArtifactPreviewPageV1[]
  >([]);
  const pageRefs = useRef<Record<number, HTMLElement | null>>({});

  const category = artifact ? classifyArtifact(artifact) : "office";
  const safeUrl =
    artifact && isSafePreviewUrl(artifact.dataUrl, category)
      ? artifact.dataUrl
      : undefined;

  const providedPages = useMemo(
    () =>
      (artifact?.previewPages ?? []).filter((entry) =>
        isSafeImagePreviewUrl(entry.dataUrl),
      ),
    [artifact?.previewPages],
  );

  const renderedPages = useMemo<readonly ArtifactPreviewPageV1[]>(() => {
    if (providedPages.length > 0) return providedPages;
    if (fetchedPages.length > 0) return fetchedPages;
    if (category === "office" && isSafeImagePreviewUrl(artifact?.dataUrl)) {
      return [{ page: 1, dataUrl: artifact.dataUrl }];
    }
    return [];
  }, [artifact?.dataUrl, category, fetchedPages, providedPages]);

  const pages = useMemo(
    () =>
      artifact?.previewText ? splitPreviewPages(artifact.previewText) : [],
    [artifact?.previewText],
  );

  useEffect(() => {
    setPageIndex(0);
    setImageZoomed(false);
    setZoomedPageNum(null);
    setFetchedPages([]);
    setOfficeViewMode("pages");
    setPdfViewMode(
      providedPages.length > 0 ? "pages" : safeUrl ? "embed" : "text",
    );
  }, [artifact?.id, providedPages.length, safeUrl]);

  useEffect(() => {
    if (!artifact || category === "image") return;
    if (providedPages.length > 0) return;
    let cancelled = false;
    void fetchArtifactPreviewPages(artifact.id).then((loaded) => {
      if (cancelled || loaded.length === 0) return;
      setFetchedPages(loaded);
      if (category === "pdf" && !safeUrl) {
        setPdfViewMode("pages");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [artifact, category, providedPages.length, safeUrl]);

  useEffect(() => {
    if (!artifact?.initialPage || renderedPages.length === 0) return;
    const target = pageRefs.current[artifact.initialPage];
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [artifact?.id, artifact?.initialPage, renderedPages.length]);

  useEffect(() => {
    if (!artifact) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [artifact, onClose]);

  if (!artifact) return null;

  const displayFileName = formatArtifactDisplayFilename(artifact.fileName);
  const badge = officeFormatBadge({ ...artifact, fileName: displayFileName });
  const isPresentation =
    displayFileName.toLowerCase().endsWith(".pptx") ||
    artifact.kind.toLowerCase() === "presentation";
  const pageUnit = isPresentation
    ? "Slide"
    : badge === "Excel"
      ? "Sheet"
      : "Page";
  const openLabel =
    category === "pdf"
      ? SYSTEM_OPEN_LABEL
      : officeOpenAppLabel(displayFileName, artifact.kind);
  const clampedPage = Math.min(pageIndex, Math.max(0, pages.length - 1));

  return (
    <div
      aria-label={`Preview ${displayFileName}`}
      aria-modal="true"
      role="dialog"
      style={{
        bottom: 0,
        display: "flex",
        justifyContent: "flex-end",
        left: 0,
        position: "fixed",
        right: 0,
        top: 0,
        zIndex: 60,
      }}
    >
      <div
        aria-hidden="true"
        onClick={onClose}
        style={{
          background: "var(--teyrin-glass)",
          bottom: 0,
          left: 0,
          position: "absolute",
          right: 0,
          top: 0,
        }}
      />
      <aside
        aria-label={displayFileName}
        style={{
          background: "var(--teyrin-surface)",
          borderLeft: "1px solid var(--teyrin-border)",
          color: "var(--teyrin-ink)",
          display: "flex",
          flexDirection: "column",
          height: "100%",
          maxWidth: "760px",
          position: "relative",
          width: "min(92vw, 720px)",
          zIndex: 1,
        }}
      >
        <header
          style={{
            alignItems: "center",
            background: "var(--teyrin-surface-raised)",
            borderBottom: "1px solid var(--teyrin-border)",
            display: "flex",
            gap: "12px",
            justifyContent: "space-between",
            padding: "14px 18px",
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ alignItems: "center", display: "flex", gap: "8px" }}>
              <span
                style={{
                  background: "var(--teyrin-badge-bg)",
                  border: "1px solid var(--teyrin-border)",
                  borderRadius: "6px",
                  color: "var(--teyrin-badge-ink)",
                  fontSize: "11px",
                  fontWeight: 600,
                  padding: "2px 7px",
                }}
              >
                {badge}
              </span>
              <h2
                style={{
                  fontSize: "14px",
                  fontWeight: 600,
                  margin: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={displayFileName}
              >
                {displayFileName}
              </h2>
            </div>
            {artifact.downloadPath ? (
              <p
                style={{
                  color: "var(--teyrin-muted)",
                  fontSize: "12px",
                  margin: "4px 0 0",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {artifact.downloadPath}
              </p>
            ) : null}
          </div>

          <div
            style={{
              alignItems: "center",
              display: "flex",
              flexShrink: 0,
              gap: "8px",
            }}
          >
            {onRevise && category !== "image" && (
              <button
                className="secondary-button"
                onClick={() => onRevise()}
                type="button"
              >
                Revise in chat
              </button>
            )}
            {onSaveAs ? (
              <button
                aria-label={`Download ${displayFileName}`}
                onClick={() => onSaveAs(artifact)}
                style={{
                  background: "var(--teyrin-accent)",
                  border: "1px solid var(--teyrin-accent)",
                  borderRadius: "8px",
                  color: "var(--teyrin-on-accent)",
                  cursor: "pointer",
                  fontSize: "12px",
                  fontWeight: 600,
                  padding: "6px 12px",
                }}
                type="button"
              >
                Download
              </button>
            ) : null}
            {onOpenExternal && category !== "image" ? (
              <button
                onClick={() => onOpenExternal(artifact)}
                style={{
                  background: "var(--teyrin-surface)",
                  border: "1px solid var(--teyrin-border-strong)",
                  borderRadius: "8px",
                  color: "var(--teyrin-ink)",
                  cursor: "pointer",
                  fontSize: "12px",
                  fontWeight: 500,
                  padding: "6px 12px",
                }}
                type="button"
              >
                {openLabel}
              </button>
            ) : null}
            <button
              aria-label="Close preview"
              onClick={onClose}
              style={{
                background: "var(--teyrin-fill-hover)",
                border: "1px solid var(--teyrin-border)",
                borderRadius: "8px",
                color: "var(--teyrin-ink)",
                cursor: "pointer",
                fontSize: "13px",
                fontWeight: 600,
                padding: "6px 10px",
              }}
              type="button"
            >
              Close
            </button>
          </div>
        </header>

        <div
          style={{
            background: "var(--teyrin-canvas)",
            display: "flex",
            flex: 1,
            flexDirection: "column",
            minHeight: 0,
            overflow: "auto",
            padding: "16px",
          }}
        >
          {category === "pdf" ? (
            <div
              style={{
                display: "flex",
                flex: 1,
                flexDirection: "column",
                gap: "12px",
                minHeight: 0,
              }}
            >
              {(safeUrl || renderedPages.length > 0) &&
              (pages.length > 0 || (safeUrl && renderedPages.length > 0)) ? (
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  {renderedPages.length > 0 ? (
                    <button
                      onClick={() => setPdfViewMode("pages")}
                      style={{
                        background:
                          pdfViewMode === "pages"
                            ? "var(--teyrin-accent-soft)"
                            : "var(--teyrin-surface)",
                        border: "1px solid var(--teyrin-border)",
                        borderRadius: "6px",
                        color: "var(--teyrin-ink)",
                        cursor: "pointer",
                        fontSize: "12px",
                        padding: "4px 10px",
                      }}
                      type="button"
                    >
                      Rendered Pages ({renderedPages.length})
                    </button>
                  ) : null}
                  {safeUrl ? (
                    <button
                      onClick={() => setPdfViewMode("embed")}
                      style={{
                        background:
                          pdfViewMode === "embed"
                            ? "var(--teyrin-accent-soft)"
                            : "var(--teyrin-surface)",
                        border: "1px solid var(--teyrin-border)",
                        borderRadius: "6px",
                        color: "var(--teyrin-ink)",
                        cursor: "pointer",
                        fontSize: "12px",
                        padding: "4px 10px",
                      }}
                      type="button"
                    >
                      PDF Viewer
                    </button>
                  ) : null}
                  {pages.length > 0 ? (
                    <button
                      onClick={() => setPdfViewMode("text")}
                      style={{
                        background:
                          pdfViewMode === "text"
                            ? "var(--teyrin-accent-soft)"
                            : "var(--teyrin-surface)",
                        border: "1px solid var(--teyrin-border)",
                        borderRadius: "6px",
                        color: "var(--teyrin-ink)",
                        cursor: "pointer",
                        fontSize: "12px",
                        padding: "4px 10px",
                      }}
                      type="button"
                    >
                      Text Pages
                    </button>
                  ) : null}
                </div>
              ) : null}

              {pdfViewMode === "pages" && renderedPages.length > 0 ? (
                <div
                  className="artifact-drawer__gallery"
                  data-testid="artifact-preview-gallery"
                >
                  {renderedPages.map((entry) => {
                    const isZoomed = zoomedPageNum === entry.page;
                    return (
                      <figure
                        className="artifact-drawer__page-card"
                        key={entry.page}
                        ref={(el) => {
                          pageRefs.current[entry.page] = el;
                        }}
                      >
                        <figcaption className="artifact-drawer__page-caption">
                          <span>
                            Page {entry.page} of {renderedPages.length}
                          </span>
                          <span className="muted">
                            {isZoomed ? "Click to fit" : "Click to zoom"}
                          </span>
                          {onRevise && (
                            <button
                              className="text-button"
                              onClick={() => onRevise(`Page ${entry.page}`)}
                              type="button"
                            >
                              Revise page {entry.page}
                            </button>
                          )}
                        </figcaption>
                        <img
                          alt={`Page ${entry.page} of ${displayFileName}`}
                          className={
                            isZoomed
                              ? "artifact-drawer__page-img artifact-drawer__page-img--zoomed"
                              : "artifact-drawer__page-img"
                          }
                          onClick={() =>
                            setZoomedPageNum((prev) =>
                              prev === entry.page ? null : entry.page,
                            )
                          }
                          src={entry.dataUrl}
                        />
                      </figure>
                    );
                  })}
                </div>
              ) : pdfViewMode === "embed" && safeUrl ? (
                <iframe
                  sandbox=""
                  src={safeUrl}
                  style={{
                    background: "var(--teyrin-surface)",
                    border: "1px solid var(--teyrin-border)",
                    borderRadius: "10px",
                    flex: 1,
                    minHeight: "520px",
                    width: "100%",
                  }}
                  title={displayFileName}
                />
              ) : pages.length > 0 ? (
                <div
                  style={{
                    display: "flex",
                    flex: 1,
                    flexDirection: "column",
                    gap: "10px",
                  }}
                >
                  {pages.length > 1 ? (
                    <div
                      style={{
                        alignItems: "center",
                        display: "flex",
                        gap: "8px",
                        justifyContent: "space-between",
                      }}
                    >
                      <button
                        disabled={clampedPage === 0}
                        onClick={() =>
                          setPageIndex((prev) => Math.max(0, prev - 1))
                        }
                        style={{
                          background: "var(--teyrin-surface)",
                          border: "1px solid var(--teyrin-border)",
                          borderRadius: "6px",
                          color: "var(--teyrin-ink)",
                          cursor: clampedPage === 0 ? "default" : "pointer",
                          fontSize: "12px",
                          padding: "4px 10px",
                        }}
                        type="button"
                      >
                        Previous
                      </button>
                      <span
                        style={{
                          color: "var(--teyrin-muted)",
                          fontSize: "12px",
                        }}
                      >
                        Page {clampedPage + 1} of {pages.length}
                      </span>
                      <button
                        disabled={clampedPage >= pages.length - 1}
                        onClick={() =>
                          setPageIndex((prev) =>
                            Math.min(pages.length - 1, prev + 1),
                          )
                        }
                        style={{
                          background: "var(--teyrin-surface)",
                          border: "1px solid var(--teyrin-border)",
                          borderRadius: "6px",
                          color: "var(--teyrin-ink)",
                          cursor:
                            clampedPage >= pages.length - 1
                              ? "default"
                              : "pointer",
                          fontSize: "12px",
                          padding: "4px 10px",
                        }}
                        type="button"
                      >
                        Next
                      </button>
                    </div>
                  ) : null}
                  <article
                    style={{
                      background: "var(--teyrin-surface)",
                      border: "1px solid var(--teyrin-border)",
                      borderRadius: "10px",
                      fontSize: "13px",
                      lineHeight: 1.6,
                      padding: "20px",
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    {pages[clampedPage]}
                  </article>
                </div>
              ) : (
                <p style={{ color: "var(--teyrin-muted)", fontSize: "13px" }}>
                  No inline preview is available for this PDF. Use Download or{" "}
                  {SYSTEM_OPEN_LABEL} to view it.
                </p>
              )}
            </div>
          ) : category === "image" ? (
            <div
              style={{
                alignItems: "center",
                display: "flex",
                flex: 1,
                flexDirection: "column",
                gap: "12px",
                justifyContent: "center",
              }}
            >
              {safeUrl ? (
                <>
                  <img
                    alt={displayFileName}
                    onClick={() => setImageZoomed((prev) => !prev)}
                    src={safeUrl}
                    style={{
                      background: "var(--teyrin-surface)",
                      border: "1px solid var(--teyrin-border)",
                      borderRadius: "10px",
                      cursor: imageZoomed ? "zoom-out" : "zoom-in",
                      maxHeight: imageZoomed ? "none" : "75vh",
                      maxWidth: imageZoomed ? "none" : "100%",
                      objectFit: "contain",
                    }}
                  />
                  <span
                    style={{ color: "var(--teyrin-subtle)", fontSize: "12px" }}
                  >
                    Click image to{" "}
                    {imageZoomed ? "fit to drawer" : "view full size"}
                  </span>
                </>
              ) : (
                <p style={{ color: "var(--teyrin-muted)", fontSize: "13px" }}>
                  Image preview is unavailable. Use Download to save the file.
                </p>
              )}
            </div>
          ) : renderedPages.length > 0 ? (
            <div
              style={{
                display: "flex",
                flex: 1,
                flexDirection: "column",
                gap: "12px",
              }}
            >
              {artifact.previewText &&
              artifact.previewText.trim().length > 0 ? (
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    onClick={() => setOfficeViewMode("pages")}
                    style={{
                      background:
                        officeViewMode === "pages"
                          ? "var(--teyrin-accent-soft)"
                          : "var(--teyrin-surface)",
                      border: "1px solid var(--teyrin-border)",
                      borderRadius: "6px",
                      color: "var(--teyrin-ink)",
                      cursor: "pointer",
                      fontSize: "12px",
                      padding: "4px 10px",
                    }}
                    type="button"
                  >
                    {isPresentation ? "Slides" : "Pages"} (
                    {renderedPages.length})
                  </button>
                  <button
                    onClick={() => setOfficeViewMode("text")}
                    style={{
                      background:
                        officeViewMode === "text"
                          ? "var(--teyrin-accent-soft)"
                          : "var(--teyrin-surface)",
                      border: "1px solid var(--teyrin-border)",
                      borderRadius: "6px",
                      color: "var(--teyrin-ink)",
                      cursor: "pointer",
                      fontSize: "12px",
                      padding: "4px 10px",
                    }}
                    type="button"
                  >
                    Extracted Text
                  </button>
                </div>
              ) : null}
              {officeViewMode === "text" && artifact.previewText ? (
                <div
                  style={{
                    background: "var(--teyrin-surface)",
                    border: "1px solid var(--teyrin-border)",
                    borderRadius: "10px",
                    color: "var(--teyrin-ink)",
                    fontSize: "13px",
                    lineHeight: 1.6,
                    padding: "20px",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {artifact.previewText}
                </div>
              ) : (
                <div
                  className="artifact-drawer__gallery"
                  data-testid="artifact-preview-gallery"
                >
                  {renderedPages.map((entry) => {
                    const isZoomed = zoomedPageNum === entry.page;
                    return (
                      <figure
                        className="artifact-drawer__page-card"
                        key={entry.page}
                        ref={(el) => {
                          pageRefs.current[entry.page] = el;
                        }}
                      >
                        <figcaption className="artifact-drawer__page-caption">
                          <span>
                            {pageUnit} {entry.page} of {renderedPages.length}
                          </span>
                          <span className="muted">
                            {isZoomed ? "Click to fit" : "Click to zoom"}
                          </span>
                          {onRevise && (
                            <button
                              className="text-button"
                              onClick={() =>
                                onRevise(`${pageUnit} ${entry.page}`)
                              }
                              type="button"
                            >
                              Revise {pageUnit.toLowerCase()} {entry.page}
                            </button>
                          )}
                        </figcaption>
                        <img
                          alt={`${pageUnit} ${entry.page} of ${displayFileName}`}
                          className={
                            isZoomed
                              ? "artifact-drawer__page-img artifact-drawer__page-img--zoomed"
                              : "artifact-drawer__page-img"
                          }
                          onClick={() =>
                            setZoomedPageNum((prev) =>
                              prev === entry.page ? null : entry.page,
                            )
                          }
                          src={entry.dataUrl}
                        />
                      </figure>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div
              style={{
                background: "var(--teyrin-surface)",
                border: "1px solid var(--teyrin-border)",
                borderRadius: "10px",
                display: "flex",
                flex: 1,
                flexDirection: "column",
                gap: "12px",
                padding: "20px",
              }}
            >
              {artifact.previewText &&
              artifact.previewText.trim().length > 0 ? (
                <div
                  style={{
                    color: "var(--teyrin-ink)",
                    fontSize: "13px",
                    lineHeight: 1.6,
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {artifact.previewText}
                </div>
              ) : (
                <p style={{ color: "var(--teyrin-muted)", fontSize: "13px" }}>
                  Structured preview is not available for this file yet. Use
                  Download or {openLabel} to view the full document.
                </p>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
