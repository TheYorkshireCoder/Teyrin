import {
  DOMParser,
  type Element as XmlElement,
  type Node as XmlNode,
} from "@xmldom/xmldom";
import { strFromU8, unzipSync, type Unzipped } from "fflate";

import type { ExtractedUnit, ExtractionResult } from "./types.js";

/*
 * P2 Broaden: Safe, local read-only text extractors for OpenDocument
 * (.odt, .ods, .odp), Rich Text Format (.rtf), EPUB (.epub), iCalendar
 * (.ics), vCard (.vcf), and RFC 5322 email (.eml).
 *
 * Every XML-based format enforces per-entry (64 MB) and total (256 MB)
 * decompression caps and strips DOCTYPE/ENTITY declarations prior to parsing.
 */

const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_REPEATED_COLS = 64;
const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_CDATA = 4;

const READ_ONLY_WARNING_ODF =
  "Read-only OpenDocument import: formatting and macros are omitted; export back via DOCX, XLSX, PPTX, or PDF if edited.";
const READ_ONLY_WARNING_RTF =
  "Read-only RTF import: layout, embedded images, and complex styling are omitted.";
const READ_ONLY_WARNING_EPUB =
  "Read-only EPUB import: styling, embedded media, and interactive navigation are omitted.";
const READ_ONLY_WARNING_ICS =
  "Read-only iCalendar import: events extracted as text; recurrence rules are shown unexpanded.";
const READ_ONLY_WARNING_VCF =
  "Read-only vCard import: contact fields extracted as text; photos and binary blobs are omitted.";
const READ_ONLY_WARNING_EML =
  "Read-only email import: headers and text body extracted; attachments and tracking scripts are omitted.";

function openBoundedArchive(bytes: Uint8Array, label: string): Unzipped {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new TypeError(
      `This file does not look like a valid ${label} archive.`,
    );
  }
  let total = 0;
  return unzipSync(bytes, {
    filter: (file) => {
      if (file.originalSize > MAX_ENTRY_BYTES) {
        throw new TypeError(`An entry inside this ${label} file is too large.`);
      }
      total += file.originalSize;
      if (total > MAX_TOTAL_BYTES) {
        throw new TypeError(
          `This ${label} archive expands beyond safe extraction limits.`,
        );
      }
      const lower = file.name.toLowerCase();
      return (
        lower.endsWith(".xml") ||
        lower.endsWith(".opf") ||
        lower.endsWith(".xhtml") ||
        lower.endsWith(".html") ||
        lower.endsWith(".htm") ||
        lower.endsWith(".ncx") ||
        lower === "mimetype"
      );
    },
  });
}

function parseXmlSafely(rawXml: string) {
  const scrubbed = rawXml
    .replace(/<!DOCTYPE[\s\S]*?(?:\[[\s\S]*?\])?\s*>/giu, "")
    .replace(/<!ENTITY[\s\S]*?>/giu, "");
  return new DOMParser({
    onError: () => {
      // Malformed XML is tolerated defensively by falling back cleanly.
    },
  }).parseFromString(scrubbed, "text/xml");
}

function entryText(container: Unzipped, path: string): string | undefined {
  const direct = container[path];
  if (direct) return strFromU8(direct);
  const lower = path.toLowerCase();
  for (const [key, data] of Object.entries(container)) {
    if (key.toLowerCase() === lower) {
      return strFromU8(data);
    }
  }
  return undefined;
}

function localNameOf(node: XmlNode): string {
  const el = node as Partial<XmlElement>;
  const raw = (el.localName ?? el.nodeName ?? "").toString();
  const colon = raw.indexOf(":");
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

function collectText(node: XmlNode): string {
  if (node.nodeType === NODE_TEXT || node.nodeType === NODE_CDATA) {
    return node.nodeValue ?? "";
  }
  if (node.nodeType !== NODE_ELEMENT) return "";
  const local = localNameOf(node);
  if (local === "tab") return "\t";
  if (local === "line-break" || local === "br") return "\n";
  if (local === "s") {
    const el = node as XmlElement;
    const count = Number.parseInt(
      el.getAttribute("text:c") ?? el.getAttribute("c") ?? "1",
      10,
    );
    return " ".repeat(
      Number.isFinite(count) && count > 0 ? Math.min(count, 16) : 1,
    );
  }
  const parts: string[] = [];
  for (let i = 0; i < node.childNodes.length; i += 1) {
    const child = node.childNodes.item(i);
    if (child) parts.push(collectText(child));
  }
  return parts.join("");
}

function findElementsByLocalName(root: XmlNode, target: string): XmlElement[] {
  const results: XmlElement[] = [];
  const visit = (node: XmlNode) => {
    if (node.nodeType === NODE_ELEMENT && localNameOf(node) === target) {
      results.push(node as XmlElement);
    }
    for (let i = 0; i < node.childNodes.length; i += 1) {
      const child = node.childNodes.item(i);
      if (child) visit(child);
    }
  };
  visit(root);
  return results;
}

function decodeUtf8Strict(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new TypeError(`This ${label} file is not valid UTF-8.`);
  }
}

