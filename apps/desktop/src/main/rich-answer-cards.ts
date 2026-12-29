import type { WeatherCardPayloadV1 } from "./weather-tools.js";

export interface GalleryImageItemV1 {
  readonly alt: string;
  readonly attribution?: string;
  readonly dataUrl?: string;
  readonly sourceTitle?: string;
  readonly sourceUrl?: string;
  readonly url: string;
}

export interface GalleryCardPayloadV1 {
  readonly images: readonly GalleryImageItemV1[];
  readonly schemaVersion: 1;
  readonly title?: string;
}

export type BarToneV1 = "accent" | "green" | "amber" | "red" | "muted";

export interface BarsCardItemV1 {
  readonly label: string;
  readonly ratio: number;
  readonly tone?: BarToneV1;
  readonly value: string;
}

export interface BarsCardPayloadV1 {
  readonly caption?: string;
  readonly items: readonly BarsCardItemV1[];
  readonly schemaVersion: 1;
  readonly title?: string;
}

export function validateBarsCardPayload(
  raw: unknown,
): BarsCardPayloadV1 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj["items"]) || obj["items"].length === 0) return null;
  const items: BarsCardItemV1[] = [];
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
    const tone: BarToneV1 | undefined =
      item["tone"] === "accent" ||
      item["tone"] === "green" ||
      item["tone"] === "amber" ||
      item["tone"] === "red" ||
      item["tone"] === "muted"
        ? item["tone"]
        : undefined;
    items.push({
      label: item["label"].trim().slice(0, 60),
      ratio: Math.max(0.05, Math.min(1, item["ratio"])),
      ...(tone ? { tone } : {}),
      value: item["value"].trim().slice(0, 40),
    });
  }
  if (items.length === 0) return null;
  return {
    ...(typeof obj["caption"] === "string" && obj["caption"].trim()
      ? { caption: obj["caption"].trim().slice(0, 200) }
      : {}),
    items,
    schemaVersion: 1,
    ...(typeof obj["title"] === "string" && obj["title"].trim()
      ? { title: obj["title"].trim().slice(0, 120) }
      : {}),
  };
}

export type ValidatedRichCardV1 =
  | {
      readonly blockText: string;
      readonly dedupeKey: string;
      readonly kind: "teyrin-weather";
      readonly payload: WeatherCardPayloadV1;
    }
  | {
      readonly blockText: string;
      readonly dedupeKey: string;
      readonly kind: "teyrin-gallery";
      readonly payload: GalleryCardPayloadV1;
    };

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2_048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

const ALLOWED_GALLERY_IMAGE_HOSTS = new Set([
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
]);
const SAFE_INLINE_IMAGE_DATA_URL_RE =
  /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/u;
const MAX_INLINE_DATA_URL_CHARS = 360_000;

