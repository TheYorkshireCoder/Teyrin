import type {
  Document as XmlDocument,
  Element as XmlElement,
} from "@xmldom/xmldom";

import { children, descendants } from "./office-package.js";
import { DocumentPlanError } from "./plan.js";
import { NS } from "./xml.js";

/*
 * Filling in someone else's Word form without touching its layout: content
 * controls, the older grey form fields, and blanks beside or after a label.
 */

const W = NS.wordprocessing;
const W14 = "http://schemas.microsoft.com/office/word/2010/wordml";

const attr = (element: XmlElement | undefined, name: string) =>
  element?.getAttributeNS(W, name) || element?.getAttribute(`w:${name}`) || "";
const textOf = (element: XmlElement) =>
  descendants(element, W, "t")
    .map((text) => text.textContent ?? "")
    .join("");

/** A label without the colon, stars and dots that follow it on a form. */
const labelKey = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\s:：*._…]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
const BLANK = /^[\s_.…\u2002\u00A0\-–—/[\]()☐]*$/u;
const YES = /^(?:yes|y|true|x|1|on|checked|ticked|✓|✔|☒|☑)$/iu;
const NO = /^(?:no|n|false|0|off|unchecked|unticked|☐|)$/iu;

export type FieldKindV1 = "checkbox" | "choice" | "date" | "text";

export interface WordFieldV1 {
  readonly choices?: readonly string[];
  readonly kind: FieldKindV1;
  readonly name: string;
  readonly value: string;
  readonly fill: (value: string) => void;
}

function tick(name: string, value: string): boolean {
  if (YES.test(value.trim())) return true;
  if (NO.test(value.trim())) return false;
  throw new DocumentPlanError(`${name} is a tick box: give yes or no.`);
}

function choose(
  name: string,
  value: string,
  choices: readonly { readonly shown: string; readonly value: string }[],
): number {
  const wanted = labelKey(value);
  const at = choices.findIndex(
    (one) => labelKey(one.shown) === wanted || labelKey(one.value) === wanted,
  );
  if (at < 0)
    throw new DocumentPlanError(
      `${name} must be one of: ${choices.map((one) => one.shown).join("; ")}.`,
    );
  return at;
}

/** Puts words in a paragraph, in the look of what was there. */
function write(
  document: XmlDocument,
  holder: XmlElement,
  text: string,
  look?: XmlElement,
): void {
  const run = document.createElementNS(W, "w:r");
  if (look) {
    const own = look.cloneNode(true) as XmlElement;
    // The grey "Click here to enter text" look is only for the prompt.
    for (const style of children(own, "rStyle"))
      if (/placeholder/iu.test(attr(style, "val"))) own.removeChild(style);
    if (own.firstChild) run.appendChild(own);
  }
  text.split("\n").forEach((line, index) => {
    if (index) run.appendChild(document.createElementNS(W, "w:br"));
    const words = document.createElementNS(W, "w:t");
    words.setAttribute("xml:space", "preserve");
    words.textContent = line;
    run.appendChild(words);
  });
  holder.appendChild(run);
}

