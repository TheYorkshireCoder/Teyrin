/*
 * Draws PowerPoint slides from the file itself: every shape where it sits,
 * with its own fill, words, tables, pictures and charts, and with whatever
 * the layout and master behind the slide add.
 */
import { chartSvg, readChart } from "./chart-read.js";
import {
  attr,
  child,
  children,
  cssColor,
  descendants,
  drawnColor,
  escapeHtml,
  fontStack,
  named,
  numberAttr,
  previewPage,
  readTheme,
  type OfficePreviewPageV1,
  type PackageReader,
  type ThemeV1,
  type XmlElement,
} from "./package.js";

const EMU = 1 / 9_525;
const MAX_SHAPES = 800;

interface Box {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

interface Layer {
  readonly path: string;
  readonly root: XmlElement;
  readonly theme: ThemeV1;
}

/** How a group's own measurements map on to the slide. */
interface Mapping {
  readonly dx: number;
  readonly dy: number;
  readonly sx: number;
  readonly sy: number;
}

const FLAT: Mapping = { dx: 0, dy: 0, sx: 1, sy: 1 };

function fillCss(
  holder: XmlElement | undefined,
  theme: ThemeV1,
): string | undefined {
  if (!holder) return undefined;
  if (child(holder, "noFill")) return "none";
  const solid = drawnColor(child(holder, "solidFill"), theme);
  if (solid) return cssColor(solid);
  const gradient = child(holder, "gradFill");
  if (gradient) {
    const stops = children(child(gradient, "gsLst"), "gs")
      .map((stop) => {
        const color = drawnColor(stop, theme);
        return (
          color && {
            at: (numberAttr(stop, "pos") ?? 0) / 1_000,
            css: cssColor(color),
          }
        );
      })
      .filter((stop) => stop !== undefined)
      .sort((a, b) => a.at - b.at);
    if (stops.length > 1)
      return `linear-gradient(${((numberAttr(child(gradient, "lin"), "ang") ?? 5_400_000) / 60_000 + 90).toFixed(0)}deg,${stops.map((stop) => `${stop.css} ${stop.at.toFixed(0)}%`).join(",")})`;
    return stops[0]?.css;
  }
  const pattern = drawnColor(child(holder, "pattFill", "bgClr"), theme);
  return pattern && cssColor(pattern);
}

function lineCss(
  line: XmlElement | undefined,
  theme: ThemeV1,
):
  | { readonly color: string; readonly dash: string; readonly width: number }
  | undefined {
  const color = drawnColor(child(line, "solidFill"), theme);
  if (!color) return undefined;
  const dash = attr(child(line, "prstDash"), "val") ?? "solid";
  return {
    color: cssColor(color),
    dash: /dash/iu.test(dash)
      ? "dashed"
      : /dot/iu.test(dash)
        ? "dotted"
        : "solid",
    width: Math.max(0.75, (numberAttr(line, "w") ?? 9_525) * EMU),
  };
}

const POLYGONS: Readonly<Record<string, string>> = {
  chevron: "0 0,75% 0,100% 50%,75% 100%,0 100%,25% 50%",
  diamond: "50% 0,100% 50%,50% 100%,0 50%",
  downArrow: "25% 0,75% 0,75% 50%,100% 50%,50% 100%,0 50%,25% 50%",
  hexagon: "25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%",
  homePlate: "0 0,75% 0,100% 50%,75% 100%,0 100%",
  leftArrow: "0 50%,50% 0,50% 25%,100% 25%,100% 75%,50% 75%,50% 100%",
  parallelogram: "25% 0,100% 0,75% 100%,0 100%",
  rightArrow: "0 25%,50% 25%,50% 0,100% 50%,50% 100%,50% 75%,0 75%",
  rtTriangle: "0 0,100% 100%,0 100%",
  trapezoid: "25% 0,75% 0,100% 100%,0 100%",
  triangle: "50% 0,100% 100%,0 100%",
  upArrow: "50% 0,100% 50%,75% 50%,75% 100%,25% 100%,25% 50%,0 50%",
};

class SlideDrawer {
  readonly #reader: PackageReader;
  readonly #layers: readonly Layer[];
  readonly #number: number;
  #shapes = 0;

