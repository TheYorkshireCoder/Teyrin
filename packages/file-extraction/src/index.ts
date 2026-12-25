import { extname } from "node:path";

import {
  extractEml,
  extractEpub,
  extractIcs,
  extractOdp,
  extractOds,
  extractOdt,
  extractRtf,
  extractVcf,
} from "./broaden-formats.js";
import {
  classifyExcelDateFormat,
  extractDocx,
  extractPptx,
  extractXlsx,
  formatExcelDateSerial,
  inspectOfficePackage,
  isExcelDateFormat,
  openContainer,
  translateSharedFormula,
  type OfficePackageInspection,
} from "./ooxml.js";
import { dxfToPdf, extractDxf, isDxf } from "./dxf.js";
import { decodeXer, extractXer } from "./xer.js";
import {
  extractPdf,
  extractPdfInWorker,
  pdfJsDirectory,
  SCANNED_PAGE_CHAR_THRESHOLD,
  type ExtractPdfWorkerOptions,
  type PdfExtractionResult,
} from "./pdf.js";
import {
  assessRequestedFormatSupport,
  buildFormatCapabilityMatrixV1,
  FORMAT_CAPABILITY_MATRIX_VERSION,
  FORMAT_CAPABILITY_REGISTRY_V1,
  getFormatCapability,
  inspectPreEditFormatWarnings,
  listDeliverableFormats,
  type FormatCapabilityMatrixV1,
  type FormatCapabilitySupportV1,
  type FormatCapabilityTierV1,
  type FormatCapabilityV1,
  type PreEditFormatWarningResultV1,
} from "./capabilities.js";
import type {
  ExtractedChunk,
  ExtractedUnit,
  ExtractionResult,
} from "./types.js";
import {
  XML_LIMITS,
  editXmlDocument,
  parseAndValidateXml,
  type ParseAndValidateXmlOptionsV1,
  type XmlDiagnosticKindV1,
  type XmlDiagnosticV1,
  type XmlEditOperationV1,
  type XmlEditResultV1,
  type XmlTreeNodeV1,
  type XmlValidationReportV1,
} from "./xml.js";

export type * from "./types.js";
export {
  assessRequestedFormatSupport,
  buildFormatCapabilityMatrixV1,
  FORMAT_CAPABILITY_MATRIX_VERSION,
  FORMAT_CAPABILITY_REGISTRY_V1,
  XML_LIMITS,
  classifyExcelDateFormat,
  decodeXer,
  dxfToPdf,
  editXmlDocument,
  extractPdf,
  extractPdfInWorker,
  pdfJsDirectory,
  formatExcelDateSerial,
  getFormatCapability,
  inspectOfficePackage,
  inspectPreEditFormatWarnings,
  isExcelDateFormat,
  listDeliverableFormats,
  parseAndValidateXml,
  SCANNED_PAGE_CHAR_THRESHOLD,
  translateSharedFormula,
  type ExtractPdfWorkerOptions,
  type FormatCapabilityMatrixV1,
  type FormatCapabilitySupportV1,
  type FormatCapabilityTierV1,
  type FormatCapabilityV1,
  type OfficePackageInspection,
  type ParseAndValidateXmlOptionsV1,
  type PdfExtractionResult,
  type PreEditFormatWarningResultV1,
  type XmlDiagnosticKindV1,
  type XmlDiagnosticV1,
  type XmlEditOperationV1,
  type XmlEditResultV1,
  type XmlTreeNodeV1,
  type XmlValidationReportV1,
};

/** Media types Teyrin can read; code and plain text all arrive as text/plain. */
export type ExtractableMediaType =
  | "application/dxf"
  | "application/epub+zip"
  | "application/pdf"
  | "application/rtf"
  | "application/vnd.oasis.opendocument.presentation"
  | "application/vnd.oasis.opendocument.spreadsheet"
  | "application/vnd.oasis.opendocument.text"
  | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/x-xer"
  | "application/xml"
  | "image/gif"
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "message/rfc822"
  | "text/calendar"
  | "text/csv"
  | "text/plain"
  | "text/vcard";

