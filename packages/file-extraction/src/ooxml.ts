import {
  DOMParser,
  type Document as XmlDocument,
  type Element as XmlElement,
  type Node as XmlNode,
} from "@xmldom/xmldom";
import { strFromU8, unzipSync, type Unzipped } from "fflate";

import type { ExtractedUnit } from "./types.js";

/*
 * Text and structure from Office Open XML containers (DOCX, PPTX, XLSX).
 * Archives are size-bounded before unzipping, DOCTYPE/ENTITY declarations are
 * stripped before DOM parsing, and DOMParser runs with a non-throwing silent
 * error handler so malformed XML never crashes the process or fetches entities.
 */

const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

const REL_NS_TRANSITIONAL =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL_NS_STRICT = "http://purl.oclc.org/ooxml/officeDocument/relationships";

const NODE_TYPE_ELEMENT = 1;
const NODE_TYPE_TEXT = 3;
const NODE_TYPE_CDATA = 4;

const MAX_EXCEL_COL = 16_384; // XFD
const MAX_EXCEL_ROW = 1_048_576;
const MS_PER_DAY = 86_400_000;
const EXCEL_1900_EPOCH_UTC = Date.UTC(1899, 11, 30); // Accounts for Excel's 1900-02-29 leap bug
const EXCEL_1900_PRE_BUG_EPOCH_UTC = Date.UTC(1899, 11, 31);
const EXCEL_1904_EPOCH_UTC = Date.UTC(1904, 0, 1);

export function openContainer(bytes: Uint8Array): Unzipped {
  let total = 0;
  return unzipSync(bytes, {
    filter: (file) => {
      if (file.originalSize > MAX_ENTRY_BYTES) {
        throw new TypeError("An entry in this Office file is too large.");
      }
      total += file.originalSize;
      if (total > MAX_TOTAL_BYTES) {
        throw new TypeError("This Office file expands to too much data.");
      }
      return file.name.endsWith(".xml") || file.name.endsWith(".rels");
    },
  });
}

function entry(container: Unzipped, path: string): string | undefined {
  const data = container[path];
  return data ? strFromU8(data) : undefined;
}

export function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/giu,
    (_match, code: string) => {
      const lower = code.toLowerCase();
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      if (lower === "apos") return "'";
      const point = lower.startsWith("#x")
        ? Number.parseInt(lower.slice(2), 16)
        : Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(point) && point <= 0x10ffff
        ? String.fromCodePoint(point)
        : "";
    },
  );
}

/**
 * Strips any DOCTYPE / ENTITY block before DOM parsing so untrusted OOXML can
 * never trigger DTD processing or entity-expansion tricks.
 */
function stripDoctype(xml: string): string {
  if (!xml.includes("<!DOCTYPE") && !xml.includes("<!doctype")) return xml;
  return xml.replace(/<!DOCTYPE[^[>]*(?:\[[\s\S]*?\])?[^>]*>/giu, "");
}

function parseXml(xml: string | undefined): XmlDocument | undefined {
  if (!xml) return undefined;
  const cleaned = stripDoctype(xml);
  try {
    const parser = new DOMParser({
      locator: false,
      onError: () => {
        // Non-throwing silent error handler: malformed XML never crashes.
      },
    });
    return parser.parseFromString(cleaned, "text/xml");
  } catch {
    return undefined;
  }
}

function isElement(node: XmlNode | null | undefined): node is XmlElement {
  return Boolean(node && node.nodeType === NODE_TYPE_ELEMENT);
}

function localNameOf(element: XmlElement): string {
  if (element.localName) return element.localName;
  const name = element.nodeName;
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function childElements(
  parent: XmlNode | null | undefined,
  localName?: string,
): XmlElement[] {
  const result: XmlElement[] = [];
  if (!parent) return result;
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (!isElement(node)) continue;
    if (localName === undefined || localNameOf(node) === localName) {
      result.push(node);
    }
  }
  return result;
}

function firstChildElement(
  parent: XmlNode | null | undefined,
  localName: string,
): XmlElement | undefined {
  if (!parent) return undefined;
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (isElement(node) && localNameOf(node) === localName) return node;
  }
  return undefined;
}

function descendantElements(
  root: XmlNode | null | undefined,
  localName: string,
): XmlElement[] {
  const result: XmlElement[] = [];
  if (!root) return result;
  const walk = (node: XmlNode) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (!isElement(child)) continue;
      if (localNameOf(child) === localName) result.push(child);
      walk(child);
    }
  };
  walk(root);
  return result;
}

function getAttr(element: XmlElement, name: string): string | undefined {
  if (element.hasAttribute(name)) {
    return element.getAttribute(name) ?? undefined;
  }
  return undefined;
}

