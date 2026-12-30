import { useEffect, useMemo, useRef, useState } from "react";

import "../styles/preview.css";

import { MarkdownContent } from "../markdown/MarkdownContent";
import { tokenizeCode } from "../markdown/syntax-highlight";
import { formatArtifactDisplayFilename } from "../utils/artifact-filename";
import { SYSTEM_OPEN_LABEL } from "../utils/platform-copy";
import { SheetViewer } from "./SheetViewer";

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

const SAFE_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/u;

export function isSafeImagePreviewUrl(url: string | undefined): url is string {
  if (!url) return false;
  return url.startsWith("blob:") || SAFE_IMAGE_DATA_URL_RE.test(url);
}

interface PreviewPagesBridge {
  readonly artifact?: {
    readonly listPreviewPages?: (
      artifactIdOrPath: string,
    ) => Promise<readonly ArtifactPreviewPageV1[]>;
    readonly workbook?: (
      artifactId: string,
    ) => Promise<WorkbookPreviewView | null>;
  };
  readonly artifacts?: {
    readonly listPreviewPages?: (
      artifactIdOrPath: string,
    ) => Promise<readonly ArtifactPreviewPageV1[]>;
  };
}

/** The live sheet behind a spreadsheet or table, when there is one. */
export async function fetchArtifactWorkbook(
  artifactId: string,
): Promise<WorkbookPreviewView | undefined> {
  const bridge = window.teyrin as PreviewPagesBridge | undefined;
  try {
    const view = await bridge?.artifact?.workbook?.(artifactId);
    return view?.contractVersion === 1 && view.sheets.length > 0
      ? view
      : undefined;
  } catch {
    return undefined;
  }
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
  if (lower.endsWith(".pdf") || fmt === "pdf") return "Open PDF";
  if (
    lower.endsWith(".xml") ||
    lower.endsWith(".csv") ||
    lower.endsWith(".tsv") ||
    lower.endsWith(".json") ||
    lower.endsWith(".jsonl") ||
    lower.endsWith(".md") ||
    lower.endsWith(".html") ||
    /\.(?:gif|jpe?g|png|svg|webp)$/u.test(lower) ||
    fmt === "xml" ||
    fmt === "structured"
  ) {
    return "Open file";
  }
  return "Open in Office";
}

const ZOOM_STEPS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3] as const;

function extensionOf(fileName: string): string {
  return /\.([a-z0-9]{1,8})$/iu.exec(fileName)?.[1]?.toLowerCase() ?? "";
}

function isTable(extension: string): boolean {
  return /^(?:xlsx|csv|tsv)$/u.test(extension);
}

function formatBadge(extension: string, kind: string): string {
  const names: Readonly<Record<string, string>> = {
    csv: "CSV",
    docx: "Word",
    html: "Web page",
    json: "JSON",
    md: "Markdown",
    pdf: "PDF",
    pptx: "PowerPoint",
    tsv: "TSV",
    txt: "Text",
    xlsx: "Excel",
  };
  return (
    names[extension] ??
    (kind === "image" ? "Image" : (extension || kind).toUpperCase())
  );
}

/** Files that are words: shown the way they are meant to be read. */
export function TextFilePreview({
  extension,
  text,
}: {
  readonly extension: string;
  readonly text: string;
}) {
  const [asSource, setAsSource] = useState(false);
  const shown = text.length > 200_000 ? text.slice(0, 200_000) : text;
  const reads = /^(?:md|markdown|html|htm|svg)$/u.test(extension);
  const tokens = useMemo(
    () =>
      extension === "txt" || (reads && !asSource)
        ? undefined
        : tokenizeCode(shown.slice(0, 60_000), extension),
    [asSource, extension, reads, shown],
  );
  return (
    <div className="file-preview__text">
      {reads ? (
        <div className="file-preview__switch" role="group" aria-label="View">
          <button
            aria-pressed={!asSource}
            onClick={() => setAsSource(false)}
            type="button"
          >
            Preview
          </button>
          <button
            aria-pressed={asSource}
            onClick={() => setAsSource(true)}
            type="button"
          >
            Source
          </button>
        </div>
      ) : null}
      {tokens ? (
        <pre className="file-preview__code">
          <code>
            {tokens.map((token, index) => (
              <span className={`syn-${token.type}`} key={index}>
                {token.value}
              </span>
            ))}
            {shown.slice(60_000)}
          </code>
        </pre>
      ) : /^(?:html|htm|svg)$/u.test(extension) ? (
        <iframe
          className="file-preview__page"
          sandbox=""
          srcDoc={shown}
          title="Page preview"
        />
      ) : extension === "txt" ? (
        <pre className="file-preview__plain">{shown}</pre>
      ) : (
        <article className="file-preview__paper">
          <MarkdownContent content={shown} />
        </article>
      )}
      {shown.length < text.length ? (
        <p className="file-preview__note">
          This is the first part of a long file. Open it to read the rest.
        </p>
      ) : null}
    </div>
  );
}

