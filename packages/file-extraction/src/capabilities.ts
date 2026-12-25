/*
 * Authoritative capability registry mapping file families across import,
 * extraction, creation, editing, preview, validation, export, conversion,
 * and fidelity limitations. Used across routing, planning, authoring, tools,
 * and renderer views.
 */

export const FORMAT_CAPABILITY_MATRIX_VERSION = 2 as const;

export type FormatCapabilityTierV1 = "demand_led" | "first" | "specialist";

export type FormatCapabilitySupportV1 =
  | "native"
  | "preview_only"
  | "reconstructed"
  | "text_only"
  | "unsupported"
  | "validated";

export interface FormatCapabilityV1 {
  readonly convert: FormatCapabilitySupportV1;
  readonly create: FormatCapabilitySupportV1;
  readonly edit: FormatCapabilitySupportV1;
  readonly export: FormatCapabilitySupportV1;
  readonly extensions: readonly string[];
  readonly extract: FormatCapabilitySupportV1;
  readonly family: string;
  readonly fidelityLimitations: string;
  readonly id: string;
  readonly identify: FormatCapabilitySupportV1;
  readonly import: FormatCapabilitySupportV1;
  readonly mediaTypes: readonly string[];
  readonly notes: string;
  readonly preserveUnknownFeatures: FormatCapabilitySupportV1;
  readonly preview: FormatCapabilitySupportV1;
  readonly read: FormatCapabilitySupportV1;
  readonly reopen: FormatCapabilitySupportV1;
  readonly tier: FormatCapabilityTierV1;
  readonly unsupportedFeaturesBeforeEdit: readonly string[];
  readonly validate: FormatCapabilitySupportV1;
}

export interface PreEditFormatWarningResultV1 {
  readonly canEditInPlace: boolean;
  readonly formatId: string;
  readonly preserveUnknownFeatures: FormatCapabilitySupportV1;
  readonly recommendedFlow:
    "copy_on_edit" | "in_place" | "read_only" | "unsupported";
  readonly tier: FormatCapabilityTierV1;
  readonly warnings: readonly string[];
}

export interface FormatCapabilityMatrixV1 {
  readonly byTier: Readonly<Record<FormatCapabilityTierV1, number>>;
  readonly formats: readonly FormatCapabilityV1[];
  readonly schemaVersion: typeof FORMAT_CAPABILITY_MATRIX_VERSION;
  readonly totalFormats: number;
}