/** Reads an OOXML relationship id (`r:id` or relationships-namespace `id`). */
function getRelId(element: XmlElement): string | undefined {
  const direct = getAttr(element, "r:id");
  if (direct !== undefined) return direct;
  const transitional = element.getAttributeNS(REL_NS_TRANSITIONAL, "id");
  if (transitional) return transitional;
  const strict = element.getAttributeNS(REL_NS_STRICT, "id");
  if (strict) return strict;
  if (element.attributes) {
    for (let i = 0; i < element.attributes.length; i++) {
      const attr = element.attributes.item(i);
      if (!attr) continue;
      if (
        attr.localName === "id" &&
        attr.prefix &&
        (attr.prefix === "r" ||
          (attr.namespaceURI?.includes("relationships") ?? false))
      ) {
        return attr.value;
      }
    }
  }
  return undefined;
}

/** Reads a WordprocessingML `w:val` (or unprefixed `val`) attribute. */
function getWordVal(element: XmlElement): string | undefined {
  const direct = getAttr(element, "w:val") ?? getAttr(element, "val");
  if (direct !== undefined) return direct;
  if (element.attributes) {
    for (let i = 0; i < element.attributes.length; i++) {
      const attr = element.attributes.item(i);
      if (attr && attr.localName === "val") return attr.value;
    }
  }
  return undefined;
}

function textOf(node: XmlNode): string {
  let out = "";
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (
      child.nodeType === NODE_TYPE_TEXT ||
      child.nodeType === NODE_TYPE_CDATA
    ) {
      out += child.nodeValue ?? "";
    } else if (isElement(child)) {
      out += textOf(child);
    }
  }
  return out;
}

/** Relationship id to target path, resolved against the part's folder. */
function relationships(
  container: Unzipped,
  relsPath: string,
  baseFolder: string,
): Map<string, string> {
  const map = new Map<string, string>();
  const doc = parseXml(entry(container, relsPath));
  if (!doc) return map;
  for (const rel of descendantElements(doc, "Relationship")) {
    if (getAttr(rel, "TargetMode") === "External") continue;
    const id = getAttr(rel, "Id");
    const target = getAttr(rel, "Target");
    if (id && target) map.set(id, resolvePath(baseFolder, target));
  }
  return map;
}

function resolvePath(baseFolder: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = baseFolder ? baseFolder.split("/") : [];
  for (const segment of target.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== "." && segment !== "") parts.push(segment);
  }
  return parts.join("/");
}

/** Paragraph text from runs: `t`, `tab`, `br`, `cr` in document order, skipping mc:Fallback when mc:Choice exists. */
function runText(element: XmlElement): string {
  let text = "";
  const walk = (node: XmlNode) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (!isElement(child)) continue;
      const name = localNameOf(child);
      if (name === "AlternateContent") {
        const choice = firstChildElement(child, "Choice");
        if (choice) {
          walk(choice);
          continue;
        }
      }
      if (name === "t") {
        text += textOf(child);
      } else if (name === "tab") {
        text += "\t";
      } else if (name === "br" || name === "cr") {
        text += "\n";
      } else {
        walk(child);
      }
    }
  };
  walk(element);
  return text;
}

export function extractDocx(container: Unzipped): ExtractedUnit[] {
  const xml = entry(container, "word/document.xml");
  if (!xml) throw new TypeError("This Word file has no document part.");
  const doc = parseXml(xml);
  if (!doc?.documentElement) return [];
  const body =
    firstChildElement(doc.documentElement, "body") ?? doc.documentElement;
  const sections: { heading: string; lines: string[] }[] = [
    { heading: "Start", lines: [] },
  ];
  const tableSummaries: string[] = [];
  const highlightedNotes: string[] = [];
  let tableCount = 0;

  const inspectParagraphHighlights = (p: XmlElement): void => {
    const colors = new Set<string>();
    for (const hl of descendantElements(p, "highlight")) {
      const val = getWordVal(hl);
      if (val && val !== "none") colors.add(val);
    }
    if (colors.size === 0) return;
    const text = runText(p).replace(/\s+/gu, " ").trim();
    if (!text) return;
    highlightedNotes.push(`[${[...colors].join(", ")}] ${text.slice(0, 120)}`);
  };

  const handleBlock = (block: XmlElement): void => {
    const name = localNameOf(block);
    if (name === "sdt") {
      const content = firstChildElement(block, "sdtContent");
      if (content) {
        for (const inner of childElements(content)) handleBlock(inner);
      }
      return;
    }
    if (name === "tbl") {
      tableCount += 1;
      const rows: string[] = [];
      let maxCols = 0;
      const trs = childElements(block, "tr");
      for (const row of trs) {
        const tcs = childElements(row, "tc");
        maxCols = Math.max(maxCols, tcs.length);
        const cells = tcs.map((cell) => {
          const paragraphs = childElements(cell, "p");
          for (const p of paragraphs) inspectParagraphHighlights(p);
          const raw =
            paragraphs.length > 0
              ? paragraphs.map((p) => runText(p)).join(" ")
              : runText(cell);
          return raw.replace(/\s+/gu, " ").trim();
        });
        if (cells.some(Boolean)) rows.push(cells.join(" | "));
      }
      const preview = rows[0] ? ` — "${rows[0].slice(0, 80)}"` : "";
      tableSummaries.push(
        `Table ${tableCount}: ${trs.length} row${trs.length === 1 ? "" : "s"} x ${maxCols} col${maxCols === 1 ? "" : "s"}${preview}`,
      );
      if (rows.length) sections.at(-1)!.lines.push(rows.join("\n"));
      return;
    }
    if (name !== "p") return;
    inspectParagraphHighlights(block);
    const text = runText(block).trim();
    if (!text) return;
    const pPr = firstChildElement(block, "pPr");
    const pStyle = firstChildElement(pPr, "pStyle");
    const style = pStyle ? (getWordVal(pStyle) ?? "") : "";
    if (/^(?:Heading\s*\d+|Title)$/iu.test(style)) {
      sections.push({ heading: text.slice(0, 120), lines: [text] });
    } else {
      sections.at(-1)!.lines.push(text);
    }
  };

  for (const block of childElements(body)) {
    handleBlock(block);
  }

  const units = sections
    .filter((section) => section.lines.length > 0)
    .map((section, index) => ({
      index: index + 1,
      kind: "section" as const,
      label: section.heading === "Start" ? "Opening" : section.heading,
      text: section.lines.join("\n\n"),
    }));

  const structureLines = [
    ...tableSummaries,
    ...wordPicturesSummary(doc),
    ...(highlightedNotes.length
      ? [
          `Highlighted paragraphs (${highlightedNotes.length}): ${highlightedNotes.slice(0, 30).join(" | ")}`,
        ]
      : []),
  ];

  for (const [label, lines] of [
    ["Headers & footers", wordHeadersAndFooters(container)],
    ["Diagrams & SmartArt", wordDiagrams(container)],
    ["Document structure", structureLines],
    ["Comments", wordComments(container, doc)],
    ["Tracked changes", wordChanges(doc)],
    ["Form fields", wordFormFields(doc)],
  ] as const)
    if (lines.length)
      units.push({
        index: units.length + 1,
        kind: "section" as const,
        label,
        text: lines.join("\n"),
      });
  return units;
}