/** Plain-text and source extensions read as UTF-8. */
const TEXT_EXTENSIONS = new Set(
  (
    ".txt .md .markdown .csv .tsv .json .jsonl .yaml .yml .toml .ini .cfg .conf .log .xml .xsd .svg .mmd .mermaid .html .htm .css .scss " +
    ".js .jsx .mjs .cjs .ts .tsx .mts .cts .py .rb .go .rs .java .kt .kts .swift .c .h .cc .cpp .hpp .cs .fs " +
    ".php .pl .sh .bash .zsh .ps1 .bat .cmd .sql .r .lua .dart .scala .vue .svelte .tex .rst .adoc .env.example"
  ).split(" "),
);

const SIGNATURES: readonly {
  readonly extension: readonly string[];
  readonly mediaType: ExtractableMediaType;
  readonly bytes: readonly number[];
}[] = [
  {
    bytes: [0x25, 0x50, 0x44, 0x46, 0x2d],
    extension: [".pdf"],
    mediaType: "application/pdf",
  },
  {
    bytes: [0x89, 0x50, 0x4e, 0x47],
    extension: [".png"],
    mediaType: "image/png",
  },
  {
    bytes: [0xff, 0xd8, 0xff],
    extension: [".jpg", ".jpeg"],
    mediaType: "image/jpeg",
  },
  {
    bytes: [0x47, 0x49, 0x46, 0x38],
    extension: [".gif"],
    mediaType: "image/gif",
  },
];

const OFFICE: Readonly<Record<string, ExtractableMediaType>> = {
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".epub": "application/epub+zip",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

const READ_ONLY_STRUCTURED_TEXT: Readonly<
  Record<string, ExtractableMediaType>
> = {
  ".eml": "message/rfc822",
  ".ics": "text/calendar",
  ".vcf": "text/vcard",
};

const LEGACY_EXPORT_GUIDANCE: Readonly<Record<string, string>> = {
  ".dwg":
    "DWG is AutoCAD's own closed format. In the CAD program use Save As and choose DXF, or plot it to a PDF, then attach that.",
  ".mpp":
    "Microsoft Project's .mpp files are not supported directly; in Project use Save As and choose XML, then attach that.",
  ".pp":
    "Asta Powerproject's .pp files are not supported directly; export it as Microsoft Project XML, then attach that.",
  ".doc":
    "Legacy .doc binary files are not supported directly; save as .docx or .pdf and re-import.",
  ".key":
    "Keynote (.key) files are not supported directly; export to .pptx or .pdf first.",
  ".numbers":
    "Numbers (.numbers) files are not supported directly; export to .xlsx or .pdf first.",
  ".pages":
    "Pages (.pages) files are not supported directly; export to .docx or .pdf first.",
  ".ppt":
    "Legacy .ppt binary files are not supported directly; save as .pptx or .pdf and re-import.",
  ".xls":
    "Legacy .xls binary files are not supported directly; save as .xlsx or .pdf and re-import.",
};

/**
 * The media type of a file from its name and leading bytes. Throws when the
 * bytes contradict the name or the type is not one Teyrin reads.
 */
export function detectMediaType(
  displayName: string,
  bytes: Uint8Array,
): ExtractableMediaType {
  if (displayName.includes("\0")) {
    throw new TypeError("File name is invalid.");
  }
  const trimmed = displayName.trim();
  const extension = extname(trimmed).toLowerCase();
  const startsWith = (signature: readonly number[]) =>
    signature.every((value, index) => bytes[index] === value);
  for (const signature of SIGNATURES) {
    if (signature.extension.includes(extension)) {
      if (!startsWith(signature.bytes)) {
        throw new TypeError(
          `This file does not look like a ${extension} file.`,
        );
      }
      return signature.mediaType;
    }
  }
  if (extension === ".webp") {
    const header = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
    if (!header.startsWith("RIFF") || header.slice(8) !== "WEBP") {
      throw new TypeError("This file does not look like a .webp image.");
    }
    return "image/webp";
  }
  if (extension === ".rtf") {
    const leading = Buffer.from(bytes.subarray(0, 16))
      .toString("latin1")
      .trimStart();
    if (!leading.startsWith("{\\rtf")) {
      throw new TypeError("This file does not look like a .rtf file.");
    }
    return "application/rtf";
  }
  const office = OFFICE[extension];
  if (office) {
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new TypeError(`This file does not look like a ${extension} file.`);
    }
    return office;
  }
  const legacyHint = LEGACY_EXPORT_GUIDANCE[extension];
  if (legacyHint) {
    throw new TypeError(legacyHint);
  }
  if (extension === ".dxf") {
    const binary = Buffer.from(bytes.subarray(0, 18)).toString("latin1");
    if (!isDxf(bytes) && binary !== "AutoCAD Binary DXF")
      throw new TypeError("This file does not look like a .dxf drawing.");
    return "application/dxf";
  }
  if (extension === ".xer") {
    decodeXer(bytes);
    return "application/x-xer";
  }
  const structuredText = READ_ONLY_STRUCTURED_TEXT[extension];
  if (structuredText) {
    return structuredText;
  }
  if (extension === ".xml" || extension === ".xsd" || extension === ".svg") {
    return "application/xml";
  }
  if (TEXT_EXTENSIONS.has(extension) || extension === "") {
    return extension === ".csv" ? "text/csv" : "text/plain";
  }
  throw new TypeError(
    `Teyrin cannot read ${extension || "this kind of"} files yet.`,
  );
}

