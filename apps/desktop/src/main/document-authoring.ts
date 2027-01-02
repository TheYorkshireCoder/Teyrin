import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ChatRunArtifactLocatorV1,
  DataClassification,
  ImageContentBlock,
  JsonObject,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type {
  ExtractedUnit,
  XmlEditOperationV1,
} from "@teyrin/file-extraction" with { "resolution-mode": "import" };
import type * as OfficeWriterModule from "@teyrin/office-writer" with {
  "resolution-mode": "import",
};
import type { DocumentBlockV1 } from "@teyrin/office-writer" with {
  "resolution-mode": "import",
};

import { DocumentRequestError, highest } from "./chat-tools.js";
import type {
  DesktopArtifactViewV1,
  ExternalDocumentLifecycleV1,
  StoredArtifactPreviewV1,
  StructuredArtifactFormatV1,
} from "./document-runtime.js";
import type {
  HtmlPdfRendererV1,
  HtmlPngRendererV1,
} from "./html-pdf-renderer.js";
import type { PdfFormFillerV1, PdfTextV1 } from "./file-page-view.js";
import { CONTENT_CHECK_CUE } from "./document-content-check.js";
import { drawOfficePreview } from "./office-preview.js";
import {
  buildSafeLimaHostEnv,
  DEFAULT_LIMA_INSTANCE_NAME,
  LIMA_SANDBOX_USER,
  resolveLimactlPath,
} from "./lima-vm.js";
import { resolveMacOsBinary } from "./macos-path.js";

/*
 * What documents.create and documents.edit do in main: check the model's
 * plan or edits, build the Office or PDF file, have the isolated worker
 * render it when applicable, store it under the chat run's task, and return a
 * concise bounded summary (preview <= 450 chars) alongside up to 4 bounded
 * rendered PNG previews when available.
 * A source file is only ever read; every result is a new artifact.
 */

type OfficeFormat = "docx" | "pptx" | "xlsx";
export type StructuredDocumentKindV1 =
  | "csv"
  | "html"
  | "json"
  | "jsonl"
  | "markdown"
  | "mmd"
  | "svg"
  | "toml"
  | "tsv"
  | "txt"
  | "xml"
  | "xsd"
  | "yaml";
export type DocumentArtifactKindV1 =
  | "document"
  | "pdf"
  | "presentation"
  | "spreadsheet"
  | StructuredDocumentKindV1;

export const MAX_PREVIEW_IMAGES = 4;
/** The largest page picture shown to a model; bigger ones are left out. */
export const MAX_PREVIEW_IMAGE_BYTES = 1024 * 1024;
/** The largest page picture kept for the person to look at. */
const MAX_STORED_PREVIEW_BYTES = 4 * 1024 * 1024;
export const MAX_PREVIEW_TOTAL_BYTES = 3 * 1024 * 1024;
export const MAX_DOCUMENT_TOOL_PREVIEW_CHARS = 450;
const MAX_IMAGE_URL_LENGTH = 4_194_304;
const PROGRAMME_PART_CHARS = 12_000;
const PDF_CONVERSION_TIMEOUT_MS = 30_000;

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");

export const VISUAL_INSPECTION_CUE =
  "Rendered preview images are attached so you can visually verify layout, text clipping, tables, and charts and apply targeted fixes with documents.edit if anything looks cramped or misaligned.";

export const APPROXIMATE_PREVIEW_CUE =
  "Approximate preview images are attached from the extracted text and data (useful for checking content completeness, not exact Office page layout, tables, or charts).";

export interface DocumentStoreV1 {
  artifactLocatorsForTask(taskId: string): readonly ChatRunArtifactLocatorV1[];
  createOfficeArtifact(
    file: {
      readonly bytes: Uint8Array;
      readonly format: OfficeFormat;
      readonly title: string;
    },
    options: {
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly signal?: AbortSignal;
      readonly sourceHashes: readonly string[];
    },
  ): Promise<DesktopArtifactViewV1>;
  createPdfArtifact?(
    file: {
      readonly bytes: Uint8Array;
      readonly fileName: string;
      readonly mimeType: "application/pdf";
      readonly title: string;
    },
    options: {
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly signal?: AbortSignal;
      readonly sourceHashes: readonly string[];
    },
  ): Promise<DesktopArtifactViewV1>;
  createStructuredArtifact?(
    file: {
      readonly bytes: Uint8Array;
      readonly fileName: string;
      readonly format: StructuredArtifactFormatV1;
      readonly mimeType: string;
      readonly title: string;
    },
    options: {
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly sourceHashes?: readonly string[];
    },
  ): Promise<DesktopArtifactViewV1>;
  /** A stored PDF, for reading back or filling in as a form. */
  pdfArtifact?(artifactId: string):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly title: string;
      }
    | undefined;
  readStructuredArtifact?(artifactId: string):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly fileName: string;
        readonly format: StructuredArtifactFormatV1;
        readonly mimeType: string;
        readonly title: string;
      }
    | undefined;
  officeArtifact(artifactId: string):
    | {
        readonly bytes: Uint8Array;
        readonly classification?: DataClassification;
        readonly format: OfficeFormat;
        readonly title: string;
      }
    | undefined;
  officeArtifactPreviews?(
    artifactId: string,
  ): readonly StoredArtifactPreviewV1[];
  /** Stores an Office file checked and previewed in-app (M10). */
  storeOfficeArtifact?(
    file: {
      readonly bytes: Uint8Array;
      readonly format: OfficeFormat;
      readonly title: string;
    },
    options: {
      readonly checks: readonly {
        readonly code: string;
        readonly status: "passed" | "warning";
      }[];
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly previews: readonly Uint8Array[];
      readonly sourceHashes: readonly string[];
    },
  ): Promise<DesktopArtifactViewV1>;
}

export interface AttachedOfficeFilesV1 {
  /** An attached PDF (or picture). */
  viewableFile?(
    conversationId: string,
    fileId: string,
  ):
    | {
        readonly bytes: Uint8Array;
        readonly classification?: DataClassification;
        readonly displayName: string;
        readonly mediaType: string;
      }
    | undefined;
  officeFile(
    conversationId: string,
    fileId: string,
  ):
    | {
        readonly bytes: Uint8Array;
        readonly classification?: DataClassification;
        readonly displayName: string;
        readonly format: OfficeFormat;
      }
    | undefined;
  structuredFile?(
    conversationId: string,
    fileId: string,
  ):
    | {
        readonly bytes: Uint8Array;
        readonly classification?: DataClassification;
        readonly displayName: string;
        readonly format: "xer" | "xml";
      }
    | undefined;
}

export interface DocumentAuthoringOptionsV1 {
  /**
   * Prints the document's styled HTML to PDF (Electron's Chromium). Tried
   * first; LibreOffice and the built-in writer remain as fallbacks.
   */
  readonly renderHtmlToPdf?: HtmlPdfRendererV1;
  /**
   * Draws preview pages to PNG (Electron). With it, Word, Excel and
   * PowerPoint files are checked and previewed in-app, on every install;
   * without it they go to the sandbox's LibreOffice worker.
   */
  readonly renderHtmlToPng?: HtmlPngRendererV1;
  /** Optional hook to convert a styled .docx into .pdf bytes (defaults to WSL LibreOffice). */
  readonly convertDocxToPdf?: (
    docxBytes: Uint8Array,
    signal?: AbortSignal,
  ) => Promise<Uint8Array | undefined>;
  /** Fills in a PDF form, in the locked-down window that draws PDFs. */
  readonly fillPdf?: PdfFormFillerV1;
  /** The country this computer is set to, for paper sizes and currency. */
  readonly country?: () => string | undefined;
}

type PdfRendererTagV1 = "chromium_pdf" | "libreoffice_pdf" | "pdf14_fallback";

export interface DocumentOutcomeV1 {
  readonly artifactId?: string;
  readonly artifactLocators: readonly ChatRunArtifactLocatorV1[];
  readonly bytes?: Uint8Array;
  readonly checks?: readonly string[];
  readonly classification?: DataClassification;
  readonly fileName?: string;
  readonly images?: readonly ImageContentBlock[];
  readonly kind?: DocumentArtifactKindV1;
  readonly message: string;
  readonly mimeType?: string;
  readonly preview?: string;
}

/**
 * Caps a document tool preview string to at most `maxChars` (default 450)
 * characters so CLI and API tool loops never drown in multi-page tool JSON.
 */