/** Counts body `<a:blip>` pictures in document order (matching edit.ts picture numbering). */
function wordPicturesSummary(doc: XmlDocument): string[] {
  const blips = descendantElements(doc, "blip");
  if (blips.length === 0) return [];
  return blips.slice(0, 200).map((blip, index) => {
    let label = "";
    let node: XmlNode | null = blip.parentNode;
    for (let depth = 0; node && depth < 6; depth += 1) {
      if (isElement(node)) {
        const docPr =
          firstChildElement(node, "docPr") ??
          descendantElements(node, "docPr")[0];
        if (docPr) {
          const descr = getAttr(docPr, "descr")?.trim();
          const name = getAttr(docPr, "name")?.trim();
          label = descr || name || "";
          if (label) break;
        }
        const cNvPr = descendantElements(node, "cNvPr")[0];
        if (cNvPr) {
          const descr = getAttr(cNvPr, "descr")?.trim();
          const name = getAttr(cNvPr, "name")?.trim();
          label = descr || name || "";
          if (label) break;
        }
      }
      node = node.parentNode;
    }
    return `Picture ${index + 1}${label ? `: ${label.slice(0, 100)}` : ""}`;
  });
}

/** Extracts text and picture counts from Word headers and footers in sorted order. */
function wordHeadersAndFooters(container: Unzipped): string[] {
  const partNames = Object.keys(container)
    .filter((name) => /^word\/(?:header|footer)\d*\.xml$/u.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const lines: string[] = [];
  for (const partName of partNames) {
    const parsed = parseXml(entry(container, partName));
    if (!parsed?.documentElement) continue;
    const isHeader = partName.includes("header");
    const file = partName.slice("word/".length);
    const texts = descendantElements(parsed, "p")
      .map((p) => runText(p).replace(/\s+/gu, " ").trim())
      .filter(Boolean);
    const picCount = descendantElements(parsed, "blip").length;
    if (texts.length === 0 && picCount === 0) continue;
    const picNote =
      picCount > 0 ? ` [${picCount} picture${picCount === 1 ? "" : "s"}]` : "";
    lines.push(
      `${isHeader ? "Header" : "Footer"} (${file}): ${texts.join(" | ")}${picNote}`.trim(),
    );
  }
  return lines;
}

/** Extracts labels from SmartArt / DrawingML diagram data parts in sorted order. */
function wordDiagrams(container: Unzipped): string[] {
  const partNames = Object.keys(container)
    .filter((name) => /^word\/diagrams\/data\d*\.xml$/u.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const lines: string[] = [];
  partNames.forEach((partName, idx) => {
    const parsed = parseXml(entry(container, partName));
    if (!parsed?.documentElement) return;
    const texts: string[] = [];
    for (const node of descendantElements(parsed, "t")) {
      const val = textOf(node).replace(/\s+/gu, " ").trim();
      if (val && !texts.includes(val)) texts.push(val);
    }
    if (texts.length > 0) {
      lines.push(`Diagram ${idx + 1}: ${texts.slice(0, 120).join(" | ")}`);
    }
  });
  return lines;
}

const MAX_NOTES = 2_000;
const wordValue = (element: XmlElement, name: string) =>
  element.getAttribute(`w:${name}`) ?? getAttr(element, name) ?? "";
const signed = (mark: XmlElement) =>
  [wordValue(mark, "author") || "Unknown", wordValue(mark, "date").slice(0, 10)]
    .filter(Boolean)
    .join(", ");

/** Each comment with its number, who made it and the words it is about. */
function wordComments(container: Unzipped, doc: XmlDocument): string[] {
  const notes = parseXml(entry(container, "word/comments.xml"));
  if (!notes) return [];
  const about = new Map<string, string>();
  const open = new Set<string>();
  const walk = (node: XmlNode) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (!isElement(child)) continue;
      const name = localNameOf(child);
      if (name === "commentRangeStart") open.add(wordValue(child, "id"));
      else if (name === "commentRangeEnd") open.delete(wordValue(child, "id"));
      else if (name === "t" || name === "delText")
        for (const id of open)
          about.set(id, `${about.get(id) ?? ""}${textOf(child)}`.slice(0, 400));
      else walk(child);
    }
  };
  walk(doc);
  const states = new Map<string, XmlElement>();
  const extended = parseXml(entry(container, "word/commentsExtended.xml"));
  for (const state of extended ? descendantElements(extended, "commentEx") : [])
    states.set(state.getAttribute("w15:paraId") ?? "", state);
  const idByKey = new Map<string, string>();
  const comments = descendantElements(notes, "comment").slice(0, MAX_NOTES);
  const keyOf = (comment: XmlElement) =>
    childElements(comment, "p").at(-1)?.getAttribute("w14:paraId") ?? "";
  for (const comment of comments)
    if (keyOf(comment)) idByKey.set(keyOf(comment), wordValue(comment, "id"));
  return comments.map((comment) => {
    const id = wordValue(comment, "id");
    const state = states.get(keyOf(comment));
    const parent = idByKey.get(state?.getAttribute("w15:paraIdParent") ?? "");
    const words = childElements(comment, "p").map(runText).join(" ").trim();
    return `Comment ${id} (${signed(comment)}${state?.getAttribute("w15:done") === "1" ? ", resolved" : ""})${parent ? ` in reply to comment ${parent}` : about.has(id) ? ` on "${about.get(id)!}"` : ""}: ${words}`;
  });
}