export function ArtifactPreviewDrawer({
  artifact,
  onClose,
  onOpenExternal,
  onRevise,
  onSaveAs,
}: ArtifactPreviewDrawerProps) {
  const [zoom, setZoom] = useState(1);
  const [current, setCurrent] = useState(1);
  const [fetchedPages, setFetchedPages] = useState<
    readonly ArtifactPreviewPageV1[]
  >([]);
  const [workbook, setWorkbook] = useState<WorkbookPreviewView>();
  const [loading, setLoading] = useState(false);
  const pageRefs = useRef<Record<number, HTMLElement | null>>({});
  const bodyRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  const fileName = artifact
    ? formatArtifactDisplayFilename(artifact.fileName)
    : "";
  const extension = extensionOf(fileName);
  const isImage =
    artifact?.kind === "image" || /^(?:png|jpe?g|webp|gif)$/u.test(extension);

  const pages = useMemo<readonly ArtifactPreviewPageV1[]>(() => {
    const provided = (artifact?.previewPages ?? []).filter((entry) =>
      isSafeImagePreviewUrl(entry.dataUrl),
    );
    if (!isImage && provided.length > 0) return provided;
    if (!isImage && fetchedPages.length > 0) return fetchedPages;
    return isSafeImagePreviewUrl(artifact?.dataUrl)
      ? [{ dataUrl: artifact.dataUrl, page: 1 }]
      : provided;
  }, [artifact?.dataUrl, artifact?.previewPages, fetchedPages, isImage]);

  const artifactId = artifact?.id;
  useEffect(() => {
    setZoom(1);
    setCurrent(1);
    setFetchedPages([]);
    setWorkbook(undefined);
    if (!artifactId) return undefined;
    let cancelled = false;
    setLoading(true);
    void Promise.all([
      isImage ? [] : fetchArtifactPreviewPages(artifactId),
      isTable(extension) ? fetchArtifactWorkbook(artifactId) : undefined,
    ]).then(([loaded, view]) => {
      if (cancelled) return;
      setFetchedPages(loaded);
      setWorkbook(view);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [artifactId, extension, isImage]);

  const initialPage = artifact?.initialPage;
  useEffect(() => {
    if (!initialPage || pages.length === 0) return;
    setCurrent(initialPage);
    pageRefs.current[initialPage]?.scrollIntoView({ block: "start" });
  }, [artifactId, initialPage, pages.length]);

  useEffect(() => {
    if (!artifactId) return undefined;
    const before = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      before?.focus?.();
    };
    // The caller passes a new onClose each time it draws.
  }, [artifactId]);

  if (!artifact) return null;

  const badge = formatBadge(extension, artifact.kind);
  const unit =
    extension === "pptx" ? "Slide" : extension === "xlsx" ? "Sheet" : "Page";
  const openLabel =
    extension === "pdf"
      ? SYSTEM_OPEN_LABEL
      : officeOpenAppLabel(fileName, artifact.kind);
  const step = (by: 1 | -1) =>
    setZoom((now) => {
      const at = ZOOM_STEPS.findIndex((size) => size >= now - 0.001);
      return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, at + by))]!;
    });
  const go = (page: number) => {
    setCurrent(page);
    pageRefs.current[page]?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  };
  const text = artifact.previewText?.trim() ? artifact.previewText : undefined;
  const showsPages = !workbook && pages.length > 0;
  const canZoom = Boolean(workbook) || showsPages;
  const several = showsPages && !isImage && pages.length > 1;

  return (
    <div
      aria-label={`Preview ${fileName}`}
      aria-modal="true"
      className="file-preview"
      role="dialog"
    >
      <div
        aria-hidden="true"
        className="file-preview__veil"
        onClick={onClose}
      />
      <aside
        aria-label={fileName}
        className="file-preview__panel"
        ref={panelRef}
        tabIndex={-1}
      >
        <header className="file-preview__head">
          <div className="file-preview__name">
            <span className="file-preview__badge" data-format={extension}>
              {badge}
            </span>
            <h2 title={artifact.downloadPath ?? fileName}>{fileName}</h2>
          </div>
          <div className="file-preview__actions">
            {onRevise && !isImage ? (
              <button
                className="secondary-button"
                onClick={() => onRevise()}
                type="button"
              >
                Revise in chat
              </button>
            ) : null}
            {onOpenExternal && !isImage ? (
              <button
                className="secondary-button"
                onClick={() => onOpenExternal(artifact)}
                type="button"
              >
                {openLabel}
              </button>
            ) : null}
            {onSaveAs ? (
              <button
                aria-label={`Download ${fileName}`}
                className="primary-button"
                onClick={() => onSaveAs(artifact)}
                type="button"
              >
                Download
              </button>
            ) : null}
            <button
              aria-label="Close preview"
              className="file-preview__close"
              onClick={onClose}
              type="button"
            >
              ×
            </button>
          </div>
        </header>

        {canZoom ? (
          <div className="file-preview__tools">
            {several ? (
              <div className="file-preview__steps">
                <button
                  aria-label={`Previous ${unit.toLowerCase()}`}
                  disabled={current <= 1}
                  onClick={() => go(current - 1)}
                  type="button"
                >
                  ‹
                </button>
                <span>
                  {unit} {current} of {pages.length}
                </span>
                <button
                  aria-label={`Next ${unit.toLowerCase()}`}
                  disabled={current >= pages.length}
                  onClick={() => go(current + 1)}
                  type="button"
                >
                  ›
                </button>
              </div>
            ) : (
              <span />
            )}
            <div className="file-preview__steps">
              <button
                aria-label="Zoom out"
                disabled={zoom <= ZOOM_STEPS[0]}
                onClick={() => step(-1)}
                type="button"
              >
                −
              </button>
              <button
                aria-label="Reset zoom"
                className="file-preview__zoom"
                onClick={() => setZoom(1)}
                type="button"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                aria-label="Zoom in"
                disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!}
                onClick={() => step(1)}
                type="button"
              >
                +
              </button>
            </div>
          </div>
        ) : null}

        {workbook ? (
          <SheetViewer
            initialSheet={Math.max(0, (initialPage ?? 1) - 1)}
            view={workbook}
            zoom={zoom}
          />
        ) : (
          <div
            className="file-preview__body"
            onScroll={() => {
              const top = bodyRef.current?.getBoundingClientRect().top ?? 0;
              const seen = pages.findLast(
                (entry) =>
                  (pageRefs.current[entry.page]?.getBoundingClientRect().top ??
                    Infinity) <
                  top + 160,
              );
              if (seen) setCurrent(seen.page);
            }}
            ref={bodyRef}
          >
            {showsPages ? (
              <div
                className="file-preview__pages"
                data-testid="artifact-preview-gallery"
                style={{
                  width: `calc(min(100%, ${unit === "Page" && !isImage ? "860px" : "100%"}) * ${zoom})`,
                }}
              >
                {pages.map((entry) => (
                  <figure
                    key={entry.page}
                    ref={(element) => {
                      pageRefs.current[entry.page] = element;
                    }}
                  >
                    <img
                      alt={
                        isImage
                          ? fileName
                          : `${unit} ${entry.page} of ${fileName}`
                      }
                      data-zoomed={zoom > 1}
                      onClick={() => setZoom((now) => (now > 1 ? 1 : 2))}
                      src={entry.dataUrl}
                      title={zoom > 1 ? "Click to fit" : "Click to zoom in"}
                    />
                    {onRevise && !isImage ? (
                      <figcaption>
                        <span>
                          {unit} {entry.page}
                        </span>
                        <button
                          className="text-button"
                          onClick={() => onRevise(`${unit} ${entry.page}`)}
                          type="button"
                        >
                          Revise {unit.toLowerCase()} {entry.page}
                        </button>
                      </figcaption>
                    ) : null}
                  </figure>
                ))}
              </div>
            ) : text ? (
              <TextFilePreview extension={extension} text={text} />
            ) : loading ? (
              <p className="file-preview__note" role="status">
                Loading the preview…
              </p>
            ) : (
              <p className="file-preview__note">
                There is no preview for this file on this computer. Use Download
                or {openLabel} to see it.
              </p>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
