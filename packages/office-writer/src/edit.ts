import {
  type Document as XmlDocument,
  type Element as XmlElement,
} from "@xmldom/xmldom";
import { strFromU8, strToU8, zipSync } from "fflate";

import {
  cellRef,
  cellValue,
  evaluateFormula,
  parseCellRef,
  type CellValueV1,
  type FormulaValueV1,
} from "./cells.js";
import {
  DocumentPlanError,
  parseDocumentPlan,
  slideImage,
  type CellInputV1,
  type DocumentBlockV1,
  type HighlightColorV1,
  type SheetPlanV1,
  type SlideImageV1,
  type SlidePlanV1,
} from "./plan.js";
import {
  addOverride,
  addRelationship,
  children,
  descendants,
  ensureUpdateFieldsOnOpen,
  fragment,
  openPackage,
  readXml,
  relationshipTargets,
  removeOverride,
  writeXml,
} from "./office-package.js";
import { fitInside } from "./image-size.js";
import { fillByLabel, wordFields } from "./word-fields.js";
import {
  addComment,
  matchesOf,
  replyToComment,
  resolveComment,
  settleChanges,
  TrackedEditor,
  visibleText,
  wordEdits,
  type ReviewerV1,
} from "./word-review.js";
import { escapeXml, NS, XML_HEADER } from "./xml.js";
import { cellXml } from "./xlsx.js";

/*
 * Edits an existing Office file by changing its XML in place, so styles,
 * layouts and everything the edit does not touch stay as they were. The
 * result is always a new file; the original bytes are never modified.
 */

export type EditOperationV1 = {
  /** Why, as a comment beside the change (Word). */
  readonly comment?: string;
} & (
  | {
      readonly cells: readonly {
        readonly ref: string;
        readonly value: CellInputV1;
      }[];
      readonly op: "set_cells";
      readonly sheet?: string;
    }
  | {
      readonly op: "append_rows";
      readonly rows: readonly (readonly CellInputV1[])[];
      readonly sheet?: string;
    }
  | { readonly op: "add_sheet"; readonly sheet: SheetPlanV1 }
  | {
      readonly afterHeading?: string;
      readonly blocks: readonly DocumentBlockV1[];
      readonly highlight?: HighlightColorV1;
      readonly op: "append_blocks";
      readonly textColor?: string;
    }
  | {
      readonly copyStyleFromRow?: number;
      readonly highlight?: HighlightColorV1;
      readonly op: "append_table_rows";
      readonly rows: readonly (readonly string[])[];
      readonly table?: number;
      readonly textColor?: string;
    }
  | {
      readonly cells: readonly string[];
      readonly highlight?: HighlightColorV1;
      readonly op: "insert_table_row";
      readonly row: number;
      readonly table?: number;
      readonly textColor?: string;
    }
  | {
      readonly op: "delete_table_row";
      readonly row: number;
      readonly table?: number;
    }
  | {
      readonly all?: boolean;
      readonly color?: HighlightColorV1;
      readonly column?: number;
      readonly find?: string;
      readonly op: "highlight_text";
      readonly paragraph?: number;
      readonly row?: number;
      readonly table?: number;
    }
  | {
      readonly color?: string;
      readonly op: "clear_highlights";
    }
  | {
      readonly diagram?: number;
      readonly find: string;
      readonly op: "replace_diagram_text";
      readonly replace: string;
    }
  | {
      readonly find?: string;
      readonly highlight?: HighlightColorV1;
      readonly op: "replace_paragraph";
      readonly paragraph?: number;
      readonly text: string;
      readonly textColor?: string;
    }
  | {
      readonly column: number;
      readonly highlight?: HighlightColorV1;
      readonly op: "replace_table_cell";
      readonly row: number;
      readonly table?: number;
      readonly text: string;
      readonly textColor?: string;
    }
  | {
      readonly find: string;
      readonly highlight?: HighlightColorV1;
      readonly op: "replace_text";
      readonly replace: string;
      readonly textColor?: string;
    }
  | {
      readonly find?: string;
      readonly op: "delete_paragraph";
      readonly paragraph?: number;
    }
  | {
      readonly blocks: readonly DocumentBlockV1[];
      readonly find: string;
      readonly highlight?: HighlightColorV1;
      readonly op: "insert_after";
      readonly textColor?: string;
    }
  | {
      /** The words it is about; the whole paragraph when only that is given. */
      readonly find?: string;
      readonly op: "add_comment";
      readonly paragraph?: number;
      readonly text: string;
    }
  | {
      readonly commentId: number;
      readonly op: "reply_comment";
      readonly text: string;
    }
  | { readonly commentId: number; readonly op: "resolve_comment" }
  | {
      readonly author?: string;
      readonly op: "accept_changes" | "reject_changes";
    }
  | {
      readonly fields: readonly {
        readonly name: string;
        readonly value: string;
      }[];
      readonly op: "fill_fields";
    }
  | { readonly op: "append_slides"; readonly slides: readonly SlidePlanV1[] }
  | { readonly op: "delete_slide"; readonly slide: number }
  | {
      readonly image: SlideImageV1;
      readonly location?: "body" | "header" | "footer";
      readonly op: "replace_image";
      /** Which picture, counted from 1 in reading order. */
      readonly picture: number;
      readonly slide?: number;
    }
);

export interface EditResultV1 {
  readonly bytes: Uint8Array;
  /** What changed, in plain words, one line per operation. */
  readonly changes: readonly string[];
}

/** Edits that can carry their own comment. */
const REMARKABLE: ReadonlySet<string> = new Set([
  "delete_paragraph",
  "insert_after",
  "replace_paragraph",
  "replace_text",
]);

export function editOfficeFile(
  bytes: Uint8Array,
  format: "docx" | "pptx" | "xlsx",
  operations: readonly unknown[],
  /** In a Word file, records text changes as this person's tracked changes. */
  options: { readonly reviewer?: ReviewerV1; readonly track?: boolean } = {},
): EditResultV1 {
  if (
    !Array.isArray(operations) ||
    operations.length === 0 ||
    operations.length > 200
  )
    throw new DocumentPlanError("Give between 1 and 200 edit operations.");
  const parts = openPackage(bytes);
  const changes: string[] = [];
  const checked = operations.map((operation, index) => {
    const path = `operations[${index}]`;
    const parsed = parseOperation(operation, path, format);
    const comment = optionalName(
      (operation as Record<string, unknown>)["comment"],
      `${path}.comment`,
      8_000,
    );
    if (comment && (format !== "docx" || !REMARKABLE.has(parsed.op)))
      throw new DocumentPlanError(
        `${path}.comment goes with ${[...REMARKABLE].join(", ")} in a Word file. Use add_comment for any other.`,
      );
    return comment ? { ...parsed, comment } : parsed;
  });
  if (format === "xlsx") editWorkbook(parts, checked, changes);
  else if (format === "docx")
    editWordDocument(parts, checked, changes, options);
  else editPresentation(parts, checked, changes);
  return { bytes: zipSync(parts, { level: 6 }), changes };
}

// ---------------------------------------------------------------------------
// Operation checks

function parseOperation(
  value: unknown,
  path: string,
  format: "docx" | "pptx" | "xlsx",
): EditOperationV1 {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new DocumentPlanError(`${path} must be an object.`);
  const operation = value as Record<string, unknown>;
  const allowed = {
    docx: [
      "accept_changes",
      "add_comment",
      "append_blocks",
      "append_table_rows",
      "clear_highlights",
      "delete_paragraph",
      "delete_table_row",
      "fill_fields",
      "highlight_text",
      "insert_after",
      "insert_table_row",
      "reject_changes",
      "replace_diagram_text",
      "replace_image",
      "replace_paragraph",
      "replace_table_cell",
      "replace_text",
      "reply_comment",
      "resolve_comment",
    ],
    pptx: ["append_slides", "delete_slide", "replace_image", "replace_text"],
    xlsx: ["add_sheet", "append_rows", "replace_text", "set_cells"],
  }[format];
  const op = operation["op"];
  if (typeof op !== "string" || !allowed.includes(op))
    throw new DocumentPlanError(
      `${path}.op must be one of ${allowed.join(", ")} for a .${format} file.`,
    );
  const sheet = optionalName(operation["sheet"], `${path}.sheet`);
  const words = (name: string, maximum: number): string => {
    const value = operation[name];
    if (typeof value !== "string" || !value.trim() || value.length > maximum)
      throw new DocumentPlanError(
        `${path}.${name} must be text up to ${maximum} characters.`,
      );
    return value;
  };
  const whole = (name: string, from: number): number => {
    const value = operation[name];
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < from
    )
      throw new DocumentPlanError(
        `${path}.${name} must be a number from ${from}.`,
      );
    return value;
  };
  /** Where in the text: a paragraph's number, words in it, or both. */
  const place = () => {
    const find = optionalName(operation["find"], `${path}.find`, 2_000);
    const paragraph =
      operation["paragraph"] === undefined ? undefined : whole("paragraph", 1);
    if (!find && paragraph === undefined)
      throw new DocumentPlanError(
        `${path} needs find: words copied exactly from the document.`,
      );
    return {
      ...(find ? { find } : {}),
      ...(paragraph === undefined ? {} : { paragraph }),
    };
  };
  switch (op) {
    case "delete_paragraph":
      return { op, ...place() };
    case "add_comment":
      return { op, ...place(), text: words("text", 8_000) };
    case "reply_comment":
      return {
        commentId: whole("commentId", 0),
        op,
        text: words("text", 8_000),
      };
    case "resolve_comment":
      return { commentId: whole("commentId", 0), op };
    case "accept_changes":
    case "reject_changes": {
      const author = optionalName(operation["author"], `${path}.author`, 200);
      return { ...(author ? { author } : {}), op };
    }
    case "insert_after": {
      const plan = parseDocumentPlan({
        blocks: operation["blocks"],
        kind: "document",
        title: "Edit",
      });
      const highlight = parseOptionalHighlight(
        operation["highlight"],
        `${path}.highlight`,
      );
      const textColor = parseOptionalHex(
        operation["textColor"],
        `${path}.textColor`,
      );
      return {
        blocks: plan.kind === "document" ? plan.blocks : [],
        find: words("find", 2_000),
        ...(highlight ? { highlight } : {}),
        op,
        ...(textColor ? { textColor } : {}),
      };
    }
    case "append_table_rows": {
      const rawTable = operation["table"];
      const table = rawTable === undefined ? undefined : whole("table", 1);
      const rawCopyFrom = operation["copyStyleFromRow"];
      const copyStyleFromRow =
        rawCopyFrom === undefined ? undefined : whole("copyStyleFromRow", 1);
      const rowsRaw = Array.isArray(operation["rows"]) ? operation["rows"] : [];
      if (rowsRaw.length === 0 || rowsRaw.length > 500)
        throw new DocumentPlanError(`${path}.rows needs 1 to 500 rows.`);
      const rows = rowsRaw.map((row, rIdx) => {
        if (!Array.isArray(row) || row.length === 0 || row.length > 50)
          throw new DocumentPlanError(
            `${path}.rows[${rIdx}] must be a list of 1 to 50 cells.`,
          );
        return row.map((cell) => String(cell ?? "").slice(0, 4_000));
      });
      const highlight = parseOptionalHighlight(
        operation["highlight"],
        `${path}.highlight`,
      );
      const textColor = parseOptionalHex(
        operation["textColor"],
        `${path}.textColor`,
      );
      return {
        ...(copyStyleFromRow !== undefined ? { copyStyleFromRow } : {}),
        ...(highlight ? { highlight } : {}),
        op,
        rows,
        ...(table !== undefined ? { table } : {}),
        ...(textColor ? { textColor } : {}),
      };
    }
    case "insert_table_row": {
      const rawTable = operation["table"];
      const table = rawTable === undefined ? undefined : whole("table", 1);
      const row = whole("row", 1);
      const rawCells = operation["rowCells"] ?? operation["cells"];
      const cellsRaw = Array.isArray(rawCells) ? rawCells : [];
      if (cellsRaw.length === 0 || cellsRaw.length > 50)
        throw new DocumentPlanError(`${path}.cells needs 1 to 50 cells.`);
      const highlight = parseOptionalHighlight(
        operation["highlight"],
        `${path}.highlight`,
      );
      const textColor = parseOptionalHex(
        operation["textColor"],
        `${path}.textColor`,
      );
      return {
        cells: cellsRaw.map((cell) => String(cell ?? "").slice(0, 4_000)),
        ...(highlight ? { highlight } : {}),
        op,
        row,
        ...(table !== undefined ? { table } : {}),
        ...(textColor ? { textColor } : {}),
      };
    }
    case "delete_table_row": {
      const rawTable = operation["table"];
      const table = rawTable === undefined ? undefined : whole("table", 1);
      const row = whole("row", 1);
      return {
        op,
        row,
        ...(table !== undefined ? { table } : {}),
      };
    }
    case "highlight_text": {
      const find = optionalName(operation["find"], `${path}.find`, 2_000);
      const paragraph =
        operation["paragraph"] === undefined
          ? undefined
          : whole("paragraph", 1);
      const table =
        operation["table"] === undefined ? undefined : whole("table", 1);
      const row = operation["row"] === undefined ? undefined : whole("row", 1);
      const column =
        operation["column"] === undefined ? undefined : whole("column", 1);
      const color =
        parseOptionalHighlight(operation["color"], `${path}.color`) ?? "yellow";
      const hasCell = row !== undefined && column !== undefined;
      if (!find && paragraph === undefined && !hasCell)
        throw new DocumentPlanError(
          `${path} needs find, paragraph, or table/row/column.`,
        );
      return {
        ...(operation["all"] === true ? { all: true } : {}),
        color,
        ...(column !== undefined ? { column } : {}),
        ...(find ? { find } : {}),
        op,
        ...(paragraph !== undefined ? { paragraph } : {}),
        ...(row !== undefined ? { row } : {}),
        ...(table !== undefined ? { table } : {}),
      };
    }
    case "clear_highlights": {
      const color = optionalName(operation["color"], `${path}.color`, 32);
      return { ...(color ? { color } : {}), op };
    }
    case "replace_diagram_text": {
      const find = words("find", 2_000);
      const replace = operation["replace"];
      if (typeof replace !== "string" || replace.length > 8_000)
        throw new DocumentPlanError(
          `${path}.replace must be text up to 8000 characters.`,
        );
      const diagram =
        operation["diagram"] === undefined ? undefined : whole("diagram", 1);
      return {
        ...(diagram !== undefined ? { diagram } : {}),
        find,
        op,
        replace,
      };
    }
    case "fill_fields":
      return { fields: parseFields(operation["fields"], path), op };
    case "set_cells": {
      const cells = Array.isArray(operation["cells"]) ? operation["cells"] : [];
      if (cells.length === 0 || cells.length > 5_000)
        throw new DocumentPlanError(`${path}.cells needs 1 to 5000 cells.`);
      return {
        cells: cells.map((cell, index) => {
          const entry = (cell ?? {}) as Record<string, unknown>;
          const ref =
            typeof entry["ref"] === "string" ? entry["ref"].toUpperCase() : "";
          if (!parseCellRef(ref))
            throw new DocumentPlanError(
              `${path}.cells[${index}].ref must be like B4.`,
            );
          return {
            ref,
            value: planCell(entry["value"], `${path}.cells[${index}].value`),
          };
        }),
        op,
        ...(sheet ? { sheet } : {}),
      };
    }
    case "append_rows": {
      const rows = Array.isArray(operation["rows"]) ? operation["rows"] : [];
      if (rows.length === 0 || rows.length > 5_000)
        throw new DocumentPlanError(`${path}.rows needs 1 to 5000 rows.`);
      return {
        op,
        rows: rows.map((row, index) => {
          if (!Array.isArray(row) || row.length > 50)
            throw new DocumentPlanError(
              `${path}.rows[${index}] must be a list of up to 50 cells.`,
            );
          return row.map((cell, cellIndex) =>
            planCell(cell, `${path}.rows[${index}][${cellIndex}]`),
          );
        }),
        ...(sheet ? { sheet } : {}),
      };
    }
    case "add_sheet": {
      const plan = parseDocumentPlan({
        kind: "spreadsheet",
        sheets: [operation["sheet"]],
        title: "Sheet",
      });
      if (plan.kind !== "spreadsheet")
        throw new DocumentPlanError(`${path}.sheet is invalid.`);
      if (plan.sheets[0]!.chart)
        throw new DocumentPlanError(
          `${path}: charts cannot be added to an existing workbook yet.`,
        );
      return { op, sheet: plan.sheets[0]! };
    }
    case "append_blocks": {
      const plan = parseDocumentPlan({
        blocks: operation["blocks"],
        kind: "document",
        title: "Edit",
      });
      const afterHeading = optionalName(
        operation["afterHeading"],
        `${path}.afterHeading`,
        300,
      );
      const highlight = parseOptionalHighlight(
        operation["highlight"],
        `${path}.highlight`,
      );
      const textColor = parseOptionalHex(
        operation["textColor"],
        `${path}.textColor`,
      );
      return {
        ...(afterHeading ? { afterHeading } : {}),
        blocks: plan.kind === "document" ? plan.blocks : [],
        ...(highlight ? { highlight } : {}),
        op,
        ...(textColor ? { textColor } : {}),
      };
    }
    case "replace_paragraph": {
      const text = operation["text"];
      if (typeof text !== "string" || text.length > 8_000)
        throw new DocumentPlanError(
          `${path}.text must be text up to 8000 characters.`,
        );
      const find = optionalName(operation["find"], `${path}.find`, 2_000);
      const rawParagraph = operation["paragraph"];
      let paragraph: number | undefined;
      if (rawParagraph !== undefined) {
        if (
          typeof rawParagraph !== "number" ||
          !Number.isSafeInteger(rawParagraph) ||
          rawParagraph < 1
        )
          throw new DocumentPlanError(
            `${path}.paragraph must be a paragraph number from 1.`,
          );
        paragraph = rawParagraph;
      }
      if (!find && paragraph === undefined)
        throw new DocumentPlanError(
          `${path} needs either paragraph (1-based index) or find text.`,
        );
      const highlight = parseOptionalHighlight(
        operation["highlight"],
        `${path}.highlight`,
      );
      const textColor = parseOptionalHex(
        operation["textColor"],
        `${path}.textColor`,
      );
      return {
        ...(find ? { find } : {}),
        ...(highlight ? { highlight } : {}),
        op,
        ...(paragraph !== undefined ? { paragraph } : {}),
        text,
        ...(textColor ? { textColor } : {}),
      };
    }
    case "replace_table_cell": {
      const text = operation["text"];
      const row = operation["row"];
      const column = operation["column"];
      const rawTable = operation["table"];
      if (typeof text !== "string" || text.length > 4_000)
        throw new DocumentPlanError(
          `${path}.text must be text up to 4000 characters.`,
        );
      if (typeof row !== "number" || !Number.isSafeInteger(row) || row < 1)
        throw new DocumentPlanError(`${path}.row must be a row number from 1.`);
      if (
        typeof column !== "number" ||
        !Number.isSafeInteger(column) ||
        column < 1
      )
        throw new DocumentPlanError(
          `${path}.column must be a column number from 1.`,
        );
      let tableIndex: number | undefined;
      if (rawTable !== undefined) {
        if (
          typeof rawTable !== "number" ||
          !Number.isSafeInteger(rawTable) ||
          rawTable < 1
        )
          throw new DocumentPlanError(
            `${path}.table must be a table number from 1.`,
          );
        tableIndex = rawTable;
      }
      const highlight = parseOptionalHighlight(
        operation["highlight"],
        `${path}.highlight`,
      );
      const textColor = parseOptionalHex(
        operation["textColor"],
        `${path}.textColor`,
      );
      return {
        column,
        ...(highlight ? { highlight } : {}),
        op,
        row,
        ...(tableIndex !== undefined ? { table: tableIndex } : {}),
        text,
        ...(textColor ? { textColor } : {}),
      };
    }
    case "replace_text": {
      const find = operation["find"];
      const replace = operation["replace"];
      if (
        typeof find !== "string" ||
        !find ||
        find.length > 2_000 ||
        typeof replace !== "string" ||
        replace.length > 8_000
      )
        throw new DocumentPlanError(
          `${path} needs find (1-2000 characters) and replace text.`,
        );
      const highlight = parseOptionalHighlight(
        operation["highlight"],
        `${path}.highlight`,
      );
      const textColor = parseOptionalHex(
        operation["textColor"],
        `${path}.textColor`,
      );
      return {
        find,
        ...(highlight ? { highlight } : {}),
        op,
        replace,
        ...(textColor ? { textColor } : {}),
      };
    }
    case "append_slides": {
      const plan = parseDocumentPlan({
        kind: "presentation",
        slides: operation["slides"],
        title: "Edit",
      });
      const slides = plan.kind === "presentation" ? plan.slides : [];
      if (slides.some((slide) => slide.chart))
        throw new DocumentPlanError(
          `${path}: charts cannot be added to an existing deck yet; use a table instead.`,
        );
      if (slides.some((slide) => slide.image && slide.table))
        throw new DocumentPlanError(
          `${path}: put the picture and the table on separate slides.`,
        );
      return { op, slides };
    }
    case "replace_image": {
      const count = (value: unknown, name: string): number => {
        if (
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value < 1
        )
          throw new DocumentPlanError(
            `${path}.${name} must be a number from 1.`,
          );
        return value;
      };
      const rawLocation = operation["location"];
      let location: "body" | "header" | "footer" | undefined;
      if (
        rawLocation !== undefined &&
        rawLocation !== null &&
        rawLocation !== ""
      ) {
        if (
          rawLocation !== "body" &&
          rawLocation !== "header" &&
          rawLocation !== "footer"
        )
          throw new DocumentPlanError(
            `${path}.location must be body, header or footer.`,
          );
        location = rawLocation;
      }
      return {
        image: slideImage(operation["image"], `${path}.image`),
        ...(location ? { location } : {}),
        op,
        picture: count(operation["picture"] ?? 1, "picture"),
        ...(operation["slide"] === undefined
          ? {}
          : { slide: count(operation["slide"], "slide") }),
      };
    }
    default: {
      const slide = operation["slide"];
      if (
        typeof slide !== "number" ||
        !Number.isSafeInteger(slide) ||
        slide < 1
      )
        throw new DocumentPlanError(
          `${path}.slide must be a slide number from 1.`,
        );
      return { op: "delete_slide", slide };
    }
  }
}

