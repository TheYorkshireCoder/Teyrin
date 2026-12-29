import { memo, useState } from "react";
import type { ReactNode } from "react";

interface GalleryImageItem {
  readonly alt: string;
  readonly attribution?: string;
  readonly dataUrl?: string;
  readonly sourceTitle?: string;
  readonly sourceUrl?: string;
  readonly url: string;
}

interface GalleryCardData {
  readonly images: readonly GalleryImageItem[];
  readonly title?: string;
}

const ALLOWED_GALLERY_IMAGE_HOSTS = new Set([
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
]);
const SAFE_DATA_IMAGE_URL_RE =
  /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/u;

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function isAllowedWikimediaUrl(value: unknown): value is string {
  if (!isSafeHttpsUrl(value)) return false;
  try {
    const parsed = new URL(value.trim());
    return ALLOWED_GALLERY_IMAGE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isSafeInlineDataUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 360_000 &&
    SAFE_DATA_IMAGE_URL_RE.test(value)
  );
}

function parseGalleryCardData(raw: string): GalleryCardData | null {
  try {
    const parsed = JSON.parse(raw.trim()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj["images"]) || obj["images"].length === 0) {
      return null;
    }
    const images: GalleryImageItem[] = [];
    for (const entry of obj["images"].slice(0, 6)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      if (!isAllowedWikimediaUrl(item["url"])) continue;
      const safeDataUrl = isSafeInlineDataUrl(item["dataUrl"])
        ? item["dataUrl"]
        : undefined;
      images.push({
        alt:
          typeof item["alt"] === "string" && item["alt"].trim()
            ? item["alt"].trim()
            : "Photo",
        ...(typeof item["attribution"] === "string" &&
        item["attribution"].trim()
          ? { attribution: item["attribution"].trim() }
          : {}),
        ...(safeDataUrl ? { dataUrl: safeDataUrl } : {}),
        ...(typeof item["sourceTitle"] === "string" &&
        item["sourceTitle"].trim()
          ? { sourceTitle: item["sourceTitle"].trim() }
          : {}),
        ...(isSafeHttpsUrl(item["sourceUrl"])
          ? { sourceUrl: item["sourceUrl"].trim() }
          : {}),
        url: item["url"].trim(),
      });
    }
    if (images.length === 0) return null;
    return {
      images,
      ...(typeof obj["title"] === "string" && obj["title"].trim()
        ? { title: obj["title"].trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export const GalleryCard = memo(function GalleryCard({
  closed,
  code,
  fallback,
  onOpenLink,
}: {
  readonly closed: boolean;
  readonly code: string;
  readonly fallback: ReactNode;
  readonly onOpenLink?: (url: string) => void;
}) {
  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [expanded, setExpanded] = useState(false);

  if (!closed) {
    return (
      <div className="rich-card-loading" role="status">
        Loading photos…
      </div>
    );
  }
  const data = parseGalleryCardData(code);
  if (!data) return <>{fallback}</>;
  const visible = data.images.filter((img) => !failedUrls.has(img.url));
  if (visible.length === 0) return null;

  const primary = visible.slice(0, 3);
  const extraImages = visible.slice(3);
  const overflowCount = extraImages.length;
  const isBento = primary.length === 3;
  const showOverflowOverlay = isBento && overflowCount > 0 && !expanded;

  const gridClass =
    primary.length === 1
      ? "gallery-card__grid gallery-card__grid--single"
      : primary.length === 2
        ? "gallery-card__grid gallery-card__grid--pair"
        : "gallery-card__grid gallery-card__grid--bento";

  const layoutKind =
    primary.length === 1 ? "single" : primary.length === 2 ? "pair" : "bento";

  const handleImageError = (url: string) => {
    setFailedUrls((prev) => new Set([...prev, url]));
  };

  const renderTileMedia = (img: GalleryImageItem) =>
    img.sourceUrl ? (
      <a
        className="gallery-card__link"
        href={img.sourceUrl}
        onClick={(event) => {
          if (onOpenLink) {
            event.preventDefault();
            onOpenLink(img.sourceUrl!);
          }
        }}
        rel="noopener noreferrer"
        target="_blank"
        title={img.sourceTitle ?? img.alt}
      >
        <img
          alt={img.alt}
          className="gallery-card__img"
          loading="lazy"
          onError={() => handleImageError(img.url)}
          referrerPolicy="no-referrer"
          src={img.dataUrl ?? img.url}
        />
      </a>
    ) : (
      <img
        alt={img.alt}
        className="gallery-card__img"
        loading="lazy"
        onError={() => handleImageError(img.url)}
        referrerPolicy="no-referrer"
        src={img.dataUrl ?? img.url}
      />
    );

  return (
    <section
      aria-label={data.title ? `Photos of ${data.title}` : "Photo gallery"}
      className="gallery-card"
      data-gallery-layout={layoutKind}
      data-gallery-total={visible.length}
    >
      <div className={gridClass} role="list">
        {primary.map((img, index) => {
          const isHero = isBento && index === 0;
          const isOverflowTile = showOverflowOverlay && index === 2;
          const tileClass = isHero
            ? "gallery-card__tile gallery-card__tile--hero"
            : isBento
              ? "gallery-card__tile gallery-card__tile--stack"
              : "gallery-card__tile";
          return (
            <div className={tileClass} key={img.url} role="listitem">
              {isOverflowTile ? (
                <button
                  aria-label={`Show ${overflowCount} more photo${overflowCount === 1 ? "" : "s"}`}
                  className="gallery-card__more-btn"
                  data-testid="gallery-overflow-btn"
                  onClick={() => setExpanded(true)}
                  type="button"
                >
                  <img
                    alt={img.alt}
                    className="gallery-card__img"
                    loading="lazy"
                    onError={() => handleImageError(img.url)}
                    referrerPolicy="no-referrer"
                    src={img.dataUrl ?? img.url}
                  />
                  <span aria-hidden="true" className="gallery-card__overflow">
                    <span
                      className="gallery-card__overflow-badge"
                      data-testid="gallery-overflow-badge"
                    >
                      +{overflowCount}
                    </span>
                  </span>
                </button>
              ) : (
                renderTileMedia(img)
              )}
            </div>
          );
        })}
      </div>
      {expanded && extraImages.length > 0 && (
        <div
          className={
            extraImages.length === 1
              ? "gallery-card__extra-grid gallery-card__extra-grid--single"
              : extraImages.length === 2
                ? "gallery-card__extra-grid gallery-card__extra-grid--pair"
                : "gallery-card__extra-grid"
          }
          data-testid="gallery-extra-grid"
          role="list"
        >
          {extraImages.map((img) => (
            <div
              className="gallery-card__tile gallery-card__tile--extra"
              key={img.url}
              role="listitem"
            >
              {renderTileMedia(img)}
            </div>
          ))}
        </div>
      )}
      {(data.title ||
        primary[0]?.attribution ||
        (expanded && overflowCount > 0)) && (
        <div className="gallery-card__footer">
          <div className="gallery-card__meta">
            {data.title && (
              <span className="gallery-card__title">{data.title}</span>
            )}
            {primary[0]?.attribution && (
              <span className="gallery-card__attribution">
                {primary[0].attribution}
              </span>
            )}
          </div>
          {expanded && overflowCount > 0 && (
            <button
              className="gallery-card__collapse-btn"
              data-testid="gallery-collapse-btn"
              onClick={() => setExpanded(false)}
              type="button"
            >
              Show fewer
            </button>
          )}
        </div>
      )}
    </section>
  );
});