export function extractOdt(bytes: Uint8Array): ExtractionResult {
  const container = openBoundedArchive(bytes, ".odt");
  const contentXml = entryText(container, "content.xml");
  if (!contentXml) {
    return {
      status: "unsupported",
      summary: "No readable text in this .odt file",
      units: [],
      warnings: [READ_ONLY_WARNING_ODF],
    };
  }
  const doc = parseXmlSafely(contentXml);
  const body =
    findElementsByLocalName(doc, "text")[0] ?? doc.documentElement ?? doc;
  const blocks: string[] = [];
  const walk = (node: XmlNode) => {
    if (node.nodeType !== NODE_ELEMENT) return;
    const local = localNameOf(node);
    if (local === "h" || local === "p") {
      const text = collectText(node).replace(/\s+/gu, " ").trim();
      if (text) blocks.push(text);
      return;
    }
    for (let i = 0; i < node.childNodes.length; i += 1) {
      const child = node.childNodes.item(i);
      if (child) walk(child);
    }
  };
  walk(body);

  const combined = blocks.join("\n\n").trim();
  if (!combined) {
    return {
      status: "unsupported",
      summary: "No readable text in this .odt file",
      units: [],
      warnings: [READ_ONLY_WARNING_ODF],
    };
  }
  return {
    status: "extracted",
    summary: `1 section (${blocks.length} paragraph${blocks.length === 1 ? "" : "s"}, read-only)`,
    units: [{ index: 1, kind: "section", label: "Document", text: combined }],
    warnings: [READ_ONLY_WARNING_ODF],
  };
}