/** The answers for a form, whether it is a Word file or a PDF. */
export function parseFields(
  value: unknown,
  path: string,
): readonly { readonly name: string; readonly value: string }[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 1_000)
    throw new DocumentPlanError(`${path}.fields needs 1 to 1000 fields.`);
  return value.map((entry: unknown, index) => {
    const field = (entry ?? {}) as Record<string, unknown>;
    const name = field["name"];
    const given = field["value"];
    const text =
      typeof given === "boolean" ? (given ? "yes" : "no") : String(given ?? "");
    if (typeof name !== "string" || !name.trim() || text.length > 8_000)
      throw new DocumentPlanError(
        `${path}.fields[${index}] needs the field's name and a value.`,
      );
    return { name, value: text };
  });
}

function planCell(value: unknown, path: string): CellInputV1 {
  const plan = parseDocumentPlan({
    kind: "spreadsheet",
    sheets: [{ columns: ["x"], name: "x", rows: [[value ?? null]] }],
    title: "x",
  });
  if (plan.kind !== "spreadsheet")
    throw new DocumentPlanError(`${path} is invalid.`);
  return plan.sheets[0]!.rows[0]![0] ?? null;
}

const HIGHLIGHT_OPTIONS: ReadonlySet<HighlightColorV1> = new Set([
  "yellow",
  "green",
  "cyan",
  "magenta",
  "red",
  "lightGray",
  "none",
]);

function parseOptionalHighlight(
  value: unknown,
  path: string,
): HighlightColorV1 | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    !HIGHLIGHT_OPTIONS.has(value as HighlightColorV1)
  ) {
    throw new DocumentPlanError(
      `${path} must be one of ${[...HIGHLIGHT_OPTIONS].join(", ")}.`,
    );
  }
  return value as HighlightColorV1;
}

function parseOptionalHex(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string")
    throw new DocumentPlanError(`${path} must be a 6-digit hex colour.`);
  const match = /^#?([0-9a-fA-F]{6})$/u.exec(value.trim());
  if (!match)
    throw new DocumentPlanError(`${path} must be a 6-digit hex colour.`);
  return match[1]!.toUpperCase();
}

function optionalName(
  value: unknown,
  path: string,
  maximum = 31,
): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > maximum)
    throw new DocumentPlanError(`${path} is invalid.`);
  return value;
}

// ---------------------------------------------------------------------------
// Pictures

const PIC = "http://schemas.openxmlformats.org/drawingml/2006/picture";
const WP =
  "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing";

type PictureV1 = Pick<SlideImageV1, "base64" | "dataUrl" | "mediaType">;

function pictureBytes(image: PictureV1): Uint8Array {
  const data =
    image.base64 ?? image.dataUrl?.slice(image.dataUrl.indexOf(",") + 1) ?? "";
  return new Uint8Array(Buffer.from(data, "base64"));
}

/** Stores the picture in the file and links it to `owner`; gives the link id. */
function addImagePart(
  parts: Record<string, Uint8Array>,
  owner: string,
  image: PictureV1,
): string {
  const extension = image.mediaType === "image/jpeg" ? "jpeg" : "png";
  const root = owner.split("/")[0]!;
  let number = 1;
  while (parts[`${root}/media/teyrin${number}.${extension}`]) number += 1;
  const file = `teyrin${number}.${extension}`;
  parts[`${root}/media/${file}`] = pictureBytes(image);
  const types = readXml(parts, "[Content_Types].xml");
  const known = descendants(types, NS.contentTypes, "Default").some(
    (entry) => entry.getAttribute("Extension")?.toLowerCase() === extension,
  );
  if (!known) {
    const entry = types.createElementNS(NS.contentTypes, "Default");
    entry.setAttribute("Extension", extension);
    entry.setAttribute("ContentType", `image/${extension}`);
    types.documentElement!.insertBefore(
      entry,
      types.documentElement!.firstChild,
    );
    writeXml(parts, "[Content_Types].xml", types);
  }
  const relsName = owner.replace(/([^/]+)$/u, "_rels/$1.rels");
  parts[relsName] ??= strToU8(
    `${XML_HEADER}<Relationships xmlns="${NS.packageRelationships}"/>`,
  );
  const rels = readXml(parts, relsName);
  const id = addRelationship(
    rels,
    `${NS.officeRelationships}/image`,
    owner.startsWith("ppt/slides/") ? `../media/${file}` : `media/${file}`,
  );
  writeXml(parts, relsName, rels);
  return id;
}

function nextDrawingId(document: XmlDocument): number {
  const used = descendants(document, WP, "docPr").map((element) =>
    Number(element.getAttribute("id") ?? 0),
  );
  return Math.max(0, ...used.filter(Number.isFinite)) + 1;
}

function missingPicture(
  where: string,
  count: number,
  operation: { readonly picture: number },
): DocumentPlanError {
  return new DocumentPlanError(
    `The ${where} has ${count} picture${count === 1 ? "" : "s"}; there is no picture ${operation.picture}.`,
  );
}

/** Puts a new picture where the old one was, in its own shape, never stretched. */
function swapPicture(
  blip: XmlElement,
  image: PictureV1,
  add: (image: PictureV1) => string,
): void {
  blip.setAttributeNS(NS.officeRelationships, "r:embed", add(image));
  blip.removeAttributeNS(NS.officeRelationships, "link");
  // Extras describe the old picture: a drawing version, or recolouring.
  while (blip.firstChild) blip.removeChild(blip.firstChild);
  for (const crop of children(blip.parentNode as XmlElement, "srcRect"))
    crop.parentNode?.removeChild(crop);
  const picture = blip.parentNode?.parentNode as XmlElement;
  let holder: XmlElement = picture;
  while (
    holder.parentNode &&
    !["anchor", "inline"].includes(holder.localName ?? "") &&
    holder.parentNode.nodeType === 1
  )
    holder = holder.parentNode as XmlElement;
  const extents = [
    ...descendants(picture, NS.a, "xfrm").flatMap((frame) =>
      children(frame, "ext"),
    ),
    ...(["anchor", "inline"].includes(holder.localName ?? "")
      ? children(holder, "extent")
      : []),
  ];
  for (const extent of extents) {
    const size = fitInside(pictureBytes(image), {
      height: Number(extent.getAttribute("cy")),
      width: Number(extent.getAttribute("cx")),
    });
    extent.setAttribute("cx", String(Math.round(size.width)));
    extent.setAttribute("cy", String(Math.round(size.height)));
  }
}

// ---------------------------------------------------------------------------
// Workbooks

interface SheetEntry {
  readonly name: string;
  readonly part: string;
}

