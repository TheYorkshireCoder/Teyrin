import {
  documentWords,
  eastAsianFont,
  isNumericText,
  isRightToLeft,
  isTotalLabel,
  numberLocale,
  paperOf,
  withSign,
} from "./locale.js";
import { fitInside } from "./image-size.js";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HighlightColor,
  ImageRun,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableOfContents,
  TableRow,
  TextRun,
  UnderlineType,
  VerticalAlign,
  WidthType,
} from "docx";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import {
  normalizeDocumentBlocks,
  resolveDocumentPalette,
  type DocumentPaletteTokensV1,
} from "./document-normalize.js";
import { ensureUpdateFieldsOnOpen } from "./office-package.js";
import type {
  BulletStyleV1,
  ChartPlanV1,
  DocumentBlockV1,
  DocumentBrandProfileV1,
  DocumentControlEntryV1,
  DocumentCoverPageV1,
  DocumentPaletteNameV1,
  DocumentTemplateV1,
  HighlightColorV1,
} from "./plan.js";
import {
  buildWorkbook,
  chartColorsFor,
  chartStyleFor,
  chartXml,
  type ChartStyleV1,
} from "./xlsx.js";
import { NS, XML_HEADER } from "./xml.js";

/**
 * Default house style shared across Word and PDF output: deep navy headings,
 * accent blue, quiet greys, and generous spacing.
 */
export const DOCUMENT_THEME = {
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
} as const;

/** Width and height in twentieths of a point. */
const PAGES = { A4: [11_906, 16_838], Letter: [12_240, 15_840] } as const;
const DEFAULT_MARGIN = 1_300;

/** A chart value as a person writes it: £18,400, 12.5% or 1,250. */
export function chartValueText(
  value: number | undefined,
  chart: Pick<ChartPlanV1, "currency" | "unit">,
  language?: string,
): string {
  if (value === undefined || !Number.isFinite(value)) return "";
  const text = Math.abs(value).toLocaleString(numberLocale(language), {
    maximumFractionDigits: 2,
    ...(chart.currency && !Number.isInteger(value)
      ? { minimumFractionDigits: 2 }
      : {}),
  });
  const sign = value < 0 ? "-" : "";
  const unit = chart.unit?.trim() ?? "";
  return `${sign}${chart.currency ? withSign(text, chart.currency, language) : text}${unit === "%" ? "%" : unit && !chart.currency ? ` ${unit}` : ""}`;
}

/** The palette, with the width between the margins that tables must fit. */
interface WordStyle extends DocumentPaletteTokensV1 {
  readonly bannerHeadings?: boolean;
  readonly language?: string;
  readonly textWidth: number;
}

const DOCX_HIGHLIGHT_MAP: Readonly<
  Record<
    Exclude<HighlightColorV1, "none">,
    (typeof HighlightColor)[keyof typeof HighlightColor]
  >
> = {
  cyan: HighlightColor.CYAN,
  green: HighlightColor.GREEN,
  lightGray: HighlightColor.LIGHT_GRAY,
  magenta: HighlightColor.MAGENTA,
  red: HighlightColor.RED,
  yellow: HighlightColor.YELLOW,
};

const BULLET_GLYPHS_DOCX: Readonly<Record<BulletStyleV1, string>> = {
  arrow: "➢",
  check: "✓",
  dash: "–",
  dot: "•",
  square: "▪",
};

function decodeDataUrlImage(dataUrl: string):
  | {
      readonly data: Buffer;
      readonly type: "jpg" | "png";
    }
  | undefined {
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/u.exec(
    dataUrl.trim(),
  );
  if (!match) return undefined;
  return {
    data: Buffer.from(match[2]!, "base64"),
    type: match[1] === "jpeg" ? "jpg" : "png",
  };
}

function marginTwips(mm: number | undefined): number {
  return mm === undefined ? DEFAULT_MARGIN : Math.round(mm * 56.6929);
}

/** Borders and shading that make a paragraph read as a padded panel. */
function panel(fill: string, edge: string) {
  const pad = { color: fill, size: 4, style: BorderStyle.SINGLE };
  return {
    border: {
      bottom: { ...pad, space: 8 },
      left: { color: edge, size: 30, space: 11, style: BorderStyle.SINGLE },
      right: { ...pad, space: 10 },
      top: { ...pad, space: 8 },
    },
    indent: { left: 260, right: 220 },
    keepLines: true,
    shading: { color: "auto", fill, type: ShadingType.CLEAR },
    spacing: { after: 320, before: 280, line: 276 },
  };
}

function chartSlotToken(slotIndex: number): string {
  return `__TEYRIN_DOCX_CHART_${slotIndex}__`;
}

