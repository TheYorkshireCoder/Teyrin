import { strToU8, zipSync } from "fflate";

/*
 * Test fixtures built in code, so the suite carries no binary files: a plain
 * multi-page PDF and minimal Word, PowerPoint and Excel containers.
 */

/** A valid PDF with one line of Helvetica text per page. */
export function pdfWithPages(pages: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 4 + index * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  pages.forEach((text, index) => {
    const pageId = pageIds[index]!;
    const escaped = text.replace(/[\\()]/gu, (char) => `\\${char}`);
    const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] =
      `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`;
  });
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(body, "latin1");
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) {
    body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, "latin1"));
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`;

function zip(entries: Record<string, string>): Uint8Array {
  return zipSync(
    Object.fromEntries(
      Object.entries({ "[Content_Types].xml": CONTENT_TYPES, ...entries }).map(
        ([name, value]) => [name, strToU8(value)],
      ),
    ),
  );
}

export function docxWith(
  blocks: readonly (
    | { readonly heading: string }
    | { readonly paragraph: string }
    | { readonly table: readonly (readonly string[])[] }
  )[],
): Uint8Array {
  const run = (text: string) =>
    `<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
  const body = blocks
    .map((block) => {
      if ("heading" in block) {
        return `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${run(block.heading)}</w:p>`;
      }
      if ("paragraph" in block) return `<w:p>${run(block.paragraph)}</w:p>`;
      return `<w:tbl>${block.table
        .map(
          (row) =>
            `<w:tr>${row.map((cell) => `<w:tc><w:p>${run(cell)}</w:p></w:tc>`).join("")}</w:tr>`,
        )
        .join("")}</w:tbl>`;
    })
    .join("");
  return zip({
    "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  });
}

export function pptxWith(
  slides: readonly {
    readonly lines: readonly string[];
    readonly notes?: string;
  }[],
): Uint8Array {
  const entries: Record<string, string> = {};
  const ids: string[] = [];
  const rels: string[] = [];
  slides.forEach((slide, index) => {
    const number = index + 1;
    ids.push(`<p:sldId id="${255 + number}" r:id="rId${number}"/>`);
    rels.push(
      `<Relationship Id="rId${number}" Type="slide" Target="slides/slide${number}.xml"/>`,
    );
    entries[`ppt/slides/slide${number}.xml`] =
      `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${slide.lines
        .map(
          (line) =>
            `<p:sp><p:txBody><a:p><a:r><a:t>${escapeXml(line)}</a:t></a:r></a:p></p:txBody></p:sp>`,
        )
        .join("")}</p:spTree></p:cSld></p:sld>`;
    if (slide.notes) {
      entries[`ppt/slides/_rels/slide${number}.xml.rels`] =
        `<Relationships><Relationship Id="rId9" Type="notesSlide" Target="../notesSlides/notesSlide${number}.xml"/></Relationships>`;
      entries[`ppt/notesSlides/notesSlide${number}.xml`] =
        `<p:notes xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>${number}</a:t></a:r></a:p><a:p><a:r><a:t>${escapeXml(slide.notes)}</a:t></a:r></a:p></p:notes>`;
    }
  });
  entries["ppt/presentation.xml"] =
    `<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>${ids.join("")}</p:sldIdLst></p:presentation>`;
  entries["ppt/_rels/presentation.xml.rels"] =
    `<Relationships>${rels.join("")}</Relationships>`;
  return zip(entries);
}

/** Cells as [reference, value] or [reference, value, formula]; strings are shared. */
export function xlsxWith(
  sheets: readonly {
    readonly name: string;
    readonly cells: readonly (readonly [string, string | number, string?])[];
  }[],
): Uint8Array {
  const shared: string[] = [];
  const entries: Record<string, string> = {};
  const sheetTags: string[] = [];
  const rels: string[] = [];
  sheets.forEach((sheet, index) => {
    const number = index + 1;
    sheetTags.push(
      `<sheet name="${escapeXml(sheet.name)}" sheetId="${number}" r:id="rId${number}"/>`,
    );
    rels.push(
      `<Relationship Id="rId${number}" Type="worksheet" Target="worksheets/sheet${number}.xml"/>`,
    );
    const rows = new Map<number, string[]>();
    for (const [reference, value, formula] of sheet.cells) {
      const row = Number(/\d+/u.exec(reference)![0]);
      const cell =
        typeof value === "string"
          ? `<c r="${reference}" t="s"><v>${shared.push(value) - 1}</v></c>`
          : `<c r="${reference}">${formula ? `<f>${escapeXml(formula)}</f>` : ""}<v>${value}</v></c>`;
      rows.set(row, [...(rows.get(row) ?? []), cell]);
    }
    entries[`xl/worksheets/sheet${number}.xml`] = `<worksheet><sheetData>${[
      ...rows,
    ]
      .sort(([left], [right]) => left - right)
      .map(([row, cells]) => `<row r="${row}">${cells.join("")}</row>`)
      .join("")}</sheetData></worksheet>`;
  });
  entries["xl/workbook.xml"] =
    `<workbook xmlns:r="r"><sheets>${sheetTags.join("")}</sheets></workbook>`;
  entries["xl/_rels/workbook.xml.rels"] =
    `<Relationships>${rels.join("")}</Relationships>`;
  entries["xl/sharedStrings.xml"] =
    `<sst>${shared.map((text) => `<si><t>${escapeXml(text)}</t></si>`).join("")}</sst>`;
  return zip(entries);
}

function escapeXml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}