function editWorkbook(
  parts: Record<string, Uint8Array>,
  operations: readonly EditOperationV1[],
  changes: string[],
): void {
  const workbook = readXml(parts, "xl/workbook.xml");
  const targets = relationshipTargets(
    parts,
    "xl/_rels/workbook.xml.rels",
    "xl",
  );
  const sheets: SheetEntry[] = descendants(
    workbook,
    NS.spreadsheet,
    "sheet",
  ).map((sheet) => ({
    name: sheet.getAttribute("name") ?? "",
    part:
      targets.get(
        sheet.getAttributeNS(NS.officeRelationships, "id") ??
          sheet.getAttribute("r:id") ??
          "",
      ) ?? "",
  }));
  const shared = sharedStrings(parts);
  const documents = new Map<string, XmlDocument>();
  const sheetDocument = (entry: SheetEntry) => {
    let document = documents.get(entry.part);
    if (!document) {
      document = readXml(parts, entry.part);
      documents.set(entry.part, document);
    }
    return document;
  };
  const findSheet = (name: string | undefined): SheetEntry => {
    const entry = name
      ? sheets.find((sheet) => sheet.name.toLowerCase() === name.toLowerCase())
      : sheets[0];
    if (!entry?.part)
      throw new DocumentPlanError(`There is no sheet called "${name ?? ""}".`);
    return entry;
  };
  const touched = new Set<string>();
  for (const operation of operations) {
    if (operation.op === "set_cells") {
      const entry = findSheet(operation.sheet);
      const document = sheetDocument(entry);
      for (const cell of operation.cells)
        setCell(document, cell.ref, cellValue(cell.value));
      touched.add(entry.part);
      changes.push(
        `Set ${operation.cells.length} cell${operation.cells.length === 1 ? "" : "s"} on ${entry.name} (${operation.cells
          .slice(0, 6)
          .map((cell) => cell.ref)
          .join(", ")}${operation.cells.length > 6 ? ", …" : ""}).`,
      );
    } else if (operation.op === "append_rows") {
      const entry = findSheet(operation.sheet);
      const document = sheetDocument(entry);
      const sheetData = children(document.documentElement!, "sheetData")[0];
      const last = sheetData
        ? Math.max(
            0,
            ...children(sheetData, "row").map((row) =>
              Number(row.getAttribute("r") ?? 0),
            ),
          )
        : 0;
      operation.rows.forEach((row, index) =>
        row.forEach((cell, column) => {
          const value = cellValue(cell);
          if (value.kind !== "empty")
            setCell(document, cellRef(column + 1, last + index + 1), value);
        }),
      );
      touched.add(entry.part);
      changes.push(
        `Added ${operation.rows.length} row${operation.rows.length === 1 ? "" : "s"} to ${entry.name} from row ${last + 1}.`,
      );
    } else if (operation.op === "add_sheet") {
      if (
        sheets.some(
          (sheet) =>
            sheet.name.toLowerCase() === operation.sheet.name.toLowerCase(),
        )
      )
        throw new DocumentPlanError(
          `A sheet called "${operation.sheet.name}" already exists.`,
        );
      const entry = addSheet(parts, workbook, operation.sheet, sheets.length);
      sheets.push(entry);
      documents.set(entry.part, readXml(parts, entry.part));
      touched.add(entry.part);
      changes.push(`Added the sheet ${operation.sheet.name}.`);
    } else if (operation.op === "replace_text") {
      let count = 0;
      for (const entry of sheets) {
        const document = sheetDocument(entry);
        for (const text of descendants(document, NS.spreadsheet, "t")) {
          const value = text.textContent ?? "";
          if (value.includes(operation.find)) {
            count += value.split(operation.find).length - 1;
            text.textContent = value
              .split(operation.find)
              .join(operation.replace);
            touched.add(entry.part);
          }
        }
      }
      // Shared strings hold most text in files from Excel.
      const replaced = shared.replace(operation.find, operation.replace);
      count += replaced;
      changes.push(
        `Replaced "${operation.find}" ${count} time${count === 1 ? "" : "s"}.`,
      );
    }
  }
  // Cached values are recomputed for every formula across all sheets so
  // cross-sheet references and chart series caches stay in sync.
  const grid = (entry: SheetEntry) =>
    sheetValues(sheetDocument(entry), shared.values);
  const grids = new Map<string, Map<string, CellValueV1>>();
  const valueAt = (
    sheetName: string | undefined,
    home: SheetEntry,
    column: number,
    row: number,
  ): CellValueV1 => {
    const entry = sheetName
      ? sheets.find(
          (sheet) => sheet.name.toLowerCase() === sheetName.toLowerCase(),
        )
      : home;
    if (!entry) return { kind: "empty" };
    let values = grids.get(entry.part);
    if (!values) {
      values = grid(entry);
      grids.set(entry.part, values);
    }
    return values.get(cellRef(column, row)) ?? { kind: "empty" };
  };
  for (const entry of sheets) {
    const document = sheetDocument(entry);
    let sheetDirty = touched.has(entry.part);
    for (const cell of descendants(document, NS.spreadsheet, "c")) {
      const formula = children(cell, "f")[0];
      if (!formula?.textContent) continue;
      for (const old of children(cell, "v")) cell.removeChild(old);
      const value = evaluateFormula(
        formula.textContent,
        (sheetName, column, row) => valueAt(sheetName, entry, column, row),
        new Set<string>(),
        0,
        entry.name,
      );
      if (value !== undefined) {
        const cached = document.createElementNS(NS.spreadsheet, "v");
        if (typeof value === "string") {
          cached.textContent = value;
          cell.setAttribute("t", "str");
        } else if (typeof value === "boolean") {
          cached.textContent = value ? "1" : "0";
          cell.setAttribute("t", "b");
        } else {
          cached.textContent = String(value);
          cell.removeAttribute("t");
        }
        cell.appendChild(cached);
      }
      sheetDirty = true;
    }
    if (sheetDirty) {
      updateDimension(document);
      writeXml(parts, entry.part, document);
    }
  }
  grids.clear();
  refreshWorkbookCharts(parts, sheets, valueAt);
  shared.save();
  forceRecalculation(parts, workbook);
  writeXml(parts, "xl/workbook.xml", workbook);
}

function parseChartRangeFormula(
  formula: string,
  sheets: readonly SheetEntry[],
):
  | {
      readonly endCol: number;
      readonly endRow: number;
      readonly sheet: SheetEntry;
      readonly startCol: number;
      readonly startRow: number;
    }
  | undefined {
  const trimmed = formula.trim();
  if (!trimmed) return undefined;
  const bang = trimmed.indexOf("!");
  let sheet: SheetEntry | undefined = sheets[0];
  let rangePart = trimmed;
  if (bang >= 0) {
    const rawSheet = trimmed.slice(0, bang).trim();
    const unquoted =
      rawSheet.startsWith("'") && rawSheet.endsWith("'")
        ? rawSheet.slice(1, -1).replace(/''/gu, "'")
        : rawSheet;
    sheet = sheets.find(
      (candidate) => candidate.name.toLowerCase() === unquoted.toLowerCase(),
    );
    rangePart = trimmed.slice(bang + 1).trim();
  }
  if (!sheet) return undefined;
  const [startRaw, endRaw] = rangePart.split(":");
  const start = startRaw ? parseCellRef(startRaw) : undefined;
  if (!start) return undefined;
  const end = endRaw ? parseCellRef(endRaw) : start;
  if (!end) return undefined;
  const startCol = Math.min(start.column, end.column);
  const endCol = Math.max(start.column, end.column);
  const startRow = Math.min(start.row, end.row);
  const endRow = Math.max(start.row, end.row);
  if ((endCol - startCol + 1) * (endRow - startRow + 1) > 5_000) {
    return undefined;
  }
  return { endCol, endRow, sheet, startCol, startRow };
}

function resolveWorkbookScalar(
  sheet: SheetEntry,
  col: number,
  row: number,
  valueAt: (
    sheetName: string | undefined,
    home: SheetEntry,
    column: number,
    row: number,
  ) => CellValueV1,
): FormulaValueV1 | undefined {
  const cell = valueAt(undefined, sheet, col, row);
  if (cell.kind === "empty") return undefined;
  if (cell.kind === "formula") {
    return evaluateFormula(
      cell.formula,
      (sheetName, c, r) => valueAt(sheetName, sheet, c, r),
      new Set<string>(),
      0,
      sheet.name,
    );
  }
  return cell.value;
}

function refreshWorkbookCharts(
  parts: Record<string, Uint8Array>,
  sheets: readonly SheetEntry[],
  valueAt: (
    sheetName: string | undefined,
    home: SheetEntry,
    column: number,
    row: number,
  ) => CellValueV1,
): void {
  const chartParts = Object.keys(parts).filter((name) =>
    /^xl\/charts\/chart\d+\.xml$/u.test(name),
  );
  for (const chartPart of chartParts) {
    const document = readXml(parts, chartPart);
    let dirty = false;
    const refs: {
      readonly kind: "num" | "str";
      readonly element: XmlElement;
    }[] = [
      ...descendants(document, NS.c, "strRef").map((element) => ({
        element,
        kind: "str" as const,
      })),
      ...descendants(document, NS.c, "numRef").map((element) => ({
        element,
        kind: "num" as const,
      })),
    ];
    for (const ref of refs) {
      const fNode = descendants(ref.element, NS.c, "f")[0];
      const formulaText = fNode?.textContent?.trim();
      if (!formulaText) continue;
      const parsed = parseChartRangeFormula(formulaText, sheets);
      if (!parsed) continue;
      const values: (FormulaValueV1 | undefined)[] = [];
      for (let r = parsed.startRow; r <= parsed.endRow; r += 1) {
        for (let c = parsed.startCol; c <= parsed.endCol; c += 1) {
          values.push(resolveWorkbookScalar(parsed.sheet, c, r, valueAt));
        }
      }
      const cacheName = ref.kind === "str" ? "strCache" : "numCache";
      let cache = descendants(ref.element, NS.c, cacheName)[0];
      if (!cache) {
        cache = document.createElementNS(NS.c, `c:${cacheName}`);
        ref.element.appendChild(cache);
      }
      const formatCode =
        ref.kind === "num"
          ? descendants(cache, NS.c, "formatCode")[0]?.cloneNode(true)
          : undefined;
      while (cache.firstChild) {
        cache.removeChild(cache.firstChild);
      }
      if (formatCode) {
        cache.appendChild(formatCode);
      } else if (ref.kind === "num") {
        const fc = document.createElementNS(NS.c, "c:formatCode");
        fc.textContent = "General";
        cache.appendChild(fc);
      }
      const ptCount = document.createElementNS(NS.c, "c:ptCount");
      ptCount.setAttribute("val", String(values.length));
      cache.appendChild(ptCount);
      values.forEach((value, idx) => {
        if (value === undefined) return;
        if (ref.kind === "num" && typeof value !== "number") return;
        const pt = document.createElementNS(NS.c, "c:pt");
        pt.setAttribute("idx", String(idx));
        const v = document.createElementNS(NS.c, "c:v");
        v.textContent = String(value);
        pt.appendChild(v);
        cache.appendChild(pt);
      });
      dirty = true;
    }
    if (dirty) {
      writeXml(parts, chartPart, document);
    }
  }
}

function sharedStrings(parts: Record<string, Uint8Array>) {
  const name = "xl/sharedStrings.xml";
  const document = parts[name] ? readXml(parts, name) : undefined;
  const items = document ? descendants(document, NS.spreadsheet, "si") : [];
  let dirty = false;
  return {
    replace(find: string, replace: string): number {
      let count = 0;
      for (const text of document
        ? descendants(document, NS.spreadsheet, "t")
        : []) {
        const value = text.textContent ?? "";
        if (!value.includes(find)) continue;
        count += value.split(find).length - 1;
        text.textContent = value.split(find).join(replace);
        dirty = true;
      }
      return count;
    },
    save(): void {
      if (document && dirty) writeXml(parts, name, document);
    },
    values: items.map((item) =>
      descendants(item, NS.spreadsheet, "t")
        .map((text) => text.textContent ?? "")
        .join(""),
    ),
  };
}

function sheetValues(
  document: XmlDocument,
  shared: readonly string[],
): Map<string, CellValueV1> {
  const values = new Map<string, CellValueV1>();
  for (const cell of descendants(document, NS.spreadsheet, "c")) {
    const ref = cell.getAttribute("r");
    if (!ref) continue;
    const formula = children(cell, "f")[0]?.textContent;
    if (formula) {
      values.set(ref, { formula, kind: "formula" });
      continue;
    }
    const type = cell.getAttribute("t");
    const raw = children(cell, "v")[0]?.textContent ?? "";
    if (type === "s")
      values.set(ref, { kind: "text", value: shared[Number(raw)] ?? "" });
    else if (type === "inlineStr")
      values.set(ref, {
        kind: "text",
        value: descendants(cell, NS.spreadsheet, "t")
          .map((text) => text.textContent ?? "")
          .join(""),
      });
    else if (type === "b")
      values.set(ref, { kind: "boolean", value: raw === "1" });
    else if (type === "str") values.set(ref, { kind: "text", value: raw });
    else if (raw !== "" && Number.isFinite(Number(raw)))
      values.set(ref, { kind: "number", value: Number(raw) });
  }
  return values;
}

function setCell(document: XmlDocument, ref: string, value: CellValueV1): void {
  const position = parseCellRef(ref)!;
  const worksheet = document.documentElement!;
  let sheetData = children(worksheet, "sheetData")[0];
  if (!sheetData) {
    sheetData = document.createElementNS(NS.spreadsheet, "sheetData");
    worksheet.appendChild(sheetData);
  }
  let row = children(sheetData, "row").find(
    (candidate) => Number(candidate.getAttribute("r")) === position.row,
  );
  if (!row) {
    row = document.createElementNS(NS.spreadsheet, "row");
    row.setAttribute("r", String(position.row));
    const after = children(sheetData, "row").find(
      (candidate) => Number(candidate.getAttribute("r")) > position.row,
    );
    sheetData.insertBefore(row, after ?? null);
  }
  row.removeAttribute("spans");
  const existing = children(row, "c").find(
    (cell) => cell.getAttribute("r")?.toUpperCase() === ref,
  );
  const style = existing?.getAttribute("s");
  const [created] = fragment(
    document,
    value.kind === "empty"
      ? `<c r="${ref}"/>`
      : cellXml(value, ref, false, () => undefined),
    `xmlns="${NS.spreadsheet}"`,
  );
  if (style) created!.setAttribute("s", style);
  if (existing) {
    row.replaceChild(created!, existing);
    return;
  }
  const after = children(row, "c").find((cell) => {
    const other = parseCellRef(cell.getAttribute("r") ?? "");
    return other !== undefined && other.column > position.column;
  });
  row.insertBefore(created!, after ?? null);
}

function updateDimension(document: XmlDocument): void {
  let maxColumn = 1;
  let maxRow = 1;
  for (const cell of descendants(document, NS.spreadsheet, "c")) {
    const position = parseCellRef(cell.getAttribute("r") ?? "");
    if (!position) continue;
    maxColumn = Math.max(maxColumn, position.column);
    maxRow = Math.max(maxRow, position.row);
  }
  const dimension = children(document.documentElement!, "dimension")[0];
  if (dimension)
    dimension.setAttribute("ref", `A1:${cellRef(maxColumn, maxRow)}`);
}

/** Spreadsheet programs recalculate on open; the stale calculation chain goes. */
function forceRecalculation(
  parts: Record<string, Uint8Array>,
  workbook: XmlDocument,
): void {
  let calcPr = children(workbook.documentElement!, "calcPr")[0];
  if (!calcPr) {
    calcPr = workbook.createElementNS(NS.spreadsheet, "calcPr");
    const before = [
      "oleSize",
      "customWorkbookViews",
      "pivotCaches",
      "smartTagPr",
      "smartTagTypes",
      "webPublishing",
      "fileRecoveryPr",
      "webPublishObjects",
      "extLst",
    ]
      .map((name) => children(workbook.documentElement!, name)[0])
      .find(Boolean);
    workbook.documentElement!.insertBefore(calcPr, before ?? null);
  }
  calcPr.setAttribute("fullCalcOnLoad", "1");
  if (parts["xl/calcChain.xml"]) {
    delete parts["xl/calcChain.xml"];
    removeOverride(parts, "/xl/calcChain.xml");
    const rels = readXml(parts, "xl/_rels/workbook.xml.rels");
    for (const relationship of descendants(
      rels,
      NS.packageRelationships,
      "Relationship",
    )) {
      if ((relationship.getAttribute("Target") ?? "").endsWith("calcChain.xml"))
        relationship.parentNode?.removeChild(relationship);
    }
    writeXml(parts, "xl/_rels/workbook.xml.rels", rels);
  }
}

function addSheet(
  parts: Record<string, Uint8Array>,
  workbook: XmlDocument,
  sheet: SheetPlanV1,
  existing: number,
): SheetEntry {
  let number = existing + 1;
  while (parts[`xl/worksheets/sheet${number}.xml`]) number += 1;
  const part = `xl/worksheets/sheet${number}.xml`;
  const rows = [sheet.columns, ...sheet.rows]
    .map(
      (row, rowIndex) =>
        `<row r="${rowIndex + 1}">${row.map((cell, column) => cellXml(cellValue(cell), cellRef(column + 1, rowIndex + 1), false, () => undefined)).join("")}</row>`,
    )
    .join("");
  parts[part] = strToU8(
    `${XML_HEADER}<worksheet xmlns="${NS.spreadsheet}" xmlns:r="${NS.officeRelationships}"><dimension ref="A1"/><sheetData>${rows}</sheetData></worksheet>`,
  );
  addOverride(
    parts,
    `/${part}`,
    "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
  );
  const rels = readXml(parts, "xl/_rels/workbook.xml.rels");
  const id = addRelationship(
    rels,
    `${NS.officeRelationships}/worksheet`,
    `worksheets/sheet${number}.xml`,
  );
  writeXml(parts, "xl/_rels/workbook.xml.rels", rels);
  const sheetsElement = children(workbook.documentElement!, "sheets")[0]!;
  const sheetIds = children(sheetsElement, "sheet").map((element) =>
    Number(element.getAttribute("sheetId") ?? 0),
  );
  const element = workbook.createElementNS(NS.spreadsheet, "sheet");
  element.setAttribute("name", sheet.name);
  element.setAttribute("sheetId", String(Math.max(0, ...sheetIds) + 1));
  element.setAttributeNS(NS.officeRelationships, "r:id", id);
  sheetsElement.appendChild(element);
  return { name: sheet.name, part };
}

// ---------------------------------------------------------------------------
// Word documents

const W = NS.wordprocessing;

