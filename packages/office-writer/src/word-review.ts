import type {
  Document as XmlDocument,
  Element as XmlElement,
  Node as XmlNode,
} from "@xmldom/xmldom";
import { strToU8 } from "fflate";

import {
  addOverride,
  addRelationship,
  children,
  descendants,
  fragment,
  readXml,
  writeXml,
} from "./office-package.js";
import { DocumentPlanError } from "./plan.js";
import { escapeXml, NS, XML_HEADER } from "./xml.js";

/*
 * Tracked changes and comments in a Word document, as Word itself writes
 * them, so the other side can accept, reject and answer each one.
 */

const W = NS.wordprocessing;
const W14 = "http://schemas.microsoft.com/office/word/2010/wordml";
const W15 = "http://schemas.microsoft.com/office/word/2012/wordml";
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const COMMENTS = "word/comments.xml";
const COMMENTS_EXTENDED = "word/commentsExtended.xml";

export interface ReviewerV1 {
  readonly author: string;
  readonly date: string;
}

const isElement = (node: XmlNode | null | undefined): node is XmlElement =>
  node?.nodeType === 1;
const wordAttr = (element: XmlElement | undefined, name: string) =>
  element?.getAttributeNS(W, name) || element?.getAttribute(`w:${name}`) || "";

/** Straight quotes and plain spaces, letter for letter, to compare text. */
export function plainText(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u02BC]/gu, "'")
    .replace(/[\u201C\u201D\u201E]/gu, '"')
    .replace(/[\u00A0\u202F\u2007]/gu, " ")
    .replace(/[\u2010\u2011]/gu, "-");
}

// ---------------------------------------------------------------------------
// Text as runs

/** What one part of a run reads as, so every letter has a place. */
function partText(part: XmlElement): string {
  switch (part.localName) {
    case "t":
      return part.textContent ?? "";
    case "tab":
      return "\t";
    case "br":
    case "cr":
      return "\n";
    case "noBreakHyphen":
      return "-";
    case "sym":
      return "\uFFFD";
    default:
      return "";
  }
}

const partsOf = (run: XmlElement) =>
  Array.from(run.childNodes).filter(isElement);
const runText = (run: XmlElement) => partsOf(run).map(partText).join("");

const INSIDE = new Set([
  "fldSimple",
  "hyperlink",
  "ins",
  "moveTo",
  "sdt",
  "sdtContent",
  "smartTag",
]);

/** The runs a reader sees; text already struck out is not among them. */
function visibleRuns(holder: XmlElement): XmlElement[] {
  return Array.from(holder.childNodes)
    .filter(isElement)
    .flatMap((node) =>
      node.localName === "r"
        ? [node]
        : INSIDE.has(node.localName ?? "")
          ? visibleRuns(node)
          : [],
    );
}

export function visibleText(paragraph: XmlElement): string {
  return visibleRuns(paragraph).map(runText).join("");
}

/** Cuts a run in two; the first part keeps its place. */
function splitRun(run: XmlElement, at: number): void {
  const rest = run.cloneNode(false) as XmlElement;
  const look = children(run, "rPr")[0];
  if (look) rest.appendChild(look.cloneNode(true));
  let seen = 0;
  for (const part of partsOf(run)) {
    if (part === look) continue;
    const text = partText(part);
    const from = seen;
    seen += text.length;
    if (seen <= at) continue;
    if (from >= at) {
      rest.appendChild(part);
      continue;
    }
    const later = part.cloneNode(false) as XmlElement;
    part.textContent = text.slice(0, at - from);
    later.textContent = text.slice(at - from);
    part.setAttribute("xml:space", "preserve");
    later.setAttribute("xml:space", "preserve");
    rest.appendChild(later);
  }
  run.parentNode!.insertBefore(rest, run.nextSibling);
}