export function isAllowedGalleryImageUrl(value: unknown): value is string {
  if (!isSafeHttpsUrl(value)) return false;
  try {
    const parsed = new URL(value.trim());
    return (
      parsed.protocol === "https:" &&
      ALLOWED_GALLERY_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function isSafeInlineImageDataUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_INLINE_DATA_URL_CHARS &&
    SAFE_INLINE_IMAGE_DATA_URL_RE.test(value)
  );
}

export function validateWeatherCardPayload(
  raw: unknown,
): WeatherCardPayloadV1 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj["location"] !== "string" ||
    !obj["location"].trim() ||
    typeof obj["dateLabel"] !== "string" ||
    !obj["dateLabel"].trim() ||
    typeof obj["tempRangeC"] !== "string" ||
    !obj["tempRangeC"].trim() ||
    typeof obj["summary"] !== "string" ||
    !obj["summary"].trim() ||
    !Array.isArray(obj["hourly"]) ||
    obj["hourly"].length === 0
  ) {
    return null;
  }
  const hourly: WeatherCardPayloadV1["hourly"][number][] = [];
  for (const entry of obj["hourly"].slice(0, 8)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return null;
    }
    const slot = entry as Record<string, unknown>;
    if (
      typeof slot["time"] !== "string" ||
      typeof slot["tempC"] !== "number" ||
      !Number.isFinite(slot["tempC"]) ||
      typeof slot["rainPct"] !== "number" ||
      !Number.isFinite(slot["rainPct"])
    ) {
      return null;
    }
    const icon =
      slot["icon"] === "sun" ||
      slot["icon"] === "partly_cloudy" ||
      slot["icon"] === "cloud" ||
      slot["icon"] === "rain" ||
      slot["icon"] === "storm" ||
      slot["icon"] === "snow" ||
      slot["icon"] === "fog"
        ? slot["icon"]
        : "partly_cloudy";
    hourly.push({
      icon,
      rainPct: Math.max(0, Math.min(100, Math.round(slot["rainPct"]))),
      tempC: Math.round(slot["tempC"]),
      time: slot["time"],
      ...(typeof slot["windKmh"] === "number" &&
      Number.isFinite(slot["windKmh"])
        ? { windKmh: Math.max(0, Math.round(slot["windKmh"])) }
        : {}),
    });
  }
  return {
    ...(typeof obj["bestWindow"] === "string" && obj["bestWindow"].trim()
      ? { bestWindow: obj["bestWindow"].trim() }
      : {}),
    dateLabel: obj["dateLabel"].trim(),
    hourly,
    location: obj["location"].trim(),
    schemaVersion: 1,
    summary: obj["summary"].trim(),
    tempRangeC: obj["tempRangeC"].trim(),
    windSummary:
      typeof obj["windSummary"] === "string" ? obj["windSummary"].trim() : "",
  };
}

export function validateGalleryCardPayload(
  raw: unknown,
): GalleryCardPayloadV1 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj["images"]) || obj["images"].length === 0) return null;
  const images: GalleryImageItemV1[] = [];
  const seenUrls = new Set<string>();
  for (const entry of obj["images"]) {
    if (images.length >= 6) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (!isAllowedGalleryImageUrl(item["url"])) continue;
    const url = item["url"].trim();
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    const alt =
      typeof item["alt"] === "string" && item["alt"].trim()
        ? item["alt"].trim().slice(0, 160)
        : "Photo";
    images.push({
      alt,
      ...(typeof item["attribution"] === "string" && item["attribution"].trim()
        ? { attribution: item["attribution"].trim().slice(0, 120) }
        : {}),
      ...(isSafeInlineImageDataUrl(item["dataUrl"])
        ? { dataUrl: item["dataUrl"] }
        : {}),
      ...(typeof item["sourceTitle"] === "string" && item["sourceTitle"].trim()
        ? { sourceTitle: item["sourceTitle"].trim().slice(0, 120) }
        : {}),
      ...(isSafeHttpsUrl(item["sourceUrl"])
        ? { sourceUrl: item["sourceUrl"].trim() }
        : {}),
      url,
    });
  }
  if (images.length === 0) return null;
  return {
    images,
    schemaVersion: 1,
    ...(typeof obj["title"] === "string" && obj["title"].trim()
      ? { title: obj["title"].trim().slice(0, 120) }
      : {}),
  };
}

export function formatRichCardBlock(card: ValidatedRichCardV1): string {
  return `\`\`\`${card.kind}\n${JSON.stringify(card.payload)}\n\`\`\``;
}

const FENCED_RICH_BLOCK_RE =
  /```(teyrin-weather|teyrin-gallery)\s*\n([\s\S]*?)```/gu;

export function extractValidatedRichCardsFromToolOutput(
  text: string,
): readonly ValidatedRichCardV1[] {
  const results: ValidatedRichCardV1[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(FENCED_RICH_BLOCK_RE)) {
    const kind = match[1];
    const body = match[2]?.trim() ?? "";
    if (!body) continue;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (kind === "teyrin-weather") {
        const payload = validateWeatherCardPayload(parsed);
        if (!payload) continue;
        const dedupeKey = `weather:${payload.location.toLowerCase()}:${payload.dateLabel.toLowerCase()}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        results.push({
          blockText: `\`\`\`teyrin-weather\n${JSON.stringify(payload)}\n\`\`\``,
          dedupeKey,
          kind: "teyrin-weather",
          payload,
        });
      } else if (kind === "teyrin-gallery") {
        const payload = validateGalleryCardPayload(parsed);
        if (!payload) continue;
        const dedupeKey = `gallery:${(payload.title ?? payload.images[0]!.url).toLowerCase()}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        results.push({
          blockText: `\`\`\`teyrin-gallery\n${JSON.stringify(payload)}\n\`\`\``,
          dedupeKey,
          kind: "teyrin-gallery",
          payload,
        });
      }
    } catch {
      // Ignore malformed JSON.
    }
  }
  return results;
}