function editWordDocument(
  parts: Record<string, Uint8Array>,
  requested: readonly EditOperationV1[],
  changes: string[],
  options: { readonly reviewer?: ReviewerV1; readonly track?: boolean },
): void {
  // Word shows "**" as it is, so bold marks are not carried into its text.
  const operations = requested.map((operation) =>
    operation.op === "replace_text" && !operation.find.includes("**")
      ? {
          ...operation,
          replace: operation.replace.replace(/\*\*([^*\n]+)\*\*/gu, "$1"),
        }
      : operation,
  );
  const name = "word/document.xml";
  const document = readXml(parts, name);
  const body = descendants(document, W, "body")[0];
  if (!body) throw new DocumentPlanError("That Word document has no body.");
  const styles = parts["word/styles.xml"]
    ? strFromU8(parts["word/styles.xml"])
    : "";
  const hasStyle = (id: string) =>
    new RegExp(`w:styleId="${id}"`, "u").test(styles);
  const addPicture = (image: PictureV1) => ({
    id: nextDrawingId(document),
    relationship: addImagePart(parts, name, image),
  });
  const reviewer = options.reviewer ?? {
    author: "Teyrin",
    date: new Date().toISOString().replace(/\.\d+Z$/u, "Z"),
  };
  const tracked = options.track
    ? new TrackedEditor(document, reviewer)
    : undefined;
  /** Headers, footers and notes, read when first needed. */
  const others = new Map<string, XmlDocument>();
  /** SmartArt diagram XML parts, read when first needed and written only after all ops pass. */
  const diagramDocs = new Map<string, XmlDocument>();
  const getDiagramDoc = (part: string): XmlDocument => {
    const existing = diagramDocs.get(part);
    if (existing) return existing;
    const loaded = readXml(parts, part);
    diagramDocs.set(part, loaded);
    return loaded;
  };
  const everywhere = () => {
    for (const part of Object.keys(parts))
      if (
        /^word\/(?:header|footer)\d*\.xml$|^word\/(?:foot|end)notes\.xml$/u.test(
          part,
        ) &&
        !others.has(part)
      )
        others.set(part, readXml(parts, part));
    return [document, ...others.values()];
  };
  const partLabelFor = (doc: XmlDocument): string => {
    if (doc === document) return name;
    for (const [part, loaded] of others) {
      if (loaded === doc) return part;
    }
    return name;
  };
  const findMatchingDiagramTargets = (
    needle: string,
    diagramFilter?: number,
    includeShapes = true,
  ): string[] => {
    const affected: string[] = [];
    const diagramParts = Object.keys(parts)
      .filter((part) =>
        /^word\/diagrams\/(?:data|drawing)\d*\.xml$/u.test(part),
      )
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const filteredParts =
      diagramFilter !== undefined
        ? diagramParts.filter((part) => {
            const num = Number(/(\d+)\.xml$/u.exec(part)?.[1] ?? "1");
            return num === diagramFilter;
          })
        : diagramParts;
    for (const part of filteredParts) {
      const dDoc = getDiagramDoc(part);
      const hasMatch = descendants(dDoc, NS.a, "p").some((p) => {
        const text = descendants(p, NS.a, "t")
          .map((t) => t.textContent ?? "")
          .join("");
        return text.includes(needle);
      });
      if (hasMatch) affected.push(part);
    }
    if (includeShapes && diagramFilter === undefined) {
      for (const one of everywhere()) {
        const hasDrawingMatch = descendants(one, NS.a, "p").some((p) => {
          const text = descendants(p, NS.a, "t")
            .map((t) => t.textContent ?? "")
            .join("");
          return text.includes(needle);
        });
        if (hasDrawingMatch) {
          affected.push(`drawing shape in ${partLabelFor(one)}`);
        }
        const hasTxbxMatch = descendants(one, W, "txbxContent").some((txbx) =>
          descendants(txbx, W, "p").some((p) => {
            const text = descendants(p, W, "t")
              .map((t) => t.textContent ?? "")
              .join("");
            return text.includes(needle);
          }),
        );
        if (hasTxbxMatch) {
          affected.push(`text box in ${partLabelFor(one)}`);
        }
      }
    }
    return affected;
  };
  const trackers = new Map<XmlDocument, TrackedEditor>();
  const trackerFor = (one: XmlDocument) => {
    if (one === document || !options.track) return tracked;
    const known = trackers.get(one) ?? new TrackedEditor(one, reviewer);
    trackers.set(one, known);
    return known;
  };
  const makeBlocks = (blocks: readonly DocumentBlockV1[]) =>
    fragment(
      document,
      blocks.map((block) => wordBlockXml(block, hasStyle, addPicture)).join(""),
      `xmlns:w="${W}" xmlns:r="${NS.officeRelationships}" xmlns:a="${NS.a}" xmlns:pic="${PIC}" xmlns:wp="${WP}"`,
    );
  /** The paragraph an operation means, and where its words are in it. */
  const locate = (wanted: {
    readonly find?: string;
    readonly paragraph?: number;
  }) => {
    const paragraphs = descendants(document, W, "p");
    if (wanted.paragraph !== undefined && !paragraphs[wanted.paragraph - 1])
      throw new DocumentPlanError(
        `The document has ${paragraphs.length} paragraphs; there is no paragraph ${wanted.paragraph}.`,
      );
    const among =
      wanted.paragraph === undefined
        ? paragraphs
        : [paragraphs[wanted.paragraph - 1]!];
    if (!wanted.find) return { paragraph: among[0]!, range: undefined };
    for (const paragraph of among) {
      const start = matchesOf(visibleText(paragraph), wanted.find)[0];
      if (start !== undefined)
        return {
          paragraph,
          range: { end: start + wanted.find.length, start },
        };
    }
    throw new DocumentPlanError(
      `"${wanted.find.slice(0, 120)}" is not in the document. Copy a shorter run of words exactly, from within one paragraph.`,
    );
  };
  /** Puts an edit's own comment beside it, once the edit is made. */
  const remark = (operation: EditOperationV1) => {
    const { comment } = operation;
    if (!comment || !("find" in operation || "paragraph" in operation))
      return undefined;
    let paragraph: XmlElement;
    try {
      ({ paragraph } = locate(operation));
    } catch (error) {
      if (operation.op !== "replace_text") throw error;
      // Word has no comments in headers, footers or notes.
      return () => {
        changes.push("Its comment was left out: it can only go in the text.");
      };
    }
    const before = paragraph.nextSibling;
    return () => {
      let target = paragraph;
      let range: { readonly end: number; readonly start: number } | undefined;
      if (operation.op === "insert_after") {
        const added = paragraph.nextSibling as XmlElement | null;
        if (added && added !== before)
          target =
            added.localName === "p"
              ? added
              : (descendants(added, W, "p")[0] ?? paragraph);
      } else if (operation.op === "replace_text" && operation.replace) {
        const start = matchesOf(visibleText(target), operation.replace)[0];
        if (start !== undefined)
          range = { end: start + operation.replace.length, start };
      }
      if (!target.parentNode) {
        changes.push(
          "Its comment was left out, as the paragraph is gone. Set trackChanges to keep both.",
        );
        return;
      }
      addComment(parts, document, target, range, comment, reviewer);
      changes.push("Added its comment.");
    };
  };
  for (const operation of operations) {
    const addRemark = remark(operation);
    if (operation.op === "add_comment") {
      const { paragraph, range } = locate(operation);
      const id = addComment(
        parts,
        document,
        paragraph,
        range,
        operation.text,
        reviewer,
      );
      changes.push(
        `Added comment ${id}${operation.find ? ` on "${operation.find.slice(0, 80)}"` : ""}.`,
      );
    } else if (operation.op === "reply_comment") {
      replyToComment(
        parts,
        document,
        operation.commentId,
        operation.text,
        reviewer,
      );
      changes.push(`Replied to comment ${operation.commentId}.`);
    } else if (operation.op === "resolve_comment") {
      resolveComment(parts, operation.commentId);
      changes.push(`Marked comment ${operation.commentId} as resolved.`);
    } else if (
      operation.op === "accept_changes" ||
      operation.op === "reject_changes"
    ) {
      const accept = operation.op === "accept_changes";
      const count = everywhere().reduce(
        (sum, one) => sum + settleChanges(one, accept, operation.author),
        0,
      );
      changes.push(
        `${accept ? "Accepted" : "Rejected"} ${count} tracked change${count === 1 ? "" : "s"}${operation.author ? ` by ${operation.author}` : ""}.`,
      );
    } else if (operation.op === "delete_paragraph") {
      const { paragraph } = locate(operation);
      const text = visibleText(paragraph);
      if (tracked) tracked.deleteParagraph(paragraph);
      else if (
        children(paragraph.parentNode as XmlElement, "p").length > 1 ||
        paragraph.parentNode === body
      )
        paragraph.parentNode!.removeChild(paragraph);
      else rewriteWordParagraphPreservingFormatting(document, paragraph, "");
      changes.push(`Deleted the paragraph "${text.slice(0, 80)}".`);
    } else if (operation.op === "insert_after") {
      const { paragraph } = locate(operation);
      // An item added after one in a list joins that list and its numbering.
      const list = wordListKind(parts, paragraph);
      const blocks = operation.blocks.flatMap((block): DocumentBlockV1[] =>
        list === "numbered" && block.type === "numbered"
          ? block.items.map((text) => ({ text, type: "paragraph" }))
          : list === "bullets" &&
              block.type === "bullets" &&
              (!block.bulletStyle || block.bulletStyle === "dot")
            ? block.items.map((text) => ({ text, type: "paragraph" }))
            : list && block.type === "paragraph"
              ? [{ ...block, text: withoutListMark(block.text) }]
              : [block],
      );
      const nodes = makeBlocks(blocks);
      // Added wording looks like the clause it follows.
      const look = children(paragraph, "pPr")[0];
      const runs = descendants(paragraph, W, "r").filter(
        (one) => descendants(one, W, "t").length > 0,
      );
      // "**Quiet hours** – after 10pm": only the first words are bold.
      const plain = runs.find((one) => !isBoldRun(one));
      const run = [plain ?? runs[0]].find(
        (one) => one && children(one, "rPr")[0],
      );
      if (blocks.every((block) => block.type === "paragraph"))
        nodes.forEach((node) => {
          if (look && !children(node, "pPr")[0]) {
            const own = look.cloneNode(true) as XmlElement;
            for (const extra of ["rPr", "sectPr", "pPrChange"])
              for (const old of children(own, extra)) own.removeChild(old);
            node.insertBefore(own, node.firstChild);
          }
          for (const one of children(node, "r"))
            if (run && !children(one, "rPr")[0])
              one.insertBefore(
                children(run, "rPr")[0]!.cloneNode(true),
                one.firstChild,
              );
        });
      if (operation.highlight || operation.textColor) {
        applyFormattingToNodes(document, nodes, {
          ...(operation.highlight ? { highlight: operation.highlight } : {}),
          ...(operation.textColor ? { textColor: operation.textColor } : {}),
        });
      }
      const next = paragraph.nextSibling;
      for (const node of nodes) paragraph.parentNode!.insertBefore(node, next);
      tracked?.markInserted(nodes);
      changes.push(`Added text after "${operation.find.slice(0, 80)}".`);
    } else if (operation.op === "append_table_rows") {
      const tableIndex = operation.table ?? 1;
      const tbl = locateWordTable(document, tableIndex);
      const existingRows = children(tbl, "tr");
      if (existingRows.length === 0)
        throw new DocumentPlanError(
          "That table has no rows to copy styles from.",
        );
      let templateRow: XmlElement | undefined;
      if (operation.copyStyleFromRow !== undefined) {
        templateRow = existingRows[operation.copyStyleFromRow - 1];
        if (!templateRow)
          throw new DocumentPlanError(
            `Table ${tableIndex} has ${existingRows.length} rows; there is no row ${operation.copyStyleFromRow}.`,
          );
        if (isTrackedDeletedRow(templateRow))
          throw new DocumentPlanError(
            `Row ${operation.copyStyleFromRow} of table ${tableIndex} is marked deleted and cannot be used as a template row.`,
          );
      } else {
        templateRow =
          [...existingRows]
            .reverse()
            .find((r) => !isTrackedDeletedRow(r) && !isHeaderTableRow(r)) ??
          [...existingRows].reverse().find((r) => !isTrackedDeletedRow(r));
        if (!templateRow)
          throw new DocumentPlanError(
            `Table ${tableIndex} has no active rows to copy styles from.`,
          );
      }
      const templateCols = validateTemplateRowForClone(templateRow, tableIndex);
      operation.rows.forEach((rowCells, rIdx) => {
        if (rowCells.length > templateCols)
          throw new DocumentPlanError(
            `Table ${tableIndex} row ${rIdx + 1} has ${rowCells.length} cells, which exceeds the template row's ${templateCols} column${templateCols === 1 ? "" : "s"}.`,
          );
      });
      const inserted: XmlElement[] = [];
      for (const rowCells of operation.rows) {
        const cloned = cloneTableRowWithCells(
          document,
          templateRow,
          rowCells,
          operation.highlight,
          operation.textColor,
        );
        tbl.appendChild(cloned);
        inserted.push(cloned);
      }
      tracked?.markInserted(inserted);
      changes.push(
        `Appended ${inserted.length} row${inserted.length === 1 ? "" : "s"} to table ${tableIndex}.`,
      );
    } else if (operation.op === "insert_table_row") {
      const tableIndex = operation.table ?? 1;
      const tbl = locateWordTable(document, tableIndex);
      const existingRows = children(tbl, "tr");
      if (operation.row > existingRows.length + 1)
        throw new DocumentPlanError(
          `Table ${tableIndex} has ${existingRows.length} rows; cannot insert at row ${operation.row}.`,
        );
      const isUsableTemplate = (r: XmlElement | undefined): r is XmlElement =>
        Boolean(r && !isHeaderTableRow(r) && !isTrackedDeletedRow(r));
      const templateRow = isUsableTemplate(existingRows[operation.row - 1])
        ? existingRows[operation.row - 1]!
        : isUsableTemplate(existingRows[Math.max(0, operation.row - 2)])
          ? existingRows[Math.max(0, operation.row - 2)]!
          : (existingRows.find((r) => isUsableTemplate(r)) ??
            existingRows.find((r) => !isTrackedDeletedRow(r)));
      if (!templateRow)
        throw new DocumentPlanError(
          "That table has no active rows to copy styles from.",
        );
      const templateCols = validateTemplateRowForClone(templateRow, tableIndex);
      if (operation.cells.length > templateCols)
        throw new DocumentPlanError(
          `Table ${tableIndex} cannot insert a row with ${operation.cells.length} cells into a template row with ${templateCols} column${templateCols === 1 ? "" : "s"}.`,
        );
      const cloned = cloneTableRowWithCells(
        document,
        templateRow,
        operation.cells,
        operation.highlight,
        operation.textColor,
      );
      const beforeNode = existingRows[operation.row - 1] ?? null;
      tbl.insertBefore(cloned, beforeNode);
      tracked?.markInserted([cloned]);
      changes.push(`Inserted row ${operation.row} in table ${tableIndex}.`);
    } else if (operation.op === "delete_table_row") {
      const tableIndex = operation.table ?? 1;
      const tbl = locateWordTable(document, tableIndex);
      const existingRows = children(tbl, "tr");
      const liveRows = existingRows.filter((r) => !isTrackedDeletedRow(r));
      if (liveRows.length <= 1)
        throw new DocumentPlanError(
          `Table ${tableIndex} has only 1 row; refusing to delete its last row.`,
        );
      const targetRow = existingRows[operation.row - 1];
      if (!targetRow)
        throw new DocumentPlanError(
          `Table ${tableIndex} has ${existingRows.length} rows; there is no row ${operation.row}.`,
        );
      if (isTrackedDeletedRow(targetRow))
        throw new DocumentPlanError(
          `Row ${operation.row} of table ${tableIndex} is already marked deleted.`,
        );
      if (tracked) {
        tracked.deleteRow(targetRow);
      } else {
        tbl.removeChild(targetRow);
      }
      changes.push(`Deleted row ${operation.row} from table ${tableIndex}.`);
    } else if (operation.op === "highlight_text") {
      const color = operation.color ?? "yellow";
      let styledRuns = 0;
      if (operation.row !== undefined && operation.column !== undefined) {
        const tc = locateWordTableCell(
          document,
          operation.table ?? 1,
          operation.row,
          operation.column,
        );
        for (const p of children(tc, "p")) {
          styledRuns += applyHighlightToParagraph(
            document,
            p,
            operation.find,
            color,
            operation.all === true,
          );
        }
      } else if (operation.paragraph !== undefined && !operation.find) {
        const paragraphs = descendants(document, W, "p");
        const p = paragraphs[operation.paragraph - 1];
        if (!p)
          throw new DocumentPlanError(
            `The document has ${paragraphs.length} paragraphs; there is no paragraph ${operation.paragraph}.`,
          );
        styledRuns += applyHighlightToParagraph(
          document,
          p,
          undefined,
          color,
          false,
        );
      } else {
        const paragraphs =
          operation.paragraph !== undefined
            ? (() => {
                const allP = descendants(document, W, "p");
                const p = allP[operation.paragraph - 1];
                if (!p)
                  throw new DocumentPlanError(
                    `The document has ${allP.length} paragraphs; there is no paragraph ${operation.paragraph}.`,
                  );
                return [p];
              })()
            : descendants(document, W, "p");
        for (const p of paragraphs) {
          const hit = applyHighlightToParagraph(
            document,
            p,
            operation.find,
            color,
            operation.all === true,
          );
          styledRuns += hit;
          if (hit > 0 && operation.all !== true) break;
        }
      }
      if (styledRuns === 0)
        throw new DocumentPlanError(
          operation.find
            ? `"${operation.find.slice(0, 120)}" was not found to highlight.`
            : "No text was found to highlight.",
        );
      changes.push(
        `${color === "none" ? "Cleared highlight on" : `Highlighted (${color})`} ${styledRuns} run${styledRuns === 1 ? "" : "s"}.`,
      );
    } else if (operation.op === "clear_highlights") {
      let cleared = 0;
      const filterColor = operation.color?.trim().toLowerCase();
      for (const one of everywhere()) {
        for (const hl of [...descendants(one, W, "highlight")]) {
          const val = (
            hl.getAttributeNS(W, "val") ||
            hl.getAttribute("w:val") ||
            ""
          ).toLowerCase();
          if (filterColor && val !== filterColor) continue;
          hl.parentNode?.removeChild(hl);
          cleared += 1;
        }
      }
      changes.push(
        `Cleared ${cleared} highlight${cleared === 1 ? "" : "s"}${filterColor ? ` (${filterColor})` : ""}.`,
      );
    } else if (operation.op === "replace_diagram_text") {
      const diagramParts = Object.keys(parts)
        .filter((part) =>
          /^word\/diagrams\/(?:data|drawing)\d*\.xml$/u.test(part),
        )
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const filteredParts =
        operation.diagram !== undefined
          ? diagramParts.filter((part) => {
              const num = Number(/(\d+)\.xml$/u.exec(part)?.[1] ?? "1");
              return num === operation.diagram;
            })
          : diagramParts;
      if (tracked) {
        const matchedTargets = findMatchingDiagramTargets(
          operation.find,
          operation.diagram,
          operation.diagram === undefined,
        );
        const affected =
          matchedTargets.length > 0
            ? matchedTargets
            : filteredParts.length > 0
              ? filteredParts
              : ["diagram/shape"];
        throw new DocumentPlanError(
          `Tracked changes cannot reverse edits to SmartArt or diagram XML (${affected.join(", ")}). Run without trackChanges to edit diagram text.`,
        );
      }
      let count = 0;
      for (const part of filteredParts) {
        const dDoc = getDiagramDoc(part);
        const hits = replaceInParagraphs(
          descendants(dDoc, NS.a, "p"),
          NS.a,
          "t",
          operation.find,
          operation.replace,
        );
        count += hits;
      }
      if (operation.diagram === undefined) {
        const shapeHits = replaceInParagraphs(
          descendants(document, NS.a, "p"),
          NS.a,
          "t",
          operation.find,
          operation.replace,
        );
        count += shapeHits;
        for (const txbx of descendants(document, W, "txbxContent")) {
          const hits = replaceInParagraphs(
            descendants(txbx, W, "p"),
            W,
            "t",
            operation.find,
            operation.replace,
          );
          count += hits;
        }
      }
      if (count === 0)
        throw new DocumentPlanError(
          `"${operation.find.slice(0, 120)}" was not found in any diagram or shape.`,
        );
      changes.push(
        `Replaced "${operation.find}" ${count} time${count === 1 ? "" : "s"} in diagrams.`,
      );
    } else if (operation.op === "fill_fields") {
      const fields = everywhere().flatMap((one) => wordFields(one));
      const missing: string[] = [];
      let filled = 0;
      for (const { name: wanted, value } of operation.fields) {
        const key = wanted.trim().toLowerCase();
        const named = fields.filter((one) => one.name.toLowerCase() === key);
        for (const field of named) field.fill(value);
        if (
          named.length > 0 ||
          everywhere().some((one) => fillByLabel(one, wanted, value))
        )
          filled += 1;
        else missing.push(wanted);
      }
      if (filled === 0)
        throw new DocumentPlanError(
          `None of those fields were found.${fields.length ? ` The form has: ${[...new Set(fields.map((one) => one.name))].slice(0, 80).join("; ")}.` : " Use the labels printed on the form, which must have an empty cell or line beside or below them."}`,
        );
      changes.push(
        `Filled in ${filled} field${filled === 1 ? "" : "s"}.${missing.length ? ` Not found: ${missing.join("; ")}.` : ""}`,
      );
    } else if (operation.op === "append_blocks") {
      const nodes = makeBlocks(operation.blocks);
      const anchor = operation.afterHeading
        ? sectionEnd(body, operation.afterHeading)
        : finalSectionProperties(body);
      if (operation.afterHeading && anchor === undefined)
        throw new DocumentPlanError(
          `There is no heading "${operation.afterHeading}" in the document.`,
        );
      if (operation.highlight || operation.textColor) {
        applyFormattingToNodes(document, nodes, {
          ...(operation.highlight ? { highlight: operation.highlight } : {}),
          ...(operation.textColor ? { textColor: operation.textColor } : {}),
        });
      }
      for (const node of nodes) body.insertBefore(node, anchor ?? null);
      tracked?.markInserted(nodes);
      changes.push(
        `Added ${operation.blocks.length} block${operation.blocks.length === 1 ? "" : "s"}${operation.afterHeading ? ` under "${operation.afterHeading}"` : " at the end"}.`,
      );
    } else if (operation.op === "replace_image") {
      const location = operation.location ?? "body";
      if (location === "header" || location === "footer") {
        const pattern =
          location === "header"
            ? /^word\/header\d*\.xml$/u
            : /^word\/footer\d*\.xml$/u;
        const partNames = Object.keys(parts)
          .filter((p) => pattern.test(p))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        let seen = 0;
        let replaced = false;
        for (const partName of partNames) {
          const partDoc = others.get(partName) ?? readXml(parts, partName);
          others.set(partName, partDoc);
          const pics = descendants(partDoc, NS.a, "blip");
          const blip = pics[operation.picture - 1 - seen];
          if (blip) {
            swapPicture(blip, operation.image, (image) =>
              addImagePart(parts, partName, image),
            );
            replaced = true;
            break;
          }
          seen += pics.length;
        }
        if (!replaced) throw missingPicture(location, seen, operation);
        changes.push(`Replaced ${location} picture ${operation.picture}.`);
      } else {
        const pictures = descendants(document, NS.a, "blip");
        const blip = pictures[operation.picture - 1];
        if (!blip) throw missingPicture("document", pictures.length, operation);
        swapPicture(blip, operation.image, (image) =>
          addImagePart(parts, name, image),
        );
        changes.push(`Replaced picture ${operation.picture}.`);
      }
    } else if (operation.op === "replace_paragraph") {
      const paragraphs = descendants(document, W, "p");
      const target =
        operation.paragraph !== undefined
          ? paragraphs[operation.paragraph - 1]
          : paragraphs.find(
              (p) => matchesOf(visibleText(p), operation.find!).length > 0,
            );
      if (!target)
        throw new DocumentPlanError(
          operation.paragraph !== undefined
            ? `The document has ${paragraphs.length} paragraphs; there is no paragraph ${operation.paragraph}.`
            : `There is no paragraph containing "${operation.find!}".`,
        );
      if (tracked) {
        if (operation.highlight || operation.textColor) {
          const insertedRuns = tracked.apply(target, [
            {
              end: visibleText(target).length,
              insert: operation.text,
              start: 0,
            },
          ]);
          applyFormattingToNodes(document, insertedRuns, {
            ...(operation.highlight ? { highlight: operation.highlight } : {}),
            ...(operation.textColor ? { textColor: operation.textColor } : {}),
          });
        } else {
          tracked.rewrite(target, operation.text);
        }
      } else {
        rewriteWordParagraphPreservingFormatting(
          document,
          target,
          wordListKind(parts, target)
            ? withoutListMark(operation.text)
            : operation.text,
        );
        if (operation.highlight || operation.textColor) {
          applyFormattingToNodes(document, [target], {
            ...(operation.highlight ? { highlight: operation.highlight } : {}),
            ...(operation.textColor ? { textColor: operation.textColor } : {}),
          });
        }
      }
      changes.push(
        operation.paragraph !== undefined
          ? `Replaced paragraph ${operation.paragraph}.`
          : `Replaced paragraph matching "${operation.find!}".`,
      );
    } else if (operation.op === "replace_table_cell") {
      const tc = locateWordTableCell(
        document,
        operation.table ?? 1,
        operation.row,
        operation.column,
      );
      const cellParagraphs = children(tc, "p");
      let firstParagraph = cellParagraphs[0];
      if (!firstParagraph) {
        firstParagraph = document.createElementNS(W, "w:p");
        tc.appendChild(firstParagraph);
      }
      if (tracked) {
        if (operation.highlight || operation.textColor) {
          const insertedRuns = tracked.apply(firstParagraph, [
            {
              end: visibleText(firstParagraph).length,
              insert: operation.text,
              start: 0,
            },
          ]);
          applyFormattingToNodes(document, insertedRuns, {
            ...(operation.highlight ? { highlight: operation.highlight } : {}),
            ...(operation.textColor ? { textColor: operation.textColor } : {}),
          });
        } else {
          tracked.rewrite(firstParagraph, operation.text);
        }
        for (const extra of cellParagraphs.slice(1))
          tracked.deleteParagraph(extra);
      } else {
        rewriteWordParagraphPreservingFormatting(
          document,
          firstParagraph,
          operation.text,
        );
        for (const extra of cellParagraphs.slice(1)) tc.removeChild(extra);
        if (operation.highlight || operation.textColor) {
          applyFormattingToNodes(document, [firstParagraph], {
            ...(operation.highlight ? { highlight: operation.highlight } : {}),
            ...(operation.textColor ? { textColor: operation.textColor } : {}),
          });
        }
      }
      changes.push(
        `Updated table ${operation.table ?? 1} cell (${operation.row}, ${operation.column}).`,
      );
    } else if (operation.op === "replace_text") {
      if (tracked) {
        const affectedDiagrams = findMatchingDiagramTargets(operation.find);
        if (affectedDiagrams.length > 0) {
          throw new DocumentPlanError(
            `Tracked changes cannot reverse edits to SmartArt or diagram XML (${affectedDiagrams.join(", ")}). Run without trackChanges to edit diagram text, or target body-only text.`,
          );
        }
      }
      const hasFormat = Boolean(operation.highlight || operation.textColor);
      let count = 0;
      for (const one of everywhere())
        for (const paragraph of descendants(one, W, "p")) {
          const editor = trackerFor(one);
          if (!editor) {
            const matchStarts =
              hasFormat && operation.replace
                ? findTextOffsets(
                    descendants(paragraph, W, "t")
                      .map((t) => t.textContent ?? "")
                      .join(""),
                    operation.find,
                  )
                : [];
            const hits = replaceInParagraphs(
              [paragraph],
              W,
              "t",
              operation.find,
              operation.replace,
            );
            count += hits;
            if (hits > 0 && hasFormat && operation.replace) {
              const delta = operation.replace.length - operation.find.length;
              const newSpans = matchStarts.map((origStart, idx) => {
                const start = origStart + idx * delta;
                return { end: start + operation.replace.length, start };
              });
              applyFormattingToSpans(one, paragraph, newSpans, {
                ...(operation.highlight
                  ? { highlight: operation.highlight }
                  : {}),
                ...(operation.textColor
                  ? { textColor: operation.textColor }
                  : {}),
              });
            }
            continue;
          }
          const text = visibleText(paragraph);
          const found = matchesOf(text, operation.find);
          count += found.length;
          if (found.length === 0) continue;
          if (hasFormat) {
            const insertedRuns = editor.apply(
              paragraph,
              found.map((at) => ({
                end: at + operation.find.length,
                insert: operation.replace,
                start: at,
              })),
            );
            applyFormattingToNodes(one, insertedRuns, {
              ...(operation.highlight
                ? { highlight: operation.highlight }
                : {}),
              ...(operation.textColor
                ? { textColor: operation.textColor }
                : {}),
            });
          } else {
            editor.apply(
              paragraph,
              found.flatMap((at) =>
                wordEdits(
                  text.slice(at, at + operation.find.length),
                  operation.replace,
                ).map((edit) => ({
                  end: at + edit.end,
                  insert: edit.insert,
                  start: at + edit.start,
                })),
              ),
            );
          }
        }
      // Also update SmartArt diagrams and DrawingML shapes in non-tracked mode.
      if (!tracked) {
        for (const part of Object.keys(parts)) {
          if (!/^word\/diagrams\/(?:data|drawing)\d*\.xml$/u.test(part))
            continue;
          const dDoc = getDiagramDoc(part);
          count += replaceInParagraphs(
            descendants(dDoc, NS.a, "p"),
            NS.a,
            "t",
            operation.find,
            operation.replace,
          );
        }
        count += replaceInParagraphs(
          descendants(document, NS.a, "p"),
          NS.a,
          "t",
          operation.find,
          operation.replace,
        );
      }
      if (tracked && count === 0) locate({ find: operation.find });
      changes.push(
        `Replaced "${operation.find}" ${count} time${count === 1 ? "" : "s"}.`,
      );
    }
    addRemark?.();
  }
  writeXml(parts, name, document);
  for (const [part, one] of others) writeXml(parts, part, one);
  for (const [part, dDoc] of diagramDocs) writeXml(parts, part, dDoc);
  ensureUpdateFieldsOnOpen(parts);
}