  constructor(
    reader: PackageReader,
    /** The slide, then its layout, then its master. */
    layers: readonly Layer[],
    number: number,
  ) {
    this.#reader = reader;
    this.#layers = layers;
    this.#number = number;
  }

  get #theme(): ThemeV1 {
    return this.#layers[0]!.theme;
  }

  background(): string {
    for (const layer of this.#layers) {
      const bg = child(layer.root, "cSld", "bg");
      if (!bg) continue;
      const own = child(bg, "bgPr");
      const css = fillCss(own, this.#theme);
      if (css && css !== "none") return css;
      const blip = child(own, "blipFill", "blip");
      const url = blip && this.#picture(blip, layer.path);
      if (url) return `center/cover url(${url})`;
      const ref = drawnColor(child(bg, "bgRef"), this.#theme);
      if (ref) return cssColor(ref);
    }
    return "#FFFFFF";
  }

  #picture(blip: XmlElement, path: string): string | undefined {
    const link = this.#reader.links(path).get(attr(blip, "embed") ?? "");
    return link?.external ? undefined : this.#reader.picture(link?.target);
  }

  draw(): string {
    const [slide, layout, master] = this.#layers;
    const showsMaster = (layer: Layer | undefined) =>
      attr(layer?.root, "showMasterSp") !== "0";
    const parts: string[] = [];
    if (master && showsMaster(slide) && showsMaster(layout))
      parts.push(this.#tree(master, true));
    if (layout && showsMaster(slide)) parts.push(this.#tree(layout, true));
    if (slide) parts.push(this.#tree(slide, false));
    return parts.join("");
  }

  #tree(layer: Layer, behind: boolean): string {
    return this.#items(
      child(layer.root, "cSld", "spTree"),
      layer,
      behind,
      FLAT,
    );
  }

  #items(
    holder: XmlElement | undefined,
    layer: Layer,
    behind: boolean,
    mapping: Mapping,
  ): string {
    let out = "";
    for (const node of children(holder)) {
      this.#shapes += 1;
      if (this.#shapes > MAX_SHAPES) break;
      const kind = named(node);
      const place = descendants(children(node)[0], "ph")[0];
      // A layout's placeholders only say where the slide's words go.
      if (behind && place) continue;
      const hidden = attr(
        children(children(node)[0]).find((at) => named(at) === "cNvPr"),
        "hidden",
      );
      if (hidden === "1" || hidden === "true") continue;
      if (kind === "sp" || kind === "cxnSp")
        out += this.#shape(node, layer, mapping, place);
      else if (kind === "pic") out += this.#pic(node, layer, mapping, place);
      else if (kind === "graphicFrame")
        out += this.#frame(node, layer, mapping);
      else if (kind === "grpSp") {
        const xfrm = child(node, "grpSpPr", "xfrm");
        const off = child(xfrm, "off");
        const ext = child(xfrm, "ext");
        const inOff = child(xfrm, "chOff");
        const inExt = child(xfrm, "chExt");
        const sx =
          (numberAttr(ext, "cx") ?? 1) / (numberAttr(inExt, "cx") || 1);
        const sy =
          (numberAttr(ext, "cy") ?? 1) / (numberAttr(inExt, "cy") || 1);
        out += this.#items(node, layer, behind, {
          dx:
            mapping.dx +
            mapping.sx *
              ((numberAttr(off, "x") ?? 0) -
                sx * (numberAttr(inOff, "x") ?? 0)),
          dy:
            mapping.dy +
            mapping.sy *
              ((numberAttr(off, "y") ?? 0) -
                sy * (numberAttr(inOff, "y") ?? 0)),
          sx: mapping.sx * sx,
          sy: mapping.sy * sy,
        });
      } else if (kind === "AlternateContent") {
        const choice = child(node, "Fallback") ?? child(node, "Choice");
        if (choice) out += this.#items(choice, layer, behind, mapping);
      }
    }
    return out;
  }