export function extractOds(bytes: Uint8Array): ExtractionResult {
  const container = openBoundedArchive(bytes, ".ods");
  const contentXml = entryText(container, "content.xml");
  if (!contentXml) {
    return {
      status: "unsupported",
      summary: "No readable sheets in this .ods file",
      units: [],
      warnings: [READ_ONLY_WARNING_ODF],
    };
  }
  const doc = parseXmlSafely(contentXml);
  const tables = findElementsByLocalName(doc, "table");
  const units: ExtractedUnit[] = [];

  for (const [idx, table] of tables.entries()) {
    const sheetName =
      table.getAttribute("table:name") ??
      table.getAttribute("name") ??
      `Sheet ${idx + 1}`;
    const rowLines: string[] = [];
    for (let i = 0; i < table.childNodes.length; i += 1) {
      const child = table.childNodes.item(i);
      if (!child || child.nodeType !== NODE_ELEMENT) continue;
      if (localNameOf(child) !== "table-row") continue;
      const cells: string[] = [];
      for (let j = 0; j < child.childNodes.length; j += 1) {
        const cellNode = child.childNodes.item(j);
        if (!cellNode || cellNode.nodeType !== NODE_ELEMENT) continue;
        const cellName = localNameOf(cellNode);
        if (cellName !== "table-cell" && cellName !== "covered-table-cell") {
          continue;
        }
        const cellEl = cellNode as XmlElement;
        const repeatRaw = Number.parseInt(
          cellEl.getAttribute("table:number-columns-repeated") ?? "1",
          10,
        );
        const repeat =
          Number.isFinite(repeatRaw) && repeatRaw > 0
            ? Math.min(repeatRaw, MAX_REPEATED_COLS)
            : 1;
        const value = collectText(cellNode).replace(/\s+/gu, " ").trim();
        if (!value && repeat > 1) continue;
        for (let r = 0; r < repeat; r += 1) {
          cells.push(value);
        }
      }
      while (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
      if (cells.length > 0) rowLines.push(cells.join("\t"));
    }
    const text = rowLines.join("\n").trim();
    if (text) {
      units.push({
        index: units.length + 1,
        kind: "sheet",
        label: `Sheet ${sheetName}`,
        text,
      });
    }
  }

  return units.length > 0
    ? {
        status: "extracted",
        summary: `${units.length} sheet${units.length === 1 ? "" : "s"} (read-only)`,
        units,
        warnings: [READ_ONLY_WARNING_ODF],
      }
    : {
        status: "unsupported",
        summary: "No readable text in this .ods file",
        units: [],
        warnings: [READ_ONLY_WARNING_ODF],
      };
}

export function extractOdp(bytes: Uint8Array): ExtractionResult {
  const container = openBoundedArchive(bytes, ".odp");
  const contentXml = entryText(container, "content.xml");
  if (!contentXml) {
    return {
      status: "unsupported",
      summary: "No readable slides in this .odp file",
      units: [],
      warnings: [READ_ONLY_WARNING_ODF],
    };
  }
  const doc = parseXmlSafely(contentXml);
  const pages = findElementsByLocalName(doc, "page");
  const units: ExtractedUnit[] = [];

  for (const [idx, page] of pages.entries()) {
    const paragraphs = findElementsByLocalName(page, "p")
      .concat(findElementsByLocalName(page, "h"))
      .map((node) => collectText(node).replace(/\s+/gu, " ").trim())
      .filter(Boolean);
    const deduped = Array.from(new Set(paragraphs));
    const text = deduped.join("\n").trim();
    if (text) {
      units.push({
        index: units.length + 1,
        kind: "slide",
        label: `Slide ${idx + 1}`,
        text,
      });
    }
  }

  return units.length > 0
    ? {
        status: "extracted",
        summary: `${units.length} slide${units.length === 1 ? "" : "s"} (read-only)`,
        units,
        warnings: [READ_ONLY_WARNING_ODF],
      }
    : {
        status: "unsupported",
        summary: "No readable text in this .odp file",
        units: [],
        warnings: [READ_ONLY_WARNING_ODF],
      };
}

const SKIPPABLE_RTF_DESTINATIONS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "header",
  "footer",
  "headerl",
  "headerr",
  "headerf",
  "footerl",
  "footerr",
  "footerf",
  "listtable",
  "listoverridetable",
  "revtbl",
  "xmlnstbl",
]);

export function extractRtf(bytes: Uint8Array): ExtractionResult {
  const raw = Buffer.from(bytes).toString("latin1");
  if (!raw.trimStart().startsWith("{\\rtf")) {
    throw new TypeError("This file does not look like a valid .rtf file.");
  }

  const out: string[] = [];
  interface GroupState {
    readonly skip: boolean;
    readonly uc: number;
  }
  const stack: GroupState[] = [{ skip: false, uc: 1 }];
  let skipChars = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const current = stack[stack.length - 1] ?? { skip: false, uc: 1 };
    if (ch === "{") {
      stack.push({ skip: current.skip, uc: current.uc });
      continue;
    }
    if (ch === "}") {
      if (stack.length > 1) stack.pop();
      skipChars = 0;
      continue;
    }
    if (ch === "\r" || ch === "\n") continue;
    if (ch === "\\") {
      const next = raw[i + 1];
      if (!next) break;
      if (next === "*" && i + 1 < raw.length) {
        stack[stack.length - 1] = { ...current, skip: true };
        i += 1;
        continue;
      }
      if (next === "\\" || next === "{" || next === "}") {
        if (!current.skip && skipChars === 0) out.push(next);
        else if (skipChars > 0) skipChars -= 1;
        i += 1;
        continue;
      }
      if (next === "~") {
        if (!current.skip) out.push(" ");
        i += 1;
        continue;
      }
      if (next === "-" || next === "_") {
        if (!current.skip) out.push("-");
        i += 1;
        continue;
      }
      if (next === "'") {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
          if (!current.skip) {
            out.push(String.fromCharCode(Number.parseInt(hex, 16)));
          }
          i += 3;
          continue;
        }
      }
      const match = /^([a-zA-Z]+)(-?\d+)? ?/u.exec(raw.slice(i + 1));
      if (match) {
        const word = match[1]!;
        const param = match[2];
        i += match[0]!.length;
        if (SKIPPABLE_RTF_DESTINATIONS.has(word)) {
          stack[stack.length - 1] = { ...current, skip: true };
          continue;
        }
        if (word === "uc" && param !== undefined) {
          const val = Number.parseInt(param, 10);
          stack[stack.length - 1] = {
            ...current,
            uc: Number.isFinite(val) && val >= 0 ? val : 1,
          };
          continue;
        }
        if (word === "u" && param !== undefined) {
          let code = Number.parseInt(param, 10);
          if (code < 0) code += 65536;
          if (!current.skip && Number.isFinite(code)) {
            out.push(String.fromCodePoint(code));
          }
          skipChars = current.uc;
          continue;
        }
        if (!current.skip) {
          if (word === "par" || word === "line") out.push("\n");
          else if (word === "tab") out.push("\t");
          else if (word === "emdash") out.push("—");
          else if (word === "endash") out.push("–");
          else if (word === "bullet") out.push("•");
        }
        continue;
      }
    }
    if (skipChars > 0) {
      skipChars -= 1;
      continue;
    }
    if (!current.skip) {
      out.push(ch);
    }
  }

  const text = out
    .join("")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  if (!text) {
    return {
      status: "unsupported",
      summary: "No readable text in this .rtf file",
      units: [],
      warnings: [READ_ONLY_WARNING_RTF],
    };
  }
  const paragraphs = text.split(/\n{2,}/u).filter(Boolean).length;
  return {
    status: "extracted",
    summary: `1 section (${paragraphs} paragraph${paragraphs === 1 ? "" : "s"}, read-only)`,
    units: [{ index: 1, kind: "section", label: "RTF Document", text }],
    warnings: [READ_ONLY_WARNING_RTF],
  };
}