export const FORMAT_CAPABILITY_REGISTRY_V1: readonly FormatCapabilityV1[] = [
  {
    convert: "native",
    create: "native",
    edit: "native",
    export: "native",
    extensions: [".docx"],
    extract: "native",
    family: "DOCX",
    fidelityLimitations:
      "In-app preview uses text/structure reconstruction when LibreOffice is absent; exported OOXML keeps native styles, charts, and tables.",
    id: "docx",
    identify: "native",
    import: "native",
    mediaTypes: [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    notes: "Native OOXML Word writer with approximate in-app preview.",
    preserveUnknownFeatures: "reconstructed",
    preview: "reconstructed",
    read: "native",
    reopen: "native",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Macros (VBA) are never executed or preserved as runnable code.",
      "Complex tracked-change layouts and embedded OLE objects use copy-on-edit preservation.",
      "In-app preview is reconstructed when LibreOffice is absent; reopen in Word to verify native pagination.",
    ],
    validate: "validated",
  },
  {
    convert: "native",
    create: "native",
    edit: "native",
    export: "native",
    extensions: [".pptx"],
    extract: "native",
    family: "PPTX",
    fidelityLimitations:
      "In-app preview reconstructs slide structure; exported OOXML preserves layouts, native editable shapes, and charts.",
    id: "pptx",
    identify: "native",
    import: "native",
    mediaTypes: [
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ],
    notes: "Native PowerPoint writer with collision-checked slide regions.",
    preserveUnknownFeatures: "reconstructed",
    preview: "reconstructed",
    read: "native",
    reopen: "native",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Macros and custom slide transitions/animations are not executed or synthesised.",
      "SmartArt and embedded OLE objects are preserved read-only on copy-on-edit workflows.",
    ],
    validate: "validated",
  },
  {
    convert: "native",
    create: "native",
    edit: "native",
    export: "native",
    extensions: [".xlsx"],
    extract: "native",
    family: "XLSX",
    fidelityLimitations:
      "Formulas store Teyrin-recalculated cached results and recalculate in Excel/LibreOffice; pivot caches are not synthesised.",
    id: "xlsx",
    identify: "native",
    import: "native",
    mediaTypes: [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
    notes:
      "Native Excel writer with live cell-bound charts and print-area verification.",
    preserveUnknownFeatures: "reconstructed",
    preview: "reconstructed",
    read: "native",
    reopen: "native",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Macros (XLSM/VBA) are never executed.",
      "Pivot caches, Power Query connections, and external workbook links are not refreshed or synthesised.",
    ],
    validate: "validated",
  },
  {
    convert: "native",
    create: "native",
    edit: "text_only",
    export: "native",
    extensions: [".pdf"],
    extract: "native",
    family: "PDF",
    fidelityLimitations:
      "Scanned image-only PDFs require OCR (optional tesseract/vision) for full text extraction; exported vector PDFs preserve text and SVG charts.",
    id: "pdf",
    identify: "native",
    import: "native",
    mediaTypes: ["application/pdf"],
    notes: "HTML print / LibreOffice / Unicode-safe A4 fallback PDF writer.",
    preserveUnknownFeatures: "unsupported",
    preview: "native",
    read: "native",
    reopen: "native",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "In-place binary PDF editing is not performed; edits regenerate a fresh copy.",
      "Scanned image-only pages require optional OCR or vision extraction.",
      "Tagged PDF/UA accessibility certification and PDF/A archival conformance require independent validation.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "validated",
    export: "validated",
    extensions: [".xml"],
    extract: "validated",
    family: "XML",
    fidelityLimitations:
      "DTDs, external entities, and remote XSD imports are disabled for security; advanced XSD constructs beyond core schema checks are explicitly disclosed.",
    id: "xml",
    identify: "validated",
    import: "validated",
    mediaTypes: ["application/xml", "text/xml"],
    notes:
      "First-class UTF-8 XML with DTD/XXE blocked, line/col errors, local XSD validation, and tree/diff editing.",
    preserveUnknownFeatures: "validated",
    preview: "native",
    read: "validated",
    reopen: "validated",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "DTDs, XXE external entity expansion, and remote schema fetches are disabled.",
      "Partial XSD constraints block schema-checked edits and final validated export.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "validated",
    export: "validated",
    extensions: [".xsd"],
    extract: "validated",
    family: "XSD",
    fidelityLimitations:
      "Supports core XSD 1.0 elements, sequences, attributes, restrictions, and patterns; warns when redefine/assert/keyref constructs appear.",
    id: "xsd",
    identify: "validated",
    import: "validated",
    mediaTypes: ["application/xml", "application/xsd+xml"],
    notes:
      "Local W3C XML Schema definitions checked for well-formedness and XSD structure.",
    preserveUnknownFeatures: "validated",
    preview: "native",
    read: "validated",
    reopen: "validated",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "External xs:import/xs:include network fetches are disabled.",
      "Advanced XSD 1.1 assert, redefine, and keyref constraints are reported as partial and block schema-checked edits.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "text_only",
    export: "validated",
    extensions: [".json"],
    extract: "validated",
    family: "JSON",
    fidelityLimitations:
      "JSON comments or trailing commas are non-standard and rejected on strict JSON parse.",
    id: "json",
    identify: "validated",
    import: "native",
    mediaTypes: ["application/json"],
    notes: "Structured JSON output validated via strict JSON parsing.",
    preserveUnknownFeatures: "native",
    preview: "native",
    read: "native",
    reopen: "validated",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Comments and trailing commas are rejected under strict RFC 8259 parsing.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "text_only",
    export: "validated",
    extensions: [".jsonl", ".ndjson"],
    extract: "validated",
    family: "JSONL",
    fidelityLimitations:
      "Every non-empty line must parse independently as valid JSON.",
    id: "jsonl",
    identify: "validated",
    import: "native",
    mediaTypes: ["application/x-ndjson", "application/jsonl"],
    notes: "Newline-delimited JSON validated line by line.",
    preserveUnknownFeatures: "native",
    preview: "native",
    read: "native",
    reopen: "validated",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Multi-line pretty-printed objects break line-by-line parsing.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "text_only",
    export: "validated",
    extensions: [".yaml", ".yml"],
    extract: "native",
    family: "YAML",
    fidelityLimitations:
      "YAML anchors and custom tags are checked deterministically as plain structured data without arbitrary object deserialisation.",
    id: "yaml",
    identify: "validated",
    import: "native",
    mediaTypes: ["application/yaml", "text/yaml"],
    notes: "Human-readable YAML exports with indentation and structure checks.",
    preserveUnknownFeatures: "reconstructed",
    preview: "native",
    read: "native",
    reopen: "validated",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "Custom executable YAML tags are never deserialised.",
      "Comments and anchor formatting may not round-trip identically on rewrite.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "text_only",
    export: "validated",
    extensions: [".toml"],
    extract: "native",
    family: "TOML",
    fidelityLimitations:
      "Validates standard TOML section headers, key/value pairs, arrays, and UTF-8 strings.",
    id: "toml",
    identify: "validated",
    import: "native",
    mediaTypes: ["application/toml", "text/toml"],
    notes: "TOML configuration/data exports with syntax validation.",
    preserveUnknownFeatures: "reconstructed",
    preview: "native",
    read: "native",
    reopen: "validated",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "Inline comments and custom table ordering are not guaranteed on full rewrite.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "text_only",
    export: "validated",
    extensions: [".csv"],
    extract: "validated",
    family: "CSV",
    fidelityLimitations:
      "Single flat table without formulas or cell styles; use XLSX when multi-sheet formulas or charts are required.",
    id: "csv",
    identify: "validated",
    import: "validated",
    mediaTypes: ["text/csv"],
    notes: "RFC-4180 CSV tabular creation, parsing, and UTF-8 extraction.",
    preserveUnknownFeatures: "native",
    preview: "native",
    read: "validated",
    reopen: "validated",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Formulas, multiple sheets, and cell styling are unsupported; use XLSX instead.",
      "Leading zeros and formula-injection strings require explicit text quoting.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "text_only",
    export: "validated",
    extensions: [".tsv"],
    extract: "validated",
    family: "TSV",
    fidelityLimitations: "Tab-delimited flat table without formulas or styles.",
    id: "tsv",
    identify: "validated",
    import: "validated",
    mediaTypes: ["text/tab-separated-values"],
    notes: "Tab-separated value creation, parsing, and UTF-8 extraction.",
    preserveUnknownFeatures: "native",
    preview: "native",
    read: "validated",
    reopen: "validated",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Formulas, multiple sheets, and styling are unsupported; use XLSX instead.",
    ],
    validate: "validated",
  },
  {
    convert: "native",
    create: "native",
    edit: "text_only",
    export: "native",
    extensions: [".md", ".markdown"],
    extract: "native",
    family: "Markdown",
    fidelityLimitations:
      "Rendered preview supports GFM tables, fenced code, KaTeX math, and Mermaid diagrams safely without HTML script execution.",
    id: "md",
    identify: "native",
    import: "native",
    mediaTypes: ["text/markdown"],
    notes: "First-class Markdown creation, preview, and extraction.",
    preserveUnknownFeatures: "native",
    preview: "native",
    read: "native",
    reopen: "native",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Raw embedded HTML scripts and event handlers are stripped on preview.",
    ],
    validate: "validated",
  },
  {
    convert: "native",
    create: "native",
    edit: "text_only",
    export: "native",
    extensions: [".html", ".htm"],
    extract: "native",
    family: "HTML",
    fidelityLimitations:
      "Scripts and remote network references are stripped/blocked by strict Content-Security-Policy.",
    id: "html",
    identify: "native",
    import: "native",
    mediaTypes: ["text/html"],
    notes: "Print-ready, CSP-sandboxed HTML artifact generation and preview.",
    preserveUnknownFeatures: "reconstructed",
    preview: "native",
    read: "native",
    reopen: "native",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Generated HTML has zero ambient IPC, network, credential, or filesystem access.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "text_only",
    export: "validated",
    extensions: [".svg"],
    extract: "validated",
    family: "SVG",
    fidelityLimitations:
      "Validated as script-free XML; embedded <script>, foreignObject scripts, and event handlers are blocked.",
    id: "svg",
    identify: "validated",
    import: "validated",
    mediaTypes: ["image/svg+xml"],
    notes: "Vector SVG diagram and chart export validated as safe UTF-8 XML.",
    preserveUnknownFeatures: "validated",
    preview: "native",
    read: "validated",
    reopen: "validated",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Embedded <script>, foreignObject scripts, and external network hrefs are blocked.",
    ],
    validate: "validated",
  },
  {
    convert: "validated",
    create: "validated",
    edit: "text_only",
    export: "validated",
    extensions: [".mmd", ".mermaid"],
    extract: "native",
    family: "Mermaid",
    fidelityLimitations:
      "Rendered inline inside Teyrin's Mermaid parser; exported .mmd source remains plain diagram syntax.",
    id: "mmd",
    identify: "validated",
    import: "native",
    mediaTypes: ["text/x-mermaid"],
    notes: "Mermaid diagram definition export and inline renderer preview.",
    preserveUnknownFeatures: "native",
    preview: "native",
    read: "native",
    reopen: "validated",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Click directives cannot invoke application actions or external scripts.",
    ],
    validate: "validated",
  },
  {
    convert: "native",
    create: "native",
    edit: "text_only",
    export: "native",
    extensions: [".txt"],
    extract: "native",
    family: "TXT",
    fidelityLimitations: "Unformatted UTF-8 plain text.",
    id: "txt",
    identify: "native",
    import: "native",
    mediaTypes: ["text/plain"],
    notes: "Plain UTF-8 text extraction, creation, and export.",
    preserveUnknownFeatures: "native",
    preview: "native",
    read: "native",
    reopen: "native",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [],
    validate: "validated",
  },
  {
    convert: "native",
    create: "native",
    edit: "unsupported",
    export: "native",
    extensions: [".png", ".jpg", ".jpeg", ".gif", ".webp"],
    extract: "native",
    family: "PNG / JPEG / GIF / WebP",
    fidelityLimitations:
      "Pixel-level editing is not offered directly; use image-generation or SVG creation workflows.",
    id: "image",
    identify: "native",
    import: "native",
    mediaTypes: ["image/png", "image/jpeg", "image/gif", "image/webp"],
    notes: "Generated PNG artifacts and verified image import.",
    preserveUnknownFeatures: "native",
    preview: "native",
    read: "native",
    reopen: "native",
    tier: "first",
    unsupportedFeaturesBeforeEdit: [
      "Direct pixel-level editing is unsupported.",
    ],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".odt"],
    extract: "validated",
    family: "ODT",
    fidelityLimitations:
      "Read-only import only; complex pagination and macros are omitted. Export edited content as DOCX or PDF.",
    id: "odt",
    identify: "validated",
    import: "validated",
    mediaTypes: ["application/vnd.oasis.opendocument.text"],
    notes:
      "Read-only OpenDocument text import with conversion-loss notice; export edited content as DOCX or PDF.",
    preserveUnknownFeatures: "unsupported",
    preview: "reconstructed",
    read: "validated",
    reopen: "unsupported",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "Write-back to ODT is unsupported; edit as a DOCX or PDF copy.",
      "Macros are never executed.",
    ],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".ods"],
    extract: "validated",
    family: "ODS",
    fidelityLimitations:
      "Read-only import only; pivot tables and macros omitted. Export edited sheets as XLSX or CSV.",
    id: "ods",
    identify: "validated",
    import: "validated",
    mediaTypes: ["application/vnd.oasis.opendocument.spreadsheet"],
    notes:
      "Read-only OpenDocument spreadsheet import with conversion-loss notice; export edited tables as XLSX or CSV.",
    preserveUnknownFeatures: "unsupported",
    preview: "reconstructed",
    read: "validated",
    reopen: "unsupported",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "Write-back to ODS is unsupported; export edited sheets as XLSX or CSV.",
      "Pivot tables and macros are omitted and never executed.",
    ],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".odp"],
    extract: "validated",
    family: "ODP",
    fidelityLimitations:
      "Read-only import only; slide animations omitted. Export edited decks as PPTX or PDF.",
    id: "odp",
    identify: "validated",
    import: "validated",
    mediaTypes: ["application/vnd.oasis.opendocument.presentation"],
    notes:
      "Read-only OpenDocument presentation import with conversion-loss notice; export edited slides as PPTX or PDF.",
    preserveUnknownFeatures: "unsupported",
    preview: "reconstructed",
    read: "validated",
    reopen: "unsupported",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "Write-back to ODP is unsupported; export edited decks as PPTX or PDF.",
      "Slide animations and macros are omitted.",
    ],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".rtf"],
    extract: "validated",
    family: "RTF",
    fidelityLimitations:
      "Read-only plain/section import; rich layouts and embedded objects are omitted.",
    id: "rtf",
    identify: "validated",
    import: "validated",
    mediaTypes: ["application/rtf"],
    notes:
      "Read-only Rich Text Format import; layout and embedded objects are omitted.",
    preserveUnknownFeatures: "unsupported",
    preview: "reconstructed",
    read: "validated",
    reopen: "unsupported",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "Read-only import; embedded objects and rich formatting are not preserved.",
    ],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".epub"],
    extract: "validated",
    family: "EPUB",
    fidelityLimitations:
      "Read-only spine chapter extraction; EPUB styling and scripting are omitted.",
    id: "epub",
    identify: "validated",
    import: "validated",
    mediaTypes: ["application/epub+zip"],
    notes:
      "Read-only EPUB e-book import by reading spine chapters with styling omitted.",
    preserveUnknownFeatures: "unsupported",
    preview: "reconstructed",
    read: "validated",
    reopen: "unsupported",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "EPUB scripting and styling are stripped; write-back is unsupported.",
    ],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".ics"],
    extract: "validated",
    family: "ICS",
    fidelityLimitations: "Read-only iCalendar event and VTODO extraction.",
    id: "ics",
    identify: "validated",
    import: "validated",
    mediaTypes: ["text/calendar"],
    notes: "Read-only iCalendar event and task import.",
    preserveUnknownFeatures: "unsupported",
    preview: "reconstructed",
    read: "validated",
    reopen: "unsupported",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "Read-only import; complex recurrence time zones require review.",
    ],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".vcf"],
    extract: "validated",
    family: "VCF",
    fidelityLimitations: "Read-only vCard contact extraction.",
    id: "vcf",
    identify: "validated",
    import: "validated",
    mediaTypes: ["text/vcard"],
    notes: "Read-only vCard contact import.",
    preserveUnknownFeatures: "unsupported",
    preview: "reconstructed",
    read: "validated",
    reopen: "unsupported",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: ["Read-only contact import."],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".eml"],
    extract: "validated",
    family: "EML",
    fidelityLimitations:
      "Read-only RFC 5322 email header/body extraction without executing remote HTML.",
    id: "eml",
    identify: "validated",
    import: "validated",
    mediaTypes: ["message/rfc822"],
    notes: "Read-only RFC 5322 email message import.",
    preserveUnknownFeatures: "unsupported",
    preview: "reconstructed",
    read: "validated",
    reopen: "unsupported",
    tier: "demand_led",
    unsupportedFeaturesBeforeEdit: [
      "Drafting or importing an EML never grants permission to send email.",
      "Remote HTML and attachments are not executed.",
    ],
    validate: "validated",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".doc", ".xls", ".ppt"],
    extract: "unsupported",
    family: "Legacy DOC / XLS / PPT",
    fidelityLimitations:
      "Legacy proprietary binary Office formats cannot be parsed without external converters; export as DOCX/XLSX/PPTX/PDF.",
    id: "legacy_office",
    identify: "preview_only",
    import: "unsupported",
    mediaTypes: [
      "application/msword",
      "application/vnd.ms-excel",
      "application/vnd.ms-powerpoint",
    ],
    notes:
      "Legacy binary Office formats are excluded from direct edit; save as DOCX, XLSX, PPTX, or PDF first.",
    preserveUnknownFeatures: "unsupported",
    preview: "unsupported",
    read: "unsupported",
    reopen: "unsupported",
    tier: "specialist",
    unsupportedFeaturesBeforeEdit: [
      "Legacy binary Office formats are unsupported; convert to DOCX/XLSX/PPTX/PDF first.",
      "Macros are never executed.",
    ],
    validate: "unsupported",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".pages", ".numbers", ".key"],
    extract: "unsupported",
    family: "Pages / Numbers / Keynote",
    fidelityLimitations:
      "Apple iWork binary/protobuf packages are unsupported directly; export to DOCX/XLSX/PPTX/PDF first.",
    id: "apple_iwork",
    identify: "preview_only",
    import: "unsupported",
    mediaTypes: [
      "application/vnd.apple.pages",
      "application/vnd.apple.numbers",
      "application/vnd.apple.keynote",
    ],
    notes:
      "Proprietary iWork bundles are unsupported directly; export to DOCX, XLSX, PPTX, or PDF from Pages/Numbers/Keynote first.",
    preserveUnknownFeatures: "unsupported",
    preview: "unsupported",
    read: "unsupported",
    reopen: "unsupported",
    tier: "specialist",
    unsupportedFeaturesBeforeEdit: [
      "Apple iWork binary bundles are unsupported directly; export to DOCX/XLSX/PPTX/PDF first.",
    ],
    validate: "unsupported",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".pdfa"],
    extract: "preview_only",
    family: "PDF/A (Archival)",
    fidelityLimitations:
      "PDF/A archival conformance and embedded ICC colour profiles are not certified or preserved by Teyrin exports.",
    id: "pdf_a",
    identify: "preview_only",
    import: "preview_only",
    mediaTypes: ["application/pdf;profile=pdfa"],
    notes:
      "Archival PDF/A requires an independent conformance validator; treat as read-only.",
    preserveUnknownFeatures: "unsupported",
    preview: "preview_only",
    read: "preview_only",
    reopen: "unsupported",
    tier: "specialist",
    unsupportedFeaturesBeforeEdit: [
      "PDF/A archival conformance is not claimed or preserved on re-export; keep original bytes read-only.",
    ],
    validate: "unsupported",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".dxf"],
    extract: "reconstructed",
    family: "CAD drawing (DXF)",
    fidelityLimitations:
      "Flat (2D) drawings: lines, arcs, polylines, blocks, words and dimensions. Hatching, 3D solids and outside references are not read.",
    id: "cad_dxf",
    identify: "reconstructed",
    import: "reconstructed",
    mediaTypes: ["application/dxf", "image/vnd.dxf"],
    notes:
      "Layers, sizes and words are read, and the drawing can be looked at and measured at a true scale.",
    preserveUnknownFeatures: "unsupported",
    preview: "preview_only",
    read: "reconstructed",
    reopen: "unsupported",
    tier: "specialist",
    unsupportedFeaturesBeforeEdit: [
      "DXF drawings are read only; the original is never changed.",
    ],
    validate: "unsupported",
  },
  {
    convert: "unsupported",
    create: "unsupported",
    edit: "unsupported",
    export: "unsupported",
    extensions: [".dwg"],
    extract: "unsupported",
    family: "CAD drawing (DWG)",
    fidelityLimitations:
      "DWG is a closed format that only CAD programs can open.",
    id: "cad_dwg",
    identify: "preview_only",
    import: "unsupported",
    mediaTypes: ["image/vnd.dwg"],
    notes: "Save as DXF or PDF in the CAD program and attach that.",
    preserveUnknownFeatures: "unsupported",
    preview: "unsupported",
    read: "unsupported",
    reopen: "unsupported",
    tier: "specialist",
    unsupportedFeaturesBeforeEdit: ["Save the DWG as DXF or PDF first."],
    validate: "unsupported",
  },
  {
    convert: "unsupported",
    create: "reconstructed",
    edit: "reconstructed",
    export: "reconstructed",
    extensions: [".xer"],
    extract: "reconstructed",
    family: "Primavera P6 (XER)",
    fidelityLimitations:
      "Planned work, links, calendars and trades are carried. Progress, costs and activity codes are read but not carried into a revision.",
    id: "primavera_xer",
    identify: "reconstructed",
    import: "reconstructed",
    mediaTypes: ["application/x-xer"],
    notes:
      "A revision is written as a new file; the original is never changed.",
    preserveUnknownFeatures: "unsupported",
    preview: "preview_only",
    read: "reconstructed",
    reopen: "unsupported",
    tier: "specialist",
    unsupportedFeaturesBeforeEdit: [
      "Progress, costs and activity codes are not carried into a revised programme.",
    ],
    validate: "unsupported",
  },
] as const;

