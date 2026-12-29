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
  const shown = visible.slice(0, 4);
  const gridClass =
    shown.length === 1
      ? "gallery-card__grid gallery-card__grid--single"
      : shown.length === 2
        ? "gallery-card__grid gallery-card__grid--pair"
        : "gallery-card__grid";

  return (
    <section
      aria-label={data.title ? `Photos of ${data.title}` : "Photo gallery"}
      className="gallery-card"
    >
      <div className={gridClass} role="list">
        {shown.map((img) => (
          <div className="gallery-card__tile" key={img.url} role="listitem">
            {img.sourceUrl ? (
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
                  onError={() =>
                    setFailedUrls((prev) => new Set([...prev, img.url]))
                  }
                  referrerPolicy="no-referrer"
                  src={img.dataUrl ?? img.url}
                />
              </a>
            ) : (
              <img
                alt={img.alt}
                className="gallery-card__img"
                loading="lazy"
                onError={() =>
                  setFailedUrls((prev) => new Set([...prev, img.url]))
                }
                referrerPolicy="no-referrer"
                src={img.dataUrl ?? img.url}
              />
            )}
          </div>
        ))}
      </div>
      {(data.title || shown[0]?.attribution) && (
        <div className="gallery-card__footer">
          {data.title && (
            <span className="gallery-card__title">{data.title}</span>
          )}
          {shown[0]?.attribution && (
            <span className="gallery-card__attribution">
              {shown[0].attribution}
            </span>
          )}
        </div>
      )}
    </section>
  );
});