function stripXhtmlToText(html: string): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/giu, " ")
    .replace(/<style[\s\S]*?<\/style>/giu, " ")
    .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/tr)[^>]*>/giu, "\n");
  const stripped = withoutScripts.replace(/<[^>]+>/gu, " ");
  return stripped
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#(\d+);/gu, (_, n: string) =>
      String.fromCodePoint(Number.parseInt(n, 10)),
    )
    .replace(/[ \t]*\n[ \t]*/gu, "\n")
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function extractEpub(bytes: Uint8Array): ExtractionResult {
  const container = openBoundedArchive(bytes, ".epub");
  const containerXml = entryText(container, "META-INF/container.xml");
  let opfPath: string | undefined;
  if (containerXml) {
    const containerDoc = parseXmlSafely(containerXml);
    const rootfile = findElementsByLocalName(containerDoc, "rootfile")[0];
    opfPath = rootfile?.getAttribute("full-path") ?? undefined;
  }
  const opfDir =
    opfPath && opfPath.includes("/")
      ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1)
      : "";
  const opfXml = opfPath ? entryText(container, opfPath) : undefined;

  const spinePaths: string[] = [];
  if (opfXml) {
    const opfDoc = parseXmlSafely(opfXml);
    const manifestMap = new Map<string, { href: string; mediaType: string }>();
    for (const item of findElementsByLocalName(opfDoc, "item")) {
      const id = item.getAttribute("id");
      const href = item.getAttribute("href");
      const mediaType = item.getAttribute("media-type") ?? "";
      if (id && href) manifestMap.set(id, { href, mediaType });
    }
    for (const itemref of findElementsByLocalName(opfDoc, "itemref")) {
      const idref = itemref.getAttribute("idref");
      if (!idref) continue;
      const target = manifestMap.get(idref);
      if (!target) continue;
      if (
        target.mediaType.includes("html") ||
        /\.(?:xhtml|html|htm)$/iu.test(target.href)
      ) {
        spinePaths.push(`${opfDir}${target.href.replace(/^\//u, "")}`);
      }
    }
  }

  const candidatePaths =
    spinePaths.length > 0
      ? spinePaths
      : Object.keys(container)
          .filter((name) => /\.(?:xhtml|html|htm)$/iu.test(name))
          .sort();

  const units: ExtractedUnit[] = [];
  for (const chapterPath of candidatePaths) {
    const rawHtml = entryText(container, chapterPath);
    if (!rawHtml) continue;
    const text = stripXhtmlToText(rawHtml);
    if (!text) continue;
    units.push({
      index: units.length + 1,
      kind: "section",
      label: `Chapter ${units.length + 1}`,
      text,
    });
  }

  return units.length > 0
    ? {
        status: "extracted",
        summary: `${units.length} chapter${units.length === 1 ? "" : "s"} (read-only)`,
        units,
        warnings: [READ_ONLY_WARNING_EPUB],
      }
    : {
        status: "unsupported",
        summary: "No readable text in this .epub file",
        units: [],
        warnings: [READ_ONLY_WARNING_EPUB],
      };
}