const FORMAT_ALIASES: Readonly<Record<string, string>> = {
  document: "docx",
  markdown: "md",
  mermaid: "mmd",
  presentation: "pptx",
  spreadsheet: "xlsx",
  word: "docx",
  excel: "xlsx",
  powerpoint: "pptx",
};

export function getFormatCapability(
  idOrExtension: string,
): FormatCapabilityV1 | undefined {
  const normalized = idOrExtension.trim().toLowerCase();
  if (!normalized) return undefined;
  const canonical = FORMAT_ALIASES[normalized] ?? normalized;
  const withDot = canonical.startsWith(".") ? canonical : `.${canonical}`;
  return FORMAT_CAPABILITY_REGISTRY_V1.find(
    (entry) =>
      entry.id === canonical ||
      entry.extensions.includes(withDot) ||
      entry.mediaTypes.includes(canonical),
  );
}

export function listDeliverableFormats(): readonly FormatCapabilityV1[] {
  return FORMAT_CAPABILITY_REGISTRY_V1.filter(
    (entry) => entry.create !== "unsupported",
  );
}

export function assessRequestedFormatSupport(formats: readonly string[]): {
  readonly supported: readonly FormatCapabilityV1[];
  readonly unsupported: readonly {
    readonly format: string;
    readonly reason: string;
  }[];
} {
  const supported: FormatCapabilityV1[] = [];
  const unsupported: { readonly format: string; readonly reason: string }[] =
    [];
  const seen = new Set<string>();

  for (const raw of formats) {
    const clean = raw.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const cap = getFormatCapability(clean);
    if (!cap) {
      unsupported.push({
        format: clean,
        reason: `Format "${clean}" is outside Teyrin's registered deliverable formats.`,
      });
    } else if (cap.create === "unsupported") {
      unsupported.push({
        format: clean,
        reason: cap.fidelityLimitations || cap.notes,
      });
    } else {
      supported.push(cap);
    }
  }
  return { supported, unsupported };
}

