/** Width and height of a PNG or JPEG, read from its own header. */
export function imagePixels(
  bytes: Uint8Array,
): { readonly height: number; readonly width: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = (width: number, height: number) =>
    width > 0 && height > 0 ? { height, width } : undefined;
  if (bytes.length > 24 && view.getUint32(0) === 0x89504e47)
    return size(view.getUint32(16), view.getUint32(20));
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return undefined;
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const length = view.getUint16(at + 2);
    // Start-of-frame markers carry the size; C4, C8 and CC are other tables.
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    )
      return size(view.getUint16(at + 7), view.getUint16(at + 5));
    if (marker === 0xda || length < 2) return undefined;
    at += 2 + length;
  }
  return undefined;
}

/** The largest size with the picture's own shape that fits the box. */
export function fitInside(
  bytes: Uint8Array,
  box: { readonly height: number; readonly width: number },
): { readonly height: number; readonly width: number } {
  const pixels = imagePixels(bytes);
  if (!pixels) return box;
  const scale = Math.min(box.width / pixels.width, box.height / pixels.height);
  return { height: pixels.height * scale, width: pixels.width * scale };
}