/** Formats a raw `PdfExtractionResult` into the canonical `ExtractionResult`. */
export function finalizePdfExtraction(
  pdf: PdfExtractionResult,
): ExtractionResult {
  const { isLikelyScanned, pageCount, scannedPages, units } = pdf;
  const withText = units.filter((unit) => unit.text.length > 0);
  const warnings: string[] = [];
  if (units.length < pageCount) {
    warnings.push(
      `Only the first ${units.length} of ${pageCount} pages were read.`,
    );
  }
  if (withText.length === 0) {
    if (scannedPages.length > 0) {
      warnings.push(
        `All ${pageCount} page${pageCount === 1 ? "" : "s"} appear to be scanned images with little or no selectable text.`,
      );
    }
    return {
      isLikelyScanned,
      scannedPages,
      status: "unsupported",
      summary: `${pageCount} page${pageCount === 1 ? "" : "s"} with no text layer (probably scanned)`,
      units: [],
      warnings,
    };
  }
  if (withText.length < units.length) {
    const missingCount = units.length - withText.length;
    warnings.push(
      `${missingCount} page${missingCount === 1 ? " has" : "s have"} no text layer and could not be read.`,
    );
  }
  if (scannedPages.length > 0) {
    const preview = scannedPages.slice(0, 10).join(", ");
    const suffix =
      scannedPages.length > 10 ? ` (+${scannedPages.length - 10} more)` : "";
    warnings.push(
      `Scanned or low-text page${scannedPages.length === 1 ? "" : "s"} detected: ${preview}${suffix}.`,
    );
  }
  return {
    isLikelyScanned,
    scannedPages,
    status: "extracted",
    summary: `${pageCount} page${pageCount === 1 ? "" : "s"}${
      withText.length < units.length ? `, ${withText.length} with text` : ""
    }`,
    units: withText,
    warnings,
  };
}