function controlField(
  document: XmlDocument,
  control: XmlElement,
): WordFieldV1 | undefined {
  const about = children(control, "sdtPr")[0];
  const content = children(control, "sdtContent")[0];
  const name =
    attr(children(about ?? control, "alias")[0], "val") ||
    attr(children(about ?? control, "tag")[0], "val");
  if (!about || !content || !name) return undefined;
  if (
    ["docPartObj", "group", "picture", "repeatingSection"].some(
      (kind) => children(about, kind).length > 0,
    )
  )
    return undefined;
  const waiting = children(about, "showingPlcHdr")[0];
  const fill = (text: string) => {
    const lock = attr(children(about, "lock")[0], "val");
    if (lock === "contentLocked" || lock === "sdtContentLocked")
      throw new DocumentPlanError(`${name} is locked in this form.`);
    if (waiting) about.removeChild(waiting);
    // Linked text would be put back from its source when Word opens the file.
    for (const link of children(about, "dataBinding")) about.removeChild(link);
    const look = children(about, "rPr")[0] ?? descendants(content, W, "rPr")[0];
    const paragraphs = descendants(content, W, "p");
    const holder = paragraphs[0] ?? content;
    for (const extra of paragraphs.slice(1))
      extra.parentNode?.removeChild(extra);
    for (const node of Array.from(holder.childNodes))
      if ((node as XmlElement).localName !== "pPr") holder.removeChild(node);
    write(document, holder, text, look);
  };
  const value = waiting ? "" : textOf(content);
  const box = children(about, "checkbox")[0];
  if (box) {
    const state = children(box, "checked")[0];
    const on =
      state?.getAttributeNS(W14, "val") ?? state?.getAttribute("w14:val");
    return {
      fill: (given) => {
        const ticked = tick(name, given);
        state?.setAttributeNS(W14, "w14:val", ticked ? "1" : "0");
        const mark = children(
          box,
          ticked ? "checkedState" : "uncheckedState",
        )[0];
        const code = Number.parseInt(
          mark?.getAttributeNS(W14, "val") ?? (ticked ? "2612" : "2610"),
          16,
        );
        fill(String.fromCodePoint(code || (ticked ? 0x2612 : 0x2610)));
      },
      kind: "checkbox",
      name,
      value: on === "1" || on === "true" ? "yes" : "no",
    };
  }
  const list =
    children(about, "dropDownList")[0] ?? children(about, "comboBox")[0];
  if (list) {
    const choices = children(list, "listItem")
      .map((item) => ({
        shown: attr(item, "displayText") || attr(item, "value"),
        value: attr(item, "value"),
      }))
      .filter((one) => one.value);
    return {
      choices: choices.map((one) => one.shown),
      fill: (given) =>
        fill(
          list.localName === "comboBox" &&
            !choices.some((one) => labelKey(one.shown) === labelKey(given))
            ? given
            : choices[choose(name, given, choices)]!.shown,
        ),
      kind: "choice",
      name,
      value,
    };
  }
  return {
    fill,
    kind: children(about, "date").length > 0 ? "date" : "text",
    name,
    value,
  };
}

/** The grey fields of older forms: runs from "begin" to "end". */
function legacyField(
  document: XmlDocument,
  begin: XmlElement,
): WordFieldV1 | undefined {
  const data = children(begin, "ffData")[0];
  const name = attr(children(data ?? begin, "name")[0], "val");
  if (!data || !name) return undefined;
  const box = children(data, "checkBox")[0];
  if (box) {
    const state = children(box, "checked")[0] ?? children(box, "default")[0];
    return {
      fill: (given) => {
        const ticked = tick(name, given);
        for (const old of children(box, "checked")) box.removeChild(old);
        const now = document.createElementNS(W, "w:checked");
        now.setAttributeNS(W, "w:val", ticked ? "1" : "0");
        box.appendChild(now);
      },
      kind: "checkbox",
      name,
      value:
        state && !["0", "false"].includes(attr(state, "val")) ? "yes" : "no",
    };
  }
  const list = children(data, "ddList")[0];
  if (list) {
    const choices = children(list, "listEntry").map((item) => ({
      shown: attr(item, "val"),
      value: attr(item, "val"),
    }));
    const chosen = Number(attr(children(list, "result")[0], "val")) || 0;
    return {
      choices: choices.map((one) => one.shown),
      fill: (given) => {
        const at = choose(name, given, choices);
        for (const old of children(list, "result")) list.removeChild(old);
        const now = document.createElementNS(W, "w:result");
        now.setAttributeNS(W, "w:val", String(at));
        list.insertBefore(now, list.firstChild);
      },
      kind: "choice",
      name,
      value: choices[chosen]?.shown ?? "",
    };
  }
  // What shows is in the runs after "separate", up to the matching "end".
  const shown: XmlElement[] = [];
  let separate: XmlElement | undefined;
  let node = begin.parentNode?.nextSibling as XmlElement | null | undefined;
  for (; node; node = node.nextSibling as XmlElement | null) {
    if (node.nodeType !== 1) continue;
    const type = attr(children(node, "fldChar")[0], "fldCharType");
    if (type === "end") break;
    if (type === "separate") separate = node;
    else if (separate) shown.push(node);
  }
  const end = node;
  if (!separate || !end) return undefined;
  return {
    fill: (given) => {
      const look = children(shown[0] ?? separate, "rPr")[0];
      for (const run of shown) run.parentNode?.removeChild(run);
      const holder = document.createElementNS(W, "w:p");
      write(document, holder, given, look);
      end.parentNode!.insertBefore(holder.firstChild!, end);
    },
    kind: "text",
    name,
    value: shown
      .map(textOf)
      .join("")
      .replace(/\u2002/gu, "")
      .trim(),
  };
}