  /** The matching placeholders on the layout and master, nearest first. */
  #inherited(place: XmlElement | undefined): XmlElement[] {
    if (!place) return [];
    const plain = (type: string | undefined) =>
      type === "ctrTitle" ? "title" : (type ?? "body");
    const type = plain(attr(place, "type"));
    const index = attr(place, "idx");
    return this.#layers.slice(1).flatMap((layer) => {
      const shapes = children(child(layer.root, "cSld", "spTree")).map(
        (node) => ({ node, ph: descendants(children(node)[0], "ph")[0] }),
      );
      const match =
        shapes.find(
          ({ ph }) => ph && index !== undefined && attr(ph, "idx") === index,
        ) ??
        shapes.find(
          ({ ph }) =>
            ph &&
            (plain(attr(ph, "type")) === type ||
              (/^(?:subTitle|obj)$/u.test(type) &&
                plain(attr(ph, "type")) === "body")),
        );
      return match ? [match.node] : [];
    });
  }

  #box(xfrm: XmlElement | undefined, mapping: Mapping): Box | undefined {
    const off = child(xfrm, "off");
    const ext = child(xfrm, "ext");
    if (!off || !ext) return undefined;
    return {
      height: (numberAttr(ext, "cy") ?? 0) * mapping.sy * EMU,
      left: ((numberAttr(off, "x") ?? 0) * mapping.sx + mapping.dx) * EMU,
      top: ((numberAttr(off, "y") ?? 0) * mapping.sy + mapping.dy) * EMU,
      width: (numberAttr(ext, "cx") ?? 0) * mapping.sx * EMU,
    };
  }

  #at(box: Box, xfrm: XmlElement | undefined): string {
    const turn = (numberAttr(xfrm, "rot") ?? 0) / 60_000;
    const flips = [
      turn ? `rotate(${turn.toFixed(2)}deg)` : "",
      attr(xfrm, "flipH") === "1" ? "scaleX(-1)" : "",
      attr(xfrm, "flipV") === "1" ? "scaleY(-1)" : "",
    ].filter(Boolean);
    return `left:${box.left.toFixed(2)}px;top:${box.top.toFixed(2)}px;width:${box.width.toFixed(2)}px;height:${box.height.toFixed(2)}px${flips.length > 0 ? `;transform:${flips.join(" ")}` : ""}`;
  }

  #shape(
    node: XmlElement,
    layer: Layer,
    mapping: Mapping,
    place: XmlElement | undefined,
  ): string {
    const from = this.#inherited(place);
    const props = child(node, "spPr");
    const xfrm = [node, ...from]
      .map((at) => child(at, "spPr", "xfrm"))
      .find(Boolean);
    const box = this.#box(xfrm, mapping);
    if (!box) return "";
    const theme = this.#theme;
    const style = child(node, "style");
    const styled = (name: string) => {
      const ref = child(style, name);
      const color = (numberAttr(ref, "idx") ?? 0) > 0 && drawnColor(ref, theme);
      return color ? cssColor(color) : undefined;
    };
    const fill =
      [node, ...from]
        .map((at) => fillCss(child(at, "spPr"), theme))
        .find(Boolean) ?? styled("fillRef");
    const lineNode = child(props, "ln");
    const lineColor = styled("lnRef");
    const line = child(lineNode, "noFill")
      ? undefined
      : (lineCss(lineNode, theme) ??
        (lineColor
          ? { color: lineColor, dash: "solid", width: 1 }
          : undefined));
    const geometry = attr(child(props, "prstGeom"), "prst") ?? "rect";

    if (
      named(node) === "cxnSp" ||
      geometry === "line" ||
      /Connector/u.test(geometry)
    ) {
      if (!line) return "";
      const wide = Math.max(1, box.width);
      const tall = Math.max(1, box.height);
      return `<svg class="s" style="${this.#at({ ...box, height: tall, width: wide }, xfrm)};overflow:visible" viewBox="0 0 ${wide.toFixed(2)} ${tall.toFixed(2)}"><line x1="0" y1="0" x2="${box.width.toFixed(2)}" y2="${box.height.toFixed(2)}" stroke="${line.color}" stroke-width="${line.width.toFixed(2)}"${line.dash === "solid" ? "" : ' stroke-dasharray="6 4"'}/></svg>`;
    }

    let look = "";
    if (fill && fill !== "none") look += `;background:${fill}`;
    const polygon = POLYGONS[geometry];
    if (polygon) look += `;clip-path:polygon(${polygon})`;
    else {
      if (geometry === "ellipse") look += ";border-radius:50%";
      else if (/^(?:round|flowChartTerminator)/u.test(geometry)) {
        const guide = children(child(props, "prstGeom", "avLst"), "gd")[0];
        const share =
          Number(
            /val\s+(-?\d+)/u.exec(attr(guide, "fmla") ?? "")?.[1] ?? 16_667,
          ) / 100_000;
        look += `;border-radius:${(Math.min(0.5, Math.max(0, share)) * Math.min(box.width, box.height)).toFixed(1)}px`;
      }
      if (line)
        look += `;border:${line.width.toFixed(2)}px ${line.dash} ${line.color}`;
    }
    const shade = child(props, "effectLst", "outerShdw");
    if (shade && !polygon) look += ";box-shadow:0 2px 8px rgba(15,23,42,.18)";
    const at = this.#at(box, xfrm);
    const words = child(node, "txBody")
      ? this.#text(
          node,
          from,
          place,
          layer,
          drawnColor(child(style, "fontRef"), theme),
        )
      : "";
    const drawn = look ? `<div class="s" style="${at}${look}"></div>` : "";
    return `${drawn}${words ? `<div class="s" style="${at}">${words}</div>` : ""}`;
  }

  #pic(
    node: XmlElement,
    layer: Layer,
    mapping: Mapping,
    place: XmlElement | undefined,
  ): string {
    const xfrm = [node, ...this.#inherited(place)]
      .map((at) => child(at, "spPr", "xfrm"))
      .find(Boolean);
    const box = this.#box(xfrm, mapping);
    if (!box) return "";
    const blip = child(node, "blipFill", "blip");
    const url = blip && this.#picture(blip, layer.path);
    const round = attr(child(node, "spPr", "prstGeom"), "prst");
    const at = `${this.#at(box, xfrm)};overflow:hidden${round === "ellipse" ? ";border-radius:50%" : round === "roundRect" ? ";border-radius:16px" : ""}`;
    if (!url)
      return `<div class="s x" style="${at}">${escapeHtml((attr(child(children(node)[0], "cNvPr"), "descr") ?? "Picture").slice(0, 120))}</div>`;
    const crop = child(node, "blipFill", "srcRect");
    const side = (name: string) =>
      Math.min(0.95, Math.max(0, (numberAttr(crop, name) ?? 0) / 100_000));
    const [l, t, r, b] = [side("l"), side("t"), side("r"), side("b")];
    const wide = 1 / Math.max(0.05, 1 - l - r);
    const tall = 1 / Math.max(0.05, 1 - t - b);
    return `<div class="s" style="${at}"><img alt="" src="${url}" style="position:absolute;width:${(wide * 100).toFixed(2)}%;height:${(tall * 100).toFixed(2)}%;left:${(-l * wide * 100).toFixed(2)}%;top:${(-t * tall * 100).toFixed(2)}%"></div>`;
  }

  #frame(node: XmlElement, layer: Layer, mapping: Mapping): string {
    const xfrm = child(node, "xfrm");
    const box = this.#box(xfrm, mapping);
    if (!box) return "";
    const chartNode = descendants(child(node, "graphic"), "chart")[0];
    if (chartNode) {
      const chart = readChart(
        this.#reader,
        this.#reader.links(layer.path).get(attr(chartNode, "id") ?? "")?.target,
        this.#theme,
      );
      if (!chart) return "";
      const dark = isDark(this.background());
      // Drawn smaller and enlarged, so the words suit a slide.
      return `<div class="s" style="${this.#at(box, xfrm)};background:${chart.background ?? "none"}">${chartSvg(chart, box.width * 0.62, box.height * 0.62, { dark })}</div>`;
    }
    const table = descendants(child(node, "graphic"), "tbl")[0];
    return table ? this.#table(table, box, layer) : "";
  }

  #table(table: XmlElement, box: Box, layer: Layer): string {
    const theme = this.#theme;
    const grid = children(child(table, "tblGrid"), "gridCol").map(
      (col) => (numberAttr(col, "w") ?? 0) * EMU,
    );
    const pr = child(table, "tblPr");
    const styled = Boolean(child(pr, "tableStyleId"));
    const flag = (name: string) => styled && attr(pr, name) === "1";
    const rows = children(table, "tr").map((row, rowIndex) => {
      const header = flag("firstRow") && rowIndex === 0;
      const cells = children(row, "tc").map((cell) => {
        if (attr(cell, "hMerge") === "1" || attr(cell, "vMerge") === "1")
          return "";
        const cellPr = child(cell, "tcPr");
        const pad = (name: string, usual: number) =>
          ((numberAttr(cellPr, name) ?? usual) * EMU).toFixed(1);
        const css = [
          `padding:${pad("marT", 45_720)}px ${pad("marR", 91_440)}px ${pad("marB", 45_720)}px ${pad("marL", 91_440)}px`,
          `vertical-align:${attr(cellPr, "anchor") === "ctr" ? "middle" : attr(cellPr, "anchor") === "b" ? "bottom" : "top"}`,
        ];
        const fill =
          fillCss(cellPr, theme) ??
          (header
            ? `#${theme["accent1"]}`
            : flag("bandRow") && rowIndex % 2 === 1
              ? cssColor({ alpha: 0.12, hex: theme["accent1"]! })
              : undefined);
        if (fill && fill !== "none") css.push(`background:${fill}`);
        for (const [name, side] of [
          ["lnL", "left"],
          ["lnR", "right"],
          ["lnT", "top"],
          ["lnB", "bottom"],
        ] as const) {
          const line = lineCss(child(cellPr, name), theme);
          if (line)
            css.push(
              `border-${side}:${line.width.toFixed(2)}px ${line.dash} ${line.color}`,
            );
        }
        const span = numberAttr(cell, "gridSpan") ?? 1;
        const down = numberAttr(cell, "rowSpan") ?? 1;
        const words = this.#paragraphs(child(cell, "txBody"), [], layer, {
          ...(header ? { color: "#FFFFFF" } : {}),
          size: 18,
        });
        return `<td${span > 1 ? ` colspan="${span}"` : ""}${down > 1 ? ` rowspan="${down}"` : ""} style="${css.join(";")}${header ? ";font-weight:700" : ""}">${words}</td>`;
      });
      return `<tr style="height:${((numberAttr(row, "h") ?? 0) * EMU).toFixed(1)}px">${cells.join("")}</tr>`;
    });
    return `<div class="s" style="left:${box.left.toFixed(2)}px;top:${box.top.toFixed(2)}px;width:${box.width.toFixed(2)}px"><table style="width:${grid.reduce((sum, w) => sum + w, 0).toFixed(1)}px"><colgroup>${grid.map((w) => `<col style="width:${w.toFixed(1)}px">`).join("")}</colgroup>${rows.join("")}</table></div>`;
  }

  #text(
    node: XmlElement,
    from: readonly XmlElement[],
    place: XmlElement | undefined,
    layer: Layer,
    styled: ReturnType<typeof drawnColor>,
  ): string {
    const body = child(node, "txBody");
    const holders = [body, ...from.map((at) => child(at, "txBody"))];
    const frames = holders.map((at) => child(at, "bodyPr"));
    const get = (name: string) =>
      frames.map((frame) => attr(frame, name)).find((at) => at !== undefined);
    const inset = (name: string, usual: number) =>
      (Number(get(name) ?? usual) * EMU).toFixed(1);
    const anchor = get("anchor");
    const fit = child(frames[0], "normAutofit");
    const scale = (numberAttr(fit, "fontScale") ?? 100_000) / 100_000;

    const master = this.#layers[2]?.root;
    const type = attr(place, "type");
    const styles = child(master, "txStyles");
    const lists = [
      child(body, "lstStyle"),
      ...from.map((at) => child(at, "txBody", "lstStyle")),
      place
        ? child(
            styles,
            type === "title" || type === "ctrTitle"
              ? "titleStyle"
              : /^(?:dt|ftr|sldNum)$/u.test(type ?? "")
                ? "otherStyle"
                : "bodyStyle",
          )
        : undefined,
    ].filter((at) => at !== undefined);
    const words = this.#paragraphs(body, lists, layer, {
      ...(styled ? { color: cssColor(styled) } : {}),
      scale,
      size: 18,
    });
    if (!words) return "";
    return `<div class="w" style="padding:${inset("tIns", 45_720)}px ${inset("rIns", 91_440)}px ${inset("bIns", 45_720)}px ${inset("lIns", 91_440)}px;justify-content:${anchor === "ctr" ? "center" : anchor === "b" ? "flex-end" : "flex-start"}${get("wrap") === "none" ? ";white-space:nowrap" : ""}">${words}</div>`;
  }

  #paragraphs(
    body: XmlElement | undefined,
    lists: readonly XmlElement[],
    layer: Layer,
    usual: {
      readonly color?: string;
      readonly scale?: number;
      readonly size: number;
    },
  ): string {
    const theme = this.#theme;
    const counts: number[] = [];
    let any = false;
    const out = children(body, "p").map((p) => {
      const own = child(p, "pPr");
      const level = Math.min(8, numberAttr(own, "lvl") ?? 0);
      const levels = [
        own,
        ...lists.map((list) => child(list, `lvl${level + 1}pPr`)),
      ].filter((at) => at !== undefined);
      const get = (name: string) =>
        levels.map((at) => attr(at, name)).find((at) => at !== undefined);
      const part = (...names: readonly string[]) =>
        levels
          .map((at) => children(at).find((node) => names.includes(named(node))))
          .find(Boolean);
      const defaults = levels
        .map((at) => child(at, "defRPr"))
        .filter((at) => at !== undefined);

      const runLook = (rPr: XmlElement | undefined) => {
        const layers = [rPr, ...defaults].filter((at) => at !== undefined);
        const value = (name: string) =>
          layers.map((at) => attr(at, name)).find((at) => at !== undefined);
        const size =
          (Number(value("sz") ?? usual.size * 100) / 100) * (usual.scale ?? 1);
        const color = layers
          .map((at) => drawnColor(child(at, "solidFill"), theme))
          .find(Boolean);
        let font = layers
          .map((at) => attr(child(at, "latin"), "typeface"))
          .find(Boolean);
        if (!font || font === "+mn-lt") font = theme["minorFont"];
        else if (font === "+mj-lt") font = theme["majorFont"];
        const on = (name: string) => /^(?:1|true)$/u.test(value(name) ?? "");
        const lines = [
          (value("u") ?? "none") !== "none" && "underline",
          (value("strike") ?? "noStrike") !== "noStrike" && "line-through",
        ].filter(Boolean);
        const raise = Number(value("baseline") ?? 0);
        return {
          css: [
            `font-size:${((size * 4) / 3).toFixed(2)}px`,
            `color:${color ? cssColor(color) : (usual.color ?? `#${theme["dk1"]}`)}`,
            `font-family:${fontStack(font).replace(/"/gu, "'")}`,
            on("b") ? "font-weight:700" : "",
            on("i") ? "font-style:italic" : "",
            lines.length > 0 ? `text-decoration:${lines.join(" ")}` : "",
            raise
              ? `vertical-align:${raise > 0 ? "super" : "sub"};font-size:0.66em`
              : "",
            attr(rPr, "cap") === "all" ? "text-transform:uppercase" : "",
          ]
            .filter(Boolean)
            .join(";"),
          size,
        };
      };

      let words = "";
      let size = 0;
      for (const run of children(p)) {
        const kind = named(run);
        if (kind === "br") words += "<br>";
        else if (kind === "r" || kind === "fld") {
          const look = runLook(child(run, "rPr"));
          size = Math.max(size, look.size);
          const text =
            kind === "fld" && attr(run, "type") === "slidenum"
              ? String(this.#number)
              : (child(run, "t")?.textContent ?? "");
          if (text) any = true;
          words += `<span style="${escapeHtml(look.css)}">${escapeHtml(text)}</span>`;
        }
      }
      const first = runLook(child(children(p, "r")[0], "rPr"));
      if (!size) size = runLook(child(p, "endParaRPr")).size;
      const pixels = (size * 4) / 3;
      const gap = (name: string) => {
        const node = part(name);
        const share = numberAttr(child(node, "spcPct"), "val");
        const points = numberAttr(child(node, "spcPts"), "val");
        return points !== undefined
          ? (points / 75).toFixed(1)
          : ((pixels * (share ?? 0)) / 100_000).toFixed(1);
      };
      const lineNode = part("lnSpc");
      const linePoints = numberAttr(child(lineNode, "spcPts"), "val");
      const lineShare =
        (numberAttr(child(lineNode, "spcPct"), "val") ?? 100_000) / 100_000;
      const left = Number(get("marL") ?? 0) * EMU;
      const indent = Number(get("indent") ?? 0) * EMU;
      const align = get("algn");

      let marker = "";
      const bullet = part("buNone", "buChar", "buAutoNum", "buBlip");
      if (words && bullet && named(bullet) !== "buNone") {
        const numbered = named(bullet) === "buAutoNum";
        counts.length = level + 1;
        counts[level] =
          (counts[level] ?? (numberAttr(bullet, "startAt") ?? 1) - 1) + 1;
        const sign = numbered
          ? `${counts[level]}.`
          : (attr(bullet, "char") ?? "•").replace(/[\uE000-\uF8FF§]/gu, "•");
        const color = drawnColor(part("buClr"), theme);
        marker = `<span style="${escapeHtml(first.css)};display:inline-block;text-indent:0;min-width:${Math.max(0, -indent).toFixed(1)}px${color ? `;color:${cssColor(color)}` : ""}${numbered ? "" : ";font-family:Arial,sans-serif;font-weight:400"}">${escapeHtml(sign)}</span>`;
      }
      return `<p style="margin:${gap("spcBef")}px 0 ${gap("spcAft")}px ${left.toFixed(1)}px;text-indent:${(marker ? indent : 0).toFixed(1)}px;line-height:${linePoints ? `${(linePoints / 75).toFixed(1)}px` : (lineShare * 1.2).toFixed(3)};font-size:${pixels.toFixed(2)}px;text-align:${align === "ctr" ? "center" : align === "r" ? "right" : align === "just" ? "justify" : "left"}">${marker}${words || "&nbsp;"}</p>`;
    });
    return any ? out.join("") : "";
  }
}