/** A Word document from a plan: templates, cover page, headings, diagrams, tables, native multi-series charts, and sources. */
export async function buildWordDocument(input: {
  readonly blocks: readonly DocumentBlockV1[];
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly country?: string;
  readonly coverPage?: DocumentCoverPageV1;
  readonly includeTableOfContents?: boolean;
  readonly language?: string;
  readonly palette?: DocumentPaletteNameV1;
  readonly subtitle?: string;
  readonly template?: DocumentTemplateV1;
  readonly title: string;
}): Promise<Uint8Array> {
  const margins = input.brandProfile?.marginsMm;
  const words = documentWords(input.language, input.country);
  const [pageWidth, pageHeight] = PAGES[paperOf(input.country)];
  const palette: WordStyle = {
    ...(input.brandProfile?.headingStyle === "banner"
      ? { bannerHeadings: true }
      : {}),
    ...(input.language ? { language: input.language } : {}),
    ...resolveDocumentPalette(
      input.template,
      input.palette,
      input.brandProfile,
    ),
    textWidth:
      pageWidth - marginTwips(margins?.left) - marginTwips(margins?.right),
  };
  const blocks = normalizeDocumentBlocks(input.title, input.blocks);
  const embeddedCharts: ChartPlanV1[] = [];

  const children: (Paragraph | Table | TableOfContents)[] = [];

  if (input.coverPage) {
    const cover = input.coverPage;
    const brandLogo =
      input.brandProfile?.logoDataUrl &&
      input.brandProfile.logoPlacement !== "none"
        ? decodeDataUrlImage(input.brandProfile.logoDataUrl)
        : undefined;
    if (brandLogo) {
      const logoSize = fitInside(brandLogo.data, { height: 52, width: 190 });
      const alignRight =
        input.brandProfile?.logoPlacement === "cover_top_right" ||
        input.brandProfile?.logoPlacement === "header_right";
      children.push(
        new Paragraph({
          alignment: alignRight ? AlignmentType.RIGHT : AlignmentType.LEFT,
          children: [
            new ImageRun({
              data: brandLogo.data,
              transformation: {
                height: Math.round(logoSize.height),
                width: Math.round(logoSize.width),
              },
              type: brandLogo.type,
            }),
          ],
          spacing: { after: 200 },
        }),
      );
    }
    if (cover.addressLines?.length) {
      children.push(
        new Paragraph({
          children: cover.addressLines.flatMap((line, i) => [
            ...(i > 0 ? [new TextRun({ break: 1, text: "" })] : []),
            new TextRun({
              color: palette.muted,
              font: palette.bodyFont,
              size: 18,
              text: line,
            }),
          ]),
          spacing: { after: 360 },
        }),
      );
    }
    if (cover.badge) {
      children.push(
        new Paragraph({
          children: runs(cover.badge.toUpperCase(), {
            bold: true,
            color: palette.accent,
          }),
          spacing: {
            after: 160,
            before: brandLogo || cover.addressLines?.length ? 600 : 2_600,
          },
        }),
      );
    }
    children.push(
      new Paragraph({
        border: {
          bottom: {
            color: palette.accent,
            size: 24,
            space: 14,
            style: BorderStyle.SINGLE,
          },
        },
        children: runs(input.title),
        spacing: {
          after: input.subtitle ? 120 : 320,
          before:
            cover.badge || brandLogo || cover.addressLines?.length
              ? 200
              : 2_800,
        },
        style: "CoverTitle",
      }),
    );
    if (input.subtitle) {
      children.push(
        new Paragraph({
          children: runs(input.subtitle),
          spacing: { after: 400 },
          style: "Subtitle",
        }),
      );
    }
    const clientLogo = cover.clientLogoDataUrl
      ? decodeDataUrlImage(cover.clientLogoDataUrl)
      : undefined;
    if (clientLogo) {
      const logoSize = fitInside(clientLogo.data, { height: 110, width: 280 });
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          children: [
            new ImageRun({
              data: clientLogo.data,
              transformation: {
                height: Math.round(logoSize.height),
                width: Math.round(logoSize.width),
              },
              type: clientLogo.type,
            }),
          ],
          spacing: { after: 480, before: 240 },
        }),
      );
    }
    const hasExplicitControlFields = Boolean(
      cover.controlTable?.length ||
      cover.documentNumber ||
      cover.preparedBy ||
      cover.approvedBy ||
      cover.clientName,
    );
    const controlRows: DocumentControlEntryV1[] =
      cover.controlTable && cover.controlTable.length > 0
        ? [...cover.controlTable]
        : hasExplicitControlFields
          ? [
              cover.documentNumber
                ? { label: "Document Number", value: cover.documentNumber }
                : undefined,
              cover.version
                ? { label: "Revision", value: cover.version }
                : undefined,
              cover.organization
                ? { label: "Organisation", value: cover.organization }
                : undefined,
              cover.preparedBy
                ? { label: "Prepared By", value: cover.preparedBy }
                : cover.author
                  ? { label: "Author", value: cover.author }
                  : undefined,
              cover.approvedBy
                ? { label: "Approved By", value: cover.approvedBy }
                : undefined,
              cover.clientName
                ? { label: "Client", value: cover.clientName }
                : undefined,
              cover.classification
                ? { label: "Classification", value: cover.classification }
                : undefined,
              cover.date ? { label: "Date", value: cover.date } : undefined,
            ].filter((e): e is DocumentControlEntryV1 => Boolean(e))
          : [];
    if (controlRows.length > 0) {
      children.push(keyValueTable(controlRows, palette, true));
    } else {
      for (const name of [
        "organization",
        "author",
        "date",
        "version",
        "classification",
      ] as const) {
        const value = cover[name];
        if (!value) continue;
        children.push(
          new Paragraph({
            children: [
              ...(words.cover
                ? runs(`${words.cover[name]}: `, {
                    bold: true,
                    color: palette.navy,
                  })
                : []),
              ...runs(value, { color: palette.muted }),
            ],
            spacing: { after: 80 },
          }),
        );
      }
    }
    children.push(new Paragraph({ children: [new PageBreak()] }));
  } else {
    children.push(
      new Paragraph({
        border: {
          bottom: {
            color: palette.accent,
            size: 18,
            space: 10,
            style: BorderStyle.SINGLE,
          },
        },
        children: runs(input.title),
        spacing: { after: input.subtitle ? 80 : 360 },
        style: "Title",
      }),
      ...(input.subtitle
        ? [
            new Paragraph({
              children: runs(input.subtitle),
              spacing: { after: 360 },
              style: "Subtitle",
            }),
          ]
        : []),
    );
  }

  let breakBefore = false;
  if (input.includeTableOfContents) {
    const headings = blocks.filter(
      (b): b is Extract<DocumentBlockV1, { readonly type: "heading" }> =>
        b.type === "heading" && b.level <= 3,
    );
    if (headings.length > 0) {
      children.push(
        new Paragraph({
          children: runs(words.contents),
          style: "Heading1",
        }),
        new TableOfContents(words.contents, {
          beginDirty: true,
          cachedEntries: headings.map((h) => ({
            level: h.level,
            page: 0,
            title: h.text,
          })),
          headingStyleRange: "1-3",
          hyperlink: true,
        }),
      );
      // After a cover, a long contents list has a page to itself.
      if (input.coverPage && headings.length > 7) breakBefore = true;
    }
  }

  let list = 0;
  if (breakBefore)
    children.push(new Paragraph({ children: [new PageBreak()] }));
  for (const block of blocks) {
    children.push(
      ...blockContent(
        block,
        () => (list += 1),
        palette,
        (chart) => {
          const idx = embeddedCharts.length;
          embeddedCharts.push(chart);
          return chartSlotToken(idx);
        },
      ),
    );
  }

  const small = { color: palette.muted, font: palette.bodyFont, size: 16 };
  const headerLogo =
    input.brandProfile?.logoDataUrl &&
    input.brandProfile.logoPlacement !== "none"
      ? decodeDataUrlImage(input.brandProfile.logoDataUrl)
      : undefined;
  const headerLabel = input.brandProfile?.headerText ?? input.title;
  const headerNone = { color: "FFFFFF", size: 0, style: BorderStyle.NONE };
  const headerLogoRight = input.brandProfile?.logoPlacement === "header_right";
  const headerChildren: (Paragraph | Table)[] = headerLogo
    ? [
        new Table({
          borders: {
            bottom: headerNone,
            insideHorizontal: headerNone,
            insideVertical: headerNone,
            left: headerNone,
            right: headerNone,
            top: headerNone,
          },
          columnWidths: [
            Math.floor(palette.textWidth * 0.45),
            palette.textWidth - Math.floor(palette.textWidth * 0.45),
          ],
          layout: TableLayoutType.FIXED,
          rows: [
            new TableRow({
              children: (() => {
                const sz = fitInside(headerLogo.data, {
                  height: 34,
                  width: 140,
                });
                const logoCell = new TableCell({
                  children: [
                    new Paragraph({
                      alignment: headerLogoRight
                        ? AlignmentType.RIGHT
                        : AlignmentType.LEFT,
                      children: [
                        new ImageRun({
                          data: headerLogo.data,
                          transformation: {
                            height: Math.round(sz.height),
                            width: Math.round(sz.width),
                          },
                          type: headerLogo.type,
                        }),
                      ],
                      spacing: { after: 0 },
                    }),
                  ],
                  verticalAlign: VerticalAlign.CENTER,
                  width: {
                    size: Math.floor(palette.textWidth * 0.45),
                    type: WidthType.DXA,
                  },
                });
                const textCell = new TableCell({
                  children: [
                    new Paragraph({
                      alignment: headerLogoRight
                        ? AlignmentType.LEFT
                        : AlignmentType.RIGHT,
                      children: [new TextRun({ ...small, text: headerLabel })],
                      spacing: { after: 0 },
                    }),
                  ],
                  verticalAlign: VerticalAlign.CENTER,
                  width: {
                    size:
                      palette.textWidth - Math.floor(palette.textWidth * 0.45),
                    type: WidthType.DXA,
                  },
                });
                return headerLogoRight
                  ? [textCell, logoCell]
                  : [logoCell, textCell];
              })(),
            }),
          ],
          width: { size: palette.textWidth, type: WidthType.DXA },
        }),
      ]
    : [
        new Paragraph({
          alignment: AlignmentType.RIGHT,
          children: [new TextRun({ ...small, text: headerLabel })],
        }),
      ];
  const footerRuns: TextRun[] = [
    ...(input.brandProfile?.footerText
      ? [
          new TextRun({
            ...small,
            text: `${input.brandProfile.footerText}  |  `,
          }),
        ]
      : []),
    new TextRun({ ...small, text: words.page[0] }),
    new TextRun({ ...small, children: [PageNumber.CURRENT] }),
    new TextRun({ ...small, text: words.page[1] }),
    new TextRun({ ...small, children: [PageNumber.TOTAL_PAGES] }),
  ];

  const document = new Document({
    creator: "Teyrin",
    features: {
      updateFields: Boolean(input.includeTableOfContents),
    },
    numbering: {
      config: [
        ...(["dot", "check", "square", "arrow", "dash"] as const).map(
          (style) => ({
            levels: [
              {
                alignment: AlignmentType.START,
                format: LevelFormat.BULLET,
                level: 0,
                style: {
                  paragraph: { indent: { hanging: 280, left: 560 } },
                  run: { color: palette.accent },
                },
                text: BULLET_GLYPHS_DOCX[style],
              },
            ],
            reference: style === "dot" ? "bullets" : `bullets-${style}`,
          }),
        ),
        ...Array.from({ length: Math.max(1, list) }, (_, index) => ({
          levels: [
            {
              alignment: AlignmentType.START,
              format: LevelFormat.DECIMAL,
              level: 0,
              style: {
                paragraph: { indent: { hanging: 360, left: 640 } },
                run: { bold: true, color: palette.accent },
              },
              text: "%1.",
            },
          ],
          reference: `numbered-${index + 1}`,
        })),
      ],
    },
    sections: [
      {
        children,
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: input.brandProfile?.footerText
                  ? AlignmentType.CENTER
                  : AlignmentType.RIGHT,
                style: "PageNumber",
                children: footerRuns,
              }),
            ],
          }),
        },
        headers: {
          default: new Header({
            children: headerChildren,
          }),
        },
        properties: {
          page: {
            size: { height: pageHeight, width: pageWidth },
            margin: {
              bottom: marginTwips(margins?.bottom),
              footer: 560,
              header: 560,
              left: marginTwips(margins?.left),
              right: marginTwips(margins?.right),
              top: marginTwips(margins?.top),
            },
          },
          titlePage: true,
        },
      },
    ],
    styles: {
      default: {
        document: {
          paragraph: { spacing: { after: 140, line: 288 } },
          run: { color: palette.body, font: palette.bodyFont, size: 22 },
        },
        heading1: {
          paragraph: {
            border: {
              bottom: {
                color: palette.rule,
                size: 6,
                space: 4,
                style: BorderStyle.SINGLE,
              },
            },
            keepNext: true,
            spacing: { after: 140, before: 400 },
          },
          run: {
            bold: true,
            color: palette.navy,
            font: palette.headingFont,
            size: 32,
          },
        },
        heading2: {
          paragraph: { keepNext: true, spacing: { after: 100, before: 280 } },
          run: {
            bold: true,
            color: palette.accent,
            font: palette.headingFont,
            size: 26,
          },
        },
        heading3: {
          paragraph: { keepNext: true, spacing: { after: 80, before: 220 } },
          run: {
            bold: true,
            color: palette.navy,
            font: palette.headingFont,
            size: 23,
          },
        },
        title: {
          paragraph: { spacing: { after: 120 } },
          run: {
            bold: true,
            color: palette.navy,
            font: palette.headingFont,
            size: 52,
          },
        },
      },
      paragraphStyles: [
        {
          basedOn: "Normal",
          id: "PageNumber",
          name: "Page Number Line",
          run: small,
        },
        {
          basedOn: "Title",
          id: "CoverTitle",
          name: "Cover Title",
          next: "Normal",
          run: {
            bold: true,
            color: palette.navy,
            font: palette.headingFont,
            size: 76,
          },
        },
        {
          basedOn: "Normal",
          id: "Subtitle",
          name: "Subtitle",
          next: "Normal",
          paragraph: { spacing: { after: 360 } },
          run: { color: palette.muted, font: palette.bodyFont, size: 28 },
        },
      ],
    },
    title: input.title,
  });

  let packed = inLanguage(
    new Uint8Array(await Packer.toBuffer(document)),
    input.language,
  );
  if (input.includeTableOfContents) {
    const files = unzipSync(packed);
    ensureUpdateFieldsOnOpen(files);
    packed = zipSync(files, { level: 6 });
  }
  if (embeddedCharts.length === 0) {
    return packed;
  }
  return injectNativeChartsIntoDocx(packed, embeddedCharts, {
    ...chartStyleFor({ bodyFont: palette.bodyFont }),
    colors: chartColorsFor(palette.accent),
    title: palette.navy,
  });
}