/**
 * Surfaces pre-edit capability warnings and recommended editing flow so
 * unsupported features are disclosed clearly before modifying user files.
 */
export function inspectPreEditFormatWarnings(
  idOrExtension: string,
): PreEditFormatWarningResultV1 {
  const cap = getFormatCapability(idOrExtension);
  if (!cap) {
    return {
      canEditInPlace: false,
      formatId: idOrExtension.trim().toLowerCase() || "unknown",
      preserveUnknownFeatures: "unsupported",
      recommendedFlow: "unsupported",
      tier: "specialist",
      warnings: [
        `Format "${idOrExtension}" is outside the registered capability matrix.`,
      ],
    };
  }
  const canEditInPlace =
    (cap.edit === "native" || cap.edit === "validated") &&
    cap.preserveUnknownFeatures !== "unsupported";
  const recommendedFlow: PreEditFormatWarningResultV1["recommendedFlow"] =
    cap.edit === "unsupported"
      ? cap.read === "unsupported"
        ? "unsupported"
        : "read_only"
      : cap.preserveUnknownFeatures === "reconstructed" ||
          cap.preserveUnknownFeatures === "unsupported" ||
          cap.edit === "text_only"
        ? "copy_on_edit"
        : "in_place";
  return {
    canEditInPlace,
    formatId: cap.id,
    preserveUnknownFeatures: cap.preserveUnknownFeatures,
    recommendedFlow,
    tier: cap.tier,
    warnings: [...cap.unsupportedFeaturesBeforeEdit],
  };
}

/**
 * Builds the versioned format capability matrix summary across tiers.
 */
export function buildFormatCapabilityMatrixV1(): FormatCapabilityMatrixV1 {
  const byTier: Record<FormatCapabilityTierV1, number> = {
    demand_led: 0,
    first: 0,
    specialist: 0,
  };
  for (const entry of FORMAT_CAPABILITY_REGISTRY_V1) {
    byTier[entry.tier] += 1;
  }
  return {
    byTier,
    formats: FORMAT_CAPABILITY_REGISTRY_V1,
    schemaVersion: FORMAT_CAPABILITY_MATRIX_VERSION,
    totalFormats: FORMAT_CAPABILITY_REGISTRY_V1.length,
  };
}
