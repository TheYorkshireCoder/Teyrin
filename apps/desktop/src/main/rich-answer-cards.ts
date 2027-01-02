import type { ModelRequest } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import { answerCardsAsTextV1 } from "./answer-cards.js";
import {
  normalizeWeatherCardSummaryForRainPct,
  normalizeWeatherIconForRainPct,
  type WeatherCardPayloadV1,
} from "./weather-tools.js";

export interface GalleryImageItemV1 {
  readonly alt: string;
  readonly attribution?: string;
  /**
   * @deprecated Never populated in gallery markdown. Retained only as an
   * optional compatibility field; `validateGalleryCardPayload` always strips
   * inline base64 data URLs.
   */
  readonly dataUrl?: string;
  readonly sourceTitle?: string;
  readonly sourceUrl?: string;
  readonly url: string;
}

export interface MapCardPlaceV1 {
  readonly description?: string;
  readonly imageUrl?: string;
  readonly lat: number;
  readonly lon: number;
  readonly name: string;
  readonly url?: string;
}

export interface MapCardPayloadV1 {
  readonly places: readonly MapCardPlaceV1[];
  readonly schemaVersion: 1;
  readonly title?: string;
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
    }
  | {
      readonly blockText: string;
      readonly dedupeKey: string;
      readonly kind: "teyrin-map";
      readonly payload: MapCardPayloadV1;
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
    const rawIcon =
      slot["icon"] === "sun" ||
      slot["icon"] === "partly_cloudy" ||
      slot["icon"] === "cloud" ||
      slot["icon"] === "rain" ||
      slot["icon"] === "storm" ||
      slot["icon"] === "snow" ||
      slot["icon"] === "fog"
        ? slot["icon"]
        : "partly_cloudy";
    const rainPct = Math.max(0, Math.min(100, Math.round(slot["rainPct"])));
    hourly.push({
      icon: normalizeWeatherIconForRainPct(rawIcon, rainPct),
      rainPct,
      tempC: Math.round(slot["tempC"]),
      time: slot["time"],
      ...(typeof slot["windKmh"] === "number" &&
      Number.isFinite(slot["windKmh"])
        ? { windKmh: Math.max(0, Math.round(slot["windKmh"])) }
        : {}),
    });
  }
  const maxHourlyRainPct = hourly.reduce(
    (max, slot) => Math.max(max, slot.rainPct),
    0,
  );
  return {
    ...(typeof obj["bestWindow"] === "string" && obj["bestWindow"].trim()
      ? { bestWindow: obj["bestWindow"].trim() }
      : {}),
    dateLabel: obj["dateLabel"].trim(),
    hourly,
    location: obj["location"].trim(),
    schemaVersion: 1,
    summary: normalizeWeatherCardSummaryForRainPct(
      obj["summary"].trim(),
      maxHourlyRainPct,
    ),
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

export function validateMapCardPayload(raw: unknown): MapCardPayloadV1 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj["places"])) return null;
  const places: MapCardPlaceV1[] = [];
  for (const entry of obj["places"].slice(0, 12)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const { lat, lon, name } = item;
    if (
      typeof name !== "string" ||
      !name.trim() ||
      typeof lat !== "number" ||
      typeof lon !== "number" ||
      !(Math.abs(lat) <= 85) ||
      !(Math.abs(lon) <= 180)
    ) {
      continue;
    }
    places.push({
      ...(typeof item["description"] === "string" && item["description"].trim()
        ? { description: item["description"].trim().slice(0, 160) }
        : {}),
      ...(isAllowedGalleryImageUrl(item["imageUrl"])
        ? { imageUrl: item["imageUrl"].trim() }
        : {}),
      lat,
      lon,
      name: name.trim().slice(0, 100),
      ...(isSafeHttpsUrl(item["url"]) ? { url: item["url"].trim() } : {}),
    });
  }
  if (places.length === 0) return null;
  return {
    places,
    schemaVersion: 1,
    ...(typeof obj["title"] === "string" && obj["title"].trim()
      ? { title: obj["title"].trim().slice(0, 120) }
      : {}),
  };
}

function tableCell(value: unknown): string {
  return typeof value === "string" || typeof value === "number"
    ? String(value).replace(/\s+/gu, " ").replace(/\|/gu, "\\|").trim()
    : "–";
}

/**
 * Phones cannot draw the chart, map and product cards yet, so they get the same facts
 * as an ordinary table and list instead of a block of code.
 */