export function capDocumentPreview(
  raw: string,
  maxChars: number = MAX_DOCUMENT_TOOL_PREVIEW_CHARS,
): string {
  const limit = Math.max(
    1,
    Math.min(maxChars, MAX_DOCUMENT_TOOL_PREVIEW_CHARS),
  );
  const normalized = raw
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
  if (normalized.length <= limit) return normalized;
  if (limit <= 1) return normalized.slice(0, limit);
  return `${normalized.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * Validates and bounds rendered PNG previews for visual-loop inspection.
 * Returns up to 4 valid PNG ImageContentBlocks (each <= 1 MB decoded,
 * total <= 3 MB decoded). Invalid or oversized entries are skipped cleanly.
 */
export function buildPreviewImageBlocks(
  previews: readonly StoredArtifactPreviewV1[],
): readonly ImageContentBlock[] {
  const images: ImageContentBlock[] = [];
  let totalBytes = 0;
  for (const preview of previews) {
    if (images.length >= MAX_PREVIEW_IMAGES) break;
    if (preview.mediaType !== "image/png" || !preview.bytesBase64) continue;
    const raw = Buffer.from(preview.bytesBase64, "base64");
    if (raw.byteLength < 24 || !raw.subarray(0, 8).equals(PNG_MAGIC)) continue;
    if (raw.byteLength > MAX_PREVIEW_IMAGE_BYTES) continue;
    if (totalBytes + raw.byteLength > MAX_PREVIEW_TOTAL_BYTES) break;
    const url = `data:image/png;base64,${preview.bytesBase64}`;
    if (url.length > MAX_IMAGE_URL_LENGTH) continue;
    images.push({ mediaType: "image/png", type: "image", url });
    totalBytes += raw.byteLength;
  }
  return images;
}

function previewFromDataUrl(
  dataUrl: string | undefined,
): readonly StoredArtifactPreviewV1[] {
  if (!dataUrl) return [];
  const match = /^data:(image\/png);base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl);
  if (!match) return [];
  const bytesBase64 = match[2]!;
  return [
    {
      bytesBase64,
      mediaType: "image/png",
      sizeBytes: Buffer.from(bytesBase64, "base64").byteLength,
    },
  ];
}

function safeArtifactFileName(title: string, extension: string): string {
  const cleaned = [...title]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || '<>:"/\\|?*'.includes(character) ? "-" : character;
    })
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
  // Disks count bytes, and a Chinese or Arabic letter takes two to four.
  let base = "";
  for (const letter of cleaned || "Teyrin document") {
    if (base.length >= 110 || Buffer.byteLength(base + letter) > 200) break;
    base += letter;
  }
  return `${base.trim()}.${extension}`;
}

function formatToKind(format: OfficeFormat | "pdf"): DocumentArtifactKindV1 {
  switch (format) {
    case "pdf":
      return "pdf";
    case "pptx":
      return "presentation";
    case "xlsx":
      return "spreadsheet";
    default:
      return "document";
  }
}

function formatToMimeType(format: OfficeFormat | "pdf"): string {
  switch (format) {
    case "pdf":
      return "application/pdf";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    default:
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/__(.+?)__/gu, "$1")
    .replace(/\*(.+?)\*/gu, "$1")
    .replace(/_(.+?)_/gu, "$1")
    .replace(/`(.+?)`/gu, "$1");
}

function mapWinAnsiPunctuation(text: string): string {
  return stripInlineMarkdown(text)
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/\u20AC/gu, "\x80")
    .replace(/\u2022/gu, "\x95")
    .replace(/\u2013/gu, "\x96")
    .replace(/\u2014/gu, "\x97")
    .replace(/\u2026/gu, "...")
    .replace(/\u00A0/gu, " ")
    .replace(/\t/gu, "  ");
}

function isWinAnsiCodeUnit(code: number): boolean {
  return (
    (code >= 0x20 && code <= 0x7e) ||
    code === 0x80 ||
    code === 0x95 ||
    code === 0x96 ||
    code === 0x97 ||
    (code >= 0xa0 && code <= 0xff)
  );
}

function isWinAnsiOnly(text: string): boolean {
  const mapped = mapWinAnsiPunctuation(text);
  for (const ch of mapped) {
    const code = ch.codePointAt(0) ?? 0;
    if (!isWinAnsiCodeUnit(code)) return false;
  }
  return true;
}

function sanitizePdfAscii(text: string): string {
  return mapWinAnsiPunctuation(text).replace(
    /[^\x20-\x7E\x80\x95\x96\x97\xA0-\xFF]/gu,
    "?",
  );
}

function escapePdfLiteral(text: string): string {
  return sanitizePdfAscii(text)
    .replace(/\\/gu, "\\\\")
    .replace(/\(/gu, "\\(")
    .replace(/\)/gu, "\\)");
}

function normalizeUnicodeForPdf(text: string): string {
  const base = stripInlineMarkdown(text)
    .replace(/\u00A0/gu, " ")
    .replace(/\t/gu, "  ");
  let out = "";
  for (const ch of base) {
    const code = ch.codePointAt(0) ?? 0;
    out += code <= 0x1f || code === 0x7f ? " " : ch;
  }
  return out;
}

function collectNonWinAnsiTokens(plan: {
  readonly blocks: readonly DocumentBlockV1[];
  readonly subtitle?: string;
  readonly title: string;
}): string[] {
  const tokens = new Set<string>();
  const scan = (text: string): void => {
    for (const word of normalizeUnicodeForPdf(text).split(/\s+/u)) {
      if (word && !isWinAnsiOnly(word)) {
        tokens.add(word);
        if (tokens.size >= 24) return;
      }
    }
  };
  scan(plan.title);
  if (plan.subtitle) scan(plan.subtitle);
  for (const block of plan.blocks) {
    if (tokens.size >= 24) break;
    switch (block.type) {
      case "table":
        block.columns.forEach(scan);
        block.rows.forEach((row) => row.forEach(scan));
        break;
      case "bullets":
      case "numbered":
        block.items.forEach(scan);
        break;
      case "heading":
      case "paragraph":
      case "quote":
        scan(block.text);
        break;
      case "metrics":
        block.items.forEach((item) => {
          scan(item.label);
          scan(item.value);
          if (item.delta) scan(item.delta);
        });
        break;
      case "figure":
        scan(block.title);
        if (block.caption) scan(block.caption);
        if (block.summaryText) scan(block.summaryText);
        if (block.sourceRef) scan(block.sourceRef);
        break;
      case "section_break":
        if (block.label) scan(block.label);
        break;
      case "sources":
        if (block.title) scan(block.title);
        block.items.forEach((item) => {
          scan(item.label);
          scan(item.reference);
        });
        break;
      case "key_value":
        if (block.title) scan(block.title);
        block.items.forEach((item) => {
          scan(item.label);
          scan(item.value);
        });
        break;
      case "callout":
        if (block.title) scan(block.title);
        scan(block.text);
        break;
      case "diagram":
        if (block.title) scan(block.title);
        block.steps.forEach((step) => {
          scan(step.label);
          if (step.detail) scan(step.detail);
        });
        break;
      case "card_grid":
        if (block.title) scan(block.title);
        block.cards.forEach((card) => {
          scan(card.title);
          if (card.badge) scan(card.badge);
          if (card.subtitle) scan(card.subtitle);
          if (card.body) scan(card.body);
          (card.bullets ?? []).forEach(scan);
        });
        break;
      case "allocation_bar":
        if (block.title) scan(block.title);
        if (block.subtitle) scan(block.subtitle);
        block.items.forEach((item) => {
          scan(item.label);
          if (item.displayValue) scan(item.displayValue);
          if (item.detail) scan(item.detail);
        });
        break;
      case "checklist":
        if (block.title) scan(block.title);
        if (block.subtitle) scan(block.subtitle);
        block.items.forEach((item) => {
          scan(item.text);
          if (item.detail) scan(item.detail);
          if (item.tag) scan(item.tag);
        });
        break;
      case "code_block":
        if (block.title) scan(block.title);
        scan(block.code);
        break;
      case "numbered_steps":
        if (block.title) scan(block.title);
        block.steps.forEach((step) => {
          scan(step.label);
          if (step.detail) scan(step.detail);
        });
        break;
      case "architecture_layers":
        if (block.title) scan(block.title);
        if (block.caption) scan(block.caption);
        block.layers.forEach((layer) => {
          layer.nodes.forEach((n) => {
            scan(n.title);
            if (n.subtitle) scan(n.subtitle);
          });
        });
        break;
      case "appendix":
        scan(block.title);
        break;
    }
  }
  return [...tokens];
}

function encodeUtf16BeHex(text: string, unicodeCodeUnits: Set<number>): string {
  const cleaned = normalizeUnicodeForPdf(text);
  let hex = "";
  for (let i = 0; i < cleaned.length; i += 1) {
    const unit = cleaned.charCodeAt(i);
    unicodeCodeUnits.add(unit);
    hex += unit.toString(16).toUpperCase().padStart(4, "0");
  }
  return `<${hex}>`;
}

function isWideGlyphCode(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x11ff) ||
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  );
}

function visualUnitsLength(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += isWideGlyphCode(code) ? 1.85 : 1;
  }
  return units;
}

function splitWordByVisualUnits(
  word: string,
  maxUnits: number,
  output: string[],
): string {
  let slice = "";
  let sliceUnits = 0;
  for (const ch of word) {
    const w = isWideGlyphCode(ch.codePointAt(0) ?? 0) ? 1.85 : 1;
    if (slice.length > 0 && sliceUnits + w > maxUnits) {
      output.push(slice);
      slice = ch;
      sliceUnits = w;
    } else {
      slice += ch;
      sliceUnits += w;
    }
  }
  return slice;
}

function wrapPdfLines(text: string, maxCharsPerLine: number): string[] {
  const limit = Math.max(8, Math.floor(maxCharsPerLine));
  const output: string[] = [];
  for (const rawParagraph of text.replace(/\r\n/gu, "\n").split("\n")) {
    const words = normalizeUnicodeForPdf(rawParagraph)
      .split(/\s+/u)
      .filter((word) => word.length > 0);
    if (words.length === 0) {
      output.push("");
      continue;
    }
    let current = "";
    let currentUnits = 0;
    for (const word of words) {
      const wordUnits = visualUnitsLength(word);
      if (current.length === 0) {
        if (wordUnits <= limit) {
          current = word;
          currentUnits = wordUnits;
        } else {
          current = splitWordByVisualUnits(word, limit, output);
          currentUnits = visualUnitsLength(current);
        }
      } else if (currentUnits + 1 + wordUnits <= limit) {
        current = `${current} ${word}`;
        currentUnits += 1 + wordUnits;
      } else {
        output.push(current);
        if (wordUnits <= limit) {
          current = word;
          currentUnits = wordUnits;
        } else {
          current = splitWordByVisualUnits(word, limit, output);
          currentUnits = visualUnitsLength(current);
        }
      }
    }
    if (current.length > 0) output.push(current);
  }
  return output.length > 0 ? output : [""];
}

function buildToUnicodeCMap(unicodeCodeUnits: Set<number>): string {
  const sorted = [...unicodeCodeUnits].sort((a, b) => a - b);
  const blocks: string[] = [];
  for (let i = 0; i < sorted.length; i += 100) {
    const chunk = sorted.slice(i, i + 100);
    const lines = chunk.map((unit) => {
      const hex = unit.toString(16).toUpperCase().padStart(4, "0");
      return `<${hex}> <${hex}>`;
    });
    blocks.push(`${chunk.length} beginbfchar\n${lines.join("\n")}\nendbfchar`);
  }
  return (
    `/CIDInit /ProcSet findresource begin\n` +
    `12 dict begin\n` +
    `begincmap\n` +
    `/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n` +
    `/CMapName /Adobe-Identity-UCS def\n` +
    `/CMapType 2 def\n` +
    `1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n` +
    `${blocks.join("\n")}\n` +
    `endcmap\n` +
    `CMapName currentdict /CMap defineresource pop\n` +
    `end\n` +
    `end\n`
  );
}

export interface BuiltPdf14FallbackResultV1 {
  readonly bytes: Uint8Array;
  readonly pageCount: number;
  readonly usedUnicodeFallbackFont: boolean;
}

/**
 * Pure TypeScript zero-dependency PDF 1.4 generator.
 * Produces a valid, readable, multi-page A4 PDF document with Helvetica /
 * Helvetica-Bold / Helvetica-Oblique for WinAnsi text and a Type0 Identity-H
 * + ToUnicode CMap fallback font for non-WinAnsi Unicode text, wrapped
 * paragraphs, headings, bullet & numbered lists, wrapped multi-page tables
 * with repeating headers, page footers ("Page N of M"), and an exact
 * byte-offset xref table + trailer.
 */
export function buildPdf14FromDocumentPlanWithMeta(plan: {
  readonly blocks: readonly DocumentBlockV1[];
  readonly subtitle?: string;
  readonly title: string;
}): BuiltPdf14FallbackResultV1 {
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const marginX = 50;
  const marginTop = 56;
  const marginBottom = 54;
  const contentWidth = pageWidth - marginX * 2;

  const pages: string[][] = [[]];
  const unicodeCodeUnits = new Set<number>();
  let y = pageHeight - marginTop;

  const ensureSpace = (neededHeight: number): boolean => {
    if (y - neededHeight < marginBottom) {
      pages.push([]);
      y = pageHeight - marginTop;
      return true;
    }
    return false;
  };

  const currentPage = (): string[] => pages[pages.length - 1]!;

  const drawTextLine = (
    text: string,
    options: {
      readonly font: "F1" | "F2" | "F3";
      readonly size: number;
      readonly x: number;
      readonly yPos: number;
    },
  ): void => {
    if (isWinAnsiOnly(text)) {
      currentPage().push(
        `BT /${options.font} ${options.size} Tf 1 0 0 1 ${options.x.toFixed(1)} ${options.yPos.toFixed(1)} Tm (${escapePdfLiteral(text)}) Tj ET`,
      );
      return;
    }
    const hex = encodeUtf16BeHex(text, unicodeCodeUnits);
    currentPage().push(
      `BT /F4 ${options.size} Tf 1 0 0 1 ${options.x.toFixed(1)} ${options.yPos.toFixed(1)} Tm ${hex} Tj ET`,
    );
  };

  const drawRule = (yPos: number): void => {
    currentPage().push(
      `0.6 w ${marginX.toFixed(1)} ${yPos.toFixed(1)} m ${(pageWidth - marginX).toFixed(1)} ${yPos.toFixed(1)} l S`,
    );
  };

  const drawWrapped = (
    text: string,
    options: {
      readonly font: "F1" | "F2" | "F3";
      readonly indent?: number;
      readonly lineHeight: number;
      readonly prefix?: string;
      readonly size: number;
      readonly spaceAfter?: number;
    },
  ): void => {
    const indent = options.indent ?? 0;
    const availWidth = Math.max(120, contentWidth - indent);
    const avgCharWidth = options.size * 0.53;
    const maxChars = Math.max(14, Math.floor(availWidth / avgCharWidth));
    const prefix = options.prefix ?? "";
    const wrapped = wrapPdfLines(text, Math.max(10, maxChars - prefix.length));
    for (let idx = 0; idx < wrapped.length; idx += 1) {
      ensureSpace(options.lineHeight);
      const lineText =
        idx === 0
          ? `${prefix}${wrapped[idx] ?? ""}`
          : `${" ".repeat(prefix.length)}${wrapped[idx] ?? ""}`;
      drawTextLine(lineText, {
        font: options.font,
        size: options.size,
        x: marginX + indent,
        yPos: y,
      });
      y -= options.lineHeight;
    }
    if (options.spaceAfter) {
      y -= options.spaceAfter;
    }
  };

  // Title & subtitle header
  drawWrapped(plan.title, {
    font: "F2",
    lineHeight: 24,
    size: 19,
    spaceAfter: plan.subtitle ? 4 : 8,
  });
  if (plan.subtitle) {
    drawWrapped(plan.subtitle, {
      font: "F3",
      lineHeight: 16,
      size: 11.5,
      spaceAfter: 8,
    });
  }
  ensureSpace(12);
  drawRule(y + 4);
  y -= 12;

  // Document blocks
  for (const block of plan.blocks) {
    switch (block.type) {
      case "heading": {
        const size = block.level === 1 ? 14.5 : block.level === 2 ? 12.5 : 11;
        const lineHeight = Math.round(size * 1.4);
        ensureSpace(lineHeight + 14);
        y -= 4;
        drawWrapped(block.text, {
          font: "F2",
          lineHeight,
          size,
          spaceAfter: 5,
        });
        break;
      }
      case "paragraph": {
        drawWrapped(block.text, {
          font: "F1",
          lineHeight: 14.5,
          size: 10.5,
          spaceAfter: 7,
        });
        break;
      }
      case "quote": {
        drawWrapped(`"${block.text}"`, {
          font: "F3",
          indent: 18,
          lineHeight: 14.5,
          size: 10.5,
          spaceAfter: 7,
        });
        break;
      }
      case "bullets": {
        for (const item of block.items) {
          drawWrapped(item, {
            font: "F1",
            indent: 14,
            lineHeight: 14,
            prefix: "• ",
            size: 10.5,
            spaceAfter: 3,
          });
        }
        y -= 4;
        break;
      }
      case "numbered": {
        for (let idx = 0; idx < block.items.length; idx += 1) {
          drawWrapped(block.items[idx] ?? "", {
            font: "F1",
            indent: 14,
            lineHeight: 14,
            prefix: `${idx + 1}. `,
            size: 10.5,
            spaceAfter: 3,
          });
        }
        y -= 4;
        break;
      }
      case "table": {
        const colCount = Math.max(1, block.columns.length);
        const colWidth = contentWidth / colCount;
        const cellPadX = 3;
        const maxCellUnits = Math.max(
          6,
          Math.floor((colWidth - cellPadX * 2) / 5.1),
        );
        const tableLineHeight = 12;

        const wrapCells = (cells: readonly string[]): string[][] =>
          Array.from({ length: colCount }, (_, c) =>
            wrapPdfLines(cells[c] ?? "", maxCellUnits),
          );

        const headerWrapped = wrapCells(block.columns);
        const headerLines = Math.max(
          1,
          ...headerWrapped.map((lines) => lines.length),
        );
        const headerHeight = headerLines * tableLineHeight + 8;

        const drawTableHeader = (): void => {
          for (let lineIdx = 0; lineIdx < headerLines; lineIdx += 1) {
            for (let c = 0; c < colCount; c += 1) {
              const line = headerWrapped[c]?.[lineIdx];
              if (line) {
                drawTextLine(line, {
                  font: "F2",
                  size: 9.5,
                  x: marginX + c * colWidth + cellPadX,
                  yPos: y - lineIdx * tableLineHeight,
                });
              }
            }
          }
          y -= headerLines * tableLineHeight - 4;
          drawRule(y);
          y -= 12;
        };

        ensureSpace(headerHeight + 16);
        drawTableHeader();

        for (const row of block.rows) {
          const rowWrapped = wrapCells(row);
          const rowLines = Math.max(
            1,
            ...rowWrapped.map((lines) => lines.length),
          );
          const rowHeight = rowLines * tableLineHeight + 4;
          if (ensureSpace(rowHeight)) {
            drawTableHeader();
          }
          for (let lineIdx = 0; lineIdx < rowLines; lineIdx += 1) {
            for (let c = 0; c < colCount; c += 1) {
              const line = rowWrapped[c]?.[lineIdx];
              if (line) {
                drawTextLine(line, {
                  font: "F1",
                  size: 9.2,
                  x: marginX + c * colWidth + cellPadX,
                  yPos: y - lineIdx * tableLineHeight,
                });
              }
            }
          }
          y -= rowHeight;
        }
        y -= 6;
        break;
      }
      case "metrics": {
        const lineHeight = 14;
        for (const item of block.items) {
          ensureSpace(lineHeight + 4);
          const metricLine = `${item.label}: ${item.value}${item.unit ? ` ${item.unit}` : ""}${item.delta ? ` (${item.delta})` : ""}`;
          drawWrapped(metricLine, {
            font: "F2",
            lineHeight,
            size: 10.5,
            spaceAfter: item.sourceRef ? 2 : 5,
          });
          if (item.sourceRef) {
            drawWrapped(`Source: ${item.sourceRef}`, {
              font: "F3",
              indent: 10,
              lineHeight: 12,
              size: 9,
              spaceAfter: 4,
            });
          }
        }
        y -= 4;
        break;
      }
      case "figure": {
        drawWrapped(block.title, {
          font: "F2",
          lineHeight: 15,
          size: 11,
          spaceAfter: 3,
        });
        if (block.summaryText || block.altText) {
          drawWrapped(block.summaryText ?? block.altText ?? "", {
            font: "F1",
            lineHeight: 13.5,
            size: 9.8,
            spaceAfter: 4,
          });
        }
        if (block.chart) {
          const series = block.chart.series[0];
          if (series) {
            block.chart.categories.forEach((cat, idx) => {
              drawWrapped(`${cat}: ${series.values[idx] ?? ""}`, {
                font: "F1",
                indent: 12,
                lineHeight: 13,
                prefix: "• ",
                size: 9.5,
                spaceAfter: 2,
              });
            });
          }
        }
        if (block.caption || block.sourceRef) {
          drawWrapped(
            [
              block.caption,
              block.sourceRef ? `Source: ${block.sourceRef}` : undefined,
            ]
              .filter(Boolean)
              .join(" — "),
            {
              font: "F3",
              lineHeight: 12.5,
              size: 9,
              spaceAfter: 6,
            },
          );
        }
        break;
      }
      case "section_break": {
        ensureSpace(22);
        drawRule(y);
        y -= 10;
        if (block.label) {
          drawWrapped(block.label, {
            font: "F2",
            lineHeight: 13,
            size: 9.5,
            spaceAfter: 6,
          });
        }
        break;
      }
      case "sources": {
        drawWrapped(block.title ?? "Sources", {
          font: "F2",
          lineHeight: 16,
          size: 12,
          spaceAfter: 4,
        });
        for (const item of block.items) {
          drawWrapped(
            `${item.label}: ${item.reference}${item.revision ? ` (rev ${item.revision})` : ""}${item.url ? ` — ${item.url}` : ""}`,
            {
              font: "F1",
              indent: 12,
              lineHeight: 13,
              prefix: "• ",
              size: 9.2,
              spaceAfter: 3,
            },
          );
        }
        y -= 4;
        break;
      }
      case "key_value": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            lineHeight: 15,
            size: 11,
            spaceAfter: 3,
          });
        }
        for (const item of block.items) {
          drawWrapped(`${item.label}: ${item.value}`, {
            font: "F1",
            lineHeight: 13,
            size: 9.5,
            spaceAfter: 2,
          });
        }
        y -= 4;
        break;
      }
      case "callout": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            indent: 8,
            lineHeight: 14,
            size: 10.2,
            spaceAfter: 2,
          });
        }
        drawWrapped(block.text, {
          font: "F1",
          indent: 8,
          lineHeight: 13.5,
          size: 9.5,
          spaceAfter: 6,
        });
        break;
      }
      case "diagram": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            lineHeight: 15,
            size: 10.5,
            spaceAfter: 3,
          });
        }
        for (const step of block.steps) {
          drawWrapped(
            `${step.label}${step.detail ? ` — ${step.detail}` : ""}`,
            {
              font: "F1",
              indent: 12,
              lineHeight: 13,
              prefix: "• ",
              size: 9.2,
              spaceAfter: 2,
            },
          );
        }
        y -= 4;
        break;
      }
      case "page_break": {
        pages.push([]);
        y = pageHeight - marginTop;
        break;
      }
      case "card_grid": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            lineHeight: 16,
            size: 11.5,
            spaceAfter: 4,
          });
        }
        for (const card of block.cards) {
          drawWrapped(
            card.badge ? `${card.title} [${card.badge}]` : card.title,
            { font: "F2", lineHeight: 14, size: 10.2, spaceAfter: 2 },
          );
          if (card.body) {
            drawWrapped(card.body, {
              font: "F1",
              lineHeight: 13,
              size: 9.2,
              spaceAfter: 3,
            });
          }
          for (const bullet of card.bullets ?? []) {
            drawWrapped(bullet, {
              font: "F1",
              indent: 12,
              lineHeight: 13,
              prefix: "• ",
              size: 9.2,
              spaceAfter: 2,
            });
          }
        }
        y -= 4;
        break;
      }
      case "allocation_bar": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            lineHeight: 16,
            size: 11.5,
            spaceAfter: 4,
          });
        }
        for (const item of block.items) {
          drawWrapped(
            [item.label, item.displayValue ?? String(item.value), item.detail]
              .filter(Boolean)
              .join(" — "),
            {
              font: "F1",
              indent: 10,
              lineHeight: 13,
              prefix: "• ",
              size: 9.2,
              spaceAfter: 2,
            },
          );
        }
        y -= 4;
        break;
      }
      case "checklist": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            lineHeight: 16,
            size: 11.5,
            spaceAfter: 4,
          });
        }
        for (const item of block.items) {
          drawWrapped(`${item.text}${item.detail ? ` — ${item.detail}` : ""}`, {
            font: "F1",
            indent: 12,
            lineHeight: 13,
            prefix: item.checked ? "[x] " : "[ ] ",
            size: 9.2,
            spaceAfter: 2,
          });
        }
        y -= 4;
        break;
      }
      case "code_block": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            lineHeight: 15,
            size: 10.5,
            spaceAfter: 3,
          });
        }
        for (const line of block.code.split(/\r?\n/u)) {
          drawWrapped(line, {
            font: "F1",
            indent: 10,
            lineHeight: 12,
            size: 8.6,
            spaceAfter: 1,
          });
        }
        y -= 4;
        break;
      }
      case "numbered_steps": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            lineHeight: 16,
            size: 11.5,
            spaceAfter: 4,
          });
        }
        block.steps.forEach((step, idx) => {
          drawWrapped(
            `${step.label}${step.detail ? ` — ${step.detail}` : ""}`,
            {
              font: "F1",
              indent: 12,
              lineHeight: 13,
              prefix: `${step.badge ?? String(idx + 1).padStart(2, "0")}. `,
              size: 9.2,
              spaceAfter: 3,
            },
          );
        });
        y -= 4;
        break;
      }
      case "architecture_layers": {
        if (block.title) {
          drawWrapped(block.title, {
            font: "F2",
            lineHeight: 16,
            size: 11.5,
            spaceAfter: 4,
          });
        }
        block.layers.forEach((layer, idx) => {
          const textLine = layer.nodes
            .map((n) => (n.subtitle ? `${n.title}: ${n.subtitle}` : n.title))
            .join(" | ");
          drawWrapped(textLine, {
            font: "F1",
            indent: 10,
            lineHeight: 13,
            prefix: `L${idx + 1}: `,
            size: 9.2,
            spaceAfter: 3,
          });
        });
        y -= 4;
        break;
      }
      case "appendix": {
        pages.push([]);
        y = pageHeight - marginTop;
        drawWrapped(block.title, {
          font: "F2",
          lineHeight: 18,
          size: 14,
          spaceAfter: 6,
        });
        break;
      }
    }
  }

  // Add page numbers footer to every page
  const totalPages = pages.length;
  for (let i = 0; i < totalPages; i += 1) {
    const footer = `Page ${i + 1} of ${totalPages}`;
    pages[i]!.push(
      `BT /F1 9 Tf 1 0 0 1 ${(pageWidth / 2 - 24).toFixed(1)} 28.0 Tm (${escapePdfLiteral(footer)}) Tj ET`,
    );
  }

  const usedUnicodeFallbackFont = unicodeCodeUnits.size > 0;
  const objects: string[] = [];
  const pageObjectIds: number[] = [];
  const firstPageObjectBase = usedUnicodeFallbackFont ? 10 : 6;
  for (let i = 0; i < totalPages; i += 1) {
    pageObjectIds.push(firstPageObjectBase + i * 2 + 1);
  }

  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${totalPages} >>\nendobj\n`,
  );
  objects.push(
    "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n",
  );
  objects.push(
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n",
  );
  objects.push(
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>\nendobj\n",
  );

  if (usedUnicodeFallbackFont) {
    const cmapBody = buildToUnicodeCMap(unicodeCodeUnits);
    const cmapBytes = Buffer.byteLength(cmapBody, "latin1");
    objects.push(
      "6 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /ArialUnicodeMS /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 9 0 R >>\nendobj\n",
    );
    objects.push(
      "7 0 obj\n<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ArialUnicodeMS /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 8 0 R /DW 600 /W [12288 65535 1000] /CIDToGIDMap /Identity >>\nendobj\n",
    );
    objects.push(
      "8 0 obj\n<< /Type /FontDescriptor /FontName /ArialUnicodeMS /Flags 32 /FontBBox [-100 -250 1100 950] /ItalicAngle 0 /Ascent 905 /Descent -212 /CapHeight 716 /StemV 80 >>\nendobj\n",
    );
    objects.push(
      `9 0 obj\n<< /Length ${cmapBytes} >>\nstream\n${cmapBody}endstream\nendobj\n`,
    );
  }

  const fontResourceDict = usedUnicodeFallbackFont
    ? "/F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R"
    : "/F1 3 0 R /F2 4 0 R /F3 5 0 R";

  for (let i = 0; i < totalPages; i += 1) {
    const streamBody = `${pages[i]!.join("\n")}\n`;
    const streamByteLength = Buffer.byteLength(streamBody, "latin1");
    const contentId = firstPageObjectBase + i * 2;
    const pageId = firstPageObjectBase + i * 2 + 1;
    objects.push(
      `${contentId} 0 obj\n<< /Length ${streamByteLength} >>\nstream\n${streamBody}endstream\nendobj\n`,
    );
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << ${fontResourceDict} >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    );
  }

  const chunks: Buffer[] = [
    Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1"),
  ];
  let offset = chunks[0]!.byteLength;
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(offset);
    const buf = Buffer.from(obj, "latin1");
    chunks.push(buf);
    offset += buf.byteLength;
  }

  const xrefOffset = offset;
  const xrefLines = [
    `xref\n0 ${objects.length + 1}\n`,
    "0000000000 65535 f \n",
  ];
  for (let i = 1; i < offsets.length; i += 1) {
    xrefLines.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join("") + trailer, "latin1"));

  return {
    bytes: new Uint8Array(Buffer.concat(chunks)),
    pageCount: totalPages,
    usedUnicodeFallbackFont,
  };
}