const RPR_ORDER = [
  "rStyle",
  "rFonts",
  "b",
  "bCs",
  "i",
  "iCs",
  "caps",
  "smallCaps",
  "strike",
  "dstrike",
  "outline",
  "shadow",
  "emboss",
  "imprint",
  "noProof",
  "snapToGrid",
  "vanish",
  "webHidden",
  "color",
  "spacing",
  "w",
  "kern",
  "position",
  "sz",
  "szCs",
  "highlight",
  "u",
  "effect",
  "bdr",
  "shd",
  "fitText",
  "vertAlign",
  "rtl",
  "cs",
  "em",
  "lang",
  "eastAsianLayout",
  "specVanish",
  "oMath",
  "rPrChange",
];

function insertRPrChild(
  document: XmlDocument,
  rPr: XmlElement,
  localName: string,
  attrs: Readonly<Record<string, string>>,
): void {
  for (const existing of children(rPr, localName)) {
    rPr.removeChild(existing);
  }
  const el = document.createElementNS(W, `w:${localName}`);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttributeNS(W, `w:${k}`, v);
  }
  const targetIdx = RPR_ORDER.indexOf(localName);
  let before: XmlElement | null = null;
  if (targetIdx >= 0) {
    for (const child of Array.from(rPr.childNodes)) {
      if (child.nodeType !== 1) continue;
      const childEl = child as XmlElement;
      const childName = childEl.localName ?? "";
      const idx = RPR_ORDER.indexOf(childName);
      if (idx > targetIdx) {
        before = childEl;
        break;
      }
    }
  }
  rPr.insertBefore(el, before);
}