export function phoneReadableAnswerV1(content: string): string {
  if (!/```teyrin-(?:cards|chart|map)\b/u.test(content)) return content;
  return answerCardsAsTextV1(content)
    .replace(
      /```teyrin-(chart|map)[^\n]*\n([\s\S]*?)(?:```|$)/gu,
      (_block, kind: string, body: string) => {
        let raw: unknown;
        try {
          raw = JSON.parse(body.trim());
        } catch {
          // Still being written, or not usable: leave it out.
          return "";
        }
        if (kind === "map") {
          const map = validateMapCardPayload(raw);
          if (!map) return "";
          return [
            ...(map.title ? [`**${map.title}**`, ""] : []),
            ...map.places.map((place, index) => {
              const name = place.url
                ? `[${place.name}](${place.url})`
                : place.name;
              return `${index + 1}. ${name}${place.description ? ` – ${place.description}` : ""}`;
            }),
          ].join("\n");
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
        const chart = raw as Record<string, unknown>;
        const labels = chart["labels"];
        const series = chart["series"];
        if (!Array.isArray(labels) || !Array.isArray(series)) return "";
        const columns = series.flatMap((entry) => {
          const item = entry as Record<string, unknown> | null;
          return item && Array.isArray(item["values"])
            ? [{ name: tableCell(item["name"]), values: item["values"] }]
            : [];
        });
        if (columns.length === 0) return "";
        const unit = tableCell(chart["unit"]);
        const title = tableCell(chart["title"]);
        return [
          ...(title === "–"
            ? []
            : [`**${title}**${unit === "–" ? "" : ` (${unit})`}`, ""]),
          `| | ${columns.map((column) => column.name).join(" | ")} |`,
          `| --- |${" ---: |".repeat(columns.length)}`,
          ...labels.map(
            (label, index) =>
              `| ${tableCell(label)} | ${columns.map((column) => tableCell(column.values[index])).join(" | ")} |`,
          ),
          ...(tableCell(chart["note"]) === "–"
            ? []
            : ["", tableCell(chart["note"])]),
        ].join("\n");
      },
    )
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Past this size only the words travel; a chart or a few cards are far smaller. */
const MAX_RICH_CONTENT_CHARS = 40_000;

/**
 * An answer as it leaves for a phone or another computer. `content` is always
 * readable words, so an older app shows something sensible. `richContent` is
 * there only when the answer holds a drawing, for the apps that can draw it.
 */
export function answerForOtherDevicesV1(content: string): {
  readonly content: string;
  readonly richContent?: string;
} {
  const words = phoneReadableAnswerV1(content);
  return words === content || content.length > MAX_RICH_CONTENT_CHARS
    ? { content: words }
    : { content: words, richContent: content };
}

/** The answer to keep from another device: drawn, if both versions agree. */
export function drawnAnswerV1(content: string, richContent: unknown): string {
  return typeof richContent === "string" &&
    richContent.length <= MAX_RICH_CONTENT_CHARS &&
    (phoneReadableAnswerV1(richContent) === content ||
      answerCardsAsTextV1(richContent) === content)
    ? richContent
    : content;
}

export function formatRichCardBlock(card: ValidatedRichCardV1): string {
  return `\`\`\`${card.kind}\n${JSON.stringify(card.payload)}\n\`\`\``;
}

const FENCED_RICH_BLOCK_RE =
  /```(teyrin-weather|teyrin-gallery|teyrin-map)\s*\n([\s\S]*?)```/gu;
const FENCED_GALLERY_BLOCK_RE = /```teyrin-gallery[^\S\n]*\r?\n([\s\S]*?)```/gu;
const UNCLOSED_GALLERY_BLOCK_RE =
  /```teyrin-gallery[^\S\n]*\r?\n(?:(?!```)[\s\S])*$/u;
