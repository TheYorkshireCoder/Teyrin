/**
 * Preview pictures for Office files, drawn in-app from the file's own
 * formatting (M10). `@teyrin/office-writer` turns the finished bytes into
 * script-free pages; Electron draws them. Nothing has to be installed.
 *
 * They are close to Office, not pixel-exact, so they are recorded as an
 * approximate preview.
 */
import { inflateSync } from "node:zlib";

import type * as OfficeWriterModule from "@teyrin/office-writer" with {
  "resolution-mode": "import",
};

import type { HtmlPngRendererV1 } from "./html-pdf-renderer.js";

type OfficeWriter = typeof OfficeWriterModule;
type PreviewPage = OfficeWriterModule.OfficePreviewPageV1;

/** Pages drawn side by side; more gains little and holds more memory. */
const AT_ONCE = 4;
const MAX_PIXELS = 40_000_000;

interface Pixels {
  readonly channels: 3 | 4;
  readonly data: Uint8Array;
  readonly height: number;
  readonly width: number;
}

/** Reads the plain 8-bit PNGs Electron makes; anything else is refused. */
export function readPngPixels(png: Uint8Array): Pixels | undefined {
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (bytes.length < 33 || bytes.readUInt32BE(12) !== 0x49484452)
    return undefined;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const channels = bytes[25] === 6 ? 4 : bytes[25] === 2 ? 3 : undefined;
  if (
    !channels ||
    bytes[24] !== 8 ||
    bytes[28] !== 0 ||
    width * height === 0 ||
    width * height > MAX_PIXELS
  )
    return undefined;
  const packed: Buffer[] = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (type === "IDAT") packed.push(bytes.subarray(at + 8, at + 8 + length));
    if (type === "IEND") break;
    at += 12 + length;
  }
  const stride = width * channels;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(packed), {
      maxOutputLength: (stride + 1) * height,
    });
  } catch {
    return undefined;
  }
  if (raw.length !== (stride + 1) * height) return undefined;
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const from = y * (stride + 1) + 1;
    const to = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? data[to + x - channels]! : 0;
      const up = y > 0 ? data[to + x - stride]! : 0;
      const corner =
        y > 0 && x >= channels ? data[to + x - stride - channels]! : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const guess = left + up - corner;
        const a = Math.abs(guess - left);
        const b = Math.abs(guess - up);
        const c = Math.abs(guess - corner);
        add = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      data[to + x] = raw[from + x]! + add;
    }
  }
  return { channels, data, height, width };
}

/** How many of the equal strips across a picture hold anything but white. */
export function countDrawnPages(png: Uint8Array, strips: number): number {
  const picture = readPngPixels(png);
  if (!picture) return 1;
  const { channels, data, height, width } = picture;
  let last = 0;
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const strip = Math.floor((x * strips) / width);
      if (strip < last) continue;
      const at = (y * width + x) * channels;
      if (Math.min(data[at]!, data[at + 1]!, data[at + 2]!) < 244)
        last = strip + 1;
    }
  return Math.min(strips, Math.max(1, last));
}

/** Sharp preview pictures in page order, stopping at the first failure. */
export async function drawOfficePreview(
  writer: Pick<OfficeWriter, "MAX_OFFICE_PREVIEW_PAGES" | "planOfficePreview">,
  file: {
    readonly bytes: Uint8Array;
    readonly format: "docx" | "pptx" | "xlsx";
  },
  render: HtmlPngRendererV1,
  accept: (png: Uint8Array) => boolean,
  signal?: AbortSignal,
): Promise<readonly Uint8Array[]> {
  let pages: readonly PreviewPage[];
  try {
    const plan = writer.planOfficePreview(file.format, file.bytes);
    if (plan.kind === "pages") pages = plan.pages;
    else {
      const { counter, counterPages } = plan.word;
      const drawn = await render(counter.html, counter, signal);
      const total = drawn ? countDrawnPages(drawn, counterPages) : 1;
      pages = Array.from(
        { length: Math.min(total, writer.MAX_OFFICE_PREVIEW_PAGES) },
        (_, index) => plan.word.page(index, total),
      );
    }
  } catch {
    return [];
  }
  const pictures: Uint8Array[] = [];
  for (let at = 0; at < pages.length; at += AT_ONCE) {
    if (signal?.aborted) break;
    const batch = await Promise.all(
      pages
        .slice(at, at + AT_ONCE)
        .map((page) =>
          render(
            page.html,
            { height: page.height, scale: 2, width: page.width },
            signal,
          ).catch(() => undefined),
        ),
    );
    for (const png of batch) {
      if (!png || !accept(png)) return pictures;
      pictures.push(png);
    }
  }
  return pictures;
}
