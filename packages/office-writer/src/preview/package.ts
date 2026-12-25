/*
 * Shared reading for file previews: the zip, its XML, its links and its
 * colours. Everything here is untrusted. Nothing is fetched, and every value
 * that reaches a page is escaped or checked first.
 */
import { DOMParser, type Element as XmlElement } from "@xmldom/xmldom";
import { strFromU8, unzipSync } from "fflate";

export type { XmlElement };

const MAX_ENTRIES = 4_096;
const MAX_EXPANDED_BYTES = 192 * 1024 * 1024;
const MAX_PICTURE_BYTES = 6 * 1024 * 1024;
const MAX_ALL_PICTURE_BYTES = 24 * 1024 * 1024;

export interface PartLinkV1 {
  readonly external: boolean;
  readonly target: string;
  readonly type: string;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

export function named(node: XmlElement): string {
  return node.localName ?? node.nodeName.replace(/^.*:/u, "");
}

export function children(
  parent: XmlElement | undefined,
  name?: string,
): XmlElement[] {
  const found: XmlElement[] = [];
  for (let at = parent?.firstChild ?? null; at; at = at.nextSibling) {
    if (at.nodeType !== 1) continue;
    const element = at as XmlElement;
    if (name === undefined || named(element) === name) found.push(element);
  }
  return found;
}

export function child(
  parent: XmlElement | undefined,
  ...path: readonly string[]
): XmlElement | undefined {
  let at = parent;
  for (const name of path) at = children(at, name)[0];
  return at;
}

export function descendants(
  parent: XmlElement | undefined,
  name: string,
): XmlElement[] {
  const found: XmlElement[] = [];
  const stack = children(parent).reverse();
  while (stack.length > 0) {
    const at = stack.pop()!;
    if (named(at) === name) found.push(at);
    stack.push(...children(at).reverse());
  }
  return found;
}

/** An attribute by its plain name, whatever prefix the file gave it. */
export function attr(
  node: XmlElement | undefined,
  name: string,
): string | undefined {
  if (!node) return undefined;
  for (let index = 0; index < node.attributes.length; index += 1) {
    const at = node.attributes.item(index);
    if (at && (at.localName ?? at.nodeName.replace(/^.*:/u, "")) === name)
      return at.value;
  }
  return undefined;
}

export function numberAttr(
  node: XmlElement | undefined,
  name: string,
): number | undefined {
  const raw = attr(node, name);
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function hexColor(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const hex = /^(?:[0-9a-f]{2})?([0-9a-f]{6})$/iu.exec(value.trim())?.[1];
  return hex?.toUpperCase();
}

export class PackageReader {
  readonly #entries: Record<string, Uint8Array>;
  readonly #xml = new Map<string, XmlElement | undefined>();
  readonly #links = new Map<string, ReadonlyMap<string, PartLinkV1>>();
  #pictureBytes = 0;

  constructor(bytes: Uint8Array) {
    let count = 0;
    let expanded = 0;
    this.#entries = unzipSync(bytes, {
      filter: (file) => {
        count += 1;
        expanded += file.originalSize;
        if (count > MAX_ENTRIES || expanded > MAX_EXPANDED_BYTES)
          throw new Error("The file is too large to preview.");
        return true;
      },
    });
  }

