import { fitInside } from "./image-size.js";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  ImageRun,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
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
import { buildWorkbook, chartXml } from "./xlsx.js";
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

const NUMERIC_CELL = /^[-+(]?[£$€¥]?\s?\d[\d,.]*\s?%?[)]?$/u;

function chartSlotToken(slotIndex: number): string {
  return `__TEYRIN_DOCX_CHART_${slotIndex}__`;
}

/** A Word document from a plan: templates, cover page, headings, diagrams, tables, native multi-series charts, and sources. */
export async function buildWordDocument(input: {
  readonly blocks: readonly DocumentBlockV1[];
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly coverPage?: DocumentCoverPageV1;
  readonly includeTableOfContents?: boolean;
  readonly palette?: DocumentPaletteNameV1;
  readonly subtitle?: string;
  readonly template?: DocumentTemplateV1;
  readonly title: string;
}): Promise<Uint8Array> {
  const palette = resolveDocumentPalette(
    input.template,
    input.palette,
    input.brandProfile,
  );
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
          spacing: { after: 120, before: 900 },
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
          before: cover.badge ? 0 : 900,
        },
        style: "Title",
      }),
    );
    if (input.subtitle) {
      children.push(
        new Paragraph({
          children: runs(input.subtitle),
          spacing: { after: 320 },
          style: "Subtitle",
        }),
      );
    }
    const metaLines = [
      cover.organization ? `Organisation: ${cover.organization}` : undefined,
      cover.author ? `Prepared by: ${cover.author}` : undefined,
      cover.date ? `Date: ${cover.date}` : undefined,
      cover.version ? `Version: ${cover.version}` : undefined,
      cover.classification
        ? `Classification: ${cover.classification}`
        : undefined,
    ].filter((line): line is string => Boolean(line));
    for (const line of metaLines) {
      children.push(
        new Paragraph({
          children: runs(line, { color: palette.muted }),
          spacing: { after: 60 },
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

  if (input.includeTableOfContents) {
    const headings = blocks.filter(
      (b): b is Extract<DocumentBlockV1, { readonly type: "heading" }> =>
        b.type === "heading" && b.level <= 2,
    );
    if (headings.length > 0) {
      children.push(
        new Paragraph({
          children: runs("Contents"),
          style: "Heading1",
        }),
        ...headings.map(
          (h) =>
            new Paragraph({
              children: runs(h.text, { color: palette.navy }),
              indent: { left: (h.level - 1) * 280 },
              spacing: { after: 60 },
            }),
        ),
      );
    }
  }

  let list = 0;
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
                children: [
                  new TextRun({
                    ...small,
                    children: [
                      "Page ",
                      PageNumber.CURRENT,
                      " of ",
                      PageNumber.TOTAL_PAGES,
                    ],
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
            size: { height: 16_838, width: 11_906 },
            margin: {
              bottom:
                input.brandProfile?.marginsMm?.bottom !== undefined
                  ? Math.round(input.brandProfile.marginsMm.bottom * 56.6929)
                  : 1300,
              footer: 560,
              header: 560,
              left:
                input.brandProfile?.marginsMm?.left !== undefined
                  ? Math.round(input.brandProfile.marginsMm.left * 56.6929)
                  : 1300,
              right:
                input.brandProfile?.marginsMm?.right !== undefined
                  ? Math.round(input.brandProfile.marginsMm.right * 56.6929)
                  : 1300,
              top:
                input.brandProfile?.marginsMm?.top !== undefined
                  ? Math.round(input.brandProfile.marginsMm.top * 56.6929)
                  : 1300,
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

  const packed = new Uint8Array(await Packer.toBuffer(document));
  if (embeddedCharts.length === 0) {
    return packed;
  }
  return injectNativeChartsIntoDocx(packed, embeddedCharts);
}

/** Injects native editable DrawingML charts + embedded data workbooks into a packed `.docx`. */
function injectNativeChartsIntoDocx(
  docxBytes: Uint8Array,
  charts: readonly ChartPlanV1[],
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
      `<wp:extent cx="5486400" cy="2377440"/>` +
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
      chartXml(chart, "ChartData", { externalDataRelId: "rId1" }),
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
  palette: DocumentPaletteTokensV1,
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
          border: {
            left: {
              color: palette.accent,
              size: 24,
              space: 10,
              style: BorderStyle.SINGLE,
            },
          },
          children: runs(block.text, { color: palette.navy }),
          indent: { left: 240, right: 240 },
          shading: {
            color: "auto",
            fill: palette.accentSoft,
            type: ShadingType.CLEAR,
          },
          spacing: { after: 200, before: 120, line: 300 },
        }),
      ];
    case "bullets":
      return block.items.map(
        (item) =>
          new Paragraph({
            children: runs(item),
            numbering: { level: 0, reference: "bullets" },
            spacing: { after: 60 },
          }),
      );
    case "numbered": {
      const reference = `numbered-${nextList()}`;
      return block.items.map(
        (item) =>
          new Paragraph({
            children: runs(item),
            numbering: { level: 0, reference },
            spacing: { after: 60 },
          }),
      );
    }
    case "table":
      return [
        tableFor(block.columns, block.rows, palette),
        new Paragraph({ children: [] }),
      ];
    case "metrics": {
      const cols = block.items.map((item) => item.label);
      const row = block.items.map((item) =>
        [
          item.value,
          item.unit ? item.unit : undefined,
          item.delta ? `(${item.delta})` : undefined,
        ]
          .filter(Boolean)
          .join(" "),
      );
      return [tableFor(cols, [row], palette), new Paragraph({ children: [] })];
    }
    case "figure": {
      const out: (Paragraph | Table)[] = [
        new Paragraph({
          children: runs(block.title, { bold: true, color: palette.navy }),
          spacing: { after: 60, before: 160 },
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
            spacing: { after: 80 },
          }),
        );
        // Canonical complete multi-series table so every series is preserved identically
        out.push(
          tableFor(
            ["Category", ...block.chart.series.map((s) => s.name)],
            block.chart.categories.map((cat, idx) => [
              cat,
              ...block.chart!.series.map((s) => String(s.values[idx] ?? "")),
            ]),
            palette,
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
            spacing: { after: 140 },
          }),
        );
      }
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
          border: {
            left: {
              color: borderColor,
              size: 24,
              space: 10,
              style: BorderStyle.SINGLE,
            },
          },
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
          indent: { left: 200, right: 200 },
          shading: {
            color: "auto",
            fill,
            type: ShadingType.CLEAR,
          },
          spacing: { after: 160, before: 120 },
        }),
      ];
    }
    case "diagram": {
      const out: (Paragraph | Table)[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            children: runs(block.title, { bold: true, color: palette.navy }),
            spacing: { after: 60, before: 160 },
          }),
        );
      }
      out.push(
        tableFor(
          block.steps.some((s) => Boolean(s.date))
            ? ["Step", "Date", "Detail"]
            : ["Step", "Detail"],
          block.steps.map((s) =>
            block.steps.some((step) => Boolean(step.date))
              ? [s.label, s.date ?? "—", s.detail ?? s.status ?? ""]
              : [s.label, s.detail ?? s.status ?? ""],
          ),
          palette,
        ),
      );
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
            spacing: { after: 140 },
          }),
        );
      }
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
            spacing: { after: 140 },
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

