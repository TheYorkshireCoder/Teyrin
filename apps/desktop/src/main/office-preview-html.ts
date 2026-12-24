/**
 * Preview pages for Office files, drawn in-app (M10).
 *
 * Teyrin used to render previews with LibreOffice inside the sandbox, so a
 * fresh install without it could not make Word, Excel or PowerPoint files at
 * all. These pages are built from the text Teyrin reads back out of the file
 * it just wrote (so the preview shows what the file really contains) and are
 * drawn to PNG by Electron. They are a faithful outline, not a pixel-exact
 * Office rendering. Everything is escaped; the pages load nothing.
 */
import type { ExtractedUnit } from "@teyrin/file-extraction" with {
  "resolution-mode": "import",
};

export type OfficePreviewFormatV1 = "docx" | "pptx" | "xlsx";

export interface OfficePreviewPageV1 {
  readonly height: number;
  readonly html: string;
  readonly width: number;
}

export const MAX_OFFICE_PREVIEW_PAGES = 4;
const DOC_PAGE = { height: 1123, width: 794 } as const;
const SLIDE_PAGE = { height: 540, width: 960 } as const;
const SHEET_PAGE = { height: 760, width: 1100 } as const;
const DOC_CHARS_PER_PAGE = 2_600;
const MAX_SHEET_ROWS = 28;
const MAX_SHEET_COLUMNS = 10;

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function page(
  size: { readonly height: number; readonly width: number },
  css: string,
  body: string,
): OfficePreviewPageV1 {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
*{box-sizing:border-box}html,body{margin:0;width:${size.width}px;height:${size.height}px;overflow:hidden;background:#fff;color:#1f2328;font-family:-apple-system,"Segoe UI",Helvetica,Arial,sans-serif}
${css}</style></head><body>${body}</body></html>`;
  return { ...size, html };
}

function paragraphs(text: string): string {
  return text
    .split(/\n+/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("");
}

function documentPages(
  title: string,
  units: readonly ExtractedUnit[],
): OfficePreviewPageV1[] {
  const css = `.doc{padding:72px 80px;font-size:14px;line-height:1.5}
h1{font-size:24px;margin:0 0 18px}h2{font-size:17px;margin:18px 0 8px}p{margin:0 0 8px}`;
  const pages: string[] = [];
  let current = `<h1>${escapeHtml(title)}</h1>`;
  let used = title.length;
  for (const unit of units) {
    const heading =
      unit.label && unit.label !== "Opening"
        ? `<h2>${escapeHtml(unit.label)}</h2>`
        : "";
    let remaining = unit.text;
    let first = true;
    while (remaining.length > 0 && pages.length < MAX_OFFICE_PREVIEW_PAGES) {
      const room = Math.max(200, DOC_CHARS_PER_PAGE - used);
      const piece = remaining.slice(0, room);
      remaining = remaining.slice(piece.length);
      current += `${first ? heading : ""}${paragraphs(piece)}`;
      used += piece.length + (first ? 120 : 0);
      first = false;
      if (used >= DOC_CHARS_PER_PAGE) {
        pages.push(current);
        current = "";
        used = 0;
      }
    }
  }
  if (current && pages.length < MAX_OFFICE_PREVIEW_PAGES) pages.push(current);
  if (pages.length === 0) pages.push(`<h1>${escapeHtml(title)}</h1>`);
  return pages
    .slice(0, MAX_OFFICE_PREVIEW_PAGES)
    .map((body) => page(DOC_PAGE, css, `<div class="doc">${body}</div>`));
}

function slidePages(
  title: string,
  units: readonly ExtractedUnit[],
): OfficePreviewPageV1[] {
  const css = `.slide{padding:56px 72px;height:100%;border:1px solid #d0d7de}
h1{font-size:34px;margin:0 0 24px;line-height:1.2}ul{margin:0;padding-left:28px;font-size:20px;line-height:1.45}li{margin:0 0 10px}
.n{position:absolute;right:24px;bottom:16px;font-size:13px;color:#656d76}`;
  const slides = units.filter((unit) => unit.kind === "slide");
  const source =
    slides.length > 0
      ? slides
      : [{ index: 1, kind: "slide" as const, label: "Slide 1", text: title }];
  return source.slice(0, MAX_OFFICE_PREVIEW_PAGES).map((slide) => {
    const lines = slide.text
      .split(/\n+/u)
      .map((line) => line.trim())
      .filter(Boolean);
    const heading = lines.shift() ?? title;
    const bullets = lines
      .slice(0, 9)
      .map((line) => `<li>${escapeHtml(line.slice(0, 220))}</li>`)
      .join("");
    return page(
      SLIDE_PAGE,
      css,
      `<div class="slide"><h1>${escapeHtml(heading.slice(0, 160))}</h1>${bullets ? `<ul>${bullets}</ul>` : ""}</div><div class="n">${slide.index}</div>`,
    );
  });
}

function columnIndex(letters: string): number {
  let value = 0;
  for (const char of letters.toUpperCase())
    value = value * 26 + (char.charCodeAt(0) - 64);
  return value - 1;
}

function columnName(index: number): string {
  let name = "";
  let value = index + 1;
  while (value > 0) {
    const rem = (value - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

/** Turns the extractor's "A1 = x; B1 = y" lines back into a grid. */
export function sheetGrid(text: string): string[][] {
  const grid: string[][] = [];
  for (const line of text.split("\n")) {
    for (const cell of line.split("; ")) {
      const match = /^([A-Z]{1,3})(\d{1,7}) = ([\s\S]*)$/u.exec(cell);
      if (!match) continue;
      const column = columnIndex(match[1]!);
      const row = Number(match[2]) - 1;
      if (row >= MAX_SHEET_ROWS || column >= MAX_SHEET_COLUMNS) continue;
      while (grid.length <= row) grid.push([]);
      const cells = grid[row]!;
      while (cells.length <= column) cells.push("");
      cells[column] = match[3]!;
    }
  }
  return grid;
}

function sheetPages(
  title: string,
  units: readonly ExtractedUnit[],
): OfficePreviewPageV1[] {
  const css = `.sheet{padding:28px}h1{font-size:18px;margin:0 0 12px}
table{border-collapse:collapse;font-size:12px;table-layout:fixed}th,td{border:1px solid #d0d7de;padding:4px 6px;max-width:150px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
th{background:#f6f8fa;color:#656d76;font-weight:500}tr:first-child td{font-weight:600}`;
  const sheets = units.filter((unit) => unit.kind === "sheet");
  const source =
    sheets.length > 0
      ? sheets
      : [{ index: 1, kind: "sheet" as const, label: title, text: "" }];
  return source.slice(0, MAX_OFFICE_PREVIEW_PAGES).map((sheet) => {
    const grid = sheetGrid(sheet.text);
    const width = Math.max(1, ...grid.map((row) => row.length));
    const header = `<tr><th></th>${Array.from({ length: width }, (_, i) => `<th>${columnName(i)}</th>`).join("")}</tr>`;
    const rows = grid
      .map(
        (row, index) =>
          `<tr><th>${index + 1}</th>${Array.from({ length: width }, (_, i) => `<td>${escapeHtml((row[i] ?? "").slice(0, 120))}</td>`).join("")}</tr>`,
      )
      .join("");
    return page(
      SHEET_PAGE,
      css,
      `<div class="sheet"><h1>${escapeHtml(`${title} — ${sheet.label.replace(/^Sheet /u, "")}`)}</h1><table>${header}${rows}</table></div>`,
    );
  });
}

/** Up to four preview pages for an Office file, from its extracted text. */
export function officePreviewPages(
  format: OfficePreviewFormatV1,
  title: string,
  units: readonly ExtractedUnit[],
): readonly OfficePreviewPageV1[] {
  if (format === "pptx") return slidePages(title, units);
  if (format === "xlsx") return sheetPages(title, units);
  return documentPages(title, units);
}
