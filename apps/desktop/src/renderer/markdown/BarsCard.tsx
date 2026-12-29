import { memo } from "react";
import type { ReactNode } from "react";

type BarTone = "accent" | "green" | "amber" | "red" | "muted";

interface BarsCardItem {
  readonly label: string;
  readonly ratio: number;
  readonly tone?: BarTone;
  readonly value: string;
}

interface BarsCardData {
  readonly caption?: string;
  readonly items: readonly BarsCardItem[];
  readonly title?: string;
}

function parseBarsCardData(raw: string): BarsCardData | null {
  try {
    const parsed = JSON.parse(raw.trim()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj["items"]) || obj["items"].length === 0) return null;
    const items: BarsCardItem[] = [];
    for (const entry of obj["items"].slice(0, 8)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      if (
        typeof item["label"] !== "string" ||
        !item["label"].trim() ||
        typeof item["value"] !== "string" ||
        !item["value"].trim() ||
        typeof item["ratio"] !== "number" ||
        !Number.isFinite(item["ratio"])
      ) {
        continue;
      }
      const tone: BarTone | undefined =
        item["tone"] === "accent" ||
        item["tone"] === "green" ||
        item["tone"] === "amber" ||
        item["tone"] === "red" ||
        item["tone"] === "muted"
          ? item["tone"]
          : undefined;
      items.push({
        label: item["label"].trim(),
        ratio: Math.max(0.05, Math.min(1, item["ratio"])),
        ...(tone ? { tone } : {}),
        value: item["value"].trim(),
      });
    }
    if (items.length === 0) return null;
    return {
      ...(typeof obj["caption"] === "string" && obj["caption"].trim()
        ? { caption: obj["caption"].trim() }
        : {}),
      items,
      ...(typeof obj["title"] === "string" && obj["title"].trim()
        ? { title: obj["title"].trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export const BarsCard = memo(function BarsCard({
  closed,
  code,
  fallback,
}: {
  readonly closed: boolean;
  readonly code: string;
  readonly fallback: ReactNode;
}) {
  if (!closed) {
    return (
      <div className="rich-card-loading" role="status">
        Loading comparison…
      </div>
    );
  }
  const data = parseBarsCardData(code);
  if (!data) return <>{fallback}</>;

  return (
    <section
      aria-label={data.title ?? "Comparison summary"}
      className="bars-card"
    >
      {data.title && <h3 className="bars-card__title">{data.title}</h3>}
      <div className="bars-card__rows" role="list">
        {data.items.map((item) => (
          <div
            className="bars-card__row"
            key={`${item.label}-${item.value}`}
            role="listitem"
          >
            <span className="bars-card__label">{item.label}</span>
            <div className="bars-card__track" aria-hidden="true">
              <div
                className={`bars-card__fill bars-card__fill--${item.tone ?? "accent"}`}
                style={{ width: `${Math.round(item.ratio * 100)}%` }}
              />
            </div>
            <span className="bars-card__value">{item.value}</span>
          </div>
        ))}
      </div>
      {data.caption && <p className="bars-card__caption">{data.caption}</p>}
    </section>
  );
});