/** Changes still waiting to be accepted or rejected. */
function wordChanges(doc: XmlDocument): string[] {
  const lines: string[] = [];
  const walk = (node: XmlNode) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (!isElement(child) || lines.length >= MAX_NOTES) continue;
      const name = localNameOf(child);
      if (["del", "ins", "moveFrom", "moveTo"].includes(name)) {
        const words = descendantElements(
          child,
          name === "del" || name === "moveFrom" ? "delText" : "t",
        )
          .map(textOf)
          .join("");
        if (words)
          lines.push(
            `${signed(child)} ${name === "ins" || name === "moveTo" ? "added" : "deleted"} "${words.slice(0, 600)}"`,
          );
      }
      walk(child);
    }
  };
  walk(doc);
  return lines;
}

/** Named blanks to fill in: content controls and older form fields. */
function wordFormFields(doc: XmlDocument): string[] {
  const lines: string[] = [];
  const line = (
    name: string,
    kind: string,
    value: string,
    choices: string[] = [],
  ) =>
    lines.push(
      `${name} (${kind}${choices.length ? `: ${choices.slice(0, 40).join("; ")}` : ""})${value.trim() ? ` = ${value.trim().slice(0, 300)}` : ""}`,
    );
  for (const control of descendantElements(doc, "sdt")) {
    const about = firstChildElement(control, "sdtPr");
    const content = firstChildElement(control, "sdtContent");
    if (!about || !content) continue;
    const given = (name: string) => {
      const found = firstChildElement(about, name);
      return found ? wordValue(found, "val") : "";
    };
    const name = given("alias") || given("tag");
    if (!name || firstChildElement(about, "docPartObj")) continue;
    const list =
      firstChildElement(about, "dropDownList") ??
      firstChildElement(about, "comboBox");
    line(
      name,
      firstChildElement(about, "checkbox")
        ? "tick box"
        : list
          ? "choice"
          : firstChildElement(about, "date")
            ? "date"
            : "text",
      firstChildElement(about, "showingPlcHdr") ? "" : runText(content),
      list
        ? childElements(list, "listItem").map(
            (item) =>
              wordValue(item, "displayText") || wordValue(item, "value"),
          )
        : [],
    );
  }
  for (const data of descendantElements(doc, "ffData")) {
    const named = firstChildElement(data, "name");
    const name = named ? wordValue(named, "val") : "";
    if (!name) continue;
    const list = firstChildElement(data, "ddList");
    line(
      name,
      firstChildElement(data, "checkBox")
        ? "tick box"
        : list
          ? "choice"
          : "text",
      "",
      list
        ? childElements(list, "listEntry").map((item) => wordValue(item, "val"))
        : [],
    );
  }
  return lines.slice(0, MAX_NOTES);
}