  xml(path: string | undefined): XmlElement | undefined {
    if (!path) return undefined;
    if (this.#xml.has(path)) return this.#xml.get(path);
    const raw = this.#entries[path];
    let root: XmlElement | undefined;
    if (raw) {
      const text = strFromU8(raw);
      // Office never writes a DTD, and one could expand without limit.
      if (!/<!DOCTYPE/iu.test(text))
        root =
          new DOMParser({ onError: () => undefined }).parseFromString(
            text,
            "application/xml",
          ).documentElement ?? undefined;
    }
    this.#xml.set(path, root);
    return root;
  }

  links(path: string): ReadonlyMap<string, PartLinkV1> {
    const known = this.#links.get(path);
    if (known) return known;
    const slash = path.lastIndexOf("/");
    const folder = path.slice(0, slash + 1);
    const links = new Map<string, PartLinkV1>();
    for (const link of children(
      this.xml(`${folder}_rels/${path.slice(slash + 1)}.rels`),
      "Relationship",
    )) {
      const id = attr(link, "Id");
      const target = attr(link, "Target");
      if (!id || !target) continue;
      const external = attr(link, "TargetMode") === "External";
      links.set(id, {
        external,
        target: external ? target : resolvePart(folder, target),
        type: (attr(link, "Type") ?? "").replace(/^.*\//u, ""),
      });
    }
    this.#links.set(path, links);
    return links;
  }

  linkOfType(path: string, type: string): string | undefined {
    for (const link of this.links(path).values())
      if (link.type === type && !link.external) return link.target;
    return undefined;
  }

  /** A picture as a data link, or nothing when a browser cannot draw it. */
  picture(path: string | undefined): string | undefined {
    const bytes = path ? this.#entries[path] : undefined;
    if (
      !bytes ||
      bytes.byteLength > MAX_PICTURE_BYTES ||
      this.#pictureBytes + bytes.byteLength > MAX_ALL_PICTURE_BYTES
    )
      return undefined;
    const type =
      bytes[0] === 0x89 && bytes[1] === 0x50
        ? "png"
        : bytes[0] === 0xff && bytes[1] === 0xd8
          ? "jpeg"
          : bytes[0] === 0x47 && bytes[1] === 0x49
            ? "gif"
            : bytes[0] === 0x52 && bytes[8] === 0x57
              ? "webp"
              : undefined;
    if (!type) return undefined;
    this.#pictureBytes += bytes.byteLength;
    return `data:image/${type};base64,${Buffer.from(bytes).toString("base64")}`;
  }
}

function resolvePart(folder: string, target: string): string {
  const parts = target.startsWith("/") ? [] : folder.split("/").filter(Boolean);
  for (const step of target.split("/")) {
    if (step === "..") parts.pop();
    else if (step && step !== ".") parts.push(step);
  }
  return parts.join("/");
}

// ---- Theme colours ------------------------------------------------------

export type ThemeV1 = Readonly<Record<string, string>>;

const OFFICE_THEME: ThemeV1 = {
  accent1: "4472C4",
  accent2: "ED7D31",
  accent3: "A5A5A5",
  accent4: "FFC000",
  accent5: "5B9BD5",
  accent6: "70AD47",
  dk1: "000000",
  dk2: "44546A",
  folHlink: "954F72",
  hlink: "0563C1",
  lt1: "FFFFFF",
  lt2: "E7E6E6",
};

export function readTheme(root: XmlElement | undefined): ThemeV1 {
  const theme: Record<string, string> = { ...OFFICE_THEME };
  const elements = child(root, "themeElements");
  for (const slot of children(child(elements, "clrScheme"))) {
    const value = children(slot)[0];
    const hex = hexColor(attr(value, "lastClr") ?? attr(value, "val"));
    if (hex) theme[named(slot)] = hex;
  }
  const fonts = child(elements, "fontScheme");
  theme["majorFont"] =
    attr(child(fonts, "majorFont", "latin"), "typeface") ?? "";
  theme["minorFont"] =
    attr(child(fonts, "minorFont", "latin"), "typeface") ?? "";
  return theme;
}

function toHsl(hex: string): [number, number, number] {
  const [r, g, b] = [0, 2, 4].map(
    (at) => parseInt(hex.slice(at, at + 2), 16) / 255,
  ) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const light = (max + min) / 2;
  const spread = max - min;
  if (spread === 0) return [0, 0, light];
  const hue =
    max === r
      ? ((g - b) / spread + 6) % 6
      : max === g
        ? (b - r) / spread + 2
        : (r - g) / spread + 4;
  return [hue / 6, spread / (1 - Math.abs(2 * light - 1)), light];
}

function fromHsl(hue: number, saturation: number, light: number): string {
  const l = Math.min(1, Math.max(0, light));
  const chroma = (1 - Math.abs(2 * l - 1)) * Math.min(1, saturation);
  const channel = (offset: number): string => {
    const k = (offset + hue * 12) % 12;
    const value = l - (chroma / 2) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(Math.min(1, Math.max(0, value)) * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  };
  return `${channel(0)}${channel(8)}${channel(4)}`;
}

/** Lighter for a positive amount, darker for a negative one, as in Excel. */
export function tint(hex: string, amount: number): string {
  if (!amount) return hex;
  const [h, s, l] = toHsl(hex);
  return fromHsl(h, s, amount < 0 ? l * (1 + amount) : l + (1 - l) * amount);
}

const PRESET_COLOURS: Readonly<Record<string, string>> = {
  black: "000000",
  blue: "0000FF",
  cyan: "00FFFF",
  gray: "808080",
  green: "008000",
  magenta: "FF00FF",
  orange: "FFA500",
  red: "FF0000",
  white: "FFFFFF",
  yellow: "FFFF00",
};

const SCHEME_ALIASES: Readonly<Record<string, string>> = {
  bg1: "lt1",
  bg2: "lt2",
  tx1: "dk1",
  tx2: "dk2",
};

export interface DrawnColorV1 {
  readonly alpha: number;
  readonly hex: string;
}

/** The colour inside a DrawingML fill, line or run. */
export function drawnColor(
  holder: XmlElement | undefined,
  theme: ThemeV1,
): DrawnColorV1 | undefined {
  const at = children(holder).find((node) =>
    /^(?:srgb|scheme|sys|prst)Clr$/u.test(named(node)),
  );
  if (!at) return undefined;
  const value = attr(at, "val") ?? "";
  let hex =
    named(at) === "schemeClr"
      ? theme[SCHEME_ALIASES[value] ?? value]
      : named(at) === "prstClr"
        ? PRESET_COLOURS[value]
        : hexColor(attr(at, "lastClr") ?? value);
  if (!hex) return undefined;
  let alpha = 1;
  for (const change of children(at)) {
    const amount = (numberAttr(change, "val") ?? 100_000) / 100_000;
    const kind = named(change);
    if (kind === "alpha") alpha = Math.min(1, Math.max(0, amount));
    else if (kind === "lumMod" || kind === "lumOff") {
      const [h, s, l] = toHsl(hex);
      hex = fromHsl(h, s, kind === "lumMod" ? l * amount : l + amount);
    } else if (kind === "shade") hex = tint(hex, amount - 1);
    else if (kind === "tint") hex = tint(hex, 1 - amount);
  }
  return { alpha, hex };
}

export function cssColor(color: DrawnColorV1): string {
  if (color.alpha >= 1) return `#${color.hex}`;
  const parts = [0, 2, 4].map((at) =>
    parseInt(color.hex.slice(at, at + 2), 16),
  );
  return `rgba(${parts.join(",")},${color.alpha.toFixed(3)})`;
}

// ---- Pages --------------------------------------------------------------

export interface OfficePreviewPageV1 {
  readonly height: number;
  readonly html: string;
  readonly width: number;
}

/*
 * Office's own fonts are not on every computer. Where one is missing, a close
 * match is resized to the same width, so lines break where Office breaks them.
 */
const FONT_STAND_INS: readonly (readonly [string, string, string, number])[] = [
  ["Calibri", "Carlito", "sans", 90],
  ["Calibri Light", "Carlito", "sans", 90],
  ["Aptos", "Carlito", "sans", 95],
  ["Aptos Display", "Carlito", "sans", 95],
  ["Segoe UI", "Selawik", "sans", 97],
  ["Cambria", "Caladea", "serif", 98],
];

const FONT_FACES = FONT_STAND_INS.map(([name, twin, kind, size]) => {
  const local = kind === "sans" ? "Arial" : "Times New Roman";
  const other = kind === "sans" ? "Liberation Sans" : "Liberation Serif";
  const face = (weight: number, suffix: string) =>
    `@font-face{font-family:"${name} fit";font-weight:${weight};src:local("${local}${suffix}"),local("${other}${suffix}");size-adjust:${size}%}`;
  return `${face(400, "")}${face(700, " Bold")}@font-face{font-family:"${name} twin";src:local("${twin}")}`;
}).join("");

export function fontStack(name: string | undefined): string {
  const clean = (name ?? "").replace(/[^\w .-]/gu, "").trim();
  if (!clean) return `"Calibri","Calibri twin","Calibri fit",sans-serif`;
  const stand = FONT_STAND_INS.find(([font]) => font === clean);
  const generic = /mono|courier|consolas|menlo/iu.test(clean)
    ? "monospace"
    : stand?.[2] === "serif" ||
        /times|georgia|garamond|serif|roman|palatino/iu.test(clean)
      ? "serif"
      : "sans-serif";
  return stand
    ? `"${clean}","${clean} twin","${clean} fit",${generic}`
    : `"${clean}",${generic}`;
}

/** One page of script-free HTML that may load nothing from anywhere. */
export function previewPage(
  size: { readonly height: number; readonly width: number },
  css: string,
  body: string,
): OfficePreviewPageV1 {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>${FONT_FACES}
*{box-sizing:border-box}html,body{margin:0;width:${size.width}px;height:${size.height}px;overflow:hidden;background:#fff;color:#1f2328;-webkit-font-smoothing:antialiased}
${css}</style></head><body>${body}</body></html>`;
  return { height: size.height, html, width: size.width };
}
