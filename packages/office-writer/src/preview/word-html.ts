/*
 * Draws a Word file as pages, from its own styles, tables, lists, pictures
 * and charts. The browser engine breaks the pages: the text flows through
 * page-sized columns, and each picture shows one of them.
 */
import { chartSvg, readChart } from "./chart-read.js";
import {
  attr,
  child,
  children,
  descendants,
  escapeHtml,
  fontStack,
  hexColor,
  named,
  numberAttr,
  previewPage,
  readTheme,
  type OfficePreviewPageV1,
  type PackageReader,
  type ThemeV1,
  type XmlElement,
} from "./package.js";

const MAX_BLOCKS = 6_000;
const PX = 1 / 15; // Twentieths of a point to pixels.

type Look = Readonly<Record<string, string>>;

interface ParagraphLook {
  readonly css: Look;
  readonly level?: number;
  readonly list?: { readonly id: string; readonly level: number };
}

/** What a table style gives the text inside its cells. */
interface AroundCell {
  readonly p?: readonly (XmlElement | undefined)[];
  readonly r?: readonly (XmlElement | undefined)[];
}

interface StyleV1 {
  readonly basedOn?: string;
  readonly node: XmlElement;
}

export interface WordPreviewV1 {
  /** Every page side by side and small, to count the ones with content. */
  readonly counter: OfficePreviewPageV1;
  readonly counterPages: number;
  page(index: number, total: number): OfficePreviewPageV1;
}

const HIGHLIGHTS: Readonly<Record<string, string>> = {
  black: "000000",
  blue: "0000FF",
  cyan: "00FFFF",
  darkBlue: "000080",
  darkCyan: "008080",
  darkGray: "808080",
  darkGreen: "008000",
  darkMagenta: "800080",
  darkRed: "800000",
  darkYellow: "808000",
  green: "00FF00",
  lightGray: "C0C0C0",
  magenta: "FF00FF",
  red: "FF0000",
  white: "FFFFFF",
  yellow: "FFFF00",
};

function isOn(node: XmlElement | undefined): boolean | undefined {
  if (!node) return undefined;
  return !/^(?:0|false|off|none)$/u.test(attr(node, "val") ?? "");
}

function cssText(look: Look): string {
  return Object.entries(look)
    .map(([name, value]) => `${name}:${value}`)
    .join(";");
}

function border(
  side: XmlElement | undefined,
): { readonly css: string; readonly space: number } | undefined {
  if (!side) return undefined;
  const kind = attr(side, "val") ?? "none";
  if (kind === "none" || kind === "nil") return { css: "none", space: 0 };
  const width = Math.min(
    8,
    Math.max(0.75, ((numberAttr(side, "sz") ?? 4) / 8) * (4 / 3)),
  );
  const line = /double/iu.test(kind)
    ? "double"
    : /dash/iu.test(kind)
      ? "dashed"
      : /dot/iu.test(kind)
        ? "dotted"
        : "solid";
  return {
    css: `${width.toFixed(2)}px ${line} #${hexColor(attr(side, "color")) ?? "000000"}`,
    space: ((numberAttr(side, "space") ?? 0) * 4) / 3,
  };
}

function numberWord(value: number, format: string): string {
  if (/letter/iu.test(format)) {
    let out = "";
    for (let left = value; left > 0; left = Math.floor((left - 1) / 26))
      out = String.fromCharCode(97 + ((left - 1) % 26)) + out;
    return format.startsWith("upper") ? out.toUpperCase() : out;
  }
  if (/roman/iu.test(format)) {
    let left = value;
    let out = "";
    for (const [size, text] of [
      [1000, "m"],
      [900, "cm"],
      [500, "d"],
      [400, "cd"],
      [100, "c"],
      [90, "xc"],
      [50, "l"],
      [40, "xl"],
      [10, "x"],
      [9, "ix"],
      [5, "v"],
      [4, "iv"],
      [1, "i"],
    ] as const)
      while (left >= size) {
        out += text;
        left -= size;
      }
    return format.startsWith("upper") ? out.toUpperCase() : out;
  }
  return format === "decimalZero" ? String(value).padStart(2, "0") : `${value}`;
}