function applyRunFormatting(
  document: XmlDocument,
  run: XmlElement,
  style: {
    readonly bold?: boolean;
    readonly highlight?: HighlightColorV1;
    readonly italic?: boolean;
    readonly textColor?: string;
    readonly underline?: boolean;
  },
): void {
  let rPr = children(run, "rPr")[0];
  if (!rPr) {
    rPr = document.createElementNS(W, "w:rPr");
    run.insertBefore(rPr, run.firstChild);
  }
  if (style.bold) insertRPrChild(document, rPr, "b", {});
  if (style.italic) insertRPrChild(document, rPr, "i", {});
  if (style.textColor)
    insertRPrChild(document, rPr, "color", { val: style.textColor });
  if (style.highlight === "none") {
    for (const old of children(rPr, "highlight")) rPr.removeChild(old);
  } else if (style.highlight) {
    insertRPrChild(document, rPr, "highlight", { val: style.highlight });
  }
  if (style.underline) insertRPrChild(document, rPr, "u", { val: "single" });
}

function applyFormattingToNodes(
  document: XmlDocument,
  nodes: readonly XmlElement[],
  style: { readonly highlight?: HighlightColorV1; readonly textColor?: string },
): void {
  for (const node of nodes) {
    const runs = node.localName === "r" ? [node] : descendants(node, W, "r");
    for (const run of runs) {
      applyRunFormatting(document, run, style);
    }
  }
}

function splitWordRunAt(
  document: XmlDocument,
  run: XmlElement,
  offset: number,
): void {
  const tNodes = children(run, "t");
  const full = tNodes.map((n) => n.textContent ?? "").join("");
  if (offset <= 0 || offset >= full.length) return;
  const rPr = children(run, "rPr")[0];
  const rest = document.createElementNS(W, "w:r");
  if (rPr) rest.appendChild(rPr.cloneNode(true));
  const afterText = document.createElementNS(W, "w:t");
  afterText.setAttribute("xml:space", "preserve");
  afterText.textContent = full.slice(offset);
  rest.appendChild(afterText);
  for (const old of tNodes) run.removeChild(old);
  const beforeText = document.createElementNS(W, "w:t");
  beforeText.setAttribute("xml:space", "preserve");
  beforeText.textContent = full.slice(0, offset);
  run.appendChild(beforeText);
  run.parentNode!.insertBefore(rest, run.nextSibling);
}

function isolateRunsForSpan(
  document: XmlDocument,
  paragraph: XmlElement,
  start: number,
  end: number,
): XmlElement[] {
  for (const cut of [start, end]) {
    let seen = 0;
    for (const run of descendants(paragraph, W, "r")) {
      const len = children(run, "t")
        .map((n) => n.textContent ?? "")
        .join("").length;
      if (cut > seen && cut < seen + len) {
        splitWordRunAt(document, run, cut - seen);
        break;
      }
      seen += len;
    }
  }
  let seen = 0;
  const selected: XmlElement[] = [];
  for (const run of descendants(paragraph, W, "r")) {
    const len = children(run, "t")
      .map((n) => n.textContent ?? "")
      .join("").length;
    const from = seen;
    seen += len;
    if (len > 0 && from >= start && seen <= end) {
      selected.push(run);
    }
  }
  return selected;
}

function applyHighlightToParagraph(
  document: XmlDocument,
  paragraph: XmlElement,
  find: string | undefined,
  color: HighlightColorV1,
  all: boolean,
): number {
  if (!find) {
    const runs = descendants(paragraph, W, "r").filter(
      (r) => children(r, "t").length > 0,
    );
    for (const run of runs)
      applyRunFormatting(document, run, { highlight: color });
    return runs.length;
  }
  const fullText = descendants(paragraph, W, "r")
    .map((r) =>
      children(r, "t")
        .map((n) => n.textContent ?? "")
        .join(""),
    )
    .join("");
  const spans: { readonly end: number; readonly start: number }[] = [];
  let searchFrom = 0;
  while (searchFrom <= fullText.length) {
    const at = fullText.indexOf(find, searchFrom);
    if (at < 0) break;
    spans.push({ end: at + find.length, start: at });
    if (!all) break;
    searchFrom = at + find.length;
  }
  let count = 0;
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!;
    const runs = isolateRunsForSpan(document, paragraph, span.start, span.end);
    for (const run of runs) {
      applyRunFormatting(document, run, { highlight: color });
      count += 1;
    }
  }
  return count;
}

function findTextOffsets(whole: string, needle: string): number[] {
  if (!needle) return [];
  const starts: number[] = [];
  let searchFrom = 0;
  while (searchFrom <= whole.length) {
    const at = whole.indexOf(needle, searchFrom);
    if (at < 0) break;
    starts.push(at);
    searchFrom = at + needle.length;
  }
  return starts;
}

function applyFormattingToSpans(
  document: XmlDocument,
  paragraph: XmlElement,
  spans: readonly { readonly end: number; readonly start: number }[],
  style: { readonly highlight?: HighlightColorV1; readonly textColor?: string },
): void {
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!;
    const runs = isolateRunsForSpan(document, paragraph, span.start, span.end);
    for (const run of runs) {
      applyRunFormatting(document, run, style);
    }
  }
}

function locateWordTable(
  document: XmlDocument,
  tableIndex: number,
): XmlElement {
  const tables = descendants(document, W, "tbl");
  const tbl = tables[tableIndex - 1];
  if (!tbl)
    throw new DocumentPlanError(
      `The document has ${tables.length} table${tables.length === 1 ? "" : "s"}; there is no table ${tableIndex}.`,
    );
  return tbl;
}

function locateWordTableCell(
  document: XmlDocument,
  tableIndex: number,
  row: number,
  column: number,
): XmlElement {
  const tbl = locateWordTable(document, tableIndex);
  const rows = children(tbl, "tr");
  const tr = rows[row - 1];
  if (!tr)
    throw new DocumentPlanError(
      `Table ${tableIndex} has ${rows.length} row${rows.length === 1 ? "" : "s"}; there is no row ${row}.`,
    );
  const cells = children(tr, "tc");
  const tc = cells[column - 1];
  if (!tc)
    throw new DocumentPlanError(
      `Row ${row} of table ${tableIndex} has ${cells.length} column${cells.length === 1 ? "" : "s"}; there is no column ${column}.`,
    );
  return tc;
}

function isHeaderTableRow(row: XmlElement): boolean {
  const trPr = children(row, "trPr")[0];
  return Boolean(trPr && children(trPr, "tblHeader").length > 0);
}

function isTrackedDeletedRow(row: XmlElement): boolean {
  const trPr = children(row, "trPr")[0];
  return Boolean(trPr && children(trPr, "del").length > 0);
}

function validateTemplateRowForClone(
  templateRow: XmlElement,
  tableIndex: number,
): number {
  const tcs = children(templateRow, "tc");
  if (tcs.length === 0) {
    throw new DocumentPlanError(
      `Table ${tableIndex} template row has no cells to copy.`,
    );
  }
  for (let idx = 0; idx < tcs.length; idx += 1) {
    const tc = tcs[idx]!;
    const tcPr = children(tc, "tcPr")[0];
    if (tcPr) {
      if (children(tcPr, "vMerge").length > 0) {
        throw new DocumentPlanError(
          `Table ${tableIndex} template row contains vertically merged cells (column ${idx + 1}); inserting or appending rows from merged template rows is not supported.`,
        );
      }
      const gridSpanEl = children(tcPr, "gridSpan")[0];
      const spanVal = Number(
        gridSpanEl?.getAttributeNS(W, "val") ??
          gridSpanEl?.getAttribute("w:val") ??
          "1",
      );
      if (Number.isFinite(spanVal) && spanVal > 1) {
        throw new DocumentPlanError(
          `Table ${tableIndex} template row contains horizontally merged cells (column ${idx + 1}, span ${spanVal}); inserting or appending rows from merged template rows is not supported.`,
        );
      }
    }
    if (descendants(tc, W, "tbl").length > 0) {
      throw new DocumentPlanError(
        `Table ${tableIndex} template row contains a nested table (column ${idx + 1}); inserting or appending rows from nested-table template rows is not supported.`,
      );
    }
  }
  return tcs.length;
}

function cloneTableRowWithCells(
  document: XmlDocument,
  templateRow: XmlElement,
  cellsText: readonly string[],
  highlight?: HighlightColorV1,
  textColor?: string,
): XmlElement {
  const clonedRow = document.createElementNS(W, "w:tr");
  const templateTrPr = children(templateRow, "trPr")[0];
  if (templateTrPr) {
    const trPr = templateTrPr.cloneNode(true) as XmlElement;
    for (const strip of ["tblHeader", "ins", "del", "trPrChange"]) {
      for (const old of children(trPr, strip)) trPr.removeChild(old);
    }
    if (trPr.childNodes.length > 0) clonedRow.appendChild(trPr);
  }
  const templateCells = children(templateRow, "tc");
  for (let idx = 0; idx < templateCells.length; idx += 1) {
    const templateTc = templateCells[idx]!;
    const newTc = document.createElementNS(W, "w:tc");
    const templateTcPr = children(templateTc, "tcPr")[0];
    if (templateTcPr) {
      const tcPr = templateTcPr.cloneNode(true) as XmlElement;
      for (const strip of ["cellDel", "cellIns", "tcPrChange"]) {
        for (const old of children(tcPr, strip)) tcPr.removeChild(old);
      }
      newTc.appendChild(tcPr);
    }
    const templateFirstP = children(templateTc, "p")[0];
    const newP = document.createElementNS(W, "w:p");
    let templateRPr: XmlElement | undefined;
    if (templateFirstP) {
      const templatePPr = children(templateFirstP, "pPr")[0];
      if (templatePPr) {
        const pPr = templatePPr.cloneNode(true) as XmlElement;
        for (const strip of ["sectPr", "pPrChange"]) {
          for (const old of children(pPr, strip)) pPr.removeChild(old);
        }
        const pPrRPr = children(pPr, "rPr")[0];
        if (pPrRPr) {
          for (const strip of ["ins", "del", "rPrChange"]) {
            for (const old of children(pPrRPr, strip)) pPrRPr.removeChild(old);
          }
        }
        newP.appendChild(pPr);
      }
      // Deliberately inspect only direct <w:r> children so hyperlink runs never leak style or elements.
      for (const run of children(templateFirstP, "r")) {
        const rPr = children(run, "rPr")[0];
        if (rPr) {
          const cleanRPr = rPr.cloneNode(true) as XmlElement;
          for (const old of children(cleanRPr, "rPrChange")) {
            cleanRPr.removeChild(old);
          }
          templateRPr = cleanRPr;
          break;
        }
      }
    }
    const value = idx < cellsText.length ? cellsText[idx]! : "";
    if (value.length > 0) {
      const lines = value.split("\n");
      lines.forEach((line, lineIdx) => {
        const run = document.createElementNS(W, "w:r");
        if (templateRPr) run.appendChild(templateRPr.cloneNode(true));
        if (lineIdx > 0) run.appendChild(document.createElementNS(W, "w:br"));
        const t = document.createElementNS(W, "w:t");
        t.setAttribute("xml:space", "preserve");
        t.textContent = line;
        run.appendChild(t);
        if (highlight || textColor) {
          applyRunFormatting(document, run, {
            ...(highlight ? { highlight } : {}),
            ...(textColor ? { textColor } : {}),
          });
        }
        newP.appendChild(run);
      });
    }
    newTc.appendChild(newP);
    clonedRow.appendChild(newTc);
  }
  return clonedRow;
}

function finalSectionProperties(body: XmlElement): XmlElement | null {
  return children(body, "sectPr")[0] ?? null;
}

/** The node before which content under a heading should go. */
function sectionEnd(
  body: XmlElement,
  heading: string,
): XmlElement | null | undefined {
  const blocks = Array.from(body.childNodes).filter(
    (node) => node.nodeType === 1,
  ) as XmlElement[];
  const wanted = heading.trim().toLowerCase();
  const levelOf = (paragraph: XmlElement): number | undefined => {
    if (paragraph.localName !== "p") return undefined;
    const style =
      descendants(paragraph, W, "pStyle")[0]?.getAttributeNS(W, "val") ??
      descendants(paragraph, W, "pStyle")[0]?.getAttribute("w:val") ??
      "";
    const match =
      /^(?:Heading|heading)\s?(\d)$/u.exec(style) ??
      (style === "Title" ? ["", "0"] : null);
    return match ? Number(match[1]) : undefined;
  };
  const index = blocks.findIndex(
    (block) =>
      levelOf(block) !== undefined &&
      paragraphText(block).trim().toLowerCase() === wanted,
  );
  if (index < 0) return undefined;
  const level = levelOf(blocks[index]!)!;
  for (const block of blocks.slice(index + 1)) {
    const other = levelOf(block);
    if ((other !== undefined && other <= level) || block.localName === "sectPr")
      return block;
  }
  return null;
}

function paragraphText(paragraph: XmlElement): string {
  return descendants(paragraph, W, "t")
    .map((text) => text.textContent ?? "")
    .join("");
}

const EMU_PER_PIXEL = 9_525;