/**
 * Ensures validated rich cards from trusted tool results appear reliably in
 * the final reply even if the model omitted them or mangled the JSON, while
 * never duplicating already-valid cards of the same kind.
 */
export function mergeValidatedRichCardsIntoReply(
  replyText: string,
  validatedCards: readonly ValidatedRichCardV1[],
): string {
  const trimmed = replyText.trim();
  if (!trimmed) return replyText;
  const hasRichFence = /```(?:teyrin-weather|teyrin-gallery)\b/u.test(
    replyText,
  );
  if (validatedCards.length === 0 && !hasRichFence) return replyText;

  const validKindsAlreadyPresent = new Set<ValidatedRichCardV1["kind"]>();

  // Replace any malformed rich-card fences with empty string so valid trusted
  // cards take their place cleanly. NEVER keep an AI-authored `teyrin-gallery`
  // block — a gallery may appear ONLY when Teyrin's own validated place lookup
  // produced it (preventing prompt-injected image exfiltration on phones).
  let cleaned = replyText.replace(
    FENCED_RICH_BLOCK_RE,
    (fullMatch, kind: string, body: string) => {
      try {
        const parsed = JSON.parse(body.trim()) as unknown;
        if (kind === "teyrin-weather") {
          const valid = validateWeatherCardPayload(parsed);
          if (valid) {
            if (validKindsAlreadyPresent.has("teyrin-weather")) {
              return "";
            }
            validKindsAlreadyPresent.add("teyrin-weather");
            const authoritative = validatedCards.find(
              (c) => c.kind === "teyrin-weather",
            );
            return authoritative ? authoritative.blockText : fullMatch;
          }
          return "";
        }
        if (kind === "teyrin-gallery") {
          const authoritative = validatedCards.find(
            (c) => c.kind === "teyrin-gallery",
          );
          if (!authoritative) {
            // Untrusted model-authored gallery -> always strip.
            return "";
          }
          if (validKindsAlreadyPresent.has("teyrin-gallery")) {
            return "";
          }
          validKindsAlreadyPresent.add("teyrin-gallery");
          return authoritative.blockText;
        }
      } catch {
        return "";
      }
      return fullMatch;
    },
  );

  // Strip ONLY a genuinely unclosed trailing rich-card fence (one that has no
  // closing ``` anywhere after its opening marker), preserving all closed
  // cards and any prose that follows them.
  cleaned = cleaned.replace(
    /```(?:teyrin-weather|teyrin-gallery|teyrin-bars)(?:(?!```)[\s\S])*$/u,
    "",
  );

  // Gallery first, then weather (matching a clean top-of-answer visual rhythm).
  const missingCards = validatedCards
    .filter((card) => !validKindsAlreadyPresent.has(card.kind))
    .sort((a, b) => {
      if (a.kind === b.kind) return 0;
      return a.kind === "teyrin-gallery" ? -1 : 1;
    });

  if (missingCards.length === 0) {
    return cleaned.replace(/\n{3,}/gu, "\n\n").trim();
  }

  const cardBlock = missingCards.map((c) => c.blockText).join("\n\n");
  const normalized = cleaned.replace(/\n{3,}/gu, "\n\n").trim();

  // Insert right after the opening verdict paragraph (before the first heading
  // or second block) so the visuals sit naturally near the top of the reply.
  const firstBreak = normalized.indexOf("\n\n");
  if (firstBreak > 0 && firstBreak < 600) {
    const lead = normalized.slice(0, firstBreak);
    const rest = normalized.slice(firstBreak + 2);
    return `${lead}\n\n${cardBlock}\n\n${rest}`.trim();
  }
  return `${normalized}\n\n${cardBlock}`.trim();
}