function unfoldLines(text: string): readonly string[] {
  return text
    .replace(/\r\n[ \t]/gu, "")
    .replace(/\n[ \t]/gu, "")
    .split(/\r?\n/u);
}

function unescapeStructuredText(value: string): string {
  return value
    .replace(/\\n/gu, "\n")
    .replace(/\\,/gu, ",")
    .replace(/\\;/gu, ";")
    .replace(/\\\\/gu, "\\")
    .trim();
}

export function extractIcs(bytes: Uint8Array): ExtractionResult {
  const raw = decodeUtf8Strict(bytes, ".ics");
  const lines = unfoldLines(raw);
  const events: string[] = [];
  let inItem = false;
  let current: Record<string, string> = {};

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "BEGIN:VEVENT" || trimmed === "BEGIN:VTODO") {
      inItem = true;
      current = {};
      continue;
    }
    if (trimmed === "END:VEVENT" || trimmed === "END:VTODO") {
      if (inItem) {
        const parts: string[] = [];
        if (current.SUMMARY) parts.push(current.SUMMARY);
        if (current.DTSTART) {
          parts.push(
            current.DTEND
              ? `When: ${current.DTSTART} -> ${current.DTEND}`
              : `When: ${current.DTSTART}`,
          );
        }
        if (current.LOCATION) parts.push(`Location: ${current.LOCATION}`);
        if (current.DESCRIPTION) parts.push(current.DESCRIPTION);
        if (parts.length > 0) events.push(parts.join("\n"));
      }
      inItem = false;
      continue;
    }
    if (!inItem) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).split(";")[0]!.toUpperCase();
    const val = unescapeStructuredText(line.slice(colon + 1));
    if (val) current[key] = val;
  }

  if (events.length === 0) {
    return {
      status: "unsupported",
      summary: "No calendar events found in this .ics file",
      units: [],
      warnings: [READ_ONLY_WARNING_ICS],
    };
  }
  const units: ExtractedUnit[] = events.map((text, idx) => ({
    index: idx + 1,
    kind: "section",
    label: `Event ${idx + 1}`,
    text,
  }));
  return {
    status: "extracted",
    summary: `${units.length} event${units.length === 1 ? "" : "s"} (read-only)`,
    units,
    warnings: [READ_ONLY_WARNING_ICS],
  };
}

export function extractVcf(bytes: Uint8Array): ExtractionResult {
  const raw = decodeUtf8Strict(bytes, ".vcf");
  const lines = unfoldLines(raw);
  const contacts: string[] = [];
  let inCard = false;
  let name = "";
  const details: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.toUpperCase() === "BEGIN:VCARD") {
      inCard = true;
      name = "";
      details.length = 0;
      continue;
    }
    if (trimmed.toUpperCase() === "END:VCARD") {
      if (inCard) {
        const entries = name ? [name, ...details] : [...details];
        if (entries.length > 0) contacts.push(entries.join("\n"));
      }
      inCard = false;
      continue;
    }
    if (!inCard) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).split(";")[0]!.toUpperCase();
    const val = unescapeStructuredText(line.slice(colon + 1));
    if (!val || key === "PHOTO" || key === "VERSION") continue;
    if (key === "FN") name = val;
    else if (key === "ORG") details.push(`Organisation: ${val}`);
    else if (key === "TITLE") details.push(`Role: ${val}`);
    else if (key === "EMAIL") details.push(`Email: ${val}`);
    else if (key === "TEL") details.push(`Phone: ${val}`);
    else if (key === "NOTE") details.push(`Note: ${val}`);
  }

  if (contacts.length === 0) {
    return {
      status: "unsupported",
      summary: "No contacts found in this .vcf file",
      units: [],
      warnings: [READ_ONLY_WARNING_VCF],
    };
  }
  const units: ExtractedUnit[] = contacts.map((text, idx) => ({
    index: idx + 1,
    kind: "section",
    label: `Contact ${idx + 1}`,
    text,
  }));
  return {
    status: "extracted",
    summary: `${units.length} contact${units.length === 1 ? "" : "s"} (read-only)`,
    units,
    warnings: [READ_ONLY_WARNING_VCF],
  };
}