function wordBlockXml(
  block: DocumentBlockV1,
  hasStyle: (id: string) => boolean,
  addPicture: (image: PictureV1) => {
    readonly id: number;
    readonly relationship: string;
  },
): string {
  const runXml = (
    text: string,
    opts: {
      readonly bold?: boolean;
      readonly highlight?: HighlightColorV1;
      readonly italic?: boolean;
      readonly textColor?: string;
      readonly underline?: boolean;
    } = {},
  ) =>
    text
      .split("\n")
      .map((line, index) => {
        const rPr = [
          opts.bold ? "<w:b/>" : "",
          opts.italic ? "<w:i/>" : "",
          opts.textColor ? `<w:color w:val="${opts.textColor}"/>` : "",
          opts.highlight && opts.highlight !== "none"
            ? `<w:highlight w:val="${opts.highlight}"/>`
            : "",
          opts.underline ? '<w:u w:val="single"/>' : "",
        ]
          .filter(Boolean)
          .join("");
        return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}${index > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`;
      })
      .join("");
  const marked = (
    text: string,
    bold = false,
    italic = false,
    extra: {
      readonly highlight?: HighlightColorV1;
      readonly textColor?: string;
      readonly underline?: boolean;
    } = {},
  ) =>
    inlinePieces(text)
      .map((piece) =>
        runXml(piece.text, {
          bold: bold || piece.bold,
          highlight: piece.highlight ? "yellow" : extra.highlight,
          italic: italic || piece.italic,
          ...(extra.textColor ? { textColor: extra.textColor } : {}),
          ...(extra.underline ? { underline: true } : {}),
        }),
      )
      .join("");
  const paragraph = (content: string, style?: string, extra = "") =>
    `<w:p>${style || extra ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${extra}</w:pPr>` : ""}${content}</w:p>`;
  switch (block.type) {
    case "heading": {
      const style = `Heading${block.level}`;
      if (block.level === 1 && block.banner) {
        const bannerPr =
          '<w:pBdr><w:top w:val="single" w:sz="8" w:space="6" w:color="1F6F54"/>' +
          '<w:left w:val="single" w:sz="24" w:space="10" w:color="14362B"/>' +
          '<w:bottom w:val="single" w:sz="8" w:space="6" w:color="1F6F54"/>' +
          '<w:right w:val="single" w:sz="8" w:space="8" w:color="1F6F54"/></w:pBdr>' +
          '<w:shd w:val="clear" w:color="auto" w:fill="E6F2EC"/>';
        return paragraph(
          marked(block.text, true),
          hasStyle(style) ? style : undefined,
          bannerPr,
        );
      }
      return hasStyle(style)
        ? paragraph(marked(block.text), style)
        : paragraph(marked(block.text, true));
    }
    case "paragraph": {
      const jc =
        block.align === "center"
          ? '<w:jc w:val="center"/>'
          : block.align === "right"
            ? '<w:jc w:val="right"/>'
            : "";
      return block.text
        .split(/\n{2,}/u)
        .map((text) =>
          paragraph(
            marked(text, Boolean(block.bold), false, {
              ...(block.highlight ? { highlight: block.highlight } : {}),
              ...(block.textColor ? { textColor: block.textColor } : {}),
              ...(block.underline ? { underline: true } : {}),
            }),
            undefined,
            jc,
          ),
        )
        .join("");
    }
    case "quote":
      return hasStyle("Quote")
        ? paragraph(marked(block.text), "Quote")
        : paragraph(
            marked(block.text, false, true),
            undefined,
            '<w:ind w:left="360"/>',
          );
    case "bullets": {
      const glyph =
        block.bulletStyle === "check"
          ? "✓ "
          : block.bulletStyle === "square"
            ? "▪ "
            : block.bulletStyle === "arrow"
              ? "➢ "
              : block.bulletStyle === "dash"
                ? "– "
                : "• ";
      return block.items
        .map((item) =>
          hasStyle("ListBullet") &&
          (!block.bulletStyle || block.bulletStyle === "dot")
            ? paragraph(marked(item), "ListBullet")
            : paragraph(
                runXml(glyph) + marked(item),
                undefined,
                '<w:ind w:left="360" w:hanging="360"/>',
              ),
        )
        .join("");
    }
    case "numbered":
      return block.items
        .map((item, index) =>
          hasStyle("ListNumber")
            ? paragraph(marked(item), "ListNumber")
            : paragraph(
                runXml(`${index + 1}. `) + marked(item),
                undefined,
                '<w:ind w:left="360" w:hanging="360"/>',
              ),
        )
        .join("");
    case "table": {
      const highlighted = new Set(block.highlightRows ?? []);
      const cell = (text: string, header: boolean, rowHighlighted = false) =>
        `<w:tc><w:tcPr>${header ? '<w:shd w:val="clear" w:color="auto" w:fill="E8EEF4"/>' : rowHighlighted ? '<w:shd w:val="clear" w:color="auto" w:fill="FEF08A"/>' : ""}</w:tcPr>${paragraph(marked(text, header))}</w:tc>`;
      const border = (side: string) =>
        `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="9AA7B4"/>`;
      return (
        `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders></w:tblPr>` +
        `<w:tblGrid>${block.columns.map(() => "<w:gridCol/>").join("")}</w:tblGrid>` +
        `<w:tr><w:trPr><w:tblHeader/></w:trPr>${block.columns.map((column) => cell(column, true)).join("")}</w:tr>` +
        block.rows
          .map(
            (row, rIdx) =>
              `<w:tr>${row.map((value) => cell(value, false, highlighted.has(rIdx + 1))).join("")}</w:tr>`,
          )
          .join("") +
        `</w:tbl>${paragraph("")}`
      );
    }
    case "key_value": {
      const border = (side: string) =>
        block.bordered
          ? `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="9AA7B4"/>`
          : `<w:${side} w:val="none" w:sz="0" w:space="0" w:color="auto"/>`;
      return (
        (block.title ? paragraph(marked(block.title, true)) : "") +
        `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders></w:tblPr>` +
        `<w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>` +
        block.items
          .map(
            (item) =>
              `<w:tr><w:tc><w:tcPr>${block.bordered ? '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>' : ""}</w:tcPr>${paragraph(marked(item.label, true))}</w:tc><w:tc>${paragraph(marked(item.value))}</w:tc></w:tr>`,
          )
          .join("") +
        `</w:tbl>${paragraph("")}`
      );
    }
    case "page_break":
      return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
    case "metrics": {
      const summary = block.items
        .map(
          (item) =>
            `${item.label}: ${item.value}${item.unit ? ` ${item.unit}` : ""}${item.delta ? ` (${item.delta})` : ""}`,
        )
        .join(" | ");
      return paragraph(marked(summary, true));
    }
    case "figure": {
      const parts: string[] = [paragraph(marked(block.title, true))];
      if (block.summaryText || block.altText) {
        parts.push(paragraph(marked(block.summaryText ?? block.altText ?? "")));
      }
      if (block.chart && block.chart.series.length > 0) {
        const seriesHeader = [
          "Category",
          ...block.chart.series.map((s) => s.name),
        ];
        parts.push(
          wordBlockXml(
            {
              columns: seriesHeader,
              rows: block.chart.categories.map((cat, idx) => [
                cat,
                ...block.chart!.series.map((s) => String(s.values[idx] ?? "")),
              ]),
              type: "table",
            },
            hasStyle,
            addPicture,
          ),
        );
      }
      if (block.caption || block.sourceRef) {
        parts.push(
          paragraph(
            marked(
              [
                block.caption,
                block.sourceRef ? `Source: ${block.sourceRef}` : undefined,
              ]
                .filter(Boolean)
                .join(" — "),
              false,
              true,
            ),
          ),
        );
      }
      return parts.join("");
    }
    case "section_break":
      return paragraph(
        block.label ? marked(block.label, true) : "",
        undefined,
        '<w:pBdr><w:top w:val="single" w:sz="6" w:space="6" w:color="D5DAE1"/></w:pBdr>',
      );
    case "sources":
      return [
        paragraph(marked(block.title ?? "Sources", true)),
        ...block.items.map((item) =>
          paragraph(
            marked(
              `• ${item.label}: ${item.reference}${item.revision ? ` (rev ${item.revision})` : ""}${item.url ? ` — ${item.url}` : ""}`,
            ),
          ),
        ),
      ].join("");
    case "callout": {
      const fill =
        block.tone === "danger"
          ? "FEF2F2"
          : block.tone === "warning"
            ? "FEF3C7"
            : block.tone === "success"
              ? "ECFDF5"
              : "EEF3FC";
      const edge =
        block.tone === "danger"
          ? "B91C1C"
          : block.tone === "warning"
            ? "B45309"
            : block.tone === "success"
              ? "15803D"
              : "2B59C3";
      const titleColor = block.tone === "danger" ? "991B1B" : undefined;
      const calloutPr =
        `<w:pBdr><w:top w:val="single" w:sz="4" w:space="6" w:color="${fill}"/>` +
        `<w:left w:val="single" w:sz="24" w:space="10" w:color="${edge}"/>` +
        `<w:bottom w:val="single" w:sz="4" w:space="6" w:color="${fill}"/>` +
        `<w:right w:val="single" w:sz="4" w:space="8" w:color="${fill}"/></w:pBdr>` +
        `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` +
        `<w:ind w:left="200" w:right="160"/>`;
      return paragraph(
        (block.title
          ? marked(
              `${block.title}\n`,
              true,
              false,
              titleColor ? { textColor: titleColor } : {},
            )
          : "") + marked(block.text),
        undefined,
        calloutPr,
      );
    }
    case "diagram": {
      const parts: string[] = [];
      if (block.title) parts.push(paragraph(marked(block.title, true)));
      if (block.renderedImageDataUrl) {
        parts.push(
          wordBlockXml(
            {
              type: "image",
              dataUrl: block.renderedImageDataUrl,
              mediaType: block.renderedImageDataUrl.startsWith(
                "data:image/jpeg",
              )
                ? "image/jpeg"
                : "image/png",
              altText: block.steps.map((s) => s.label).join(", "),
            },
            hasStyle,
            addPicture,
          ),
        );
      } else
        parts.push(
          wordBlockXml(
            {
              columns: ["Step", "Detail"],
              rows: block.steps.map((s) => [
                s.label,
                [s.date, s.detail, s.status].filter(Boolean).join(" — "),
              ]),
              type: "table",
            },
            hasStyle,
            addPicture,
          ),
        );
      if (block.caption || block.sourceRef) {
        parts.push(
          paragraph(
            marked(
              [
                block.caption,
                block.sourceRef ? `Source: ${block.sourceRef}` : undefined,
              ]
                .filter(Boolean)
                .join(" — "),
              false,
              true,
            ),
          ),
        );
      }
      return parts.join("");
    }
    case "image": {
      const { id, relationship } = addPicture(block);
      const fitted = fitInside(pictureBytes(block), {
        height: 420,
        width: 560,
      });
      const extent = `cx="${Math.round(fitted.width * EMU_PER_PIXEL)}" cy="${Math.round(fitted.height * EMU_PER_PIXEL)}"`;
      const about = `id="${id}" name="Picture ${id}" descr="${escapeXml(block.altText ?? block.caption ?? "")}"`;
      const caption = [
        block.caption,
        block.sourceRef ? `Source: ${block.sourceRef}` : undefined,
      ]
        .filter(Boolean)
        .join(" — ");
      return (
        paragraph(
          `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent ${extent}/><wp:docPr ${about}/>` +
            `<a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:nvPicPr><pic:cNvPr ${about}/><pic:cNvPicPr/></pic:nvPicPr>` +
            `<pic:blipFill><a:blip r:embed="${relationship}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
            `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
            `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`,
        ) + (caption ? paragraph(marked(caption, false, true)) : "")
      );
    }
    case "card_grid":
      return [
        ...(block.title ? [paragraph(marked(block.title, true))] : []),
        ...block.cards.flatMap((card) => [
          paragraph(
            marked(
              card.badge ? `${card.title} (${card.badge})` : card.title,
              true,
            ),
          ),
          ...(card.subtitle
            ? [paragraph(marked(card.subtitle, false, true))]
            : []),
          ...(card.body ? [paragraph(marked(card.body))] : []),
          ...(card.bullets ?? []).map((b) => paragraph(marked(`• ${b}`))),
        ]),
      ].join("");
    case "allocation_bar":
      return [
        ...(block.title ? [paragraph(marked(block.title, true))] : []),
        ...block.items.map((item) =>
          paragraph(
            marked(
              [item.label, item.displayValue ?? String(item.value), item.detail]
                .filter(Boolean)
                .join(" — "),
            ),
          ),
        ),
      ].join("");
    case "checklist":
      return [
        ...(block.title ? [paragraph(marked(block.title, true))] : []),
        ...block.items.map((item) =>
          paragraph(
            marked(
              `${item.checked ? "☑" : "☐"} ${item.text}${item.detail ? ` — ${item.detail}` : ""}`,
            ),
          ),
        ),
      ].join("");
    case "code_block":
      return [
        ...(block.title ? [paragraph(marked(block.title, true))] : []),
        ...block.code.split(/\r?\n/u).map((line) => paragraph(marked(line))),
      ].join("");
    case "numbered_steps":
      return [
        ...(block.title ? [paragraph(marked(block.title, true))] : []),
        ...block.steps.map((step, idx) =>
          paragraph(
            marked(
              `${step.badge ?? String(idx + 1).padStart(2, "0")}. ${step.label}${step.detail ? ` — ${step.detail}` : ""}`,
            ),
          ),
        ),
      ].join("");
    case "architecture_layers":
      return [
        ...(block.title ? [paragraph(marked(block.title, true))] : []),
        ...block.layers.map((layer) =>
          paragraph(
            marked(
              layer.nodes
                .map((n) =>
                  n.subtitle ? `${n.title}: ${n.subtitle}` : n.title,
                )
                .join(" | "),
            ),
          ),
        ),
      ].join("");
    case "appendix":
      return [
        paragraph(marked(block.title, true)),
        ...block.blocks.map((inner) =>
          wordBlockXml(inner, hasStyle, addPicture),
        ),
      ].join("");
  }
}

function inlinePieces(text: string) {
  const pieces: {
    bold: boolean;
    highlight?: boolean;
    italic: boolean;
    text: string;
  }[] = [];
  let last = 0;
  for (const match of text.matchAll(
    /\*\*([^*\n]+)\*\*|==([^=\n]+)==|\*([^*\n]+)\*/gu,
  )) {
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
  if (last < text.length || pieces.length === 0)
    pieces.push({ bold: false, italic: false, text: text.slice(last) });
  return pieces;
}

/**
 * Rewrites a Word paragraph's text while preserving the paragraph's `<w:pPr>`
 * and the first styled run's `<w:rPr>` (font, size, bold, italic, color,
 * underline, etc.). Text is inserted through DOM text nodes so XML escaping is
 * airtight.
 */
function rewriteWordParagraphPreservingFormatting(
  document: XmlDocument,
  paragraph: XmlElement,
  newText: string,
): void {
  const runs = descendants(paragraph, W, "r");
  const lookOf = (run: XmlElement | undefined) =>
    run && (children(run, "rPr")[0]?.cloneNode(true) as XmlElement | undefined);
  const styled = runs.filter((run) => children(run, "rPr")[0]);
  const pieces = inlinePieces(newText);
  const mixed = pieces.some((piece) => piece.bold);
  // With its own **bold** words, the rest is written as the plain words were.
  const templateRPr = lookOf(
    mixed ? runs.find((run) => !isBoldRun(run)) : styled[0],
  );
  const boldRPr = mixed
    ? (lookOf(runs.find(isBoldRun)) ??
      (() => {
        const look =
          (templateRPr?.cloneNode(true) as XmlElement | undefined) ??
          document.createElementNS(W, "w:rPr");
        const fonts = children(look, "rFonts")[0];
        look.insertBefore(
          document.createElementNS(W, "w:b"),
          fonts ? fonts.nextSibling : look.firstChild,
        );
        return look;
      })())
    : undefined;
  const pPr = children(paragraph, "pPr")[0];
  // Remove all children except <w:pPr>
  for (const child of Array.from(paragraph.childNodes)) {
    if (child !== pPr) paragraph.removeChild(child);
  }
  for (const piece of mixed ? pieces : [{ bold: false, text: newText }]) {
    const look = piece.bold ? boldRPr : templateRPr;
    piece.text.split("\n").forEach((line, index) => {
      const run = document.createElementNS(W, "w:r");
      if (look) run.appendChild(look.cloneNode(true));
      if (index > 0) run.appendChild(document.createElementNS(W, "w:br"));
      const textElement = document.createElementNS(W, "w:t");
      textElement.setAttribute("xml:space", "preserve");
      textElement.textContent = line;
      run.appendChild(textElement);
      paragraph.appendChild(run);
    });
  }
}

function isBoldRun(run: XmlElement): boolean {
  const look = children(run, "rPr")[0];
  const bold = look && children(look, "b")[0];
  return Boolean(
    bold &&
    !/^(?:0|false|off)$/iu.test(bold.getAttributeNS(W, "val") || "true"),
  );
}

/** "9. Recycling" is only "Recycling" where Word writes the 9 itself. */
function withoutListMark(text: string): string {
  return text.replace(/^\s*(?:\d{1,3}[.)]|[•▪➢✓])\s+/u, "");
}

/** Whether Word numbers or bullets this paragraph by itself. */
function wordListKind(
  parts: Record<string, Uint8Array>,
  paragraph: XmlElement,
): "bullets" | "numbered" | undefined {
  const value = (parent: XmlElement | undefined, name: string) =>
    (parent && children(parent, name)[0]?.getAttributeNS(W, "val")) || "";
  const look = children(paragraph, "pPr")[0];
  const style = value(look, "pStyle");
  const own = look && children(look, "numPr")[0];
  const numberId = value(own, "numId");
  if (!numberId) {
    return /^ListNumber/u.test(style)
      ? "numbered"
      : /^ListBullet/u.test(style)
        ? "bullets"
        : undefined;
  }
  if (numberId === "0" || !parts["word/numbering.xml"]) return undefined;
  const numbering = readXml(parts, "word/numbering.xml");
  const named = (name: string, id: string, attribute: string) =>
    descendants(numbering, W, name).find(
      (one) => one.getAttributeNS(W, attribute) === id,
    );
  const abstract = named(
    "abstractNum",
    value(named("num", numberId, "numId"), "abstractNumId"),
    "abstractNumId",
  );
  const level =
    abstract &&
    children(abstract, "lvl").find(
      (one) => one.getAttributeNS(W, "ilvl") === (value(own, "ilvl") || "0"),
    );
  const format = value(level, "numFmt");
  return format === "bullet"
    ? "bullets"
    : format && format !== "none"
      ? "numbered"
      : undefined;
}

/**
 * Replaces text within each paragraph while preserving `<w:pPr>` / `<a:pPr>`
 * and each run's `<w:rPr>` / `<a:rPr>`. Matches spanning multiple runs are
 * stitched into the first matching run (keeping its run formatting) and
 * trimmed from trailing runs, leaving all surrounding runs untouched.
 */
function replaceInParagraphs(
  paragraphs: readonly XmlElement[],
  namespace: string,
  textName: string,
  find: string,
  replace: string,
): number {
  let count = 0;
  for (const paragraph of paragraphs) {
    const texts = descendants(paragraph, namespace, textName);
    if (texts.length === 0) continue;
    const segments: {
      end: number;
      modified: boolean;
      node: XmlElement;
      start: number;
      text: string;
    }[] = [];
    let offset = 0;
    for (const node of texts) {
      const value = node.textContent ?? "";
      segments.push({
        end: offset + value.length,
        modified: false,
        node,
        start: offset,
        text: value,
      });
      offset += value.length;
    }
    const whole = segments.map((seg) => seg.text).join("");
    const matches: { readonly end: number; readonly start: number }[] = [];
    let searchFrom = 0;
    while (searchFrom <= whole.length) {
      const found = whole.indexOf(find, searchFrom);
      if (found === -1) break;
      matches.push({ end: found + find.length, start: found });
      searchFrom = found + find.length;
    }
    if (matches.length === 0) continue;
    count += matches.length;

    // Apply replacements from right to left so earlier segment offsets stay exact.
    for (let m = matches.length - 1; m >= 0; m--) {
      const match = matches[m]!;
      let firstIdx = -1;
      let lastIdx = -1;
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!;
        if (firstIdx === -1 && seg.end > match.start) firstIdx = i;
        if (seg.start < match.end) lastIdx = i;
      }
      if (firstIdx === -1 || lastIdx === -1) continue;
      if (firstIdx === lastIdx) {
        const seg = segments[firstIdx]!;
        const localStart = match.start - seg.start;
        const localEnd = match.end - seg.start;
        seg.text =
          seg.text.slice(0, localStart) + replace + seg.text.slice(localEnd);
        seg.modified = true;
      } else {
        const first = segments[firstIdx]!;
        const last = segments[lastIdx]!;
        first.text = first.text.slice(0, match.start - first.start) + replace;
        first.modified = true;
        for (let k = firstIdx + 1; k < lastIdx; k++) {
          segments[k]!.text = "";
          segments[k]!.modified = true;
        }
        last.text = last.text.slice(match.end - last.start);
        last.modified = true;
      }
    }

    for (const seg of segments) {
      if (!seg.modified) continue;
      seg.node.textContent = seg.text;
      if (namespace === W) {
        seg.node.setAttribute("xml:space", "preserve");
      }
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Presentations

const P = "http://schemas.openxmlformats.org/presentationml/2006/main";

function editPresentation(
  parts: Record<string, Uint8Array>,
  operations: readonly EditOperationV1[],
  changes: string[],
): void {
  const presentation = readXml(parts, "ppt/presentation.xml");
  const relsName = "ppt/_rels/presentation.xml.rels";
  const sizeElement = descendants(presentation, P, "sldSz")[0];
  const slideSize = {
    height: Number(sizeElement?.getAttribute("cy")) || 6_858_000,
    width: Number(sizeElement?.getAttribute("cx")) || 12_192_000,
  };
  const slideList = () => {
    const targets = relationshipTargets(parts, relsName, "ppt");
    return descendants(presentation, P, "sldId").map((element) => ({
      element,
      part:
        targets.get(
          element.getAttributeNS(NS.officeRelationships, "id") ??
            element.getAttribute("r:id") ??
            "",
        ) ?? "",
    }));
  };
  for (const operation of operations) {
    if (operation.op === "replace_text") {
      let count = 0;
      for (const slide of slideList()) {
        const document = readXml(parts, slide.part);
        const replaced = replaceInParagraphs(
          descendants(document, NS.a, "p"),
          NS.a,
          "t",
          operation.find,
          operation.replace,
        );
        if (replaced) writeXml(parts, slide.part, document);
        count += replaced;
      }
      changes.push(
        `Replaced "${operation.find}" ${count} time${count === 1 ? "" : "s"}.`,
      );
    } else if (operation.op === "replace_image") {
      const slides = slideList();
      if (operation.slide !== undefined && !slides[operation.slide - 1])
        throw new DocumentPlanError(
          `The deck has ${slides.length} slides; there is no slide ${operation.slide}.`,
        );
      const wanted =
        operation.slide === undefined ? slides : [slides[operation.slide - 1]!];
      let seen = 0;
      let done = false;
      for (const slide of wanted) {
        const document = readXml(parts, slide.part);
        const pictures = descendants(document, NS.a, "blip");
        const blip = pictures[operation.picture - 1 - seen];
        seen += pictures.length;
        if (!blip) continue;
        swapPicture(blip, operation.image, (image) =>
          addImagePart(parts, slide.part, image),
        );
        writeXml(parts, slide.part, document);
        done = true;
        break;
      }
      if (!done)
        throw missingPicture(
          operation.slide === undefined ? "deck" : "slide",
          seen,
          operation,
        );
      changes.push(
        `Replaced picture ${operation.picture}${operation.slide === undefined ? "" : ` on slide ${operation.slide}`}.`,
      );
    } else if (operation.op === "delete_slide") {
      const slides = slideList();
      const slide = slides[operation.slide - 1];
      if (!slide)
        throw new DocumentPlanError(
          `The deck has ${slides.length} slides; there is no slide ${operation.slide}.`,
        );
      const rels = readXml(parts, relsName);
      const id =
        slide.element.getAttributeNS(NS.officeRelationships, "id") ??
        slide.element.getAttribute("r:id");
      for (const relationship of descendants(
        rels,
        NS.packageRelationships,
        "Relationship",
      )) {
        if (relationship.getAttribute("Id") === id)
          relationship.parentNode?.removeChild(relationship);
      }
      writeXml(parts, relsName, rels);
      slide.element.parentNode?.removeChild(slide.element);
      const slideRels = slide.part.replace(/([^/]+)$/u, "_rels/$1.rels");
      for (const target of relationshipTargets(
        parts,
        slideRels,
        slide.part.replace(/\/[^/]+$/u, ""),
      ).values()) {
        if (/notesSlide/u.test(target)) {
          delete parts[target];
          delete parts[target.replace(/([^/]+)$/u, "_rels/$1.rels")];
          removeOverride(parts, `/${target}`);
        }
      }
      delete parts[slide.part];
      delete parts[slideRels];
      removeOverride(parts, `/${slide.part}`);
      changes.push(`Deleted slide ${operation.slide}.`);
    } else if (operation.op === "append_slides") {
      const layout = contentLayout(parts);
      const look = hasTitleArea(parts, layout)
        ? undefined
        : deckLook(parts, slideList().at(-1)?.part, slideSize);
      for (const plan of operation.slides) {
        let number = 1;
        while (parts[`ppt/slides/slide${number}.xml`]) number += 1;
        const part = `ppt/slides/slide${number}.xml`;
        parts[`ppt/slides/_rels/slide${number}.xml.rels`] = strToU8(
          `${XML_HEADER}<Relationships xmlns="${NS.packageRelationships}"><Relationship Id="rId1" Type="${NS.officeRelationships}/slideLayout" Target="../slideLayouts/${layout}"/></Relationships>`,
        );
        const relationship = plan.image
          ? addImagePart(parts, part, plan.image)
          : undefined;
        parts[part] = strToU8(slideXml(plan, slideSize, relationship, look));
        addOverride(
          parts,
          `/${part}`,
          "application/vnd.openxmlformats-officedocument.presentationml.slide+xml",
        );
        const rels = readXml(parts, relsName);
        const id = addRelationship(
          rels,
          `${NS.officeRelationships}/slide`,
          `slides/slide${number}.xml`,
        );
        writeXml(parts, relsName, rels);
        let list = descendants(presentation, P, "sldIdLst")[0];
        if (!list) {
          list = presentation.createElementNS(P, "p:sldIdLst");
          const master = descendants(presentation, P, "sldMasterIdLst")[0];
          presentation.documentElement!.insertBefore(
            list,
            master?.nextSibling ?? null,
          );
        }
        const ids = descendants(presentation, P, "sldId").map((element) =>
          Number(element.getAttribute("id") ?? 0),
        );
        const element = presentation.createElementNS(P, "p:sldId");
        element.setAttribute("id", String(Math.max(255, ...ids) + 1));
        element.setAttributeNS(NS.officeRelationships, "r:id", id);
        list.appendChild(element);
      }
      changes.push(
        `Added ${operation.slides.length} slide${operation.slides.length === 1 ? "" : "s"} at the end.`,
      );
    }
  }
  writeXml(parts, "ppt/presentation.xml", presentation);
}

/** The deck's own "Title and Content" layout, or its first layout. */
function contentLayout(parts: Record<string, Uint8Array>): string {
  const layouts = Object.keys(parts)
    .filter((name) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/u.test(name))
    .sort(
      (left, right) =>
        Number(/(\d+)\.xml$/u.exec(left)![1]) -
        Number(/(\d+)\.xml$/u.exec(right)![1]),
    );
  if (layouts.length === 0)
    throw new DocumentPlanError("That deck has no slide layouts.");
  const preferred =
    layouts.find((name) => /type="obj"/u.test(strFromU8(parts[name]!))) ??
    layouts[0]!;
  return preferred.slice("ppt/slideLayouts/".length);
}

/** Whether new slides can inherit where a title goes from the deck itself. */
function hasTitleArea(
  parts: Record<string, Uint8Array>,
  layout: string,
): boolean {
  const title = /<p:ph\b[^>]*type="title"/u;
  const own = `ppt/slideLayouts/${layout}`;
  const master = [
    ...relationshipTargets(
      parts,
      `ppt/slideLayouts/_rels/${layout}.rels`,
      "ppt/slideLayouts",
    ).values(),
  ].find((name) => /slideMaster\d+\.xml$/u.test(name));
  return [own, master].some(
    (name) => name && parts[name] && title.test(strFromU8(parts[name])),
  );
}

interface DeckLookV1 {
  /** The background, as it is written in the slide it came from. */
  readonly background: string;
  /** The coloured strip or title line, if the deck has one. */
  readonly strip: string;
  /** The text colour and typeface. */
  readonly text: string;
}

/**
 * How a deck without title areas looks. Decks Teyrin makes place every box
 * themselves, so a slide added later has to be given the same places and look
 * or its title has no size at all.
 */
function deckLook(
  parts: Record<string, Uint8Array>,
  part: string | undefined,
  slide: { readonly width: number },
): DeckLookV1 {
  const xml = part && parts[part] ? strFromU8(parts[part]) : "";
  const strip =
    (xml.match(/<p:sp>.*?<\/p:sp>/gsu) ?? []).find((shape) => {
      const at =
        /<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/u.exec(
          shape,
        );
      if (!at || shape.includes("r:embed") || /<a:t>/u.test(shape))
        return false;
      const [left, top, width, height] = at.slice(1).map(Number) as [
        number,
        number,
        number,
        number,
      ];
      // A strip across the top, or the short line under a title.
      return left === 0 && top === 0
        ? width > slide.width * 0.98 && height < 200_000
        : top < slide.width * 0.11 &&
            top > slide.width * 0.08 &&
            width < slide.width * 0.1 &&
            height < 60_000;
    }) ?? "";
  const run = /<a:rPr\b[^>]*>(.*?)<\/a:rPr>/su.exec(xml)?.[1] ?? "";
  const background = /<p:bg>.*?<\/p:bg>/su.exec(xml)?.[0] ?? "";
  return {
    background: background.includes("r:embed") ? "" : background,
    strip: strip.replace(/(<p:cNvPr id=")\d+/u, "$16"),
    text:
      (/<a:solidFill>.*?<\/a:solidFill>/su.exec(run)?.[0] ?? "") +
      (/<a:latin\b[^>]*\/>/u.exec(run)?.[0] ?? ""),
  };
}

function slideXml(
  plan: SlidePlanV1,
  slide: { readonly height: number; readonly width: number },
  picture?: string,
  look?: DeckLookV1,
): string {
  const paragraphs = (
    lines: readonly string[],
    bullet: boolean,
    title = false,
  ) =>
    lines
      .map(
        (line) =>
          `<a:p>${bullet ? "" : `<a:pPr marL="0" indent="0"${look ? ' algn="l"' : ""}><a:buNone/></a:pPr>`}${inlinePieces(
            line,
          )
            .map(
              (piece) =>
                `<a:r><a:rPr dirty="0"${look ? ` sz="${title ? 3200 : 2200}"` : ""}${piece.bold || (look && title) ? ' b="1"' : ""}${piece.italic ? ' i="1"' : ""}${look?.text ? `>${look.text}</a:rPr>` : "/>"}<a:t>${escapeXml(piece.text)}</a:t></a:r>`,
            )
            .join("")}</a:p>`,
      )
      .join("");
  const shape = (
    id: number,
    name: string,
    placeholder: string,
    body: string,
    frame = "",
  ) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr>${frame ? `<p:spPr>${frame}</p:spPr>` : "<p:spPr/>"}<p:txBody><a:bodyPr><a:normAutofit/></a:bodyPr><a:lstStyle/>${body}</p:txBody></p:sp>`;
  const content = plan.bullets?.length
    ? paragraphs(plan.bullets, true)
    : plan.body
      ? paragraphs(plan.body.split("\n"), false)
      : "";
  const table = plan.table ? tableFrame(plan.table) : "";
  // A picture takes the right half beside text, or the whole space alone.
  const margin = Math.round(slide.width * 0.05);
  const top = Math.round(slide.height * (look ? 0.23 : 0.25));
  const room = {
    height: Math.round(slide.height * 0.65),
    width:
      content && plan.image
        ? Math.round((slide.width - margin * 3) / 2)
        : slide.width - margin * 2,
  };
  const frame = (x: number, y: number, width: number, height: number) =>
    `<a:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${Math.round(width)}" cy="${Math.round(height)}"/></a:xfrm>`;
  const fitted = plan.image
    ? fitInside(pictureBytes(plan.image), room)
    : undefined;
  const drawn =
    fitted && picture
      ? `<p:pic><p:nvPicPr><p:cNvPr id="5" name="Picture" descr="${escapeXml(plan.image?.caption ?? "")}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
        `<p:blipFill><a:blip r:embed="${picture}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${frame(
          slide.width - margin - room.width + (room.width - fitted.width) / 2,
          top + (room.height - fitted.height) / 2,
          fitted.width,
          fitted.height,
        )}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
      : "";
  return (
    `${XML_HEADER}<p:sld xmlns:a="${NS.a}" xmlns:r="${NS.officeRelationships}" xmlns:p="${P}"><p:cSld>${look?.background ?? ""}<p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
    (look?.strip ?? "") +
    shape(
      2,
      "Title",
      '<p:ph type="title"/>',
      paragraphs([plan.title], false, true),
      look
        ? frame(
            margin,
            slide.height * 0.047,
            slide.width - margin * 2,
            slide.height * 0.12,
          )
        : "",
    ) +
    (content
      ? shape(
          3,
          "Content",
          '<p:ph idx="1"/>',
          content,
          drawn || look ? frame(margin, top, room.width, room.height) : "",
        )
      : "") +
    table +
    drawn +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
  );
}

function tableFrame(table: {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}): string {
  const width = 10_972_800;
  const columnWidth = Math.floor(width / table.columns.length);
  const cell = (text: string, header: boolean) =>
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1400"${header ? ' b="1"' : ""}/><a:t>${escapeXml(text)}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`;
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Table"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="609600" y="1600200"/><a:ext cx="${width}" cy="${370_840 * (table.rows.length + 1)}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/>` +
    `<a:tblGrid>${table.columns.map(() => `<a:gridCol w="${columnWidth}"/>`).join("")}</a:tblGrid>` +
    `<a:tr h="370840">${table.columns.map((column) => cell(column, true)).join("")}</a:tr>` +
    table.rows
      .map(
        (row) =>
          `<a:tr h="370840">${row.map((value) => cell(value, false)).join("")}</a:tr>`,
      )
      .join("") +
    `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  );
}
