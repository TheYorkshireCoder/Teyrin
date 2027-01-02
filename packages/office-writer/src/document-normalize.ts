import type {
  DocumentBlockV1,
  DocumentBrandProfileV1,
  DocumentPaletteNameV1,
  DocumentTemplateV1,
} from "./plan.js";

export interface DocumentPaletteTokensV1 {
  readonly accent: string;
  readonly accentSoft: string;
  readonly body: string;
  readonly bodyFont: string;
  readonly headingFont: string;
  readonly muted: string;
  readonly navy: string;
  readonly rule: string;
  readonly tableHeader: string;
  readonly tableStripe: string;
}

export const DOCUMENT_PALETTES: Record<
  DocumentPaletteNameV1,
  DocumentPaletteTokensV1
> = {
  navy: {
    accent: "2B59C3",
    accentSoft: "EEF3FC",
    body: "1F2937",
    bodyFont: "Calibri",
    headingFont: "Calibri",
    muted: "6B7280",
    navy: "14213D",
    rule: "D5DAE1",
    tableHeader: "14213D",
    tableStripe: "F4F6FA",
  },
  slate: {
    accent: "2F5B8A",
    accentSoft: "EAF0F6",
    body: "1F2933",
    bodyFont: "Calibri",
    headingFont: "Calibri",
    muted: "5B6670",
    navy: "1E293B",
    rule: "CBD5E1",
    tableHeader: "1E293B",
    tableStripe: "F1F5F9",
  },
  forest: {
    accent: "1F6F54",
    accentSoft: "E6F2EC",
    body: "1E2E26",
    bodyFont: "Calibri",
    headingFont: "Calibri",
    muted: "4E6B5E",
    navy: "14362B",
    rule: "C4D7CD",
    tableHeader: "14362B",
    tableStripe: "F2F7F4",
  },
  warm: {
    accent: "B8502C",
    accentSoft: "F8ECE5",
    body: "332924",
    bodyFont: "Calibri",
    headingFont: "Calibri",
    muted: "75645B",
    navy: "3D231A",
    rule: "DFCBB9",
    tableHeader: "3D231A",
    tableStripe: "FAF5F0",
  },
  charcoal: {
    accent: "0F766E",
    accentSoft: "E6F4F3",
    body: "1F2937",
    bodyFont: "Calibri",
    headingFont: "Calibri",
    muted: "4B5563",
    navy: "111827",
    rule: "D1D5DB",
    tableHeader: "111827",
    tableStripe: "F3F4F6",
  },
  teal: {
    accent: "0F766E",
    accentSoft: "E6F4F0",
    body: "182825",
    bodyFont: "Calibri",
    headingFont: "Calibri",
    muted: "4E6963",
    navy: "0E2A33",
    rule: "CFE0DA",
    tableHeader: "0E2A33",
    tableStripe: "F2F8F6",
  },
};

const TEMPLATE_DEFAULT_PALETTES: Record<
  DocumentTemplateV1,
  DocumentPaletteNameV1
> = {
  client_presentation_brief: "slate",
  construction_report: "charcoal",
  decision_brief: "navy",
  executive_report: "navy",
  financial_report: "slate",
  meeting_minutes: "slate",
  project_status: "forest",
  proposal: "warm",
  research_report: "forest",
  technical_doc: "charcoal",
};