/** The runs that hold exactly the letters from start to end. */
function isolate(
  paragraph: XmlElement,
  start: number,
  end: number,
): XmlElement[] {
  for (const at of [start, end]) {
    let seen = 0;
    for (const run of visibleRuns(paragraph)) {
      const length = runText(run).length;
      if (at > seen && at < seen + length) {
        splitRun(run, at - seen);
        break;
      }
      seen += length;
    }
  }
  let seen = 0;
  return visibleRuns(paragraph).filter((run) => {
    const from = seen;
    seen += runText(run).length;
    return seen > from && from >= start && seen <= end;
  });
}

// ---------------------------------------------------------------------------
// Differences

export interface TextEditV1 {
  readonly end: number;
  readonly insert: string;
  readonly start: number;
}

const WORDS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|\d+(?:[.,:/]\d+)*|[\p{L}\p{N}\p{M}'’_]+|\s+|./gsu;
const MAX_COMPARED = 4_000_000;

/** The words that differ, so a change to one word strikes out only that word. */
export function wordEdits(before: string, after: string): TextEditV1[] {
  const old = before.match(WORDS) ?? [];
  const next = after.match(WORDS) ?? [];
  let head = 0;
  while (head < old.length && head < next.length && old[head] === next[head])
    head += 1;
  let tail = 0;
  while (
    tail < old.length - head &&
    tail < next.length - head &&
    old[old.length - 1 - tail] === next[next.length - 1 - tail]
  )
    tail += 1;
  const a = old.slice(head, old.length - tail);
  const b = next.slice(head, next.length - tail);
  const offset = old.slice(0, head).join("").length;
  if (a.length === 0 && b.length === 0) return [];
  if (a.length * b.length > MAX_COMPARED)
    return [
      {
        end: offset + a.join("").length,
        insert: b.join(""),
        start: offset,
      },
    ];
  // The longest run of words both share, found from the end.
  const width = b.length + 1;
  const best = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1)
      best[i * width + j] =
        a[i] === b[j]
          ? best[(i + 1) * width + j + 1]! + 1
          : Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!);
  const edits: { end: number; insert: string; start: number }[] = [];
  let i = 0;
  let j = 0;
  let at = offset;
  const open = () => {
    const last = edits.at(-1);
    if (last?.end === at) return last;
    // Words with only a space between them read better as one change.
    if (last && !before.slice(last.end, at).trim()) {
      last.insert += before.slice(last.end, at);
      last.end = at;
      return last;
    }
    const edit = { end: at, insert: "", start: at };
    edits.push(edit);
    return edit;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      at += a[i]!.length;
      i += 1;
      j += 1;
    } else if (
      j >= b.length ||
      (i < a.length && best[(i + 1) * width + j]! >= best[i * width + j + 1]!)
    ) {
      const edit = open();
      at += a[i]!.length;
      edit.end = at;
      i += 1;
    } else {
      open().insert += b[j]!;
      j += 1;
    }
  }
  return edits;
}

/** Every place the text appears, whichever quote marks were typed. */
export function matchesOf(text: string, find: string): number[] {
  const found: number[] = [];
  const within = plainText(text);
  const wanted = plainText(find);
  for (
    let at = within.indexOf(wanted);
    at >= 0;
    at = within.indexOf(wanted, at + wanted.length)
  )
    found.push(at);
  return found;
}

// ---------------------------------------------------------------------------
// Tracked changes

const MARKS = [
  "cellDel",
  "cellIns",
  "del",
  "ins",
  "moveFrom",
  "moveTo",
] as const;
const FORMER = [
  "pPrChange",
  "rPrChange",
  "sectPrChange",
  "tblGridChange",
  "tblPrChange",
  "tblPrExChange",
  "tcPrChange",
  "trPrChange",
] as const;

export class TrackedEditor {
  readonly #document: XmlDocument;
  readonly #reviewer: ReviewerV1;
  #nextId: number;