/** What must follow bidi in a paragraph's properties, and rtl in a run's. */
const AFTER_BIDI = new Set(
  "adjustRightInd snapToGrid spacing ind contextualSpacing mirrorIndents suppressOverlap jc textDirection textAlignment textboxTightWrap outlineLvl divId cnfStyle rPr sectPr pPrChange".split(
    " ",
  ),
);
const AFTER_RTL = new Set(
  "cs em lang eastAsianLayout specVanish oMath rPrChange".split(" "),
);
const AFTER_VISUAL = new Set(
  "tblStyleRowBandSize tblStyleColBandSize tblW jc tblCellSpacing tblInd tblBorders shd tblLayout tblCellMar tblLook tblCaption tblDescription tblPrChange".split(
    " ",
  ),
);

/**
 * Marks the document's language, so Word checks spelling in it, picks fonts
 * with its letters, and lays out Arabic, Hebrew and the like from the right.
 */
function inLanguage(
  bytes: Uint8Array,
  language: string | undefined,
): Uint8Array {
  if (!language || /^en\b/iu.test(language)) return bytes;
  const right = isRightToLeft(language);
  const font = eastAsianFont(language);
  const files = unzipSync(bytes);
  for (const name of Object.keys(files)) {
    if (!/^word\/(?:document|styles|header\d*|footer\d*)\.xml$/u.test(name))
      continue;
    const document = new DOMParser().parseFromString(
      strFromU8(files[name]!),
      "application/xml",
    );
    const each = (local: string) =>
      Array.from(document.getElementsByTagNameNS(NS.wordprocessing, local));
    const mark = (
      parent: ReturnType<typeof each>[number],
      local: string,
      later: ReadonlySet<string>,
    ) => {
      const node = document.createElementNS(NS.wordprocessing, `w:${local}`);
      let before = parent.firstChild;
      while (before && !later.has(before.nodeName.replace(/^w:/u, "")))
        before = before.nextSibling;
      parent.insertBefore(node, before);
      return node;
    };
    /** The properties of every paragraph or run, made where it has none. */
    const properties = (owner: string, local: string) =>
      each(owner).map((node) => {
        const first = node.firstChild;
        if (first?.nodeName === `w:${local}`)
          return first as ReturnType<typeof each>[number];
        const made = document.createElementNS(NS.wordprocessing, `w:${local}`);
        node.insertBefore(made, first);
        return made;
      });
    if (right) {
      for (const one of properties("p", "pPr")) mark(one, "bidi", AFTER_BIDI);
      for (const one of properties("r", "rPr")) mark(one, "rtl", AFTER_RTL);
      for (const one of each("tblPr")) mark(one, "bidiVisual", AFTER_VISUAL);
    }
    if (font)
      for (const one of each("rFonts"))
        one.setAttributeNS(NS.wordprocessing, "w:eastAsia", font);
    if (name === "word/styles.xml") {
      const base = each("rPrDefault")[0]?.firstChild as
        ReturnType<typeof each>[number] | null | undefined;
      if (base) {
        for (const old of Array.from(base.childNodes))
          if (old.nodeName === "w:lang") base.removeChild(old);
        const lang = mark(
          base,
          "lang",
          new Set(["eastAsianLayout", "specVanish", "oMath"]),
        );
        lang.setAttributeNS(NS.wordprocessing, "w:val", language);
        if (font)
          lang.setAttributeNS(NS.wordprocessing, "w:eastAsia", language);
        if (right) lang.setAttributeNS(NS.wordprocessing, "w:bidi", language);
      }
    }
    files[name] = strToU8(
      new XMLSerializer().serializeToString(document),
    ) as (typeof files)[string];
  }
  return zipSync(files, { level: 6 });
}