function isDark(css: string): boolean {
  const hex = /^#([0-9A-F]{6})/iu.exec(css)?.[1];
  if (!hex) return false;
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
  return r! * 0.299 + g! * 0.587 + b! * 0.114 < 110;
}

export function slidePreviewPages(
  reader: PackageReader,
  maxPages: number,
): OfficePreviewPageV1[] {
  const path =
    reader.linkOfType("_rels/.rels", "officeDocument") ??
    "ppt/presentation.xml";
  const root = reader.xml(path);
  const size = child(root, "sldSz");
  const width = (numberAttr(size, "cx") ?? 12_192_000) * EMU;
  const height = (numberAttr(size, "cy") ?? 6_858_000) * EMU;
  if (!(width > 100 && height > 100)) return [];
  const scale = Math.min(1_280 / width, 1_280 / height);
  const shown = {
    height: Math.round(height * scale),
    width: Math.round(width * scale),
  };
  const css = `body{font-family:${fontStack("Calibri")}}.p{position:absolute;left:0;top:0;width:${width.toFixed(1)}px;height:${height.toFixed(1)}px;transform:scale(${scale.toFixed(4)});transform-origin:0 0}
.s{position:absolute}.w{position:absolute;inset:0;display:flex;flex-direction:column;overflow-wrap:break-word}p{margin:0;white-space:pre-wrap}.w p{flex:none}
table{border-collapse:collapse;table-layout:fixed}.x{display:flex;align-items:center;justify-content:center;background:#E2E8F0;color:#475569;font:16px sans-serif;padding:12px;text-align:center}`;
  const links = reader.links(path);
  const pages: OfficePreviewPageV1[] = [];
  for (const [index, entry] of children(child(root, "sldIdLst")).entries()) {
    if (pages.length >= maxPages) break;
    const slidePath = links.get(attr(entry, "id") ?? "")?.target;
    // sldId has its own plain "id" as well; the link is the r:id one.
    const linked =
      slidePath ?? links.get(entry.getAttribute("r:id") ?? "")?.target;
    const slide = reader.xml(linked);
    if (!slide || !linked || attr(slide, "show") === "0") continue;
    const layoutPath = reader.linkOfType(linked, "slideLayout");
    const masterPath =
      layoutPath && reader.linkOfType(layoutPath, "slideMaster");
    const theme = readTheme(
      reader.xml(masterPath && reader.linkOfType(masterPath, "theme")),
    );
    const layers = [linked, layoutPath, masterPath].flatMap((at) => {
      const node = reader.xml(at);
      return at && node ? [{ path: at, root: node, theme }] : [];
    });
    const drawer = new SlideDrawer(reader, layers, index + 1);
    const body = drawer.draw();
    pages.push(
      previewPage(
        shown,
        css,
        `<div class="p" style="background:${escapeHtml(drawer.background())}">${body}</div>`,
      ),
    );
  }
  return pages;
}