  public constructor(document: XmlDocument, reviewer: ReviewerV1) {
    this.#document = document;
    this.#reviewer = reviewer;
    this.#nextId =
      1 +
      Math.max(
        0,
        ...[...MARKS, ...FORMER, "bookmarkStart"].flatMap((name) =>
          descendants(document, W, name).map(
            (mark) => Number(wordAttr(mark, "id")) || 0,
          ),
        ),
      );
  }

  #element(name: string): XmlElement {
    return this.#document.createElementNS(W, `w:${name}`);
  }

  #mark(name: "del" | "ins"): XmlElement {
    const mark = this.#element(name);
    mark.setAttributeNS(W, "w:id", String(this.#nextId++));
    mark.setAttributeNS(W, "w:author", this.#reviewer.author);
    mark.setAttributeNS(W, "w:date", this.#reviewer.date);
    return mark;
  }

  #isOwn(mark: XmlNode | null): boolean {
    return (
      isElement(mark) &&
      mark.localName === "ins" &&
      wordAttr(mark, "author") === this.#reviewer.author
    );
  }

  #newRun(text: string, look: XmlElement | undefined): XmlElement {
    const run = this.#element("r");
    if (look) run.appendChild(look.cloneNode(true));
    for (const piece of text.match(/\n|\t|[^\n\t]+/gu) ?? []) {
      const part = this.#element(
        piece === "\n" ? "br" : piece === "\t" ? "tab" : "t",
      );
      if (part.localName === "t") {
        part.setAttribute("xml:space", "preserve");
        part.textContent = piece;
      }
      run.appendChild(part);
    }
    return run;
  }

  /** Strikes runs out, or takes them away if this reviewer had added them. */
  #strike(runs: readonly XmlElement[]): void {
    for (const run of runs) {
      const holder = run.parentNode!;
      if (this.#isOwn(holder)) {
        holder.removeChild(run);
        if (!holder.firstChild) holder.parentNode?.removeChild(holder);
        continue;
      }
      for (const [from, to] of [
        ["t", "delText"],
        ["instrText", "delInstrText"],
      ] as const)
        for (const part of children(run, from)) {
          const struck = this.#element(to);
          struck.setAttribute("xml:space", "preserve");
          struck.textContent = part.textContent;
          run.replaceChild(struck, part);
        }
      const before = run.previousSibling;
      if (
        isElement(before) &&
        before.localName === "del" &&
        wordAttr(before, "author") === this.#reviewer.author &&
        wordAttr(before, "date") === this.#reviewer.date
      ) {
        before.appendChild(run);
        continue;
      }
      const mark = this.#mark("del");
      holder.replaceChild(mark, run);
      mark.appendChild(run);
    }
  }

  /** Changes the letters from start to end of what a reader sees. */
  replaceRange(
    paragraph: XmlElement,
    start: number,
    end: number,
    insert: string,
  ): XmlElement | undefined {
    const struck = isolate(paragraph, start, end);
    let near = struck.at(-1);
    if (!near) {
      let seen = 0;
      for (const run of visibleRuns(paragraph)) {
        seen += runText(run).length;
        if (seen > start) break;
        near = run;
      }
    }
    const look = children(
      struck[0] ?? near ?? visibleRuns(paragraph)[0] ?? paragraph,
      "rPr",
    )[0];
    const place = this.#element("place");
    if (near) near.parentNode!.insertBefore(place, near.nextSibling);
    else
      paragraph.insertBefore(
        place,
        children(paragraph, "pPr")[0]?.nextSibling ?? paragraph.firstChild,
      );
    this.#strike(struck);
    const holder = place.parentNode as XmlElement;
    if (!insert) {
      holder.removeChild(place);
      return undefined;
    }
    const run = this.#newRun(insert, look);
    if (this.#isOwn(holder)) {
      holder.replaceChild(run, place);
      return run;
    }
    if (holder.localName === "ins" || holder.localName === "moveTo") {
      // One person's addition can't sit inside another's, so cut it in two.
      const rest = holder.cloneNode(false) as XmlElement;
      while (place.nextSibling) rest.appendChild(place.nextSibling);
      holder.removeChild(place);
      const after = holder.nextSibling;
      if (rest.firstChild) {
        rest.setAttributeNS(W, "w:id", String(this.#nextId++));
        holder.parentNode!.insertBefore(rest, after);
      }
      const mark = this.#mark("ins");
      mark.appendChild(run);
      holder.parentNode!.insertBefore(mark, rest.firstChild ? rest : after);
      return run;
    }
    const mark = this.#mark("ins");
    mark.appendChild(run);
    holder.replaceChild(mark, place);
    return run;
  }

  /** Rewrites a paragraph, marking only the words that differ. */
  rewrite(paragraph: XmlElement, text: string): XmlElement[] {
    return this.apply(paragraph, wordEdits(visibleText(paragraph), text));
  }

  apply(paragraph: XmlElement, edits: readonly TextEditV1[]): XmlElement[] {
    const inserted: XmlElement[] = [];
    // From the end, so earlier places stay where they were.
    for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
      const created = this.replaceRange(
        paragraph,
        edit.start,
        edit.end,
        edit.insert,
      );
      if (created) inserted.push(created);
    }
    return inserted.reverse();
  }

  #markEnd(paragraph: XmlElement, kind: "del" | "ins"): void {
    let own = children(paragraph, "pPr")[0];
    if (!own) {
      own = this.#element("pPr");
      paragraph.insertBefore(own, paragraph.firstChild);
    }
    let look = children(own, "rPr")[0];
    if (!look) {
      look = this.#element("rPr");
      own.insertBefore(
        look,
        children(own, "sectPr")[0] ?? children(own, "pPrChange")[0] ?? null,
      );
    }
    look.insertBefore(this.#mark(kind), look.firstChild);
  }

  deleteParagraph(paragraph: XmlElement): void {
    this.#strike(visibleRuns(paragraph));
    this.#markEnd(paragraph, "del");
  }

  deleteRow(row: XmlElement): void {
    const existingTrPr = children(row, "trPr")[0];
    if (
      existingTrPr &&
      children(existingTrPr, "ins").some((mark) => this.#isOwn(mark))
    ) {
      row.parentNode?.removeChild(row);
      return;
    }
    let own = existingTrPr;
    if (!own) {
      own = this.#element("trPr");
      row.insertBefore(own, row.firstChild);
    }
    own.appendChild(this.#mark("del"));
    for (const paragraph of descendants(row, W, "p")) {
      this.deleteParagraph(paragraph);
    }
  }

  /** Marks paragraphs, rows and tables that were just put in as added. */
  markInserted(nodes: readonly XmlElement[]): void {
    for (const node of nodes) {
      const rows =
        node.localName === "tr"
          ? [node]
          : node.localName === "tbl"
            ? descendants(node, W, "tr")
            : [];
      for (const row of rows) {
        let own = children(row, "trPr")[0];
        if (!own) {
          own = this.#element("trPr");
          row.insertBefore(own, row.firstChild);
        }
        own.appendChild(this.#mark("ins"));
      }
      for (const paragraph of node.localName === "p"
        ? [node]
        : descendants(node, W, "p")) {
        for (const run of children(paragraph, "r")) {
          const mark = this.#mark("ins");
          paragraph.replaceChild(mark, run);
          mark.appendChild(run);
        }
        this.#markEnd(paragraph, "ins");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Accepting and rejecting

function unwrap(element: XmlElement): void {
  while (element.firstChild)
    element.parentNode!.insertBefore(element.firstChild, element);
  element.parentNode!.removeChild(element);
}

/** Settles tracked changes in one part of the file; gives how many. */
export function settleChanges(
  document: XmlDocument,
  accept: boolean,
  author?: string,
): number {
  let count = 0;
  const isConnected = (node: XmlNode | null | undefined): boolean => {
    let cursor = node;
    while (cursor) {
      if (cursor === document || cursor === document.documentElement)
        return true;
      cursor = cursor.parentNode;
    }
    return false;
  };
  const chosen = (mark: XmlElement) =>
    isConnected(mark) &&
    Boolean(mark.parentNode) &&
    (!author ||
      wordAttr(mark, "author").toLowerCase() === author.toLowerCase());
  const drop = (element: XmlElement) =>
    element.parentNode?.removeChild(element);
  /** Joins a paragraph to the next once the mark between them is gone. */
  const join = (paragraph: XmlElement) => {
    const next = paragraph.nextSibling;
    const content = Array.from(paragraph.childNodes).filter(
      (node) => !(isElement(node) && node.localName === "pPr"),
    );
    if (isElement(next) && next.localName === "p") {
      const first = children(next, "pPr")[0]?.nextSibling ?? next.firstChild;
      for (const node of content) next.insertBefore(node, first);
      drop(paragraph);
    } else if (
      !visibleRuns(paragraph).length &&
      children(paragraph.parentNode as XmlElement, "p").length > 1
    )
      drop(paragraph);
  };
  const ends: XmlElement[] = [];
  for (const name of MARKS)
    for (const mark of descendants(document, W, name)) {
      if (!chosen(mark)) continue;
      count += 1;
      const keep = accept === (name === "ins" || name === "moveTo");
      const holder = mark.parentNode as XmlElement;
      if (holder.localName === "rPr") {
        drop(mark);
        if (!keep) ends.push(holder.parentNode!.parentNode as XmlElement);
      } else if (holder.localName === "trPr") {
        const row = holder.parentNode as XmlElement;
        const table = row.parentNode as XmlElement;
        drop(mark);
        if (!keep) {
          drop(row);
          if (children(table, "tr").length === 0) drop(table);
        }
      } else if (name === "cellDel" || name === "cellIns") {
        drop(mark);
      } else if (keep) {
        for (const [from, to] of [
          ["delText", "t"],
          ["delInstrText", "instrText"],
        ] as const)
          for (const part of descendants(mark, W, from)) {
            const shown = document.createElementNS(W, `w:${to}`);
            shown.setAttribute("xml:space", "preserve");
            shown.textContent = part.textContent;
            part.parentNode!.replaceChild(shown, part);
          }
        unwrap(mark);
      } else drop(mark);
    }
  // Backwards, so a run of paragraphs folds up into the one that stays.
  for (const paragraph of ends.reverse()) {
    if (isConnected(paragraph)) join(paragraph);
  }
  for (const name of FORMER)
    for (const change of descendants(document, W, name)) {
      if (!chosen(change)) continue;
      count += 1;
      const now = change.parentNode as XmlElement;
      const was = Array.from(change.childNodes).find(isElement);
      drop(change);
      if (accept || !was) continue;
      // A paragraph keeps its own mark and section, which the old look omits.
      const kept = Array.from(now.childNodes).filter(
        (node) =>
          name === "pPrChange" &&
          isElement(node) &&
          ["rPr", "sectPr"].includes(node.localName ?? ""),
      );
      while (now.firstChild) now.removeChild(now.firstChild);
      while (was.firstChild) now.appendChild(was.firstChild);
      for (const node of kept) now.appendChild(node);
    }
  if (!author)
    for (const name of [
      "moveFromRangeStart",
      "moveFromRangeEnd",
      "moveToRangeStart",
      "moveToRangeEnd",
    ])
      for (const mark of descendants(document, W, name)) drop(mark);
  return count;
}

// ---------------------------------------------------------------------------
// Comments

const initials = (name: string) =>
  name
    .split(/\s+/u)
    .map((word) => [...word][0] ?? "")
    .join("")
    .slice(0, 3)
    .toUpperCase();

function part(
  parts: Record<string, Uint8Array>,
  name: string,
  root: string,
  relationship: string,
  contentType: string,
): XmlDocument {
  if (!parts[name]) {
    parts[name] = strToU8(XML_HEADER + root);
    const rels = readXml(parts, "word/_rels/document.xml.rels");
    addRelationship(rels, relationship, name.slice("word/".length));
    writeXml(parts, "word/_rels/document.xml.rels", rels);
    addOverride(parts, `/${name}`, contentType);
  }
  return readXml(parts, name);
}

function commentsPart(parts: Record<string, Uint8Array>): XmlDocument {
  const document = part(
    parts,
    COMMENTS,
    `<w:comments xmlns:w="${W}" xmlns:w14="${W14}" xmlns:mc="${MC}" mc:Ignorable="w14"/>`,
    `${NS.officeRelationships}/comments`,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
  );
  const root = document.documentElement!;
  // Word refuses a w14 name in a part that does not say it may be ignored.
  const ignorable = (root.getAttributeNS(MC, "Ignorable") ?? "").split(/\s+/u);
  if (!ignorable.includes("w14")) {
    root.setAttribute("xmlns:w14", W14);
    root.setAttribute("xmlns:mc", MC);
    root.setAttributeNS(
      MC,
      "mc:Ignorable",
      [...ignorable, "w14"].filter(Boolean).join(" "),
    );
  }
  return document;
}

function paragraphKey(comment: XmlElement): string {
  const last = children(comment, "p").at(-1);
  if (!last) return "";
  let key = last.getAttributeNS(W14, "paraId");
  if (!key) {
    const id = Number(wordAttr(comment, "id")) || 0;
    key = (0x5e000000 + id).toString(16).toUpperCase().padStart(8, "0");
    last.setAttributeNS(W14, "w14:paraId", key);
  }
  return key;
}

function findComment(comments: XmlDocument, id: number): XmlElement {
  const found = descendants(comments, W, "comment");
  const comment = found.find((one) => Number(wordAttr(one, "id")) === id);
  if (!comment)
    throw new DocumentPlanError(
      found.length
        ? `There is no comment ${id}. The comments are ${found
            .slice(0, 40)
            .map((one) => wordAttr(one, "id"))
            .join(", ")}.`
        : "The document has no comments.",
    );
  return comment;
}

function writeComment(
  comments: XmlDocument,
  reviewer: ReviewerV1,
  text: string,
): { readonly comment: XmlElement; readonly id: number } {
  const id =
    1 +
    Math.max(
      -1,
      ...descendants(comments, W, "comment").map(
        (one) => Number(wordAttr(one, "id")) || 0,
      ),
    );
  const lines = text.split("\n").filter((line) => line.trim());
  const [comment] = fragment(
    comments,
    `<w:comment w:id="${id}" w:author="${escapeXml(reviewer.author)}" w:date="${reviewer.date}" w:initials="${escapeXml(initials(reviewer.author))}">${lines
      .map(
        (line, index) =>
          `<w:p><w:pPr><w:pStyle w:val="CommentText"/></w:pPr>${index ? "" : '<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:annotationRef/></w:r>'}<w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`,
      )
      .join("")}</w:comment>`,
    `xmlns:w="${W}" xmlns:w14="${W14}"`,
  );
  comments.documentElement!.appendChild(comment!);
  paragraphKey(comment!);
  return { comment: comment!, id };
}

function rangeMarks(document: XmlDocument, id: number) {
  const make = (name: string) => {
    const mark = document.createElementNS(W, `w:${name}`);
    mark.setAttributeNS(W, "w:id", String(id));
    return mark;
  };
  const [reference] = fragment(
    document,
    `<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${id}"/></w:r>`,
    `xmlns:w="${W}"`,
  );
  return {
    end: make("commentRangeEnd"),
    reference: reference!,
    start: make("commentRangeStart"),
  };
}

/** Puts a comment on some words, or on a whole paragraph. */
export function addComment(
  parts: Record<string, Uint8Array>,
  document: XmlDocument,
  paragraph: XmlElement,
  range: { readonly end: number; readonly start: number } | undefined,
  text: string,
  reviewer: ReviewerV1,
): number {
  const comments = commentsPart(parts);
  const { id } = writeComment(comments, reviewer, text);
  writeXml(parts, COMMENTS, comments);
  const { end, reference, start } = rangeMarks(document, id);
  /** Comments sit beside a tracked change, never inside it. */
  const outside = (run: XmlElement): XmlElement => {
    let node = run;
    while (node.parentNode !== paragraph && isElement(node.parentNode))
      node = node.parentNode;
    return node;
  };
  const runs = range
    ? isolate(paragraph, range.start, range.end)
    : visibleRuns(paragraph);
  const [first, last] = [runs[0], runs.at(-1)];
  if (first && last) {
    paragraph.insertBefore(start, outside(first));
    const after = outside(last).nextSibling;
    paragraph.insertBefore(end, after);
    paragraph.insertBefore(reference, after);
  } else
    for (const node of [start, end, reference]) paragraph.appendChild(node);
  return id;
}

function commentState(
  parts: Record<string, Uint8Array>,
  key: string,
  change: { readonly done?: boolean; readonly parent?: string },
): void {
  const extended = part(
    parts,
    COMMENTS_EXTENDED,
    `<w15:commentsEx xmlns:w15="${W15}" xmlns:mc="${MC}" mc:Ignorable="w15"/>`,
    "http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml",
  );
  let entry = descendants(extended, W15, "commentEx").find(
    (one) => one.getAttributeNS(W15, "paraId") === key,
  );
  if (!entry) {
    entry = extended.createElementNS(W15, "w15:commentEx");
    entry.setAttributeNS(W15, "w15:paraId", key);
    entry.setAttributeNS(W15, "w15:done", "0");
    extended.documentElement!.appendChild(entry);
  }
  if (change.parent)
    entry.setAttributeNS(W15, "w15:paraIdParent", change.parent);
  if (change.done !== undefined)
    entry.setAttributeNS(W15, "w15:done", change.done ? "1" : "0");
  writeXml(parts, COMMENTS_EXTENDED, extended);
}

export function replyToComment(
  parts: Record<string, Uint8Array>,
  document: XmlDocument,
  to: number,
  text: string,
  reviewer: ReviewerV1,
): number {
  if (!parts[COMMENTS])
    throw new DocumentPlanError("The document has no comments.");
  const comments = commentsPart(parts);
  const parent = findComment(comments, to);
  const parentKey = paragraphKey(parent);
  const { comment, id } = writeComment(comments, reviewer, text);
  writeXml(parts, COMMENTS, comments);
  commentState(parts, parentKey, {});
  commentState(parts, paragraphKey(comment), { parent: parentKey });
  const marks = rangeMarks(document, id);
  const at = (name: string) =>
    descendants(document, W, name).find(
      (mark) => Number(wordAttr(mark, "id")) === to,
    );
  const start = at("commentRangeStart");
  const end = at("commentRangeEnd");
  const reference = at("commentReference")?.parentNode;
  start?.parentNode!.insertBefore(marks.start, start.nextSibling);
  end?.parentNode!.insertBefore(marks.end, end.nextSibling);
  reference?.parentNode!.insertBefore(marks.reference, reference.nextSibling);
  return id;
}

export function resolveComment(
  parts: Record<string, Uint8Array>,
  id: number,
): void {
  if (!parts[COMMENTS])
    throw new DocumentPlanError("The document has no comments.");
  const comments = commentsPart(parts);
  const key = paragraphKey(findComment(comments, id));
  writeXml(parts, COMMENTS, comments);
  commentState(parts, key, { done: true });
}