/** Injects native editable DrawingML charts + embedded data workbooks into a packed `.docx`. */
function injectNativeChartsIntoDocx(
  docxBytes: Uint8Array,
  charts: readonly ChartPlanV1[],
  style: ChartStyleV1,
): Uint8Array {
  const archive = unzipSync(docxBytes);
  const docXmlBytes = archive["word/document.xml"];
  const docRelsBytes = archive["word/_rels/document.xml.rels"];
  const contentTypesBytes = archive["[Content_Types].xml"];
  if (!docXmlBytes || !docRelsBytes || !contentTypesBytes) {
    throw new Error("Word chart insertion requires a complete Office package.");
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(strFromU8(docXmlBytes), "application/xml");
  // The serializer can emit xml:space or other run attributes.
  const texts = Array.from(doc.getElementsByTagNameNS(NS.wordprocessing, "t"));
  let docRelsXml = strFromU8(docRelsBytes);
  let contentTypesXml = strFromU8(contentTypesBytes);

  const newRelEntries: string[] = [];
  const newContentTypeEntries: string[] = [];

  charts.forEach((chart, idx) => {
    const chartNum = idx + 1;
    const relId = `rIdTeyrinChart${chartNum}`;
    const token = chartSlotToken(idx);
    const drawingXml =
      `<w:drawing xmlns:w="${NS.wordprocessing}">` +
      `<wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
      `<wp:extent cx="5900000" cy="2560000"/>` +
      `<wp:docPr id="${9000 + chartNum}" name="Chart ${chartNum}"/>` +
      `<a:graphic xmlns:a="${NS.a}">` +
      `<a:graphicData uri="${NS.c}">` +
      `<c:chart xmlns:c="${NS.c}" xmlns:r="${NS.officeRelationships}" r:id="${relId}"/>` +
      `</a:graphicData></a:graphic></wp:inline></w:drawing>`;

    const slots = texts.filter((node) => node.textContent === token);
    const slot = slots[0];
    const drawing = parser.parseFromString(
      drawingXml,
      "application/xml",
    ).documentElement;
    if (slots.length !== 1 || !slot?.parentNode || !drawing) {
      throw new Error("Missing or ambiguous Word chart slot.");
    }
    slot.parentNode.replaceChild(doc.importNode(drawing, true), slot);

    archive[`word/charts/chart${chartNum}.xml`] = strToU8(
      chartXml(
        // The caption above the chart already gives its title.
        { ...chart, title: undefined },
        "ChartData",
        { externalDataRelId: "rId1", style },
      ),
    ) as unknown as Uint8Array<ArrayBuffer>;
    archive[`word/embeddings/chart${chartNum}.xlsx`] = buildWorkbook({
      sheets: [
        {
          columns: ["Category", ...chart.series.map((s) => s.name)],
          name: "ChartData",
          rows: chart.categories.map((cat, cIdx) => [
            cat,
            ...chart.series.map((s) => s.values[cIdx] ?? 0),
          ]),
        },
      ],
      title: chart.title ?? `Chart ${chartNum}`,
    }) as unknown as Uint8Array<ArrayBuffer>;
    archive[`word/charts/_rels/chart${chartNum}.xml.rels`] = strToU8(
      `${XML_HEADER}<Relationships xmlns="${NS.packageRelationships}">` +
        `<Relationship Id="rId1" Type="${NS.officeRelationships}/package" Target="../embeddings/chart${chartNum}.xlsx"/>` +
        `</Relationships>`,
    ) as unknown as Uint8Array<ArrayBuffer>;

    newRelEntries.push(
      `<Relationship Id="${relId}" Type="${NS.officeRelationships}/chart" Target="charts/chart${chartNum}.xml"/>`,
    );
    newContentTypeEntries.push(
      `<Override PartName="/word/charts/chart${chartNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
    );
  });

  if (!contentTypesXml.includes('Extension="xlsx"')) {
    newContentTypeEntries.unshift(
      `<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/>`,
    );
  }

  docRelsXml = docRelsXml.replace(
    "</Relationships>",
    `${newRelEntries.join("")}</Relationships>`,
  );
  contentTypesXml = contentTypesXml.replace(
    "</Types>",
    `${newContentTypeEntries.join("")}</Types>`,
  );

  archive["word/document.xml"] = strToU8(
    new XMLSerializer().serializeToString(doc),
  );
  archive["word/_rels/document.xml.rels"] = strToU8(docRelsXml);
  archive["[Content_Types].xml"] = strToU8(contentTypesXml);

  return zipSync(archive, {
    level: 6,
    mtime: new Date("2026-01-01T00:00:00Z"),
  });
}