export function extractPptx(container: Unzipped): ExtractedUnit[] {
  const presentationXml = entry(container, "ppt/presentation.xml");
  if (!presentationXml) {
    throw new TypeError("This PowerPoint file has no presentation part.");
  }
  const presentation = parseXml(presentationXml);
  if (!presentation) return [];
  const rels = relationships(
    container,
    "ppt/_rels/presentation.xml.rels",
    "ppt",
  );
  const slidePaths = descendantElements(presentation, "sldId")
    .map((sldId) => rels.get(getRelId(sldId) ?? ""))
    .filter((path): path is string => Boolean(path));

  const paragraphsFrom = (xml: string | undefined): string[] => {
    const doc = parseXml(xml);
    if (!doc) return [];
    return descendantElements(doc, "p")
      .map((p) => runText(p).trim())
      .filter(Boolean);
  };

  return slidePaths.map((path, index) => {
    const slideXml = entry(container, path);
    const slash = path.lastIndexOf("/");
    const folder = slash >= 0 ? path.slice(0, slash) : "";
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    const slideRels = relationships(
      container,
      folder ? `${folder}/_rels/${name}.rels` : `_rels/${name}.rels`,
      folder,
    );
    const notesPath = [...slideRels.values()].find((target) =>
      target.includes("notesSlides/"),
    );
    const lines = paragraphsFrom(slideXml);
    const notes = notesPath
      ? paragraphsFrom(entry(container, notesPath)).filter(
          // The notes page repeats the slide number as a placeholder.
          (line) => !/^\d+$/u.test(line),
        )
      : [];
    return {
      index: index + 1,
      kind: "slide" as const,
      label: `Slide ${index + 1}`,
      text: [
        ...lines,
        ...(notes.length ? ["", `Speaker notes: ${notes.join(" ")}`] : []),
      ].join("\n"),
    };
  });
}

// ---------------------------------------------------------------------------
// Excel styles (dates/times) & shared formulas

export interface ExcelStyleInfo {
  /** Custom formatCode strings keyed by numFmtId from `<numFmts>`. */
  readonly customNumFmts: ReadonlyMap<number, string>;
  /** For each 0-based `<cellXfs>/<xf>` index, its `numFmtId`. */
  readonly cellXfNumFmtIds: readonly number[];
}

function parseExcelStyles(xml: string | undefined): ExcelStyleInfo {
  const customNumFmts = new Map<number, string>();
  const cellXfNumFmtIds: number[] = [];
  const doc = parseXml(xml);
  if (!doc?.documentElement) return { cellXfNumFmtIds, customNumFmts };

  const numFmtsEl = firstChildElement(doc.documentElement, "numFmts");
  for (const numFmt of childElements(numFmtsEl, "numFmt")) {
    const idRaw = getAttr(numFmt, "numFmtId");
    const code = getAttr(numFmt, "formatCode");
    if (idRaw !== undefined && code !== undefined) {
      const id = Number.parseInt(idRaw, 10);
      if (Number.isFinite(id)) customNumFmts.set(id, code);
    }
  }

  const cellXfsEl = firstChildElement(doc.documentElement, "cellXfs");
  for (const xf of childElements(cellXfsEl, "xf")) {
    const idRaw = getAttr(xf, "numFmtId");
    const id = idRaw !== undefined ? Number.parseInt(idRaw, 10) : 0;
    cellXfNumFmtIds.push(Number.isFinite(id) ? id : 0);
  }

  return { cellXfNumFmtIds, customNumFmts };
}

type DateFormatKind = "none" | "date" | "time";

/**
 * Strips quoted string literals, backslash escapes, spacing fillers, and
 * `[Color]`/`[$-locale]` bracket tags from an Excel `formatCode` so only
 * meaningful format tokens remain. Preserves elapsed time brackets `[h]`/`[m]`/`[s]`.
 */