/** Every named field in one part of a Word file. */
export function wordFields(document: XmlDocument): WordFieldV1[] {
  return [
    ...descendants(document, W, "sdt").flatMap(
      (control) => controlField(document, control) ?? [],
    ),
    ...descendants(document, W, "fldChar").flatMap((begin) =>
      attr(begin, "fldCharType") === "begin"
        ? (legacyField(document, begin) ?? [])
        : [],
    ),
  ];
}

/** Fills a blank by its printed label: the next cell, the one below, or a line. */
export function fillByLabel(
  document: XmlDocument,
  label: string,
  value: string,
): boolean {
  const wanted = labelKey(label);
  if (!wanted) return false;
  const put = (cell: XmlElement) => {
    let paragraph = children(cell, "p")[0];
    if (!paragraph) {
      paragraph = document.createElementNS(W, "w:p");
      cell.appendChild(paragraph);
    }
    const look =
      descendants(paragraph, W, "r")
        .map((run) => children(run, "rPr")[0])
        .find(Boolean) ??
      children(children(paragraph, "pPr")[0] ?? paragraph, "rPr")[0];
    for (const run of children(paragraph, "r")) paragraph.removeChild(run);
    write(document, paragraph, value, look);
    return true;
  };
  for (const cell of descendants(document, W, "tc")) {
    if (labelKey(textOf(cell)) !== wanted) continue;
    const row = cell.parentNode as XmlElement;
    const cells = children(row, "tc");
    const at = cells.indexOf(cell);
    const beside = cells[at + 1];
    if (beside && BLANK.test(textOf(beside))) return put(beside);
    const rows = children(row.parentNode as XmlElement, "tr");
    const below = children(rows[rows.indexOf(row) + 1] ?? row, "tc")[at];
    if (below && below !== cell && BLANK.test(textOf(below))) return put(below);
  }
  for (const paragraph of descendants(document, W, "p")) {
    const text = textOf(paragraph);
    // "Name: ________" and "Name:" on their own, never a sentence.
    const match = /^(.{1,200}?)\s*([:：])(.*)$/su.exec(text);
    if (!match || labelKey(match[1]!) !== wanted || !BLANK.test(match[3]!))
      continue;
    const runs = children(paragraph, "r");
    const look = children(runs.at(-1) ?? paragraph, "rPr")[0];
    let seen = 0;
    const keep = match[0].length - match[3]!.length;
    for (const words of descendants(paragraph, W, "t")) {
      const own = words.textContent ?? "";
      words.textContent = own.slice(0, Math.max(0, keep - seen));
      seen += own.length;
    }
    for (const run of runs)
      for (const tab of children(run, "tab"))
        if (!textOf(run)) run.removeChild(tab);
    write(document, paragraph, ` ${value}`, look);
    return true;
  }
  return false;
}