class WordDrawer {
  readonly #reader: PackageReader;
  readonly #theme: ThemeV1;
  readonly #styles = new Map<string, StyleV1>();
  readonly #numbering: XmlElement | undefined;
  readonly #counts = new Map<string, number[]>();
  /** What each comment says, by its number. */
  readonly #comments: ReadonlyMap<
    string,
    { readonly author: string; readonly text: string }
  >;
  readonly #openComments = new Set<string>();
  #defaultParagraph: string | undefined;
  #defaultTable: string | undefined;
  #defaults: { readonly p?: XmlElement; readonly r?: XmlElement } = {};
  #blocks = 0;
  #pageText: { readonly page: string; readonly total: string } | undefined;

  constructor(reader: PackageReader, documentPath: string) {
    this.#reader = reader;
    this.#theme = readTheme(
      reader.xml(reader.linkOfType(documentPath, "theme")),
    );
    this.#numbering = reader.xml(reader.linkOfType(documentPath, "numbering"));
    this.#comments = new Map(
      children(
        reader.xml(reader.linkOfType(documentPath, "comments")),
        "comment",
      ).map((node) => [
        attr(node, "id") ?? "",
        {
          author: attr(node, "author") || "Comment",
          text: descendants(node, "p")
            .map((line) =>
              descendants(line, "t")
                .map((part) => part.textContent ?? "")
                .join(""),
            )
            .join(" ")
            .slice(0, 400),
        },
      ]),
    );
    const styles = reader.xml(reader.linkOfType(documentPath, "styles"));
    const p = child(styles, "docDefaults", "pPrDefault", "pPr");
    const r = child(styles, "docDefaults", "rPrDefault", "rPr");
    this.#defaults = { ...(p ? { p } : {}), ...(r ? { r } : {}) };
    for (const node of children(styles, "style")) {
      const id = attr(node, "styleId");
      if (!id) continue;
      const basedOn = attr(child(node, "basedOn"), "val");
      this.#styles.set(id, { ...(basedOn ? { basedOn } : {}), node });
      if (/^(?:1|true)$/u.test(attr(node, "default") ?? "")) {
        if (attr(node, "type") === "paragraph") this.#defaultParagraph = id;
        if (attr(node, "type") === "table") this.#defaultTable = id;
      }
    }
  }

  /** The style and everything it builds on, most general first. */
  #chain(id: string | undefined): XmlElement[] {
    const chain: XmlElement[] = [];
    const seen = new Set<string>();
    for (let at = id; at && !seen.has(at) && chain.length < 20;) {
      seen.add(at);
      const style = this.#styles.get(at);
      if (!style) break;
      chain.unshift(style.node);
      at = style.basedOn;
    }
    return chain;
  }

  #font(node: XmlElement | undefined): string | undefined {
    const themed = attr(node, "asciiTheme") ?? attr(node, "hAnsiTheme");
    return themed
      ? this.#theme[themed.startsWith("major") ? "majorFont" : "minorFont"]
      : (attr(node, "ascii") ?? attr(node, "hAnsi"));
  }

  #runLook(layers: readonly (XmlElement | undefined)[]): Look {
    const look: Record<string, string> = {};
    let under = false;
    let struck = false;
    for (const layer of layers) {
      for (const node of children(layer)) {
        const value = attr(node, "val");
        switch (named(node)) {
          case "b":
            look["font-weight"] = isOn(node) ? "700" : "400";
            break;
          case "i":
            look["font-style"] = isOn(node) ? "italic" : "normal";
            break;
          case "u":
            under = Boolean(isOn(node));
            break;
          case "strike":
          case "dstrike":
            struck = Boolean(isOn(node));
            break;
          case "color": {
            const hex = hexColor(value);
            if (hex) look["color"] = `#${hex}`;
            break;
          }
          case "sz": {
            const size = numberAttr(node, "val");
            if (size)
              look["font-size"] =
                `${((Math.min(300, size) * 2) / 3).toFixed(2)}px`;
            break;
          }
          case "rFonts": {
            const font = this.#font(node);
            if (font) look["font-family"] = fontStack(font).replace(/"/gu, "'");
            break;
          }
          case "highlight": {
            const hex = HIGHLIGHTS[value ?? ""];
            if (hex) look["background"] = `#${hex}`;
            break;
          }
          case "shd": {
            const hex = hexColor(attr(node, "fill"));
            if (hex) look["background"] = `#${hex}`;
            break;
          }
          case "caps":
            if (isOn(node)) look["text-transform"] = "uppercase";
            break;
          case "smallCaps":
            if (isOn(node)) look["font-variant"] = "small-caps";
            break;
          case "spacing": {
            const amount = numberAttr(node, "val");
            if (amount)
              look["letter-spacing"] = `${(amount * PX).toFixed(2)}px`;
            break;
          }
          case "vertAlign":
            if (value === "superscript" || value === "subscript") {
              look["vertical-align"] = value === "subscript" ? "sub" : "super";
              look["font-size"] = "0.68em";
            }
            break;
          case "vanish":
            if (isOn(node)) look["display"] = "none";
            break;
          default:
        }
      }
    }
    if (under || struck)
      look["text-decoration"] = [under && "underline", struck && "line-through"]
        .filter(Boolean)
        .join(" ");
    return look;
  }

  #paragraphLook(layers: readonly (XmlElement | undefined)[]): ParagraphLook {
    const look: Record<string, string> = {};
    let list: ParagraphLook["list"];
    let level: number | undefined;
    for (const layer of layers) {
      for (const node of children(layer)) {
        switch (named(node)) {
          case "jc": {
            const value = attr(node, "val") ?? "";
            look["text-align"] =
              value === "both"
                ? "justify"
                : value === "end"
                  ? "right"
                  : /^(?:center|right)$/u.test(value)
                    ? value
                    : "left";
            break;
          }
          case "spacing": {
            const before = numberAttr(node, "before");
            const after = numberAttr(node, "after");
            const line = numberAttr(node, "line");
            if (before !== undefined)
              look["margin-top"] = `${(before * PX).toFixed(1)}px`;
            if (after !== undefined)
              look["margin-bottom"] = `${(after * PX).toFixed(1)}px`;
            if (line)
              look["line-height"] =
                attr(node, "lineRule") === "exact" ||
                attr(node, "lineRule") === "atLeast"
                  ? `${(line * PX).toFixed(1)}px`
                  : ((line / 240) * 1.22).toFixed(3);
            break;
          }
          case "ind": {
            const left = numberAttr(node, "left") ?? numberAttr(node, "start");
            const right = numberAttr(node, "right") ?? numberAttr(node, "end");
            const first = numberAttr(node, "firstLine");
            const hanging = numberAttr(node, "hanging");
            if (left !== undefined)
              look["margin-left"] = `${(left * PX).toFixed(1)}px`;
            if (right !== undefined)
              look["margin-right"] = `${(right * PX).toFixed(1)}px`;
            if (first !== undefined || hanging !== undefined)
              look["text-indent"] =
                `${((first ?? -(hanging ?? 0)) * PX).toFixed(1)}px`;
            break;
          }
          case "shd": {
            const hex = hexColor(attr(node, "fill"));
            if (hex) look["background"] = `#${hex}`;
            break;
          }
          case "pBdr":
            for (const side of children(node)) {
              const drawn = border(side);
              const at = named(side);
              if (drawn && /^(?:top|right|bottom|left)$/u.test(at)) {
                look[`border-${at}`] = drawn.css;
                look[`padding-${at}`] = `${drawn.space.toFixed(1)}px`;
              }
            }
            break;
          case "keepNext":
            if (isOn(node)) look["break-after"] = "avoid";
            break;
          case "keepLines":
            if (isOn(node)) look["break-inside"] = "avoid";
            break;
          case "pageBreakBefore":
            if (isOn(node)) look["break-before"] = "column";
            break;
          case "outlineLvl":
            level = numberAttr(node, "val");
            break;
          case "numPr": {
            const id = attr(child(node, "numId"), "val");
            const at = numberAttr(child(node, "ilvl"), "val") ?? 0;
            list =
              id && id !== "0" ? { id, level: Math.min(8, at) } : undefined;
            break;
          }
          default:
        }
      }
    }
    return {
      css: look,
      ...(level !== undefined ? { level } : {}),
      ...(list ? { list } : {}),
    };
  }

  #listLevel(list: NonNullable<ParagraphLook["list"]>): {
    readonly abstract?: XmlElement;
    readonly level?: XmlElement;
    readonly start: number;
  } {
    const num = children(this.#numbering, "num").find(
      (node) => attr(node, "numId") === list.id,
    );
    const abstractId = attr(child(num, "abstractNumId"), "val");
    const abstract = children(this.#numbering, "abstractNum").find(
      (node) => attr(node, "abstractNumId") === abstractId,
    );
    const at = (holder: XmlElement | undefined, name: string) =>
      children(holder, name).find(
        (node) => (numberAttr(node, "ilvl") ?? 0) === list.level,
      );
    const override = at(num, "lvlOverride");
    const level = child(override, "lvl") ?? at(abstract, "lvl");
    return {
      ...(abstract ? { abstract } : {}),
      ...(level ? { level } : {}),
      start:
        numberAttr(child(override, "startOverride"), "val") ??
        numberAttr(child(level, "start"), "val") ??
        1,
    };
  }

  #marker(list: NonNullable<ParagraphLook["list"]>, runs: Look): string {
    const { abstract, level, start } = this.#listLevel(list);
    if (!level) return "";
    const counts = this.#counts.get(list.id) ?? [];
    this.#counts.set(list.id, counts);
    counts[list.level] = (counts[list.level] ?? start - 1) + 1;
    counts.length = list.level + 1;
    const format = attr(child(level, "numFmt"), "val") ?? "decimal";
    const pattern = attr(child(level, "lvlText"), "val") ?? "";
    let text: string;
    if (format === "bullet")
      // Symbol fonts keep their bullets in a private range nobody else has.
      text = /[\uE000-\uF8FF]/u.test(pattern)
        ? list.level % 3 === 1
          ? "○"
          : list.level % 3 === 2
            ? "▪"
            : "•"
        : pattern;
    else if (format === "none") text = "";
    else
      text = pattern.replace(/%([1-9])/gu, (_, digit: string) => {
        const at = Number(digit) - 1;
        const other = children(abstract, "lvl").find(
          (node) => (numberAttr(node, "ilvl") ?? 0) === at,
        );
        return numberWord(
          counts[at] ?? 1,
          attr(child(other, "numFmt"), "val") ?? "decimal",
        );
      });
    const hanging = numberAttr(child(level, "pPr", "ind"), "hanging") ?? 360;
    const look = {
      ...runs,
      ...this.#runLook([child(level, "rPr")]),
      ...(format === "bullet" ? { "font-family": "sans-serif" } : {}),
    };
    return `<span style="display:inline-block;text-indent:0;min-width:${(hanging * PX).toFixed(1)}px;${escapeHtml(cssText(look))}">${escapeHtml(text)}</span>`;
  }

  #drawing(node: XmlElement, partPath: string, width: number): string {
    const holder = children(node)[0];
    if (!holder) return "";
    const extent = child(holder, "extent");
    let wide = (numberAttr(extent, "cx") ?? 3_000_000) / 9_525;
    let tall = (numberAttr(extent, "cy") ?? 2_000_000) / 9_525;
    if (wide > width) {
      tall *= width / wide;
      wide = width;
    }
    const links = this.#reader.links(partPath);
    const chartNode = descendants(holder, "chart")[0];
    if (chartNode) {
      const chart = readChart(
        this.#reader,
        links.get(attr(chartNode, "id") ?? "")?.target,
        this.#theme,
      );
      return chart
        ? `<span class="g" style="width:${wide.toFixed(0)}px;height:${tall.toFixed(0)}px">${chartSvg(chart, wide, tall)}</span>`
        : "";
    }
    const blip = descendants(holder, "blip")[0];
    const link = links.get(attr(blip, "embed") ?? "");
    const url = link?.external ? undefined : this.#reader.picture(link?.target);
    const alt = attr(child(holder, "docPr"), "descr") ?? "Picture";
    const float =
      named(holder) === "anchor" && wide < width * 0.6
        ? ";float:right;margin:0 0 8px 14px"
        : "";
    return url
      ? `<img alt="" src="${url}" style="width:${wide.toFixed(0)}px;height:${tall.toFixed(0)}px;vertical-align:bottom${float}">`
      : `<span class="x" style="width:${wide.toFixed(0)}px;height:${tall.toFixed(0)}px">${escapeHtml(alt.slice(0, 120))}</span>`;
  }

  #runs(
    parent: XmlElement,
    base: readonly (XmlElement | undefined)[],
    partPath: string,
    width: number,
  ): string {
    let out = "";
    // Hidden words between a field's start and its shown answer.
    let field: { code: string; shown: boolean } | undefined;
    const walk = (holder: XmlElement, extra: Look): void => {
      for (const node of children(holder)) {
        const kind = named(node);
        if (kind === "r") {
          const style = attr(child(node, "rPr", "rStyle"), "val");
          const css = cssText({
            ...this.#runLook([
              ...base,
              ...this.#chain(style).map((entry) => child(entry, "rPr")),
              child(node, "rPr"),
            ]),
            ...(this.#openComments.size ? { background: "#FFF1C2" } : {}),
            ...extra,
          });
          let text = "";
          for (const part of children(node)) {
            switch (named(part)) {
              case "t":
                if (!field || field.shown)
                  text += escapeHtml(part.textContent ?? "");
                break;
              case "delText":
                text += escapeHtml(part.textContent ?? "");
                break;
              case "tab":
              case "ptab":
                text += '<span class="t"></span>';
                break;
              case "br":
                text +=
                  attr(part, "type") === "page"
                    ? '<span class="b"></span>'
                    : "<br>";
                break;
              case "noBreakHyphen":
                text += "\u2011";
                break;
              case "drawing":
                text += this.#drawing(part, partPath, width);
                break;
              case "footnoteReference":
              case "endnoteReference":
                text += `<sup>${escapeHtml(attr(part, "id") ?? "")}</sup>`;
                break;
              case "instrText":
                if (field) field.code += part.textContent ?? "";
                break;
              case "fldChar": {
                const type = attr(part, "fldCharType");
                if (type === "begin") field = { code: "", shown: false };
                else if (type === "separate" && field) {
                  const number = this.#pageField(field.code);
                  if (number !== undefined) text += escapeHtml(number);
                  else field.shown = true;
                } else if (type === "end") field = undefined;
                break;
              }
              default:
            }
          }
          if (text) out += `<span style="${escapeHtml(css)}">${text}</span>`;
        } else if (kind === "commentRangeStart")
          this.#openComments.add(attr(node, "id") ?? "");
        else if (kind === "commentRangeEnd") {
          const id = attr(node, "id") ?? "";
          this.#openComments.delete(id);
          const said = this.#comments.get(id);
          if (said)
            out += `<span class="c">${escapeHtml(`${said.author}: ${said.text}`)}</span>`;
        } else if (kind === "ins" || kind === "moveTo")
          walk(node, {
            ...extra,
            color: "#B42318",
            "text-decoration": "underline",
          });
        else if (kind === "del" || kind === "moveFrom")
          walk(node, {
            ...extra,
            color: "#B42318",
            "text-decoration": "line-through",
          });
        else if (kind === "fldSimple") {
          const number = this.#pageField(attr(node, "instr") ?? "");
          if (number === undefined) walk(node, extra);
          else out += `<span>${escapeHtml(number)}</span>`;
        } else if (kind === "sdt") {
          const content = child(node, "sdtContent");
          if (content) walk(content, extra);
        } else if (kind === "hyperlink" || kind === "smartTag")
          walk(node, extra);
      }
    };
    walk(parent, {});
    return out;
  }

  #pageField(code: string): string | undefined {
    const name = /^\s*(PAGE|NUMPAGES|SECTIONPAGES)\b/iu.exec(code)?.[1];
    if (!name) return undefined;
    return name.toUpperCase() === "PAGE"
      ? (this.#pageText?.page ?? "")
      : (this.#pageText?.total ?? "");
  }

  #paragraph(
    node: XmlElement,
    partPath: string,
    width: number,
    around: AroundCell = {},
  ): string {
    const own = child(node, "pPr");
    const styleId = attr(child(own, "pStyle"), "val") ?? this.#defaultParagraph;
    const chain = this.#chain(styleId);
    const first = this.#paragraphLook([
      ...chain.map((style) => child(style, "pPr")),
      own,
    ]);
    const listPr = first.list
      ? child(this.#listLevel(first.list).level, "pPr")
      : undefined;
    const { css, list } = this.#paragraphLook([
      this.#defaults.p,
      ...(around.p ?? []),
      ...chain.map((style) => child(style, "pPr")),
      listPr,
      own,
    ]);
    const runLayers = [
      this.#defaults.r,
      ...(around.r ?? []),
      ...chain.map((style) => child(style, "rPr")),
    ];
    const body = this.#runs(node, runLayers, partPath, width);
    const runs = this.#runLook(runLayers);
    const marker = list ? this.#marker(list, runs) : "";
    // Neighbours in the same style sit together when the style asks for it.
    const near =
      child(own, "contextualSpacing") ??
      chain
        .map((style) => child(style, "pPr", "contextualSpacing"))
        .findLast(Boolean);
    const next = node.nextSibling as XmlElement | null;
    const together =
      isOn(near) &&
      next?.nodeType === 1 &&
      attr(child(next, "pPr", "pStyle"), "val") === styleId;
    const breakAfter = child(own, "sectPr")
      ? attr(child(own, "sectPr", "type"), "val") !== "continuous"
      : false;
    // Word draws a border outside the text's edge; a page draws it inside.
    const outward: Record<string, string> = {};
    for (const side of ["left", "right"] as const) {
      const line = css[`border-${side}`];
      if (!line || line === "none") continue;
      const past = parseFloat(line) + parseFloat(css[`padding-${side}`] ?? "0");
      outward[`margin-${side}`] =
        `${(parseFloat(css[`margin-${side}`] ?? "0") - past).toFixed(1)}px`;
    }
    const look = {
      ...(css["font-size"] ? {} : { "font-size": runs["font-size"] ?? "" }),
      ...(runs["font-family"] ? { "font-family": runs["font-family"] } : {}),
      ...css,
      ...outward,
      ...(together ? { "margin-bottom": "0" } : {}),
    };
    return `<p style="${escapeHtml(cssText(look))}">${marker}${body || (marker ? "" : "&nbsp;")}</p>${breakAfter ? '<div class="b"></div>' : ""}`;
  }

  #table(node: XmlElement, partPath: string, width: number): string {
    const own = child(node, "tblPr");
    const styleId = attr(child(own, "tblStyle"), "val") ?? this.#defaultTable;
    const chain = this.#chain(styleId);
    const tables = [...chain.map((style) => child(style, "tblPr")), own];
    const pick = (...path: readonly string[]) =>
      tables.map((layer) => child(layer, ...path)).findLast(Boolean);
    const edges = tables.flatMap((layer) =>
      children(child(layer, "tblBorders")),
    );
    const edge = (name: string) =>
      border(edges.findLast((side) => named(side) === name));
    const padding = (name: string, usual: number) =>
      (numberAttr(pick("tblCellMar", name), "w") ?? usual) * PX;

    const grid = children(child(node, "tblGrid"), "gridCol").map(
      (col) => (numberAttr(col, "w") ?? 0) * PX,
    );
    const gridWidth = grid.reduce((sum, at) => sum + at, 0);
    const asked = pick("tblW");
    const askedWidth = numberAttr(asked, "w") ?? 0;
    const full =
      attr(asked, "type") === "pct"
        ? (askedWidth / 5_000) * width
        : attr(asked, "type") === "dxa" && askedWidth > 0
          ? askedWidth * PX
          : gridWidth || width;
    const wide = Math.min(full, width + 24);
    const fixed = grid.length > 0 && gridWidth > 0;
    const align = attr(pick("jc"), "val");
    const indent = (numberAttr(pick("tblInd"), "w") ?? 0) * PX;

    const conditional = (kind: string) =>
      chain.flatMap((style) =>
        children(style, "tblStylePr").filter(
          (part) => attr(part, "type") === kind,
        ),
      );
    const rowsIn: XmlElement[] = children(node).flatMap((entry) =>
      named(entry) === "tr"
        ? [entry]
        : named(entry) === "sdt"
          ? children(child(entry, "sdtContent"), "tr")
          : [],
    );
    const look = pick("tblLook");
    const lookBits = parseInt(attr(look, "val") ?? "04A0", 16);
    const firstRow =
      attr(look, "firstRow") !== undefined
        ? attr(look, "firstRow") === "1"
        : Boolean(lookBits & 0x20);
    const banded =
      attr(look, "noHBand") !== undefined
        ? attr(look, "noHBand") !== "1"
        : !(lookBits & 0x200);

    // Cells merged downwards: count how far each one runs.
    const starts = rowsIn.map((row) => {
      let column = 0;
      return children(row, "tc").map((cell) => {
        const at = column;
        column += numberAttr(child(cell, "tcPr", "gridSpan"), "val") ?? 1;
        const merge = child(cell, "tcPr", "vMerge");
        return {
          at,
          cell,
          merged: merge
            ? attr(merge, "val") === "restart"
              ? "start"
              : "on"
            : "",
        };
      });
    });
    let headed = true;
    const head: string[] = [];
    const body: string[] = [];
    rowsIn.forEach((row, rowIndex) => {
      const rowPr = child(row, "trPr");
      const isHead = isOn(child(rowPr, "tblHeader")) === true;
      const parts = [
        ...(banded
          ? conditional(
              (rowIndex - (firstRow ? 1 : 0)) % 2 === 0
                ? "band1Horz"
                : "band2Horz",
            )
          : []),
        ...(firstRow && rowIndex === 0 ? conditional("firstRow") : []),
      ];
      const cells = starts[rowIndex]!.map(({ at, cell, merged }, index) => {
        if (merged === "on") return "";
        const cellPr = child(cell, "tcPr");
        const span = numberAttr(child(cellPr, "gridSpan"), "val") ?? 1;
        let down = 1;
        if (merged === "start")
          while (
            starts[rowIndex + down]?.some(
              (other) => other.at === at && other.merged === "on",
            )
          )
            down += 1;
        const css: Record<string, string> = {};
        const last = index === starts[rowIndex]!.length - 1;
        const outer: Readonly<Record<string, string>> = {
          bottom: rowIndex + down >= rowsIn.length ? "bottom" : "insideH",
          left: at === 0 ? "left" : "insideV",
          right: last ? "right" : "insideV",
          top: rowIndex === 0 ? "top" : "insideH",
        };
        for (const side of ["top", "right", "bottom", "left"]) {
          const drawn =
            border(child(cellPr, "tcBorders", side)) ??
            parts
              .map((part) => border(child(part, "tcPr", "tcBorders", side)))
              .findLast(Boolean) ??
            edge(outer[side]!);
          if (drawn && drawn.css !== "none") css[`border-${side}`] = drawn.css;
          const usual = side === "left" || side === "right" ? 108 : 0;
          css[`padding-${side}`] = `${(
            (numberAttr(child(cellPr, "tcMar", side), "w") ??
              padding(side, usual) / PX) * PX
          ).toFixed(1)}px`;
        }
        const fill =
          hexColor(attr(child(cellPr, "shd"), "fill")) ??
          parts
            .map((part) => hexColor(attr(child(part, "tcPr", "shd"), "fill")))
            .findLast(Boolean) ??
          chain
            .map((style) => hexColor(attr(child(style, "tcPr", "shd"), "fill")))
            .findLast(Boolean);
        if (fill) css["background"] = `#${fill}`;
        const valign = attr(child(cellPr, "vAlign"), "val");
        css["vertical-align"] =
          valign === "center"
            ? "middle"
            : valign === "bottom"
              ? "bottom"
              : "top";
        const inner =
          (fixed
            ? grid.slice(at, at + span).reduce((sum, w) => sum + w, 0)
            : wide / Math.max(1, starts[rowIndex]!.length)) - 12;
        const content = this.#flow(cell, partPath, Math.max(40, inner), {
          p: [
            ...chain.map((style) => child(style, "pPr")),
            ...parts.map((part) => child(part, "pPr")),
          ],
          r: [
            ...chain.map((style) => child(style, "rPr")),
            ...parts.map((part) => child(part, "rPr")),
          ],
        });
        return `<td${span > 1 ? ` colspan="${span}"` : ""}${down > 1 ? ` rowspan="${down}"` : ""} style="${escapeHtml(cssText(css))}">${content}</td>`;
      });
      const height = (numberAttr(child(rowPr, "trHeight"), "val") ?? 0) * PX;
      const drawn = `<tr${height ? ` style="height:${height.toFixed(0)}px"` : ""}>${cells.join("")}</tr>`;
      headed &&= isHead;
      (headed ? head : body).push(drawn);
    });
    const margin =
      align === "center"
        ? "0 auto"
        : align === "right" || align === "end"
          ? "0 0 0 auto"
          : `0 0 0 ${indent.toFixed(1)}px`;
    return `<table style="width:${wide.toFixed(0)}px;margin:${margin};table-layout:${fixed ? "fixed" : "auto"}">${fixed ? `<colgroup>${grid.map((w) => `<col style="width:${((w / gridWidth) * 100).toFixed(2)}%">`).join("")}</colgroup>` : ""}${head.length > 0 ? `<thead>${head.join("")}</thead>` : ""}<tbody>${body.join("")}</tbody></table>`;
  }

  #flow(
    parent: XmlElement,
    partPath: string,
    width: number,
    around: AroundCell = {},
  ): string {
    let out = "";
    for (const node of children(parent)) {
      this.#blocks += 1;
      if (this.#blocks > MAX_BLOCKS) break;
      const kind = named(node);
      if (kind === "p") out += this.#paragraph(node, partPath, width, around);
      else if (kind === "tbl") out += this.#table(node, partPath, width);
      else if (kind === "sdt") {
        const content = child(node, "sdtContent");
        if (content) out += this.#flow(content, partPath, width, around);
      }
    }
    return out;
  }

  part(
    path: string | undefined,
    width: number,
    text?: { readonly page: string; readonly total: string },
  ): string {
    const root = this.#reader.xml(path);
    if (!root || !path) return "";
    this.#pageText = text;
    const body = named(root) === "document" ? child(root, "body") : root;
    return body ? this.#flow(body, path, width) : "";
  }
}

