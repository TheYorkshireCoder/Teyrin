import type { XmlValidationReportV1 } from "./xml.js";

/** What kind of place in a file a piece of text came from. */
export type ExtractedUnitKind = "page" | "section" | "sheet" | "slide" | "text";

/** One structural part of a file: a PDF page, a slide, a sheet, a section. */
export interface ExtractedUnit {
  readonly kind: ExtractedUnitKind;
  /** 1-based position among units of its kind (page 12, slide 3, sheet 2). */
  readonly index: number;
  /** How a citation names it, for example "Page 12" or "Sheet Budget". */
  readonly label: string;
  readonly text: string;
}

export type ExtractionStatus = "extracted" | "image" | "unsupported";

export interface ExtractionResult {
  readonly status: ExtractionStatus;
  readonly units: readonly ExtractedUnit[];
  /** A short, honest description for the UI ("42 pages of text"). */
  readonly summary: string;
  readonly warnings: readonly string[];
  /**
   * 1-based PDF page numbers whose extracted text is empty or has fewer than
   * 25 non-whitespace characters, indicating a likely scanned image page.
   */
  readonly scannedPages?: readonly number[];
  /** True when at least half of extracted PDF pages appear to be scanned. */
  readonly isLikelyScanned?: boolean;
  /** Structured XML validation status when mediaType is `application/xml`. */
  readonly xmlValidation?: XmlValidationReportV1;
}

/** Alias retained for callers referring to an extracted file result. */
export type ExtractedFile = ExtractionResult;

/** A searchable piece of a unit, small enough to quote. */
export interface ExtractedChunk {
  readonly id: string;
  readonly unitKind: ExtractedUnitKind;
  readonly unitIndex: number;
  readonly unitLabel: string;
  /** Position of this chunk within its unit, from 0. */
  readonly part: number;
  readonly text: string;
}
