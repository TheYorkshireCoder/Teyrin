import type {
  NativeImageFactoryV1,
  NativeImageLikeV1,
} from "./workspace-file-runtime.js";

/*
 * Phones store a photo on its side with a note saying which way up it goes.
 * Word, PowerPoint and most picture services ignore the note, so the photo
 * is turned for real before it is used in one.
 */

/** The quarter turns (clockwise) a JPEG asks for: 0, 1, 2 or 3. */
export function quarterTurns(bytes: Uint8Array): 0 | 1 | 2 | 3 {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return 0;
  let at = 2;
  while (
    at + 4 < bytes.length &&
    bytes[at] === 0xff &&
    bytes[at + 1] !== 0xda
  ) {
    const length = view.getUint16(at + 2);
    if (length < 2) return 0;
    if (bytes[at + 1] === 0xe1) {
      const orientation = exifOrientation(
        view,
        at + 4,
        Math.min(at + 2 + length, bytes.length),
      );
      if (orientation) {
        if (orientation === 3) return 2;
        if (orientation === 6) return 1;
        return orientation === 8 ? 3 : 0;
      }
    }
    at += 2 + length;
  }
  return 0;
}

function exifOrientation(
  view: DataView,
  start: number,
  end: number,
): number | undefined {
  const tiff = start + 6;
  if (end - tiff < 10 || view.getUint32(start) !== 0x45786966) return undefined;
  const little = view.getUint16(tiff) === 0x4949;
  const entries = tiff + view.getUint32(tiff + 4, little);
  if (entries + 2 > end) return undefined;
  const count = view.getUint16(entries, little);
  for (let index = 0; index < count; index += 1) {
    const entry = entries + 2 + index * 12;
    if (entry + 10 > end) return undefined;
    if (view.getUint16(entry, little) === 0x0112)
      return view.getUint16(entry + 8, little);
  }
  return undefined;
}

/** Turns pixels (four bytes each) clockwise by quarter turns. */
export function turnPixels(
  pixels: Uint8Array,
  width: number,
  height: number,
  turns: 1 | 2 | 3,
): {
  readonly height: number;
  readonly pixels: Buffer;
  readonly width: number;
} {
  const from = new Uint32Array(
    pixels.buffer.slice(
      pixels.byteOffset,
      pixels.byteOffset + width * height * 4,
    ),
  );
  const to = new Uint32Array(from.length);
  const outWidth = turns === 2 ? width : height;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const target =
        turns === 1
          ? x * outWidth + (height - 1 - y)
          : turns === 2
            ? (height - 1 - y) * outWidth + (width - 1 - x)
            : (width - 1 - x) * outWidth + y;
      to[target] = from[y * width + x]!;
    }
  }
  return {
    height: turns === 2 ? height : width,
    pixels: Buffer.from(to.buffer),
    width: outWidth,
  };
}

const MAX_PIXELS = 60_000_000;

/** The photo the right way up, or undefined when it already is. */
export function uprightPhoto(
  nativeImage: NativeImageFactoryV1,
  bytes: Uint8Array,
): Uint8Array | undefined {
  const turns = quarterTurns(bytes);
  if (turns === 0 || !nativeImage.createFromBitmap) return undefined;
  const source: NativeImageLikeV1 = nativeImage.createFromBuffer(
    Buffer.from(bytes),
  );
  const { height, width } = source.getSize();
  if (source.isEmpty() || !source.toBitmap || width * height > MAX_PIXELS)
    return undefined;
  const pixels = source.toBitmap();
  if (pixels.byteLength !== width * height * 4) return undefined;
  const turned = turnPixels(pixels, width, height, turns);
  const upright = nativeImage.createFromBitmap(turned.pixels, {
    height: turned.height,
    width: turned.width,
  });
  return upright.isEmpty() ? undefined : new Uint8Array(upright.toJPEG(92));
}