export function buildPdf14FromDocumentPlan(plan: {
  readonly blocks: readonly DocumentBlockV1[];
  readonly subtitle?: string;
  readonly title: string;
}): Uint8Array {
  return buildPdf14FromDocumentPlanWithMeta(plan).bytes;
}

function toWslPath(windowsPath: string): string | undefined {
  const match = /^([A-Za-z]):[\\/](.*)$/u.exec(windowsPath);
  if (!match) return undefined;
  const drive = match[1]!.toLowerCase();
  const rest = match[2]!.replace(/\\/gu, "/");
  return `/mnt/${drive}/${rest}`;
}

export function resolveMacOsSofficePath(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fileExists?: (filePath: string) => boolean;
  } = {},
): string {
  return (
    resolveMacOsBinary("soffice", {
      ...(options.env ? { env: options.env } : {}),
      extraPaths: [
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        "/opt/homebrew/bin/soffice",
        "/usr/local/bin/soffice",
      ],
      ...(options.fileExists ? { fileExists: options.fileExists } : {}),
      platform: "darwin",
    }) ?? "soffice"
  );
}

function isValidPdfBytes(bytes: Uint8Array | undefined): bytes is Uint8Array {
  if (!bytes || bytes.byteLength < 32) return false;
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!buffer.subarray(0, PDF_MAGIC.byteLength).equals(PDF_MAGIC)) return false;
  const tail = buffer.subarray(-2048).toString("latin1");
  const xref = /startxref[\t\r\n ]+(\d+)[\t\r\n ]+%%EOF[\t\r\n ]*$/u.exec(tail);
  if (!xref) return false;
  const offset = Number(xref[1]);
  if (
    !Number.isSafeInteger(offset) ||
    offset < PDF_MAGIC.byteLength ||
    offset >= buffer.length
  )
    return false;
  const target = buffer.subarray(offset, offset + 512).toString("latin1");
  return (
    /^xref\b/u.test(target) ||
    /^\d+\s+\d+\s+obj\b[\s\S]*?\/Type\s*\/XRef\b/u.test(target)
  );
}