function tableFor(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  palette: DocumentPaletteTokensV1,
): Table {
  const line = { color: palette.rule, size: 4, style: BorderStyle.SINGLE };
  const none = { color: "FFFFFF", size: 0, style: BorderStyle.NONE };
  const numericColumn = columns.map(
    (_, index) =>
      rows.length > 0 &&
      rows.every((row) => {
        const value = (row[index] ?? "").trim();
        return value === "" || NUMERIC_CELL.test(value);
      }),
  );
  const margins = { bottom: 90, left: 140, right: 140, top: 90 };
  const textWidth = 11_906 - 2 * 1_300;
  const columnWidths = columns.map(() =>
    Math.floor(textWidth / Math.max(1, columns.length)),
  );
  return new Table({
    columnWidths,
    borders: {
      bottom: line,
      insideHorizontal: line,
      insideVertical: none,
      left: none,
      right: none,
      top: none,
    },
    rows: [
      new TableRow({
        children: columns.map(
          (column, index) =>
            new TableCell({
              children: [
                new Paragraph({
                  alignment: numericColumn[index]
                    ? AlignmentType.RIGHT
                    : AlignmentType.LEFT,
                  children: runs(column, { bold: true, color: "FFFFFF" }),
                  spacing: { after: 0 },
                }),
              ],
              margins,
              shading: {
                color: "auto",
                fill: palette.tableHeader,
                type: ShadingType.CLEAR,
              },
              verticalAlign: VerticalAlign.CENTER,
            }),
        ),
        tableHeader: true,
      }),
      ...rows.map(
        (row, rowIndex) =>
          new TableRow({
            cantSplit: true,
            children: row.map(
              (cell, index) =>
                new TableCell({
                  children: [
                    new Paragraph({
                      alignment: numericColumn[index]
                        ? AlignmentType.RIGHT
                        : AlignmentType.LEFT,
                      children: runs(cell),
                      spacing: { after: 0 },
                    }),
                  ],
                  margins,
                  ...(rowIndex % 2 === 1
                    ? {
                        shading: {
                          color: "auto",
                          fill: palette.tableStripe,
                          type: ShadingType.CLEAR,
                        },
                      }
                    : {}),
                  verticalAlign: VerticalAlign.CENTER,
                }),
            ),
          }),
      ),
    ],
    width: { size: 100, type: WidthType.PERCENTAGE },
  });
}

/** Text runs with **bold** and *italic* marks, and line breaks kept. */
export function runs(
  text: string,
  base: {
    readonly bold?: boolean;
    readonly color?: string;
    readonly italics?: boolean;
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