function blockContent(
  block: DocumentBlockV1,
  nextList: () => number,
  palette: WordStyle,
  registerChart: (chart: ChartPlanV1) => string,
): (Paragraph | Table)[] {
  switch (block.type) {
    case "heading": {
      const isBanner =
        block.level === 1 && (block.banner === true || palette.bannerHeadings);
      if (isBanner) {
        return [
          new Paragraph({
            border: {
              bottom: {
                color: palette.accent,
                size: 8,
                space: 6,
                style: BorderStyle.SINGLE,
              },
              left: {
                color: palette.navy,
                size: 24,
                space: 10,
                style: BorderStyle.SINGLE,
              },
              right: {
                color: palette.accent,
                size: 8,
                space: 8,
                style: BorderStyle.SINGLE,
              },
              top: {
                color: palette.accent,
                size: 8,
                space: 6,
                style: BorderStyle.SINGLE,
              },
            },
            children: runs(block.text, { bold: true, color: palette.navy }),
            keepNext: true,
            shading: {
              color: "auto",
              fill: palette.accentSoft,
              type: ShadingType.CLEAR,
            },
            spacing: { after: 160, before: 320 },
            style: "Heading1",
          }),
        ];
      }
      return [
        new Paragraph({
          children: runs(block.text),
          style:
            block.level === 1
              ? "Heading1"
              : block.level === 2
                ? "Heading2"
                : "Heading3",
        }),
      ];
    }
    case "paragraph": {
      const alignment =
        block.align === "center"
          ? AlignmentType.CENTER
          : block.align === "right"
            ? AlignmentType.RIGHT
            : AlignmentType.LEFT;
      const base = {
        ...(block.bold ? { bold: true } : {}),
        ...(block.textColor ? { color: block.textColor } : {}),
        ...(block.highlight && block.highlight !== "none"
          ? { highlight: block.highlight }
          : {}),
        ...(block.underline ? { underline: true } : {}),
      };
      return block.text.split(/\n{2,}/u).map(
        (text) =>
          new Paragraph({
            alignment,
            children: runs(text, base),
          }),
      );
    }
    case "quote":
      return [
        new Paragraph({
          ...panel(palette.accentSoft, palette.accent),
          children: runs(block.text, { color: palette.navy, italics: true }),
        }),
      ];
    case "bullets": {
      const ref =
        block.bulletStyle && block.bulletStyle !== "dot"
          ? `bullets-${block.bulletStyle}`
          : "bullets";
      return block.items.map(
        (item) =>
          new Paragraph({
            children: runs(item),
            numbering: { level: 0, reference: ref },
            spacing: { after: 80 },
          }),
      );
    }
    case "numbered": {
      const reference = `numbered-${nextList()}`;
      return block.items.map(
        (item) =>
          new Paragraph({
            children: runs(item),
            numbering: { level: 0, reference },
            spacing: { after: 80 },
          }),
      );
    }
    case "table":
      return [
        tableFor(block.columns, block.rows, palette, {
          ...(block.bordered !== undefined ? { bordered: block.bordered } : {}),
          ...(block.columnWidthsPct
            ? { columnWidthsPct: block.columnWidthsPct }
            : {}),
          ...(block.highlightRows
            ? { highlightRows: block.highlightRows }
            : {}),
        }),
        spacer(),
      ];
    case "key_value":
      return [
        ...(block.title
          ? [
              new Paragraph({
                children: runs(block.title, {
                  bold: true,
                  color: palette.navy,
                }),
                keepNext: true,
                spacing: { after: 80, before: 200 },
              }),
            ]
          : []),
        keyValueTable(block.items, palette, block.bordered === true),
        spacer(),
      ];
    case "page_break":
      return [new Paragraph({ children: [new PageBreak()] })];
    case "metrics":
      return [...metricCards(block.items, palette), spacer()];
    case "figure": {
      const out: (Paragraph | Table)[] = [
        new Paragraph({
          children: runs(block.title, { bold: true, color: palette.navy }),
          keepNext: true,
          spacing: { after: 80, before: 240 },
        }),
      ];
      if (block.summaryText || block.altText) {
        out.push(
          new Paragraph({
            children: runs(block.summaryText ?? block.altText ?? ""),
            spacing: { after: 80 },
          }),
        );
      }
      if (block.chart && block.chart.series.length > 0) {
        const token = registerChart(block.chart);
        out.push(
          new Paragraph({
            children: [new TextRun({ text: token })],

            spacing: { after: 120, line: 240 },
          }),
        );
        // Canonical complete multi-series table so every series is preserved identically
        out.push(
          tableFor(
            [
              block.chart.xAxisLabel ?? "Category",
              ...block.chart.series.map((s) => s.name),
            ],
            block.chart.categories.map((cat, idx) => [
              cat,
              ...block.chart!.series.map((s) =>
                chartValueText(s.values[idx], block.chart!, palette.language),
              ),
            ]),
            palette,
            { compact: true },
          ),
        );
      }
      if (block.caption || block.sourceRef) {
        out.push(
          new Paragraph({
            children: runs(
              [
                block.caption,
                block.sourceRef ? `Source: ${block.sourceRef}` : undefined,
              ]
                .filter(Boolean)
                .join(" — "),
              { color: palette.muted, italics: true },
            ),
            spacing: { after: 200, before: 100 },
          }),
        );
      } else out.push(spacer());
      return out;
    }
    case "section_break":
      return [
        new Paragraph({
          border: {
            top: {
              color: palette.rule,
              size: 6,
              space: 8,
              style: BorderStyle.SINGLE,
            },
          },
          children: block.label
            ? runs(block.label, { bold: true, color: palette.muted })
            : [],
          spacing: { after: 140, before: 220 },
        }),
      ];
    case "sources":
      return [
        new Paragraph({
          children: runs(block.title ?? "Sources", {
            bold: true,
            color: palette.navy,
          }),
          style: "Heading2",
        }),
        ...block.items.map(
          (item) =>
            new Paragraph({
              children: runs(
                `${item.label}: ${item.reference}${item.revision ? ` (rev ${item.revision})` : ""}${item.url ? ` — ${item.url}` : ""}`,
                { color: palette.muted },
              ),
              numbering: { level: 0, reference: "bullets" },
              spacing: { after: 60 },
            }),
        ),
      ];
    case "callout": {
      const fill =
        block.tone === "danger"
          ? "FEF2F2"
          : block.tone === "warning"
            ? "FEF3C7"
            : block.tone === "success"
              ? "ECFDF5"
              : palette.accentSoft;
      const borderColor =
        block.tone === "danger"
          ? "B91C1C"
          : block.tone === "warning"
            ? "B45309"
            : block.tone === "success"
              ? "15803D"
              : palette.accent;
      const titleColor = block.tone === "danger" ? "991B1B" : palette.navy;
      return [
        new Paragraph({
          ...panel(fill, borderColor),
          children: [
            ...(block.title
              ? [
                  ...runs(`${block.title}\n`, {
                    bold: true,
                    color: titleColor,
                  }),
                ]
              : []),
            ...runs(block.text, { color: palette.body }),
          ],
        }),
      ];
    }
    case "diagram": {
      const out: (Paragraph | Table)[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            children: runs(block.title, { bold: true, color: palette.navy }),
            keepNext: true,
            spacing: { after: 100, before: 240 },
          }),
        );
      }
      const rendered = block.renderedImageDataUrl
        ? decodeDataUrlImage(block.renderedImageDataUrl)
        : undefined;
      if (rendered) {
        const size = fitInside(rendered.data, { height: 420, width: 560 });
        out.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new ImageRun({
                altText: {
                  description:
                    block.caption ?? block.title ?? block.diagramType,
                  name: "Diagram",
                  title: block.title ?? "",
                },
                data: rendered.data,
                transformation: {
                  height: Math.round(size.height),
                  width: Math.round(size.width),
                },
                type: rendered.type,
              }),
            ],
            spacing: { after: 80, before: 80 },
          }),
        );
      } else {
        out.push(...stepStrips(block.steps, palette));
      }
      if (block.caption || block.sourceRef) {
        out.push(
          new Paragraph({
            children: runs(
              [
                block.caption,
                block.sourceRef ? `Source: ${block.sourceRef}` : undefined,
              ]
                .filter(Boolean)
                .join(" — "),
              { color: palette.muted, italics: true },
            ),
            spacing: { after: 200, before: 100 },
          }),
        );
      } else out.push(spacer());
      return out;
    }
    case "image": {
      const out: (Paragraph | Table)[] = [];
      const b64 =
        block.base64 ??
        block.dataUrl?.replace(/^data:image\/[^;]+;base64,/u, "");
      if (b64) {
        const data = Buffer.from(b64, "base64");
        const size = fitInside(data, { height: 420, width: 560 });
        out.push(
          new Paragraph({
            children: [
              new ImageRun({
                ...(block.altText
                  ? {
                      altText: {
                        description: block.altText,
                        name: "Picture",
                        title: "",
                      },
                    }
                  : {}),
                data,
                transformation: {
                  height: Math.round(size.height),
                  width: Math.round(size.width),
                },
                type: block.mediaType === "image/jpeg" ? "jpg" : "png",
              }),
            ],
            spacing: { after: 80, before: 120 },
          }),
        );
      }
      if (block.caption || block.sourceRef) {
        out.push(
          new Paragraph({
            children: runs(
              [
                block.caption,
                block.sourceRef ? `Source: ${block.sourceRef}` : undefined,
              ]
                .filter(Boolean)
                .join(" — "),
              { color: palette.muted, italics: true },
            ),
            spacing: { after: 200, before: 100 },
          }),
        );
      } else out.push(spacer());
      return out;
    }
    case "card_grid": {
      const out: (Paragraph | Table)[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            children: runs(block.title, { bold: true, color: palette.navy }),
            spacing: { after: 80, before: 140 },
          }),
        );
      }
      for (const card of block.cards) {
        const heading = [card.title, card.badge ? `[${card.badge}]` : undefined]
          .filter(Boolean)
          .join(" ");
        out.push(
          new Paragraph({
            children: runs(heading, { bold: true, color: palette.accent }),
            spacing: { after: 40, before: 100 },
          }),
        );
        if (card.subtitle) {
          out.push(
            new Paragraph({
              children: runs(card.subtitle, {
                color: palette.muted,
                italics: true,
              }),
              spacing: { after: 40 },
            }),
          );
        }
        if (card.body) {
          out.push(
            new Paragraph({
              children: runs(card.body),
              spacing: { after: 60 },
            }),
          );
        }
        for (const item of card.bullets ?? []) {
          out.push(
            new Paragraph({
              children: runs(`• ${item}`),
              indent: { left: 260 },
              spacing: { after: 40 },
            }),
          );
        }
      }
      return out;
    }
    case "allocation_bar": {
      const out: (Paragraph | Table)[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            children: runs(block.title, { bold: true, color: palette.navy }),
            spacing: { after: 60, before: 120 },
          }),
        );
      }
      if (block.subtitle) {
        out.push(
          new Paragraph({
            children: runs(block.subtitle, { color: palette.muted }),
            spacing: { after: 60 },
          }),
        );
      }
      for (const item of block.items) {
        const textLine = [
          `**${item.label}**`,
          item.displayValue ?? `${item.value}`,
          item.detail,
        ]
          .filter(Boolean)
          .join(" — ");
        out.push(
          new Paragraph({
            children: runs(textLine),
            indent: { left: 200 },
            spacing: { after: 40 },
          }),
        );
      }
      return out;
    }
    case "checklist": {
      const out: (Paragraph | Table)[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            children: runs(block.title, { bold: true, color: palette.navy }),
            spacing: { after: 60, before: 120 },
          }),
        );
      }
      if (block.subtitle) {
        out.push(
          new Paragraph({
            children: runs(block.subtitle, { color: palette.muted }),
            spacing: { after: 60 },
          }),
        );
      }
      for (const item of block.items) {
        const box = item.checked ? "☑" : "☐";
        const suffix = [item.tag ? `[${item.tag}]` : undefined, item.detail]
          .filter(Boolean)
          .join(" — ");
        out.push(
          new Paragraph({
            children: runs(
              `${box} ${item.text}${suffix ? ` (${suffix})` : ""}`,
            ),
            indent: { left: 200 },
            spacing: { after: 50 },
          }),
        );
      }
      return out;
    }
    case "code_block": {
      const out: (Paragraph | Table)[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            children: runs(block.title, { bold: true, color: palette.navy }),
            spacing: { after: 40, before: 120 },
          }),
        );
      }
      for (const line of block.code.split(/\r?\n/u)) {
        out.push(
          new Paragraph({
            children: runs(line || " ", { color: palette.body }),
            indent: { left: 220 },
            spacing: { after: 20 },
          }),
        );
      }
      return out;
    }
    case "numbered_steps": {
      const out: (Paragraph | Table)[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            children: runs(block.title, { bold: true, color: palette.navy }),
            spacing: { after: 60, before: 120 },
          }),
        );
      }
      block.steps.forEach((step, idx) => {
        const num = step.badge ?? String(idx + 1).padStart(2, "0");
        out.push(
          new Paragraph({
            children: runs(
              `${num}. **${step.label}**${step.detail ? ` — ${step.detail}` : ""}`,
            ),
            indent: { left: 200 },
            spacing: { after: 50 },
          }),
        );
      });
      return out;
    }
    case "architecture_layers": {
      const out: (Paragraph | Table)[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            children: runs(block.title, { bold: true, color: palette.navy }),
            spacing: { after: 60, before: 120 },
          }),
        );
      }
      block.layers.forEach((layer, idx) => {
        const summary = layer.nodes
          .map((n) => (n.subtitle ? `${n.title} (${n.subtitle})` : n.title))
          .join(" | ");
        out.push(
          new Paragraph({
            children: runs(`Layer ${idx + 1}: ${summary}`),
            indent: { left: 200 },
            spacing: { after: 50 },
          }),
        );
      });
      if (block.caption) {
        out.push(
          new Paragraph({
            children: runs(block.caption, {
              color: palette.muted,
              italics: true,
            }),
            spacing: { after: 80 },
          }),
        );
      }
      return out;
    }
    case "appendix": {
      const out: (Paragraph | Table)[] = [
        new Paragraph({
          children: runs(block.title),
          pageBreakBefore: true,
          style: "Heading1",
        }),
      ];
      for (const inner of block.blocks) {
        out.push(...blockContent(inner, nextList, palette, registerChart));
      }
      return out;
    }
  }
}