const FAST_GALLERY_BLOCK_HINT_RE = /```teyrin-gallery\b/u;
const GALLERY_LEGACY_DATA_HINT_RE = /data:image|dataUrl|thumbDataUrl/iu;

/**
 * Surgical pure sanitizer that inspects ONLY ` ```teyrin-gallery ... ``` `
 * fenced blocks (stripping legacy `dataUrl`/`thumbDataUrl` properties and
 * dropping any non-HTTPS or disallowed `url` entries inside `images[]`).
 *
 * Every character outside ` ```teyrin-gallery ... ``` ` blocks (including CSS
 * `url(data:image/...)`, HTML `<img src="data:image/...">`, TypeScript code,
 * JSON snippets, and inline SVGs) is left 100% byte-for-byte unchanged.
 */
export function stripInlineDataImagesFromText(text: string): string {
  if (!text || !FAST_GALLERY_BLOCK_HINT_RE.test(text)) {
    return text;
  }

  let cleaned = text.replace(
    FENCED_GALLERY_BLOCK_RE,
    (fullMatch, body: string) => {
      try {
        const parsed = JSON.parse(body.trim()) as unknown;
        const validated = validateGalleryCardPayload(parsed);
        if (validated) {
          return `\`\`\`teyrin-gallery\n${JSON.stringify(validated)}\n\`\`\``;
        }
        return "";
      } catch {
        // Drop malformed/truncated legacy base64 gallery blocks, but leave
        // unrelated non-data-URI text untouched.
        return GALLERY_LEGACY_DATA_HINT_RE.test(body) ? "" : fullMatch;
      }
    },
  );

  // Also strip a truncated trailing legacy gallery block containing inline
  // base64/dataUrl fields while never touching anything outside gallery fences.
  cleaned = cleaned.replace(UNCLOSED_GALLERY_BLOCK_RE, (unclosedMatch) =>
    GALLERY_LEGACY_DATA_HINT_RE.test(unclosedMatch) ? "" : unclosedMatch,
  );

  return cleaned;
}

/** Alias for `stripInlineDataImagesFromText` for chat-history and sync callers. */
export const stripLegacyDataImageUrls = stripInlineDataImagesFromText;

/**
 * Surgically cleans legacy ` ```teyrin-gallery ` blocks inside `role === "assistant"`
 * text blocks in a `ModelRequest` without mutating the original object.
 *
 * NEVER touches `role === "user"`, `role === "system"`, `tool_result` blocks,
 * or structured vision `type: "image"` attachment blocks — so pasted code,
 * read files, CSS/HTML/TS/JSON snippets, and user prompts reach the AI 100%
 * byte-for-byte unchanged.
 */
export function sanitizeModelRequestInlineDataImages(
  request: ModelRequest,
): ModelRequest {
  let changed = false;
  const nextMessages = request.messages.map((message) => {
    if (message.role !== "assistant") return message;
    let messageChanged = false;
    const nextContent = message.content.map((block) => {
      if (block.type !== "text") return block;
      const sanitized = stripInlineDataImagesFromText(block.text);
      if (sanitized === block.text) return block;
      messageChanged = true;
      return { ...block, text: sanitized };
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content: nextContent };
  });
  return changed ? { ...request, messages: nextMessages } : request;
}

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
  const hasRichFence =
    /```(?:teyrin-weather|teyrin-gallery|teyrin-map)\b/u.test(replyText);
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
        if (kind === "teyrin-gallery" || kind === "teyrin-map") {
          const authoritative = validatedCards.find((c) => c.kind === kind);
          if (!authoritative) {
            // Untrusted model-authored gallery or map -> always strip.
            return "";
          }
          if (validKindsAlreadyPresent.has(kind)) {
            return "";
          }
          validKindsAlreadyPresent.add(kind);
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
    /```(?:teyrin-weather|teyrin-gallery|teyrin-map|teyrin-bars|teyrin-chart|teyrin-cards)(?:(?!```)[\s\S])*$/u,
    "",
  );

  // Gallery first, then weather (matching a clean top-of-answer visual rhythm).
  const missingCards = validatedCards
    .filter(
      (card) =>
        card.kind !== "teyrin-map" && !validKindsAlreadyPresent.has(card.kind),
    )
    .sort((a, b) => {
      if (a.kind === b.kind) return 0;
      return a.kind === "teyrin-gallery" ? -1 : 1;
    });

  // The map goes last: it arrives when the answer is finished, and must not
  // push along the words someone is already reading.
  const mapCard = validKindsAlreadyPresent.has("teyrin-map")
    ? undefined
    : validatedCards.find((card) => card.kind === "teyrin-map");
  const normalized = [
    cleaned.replace(/\n{3,}/gu, "\n\n").trim(),
    ...(mapCard ? [mapCard.blockText] : []),
  ].join("\n\n");
  if (missingCards.length === 0) return normalized;

  const cardBlock = missingCards.map((c) => c.blockText).join("\n\n");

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
