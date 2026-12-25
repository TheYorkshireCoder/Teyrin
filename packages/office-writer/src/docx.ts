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
  Bookmark,
  BorderStyle,
  Document,
  Footer,
  Header,
  ImageRun,
  InternalHyperlink,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} from "docx";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import {
  normalizeDocumentBlocks,
  resolveDocumentPalette,
  type DocumentPaletteTokensV1,
} from "./document-normalize.js";
import type {
  ChartPlanV1,
  DocumentBlockV1,
  DocumentBrandProfileV1,
  DocumentCoverPageV1,
  DocumentPaletteNameV1,
  DocumentTemplateV1,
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
  readonly language?: string;
  readonly textWidth: number;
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

  const children: (Paragraph | Table)[] = [];

  if (input.coverPage) {
    const cover = input.coverPage;
    if (cover.badge) {
      children.push(
        new Paragraph({
          children: runs(cover.badge.toUpperCase(), {
            bold: true,
            color: palette.accent,
          }),
          spacing: { after: 160, before: 3_400 },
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
          before: cover.badge ? 0 : 3_400,
        },
        style: "CoverTitle",
      }),
    );
    if (input.subtitle) {
      children.push(
        new Paragraph({
          children: runs(input.subtitle),
          spacing: { after: 560 },
          style: "Subtitle",
        }),
      );
    }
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

  let anchored = false;
  let breakBefore = false;
  if (input.includeTableOfContents) {
    const headings = blocks.filter(
      (b): b is Extract<DocumentBlockV1, { readonly type: "heading" }> =>
        b.type === "heading" && b.level <= 2,
    );
    if (headings.length > 0) {
      children.push(
        new Paragraph({
          children: runs(words.contents),
          style: "Heading1",
        }),
        ...headings.map(
          (h, index) =>
            new Paragraph({
              border: {
                bottom: {
                  color: palette.rule,
                  size: 4,
                  space: 5,
                  style: BorderStyle.SINGLE,
                },
              },
              children: [
                new InternalHyperlink({
                  anchor: headingAnchor(index),
                  children: runs(h.text, {
                    bold: h.level === 1,
                    color: h.level === 1 ? palette.navy : palette.body,
                  }),
                }),
              ],
              indent: { left: (h.level - 1) * 280 },
              spacing: { after: 110, before: 40 },
            }),
        ),
      );
      anchored = true;
      // After a cover, a long contents list has a page to itself.
      if (input.coverPage && headings.length > 7) breakBefore = true;
    }
  }

  let headingNumber = 0;
  let list = 0;
  if (breakBefore)
    children.push(new Paragraph({ children: [new PageBreak()] }));
  for (const block of blocks) {
    if (anchored && block.type === "heading" && block.level <= 2) {
      children.push(
        new Paragraph({
          children: [
            new Bookmark({
              children: runs(block.text),
              id: headingAnchor(headingNumber),
            }),
          ],
          style: `Heading${block.level}`,
        }),
      );
      headingNumber += 1;
      continue;
    }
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
  const document = new Document({
    creator: "Teyrin",
    numbering: {
      config: [
        {
          levels: [
            {
              alignment: AlignmentType.START,
              format: LevelFormat.BULLET,
              level: 0,
              style: {
                paragraph: { indent: { hanging: 280, left: 560 } },
                run: { color: palette.accent },
              },
              text: "•",
            },
          ],
          reference: "bullets",
        },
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
                alignment: AlignmentType.RIGHT,
                style: "PageNumber",
                children: [
                  new TextRun({ ...small, text: words.page[0] }),
                  new TextRun({ ...small, children: [PageNumber.CURRENT] }),
                  new TextRun({ ...small, text: words.page[1] }),
                  new TextRun({
                    ...small,
                    children: [PageNumber.TOTAL_PAGES],
                  }),
                ],
              }),
            ],
          }),
        },
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [new TextRun({ ...small, text: input.title })],
              }),
            ],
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

  const packed = inLanguage(
    new Uint8Array(await Packer.toBuffer(document)),
    input.language,
  );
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
    case "heading":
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
    case "paragraph":
      return block.text
        .split(/\n{2,}/u)
        .map((text) => new Paragraph({ children: runs(text) }));
    case "quote":
      return [
        new Paragraph({
          ...panel(palette.accentSoft, palette.accent),
          children: runs(block.text, { color: palette.navy, italics: true }),
        }),
      ];
    case "bullets":
      return block.items.map(
        (item) =>
          new Paragraph({
            children: runs(item),
            numbering: { level: 0, reference: "bullets" },
            spacing: { after: 80 },
          }),
      );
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
      return [tableFor(block.columns, block.rows, palette), spacer()];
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
        block.tone === "warning"
          ? "FEF3C7"
          : block.tone === "success"
            ? "ECFDF5"
            : palette.accentSoft;
      const borderColor =
        block.tone === "warning"
          ? "B45309"
          : block.tone === "success"
            ? "15803D"
            : palette.accent;
      return [
        new Paragraph({
          ...panel(fill, borderColor),
          children: [
            ...(block.title
              ? [
                  ...runs(`${block.title}\n`, {
                    bold: true,
                    color: palette.navy,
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
      out.push(...stepStrips(block.steps, palette));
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

function tableFor(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  palette: WordStyle,
  options: { readonly compact?: boolean } = {},
): Table {
  const line = { color: palette.rule, size: 4, style: BorderStyle.SINGLE };
  const none = { color: "FFFFFF", size: 0, style: BorderStyle.NONE };
  const numericColumn = columns.map((_, index) => {
    const values = rows
      .map((row) => (row[index] ?? "").trim())
      .filter((value) => value !== "" && value !== "-" && value !== "—");
    return values.length > 0 && values.every(isNumericText);
  });
  const pad = options.compact ? 50 : 90;
  const margins = { bottom: pad, left: 140, right: 140, top: pad };
  const spacing = { after: 0, line: 252 };
  const columnWidths = columnWidthsFor(columns, rows, palette.textWidth);
  const size = options.compact ? 19 : 21;
  const alignment = (index: number) =>
    numericColumn[index] ? AlignmentType.RIGHT : AlignmentType.LEFT;
  const width = (index: number) => ({
    size: columnWidths[index] ?? columnWidths[0]!,
    type: WidthType.DXA,
  });
  return new Table({
    borders: {
      bottom: line,
      insideHorizontal: line,
      insideVertical: none,
      left: none,
      right: none,
      top: none,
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
        const fill = isTotal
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

function headingAnchor(index: number): string {
  return `section_${index + 1}`;
}

/** Text runs with **bold** and *italic* marks, and line breaks kept. */
export function runs(
  text: string,
  base: {
    readonly bold?: boolean;
    readonly color?: string;
    readonly italics?: boolean;
    readonly size?: number;
  } = {},
): TextRun[] {
  const result: TextRun[] = [];
  for (const piece of inlineMarks(text)) {
    piece.text.split("\n").forEach((line, index) => {
      result.push(
        new TextRun({
          ...(index > 0 ? { break: 1 } : {}),
          bold: Boolean(base.bold || piece.bold),
          ...(base.color ? { color: base.color } : {}),
          italics: Boolean(base.italics || piece.italic),
          ...(base.size ? { size: base.size } : {}),
          text: line,
        }),
      );
    });
  }
  return result;
}

/** Splits **bold** and *italic* spans; unmatched marks stay as typed. */
export function inlineMarks(text: string): {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly text: string;
}[] {
  const pieces: { bold: boolean; italic: boolean; text: string }[] = [];
  const pattern = /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/gu;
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
        : { bold: false, italic: true, text: match[2]! },
    );
    last = match.index + match[0].length;
  }
  if (last < text.length)
    pieces.push({ bold: false, italic: false, text: text.slice(last) });
  return pieces.length ? pieces : [{ bold: false, italic: false, text }];
}