/** Text and structure from a file Teyrin can read. */
export async function extractFile(
  bytes: Uint8Array,
  mediaType: ExtractableMediaType,
): Promise<ExtractionResult> {
  switch (mediaType) {
    case "application/pdf": {
      const pdf = await extractPdf(bytes);
      return finalizePdfExtraction(pdf);
    }
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return office(extractDocx(openContainer(bytes)), "section");
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      return office(extractPptx(openContainer(bytes)), "slide");
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return office(extractXlsx(openContainer(bytes)), "sheet");
    case "application/vnd.oasis.opendocument.text":
      return extractOdt(bytes);
    case "application/vnd.oasis.opendocument.spreadsheet":
      return extractOds(bytes);
    case "application/vnd.oasis.opendocument.presentation":
      return extractOdp(bytes);
    case "application/dxf":
      return extractDxf(bytes);
    case "application/x-xer":
      return extractXer(bytes);
    case "application/rtf":
      return extractRtf(bytes);
    case "application/epub+zip":
      return extractEpub(bytes);
    case "text/calendar":
      return extractIcs(bytes);
    case "text/vcard":
      return extractVcf(bytes);
    case "message/rfc822":
      return extractEml(bytes);
    case "image/gif":
    case "image/jpeg":
    case "image/png":
    case "image/webp":
      return {
        status: "image",
        summary: "Image, shown to models that can see",
        units: [],
        warnings: [],
      };
    case "application/xml": {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new TypeError("This XML file is not valid UTF-8.");
      }
      if (!text.trim()) {
        return {
          status: "unsupported",
          summary: "Empty XML file",
          units: [],
          warnings: ["XML file is empty."],
        };
      }
      const validation = parseAndValidateXml(text);
      const schemaNote =
        validation.schemaStatus === "valid"
          ? `valid against ${validation.schemaName ?? "schema"}`
          : validation.schemaStatus === "invalid"
            ? `failed schema ${validation.schemaName ?? ""}`.trim()
            : validation.schemaStatus === "partial"
              ? "partially checked against schema"
              : "no schema applied";
      const summary = validation.wellFormed
        ? `Well-formed XML (${validation.rootElement ? `<${validation.rootElement}>` : "root"}, ${validation.elementCount} element${validation.elementCount === 1 ? "" : "s"}; ${schemaNote})`
        : `Malformed XML (${validation.errors.length} error${validation.errors.length === 1 ? "" : "s"})`;
      const errorWarnings = validation.errors.map((err) => {
        const loc =
          err.line !== undefined
            ? `line ${err.line}${err.column !== undefined ? `, column ${err.column}` : ""}`
            : undefined;
        return `${err.kind === "security" ? "XML security error" : "Malformed XML"}${loc ? ` (${loc})` : ""}: ${err.message}`;
      });
      return {
        status: "extracted",
        summary,
        units: [
          {
            index: 1,
            kind: "text",
            label: validation.rootElement
              ? `XML (<${validation.rootElement}>)`
              : "XML",
            text,
          },
        ],
        warnings: [...errorWarnings, ...validation.warnings],
        xmlValidation: validation,
      };
    }
    case "text/csv":
    case "text/plain": {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new TypeError("This text file is not valid UTF-8.");
      }
      const lines = text.split(/\r?\n/u).length;
      return {
        status: text.trim() ? "extracted" : "unsupported",
        summary: `${lines} line${lines === 1 ? "" : "s"} of text`,
        units: text.trim()
          ? [{ index: 1, kind: "text", label: "Text", text }]
          : [],
        warnings: [],
      };
    }
  }
}

function office(
  units: readonly ExtractedUnit[],
  noun: "section" | "sheet" | "slide",
): ExtractionResult {
  const withText = units.filter((unit) => unit.text.trim().length > 0);
  return {
    status: withText.length ? "extracted" : "unsupported",
    summary: withText.length
      ? `${units.length} ${noun}${units.length === 1 ? "" : "s"}`
      : `No readable text in this file`,
    units: withText,
    warnings: [],
  };
}

const CHUNK_CHARACTERS = 1_500;

/**
 * Splits units into quotable chunks at paragraph or line boundaries, keeping
 * each chunk's unit so a citation can name its page, slide or sheet.
 */
export function chunkUnits(
  fileId: string,
  units: readonly ExtractedUnit[],
): ExtractedChunk[] {
  const chunks: ExtractedChunk[] = [];
  for (const unit of units) {
    const separator =
      unit.kind === "sheet" || unit.kind === "text" ? "\n" : "\n\n";
    const pieces = unit.text.split(separator);
    let current = "";
    let part = 0;
    const flush = () => {
      if (!current.trim()) return;
      chunks.push({
        id: `${fileId}:${unit.kind}${unit.index}:${part}`,
        part,
        text: current.trim(),
        unitIndex: unit.index,
        unitKind: unit.kind,
        unitLabel: unit.label,
      });
      part += 1;
      current = "";
    };
    for (const piece of pieces) {
      // A single oversized paragraph is cut rather than dropped.
      for (
        let start = 0;
        start < piece.length || start === 0;
        start += CHUNK_CHARACTERS
      ) {
        const slice = piece.slice(start, start + CHUNK_CHARACTERS);
        if (
          current &&
          current.length + slice.length + separator.length > CHUNK_CHARACTERS
        ) {
          flush();
        }
        current = current ? `${current}${separator}${slice}` : slice;
        if (piece.length <= CHUNK_CHARACTERS) break;
      }
    }
    flush();
  }
  return chunks;
}