function stripFormatLiterals(formatCode: string): string {
  // Only inspect the positive section before any ';' section separator? No,
  // date formats usually have one section; checking all sections after cleanup is safe.
  let out = "";
  let inQuotes = false;
  for (let i = 0; i < formatCode.length; i++) {
    const ch = formatCode[i]!;
    if (inQuotes) {
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === "\\" || ch === "_" || ch === "*") {
      i += 1; // Skip the escaped/padding/repeat character.
      continue;
    }
    if (ch === "[") {
      const close = formatCode.indexOf("]", i + 1);
      if (close > i) {
        const bracketed = formatCode.slice(i + 1, close);
        // Preserve elapsed time tokens like [h], [hh], [m], [mm], [s], [ss].
        if (/^(?:h+|m+|s+)$/iu.test(bracketed)) {
          out += `[${bracketed}]`;
        }
        i = close;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Classifies an Excel `numFmtId` + optional custom `formatCode` as a date,
 * time-only, or non-date numeric format.
 */
export function classifyExcelDateFormat(
  numFmtId: number,
  customNumFmts: ReadonlyMap<number, string>,
): DateFormatKind {
  // Built-in Excel date/time format IDs: 14..22 and 45..47.
  if (numFmtId >= 14 && numFmtId <= 17) return "date";
  if (numFmtId >= 18 && numFmtId <= 21) return "time";
  if (numFmtId === 22) return "date";
  if (numFmtId >= 45 && numFmtId <= 47) return "time";

  const customCode = customNumFmts.get(numFmtId);
  if (!customCode) return "none";

  const cleaned = stripFormatLiterals(customCode);
  if (/^\s*General\s*$/iu.test(cleaned)) return "none";

  const hasDateToken =
    /(?:yy+|dd+|mmm+|(?:\b[dy]\b(?=[/\-.\s]))|(?:(?<=[/\-.\s])[dy]\b))/iu.test(
      cleaned,
    );
  const hasTimeToken =
    /(?:hh+|ss+|\[(?:h+|m+|s+)\]|am\/pm|a\/p|(?:\bh\b(?=:))|(?:(?<=:)[ms]\b))/iu.test(
      cleaned,
    );
  const hasMonthMinuteToken = /mm+/iu.test(cleaned);

  if (hasDateToken) return "date";
  if (hasTimeToken) return "time";
  if (hasMonthMinuteToken) return "date";
  return "none";
}

export function isExcelDateFormat(
  numFmtId: number,
  customNumFmts: ReadonlyMap<number, string> = new Map(),
): boolean {
  return classifyExcelDateFormat(numFmtId, customNumFmts) !== "none";
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Formats an Excel serial date/time number as `YYYY-MM-DD`, `YYYY-MM-DD HH:MM`
 * (when a non-zero fractional time component is present), or `HH:MM` for
 * time-only values in `[0, 1)`.
 */
export function formatExcelDateSerial(
  serial: number,
  date1904: boolean,
  kind: DateFormatKind = "date",
): string | undefined {
  if (!Number.isFinite(serial) || serial < 0) return undefined;

  let wholeDays = Math.floor(serial);
  const fraction = serial - wholeDays;
  let totalMinutes = Math.round(fraction * 1440);
  if (totalMinutes >= 1440) {
    wholeDays += 1;
    totalMinutes = 0;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const timePart = `${pad2(hours)}:${pad2(minutes)}`;

  // Pure time-of-day serial (e.g. 0.5 -> 12:00) on a time-only format.
  if (wholeDays === 0 && kind === "time") {
    return timePart;
  }

  // Excel's synthetic 1900-02-29 leap-year bug (serial 60 in 1900 date system).
  if (!date1904 && wholeDays === 60) {
    return totalMinutes > 0 ? `1900-02-29 ${timePart}` : "1900-02-29";
  }

  let utcMs: number;
  if (date1904) {
    utcMs = EXCEL_1904_EPOCH_UTC + wholeDays * MS_PER_DAY;
  } else if (wholeDays < 60) {
    utcMs = EXCEL_1900_PRE_BUG_EPOCH_UTC + wholeDays * MS_PER_DAY;
  } else {
    utcMs = EXCEL_1900_EPOCH_UTC + wholeDays * MS_PER_DAY;
  }

  const date = new Date(utcMs);
  if (!Number.isFinite(date.getTime())) return undefined;
  const datePart = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  return totalMinutes > 0 ? `${datePart} ${timePart}` : datePart;
}

function colLettersToIndex(letters: string): number {
  let index = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    index = index * 26 + (upper.charCodeAt(i) - 64);
  }
  return index;
}

function colIndexToLetters(index: number): string {
  let n = index;
  let result = "";
  while (n > 0) {
    const remainder = (n - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function parseCellCoord(
  ref: string,
): { readonly col: number; readonly row: number } | undefined {
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})$/u.exec(ref.trim());
  if (!match) return undefined;
  const col = colLettersToIndex(match[1]!);
  const row = Number.parseInt(match[2]!, 10);
  if (col < 1 || col > MAX_EXCEL_COL || row < 1 || row > MAX_EXCEL_ROW) {
    return undefined;
  }
  return { col, row };
}

/**
 * Translates relative A1 cell references in a shared Excel formula by
 * `(dCol, dRow)`, preserving `$` absolute locks, string literals, sheet
 * prefixes, function names, and error literals.
 */
export function translateSharedFormula(
  formula: string,
  dCol: number,
  dRow: number,
): string {
  if (dCol === 0 && dRow === 0) return formula;

  // Tokenize in order of precedence so strings, sheet prefixes, and errors are
  // never mistaken for cell references.
  const tokenPattern =
    /"(?:""|[^"])*"|'(?:''|[^'])*'!|[A-Za-z_][A-Za-z0-9_.]*!|#[A-Z0-9/]+[?!]?|(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]{0,6})/gu;

  let out = "";
  let lastIndex = 0;
  for (const match of formula.matchAll(tokenPattern)) {
    const start = match.index!;
    const full = match[0];
    out += formula.slice(lastIndex, start);

    const colLetters = match[2];
    const rowDigits = match[4];
    if (colLetters === undefined || rowDigits === undefined) {
      // Quoted string, sheet prefix, or error literal: emit verbatim.
      out += full;
      lastIndex = start + full.length;
      continue;
    }

    const prevChar = start > 0 ? formula[start - 1]! : "";
    const nextChar = formula[start + full.length] ?? "";
    const invalidBoundary =
      /[A-Za-z0-9_.]/u.test(prevChar) || /[A-Za-z0-9_(]/u.test(nextChar);

    if (invalidBoundary) {
      out += full;
      lastIndex = start + full.length;
      continue;
    }

    const col = colLettersToIndex(colLetters);
    const row = Number.parseInt(rowDigits, 10);
    if (col < 1 || col > MAX_EXCEL_COL || row < 1 || row > MAX_EXCEL_ROW) {
      out += full;
      lastIndex = start + full.length;
      continue;
    }

    const colLock = match[1]!;
    const rowLock = match[3]!;
    const nextCol = colLock === "$" ? col : col + dCol;
    const nextRow = rowLock === "$" ? row : row + dRow;
    if (
      nextCol < 1 ||
      nextCol > MAX_EXCEL_COL ||
      nextRow < 1 ||
      nextRow > MAX_EXCEL_ROW
    ) {
      out += "#REF!";
    } else {
      out += `${colLock}${colIndexToLetters(nextCol)}${rowLock}${nextRow}`;
    }
    lastIndex = start + full.length;
  }
  out += formula.slice(lastIndex);
  return out;
}

interface SharedFormulaMaster {
  readonly formula: string;
  readonly masterCol: number;
  readonly masterRow: number;
}

export function extractXlsx(container: Unzipped): ExtractedUnit[] {
  const workbookXml = entry(container, "xl/workbook.xml");
  if (!workbookXml) {
    throw new TypeError("This Excel file has no workbook part.");
  }
  const workbook = parseXml(workbookXml);
  if (!workbook) return [];

  const workbookPr = descendantElements(workbook, "workbookPr")[0];
  const date1904Attr = workbookPr ? getAttr(workbookPr, "date1904") : undefined;
  const date1904 =
    date1904Attr === "1" || date1904Attr?.toLowerCase() === "true";

  const rels = relationships(container, "xl/_rels/workbook.xml.rels", "xl");
  const shared = sharedStrings(entry(container, "xl/sharedStrings.xml"));
  const styles = parseExcelStyles(entry(container, "xl/styles.xml"));

  const sheets = descendantElements(workbook, "sheet").map((sheet) => ({
    name: getAttr(sheet, "name") ?? "Sheet",
    path: rels.get(getRelId(sheet) ?? ""),
  }));

  return sheets.map((sheet, index) => {
    const sheetDoc = sheet.path ? parseXml(entry(container, sheet.path)) : null;
    const rows: string[] = [];
    const sharedFormulas = new Map<string, SharedFormulaMaster>();

    if (sheetDoc) {
      const sheetData =
        descendantElements(sheetDoc, "sheetData")[0] ?? sheetDoc;
      let fallbackRow = 0;
      for (const rowEl of childElements(sheetData, "row")) {
        const rowAttr = getAttr(rowEl, "r");
        const rowNum =
          rowAttr !== undefined
            ? Number.parseInt(rowAttr, 10)
            : fallbackRow + 1;
        fallbackRow = Number.isFinite(rowNum) ? rowNum : fallbackRow + 1;

        const cells: string[] = [];
        let fallbackCol = 0;
        for (const cellEl of childElements(rowEl, "c")) {
          const refAttr = getAttr(cellEl, "r");
          const parsedCoord = refAttr ? parseCellCoord(refAttr) : undefined;
          const colNum = parsedCoord ? parsedCoord.col : fallbackCol + 1;
          const cellRowNum = parsedCoord ? parsedCoord.row : fallbackRow;
          fallbackCol = colNum;
          const reference =
            refAttr ?? `${colIndexToLetters(colNum)}${cellRowNum}`;

          const value = extractCellValue(
            cellEl,
            { col: colNum, row: cellRowNum },
            shared,
            styles,
            date1904,
            sharedFormulas,
          );
          if (value !== undefined) cells.push(`${reference} = ${value}`);
        }
        if (cells.length) rows.push(cells.join("; "));
      }
    }

    return {
      index: index + 1,
      kind: "sheet" as const,
      label: `Sheet ${sheet.name}`,
      text: rows.join("\n"),
    };
  });
}

function sharedStrings(xml: string | undefined): readonly string[] {
  const doc = parseXml(xml);
  if (!doc) return [];
  return descendantElements(doc, "si").map((si) => collectExcelText(si));
}

/** Collects text from `<t>` nodes inside an Excel `<si>` or `<is>`, skipping `<rPh>` phonetic runs. */
function collectExcelText(root: XmlNode): string {
  let out = "";
  const walk = (node: XmlNode) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (!isElement(child)) continue;
      const name = localNameOf(child);
      if (name === "rPh") continue; // Skip phonetic guide runs.
      if (name === "t") {
        out += textOf(child);
      } else {
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

/** A cell as text: the stored value (formatted if date/time), with its formula when it has one. */
function extractCellValue(
  cellEl: XmlElement,
  coord: { readonly col: number; readonly row: number },
  shared: readonly string[],
  styles: ExcelStyleInfo,
  date1904: boolean,
  sharedFormulas: Map<string, SharedFormulaMaster>,
): string | undefined {
  const type = getAttr(cellEl, "t");
  const styleAttr = getAttr(cellEl, "s");
  const fEl = firstChildElement(cellEl, "f");
  const vEl = firstChildElement(cellEl, "v");
  const isEl = firstChildElement(cellEl, "is");

  let formula: string | undefined;
  if (fEl) {
    const fType = getAttr(fEl, "t");
    const si = getAttr(fEl, "si");
    const body = textOf(fEl).trim();
    if (fType === "shared" && si !== undefined && si !== "") {
      if (body.length > 0) {
        sharedFormulas.set(si, {
          formula: body,
          masterCol: coord.col,
          masterRow: coord.row,
        });
        formula = body;
      } else {
        const master = sharedFormulas.get(si);
        if (master) {
          formula = translateSharedFormula(
            master.formula,
            coord.col - master.masterCol,
            coord.row - master.masterRow,
          );
        }
      }
    } else if (body.length > 0) {
      formula = body;
    }
  }

  const raw = vEl ? textOf(vEl) : undefined;
  let value: string | undefined;
  if (type === "s" && raw !== undefined) {
    value = shared[Number(raw)] ?? "";
  } else if (type === "inlineStr") {
    value = isEl ? collectExcelText(isEl) : collectExcelText(cellEl);
  } else if (type === "b" && raw !== undefined) {
    value = raw === "1" ? "TRUE" : "FALSE";
  } else if (raw !== undefined) {
    // Check for Excel date/time style on numeric cells (type absent or "n").
    if (
      (type === undefined || type === "n") &&
      styleAttr !== undefined &&
      styleAttr !== ""
    ) {
      const styleIndex = Number.parseInt(styleAttr, 10);
      const numFmtId = Number.isFinite(styleIndex)
        ? styles.cellXfNumFmtIds[styleIndex]
        : undefined;
      if (numFmtId !== undefined) {
        const dateKind = classifyExcelDateFormat(
          numFmtId,
          styles.customNumFmts,
        );
        if (dateKind !== "none") {
          const serial = Number(raw);
          const formatted = formatExcelDateSerial(serial, date1904, dateKind);
          if (formatted !== undefined) value = formatted;
        }
      }
    }
    value ??= raw;
  }

  if (value === undefined && formula === undefined) return undefined;
  const shown = value ?? "(not calculated)";
  return formula ? `${shown} (formula =${formula})` : shown;
}

/** What a safety check needs to know about an Office package (M10). */
export interface OfficePackageInspection {
  /** Macros, ActiveX controls or embedded objects are present. */
  readonly activeContent: boolean;
  /** A relationship points outside the file (a link Office may fetch). */
  readonly externalRelationships: boolean;
  readonly partCount: number;
}

// Macros, ActiveX controls and OLE objects. Charts' data workbooks
// (embeddings/*.xlsx) and empty folder entries are ordinary content.
const ACTIVE_CONTENT_PART =
  /(?:^|\/)(?:vbaProject\.bin|vbaData\.xml)$|(?:^|\/)activeX\/[^/]+$|(?:^|\/)embeddings\/[^/]*(?:\.bin|oleObject[^/]*)$/iu;

/**
 * Lists an Office file's parts and reads only its relationship files, so a
 * document Teyrin wrote can be checked in-app, without LibreOffice.
 */
export function inspectOfficePackage(
  bytes: Uint8Array,
): OfficePackageInspection {
  let total = 0;
  let partCount = 0;
  let activeContent = false;
  const container = unzipSync(bytes, {
    filter: (file) => {
      partCount += 1;
      if (file.originalSize > MAX_ENTRY_BYTES) {
        throw new TypeError("An entry in this Office file is too large.");
      }
      total += file.originalSize;
      if (total > MAX_TOTAL_BYTES) {
        throw new TypeError("This Office file expands to too much data.");
      }
      if (ACTIVE_CONTENT_PART.test(file.name)) activeContent = true;
      return file.name.endsWith(".rels");
    },
  });
  if (partCount === 0) {
    throw new TypeError("This is not an Office file.");
  }
  let externalRelationships = false;
  for (const name of Object.keys(container)) {
    const doc = parseXml(entry(container, name));
    if (!doc) continue;
    for (const rel of descendantElements(doc, "Relationship")) {
      if (getAttr(rel, "TargetMode") === "External") {
        externalRelationships = true;
        break;
      }
    }
    if (externalRelationships) break;
  }
  return { activeContent, externalRelationships, partCount };
}