function parseRgbHex(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/u, "").trim();
  if (!/^[0-9a-fA-F]{6}$/u.test(clean)) return [0, 0, 0];
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseRgbHex(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG 2.1 contrast ratio between two 6-digit hex colours (1.0 to 21.0). */
export function contrastRatioHexV1(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

function toHexChannel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();
}

/** Adjusts a 6-digit hex colour toward dark ink or white until it meets the minimum WCAG contrast ratio. */
export function ensureReadableContrastHexV1(
  fgHex: string,
  bgHex = "FFFFFF",
  minRatio = 4.5,
): string {
  const cleanFg = fgHex.replace(/^#/u, "").trim().toUpperCase();
  if (!/^[0-9A-F]{6}$/u.test(cleanFg)) return "14213D";
  if (contrastRatioHexV1(cleanFg, bgHex) >= minRatio) return cleanFg;

  const [fr, fg, fb] = parseRgbHex(cleanFg);
  const bgLum = relativeLuminance(bgHex);
  const darken = bgLum >= 0.4;
  const target = darken ? [15, 23, 42] : [248, 250, 252];
  for (let step = 1; step <= 20; step += 1) {
    const t = step / 20;
    const candidate =
      toHexChannel(fr + (target[0]! - fr) * t) +
      toHexChannel(fg + (target[1]! - fg) * t) +
      toHexChannel(fb + (target[2]! - fb) * t);
    if (contrastRatioHexV1(candidate, bgHex) >= minRatio) {
      return candidate;
    }
  }
  return darken ? "0F172A" : "F8FAFC";
}

export function resolveDocumentPalette(
  template?: DocumentTemplateV1,
  explicitPalette?: DocumentPaletteNameV1,
  brandProfile?: DocumentBrandProfileV1,
): DocumentPaletteTokensV1 {
  const key =
    explicitPalette ??
    (template ? TEMPLATE_DEFAULT_PALETTES[template] : "navy");
  const base = DOCUMENT_PALETTES[key];
  if (!brandProfile) return base;
  const primary = brandProfile.primaryColor?.replace(/^#/u, "").toUpperCase();
  const accent = brandProfile.accentColor?.replace(/^#/u, "").toUpperCase();
  const surface = brandProfile.surfaceColor?.replace(/^#/u, "").toUpperCase();
  return {
    ...base,
    ...(accent ? { accent } : {}),
    ...(brandProfile.bodyFont ? { bodyFont: brandProfile.bodyFont } : {}),
    ...(brandProfile.headingFont
      ? { headingFont: brandProfile.headingFont }
      : {}),
    ...(primary ? { navy: primary, tableHeader: primary } : {}),
    ...(surface ? { accentSoft: surface, tableStripe: surface } : {}),
  };
}

const ASSISTANT_FILLER_RE =
  /^(?:would you like me to|let me know if you(?:'d| would) like|if you(?:'d| would) like,\s*i can|do you want me to|shall i (?:also |go ahead and )?(?:prepare|draft|create|send|generate)|feel free to ask if)\b/iu;

function normalizeTextForDup(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, "")
    .replace(/\s+/gu, " ");
}

/** Removes duplicate leading titles, consecutive duplicate headings/paragraphs, and conversational assistant prompts. */
export function normalizeDocumentBlocks(
  documentTitle: string,
  blocks: readonly DocumentBlockV1[],
): readonly DocumentBlockV1[] {
  const normTitle = normalizeTextForDup(documentTitle);
  const result: DocumentBlockV1[] = [];
  let lastHeadingNorm = "";
  const seenParagraphs = new Set<string>();

  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx]!;
    if (block.type === "heading") {
      const hNorm = normalizeTextForDup(block.text);
      // Drop leading H1 that merely echoes the document title
      if (result.length === 0 && block.level === 1 && hNorm === normTitle) {
        continue;
      }
      if (hNorm && hNorm === lastHeadingNorm) {
        continue;
      }
      lastHeadingNorm = hNorm;
      result.push(block);
      continue;
    }

    if (block.type === "paragraph") {
      const trimmed = block.text.trim();
      if (!trimmed) continue;
      if (ASSISTANT_FILLER_RE.test(trimmed)) {
        continue;
      }
      const pNorm = normalizeTextForDup(trimmed);
      // Drop exact repeated paragraphs (e.g. duplicated conclusion/summary blocks)
      if (pNorm.length > 24 && seenParagraphs.has(pNorm)) {
        continue;
      }
      if (pNorm.length > 24) seenParagraphs.add(pNorm);
      result.push(block);
      continue;
    }

    if (block.type === "appendix") {
      const cleanedInner = normalizeDocumentBlocks(block.title, block.blocks);
      if (cleanedInner.length > 0) {
        result.push({ ...block, blocks: cleanedInner });
      }
      continue;
    }

    result.push(block);
  }

  return result;
}