const MAX_COUNTED_PAGES = 21;
const COUNTER_SCALE = 0.2;

export function drawWordFile(reader: PackageReader): WordPreviewV1 {
  const path =
    reader.linkOfType("_rels/.rels", "officeDocument") ?? "word/document.xml";
  const root = reader.xml(path);
  if (!root) throw new Error("The document has no readable text.");
  const drawer = new WordDrawer(reader, path);
  const sections = descendants(root, "sectPr");
  const section = sections[0];
  const size = child(section, "pgSz");
  const margins = child(section, "pgMar");
  const twips = (node: XmlElement | undefined, name: string, usual: number) =>
    Math.max(0, numberAttr(node, name) ?? usual) * PX;
  const width = Math.min(1_800, Math.max(300, twips(size, "w", 11_906)));
  const height = Math.min(1_800, Math.max(300, twips(size, "h", 16_838)));
  const [top, right, bottom, left] = [
    twips(margins, "top", 1_440),
    twips(margins, "right", 1_440),
    twips(margins, "bottom", 1_440),
    twips(margins, "left", 1_440),
  ];
  const wide = Math.max(120, width - left - right);
  const tall = Math.max(120, height - top - bottom);
  const body = drawer.part(path, wide);

  const links = reader.links(path);
  const first = isOn(child(section, "titlePg")) === true;
  const furniture = (kind: "footer" | "header", type: string) => {
    const link = children(section, `${kind}Reference`).find(
      (node) => (attr(node, "type") ?? "default") === type,
    );
    return links.get(attr(link, "id") ?? "")?.target;
  };
  const css = `p{margin:0;overflow-wrap:break-word}table{border-collapse:collapse;border-spacing:0}td{padding:0}tr{break-inside:avoid}thead{display:table-header-group}
.d{position:absolute;overflow:hidden;font-family:${fontStack("Calibri")};font-size:14.67px;line-height:1.22;color:#000}
.f{height:${tall.toFixed(1)}px;width:${wide.toFixed(1)}px;column-width:${wide.toFixed(1)}px;column-gap:${width.toFixed(1)}px;column-fill:auto;orphans:2;widows:2}
.h{position:absolute;left:${left.toFixed(1)}px;width:${wide.toFixed(1)}px;font-family:${fontStack("Calibri")};font-size:14.67px;line-height:1.22;color:#000}
.t{display:inline-block;width:34px}.b{display:block;break-after:column;height:0}.g{display:inline-block;overflow:hidden;text-indent:0;vertical-align:bottom}
.c{display:inline-block;margin:0 4px;padding:1px 6px;border-radius:4px;background:#FFF1C2;color:#6B4E00;font:italic 11px/1.4 ${fontStack("Calibri")};vertical-align:baseline}
.x{display:inline-flex;align-items:center;justify-content:center;background:#F1F5F9;color:#64748B;font-size:12px;text-indent:0;padding:8px;text-align:center}`;
  // The window shows the page and its margins, so nothing is trimmed early.
  const flow = (index: number) =>
    `<div class="d" style="left:0;top:${top.toFixed(1)}px;width:${width.toFixed(1)}px;height:${(tall + 1).toFixed(1)}px"><div class="f" style="margin-left:${left.toFixed(1)}px;transform:translateX(${(-index * (wide + width)).toFixed(1)}px)">${body}</div></div>`;

  const step = (wide + width) * COUNTER_SCALE;
  return {
    counter: previewPage(
      {
        height: Math.ceil(tall * COUNTER_SCALE),
        width: Math.ceil(step * MAX_COUNTED_PAGES),
      },
      css,
      `<div style="position:absolute;left:0;top:0;width:${wide.toFixed(1)}px;transform:scale(${COUNTER_SCALE});transform-origin:0 0"><div class="f" style="font-family:${escapeHtml(fontStack("Calibri").replace(/"/gu, "'"))};font-size:14.67px;line-height:1.22">${body}</div></div>`,
    ),
    counterPages: MAX_COUNTED_PAGES,
    page(index, total) {
      const type = first && index === 0 ? "first" : "default";
      const text = { page: String(index + 1), total: String(total) };
      const header = drawer.part(furniture("header", type), wide, text);
      const footer = drawer.part(furniture("footer", type), wide, text);
      return previewPage(
        { height: Math.round(height), width: Math.round(width) },
        css,
        `${flow(index)}${header ? `<div class="h" style="top:${twips(margins, "header", 720).toFixed(1)}px">${header}</div>` : ""}${footer ? `<div class="h" style="bottom:${twips(margins, "footer", 720).toFixed(1)}px">${footer}</div>` : ""}`,
      );
    },
  };
}