function decodeQuotedPrintable(input: string): string {
  const joined = input.replace(/=\r?\n/gu, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i += 1) {
    if (
      joined[i] === "=" &&
      /^[0-9A-Fa-f]{2}$/u.test(joined.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i) & 0xff);
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(
    new Uint8Array(bytes),
  );
}

function parseHeaderBlock(headerBlock: string): Record<string, string> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/gu, " ");
  const headers: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    headers[key] = line.slice(colon + 1).trim();
  }
  return headers;
}

export function extractEml(bytes: Uint8Array): ExtractionResult {
  const raw = decodeUtf8Strict(bytes, ".eml");
  const splitMatch = /\r?\n\r?\n/u.exec(raw);
  const headerPart = splitMatch ? raw.slice(0, splitMatch.index) : raw;
  let bodyPart = splitMatch
    ? raw.slice(splitMatch.index + splitMatch[0].length)
    : "";

  const headers = parseHeaderBlock(headerPart);
  const contentType = (headers["content-type"] ?? "text/plain").toLowerCase();
  const encoding = (
    headers["content-transfer-encoding"] ?? "7bit"
  ).toLowerCase();

  // Extract first text/plain or text/html segment from simple multipart messages
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/iu.exec(contentType);
  if (boundaryMatch) {
    const boundary = boundaryMatch[1] ?? boundaryMatch[2]!;
    const segments = bodyPart.split(`--${boundary}`);
    let plainText = "";
    let htmlText = "";
    for (const seg of segments) {
      const segSplit = /\r?\n\r?\n/u.exec(seg);
      if (!segSplit) continue;
      const segHeaders = parseHeaderBlock(seg.slice(0, segSplit.index));
      const segType = (segHeaders["content-type"] ?? "").toLowerCase();
      const segEnc = (
        segHeaders["content-transfer-encoding"] ?? "7bit"
      ).toLowerCase();
      let segBody = seg.slice(segSplit.index + segSplit[0].length).trim();
      if (segEnc === "quoted-printable")
        segBody = decodeQuotedPrintable(segBody);
      else if (segEnc === "base64") {
        segBody = Buffer.from(segBody.replace(/\s+/gu, ""), "base64").toString(
          "utf8",
        );
      }
      if (segType.includes("text/plain") && !plainText) plainText = segBody;
      else if (segType.includes("text/html") && !htmlText) {
        htmlText = stripXhtmlToText(segBody);
      }
    }
    bodyPart = plainText || htmlText;
  } else {
    if (encoding === "quoted-printable") {
      bodyPart = decodeQuotedPrintable(bodyPart);
    } else if (encoding === "base64") {
      bodyPart = Buffer.from(bodyPart.replace(/\s+/gu, ""), "base64").toString(
        "utf8",
      );
    }
    if (contentType.includes("text/html")) {
      bodyPart = stripXhtmlToText(bodyPart);
    }
  }

  const metaLines: string[] = [];
  if (headers["subject"]) metaLines.push(`Subject: ${headers["subject"]}`);
  if (headers["from"]) metaLines.push(`From: ${headers["from"]}`);
  if (headers["to"]) metaLines.push(`To: ${headers["to"]}`);
  if (headers["date"]) metaLines.push(`Date: ${headers["date"]}`);

  const cleanBody = bodyPart.trim();
  const combined = [...metaLines, ...(cleanBody ? ["", cleanBody] : [])]
    .join("\n")
    .trim();

  if (!combined) {
    return {
      status: "unsupported",
      summary: "No readable text in this .eml file",
      units: [],
      warnings: [READ_ONLY_WARNING_EML],
    };
  }
  return {
    status: "extracted",
    summary: `1 email message (read-only)`,
    units: [{ index: 1, kind: "text", label: "Email", text: combined }],
    warnings: [READ_ONLY_WARNING_EML],
  };
}