async function convertDocxToPdfViaLimaLibreOffice(
  docxBytes: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  if (signal?.aborted) return undefined;
  const script = [
    "set -eu",
    "tmp=$(mktemp -d)",
    "trap 'rm -rf \"$tmp\"' EXIT",
    'cat > "$tmp/document.docx"',
    'soffice --headless --nologo --nofirststartwizard --convert-to pdf --outdir "$tmp" "$tmp/document.docx" >/dev/null 2>&1',
    'cat "$tmp/document.pdf"',
  ].join("\n");
  return await new Promise<Uint8Array | undefined>((resolve) => {
    let settled = false;
    const done = (value: Uint8Array | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    let child;
    try {
      child = spawn(
        resolveLimactlPath(),
        [
          "shell",
          "--workdir",
          "/",
          DEFAULT_LIMA_INSTANCE_NAME,
          "--",
          "sudo",
          "-n",
          "-u",
          LIMA_SANDBOX_USER,
          "/usr/bin/unshare",
          "--net",
          "--",
          "/bin/bash",
          "--noprofile",
          "--norc",
          "-c",
          script,
        ],
        {
          env: buildSafeLimaHostEnv(),
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
    } catch {
      done(undefined);
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const cap = 32 * 1024 * 1024;
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      done(undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      done(undefined);
    }, PDF_CONVERSION_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (total + chunk.byteLength > cap) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        done(undefined);
        return;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    });
    child.on("error", () => done(undefined));
    child.on("close", (code) => {
      if (code !== 0) {
        done(undefined);
        return;
      }
      const pdfBuffer = Buffer.concat(chunks);
      done(isValidPdfBytes(pdfBuffer) ? new Uint8Array(pdfBuffer) : undefined);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(Buffer.from(docxBytes));
  });
}

/**
 * Primary PDF conversion path: invokes LibreOffice headless (`soffice`) inside
 * WSL (on Windows), via Lima/Homebrew (on macOS), or directly (on Linux) to
 * convert a styled `.docx` into a `.pdf`. Returns `undefined` cleanly if
 * unavailable so the pure-TS PDF 1.4 fallback takes over seamlessly.
 */
async function convertDocxToPdfViaWslLibreOffice(
  docxBytes: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  if (signal?.aborted) return undefined;
  if (process.platform === "darwin") {
    const viaLima = await convertDocxToPdfViaLimaLibreOffice(docxBytes, signal);
    if (viaLima) return viaLima;
  }
  const tempDir = mkdtempSync(join(tmpdir(), "teyrin-pdf-"));
  const inputPath = join(tempDir, "document.docx");
  const expectedPdfPath = join(tempDir, "document.pdf");
  try {
    writeFileSync(inputPath, docxBytes);
    let command: string;
    let args: string[];
    if (process.platform === "win32") {
      const wslInput = toWslPath(inputPath);
      const wslOutDir = toWslPath(tempDir);
      if (!wslInput || !wslOutDir) return undefined;
      command = "wsl.exe";
      args = [
        "-d",
        "Ubuntu-24.04",
        "--",
        "soffice",
        "--headless",
        "--nologo",
        "--nofirststartwizard",
        "--convert-to",
        "pdf",
        "--outdir",
        wslOutDir,
        wslInput,
      ];
    } else {
      command =
        process.platform === "darwin" ? resolveMacOsSofficePath() : "soffice";
      args = [
        "--headless",
        "--nologo",
        "--nofirststartwizard",
        "--convert-to",
        "pdf",
        "--outdir",
        tempDir,
        inputPath,
      ];
    }

    const ok = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      let child;
      try {
        child = spawn(command, args, {
          ...(process.platform === "darwin"
            ? { env: buildSafeLimaHostEnv() }
            : {}),
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        done(false);
        return;
      }
      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        done(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        done(false);
      }, PDF_CONVERSION_TIMEOUT_MS);
      child.on("error", () => done(false));
      child.on("close", (code) => done(code === 0));
    });

    if (!ok) return undefined;
    const pdfBuffer = readFileSync(expectedPdfPath);
    if (!isValidPdfBytes(pdfBuffer)) {
      return undefined;
    }
    return new Uint8Array(pdfBuffer);
  } catch {
    return undefined;
  } finally {
    try {
      rmSync(tempDir, { force: true, recursive: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

function summarizePlanForPreview(plan: {
  readonly blocks: readonly DocumentBlockV1[];
  readonly subtitle?: string;
  readonly title: string;
}): string {
  const parts: string[] = [plan.title];
  if (plan.subtitle) parts.push(plan.subtitle);
  for (const block of plan.blocks) {
    if (
      block.type === "heading" ||
      block.type === "paragraph" ||
      block.type === "quote"
    ) {
      parts.push(block.text);
    } else if (block.type === "bullets" || block.type === "numbered") {
      parts.push(block.items.join("; "));
    } else if (block.type === "table") {
      parts.push(
        `Table (${block.columns.join(" | ")}, ${block.rows.length} rows)`,
      );
    } else if (block.type === "metrics") {
      parts.push(block.items.map((m) => `${m.label}: ${m.value}`).join(" | "));
    } else if (block.type === "figure") {
      parts.push(`Figure: ${block.title}`);
    } else if (block.type === "sources") {
      parts.push(
        `${block.title ?? "Sources"}: ${block.items.map((s) => s.label).join(", ")}`,
      );
    } else if (block.type === "key_value") {
      parts.push(
        `${block.title ? `${block.title}: ` : ""}${block.items.map((i) => `${i.label} ${i.value}`).join(" | ")}`,
      );
    } else if (block.type === "callout") {
      parts.push(`${block.title ? `${block.title}: ` : ""}${block.text}`);
    } else if (block.type === "diagram") {
      parts.push(
        `Diagram${block.title ? ` (${block.title})` : ""}: ${block.steps.map((s) => s.label).join(" -> ")}`,
      );
    } else if (block.type === "appendix") {
      parts.push(block.title);
    }
    if (parts.join("\n").length > MAX_DOCUMENT_TOOL_PREVIEW_CHARS * 2) break;
  }
  return capDocumentPreview(parts.join("\n"), MAX_DOCUMENT_TOOL_PREVIEW_CHARS);
}

export function normaliseQuoteComparisonSuppliers(
  rawSuppliers: readonly unknown[],
  scale: number,
): OfficeWriterModule.QuoteSupplierInputV1[] {
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const normaliseRef = (value: unknown): string | undefined => {
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    return undefined;
  };
  const validVat = new Set(["ex_vat", "inc_vat", "unspecified", "vat_exempt"]);
  const validStatus = new Set([
    "confirmed",
    "inferred_allowance",
    "unresolved_scope",
  ]);
  return rawSuppliers
    .map(asRecord)
    .filter((entry): entry is Record<string, unknown> => entry !== undefined)
    .map((entry, sIdx) => {
      const name =
        typeof entry["name"] === "string" && entry["name"].trim()
          ? entry["name"].trim()
          : `Supplier ${sIdx + 1}`;
      const id =
        typeof entry["id"] === "string" && entry["id"].trim()
          ? entry["id"].trim()
          : `supplier_${sIdx + 1}`;
      const supplierCurrency =
        typeof entry["currency"] === "string" && entry["currency"].trim()
          ? entry["currency"].trim().toUpperCase().slice(0, 8)
          : undefined;
      const rawVat =
        typeof entry["vatBasis"] === "string" ? entry["vatBasis"].trim() : "";
      const vatBasis = (
        validVat.has(rawVat) ? rawVat : "unspecified"
      ) as OfficeWriterModule.QuoteVatBasisV1;
      const rawItems: readonly unknown[] = Array.isArray(entry["items"])
        ? entry["items"]
        : [];
      const items: OfficeWriterModule.QuoteLineItemInputV1[] = rawItems
        .map(asRecord)
        .filter((item): item is Record<string, unknown> => item !== undefined)
        .map((item, iIdx) => {
          const rawStatus =
            typeof item["status"] === "string" ? item["status"].trim() : "";
          const status = (
            validStatus.has(rawStatus) ? rawStatus : "unresolved_scope"
          ) as OfficeWriterModule.QuoteComparisonStatusV1;
          const rawAmount = item["amount"];
          const amountMinor =
            status === "unresolved_scope" ||
            rawAmount === null ||
            rawAmount === undefined
              ? null
              : typeof rawAmount === "number" && Number.isFinite(rawAmount)
                ? BigInt(Math.round(rawAmount * scale))
                : null;
          const rawNegKind =
            typeof item["negativeLineKind"] === "string"
              ? item["negativeLineKind"].trim()
              : "";
          const negativeLineKind =
            rawNegKind === "discount" ||
            rawNegKind === "scope_omission" ||
            rawNegKind === "uncertain"
              ? (rawNegKind as OfficeWriterModule.QuoteNegativeLineKindV1)
              : undefined;
          const rawDupRes =
            typeof item["duplicateResolution"] === "string"
              ? item["duplicateResolution"].trim()
              : "";
          const duplicateResolution =
            rawDupRes === "confirmed_distinct" || rawDupRes === "discarded"
              ? (rawDupRes as OfficeWriterModule.QuoteDuplicateLineResolutionV1)
              : undefined;
          const sourcePage = normaliseRef(item["sourcePage"]);
          const sourceRow = normaliseRef(item["sourceRow"]);
          return {
            amountMinor,
            ...(typeof item["assumptionNote"] === "string" &&
            item["assumptionNote"].trim()
              ? { assumptionNote: item["assumptionNote"].trim() }
              : {}),
            ...(typeof item["duplicateReason"] === "string" &&
            item["duplicateReason"].trim()
              ? { duplicateReason: item["duplicateReason"].trim() }
              : {}),
            ...(duplicateResolution ? { duplicateResolution } : {}),
            id:
              typeof item["id"] === "string" && item["id"].trim()
                ? item["id"].trim()
                : `item_${iIdx + 1}`,
            label:
              typeof item["label"] === "string" && item["label"].trim()
                ? item["label"].trim()
                : `Line item ${iIdx + 1}`,
            ...(negativeLineKind ? { negativeLineKind } : {}),
            ...(typeof item["sourceDocument"] === "string" &&
            item["sourceDocument"].trim()
              ? { sourceDocument: item["sourceDocument"].trim() }
              : {}),
            ...(sourcePage !== undefined ? { sourcePage } : {}),
            ...(typeof item["sourceRef"] === "string" &&
            item["sourceRef"].trim()
              ? { sourceRef: item["sourceRef"].trim() }
              : {}),
            ...(typeof item["sourceRevision"] === "string" &&
            item["sourceRevision"].trim()
              ? { sourceRevision: item["sourceRevision"].trim() }
              : {}),
            ...(sourceRow !== undefined ? { sourceRow } : {}),
            status,
            ...(typeof item["unit"] === "string" && item["unit"].trim()
              ? { unit: item["unit"].trim() }
              : {}),
          };
        });
      const rawBidDupRes =
        typeof entry["bidDuplicateResolution"] === "string"
          ? entry["bidDuplicateResolution"].trim()
          : "";
      const bidDuplicateResolution =
        rawBidDupRes === "confirmed_separate_bid" ||
        rawBidDupRes === "discarded"
          ? (rawBidDupRes as OfficeWriterModule.QuoteDuplicateBidResolutionV1)
          : undefined;
      return {
        ...(typeof entry["bidDuplicateReason"] === "string" &&
        entry["bidDuplicateReason"].trim()
          ? { bidDuplicateReason: entry["bidDuplicateReason"].trim() }
          : {}),
        ...(bidDuplicateResolution ? { bidDuplicateResolution } : {}),
        ...(supplierCurrency ? { currency: supplierCurrency } : {}),
        id,
        items,
        name,
        ...(typeof entry["sourceDocument"] === "string" &&
        entry["sourceDocument"].trim()
          ? { sourceDocument: entry["sourceDocument"].trim() }
          : {}),
        vatBasis,
      };
    });
}

function hasUnrenderedDiagram(
  blocks: readonly DocumentBlockV1[],
  includeStepDiagrams = false,
): boolean {
  return blocks.some((block) =>
    block.type === "appendix"
      ? hasUnrenderedDiagram(block.blocks, includeStepDiagrams)
      : block.type === "diagram" &&
        (includeStepDiagrams ||
          block.diagramType === "schematic" ||
          block.diagramType === "layers") &&
        !block.renderedImageDataUrl,
  );
}

function pdfHasVisuals(blocks: readonly DocumentBlockV1[]): boolean {
  return blocks.some(
    (block) =>
      block.type === "diagram" ||
      block.type === "image" ||
      (block.type === "appendix" && pdfHasVisuals(block.blocks)),
  );
}

export class DocumentAuthoring {
  readonly #renderHtmlToPdf: HtmlPdfRendererV1 | undefined;
  readonly #country: (() => string | undefined) | undefined;
  readonly #fillPdf: PdfFormFillerV1 | undefined;
  readonly #renderHtmlToPng: HtmlPngRendererV1 | undefined;
  readonly #convertDocxToPdf: (
    docxBytes: Uint8Array,
    signal?: AbortSignal,
  ) => Promise<Uint8Array | undefined>;

  public constructor(
    private readonly documents: DocumentStoreV1,
    private readonly files: AttachedOfficeFilesV1,
    options?: DocumentAuthoringOptionsV1,
  ) {
    this.#convertDocxToPdf =
      options?.convertDocxToPdf ?? convertDocxToPdfViaWslLibreOffice;
    this.#renderHtmlToPdf = options?.renderHtmlToPdf;
    this.#renderHtmlToPng = options?.renderHtmlToPng;
    this.#fillPdf = options?.fillPdf;
    this.#country = options?.country;
  }

  /** An artifact's text from a given part onward, labelled by part. */
  async read(
    artifactId: string,
    fromPart: number,
  ): Promise<string | undefined> {
    const structured = this.documents.readStructuredArtifact?.(artifactId);
    if (structured) {
      const programme =
        structured.format === "xml" || structured.format === "xer"
          ? await this.#programmeText(structured.bytes, fromPart)
          : undefined;
      if (programme) return programme;
      const extraction = await import("@teyrin/file-extraction");
      const mediaType =
        structured.format === "xml"
          ? "application/xml"
          : structured.format === "xer"
            ? "application/x-xer"
            : structured.format === "csv"
              ? "text/csv"
              : "text/plain";
      const read = await extraction.extractFile(structured.bytes, mediaType);
      const body =
        read.units.map((u) => u.text).join("\n") ||
        Buffer.from(structured.bytes).toString("utf8");
      const sliced = body.slice(Math.max(0, (fromPart - 1) * 12_000));
      return `${structured.title} (${structured.format.toUpperCase()}, ${read.summary})\n\n${sliced.slice(0, 12_000)}`;
    }
    const office = this.documents.officeArtifact(artifactId);
    const pdf = office ? undefined : this.documents.pdfArtifact?.(artifactId);
    const artifact = office ?? (pdf && { ...pdf, format: "pdf" as const });
    if (!artifact) return undefined;
    const extraction = await import("@teyrin/file-extraction");
    const read = await extraction.extractFile(
      artifact.bytes,
      extraction.detectMediaType(`document.${artifact.format}`, artifact.bytes),
    );
    const parts: string[] = [];
    let used = 0;
    for (const unit of read.units.filter((entry) => entry.index >= fromPart)) {
      if (used > 12_000) {
        parts.push(`[more: call documents.read with fromPart ${unit.index}]`);
        break;
      }
      parts.push(`${unit.label}\n${unit.text}`);
      used += unit.text.length;
    }
    const visualNote = pdf
      ? "Extracted text only. Use a rendered page to verify diagrams, images or layout.\n\n"
      : "";
    return `${artifact.title} (${artifact.format.toUpperCase()}, ${read.summary})\n\n${visualNote}${parts.join("\n\n")}`;
  }

  /** Prints the same self-contained HTML, using its existing CSS and drawings. */
  async printHtml(
    source: {
      readonly bytes: Uint8Array;
      readonly classification: DataClassification;
    },
    title: string,
    taskId: string,
    requestId: string,
    signal?: AbortSignal,
    runClassification: DataClassification = "confidential",
  ): Promise<DocumentOutcomeV1> {
    const html = Buffer.from(source.bytes).toString("utf8");
    if (
      !title.trim() ||
      title.length > 300 ||
      !/^\s*(?:<!doctype html\s*>\s*)?<html[\s>]/iu.test(html)
    ) {
      throw new DocumentRequestError(
        "A PDF from HTML needs a title and a complete HTML document.",
      );
    }
    const bytes = await this.#renderHtmlToPdf?.(
      html,
      { footerTemplate: "", headerTemplate: "" },
      signal,
    ).catch(() => undefined);
    signal?.throwIfAborted();
    if (!isValidPdfBytes(bytes)) {
      throw new DocumentRequestError(
        "The HTML could not be printed as a PDF. The source HTML is still available.",
      );
    }
    const classification = higherClassification(
      runClassification,
      source.classification,
    );
    const fileName = safeArtifactFileName(title, "pdf");
    const kept = await this.#keepPdf(
      { bytes, fileName, title },
      {
        classification,
        requestId,
        signal,
        sourceHashes: [sha256(source.bytes)],
        taskId,
      },
    );
    return {
      ...kept,
      bytes,
      checks: ["chromium_pdf", "pdf_from_html", "structure_valid"],
      classification,
      fileName,
      kind: "pdf",
      message: `Created "${title}" (PDF, ${fileName}, artifactId: ${kept.artifactId}). Printed the original HTML with its print styles. Inspect the rendered PDF pages with documents.read and viewPage before confirming visual details.`,
      mimeType: "application/pdf",
    };
  }

  async create(
    given: JsonObject,
    taskId: string,
    requestId: string,
    signal?: AbortSignal,
    classification: DataClassification = "confidential",
  ): Promise<DocumentOutcomeV1> {
    const here = given["country"] === undefined ? this.#country?.() : undefined;
    let raw: JsonObject = here ? { ...given, country: here } : given;
    const rawKind = typeof raw["kind"] === "string" ? raw["kind"] : "";
    if (
      rawKind === "pdf" &&
      raw["blocks"] === undefined &&
      typeof raw["content"] === "string"
    ) {
      return this.printHtml(
        { bytes: Buffer.from(raw["content"], "utf8"), classification },
        typeof raw["title"] === "string" ? raw["title"] : "",
        taskId,
        requestId,
        signal,
        classification,
      );
    }
    if (
      [
        "xml",
        "csv",
        "tsv",
        "json",
        "jsonl",
        "markdown",
        "mmd",
        "html",
        "svg",
        "yaml",
        "toml",
        "xsd",
        "txt",
      ].includes(rawKind)
    ) {
      return this.#createStructured(
        raw,
        rawKind as StructuredDocumentKindV1,
        taskId,
        requestId,
        signal,
        classification,
      );
    }
    const writer = await import("@teyrin/office-writer");
    if (
      (raw["template"] === "decision_brief" && !Array.isArray(raw["blocks"])) ||
      (raw["template"] === "client_deck" && !Array.isArray(raw["slides"])) ||
      (raw["template"] === "analytical_workbook" &&
        !Array.isArray(raw["sheets"]))
    ) {
      const templateInput = { ...raw };
      delete templateInput["template"];
      const builtPlan =
        raw["template"] === "decision_brief"
          ? planned(writer, () =>
              writer.buildDecisionBriefPlanV1(
                templateInput as unknown as Parameters<
                  typeof writer.buildDecisionBriefPlanV1
                >[0],
              ),
            )
          : raw["template"] === "client_deck"
            ? planned(writer, () =>
                writer.buildClientDeckPlanV1(
                  templateInput as unknown as Parameters<
                    typeof writer.buildClientDeckPlanV1
                  >[0],
                ),
              )
            : planned(writer, () =>
                writer.buildAnalyticalWorkbookPlanV1(
                  templateInput as unknown as Parameters<
                    typeof writer.buildAnalyticalWorkbookPlanV1
                  >[0],
                ),
              );
      raw = {
        ...(builtPlan as unknown as JsonObject),
        ...(raw["country"] === undefined ? {} : { country: raw["country"] }),
        ...(raw["language"] === undefined ? {} : { language: raw["language"] }),
      };
    }
    if (raw["kind"] === "pdf") {
      const parsedPlan = planned(writer, () =>
        writer.parseDocumentPlan({ ...raw, kind: "document" }),
      );
      if (parsedPlan.kind !== "document") {
        throw new DocumentRequestError(
          'PDF plans require "title" and non-empty "blocks".',
        );
      }
      const repaired = writer.repairDocumentLayoutV1(parsedPlan, {
        maxPasses: 2,
      });
      const documentPlan =
        repaired.valuesPreserved && repaired.plan.kind === "document"
          ? repaired.plan
          : parsedPlan;
      const layoutChecks: string[] = [];
      if (repaired.repairedIssueCodes.length > 0 && repaired.valuesPreserved) {
        layoutChecks.push("layout_repaired");
      }
      if (repaired.unresolvedIssues.every((i) => i.severity !== "error")) {
        layoutChecks.push("layout_structural_checked");
      } else {
        for (const issue of repaired.unresolvedIssues) {
          if (issue.severity === "error") {
            layoutChecks.push(`layout_unresolved:${issue.code}`);
          }
        }
      }
      if (repaired.evidence.approximatePreview === "not_run") {
        layoutChecks.push("layout_preview_not_run");
      }
      if (repaired.evidence.actualRender === "not_run") {
        layoutChecks.push("layout_actual_render_not_run");
      }
      let rendererTag: PdfRendererTagV1 = "pdf14_fallback";
      let pdfBytes: Uint8Array | undefined;
      if (this.#renderHtmlToPdf) {
        const printed = await this.#renderHtmlToPdf(
          writer.buildDocumentHtml(documentPlan),
          writer.documentPrintChrome(documentPlan.title, documentPlan.language),
          signal,
        ).catch(() => undefined);
        if (isValidPdfBytes(printed)) {
          pdfBytes = printed;
          rendererTag = "chromium_pdf";
        }
      }
      if (!pdfBytes) {
        const printable = pdfHasVisuals(documentPlan.blocks)
          ? await this.#attachDiagramImages(writer, documentPlan, signal, true)
          : documentPlan;
        const docxFile = await writer.buildOfficeFile(printable);
        const converted = await this.#convertDocxToPdf(docxFile.bytes, signal);
        if (isValidPdfBytes(converted)) {
          pdfBytes = converted;
          rendererTag = "libreoffice_pdf";
        }
      }
      let usedUnicodeFallbackFont = false;
      if (!pdfBytes) {
        if (signal?.aborted) throw new Error("PDF creation was cancelled.");
        if (pdfHasVisuals(documentPlan.blocks))
          throw new DocumentRequestError(
            "PDF printing failed. A text-only fallback would lose the drawings. Retry the illustrated export.",
          );
        const fallback = buildPdf14FromDocumentPlanWithMeta(documentPlan);
        pdfBytes = fallback.bytes;
        usedUnicodeFallbackFont = fallback.usedUnicodeFallbackFont;
      }
      return this.#storePdf(
        {
          bytes: pdfBytes,
          plan: documentPlan,
          title: documentPlan.title,
          usedUnicodeFallbackFont,
        },
        taskId,
        requestId,
        [sha256(JSON.stringify(documentPlan))],
        rendererTag,
        signal,
        classification,
        layoutChecks,
      );
    }

    const parsedPlan = planned(writer, () => writer.parseDocumentPlan(raw));
    const repaired = writer.repairDocumentLayoutV1(parsedPlan, {
      maxPasses: 2,
    });
    const basePlan = repaired.valuesPreserved ? repaired.plan : parsedPlan;
    const plan =
      basePlan.kind === "document"
        ? await this.#attachDiagramImages(writer, basePlan, signal)
        : basePlan;
    const layoutChecks: string[] = [];
    if (repaired.repairedIssueCodes.length > 0 && repaired.valuesPreserved) {
      layoutChecks.push("layout_repaired");
    }
    if (repaired.unresolvedIssues.every((i) => i.severity !== "error")) {
      layoutChecks.push("layout_structural_checked");
    } else {
      for (const issue of repaired.unresolvedIssues) {
        if (issue.severity === "error") {
          layoutChecks.push(`layout_unresolved:${issue.code}`);
        }
      }
    }
    if (repaired.evidence.approximatePreview === "not_run") {
      layoutChecks.push("layout_preview_not_run");
    }
    if (repaired.evidence.actualRender === "not_run") {
      layoutChecks.push("layout_actual_render_not_run");
    }
    const file = await writer.buildOfficeFile(plan, {
      includePresentationCover: false,
    });
    return this.#store(
      file,
      taskId,
      requestId,
      [sha256(JSON.stringify(plan))],
      "Created",
      signal,
      classification,
      layoutChecks,
    );
  }

  /** Renders SVG org charts, flowcharts and process diagrams to crisp PNGs for Word files. */
  async #attachDiagramImages(
    writer: typeof OfficeWriterModule,
    plan: Extract<
      OfficeWriterModule.DocumentPlanV1,
      { readonly kind: "document" }
    >,
    signal?: AbortSignal,
    preserveAllDiagrams = false,
  ): Promise<
    Extract<OfficeWriterModule.DocumentPlanV1, { readonly kind: "document" }>
  > {
    const render = this.#renderHtmlToPng;
    const missingDrawing = preserveAllDiagrams
      ? "Could not render the drawing during PDF conversion. This attempt produced no illustrated PDF."
      : "Could not render the drawing for Word. Retry the export or create an illustrated PDF.";
    if (!render) {
      if (hasUnrenderedDiagram(plan.blocks, preserveAllDiagrams))
        throw new DocumentRequestError(missingDrawing);
      return plan;
    }
    const palette = writer.resolveDocumentPalette(
      plan.template,
      plan.palette,
      plan.brandProfile,
    );
    const rasteriseBlock = async (
      block: DocumentBlockV1,
    ): Promise<DocumentBlockV1> => {
      if (block.type === "appendix") {
        const inner: DocumentBlockV1[] = [];
        for (const child of block.blocks)
          inner.push(await rasteriseBlock(child));
        return { ...block, blocks: inner };
      }
      if (block.type !== "diagram" || block.renderedImageDataUrl) return block;
      const svg = writer.renderDiagramSvg(
        block.diagramType,
        block.steps,
        palette,
        block.title,
      );
      if (!svg) return block;
      try {
        const png = await render(
          writer.diagramSvgHtmlWrapper(svg),
          { height: 520, width: 920 },
          signal,
        );
        if (
          png &&
          png.byteLength > 0 &&
          png.byteLength <= 4 * 1024 * 1024 &&
          Buffer.from(png.subarray(0, 8)).equals(PNG_MAGIC)
        ) {
          return {
            ...block,
            renderedImageDataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
          };
        }
      } catch {
        // Fallback to clean structured Word step cards when PNG rasterisation fails.
      }
      return block;
    };
    // One hidden browser window at a time, even for a long manual.
    const nextBlocks: DocumentBlockV1[] = [];
    for (const block of plan.blocks) {
      signal?.throwIfAborted();
      nextBlocks.push(await rasteriseBlock(block));
    }
    if (hasUnrenderedDiagram(nextBlocks, preserveAllDiagrams))
      throw new DocumentRequestError(missingDrawing);
    return { ...plan, blocks: nextBlocks };
  }

  async edit(
    request: {
      readonly artifactId?: string;
      /** Whose name tracked changes and comments carry. */
      readonly author?: string;
      readonly checkInvoiceBusinessRules?: boolean;
      readonly fileId?: string;
      readonly operations: readonly JsonObject[];
      readonly schemaMap?: Readonly<Record<string, string>>;
      readonly schemaName?: string;
      readonly schemaVersion?: string;
      readonly title?: string;
      readonly trackChanges?: boolean;
      readonly xsd?: string;
    },
    conversationId: string,
    taskId: string,
    requestId: string,
    signal?: AbortSignal,
    /**
     * The classification of the chat run so far. The edited copy keeps the
     * higher of this and the source file's own classification (F01).
     */
    runClassification: DataClassification = "internal",
  ): Promise<DocumentOutcomeV1> {
    const attachedStructured = request.fileId
      ? this.files.structuredFile?.(conversationId, request.fileId)
      : undefined;
    const artifactStructured = request.artifactId
      ? this.documents.readStructuredArtifact?.(request.artifactId)
      : undefined;
    if (
      (attachedStructured && attachedStructured.format === "xml") ||
      (artifactStructured && artifactStructured.format === "xml")
    ) {
      return this.#editXml(
        {
          attached: attachedStructured && {
            ...attachedStructured,
            format: "xml",
          },
          artifact: artifactStructured,
          request,
        },
        taskId,
        requestId,
        signal,
        runClassification,
      );
    }
    const attached = request.fileId
      ? this.files.officeFile(conversationId, request.fileId)
      : undefined;
    const artifact = request.artifactId
      ? this.documents.officeArtifact(request.artifactId)
      : undefined;
    const source = attached ?? artifact;
    const form = source
      ? undefined
      : request.fileId
        ? this.files.viewableFile?.(conversationId, request.fileId)
        : this.documents.pdfArtifact?.(request.artifactId ?? "");
    if (form && !("mediaType" in form && form.mediaType !== "application/pdf"))
      return this.#fillPdfForm(
        {
          bytes: form.bytes,
          classification: higherClassification(
            form.classification ?? "confidential",
            runClassification,
          ),
          name:
            "displayName" in form
              ? form.displayName.replace(/\.pdf$/iu, "")
              : form.title,
          operations: request.operations,
          ...(request.title ? { title: request.title } : {}),
        },
        taskId,
        requestId,
        signal,
      );
    if (!source)
      throw new DocumentRequestError(
        request.fileId
          ? `There is no Word, PowerPoint, Excel or PDF file ${request.fileId} in this conversation.`
          : `There is no document ${request.artifactId ?? ""} to edit.`,
      );
    const writer = await import("@teyrin/office-writer");
    const operations: unknown[] = [];
    for (const operation of request.operations) {
      const blocks = operation["blocks"];
      if (
        source.format === "docx" &&
        (operation["op"] === "insert_after" ||
          operation["op"] === "append_blocks") &&
        Array.isArray(blocks) &&
        blocks.some(
          (block) =>
            block &&
            typeof block === "object" &&
            !Array.isArray(block) &&
            block["type"] === "diagram",
        )
      ) {
        const plan = planned(writer, () =>
          writer.parseDocumentPlan({ blocks, kind: "document", title: "Edit" }),
        );
        if (plan.kind === "document") {
          const illustrated = await this.#attachDiagramImages(
            writer,
            plan,
            signal,
          );
          operations.push({ ...operation, blocks: illustrated.blocks });
          continue;
        }
      }
      operations.push(operation);
    }
    const edited = planned(writer, () =>
      writer.editOfficeFile(source.bytes, source.format, operations, {
        reviewer: {
          author: request.author?.trim() || "Teyrin",
          date: new Date().toISOString(),
        },
        track: request.trackChanges === true,
      }),
    );
    const baseName = attached
      ? attached.displayName.replace(/\.(docx|pptx|xlsx)$/iu, "")
      : artifact!.title;
    const sourceClassification: DataClassification = attached
      ? (attached.classification ?? "confidential")
      : (artifact?.classification ?? "confidential");
    const stored = await this.#store(
      {
        bytes: edited.bytes,
        format: source.format,
        title:
          request.title ??
          `${baseName.replace(/\s+\(edited\)$/iu, "")} (edited)`,
      },
      taskId,
      requestId,
      [sha256(source.bytes)],
      "Saved an edited copy as",
      signal,
      higherClassification(sourceClassification, runClassification),
    );
    return {
      ...stored,
      message: `${edited.changes.join(" ")}\n${stored.message}`,
    };
  }

  /** Fills in a PDF form's own fields, or prints answers beside its words. */
  async #fillPdfForm(
    form: {
      readonly bytes: Uint8Array;
      readonly classification: DataClassification;
      readonly name: string;
      readonly operations: readonly JsonObject[];
      readonly title?: string;
    },
    taskId: string,
    requestId: string,
    signal: AbortSignal | undefined,
  ): Promise<DocumentOutcomeV1> {
    const writer = await import("@teyrin/office-writer");
    const fields: { readonly name: string; readonly value: string }[] = [];
    const texts: PdfTextV1[] = [];
    form.operations.forEach((operation, index) => {
      const where = `operations[${index}]`;
      if (operation["op"] === "fill_fields")
        fields.push(
          ...planned(writer, () =>
            writer.parseFields(operation["fields"], where),
          ),
        );
      else if (operation["op"] === "place_text") {
        const { find, left, page, text, top } = operation;
        if (typeof text !== "string" || !text.trim() || text.length > 4_000)
          throw new DocumentRequestError(`${where} needs text to print.`);
        const spot = typeof left === "number" && typeof top === "number";
        if (!(typeof find === "string" && find.trim()) && !spot)
          throw new DocumentRequestError(
            `${where} needs find (the printed words it goes after), or page, left and top.`,
          );
        texts.push({
          ...(typeof find === "string" && find.trim()
            ? { find }
            : { left: left as number, top: top as number }),
          ...(typeof page === "number" ? { page } : {}),
          text,
        });
      } else
        throw new DocumentRequestError(
          `A PDF can only be filled in. Put every answer in one operation, such as {"op":"fill_fields","fields":[{"name":"company","value":"…"}]}, with the names files.read listed. If it lists none, use place_text. For any other change, make a new document.`,
        );
    });
    if (!this.#fillPdf)
      throw new DocumentRequestError("PDF forms can't be filled in here.");
    const done = await this.#fillPdf(form.bytes, { fields, texts }, signal);
    if (signal?.aborted) throw new Error("Filling in the form was cancelled.");
    if (!done)
      throw new DocumentRequestError(
        "This PDF could not be filled in: it may be damaged or locked with a password.",
      );
    const trouble = [
      ...(done.missing.length
        ? [`Not found on the form: ${done.missing.join("; ")}.`]
        : []),
      ...done.problems.map((one) => `${one}.`),
    ];
    if (!done.bytes)
      throw new DocumentRequestError(
        [
          "Nothing was filled in.",
          ...trouble,
          done.names.length
            ? `The form's fields are: ${done.names.slice(0, 150).join("; ")}.`
            : "This PDF has no form fields: use place_text.",
        ].join(" "),
      );
    const title = form.title ?? `${form.name} (filled in)`;
    const kept = await this.#keepPdf(
      {
        bytes: done.bytes,
        fileName: safeArtifactFileName(title, "pdf"),
        title,
      },
      {
        classification: form.classification,
        requestId,
        signal,
        sourceHashes: [sha256(form.bytes)],
        taskId,
      },
    );
    return {
      artifactId: kept.artifactId,
      artifactLocators: kept.artifactLocators,
      bytes: done.bytes,
      checks: ["form_filled"],
      classification: form.classification,
      fileName: safeArtifactFileName(title, "pdf"),
      ...(kept.images.length ? { images: kept.images } : {}),
      kind: "pdf",
      message: [
        `Saved a filled-in copy as "${title}" (artifactId: ${kept.artifactId}): ${done.filled} fields filled in${done.placed ? `, ${done.placed} answers printed on the page` : ""}.`,
        ...trouble,
        ...(fields.some((one) => /[^\n\u0020-\u00ff]/u.test(one.value))
          ? [
              "Some answers use letters that a few PDF readers don't draw inside form fields: suggest opening it in a browser or Adobe Reader to check before sending.",
            ]
          : []),
        "Look at the pages to see that every answer fits its space. Tell the person what was left empty, and that they need to check it and sign it themselves.",
      ].join("\n"),
      mimeType: "application/pdf",
    };
  }

  /**
   * A quote, invoice, application for payment or bill of quantities. The
   * model gives quantities, prices and rates; every total is worked out here.
   */
  async priced(
    raw: JsonObject,
    taskId: string,
    requestId: string,
    signal?: AbortSignal,
    classification: DataClassification = "confidential",
  ): Promise<DocumentOutcomeV1> {
    const writer = await import("@teyrin/office-writer");
    const { artifactId, clear, formats, ...changes } = raw;
    const wanted = Array.isArray(formats) ? formats : [];
    const given: Record<string, unknown> = {
      ...changes,
      ...Object.fromEntries(
        (Array.isArray(clear) ? clear : []).map((name) => [String(name), null]),
      ),
    };
    let level = classification;
    let request: Readonly<Record<string, unknown>> = given;
    let manualMergeBase:
      | {
          readonly baselineBytes: Uint8Array;
          readonly currentBytes: Uint8Array;
        }
      | undefined;
    let preservedManualEditsCount = 0;
    if (artifactId === undefined) needsLanguage(given);
    if (artifactId !== undefined) {
      const source =
        typeof artifactId === "string"
          ? this.documents.officeArtifact(artifactId)
          : undefined;
      if (source?.format !== "xlsx")
        throw new DocumentRequestError(
          "There is no such document. Give the artifactId of its Excel workbook.",
        );
      const earlier = writer.readPricedRequest(source.bytes);
      if (earlier) {
        level = highest([
          classification,
          source.classification ?? "confidential",
        ]);
        request = planned(writer, () =>
          writer.revisePriced(earlier.request, given),
        );
      } else {
        const workbookState = writer.readPricedWorkbookState(source.bytes);
        if (!workbookState)
          throw new DocumentRequestError(
            "That workbook was not made with documents.priced. Read it, then give the whole document again without artifactId.",
          );
        level = highest([
          classification,
          source.classification ?? "confidential",
        ]);
        request = planned(writer, () =>
          writer.revisePriced(workbookState.request, given),
        );
        manualMergeBase = {
          baselineBytes: workbookState.baselineBytes,
          currentBytes: source.bytes,
        };
      }
    }
    // Where neither is said, go by where this computer is.
    const here = this.#country?.();
    let assumed = "";
    if (here && request["country"] === undefined) {
      const usual = writer.currencyOf(here);
      const said = request["currency"];
      if (said === undefined && usual) {
        assumed = `The currency, ${usual}, was taken from this computer's region: say so.`;
        request = { ...request, country: here };
      } else if (typeof said === "string" && said.toUpperCase() === usual)
        request = { ...request, country: here };
    }
    const priced = planned(writer, () =>
      writer.pricePlan(writer.parsePricedPlan(request)),
    );
    const { plan } = priced;
    const title = writer.pricedName(plan, " ");
    const copyOf =
      typeof artifactId === "string" &&
      wanted.length > 0 &&
      Object.keys(given).length === 0
        ? artifactId
        : undefined;
    const wants = (format: string) => !copyOf || wanted.includes(format);
    const hash = sha256(JSON.stringify(request));
    const made: string[] = [];
    const locators: ChatRunArtifactLocatorV1[] = [];
    let images: readonly ImageContentBlock[] = [];
    let main: Pick<
      DocumentOutcomeV1,
      "bytes" | "fileName" | "kind" | "mimeType"
    > = {};
    let workbookId = copyOf ?? "";
    const printed = wants("pdf")
      ? await this.#renderHtmlToPdf?.(
          writer.buildPricedHtml(priced),
          writer.pricedPrintChrome(priced),
          signal,
        ).catch(() => undefined)
      : undefined;
    if (signal?.aborted) throw new Error("The document was cancelled.");
    if (isValidPdfBytes(printed)) {
      const fileName = safeArtifactFileName(title, "pdf");
      const kept = await this.#keepPdf(
        { bytes: printed, fileName, title },
        {
          classification: level,
          requestId,
          signal,
          sourceHashes: [hash],
          taskId,
        },
      );
      locators.push(...kept.artifactLocators);
      images = kept.images;
      made.push(`PDF (artifactId: ${kept.artifactId})`);
      main = {
        bytes: printed,
        fileName,
        kind: "pdf",
        mimeType: "application/pdf",
      };
    }
    if (wants("xlsx")) {
      let bytes = writer.buildPricedWorkbook(priced, request);
      if (manualMergeBase) {
        const merged = writer.mergePricedRevision(
          manualMergeBase.baselineBytes,
          manualMergeBase.currentBytes,
          bytes,
        );
        if (merged.conflicts.length > 0) {
          const details = merged.conflicts
            .slice(0, 5)
            .map(
              (c) =>
                `${c.sheetName}!${c.cellRef} (manual: ${String(c.manualValue ?? "blank")} vs revised: ${String(c.incomingValue ?? "blank")})`,
            )
            .join(", ");
          throw new DocumentRequestError(
            `Revision stopped to protect manual edits with conflicting changes in: ${details}. Confirm which value should win before revising.`,
          );
        }
        bytes = merged.mergedBytes;
        preservedManualEditsCount = merged.preservedManualEdits.length;
      }
      const kept = await this.#store(
        { bytes, format: "xlsx", title },
        taskId,
        requestId,
        [hash],
        "Created",
        signal,
        level,
      );
      workbookId = kept.artifactId ?? workbookId;
      locators.push(...kept.artifactLocators);
      made.push(
        `Excel workbook with live formulas (artifactId: ${workbookId})`,
      );
      if (!main.bytes)
        main = {
          bytes,
          fileName: safeArtifactFileName(title, "xlsx"),
          kind: "spreadsheet",
        };
    }
    if (wanted.includes("docx")) {
      const file = await writer.buildOfficeFile(writer.pricedWordPlan(priced));
      const kept = await this.#store(
        { bytes: file.bytes, format: "docx", title },
        taskId,
        requestId,
        [hash],
        "Created",
        signal,
        level,
      );
      locators.push(...kept.artifactLocators);
      made.push(`Word document (artifactId: ${kept.artifactId})`);
      if (!main.bytes)
        main = {
          bytes: file.bytes,
          fileName: safeArtifactFileName(title, "docx"),
          kind: "document",
        };
    }
    const untranslated =
      plan.language && !/^en\b/iu.test(plan.language)
        ? writer.PRICED_LABELS.filter(
            (label, at) =>
              !plan.labels[label] && (at > 5 || label === plan.title),
          )
        : [];
    const message = [
      `Made "${title}": ${made.join("; ")}.${isValidPdfBytes(printed) || !wants("pdf") ? "" : " The PDF could not be drawn."}`,
      ...(assumed ? [assumed] : []),
      ...(preservedManualEditsCount > 0
        ? [
            `Preserved ${preservedManualEditsCount} unrelated manual cell edit${preservedManualEditsCount === 1 ? "" : "s"} from the previous workbook.`,
          ]
        : []),
      ...(priced.points.length
        ? [`Points to check:\n- ${priced.points.join("\n- ")}`]
        : []),
      ...(untranslated.length
        ? [
            `These words are still in English where they are printed; give them in labels: ${untranslated.join(", ")}.`,
          ]
        : []),
      ...(plan.kind === "invoice" || plan.kind === "credit_note"
        ? [
            "This is a printed document, not a structured e-invoice. If the seller's country requires those, tell the person to send it through their approved e-invoicing system.",
          ]
        : []),
      `Tell the person the total, what is still missing and any points to check. To change it, call documents.priced with artifactId ${workbookId} and only what changes.`,
      ...writer.describePriced(priced),
    ].join("\n");
    return {
      ...(workbookId ? { artifactId: workbookId } : {}),
      artifactLocators: locators,
      checks: [
        "totals_calculated",
        ...(images.length ? ["page_rendered"] : []),
      ],
      classification: level,
      ...(images.length ? { images } : {}),
      ...main,
      message,
    };
  }

  /**
   * Compares multiple supplier quotations using exact BigInt minor-unit
   * arithmetic, producing a live-formula 4-tab Excel workbook, a Word decision
   * brief, and draft-only clarification questions.
   */
  public async compareQuotes(
    given: JsonObject,
    taskId: string,
    requestId: string,
    signal: AbortSignal | undefined,
    classification: DataClassification = "internal",
  ): Promise<DocumentOutcomeV1> {
    const writer = await import("@teyrin/office-writer");
    const projectTitle =
      typeof given["projectTitle"] === "string" &&
      given["projectTitle"].trim().length > 0
        ? given["projectTitle"].trim().slice(0, 200)
        : "Supplier Quote Comparison";
    const currency =
      typeof given["currency"] === "string" && given["currency"].trim()
        ? given["currency"].trim().toUpperCase().slice(0, 8)
        : "";
    const decimals = writer.currencyDecimals(currency || "GBP");
    const scale = 10 ** Math.max(0, decimals);
    const rawSuppliers = Array.isArray(given["suppliers"])
      ? given["suppliers"]
      : [];
    if (rawSuppliers.length === 0) {
      throw new DocumentRequestError(
        "Give at least two supplier quotes in suppliers[].",
      );
    }
    const asRecord = (value: unknown): Record<string, unknown> | undefined =>
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    const rawExpected: readonly unknown[] = Array.isArray(
      given["expectedScopeItems"],
    )
      ? given["expectedScopeItems"]
      : [];
    const expectedScopeItems = rawExpected
      .map(asRecord)
      .filter((entry): entry is Record<string, unknown> => entry !== undefined)
      .map((entry, idx) => ({
        id:
          typeof entry["id"] === "string" && entry["id"].trim()
            ? entry["id"].trim()
            : `scope_${idx + 1}`,
        label:
          typeof entry["label"] === "string" && entry["label"].trim()
            ? entry["label"].trim()
            : `Scope item ${idx + 1}`,
      }));

    const suppliers = normaliseQuoteComparisonSuppliers(
      rawSuppliers as readonly unknown[],
      scale,
    );

    const result = writer.evaluateQuoteComparison({
      currency,
      ...(expectedScopeItems.length > 0 ? { expectedScopeItems } : {}),
      projectTitle,
      suppliers,
    });
    const hash = createHash("sha256")
      .update(JSON.stringify(given))
      .digest("hex");
    const locators: ChatRunArtifactLocatorV1[] = [];
    const made: string[] = [];

    const xlsxBytes = writer.buildQuoteComparisonWorkbook(result);
    const keptWorkbook = await this.#store(
      {
        bytes: xlsxBytes,
        format: "xlsx",
        title: `${projectTitle} — Quote Comparison`,
      },
      taskId,
      requestId,
      [hash],
      "Created",
      signal,
      classification,
    );
    locators.push(...keptWorkbook.artifactLocators);
    made.push(
      `Live-formula 4-tab Excel comparison workbook (revision ${result.revisionId}, artifactId: ${keptWorkbook.artifactId})`,
    );

    const briefDoc = await writer.buildOfficeFile(
      writer.parseDocumentPlan(writer.buildQuoteComparisonBriefPlan(result)),
    );
    const keptBrief = await this.#store(
      {
        bytes: briefDoc.bytes,
        format: "docx",
        title: `${projectTitle} — Quote Comparison Brief`,
      },
      taskId,
      requestId,
      [hash],
      "Created",
      signal,
      classification,
    );
    locators.push(...keptBrief.artifactLocators);
    made.push(
      `Word decision brief (snapshot of ${result.revisionId}, artifactId: ${keptBrief.artifactId})`,
    );

    const questionsText = writer.buildDraftClarificationQuestions(result);
    const leaderNames = result.leaderIds
      .map(
        (id) => result.suppliers.find((s) => s.supplierId === id)?.supplierName,
      )
      .filter(Boolean);
    const verdictLine = result.rankingBlocked
      ? `Ranking paused: ${result.blockingReasons.join(" ")}`
      : result.isTie
        ? `Tie on adjusted total between ${leaderNames.join(" and ")}.`
        : `Lowest adjusted total: ${leaderNames[0] ?? "Unknown"}${
            result.winningGapMinor !== null
              ? ` (leads by ${writer.formatMinorMoney(result.winningGapMinor, result.currency, result.decimals)}).`
              : "."
          }`;
    const summaryLines = result.suppliers.map(
      (s) =>
        `- ${s.supplierName}: confirmed ${writer.formatMinorMoney(s.confirmedTotalMinor, result.currency, result.decimals)}, inferred ${writer.formatMinorMoney(s.inferredTotalMinor, result.currency, result.decimals)}, adjusted ${
          s.adjustedTotalMinor === null
            ? "Unresolved"
            : writer.formatMinorMoney(
                s.adjustedTotalMinor,
                result.currency,
                result.decimals,
              )
        } (${s.statusLabel})`,
    );
    const message = [
      `Made "${projectTitle}": ${made.join("; ")}.`,
      verdictLine,
      ...summaryLines,
      ...(result.draftClarificationQuestions.length > 0
        ? ["", questionsText]
        : []),
    ].join("\n");

    return {
      ...(keptWorkbook.artifactId
        ? { artifactId: keptWorkbook.artifactId }
        : {}),
      artifactLocators: locators,
      bytes: xlsxBytes,
      checks: ["totals_calculated", "quote_comparison_verified"],
      classification,
      fileName: safeArtifactFileName(
        `${projectTitle} — Quote Comparison`,
        "xlsx",
      ),
      kind: "spreadsheet",
      message,
    };
  }

  /** Stores a finished PDF and draws its first pages. */
  async #keepPdf(
    file: {
      readonly bytes: Uint8Array;
      readonly fileName: string;
      readonly title: string;
    },
    options: {
      readonly classification: DataClassification;
      readonly requestId: string;
      readonly signal: AbortSignal | undefined;
      readonly sourceHashes: readonly string[];
      readonly taskId: string;
    },
  ): Promise<{
    readonly artifactId: string;
    readonly artifactLocators: readonly ChatRunArtifactLocatorV1[];
    readonly images: readonly ImageContentBlock[];
  }> {
    let artifactId: string;
    let artifactLocators: readonly ChatRunArtifactLocatorV1[];
    let images: readonly ImageContentBlock[] = [];

    if (this.documents.createPdfArtifact) {
      const before = new Set(
        this.documents
          .artifactLocatorsForTask(options.taskId)
          .map((locator) => locator.versionId),
      );
      const view = await this.documents.createPdfArtifact(
        {
          bytes: file.bytes,
          fileName: file.fileName,
          mimeType: "application/pdf",
          title: file.title,
        },
        {
          classification: options.classification,
          lifecycle: {
            externallyOwnedLifecycle: true,
            requestId: `${options.requestId}_pdf_${randomUUID()}`,
            taskId: options.taskId,
          },
          ...(options.signal ? { signal: options.signal } : {}),
          sourceHashes: options.sourceHashes,
        },
      );
      artifactId = view.artifactId;
      artifactLocators = this.documents
        .artifactLocatorsForTask(options.taskId)
        .filter((locator) => !before.has(locator.versionId));
      const rawPreviews =
        this.documents.officeArtifactPreviews?.(view.artifactId) ??
        previewFromDataUrl(view.previewDataUrl);
      images = buildPreviewImageBlocks(rawPreviews);
    } else {
      artifactId = `artifact_${randomUUID()}`;
      const versionId = `version_${randomUUID()}`;
      artifactLocators = [
        {
          artifactId,
          contentHash: sha256(file.bytes),
          taskId: options.taskId,
          versionId,
        },
      ];
    }
    return { artifactId, artifactLocators, images };
  }

  async #keepStructured(
    file: {
      readonly bytes: Uint8Array;
      readonly fileName: string;
      readonly format: StructuredArtifactFormatV1;
      readonly mimeType: string;
      readonly title: string;
    },
    options: {
      readonly classification: DataClassification;
      readonly requestId: string;
      readonly taskId: string;
    },
  ): Promise<{
    readonly artifactId: string;
    readonly artifactLocators: readonly ChatRunArtifactLocatorV1[];
  }> {
    let artifactId: string;
    let artifactLocators: readonly ChatRunArtifactLocatorV1[];
    if (this.documents.createStructuredArtifact) {
      const before = new Set(
        this.documents
          .artifactLocatorsForTask(options.taskId)
          .map((locator) => locator.versionId),
      );
      const view = await this.documents.createStructuredArtifact(file, {
        classification: options.classification,
        lifecycle: {
          externallyOwnedLifecycle: true,
          requestId: `${options.requestId}_${file.format}_${randomUUID()}`,
          taskId: options.taskId,
        },
        sourceHashes: [sha256(file.bytes)],
      });
      artifactId = view.artifactId;
      artifactLocators = this.documents
        .artifactLocatorsForTask(options.taskId)
        .filter((locator) => !before.has(locator.versionId));
    } else {
      artifactId = `artifact_${randomUUID()}`;
      artifactLocators = [
        {
          artifactId,
          contentHash: sha256(file.bytes),
          taskId: options.taskId,
          versionId: `version_${randomUUID()}`,
        },
      ];
    }
    return { artifactId, artifactLocators };
  }

  /** An attached Project XML or P6 programme as a list of activities, if it is one. */
  async programmeText(
    conversationId: string,
    fileId: string,
    fromPart: number,
  ): Promise<string | undefined> {
    const file = this.files.structuredFile?.(conversationId, fileId);
    return file ? this.#programmeText(file.bytes, fromPart) : undefined;
  }

  async #programmeText(
    bytes: Uint8Array,
    fromPart: number,
  ): Promise<string | undefined> {
    const writer = await import("@teyrin/office-writer");
    try {
      const read = await readProgrammeFile(writer, bytes);
      if (!read) return undefined;
      const { leftOut, request } = read;
      const programme = writer.scheduleProgramme(
        writer.parseProgrammePlan(request),
      );
      const text = [
        `${programme.plan.title}: a programme of ${programme.tasks.length} lines, ${writer.isoDay(Math.floor(programme.start / writer.DAY))} to ${writer.isoDay(Math.floor(programme.finish / writer.DAY))}. Dates are worked out again from its durations and links. Change it with documents.programme.`,
        ...(leftOut.length ? [`Not carried: ${leftOut.join("; ")}.`] : []),
        ...writer.describeProgramme(programme),
      ].join("\n");
      const from = (fromPart - 1) * PROGRAMME_PART_CHARS;
      const more = text.length > from + PROGRAMME_PART_CHARS;
      return `${text.slice(from, from + PROGRAMME_PART_CHARS)}${more ? `\n[more: read again with fromPart ${fromPart + 1}]` : ""}`;
    } catch {
      // Still readable as plain text.
      return undefined;
    }
  }

  /**
   * A construction or project programme. The model gives activities,
   * durations and links; dates, float and the critical path are worked out
   * here. Saved for Microsoft Project, Asta and P6, with a bar chart.
   */
  async programme(
    raw: JsonObject,
    conversationId: string,
    taskId: string,
    requestId: string,
    signal?: AbortSignal,
    classification: DataClassification = "confidential",
  ): Promise<DocumentOutcomeV1> {
    const writer = await import("@teyrin/office-writer");
    const { artifactId, fileId, formats, ...given } = raw;
    const wanted = Array.isArray(formats) ? formats : [];
    let level = classification;
    let leftOut: readonly string[] = [];
    let request: Readonly<Record<string, unknown>> = given;
    planned(writer, () =>
      writer.checkProgrammeRequest(
        given,
        artifactId === undefined && fileId === undefined,
      ),
    );
    if (artifactId === undefined && fileId === undefined) needsLanguage(given);
    if (artifactId !== undefined || fileId !== undefined) {
      const source =
        typeof artifactId === "string"
          ? this.documents.readStructuredArtifact?.(artifactId)
          : typeof fileId === "string"
            ? this.files.structuredFile?.(conversationId, fileId)
            : undefined;
      if (!source)
        throw new DocumentRequestError(
          "There is no such programme. Give the artifactId of its Project XML file, or the fileId of an attached Project XML or P6 XER file.",
        );
      level = highest([
        classification,
        source.classification ?? "confidential",
      ]);
      let read: Awaited<ReturnType<typeof readProgrammeFile>>;
      try {
        read = await readProgrammeFile(writer, source.bytes);
      } catch (error) {
        planned(writer, () => {
          throw error;
        });
      }
      request = planned(writer, () => {
        if (!read)
          throw new DocumentRequestError(
            "That file is not a Microsoft Project XML or Primavera P6 XER programme.",
          );
        leftOut = read.leftOut;
        return writer.reviseProgramme(read.request, given);
      });
    }
    const programme = planned(writer, () =>
      writer.scheduleProgramme(writer.parseProgrammePlan(request)),
    );
    const { title } = programme.plan;
    const options = { classification: level, requestId, taskId };
    const made: string[] = [];
    const locators: ChatRunArtifactLocatorV1[] = [];
    // Another copy of an unchanged programme needs no new Project file.
    const copyOf =
      typeof artifactId === "string" &&
      wanted.length > 0 &&
      Object.keys(given).length === 0
        ? artifactId
        : undefined;
    const wants = (format: string) => !copyOf || wanted.includes(format);
    const xml = new Uint8Array(
      Buffer.from(writer.buildProjectXml(programme), "utf8"),
    );
    let projectId = copyOf ?? "";
    if (wants("project_xml")) {
      const project = await this.#keepStructured(
        {
          bytes: xml,
          fileName: safeArtifactFileName(title, "xml"),
          format: "xml",
          mimeType: "application/xml",
          title,
        },
        options,
      );
      projectId = project.artifactId;
      locators.push(...project.artifactLocators);
      made.push(
        `Project XML for Microsoft Project, Asta Powerproject and P6 (artifactId: ${projectId})`,
      );
    }
    if (wanted.includes("p6_xer")) {
      const xer = await this.#keepStructured(
        {
          bytes: writer.buildPrimaveraXer(programme),
          fileName: safeArtifactFileName(title, "xer"),
          format: "xer",
          mimeType: "application/octet-stream",
          title,
        },
        options,
      );
      locators.push(...xer.artifactLocators);
      made.push(
        "Primavera P6 XER" +
          (programme.tasks.every((one) =>
            writer.fitsWindowsLatin1(`${one.task.id}${one.task.name}`),
          )
            ? ""
            : " (this format cannot hold some of the letters in the names and shows ? for them: tell the person to import the Project XML into P6 instead)"),
      );
    }
    if (wanted.includes("xlsx")) {
      const workbook = await this.#store(
        {
          bytes: writer.buildProgrammeWorkbook(programme),
          format: "xlsx",
          title,
        },
        taskId,
        requestId,
        [sha256(xml)],
        "Created",
        signal,
        level,
      );
      locators.push(...workbook.artifactLocators);
      made.push(
        `Excel workbook with a Gantt chart (artifactId: ${workbook.artifactId})`,
      );
    }
    let images: readonly ImageContentBlock[] = [];
    const printed = wants("pdf")
      ? await this.#renderHtmlToPdf?.(
          writer.buildProgrammeHtml(programme),
          writer.programmePrintChrome(programme.plan),
          signal,
        ).catch(() => undefined)
      : undefined;
    if (signal?.aborted) throw new Error("Programme creation was cancelled.");
    if (isValidPdfBytes(printed)) {
      const chart = await this.#keepPdf(
        {
          bytes: printed,
          fileName: safeArtifactFileName(title, "pdf"),
          title,
        },
        { ...options, signal, sourceHashes: [sha256(xml)] },
      );
      locators.push(...chart.artifactLocators);
      images = chart.images;
      made.push("A3 Gantt chart PDF");
    }
    const day = (minute: number) =>
      writer.isoDay(Math.floor(minute / writer.DAY));
    const critical = programme.tasks.filter(
      (one) => (one.critical || one.driving) && !one.group,
    );
    const message = [
      `Made "${title}": ${made.join("; ")}.${isValidPdfBytes(printed) || !wants("pdf") ? "" : " The Gantt chart PDF could not be drawn."}`,
      `Starts ${day(programme.start)}, finishes ${day(programme.finish)}, ${programme.tasks.filter((one) => !one.group).length} activities.`,
      `Critical path: ${critical
        .slice(0, 40)
        .map((one) => one.task.id)
        .join(", ")}${critical.length > 40 ? " and more" : ""}.`,
      ...(leftOut.length
        ? [`Not carried over from the original: ${leftOut.join("; ")}.`]
        : []),
      ...(programme.warnings.length
        ? [`Points to check:\n- ${programme.warnings.join("\n- ")}`]
        : []),
      `Tell the person the finish date, what drives it, your assumptions and any points left to check. To change it, call documents.programme with artifactId ${projectId} and only what changes${programme.plan.language ? ", with language and labels again" : ""}.`,
      `Activities:\n${writer.describeProgramme(programme).join("\n")}`,
    ].join("\n");
    return {
      artifactId: projectId,
      artifactLocators: locators,
      bytes: xml,
      checks: [
        "programme_scheduled",
        ...(images.length ? ["page_rendered"] : []),
      ],
      classification: level,
      fileName: safeArtifactFileName(title, "xml"),
      ...(images.length ? { images } : {}),
      kind: "xml",
      message,
      mimeType: "application/xml",
    };
  }

  async #storePdf(
    input: {
      readonly bytes: Uint8Array;
      readonly plan: {
        readonly blocks: readonly DocumentBlockV1[];
        readonly subtitle?: string;
        readonly title: string;
      };
      readonly title: string;
      readonly usedUnicodeFallbackFont?: boolean;
    },
    taskId: string,
    requestId: string,
    sourceHashes: readonly string[],
    rendererTag: PdfRendererTagV1,
    signal?: AbortSignal,
    classification: DataClassification = "confidential",
    extraChecks: readonly string[] = [],
  ): Promise<DocumentOutcomeV1> {
    const fileName = safeArtifactFileName(input.title, "pdf");
    const preview = summarizePlanForPreview(input.plan);
    const readbackChecks: string[] = [];
    try {
      const extraction = await import("@teyrin/file-extraction");
      const read = await extraction.extractFile(input.bytes, "application/pdf");
      if (read.status === "extracted") {
        const extractedText = read.units.map((unit) => unit.text).join("\n");
        const unicodeTokens = collectNonWinAnsiTokens(input.plan);
        const allUnicodeSurvived = unicodeTokens.every((token) =>
          extractedText.includes(token),
        );
        if (extractedText.trim().length > 0 && allUnicodeSurvived) {
          readbackChecks.push("pdf_text_verified");
        } else if (!allUnicodeSurvived) {
          readbackChecks.push("pdf_unicode_check_warning");
        }
      }
      const extractedPages =
        read.status === "extracted" ? read.units.map((u) => u.text) : undefined;
      try {
        const writer = await import("@teyrin/office-writer");
        const audit = writer.auditDeliverableArtifactV1({
          bytes: input.bytes,
          ...(extractedPages ? { extractedPages } : {}),
          format: "pdf",
          plan: {
            blocks: input.plan.blocks,
            kind: "document",
            ...(input.plan.subtitle ? { subtitle: input.plan.subtitle } : {}),
            title: input.plan.title,
          },
          renderFidelity:
            rendererTag === "chromium_pdf"
              ? "exact_rendered"
              : "structural_only",
        });
        readbackChecks.push(...audit.checks);
        for (const issue of audit.issues) {
          if (issue.severity === "error") {
            readbackChecks.push(`quality_audit_warning:${issue.code}`);
          }
        }
      } catch {
        // Keep primary structure checks if audit fails to load.
      }
    } catch {
      // Leave readback check absent if PDF text extractor is unavailable.
    }
    const structureChecks = [
      "pdf_header_valid",
      "pdf_cross_reference_valid",
      rendererTag,
      "structure_valid",
      ...(input.usedUnicodeFallbackFont
        ? ["pdf_fallback_unicode_unembedded"]
        : []),
      ...extraChecks,
      ...readbackChecks,
    ] as const;

    const { artifactId, artifactLocators, images } = await this.#keepPdf(
      { bytes: input.bytes, fileName, title: input.title },
      { classification, requestId, signal, sourceHashes, taskId },
    );

    const checks =
      images.length > 0
        ? [...structureChecks, "page_rendered"]
        : structureChecks;
    return {
      artifactId,
      artifactLocators,
      bytes: input.bytes,
      checks,
      classification,
      fileName,
      ...(images.length > 0 ? { images } : {}),
      kind: "pdf",
      message: `Created "${input.title}" (PDF, ${fileName}, artifactId: ${artifactId}, kind: pdf). The PDF structure was checked and the file is attached.${images.length > 0 ? " Page previews are attached." : ""} To verify a specific drawing, image or page, call documents.read with its artifactId and viewPage. Structure and extracted text do not establish what is visible.\n\n${CONTENT_CHECK_CUE}\n\nPreview:\n${preview}`,
      mimeType: "application/pdf",
      preview,
    };
  }

  async #store(
    file: {
      readonly bytes: Uint8Array;
      readonly format: OfficeFormat;
      readonly title: string;
    },
    taskId: string,
    requestId: string,
    sourceHashes: readonly string[],
    verb: string,
    signal?: AbortSignal,
    classification: DataClassification = "confidential",
    extraChecks: readonly string[] = [],
  ): Promise<DocumentOutcomeV1> {
    const before = new Set(
      this.documents
        .artifactLocatorsForTask(taskId)
        .map((locator) => locator.versionId),
    );
    const lifecycle = {
      externallyOwnedLifecycle: true,
      requestId: `${requestId}_document_${randomUUID()}`,
      taskId,
    } as const;
    const extraction = await import("@teyrin/file-extraction");
    const read = await extraction.extractFile(
      file.bytes,
      extraction.detectMediaType(`document.${file.format}`, file.bytes),
    );
    // Preserve caller-supplied conversation classification (or confidential
    // default when editing user files) so documents never downgrade data.
    const inApp = await this.#storeInApp(
      file,
      read,
      extraction.inspectOfficePackage,
      { classification, lifecycle, sourceHashes },
      signal,
    );
    const view =
      inApp?.view ??
      (await this.documents.createOfficeArtifact(file, {
        classification,
        lifecycle,
        ...(signal ? { signal } : {}),
        sourceHashes,
      }));
    const rawOutline = read.units
      .map(
        (unit) =>
          `${unit.label}: ${unit.text.replace(/\s+/gu, " ").slice(0, 180)}`,
      )
      .join("\n");
    const preview = capDocumentPreview(
      rawOutline,
      MAX_DOCUMENT_TOOL_PREVIEW_CHARS,
    );
    const fileName = safeArtifactFileName(view.title, file.format);
    const kind = formatToKind(file.format);
    const rawChecks = inApp?.checks ?? ["structure_valid", "page_rendered"];
    const auditChecks: string[] = [];
    try {
      const writer = await import("@teyrin/office-writer");
      const audit = writer.auditDeliverableArtifactV1({
        bytes: file.bytes,
        format: file.format,
        renderFidelity: inApp ? "approximate_preview" : "exact_rendered",
      });
      auditChecks.push(...audit.checks);
      for (const issue of audit.issues) {
        if (issue.severity === "error") {
          auditChecks.push(`quality_audit_warning:${issue.code}`);
        }
      }
    } catch {
      // Keep primary Office structure checks if quality audit is unavailable.
    }
    const checks = [...new Set([...rawChecks, ...extraChecks, ...auditChecks])];
    const rawPreviews =
      this.documents.officeArtifactPreviews?.(view.artifactId) ??
      previewFromDataUrl(view.previewDataUrl);
    const images = buildPreviewImageBlocks(rawPreviews);
    const visualNote =
      images.length > 0
        ? `\n\n${inApp ? APPROXIMATE_PREVIEW_CUE : VISUAL_INSPECTION_CUE}`
        : "";
    return {
      artifactId: view.artifactId,
      artifactLocators: this.documents
        .artifactLocatorsForTask(taskId)
        .filter((locator) => !before.has(locator.versionId)),
      bytes: file.bytes,
      checks,
      classification,
      fileName,
      ...(images.length > 0 ? { images } : {}),
      kind,
      message: `${verb} "${view.title}" (${file.format.toUpperCase()}, ${read.summary}). File: ${fileName} (artifactId: ${view.artifactId}, kind: ${kind}). ${
        inApp
          ? images.length > 0
            ? `Teyrin checked the file (${checks.join(", ")}) and drew the preview images from its extracted content (approximate preview, so they show what it contains rather than Office's exact page layout). It is attached to your answer.`
            : `Teyrin checked the file (${checks.join(", ")}) and attached it to your answer. Image previews are unavailable. The text preview is below.`
          : `It passed the structure and render checks (${checks.join(", ")}) and is attached to your answer.`
      }${visualNote}${verb === "Created" ? `\n\n${CONTENT_CHECK_CUE}\n` : ""}\nPreview:\n${preview}`,
      mimeType: formatToMimeType(file.format),
      preview,
    };
  }

  /**
   * Checks and previews an Office file in-app and stores it (M10): no
   * sandbox, no LibreOffice. If previews are unavailable, the checked file
   * still reaches the user with its extracted text preview.
   */
  async #storeInApp(
    file: {
      readonly bytes: Uint8Array;
      readonly format: OfficeFormat;
      readonly title: string;
    },
    read: {
      readonly status: string;
      readonly units: readonly ExtractedUnit[];
    },
    inspect: (bytes: Uint8Array) => {
      readonly activeContent: boolean;
      readonly externalRelationships: boolean;
    },
    options: {
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly sourceHashes: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly checks: readonly string[];
        readonly view: DesktopArtifactViewV1;
      }
    | undefined
  > {
    const render = this.#renderHtmlToPng;
    const store = this.documents.storeOfficeArtifact?.bind(this.documents);
    if (!store) return undefined;
    let inspected;
    try {
      inspected = inspect(file.bytes);
    } catch {
      throw new DocumentRequestError(
        `The ${file.format.toUpperCase()} file Teyrin built could not be opened again, so it was not saved. Try again with simpler content.`,
      );
    }
    if (read.status !== "extracted") {
      throw new DocumentRequestError(
        `The ${file.format.toUpperCase()} file Teyrin built could not be read back, so it was not saved. Try again with simpler content.`,
      );
    }
    if (inspected.activeContent) {
      throw new DocumentRequestError(
        "The file contains macros or embedded objects, which Teyrin does not save. Remove them and try again.",
      );
    }
    const previews = render
      ? await drawOfficePreview(
          await import("@teyrin/office-writer"),
          file,
          render,
          (png) =>
            png.byteLength <= MAX_STORED_PREVIEW_BYTES &&
            Buffer.from(png.subarray(0, 8)).equals(PNG_MAGIC),
          signal,
        )
      : [];
    if (signal?.aborted) throw new Error("Stopped.");
    const checks = [
      { code: "structure_valid", status: "passed" },
      { code: "active_content_absent", status: "passed" },
      {
        code: "external_relationships_absent",
        status: inspected.externalRelationships ? "warning" : "passed",
      },
      {
        code:
          previews.length > 0
            ? "approximate_preview"
            : "page_preview_unavailable",
        status: "warning",
      },
    ] as const;
    const view = await store(file, { ...options, checks, previews });
    return {
      checks: [
        ...checks
          .filter((check) => check.status === "passed")
          .map((check) => check.code),
        ...(previews.length > 0 ? ["approximate_preview"] : []),
      ],
      view,
    };
  }

  async #createStructured(
    raw: JsonObject,
    kind: StructuredDocumentKindV1,
    taskId: string,
    requestId: string,
    signal: AbortSignal | undefined,
    classification: DataClassification,
  ): Promise<DocumentOutcomeV1> {
    if (signal?.aborted) {
      throw new Error("Structured document creation was cancelled.");
    }
    const rawTitle =
      typeof raw["title"] === "string" ? raw["title"].trim() : "";
    if (!rawTitle || rawTitle.length > 300) {
      throw new DocumentRequestError('A non-empty "title" is required.');
    }
    const rawContent = typeof raw["content"] === "string" ? raw["content"] : "";
    if (
      !rawContent.trim() ||
      Buffer.byteLength(rawContent, "utf8") > 4 * 1024 * 1024
    ) {
      throw new DocumentRequestError(
        `"content" is required for kind "${kind}" (up to 4 MiB).`,
      );
    }

    const checks: string[] = [];
    const formatMap: Record<
      StructuredDocumentKindV1,
      StructuredArtifactFormatV1
    > = {
      csv: "csv",
      html: "html",
      json: "json",
      jsonl: "jsonl",
      markdown: "md",
      mmd: "mmd",
      svg: "svg",
      toml: "toml",
      tsv: "tsv",
      txt: "txt",
      xml: "xml",
      xsd: "xsd",
      yaml: "yaml",
    };
    const mimeMap: Record<StructuredDocumentKindV1, string> = {
      csv: "text/csv",
      html: "text/html",
      json: "application/json",
      jsonl: "application/x-ndjson",
      markdown: "text/markdown",
      mmd: "text/x-mermaid",
      svg: "image/svg+xml",
      toml: "application/toml",
      tsv: "text/tab-separated-values",
      txt: "text/plain",
      xml: "application/xml",
      xsd: "application/xsd+xml",
      yaml: "application/yaml",
    };

    if (kind === "xml") {
      const extraction = await import("@teyrin/file-extraction");
      const xsd = typeof raw["xsd"] === "string" ? raw["xsd"] : undefined;
      const schemaName =
        typeof raw["schemaName"] === "string" ? raw["schemaName"] : undefined;
      const schemaVersion =
        typeof raw["schemaVersion"] === "string"
          ? raw["schemaVersion"]
          : undefined;
      const checkInvoiceBusinessRules =
        raw["checkInvoiceBusinessRules"] === true;
      const report = extraction.parseAndValidateXml(rawContent, {
        ...(xsd ? { xsd } : {}),
        ...(schemaName ? { schemaName } : {}),
        ...(schemaVersion ? { schemaVersion } : {}),
        ...(checkInvoiceBusinessRules
          ? { checkInvoiceBusinessRules: true }
          : {}),
      });
      if (!report.wellFormed) {
        const first = report.errors[0];
        const loc =
          first?.line !== undefined
            ? ` (line ${first.line}, column ${first.column ?? 1})`
            : "";
        throw new DocumentRequestError(
          `XML is malformed${loc}: ${first?.message ?? "Syntax error."}`,
        );
      }
      if (report.schemaStatus === "partial") {
        throw new DocumentRequestError(
          "XML was only partially checked. The local validator cannot enforce " +
            (report.unsupportedConstructs ?? []).join(", ") +
            ". Full schema validation is required for this export.",
        );
      }
      if (report.schemaStatus === "invalid") {
        const schemaErr = report.errors.find((e) => e.kind === "schema");
        throw new DocumentRequestError(
          `XML failed schema validation (${report.schemaName ?? "schema"}): ${schemaErr?.message ?? "Validation error."}`,
        );
      }
      const businessErr = report.errors.find((e) => e.kind === "business_rule");
      if (businessErr) {
        throw new DocumentRequestError(
          `XML business-rule check failed: ${businessErr.message}`,
        );
      }
      checks.push("xml_well_formed");
      if (report.schemaStatus === "valid") {
        checks.push("xml_schema_valid");
      } else {
        checks.push("xml_no_schema_applied");
      }
    } else if (kind === "json") {
      try {
        JSON.parse(rawContent);
      } catch (err) {
        throw new DocumentRequestError(
          `JSON syntax error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      checks.push("json_valid");
    } else if (kind === "jsonl") {
      const lines = rawContent
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length === 0) {
        throw new DocumentRequestError("JSONL content cannot be empty.");
      }
      lines.forEach((line, idx) => {
        try {
          JSON.parse(line);
        } catch (err) {
          throw new DocumentRequestError(
            `JSONL line ${idx + 1} is invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
      checks.push("jsonl_valid");
    } else if (kind === "csv" || kind === "tsv") {
      const lines = rawContent
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length === 0) {
        throw new DocumentRequestError(
          `${kind.toUpperCase()} content is empty.`,
        );
      }
      checks.push(`${kind}_structured`);
    } else if (kind === "svg") {
      const extraction = await import("@teyrin/file-extraction");
      const report = extraction.parseAndValidateXml(rawContent);
      if (!report.wellFormed) {
        throw new DocumentRequestError(
          `SVG XML is malformed: ${report.errors[0]?.message ?? "Syntax error."}`,
        );
      }
      if (/<script\b|\bon[a-z]+\s*=/iu.test(rawContent)) {
        throw new DocumentRequestError(
          "SVG artifacts cannot contain scripts or inline event handlers.",
        );
      }
      checks.push("svg_xml_well_formed");
    } else if (kind === "xsd") {
      const extraction = await import("@teyrin/file-extraction");
      const report = extraction.parseAndValidateXml(rawContent);
      if (!report.wellFormed) {
        throw new DocumentRequestError(
          `XSD schema XML is malformed: ${report.errors[0]?.message ?? "Syntax error."}`,
        );
      }
      if (!/<(?:[A-Za-z0-9_-]+:)?schema\b/u.test(rawContent)) {
        throw new DocumentRequestError(
          "XSD documents must define a root <schema> element.",
        );
      }
      checks.push("xsd_well_formed");
    } else if (kind === "yaml") {
      const lines = rawContent.split(/\r?\n/u);
      const nonComment = lines
        .map((line) => line.replace(/#.*$/u, ""))
        .filter((line) => line.trim().length > 0);
      if (nonComment.length === 0) {
        throw new DocumentRequestError("YAML content cannot be empty.");
      }
      const tabIndex = lines.findIndex((line) => /^\t+/u.test(line));
      if (tabIndex >= 0) {
        throw new DocumentRequestError(
          `YAML line ${tabIndex + 1} uses leading tab indentation; use spaces.`,
        );
      }
      checks.push("yaml_structured");
    } else if (kind === "toml") {
      const lines = rawContent.split(/\r?\n/u);
      const nonComment = lines
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"));
      if (nonComment.length === 0) {
        throw new DocumentRequestError("TOML content cannot be empty.");
      }
      let openBrackets = 0;
      for (const [idx, line] of lines.entries()) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (openBrackets === 0 && !/^\[{1,2}[^\]]+\]{1,2}$/u.test(trimmed)) {
          if (!/^[A-Za-z0-9_.-]+\s*=\s*.+$/u.test(trimmed)) {
            throw new DocumentRequestError(
              `TOML line ${idx + 1} is neither a table header nor a key = value assignment.`,
            );
          }
        }
        for (const ch of trimmed) {
          if (ch === "#") break;
          if (ch === "[") openBrackets += 1;
          else if (ch === "]") openBrackets -= 1;
        }
        if (openBrackets < 0) {
          throw new DocumentRequestError(
            `TOML line ${idx + 1} has an unmatched ']'.`,
          );
        }
      }
      if (openBrackets !== 0) {
        throw new DocumentRequestError(
          "TOML has unclosed array/table brackets.",
        );
      }
      checks.push("toml_structured");
    } else if (kind === "mmd") {
      const trimmed = rawContent.trim();
      if (
        !/^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|gitGraph|mindmap)\b/mu.test(
          trimmed,
        )
      ) {
        throw new DocumentRequestError(
          "Mermaid diagrams must begin with a valid diagram declaration (e.g., flowchart TD, sequenceDiagram, gantt).",
        );
      }
      checks.push("mermaid_valid");
    } else {
      checks.push(`${kind}_utf8`);
    }

    const format = formatMap[kind];
    const mimeType = mimeMap[kind];
    const bytes = new Uint8Array(Buffer.from(rawContent, "utf8"));
    const fileName = safeArtifactFileName(rawTitle, format);
    const preview = capDocumentPreview(
      rawContent,
      MAX_DOCUMENT_TOOL_PREVIEW_CHARS,
    );

    const { artifactId, artifactLocators } = await this.#keepStructured(
      { bytes, fileName, format, mimeType, title: rawTitle },
      { classification, requestId, taskId },
    );

    return {
      artifactId,
      artifactLocators,
      bytes,
      checks,
      classification,
      fileName,
      kind,
      message: `Created "${rawTitle}" (${format.toUpperCase()}, ${fileName}, artifactId: ${artifactId}). Checks: ${checks.join(", ")}.\nPreview:\n${preview}`,
      mimeType,
      preview,
    };
  }

  async #editXml(
    input: {
      readonly attached?: {
        readonly bytes: Uint8Array;
        readonly classification?: DataClassification;
        readonly displayName: string;
        readonly format: "xml";
      };
      readonly artifact?: {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly fileName: string;
        readonly format: StructuredArtifactFormatV1;
        readonly mimeType: string;
        readonly title: string;
      };
      readonly request: {
        readonly checkInvoiceBusinessRules?: boolean;
        readonly operations: readonly JsonObject[];
        readonly schemaMap?: Readonly<Record<string, string>>;
        readonly schemaName?: string;
        readonly schemaVersion?: string;
        readonly title?: string;
        readonly xsd?: string;
      };
    },
    taskId: string,
    requestId: string,
    signal: AbortSignal | undefined,
    runClassification: DataClassification,
  ): Promise<DocumentOutcomeV1> {
    if (signal?.aborted) {
      throw new Error("XML edit was cancelled.");
    }
    const source = input.attached ?? input.artifact;
    if (!source) {
      throw new DocumentRequestError(
        "Source XML file or artifact is unavailable.",
      );
    }
    const originalXml = new TextDecoder("utf-8", { fatal: true }).decode(
      source.bytes,
    );
    const extraction = await import("@teyrin/file-extraction");
    const ops: XmlEditOperationV1[] = [];
    for (const rawOp of input.request.operations) {
      const opType = rawOp["op"];
      if (opType === "set_element_text") {
        if (
          typeof rawOp["path"] !== "string" ||
          typeof rawOp["value"] !== "string"
        ) {
          throw new DocumentRequestError(
            "XML set_element_text requires string path and value.",
          );
        }
        ops.push({
          op: "set_element_text",
          path: rawOp["path"],
          value: rawOp["value"],
        });
      } else if (opType === "set_attribute") {
        if (
          typeof rawOp["path"] !== "string" ||
          typeof rawOp["name"] !== "string" ||
          typeof rawOp["value"] !== "string"
        ) {
          throw new DocumentRequestError(
            "XML set_attribute requires string path, name, and value.",
          );
        }
        ops.push({
          name: rawOp["name"],
          op: "set_attribute",
          path: rawOp["path"],
          value: rawOp["value"],
        });
      } else if (opType === "add_element") {
        if (
          typeof rawOp["parentPath"] !== "string" ||
          typeof rawOp["tag"] !== "string"
        ) {
          throw new DocumentRequestError(
            "XML add_element requires string parentPath and tag.",
          );
        }
        ops.push({
          ...(typeof rawOp["afterTag"] === "string"
            ? { afterTag: rawOp["afterTag"] }
            : {}),
          ...(Array.isArray(rawOp["attributes"])
            ? {
                attributes: Object.fromEntries(
                  rawOp["attributes"]
                    .filter(
                      (entry): entry is JsonObject =>
                        Boolean(entry) &&
                        typeof entry === "object" &&
                        !Array.isArray(entry),
                    )
                    .map((entry) => [
                      String(entry["name"] ?? ""),
                      String(entry["value"] ?? ""),
                    ])
                    .filter(([k]) => k.length > 0),
                ),
              }
            : rawOp["attributes"] &&
                typeof rawOp["attributes"] === "object" &&
                !Array.isArray(rawOp["attributes"])
              ? {
                  attributes: Object.fromEntries(
                    Object.entries(
                      rawOp["attributes"] as Record<string, unknown>,
                    ).map(([k, v]) => [k, String(v)]),
                  ),
                }
              : {}),
          op: "add_element",
          parentPath: rawOp["parentPath"],
          tag: rawOp["tag"],
          ...(typeof rawOp["text"] === "string" ? { text: rawOp["text"] } : {}),
        });
      } else if (opType === "remove_element") {
        if (typeof rawOp["path"] !== "string") {
          throw new DocumentRequestError(
            "XML remove_element requires string path.",
          );
        }
        ops.push({ op: "remove_element", path: rawOp["path"] });
      } else if (opType === "replace_text") {
        if (
          typeof rawOp["find"] !== "string" ||
          typeof rawOp["replace"] !== "string"
        ) {
          throw new DocumentRequestError(
            "XML replace_text requires string find and replace.",
          );
        }
        ops.push({
          find: rawOp["find"],
          op: "replace_text",
          replace: rawOp["replace"],
        });
      } else {
        throw new DocumentRequestError(
          `Unsupported XML edit operation "${String(opType)}".`,
        );
      }
    }

    const result = extraction.editXmlDocument(originalXml, ops, {
      ...(input.request.xsd ? { xsd: input.request.xsd } : {}),
      ...(input.request.schemaMap
        ? { schemaMap: input.request.schemaMap }
        : {}),
      ...(input.request.schemaName
        ? { schemaName: input.request.schemaName }
        : {}),
      ...(input.request.schemaVersion
        ? { schemaVersion: input.request.schemaVersion }
        : {}),
      ...(input.request.checkInvoiceBusinessRules
        ? { checkInvoiceBusinessRules: true }
        : {}),
    });

    if (!result.ok) {
      const first = result.validation.errors[0];
      const loc =
        first?.line !== undefined
          ? ` (line ${first.line}, column ${first.column ?? 1})`
          : "";
      throw new DocumentRequestError(
        `XML edit rejected without altering source${loc}: ${first?.message ?? "Validation failed."}`,
      );
    }

    const baseTitle = input.attached
      ? input.attached.displayName.replace(/\.xml$/iu, "")
      : input.artifact!.title;
    const editedTitle =
      input.request.title ??
      `${baseTitle.replace(/\s+\(edited\)$/iu, "")} (edited)`;
    const classification = higherClassification(
      source.classification ?? "confidential",
      runClassification,
    );
    const created = await this.#createStructured(
      {
        title: editedTitle,
        content: result.xml,
        ...(input.request.xsd ? { xsd: input.request.xsd } : {}),
        ...(input.request.schemaName
          ? { schemaName: input.request.schemaName }
          : {}),
        ...(input.request.schemaVersion
          ? { schemaVersion: input.request.schemaVersion }
          : {}),
        ...(input.request.checkInvoiceBusinessRules
          ? { checkInvoiceBusinessRules: true }
          : {}),
      },
      "xml",
      taskId,
      requestId,
      signal,
      classification,
    );
    return {
      ...created,
      message: `${result.diff ? `XML diff:\n${result.diff}\n` : ""}${created.message}`,
    };
  }
}

/** Without it, the words Teyrin prints itself would be left in English. */
function needsLanguage(given: Readonly<Record<string, unknown>>): void {
  if (!given["language"])
    throw new DocumentRequestError(
      "Say which language it is written in: language en, de, ar and so on.",
    );
}

/** A programme from its Project XML or P6 file; undefined if it is neither. */
async function readProgrammeFile(
  writer: typeof OfficeWriterModule,
  bytes: Uint8Array,
) {
  if (
    Buffer.from(bytes.subarray(0, 16)).toString("latin1").includes("ERMHDR")
  ) {
    const { decodeXer } = await import("@teyrin/file-extraction");
    return writer.readPrimaveraXer(decodeXer(bytes));
  }
  const xml = Buffer.from(bytes).toString("utf8");
  return writer.isProjectXml(xml) ? writer.readProjectXml(xml) : undefined;
}

/** Runs a plan step, turning the writer's plan errors into ones the model sees. */
function planned<T>(
  writer: { readonly DocumentPlanError: new (...args: never[]) => Error },
  step: () => T,
): T {
  try {
    return step();
  } catch (error) {
    if (error instanceof writer.DocumentPlanError)
      throw new DocumentRequestError(error.message);
    throw error;
  }
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

const CLASSIFICATION_RANK: Record<DataClassification, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

/** The more sensitive of two classifications; data is never downgraded. */
function higherClassification(
  left: DataClassification,
  right: DataClassification,
): DataClassification {
  return CLASSIFICATION_RANK[right] > CLASSIFICATION_RANK[left] ? right : left;
}