/** Space under a table, which Word cannot give the table itself. */
function spacer(): Paragraph {
  return new Paragraph({ children: [], spacing: { after: 60, line: 200 } });
}

const MIN_COLUMN_SHARE = 0.09;

/** Column widths that follow the text, so short columns do not waste room. */
function columnWidthsFor(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  width: number,
): number[] {
  const plain = (text: string) => text.replace(/\*/gu, "").length;
  const weights = columns.map((column, index) => {
    const lengths = rows.map((row) => plain(row[index] ?? ""));
    const longest = Math.max(plain(column), ...lengths, 4);
    // Long text wraps, so its column grows more slowly than its length.
    return longest <= 18 ? longest + 3 : 18 + 3 + Math.sqrt(longest - 18) * 4;
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const least = Math.min(MIN_COLUMN_SHARE, 1 / columns.length);
  const shares = weights.map((weight) => Math.max(least, weight / total));
  const sum = shares.reduce((a, b) => a + b, 0);
  return shares.map((share) => Math.floor((share / sum) * width));
}

function keyValueTable(
  items: readonly DocumentControlEntryV1[],
  palette: WordStyle,
  bordered: boolean,
): Table {
  const line = { color: palette.rule, size: 4, style: BorderStyle.SINGLE };
  const none = { color: "FFFFFF", size: 0, style: BorderStyle.NONE };
  const leftW = Math.floor(palette.textWidth * 0.34);
  const rightW = palette.textWidth - leftW;
  const edge = bordered ? line : none;
  return new Table({
    borders: {
      bottom: edge,
      insideHorizontal: bordered ? line : none,
      insideVertical: bordered ? line : none,
      left: edge,
      right: edge,
      top: edge,
    },
    columnWidths: [leftW, rightW],
    layout: TableLayoutType.FIXED,
    rows: items.map(
      (item) =>
        new TableRow({
          cantSplit: true,
          children: [
            new TableCell({
              children: [
                new Paragraph({
                  children: runs(item.label, {
                    bold: true,
                    color: palette.navy,
                    size: 20,
                  }),
                  spacing: { after: 0, line: 240 },
                }),
              ],
              margins: { bottom: 70, left: 120, right: 120, top: 70 },
              ...(bordered
                ? {
                    shading: {
                      color: "auto",
                      fill: palette.tableStripe,
                      type: ShadingType.CLEAR,
                    },
                  }
                : {}),
              verticalAlign: VerticalAlign.CENTER,
              width: { size: leftW, type: WidthType.DXA },
            }),
            new TableCell({
              children: [
                new Paragraph({
                  children: runs(item.value, { size: 20 }),
                  spacing: { after: 0, line: 240 },
                }),
              ],
              margins: { bottom: 70, left: 120, right: 120, top: 70 },
              verticalAlign: VerticalAlign.CENTER,
              width: { size: rightW, type: WidthType.DXA },
            }),
          ],
        }),
    ),
    width: { size: palette.textWidth, type: WidthType.DXA },
  });
}

function tableFor(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  palette: WordStyle,
  options: {
    readonly bordered?: boolean;
    readonly columnWidthsPct?: readonly number[];
    readonly compact?: boolean;
    readonly highlightRows?: readonly number[];
  } = {},
): Table {
  const line = { color: palette.rule, size: 4, style: BorderStyle.SINGLE };
  const none = { color: "FFFFFF", size: 0, style: BorderStyle.NONE };
  const highlighted = new Set(options.highlightRows ?? []);
  const numericColumn = columns.map((_, index) => {
    const values = rows
      .map((row) => (row[index] ?? "").trim())
      .filter((value) => value !== "" && value !== "-" && value !== "—");
    return values.length > 0 && values.every(isNumericText);
  });
  const pad = options.compact ? 50 : 90;
  const margins = { bottom: pad, left: 140, right: 140, top: pad };
  const spacing = { after: 0, line: 252 };
  const columnWidths =
    options.columnWidthsPct && options.columnWidthsPct.length === columns.length
      ? (() => {
          const sum = options.columnWidthsPct.reduce((a, b) => a + b, 0);
          return options.columnWidthsPct.map((pct) =>
            Math.floor((pct / sum) * palette.textWidth),
          );
        })()
      : columnWidthsFor(columns, rows, palette.textWidth);
  const size = options.compact ? 19 : 21;
  const alignment = (index: number) =>
    numericColumn[index] ? AlignmentType.RIGHT : AlignmentType.LEFT;
  const width = (index: number) => ({
    size: columnWidths[index] ?? columnWidths[0]!,
    type: WidthType.DXA,
  });
  const outer = options.bordered ? line : none;
  return new Table({
    borders: {
      bottom: line,
      insideHorizontal: line,
      insideVertical: outer,
      left: outer,
      right: outer,
      top: outer,
    },
    columnWidths,
    layout: TableLayoutType.FIXED,
    rows: [
      new TableRow({
        cantSplit: true,
        children: columns.map(
          (column, index) =>
            new TableCell({
              children: [
                new Paragraph({
                  alignment: alignment(index),
                  children: runs(column, {
                    bold: true,
                    color: options.compact ? palette.navy : "FFFFFF",
                    size,
                  }),
                  keepNext: true,
                  spacing,
                }),
              ],
              margins,
              shading: {
                color: "auto",
                fill: options.compact
                  ? palette.tableStripe
                  : palette.tableHeader,
                type: ShadingType.CLEAR,
              },
              verticalAlign: VerticalAlign.CENTER,
              width: width(index),
            }),
        ),
        tableHeader: true,
      }),
      ...rows.map((row, rowIndex) => {
        const isTotal =
          rowIndex === rows.length - 1 && isTotalLabel(row[0] ?? "");
        const isHighlighted = highlighted.has(rowIndex + 1);
        const fill = isHighlighted
          ? "FEF08A"
          : isTotal
            ? palette.accentSoft
            : rowIndex % 2 === 1 && !options.compact
              ? palette.tableStripe
              : undefined;
        return new TableRow({
          cantSplit: true,
          children: row.map(
            (cell, index) =>
              new TableCell({
                ...(isTotal
                  ? {
                      borders: {
                        top: {
                          color: palette.navy,
                          size: 8,
                          style: BorderStyle.SINGLE,
                        },
                      },
                    }
                  : {}),
                children: [
                  new Paragraph({
                    alignment: alignment(index),
                    children: runs(cell, {
                      ...(isTotal ? { bold: true, color: palette.navy } : {}),
                      size,
                    }),
                    // Short tables stay on one page.
                    keepNext: rows.length <= 8 && rowIndex < rows.length - 1,
                    spacing,
                  }),
                ],
                margins,
                ...(fill
                  ? {
                      shading: { color: "auto", fill, type: ShadingType.CLEAR },
                    }
                  : {}),
                verticalAlign: VerticalAlign.CENTER,
                width: width(index),
              }),
          ),
        });
      }),
    ],
    width: {
      size: columnWidths.reduce((a, b) => a + b, 0),
      type: WidthType.DXA,
    },
  });
}

/** Rows of shaded cards with white gaps between them. */
function cardRows(
  cards: readonly (readonly Paragraph[])[],
  perRow: number,
  palette: WordStyle,
): Table {
  const none = { color: "FFFFFF", size: 0, style: BorderStyle.NONE };
  const gap = { color: "FFFFFF", size: 48, style: BorderStyle.SINGLE };
  const accent = { color: palette.accent, size: 18, style: BorderStyle.SINGLE };
  const each = Math.floor(palette.textWidth / perRow);
  const rows: TableRow[] = [];
  for (let at = 0; at < cards.length; at += perRow) {
    rows.push(
      new TableRow({
        cantSplit: true,
        children: Array.from({ length: perRow }, (_, column) => {
          const card = cards[at + column];
          return new TableCell({
            borders: {
              bottom: at + perRow < cards.length ? gap : none,
              left: column > 0 ? gap : none,
              right: column < perRow - 1 ? gap : none,
              top: card ? accent : none,
            },
            children: card ? [...card] : [new Paragraph({ children: [] })],
            margins: { bottom: 150, left: 170, right: 120, top: 130 },
            ...(card
              ? {
                  shading: {
                    color: "auto",
                    fill: palette.accentSoft,
                    type: ShadingType.CLEAR,
                  },
                }
              : {}),
            width: { size: each, type: WidthType.DXA },
          });
        }),
      }),
    );
  }
  return new Table({
    borders: {
      bottom: none,
      insideHorizontal: none,
      insideVertical: none,
      left: none,
      right: none,
      top: none,
    },
    columnWidths: Array.from({ length: perRow }, () => each),
    layout: TableLayoutType.FIXED,
    rows,
    width: { size: each * perRow, type: WidthType.DXA },
  });
}

function cardsPerRow(count: number): number {
  return count <= 4 ? Math.max(1, count) : count === 5 || count === 6 ? 3 : 4;
}

function cardLine(
  text: string,
  style: Parameters<typeof runs>[1],
  after = 0,
): Paragraph {
  return new Paragraph({
    children: runs(text, style),
    spacing: { after, line: 252 },
  });
}

/** Headline numbers as cards: a small label, a large value and the change. */
function metricCards(
  items: Extract<DocumentBlockV1, { readonly type: "metrics" }>["items"],
  palette: WordStyle,
): Table[] {
  const perRow = cardsPerRow(items.length);
  const longest = Math.max(
    ...items.map((item) => `${item.value} ${item.unit ?? ""}`.trim().length),
  );
  const size = longest > 44 / perRow ? 26 : longest > 30 / perRow ? 32 : 38;
  return [
    cardRows(
      items.map((item) => [
        cardLine(item.label, { color: palette.muted, size: 18 }, 40),
        cardLine(
          [item.value, item.unit].filter(Boolean).join(" "),
          { bold: true, color: palette.navy, size },
          item.delta ? 20 : 0,
        ),
        ...(item.delta
          ? [
              cardLine(item.delta, {
                bold: true,
                color: palette.accent,
                size: 18,
              }),
            ]
          : []),
      ]),
      perRow,
      palette,
    ),
  ];
}

/** A process or timeline as numbered cards read from left to right. */
function stepStrips(
  steps: Extract<DocumentBlockV1, { readonly type: "diagram" }>["steps"],
  palette: WordStyle,
): Table[] {
  return [
    cardRows(
      steps.map((step, index) => [
        cardLine(
          step.date ?? `Step ${index + 1}`,
          { bold: true, color: palette.accent, size: 18 },
          30,
        ),
        cardLine(
          step.label,
          { bold: true, color: palette.navy, size: 22 },
          step.detail || step.status ? 30 : 0,
        ),
        ...(step.detail || step.status
          ? [cardLine(step.detail ?? step.status!, { size: 19 })]
          : []),
      ]),
      cardsPerRow(steps.length),
      palette,
    ),
  ];
}

/** Text runs with **bold**, *italic*, and ==highlight== marks, and line breaks kept. */
export function runs(
  text: string,
  base: {
    readonly bold?: boolean;
    readonly color?: string;
    readonly highlight?: HighlightColorV1;
    readonly italics?: boolean;
    readonly size?: number;
    readonly underline?: boolean;
  } = {},
): TextRun[] {
  const result: TextRun[] = [];
  for (const piece of inlineMarks(text)) {
    const highlightKey = piece.highlight
      ? "yellow"
      : base.highlight && base.highlight !== "none"
        ? base.highlight
        : undefined;
    const docxHighlight = highlightKey
      ? DOCX_HIGHLIGHT_MAP[highlightKey]
      : undefined;
    piece.text.split("\n").forEach((line, index) => {
      result.push(
        new TextRun({
          ...(index > 0 ? { break: 1 } : {}),
          bold: Boolean(base.bold || piece.bold),
          ...(base.color ? { color: base.color } : {}),
          ...(docxHighlight ? { highlight: docxHighlight } : {}),
          italics: Boolean(base.italics || piece.italic),
          ...(base.size ? { size: base.size } : {}),
          text: line,
          ...(base.underline
            ? { underline: { type: UnderlineType.SINGLE } }
            : {}),
        }),
      );
    });
  }
  return result;
}

/** Splits **bold**, *italic*, and ==highlight== spans; unmatched marks stay as typed. */
export function inlineMarks(text: string): {
  readonly bold: boolean;
  readonly highlight?: boolean;
  readonly italic: boolean;
  readonly text: string;
}[] {
  const pieces: {
    bold: boolean;
    highlight?: boolean;
    italic: boolean;
    text: string;
  }[] = [];
  const pattern = /\*\*([^*\n]+)\*\*|==([^=\n]+)==|\*([^*\n]+)\*/gu;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last)
      pieces.push({
        bold: false,
        italic: false,
        text: text.slice(last, match.index),
      });
    pieces.push(
      match[1] !== undefined
        ? { bold: true, italic: false, text: match[1] }
        : match[2] !== undefined
          ? { bold: false, highlight: true, italic: false, text: match[2] }
          : { bold: false, italic: true, text: match[3]! },
    );
    last = match.index + match[0].length;
  }
  if (last < text.length)
    pieces.push({ bold: false, italic: false, text: text.slice(last) });
  return pieces.length ? pieces : [{ bold: false, italic: false, text }];
}
