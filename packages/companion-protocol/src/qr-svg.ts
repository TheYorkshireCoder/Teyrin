/**
 * Zero-dependency ISO/IEC 18004 Byte-mode QR code encoder (Versions 1-12,
 * Error Correction Level M) and pure inline SVG renderer safe under strict CSP.
 */

interface QrVersionSpec {
  readonly version: number;
  readonly totalDataBytes: number;
  readonly ecPerBlock: number;
  readonly g1Blocks: number;
  readonly g1DataBytes: number;
  readonly g2Blocks: number;
  readonly g2DataBytes: number;
  readonly alignmentCenters: readonly number[];
}

const QR_VERSIONS_M: readonly QrVersionSpec[] = [
  {
    version: 1,
    totalDataBytes: 16,
    ecPerBlock: 10,
    g1Blocks: 1,
    g1DataBytes: 16,
    g2Blocks: 0,
    g2DataBytes: 0,
    alignmentCenters: [],
  },
  {
    version: 2,
    totalDataBytes: 28,
    ecPerBlock: 16,
    g1Blocks: 1,
    g1DataBytes: 28,
    g2Blocks: 0,
    g2DataBytes: 0,
    alignmentCenters: [6, 18],
  },
  {
    version: 3,
    totalDataBytes: 44,
    ecPerBlock: 26,
    g1Blocks: 1,
    g1DataBytes: 44,
    g2Blocks: 0,
    g2DataBytes: 0,
    alignmentCenters: [6, 22],
  },
  {
    version: 4,
    totalDataBytes: 64,
    ecPerBlock: 18,
    g1Blocks: 2,
    g1DataBytes: 32,
    g2Blocks: 0,
    g2DataBytes: 0,
    alignmentCenters: [6, 26],
  },
  {
    version: 5,
    totalDataBytes: 86,
    ecPerBlock: 24,
    g1Blocks: 2,
    g1DataBytes: 43,
    g2Blocks: 0,
    g2DataBytes: 0,
    alignmentCenters: [6, 30],
  },
  {
    version: 6,
    totalDataBytes: 108,
    ecPerBlock: 16,
    g1Blocks: 4,
    g1DataBytes: 27,
    g2Blocks: 0,
    g2DataBytes: 0,
    alignmentCenters: [6, 34],
  },
  {
    version: 7,
    totalDataBytes: 124,
    ecPerBlock: 18,
    g1Blocks: 4,
    g1DataBytes: 31,
    g2Blocks: 0,
    g2DataBytes: 0,
    alignmentCenters: [6, 22, 38],
  },
  {
    version: 8,
    totalDataBytes: 154,
    ecPerBlock: 22,
    g1Blocks: 2,
    g1DataBytes: 38,
    g2Blocks: 2,
    g2DataBytes: 39,
    alignmentCenters: [6, 24, 42],
  },
  {
    version: 9,
    totalDataBytes: 182,
    ecPerBlock: 22,
    g1Blocks: 3,
    g1DataBytes: 36,
    g2Blocks: 2,
    g2DataBytes: 37,
    alignmentCenters: [6, 26, 46],
  },
  {
    version: 10,
    totalDataBytes: 216,
    ecPerBlock: 26,
    g1Blocks: 4,
    g1DataBytes: 43,
    g2Blocks: 1,
    g2DataBytes: 44,
    alignmentCenters: [6, 28, 50],
  },
  {
    version: 11,
    totalDataBytes: 254,
    ecPerBlock: 30,
    g1Blocks: 1,
    g1DataBytes: 50,
    g2Blocks: 4,
    g2DataBytes: 51,
    alignmentCenters: [6, 30, 54],
  },
  {
    version: 12,
    totalDataBytes: 290,
    ecPerBlock: 22,
    g1Blocks: 6,
    g1DataBytes: 36,
    g2Blocks: 2,
    g2DataBytes: 37,
    alignmentCenters: [6, 32, 58],
  },
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let value = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = value;
    GF_LOG[value] = i;
    value <<= 1;
    if (value & 0x100) {
      value ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j]! ^ poly[j]!) & 0xff;
      next[j + 1] = (next[j + 1]! ^ gfMul(poly[j]!, factor)) & 0xff;
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const work = new Uint8Array(data.length + ecCount);
  work.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = work[i]!;
    if (coef === 0) continue;
    for (let j = 1; j < gen.length; j += 1) {
      work[i + j] = (work[i + j]! ^ gfMul(gen[j]!, coef)) & 0xff;
    }
  }
  return work.subarray(data.length);
}

function chooseVersion(byteLength: number): QrVersionSpec {
  for (const spec of QR_VERSIONS_M) {
    const countBits = spec.version < 10 ? 8 : 16;
    const totalBits = 4 + countBits + byteLength * 8;
    if (totalBits <= spec.totalDataBytes * 8) {
      return spec;
    }
  }
  throw new RangeError(
    `QR payload (${byteLength} bytes) exceeds Version 12 Level M capacity.`,
  );
}

function buildCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) {
      bits.push((value >>> i) & 1);
    }
  };

  // Byte mode indicator 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version < 10 ? 8 : 16);
  for (const byte of bytes) {
    pushBits(byte, 8);
  }

  const maxBits = spec.totalDataBytes * 8;
  const terminatorLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminatorLen; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.totalDataBytes);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val = (val << 1) | bits[i + b]!;
    }
    data[byteIdx] = val;
    byteIdx += 1;
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < spec.totalDataBytes) {
    data[byteIdx] = padBytes[padIdx % 2]!;
    byteIdx += 1;
    padIdx += 1;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < spec.g1Blocks; b += 1) {
    const block = data.subarray(offset, offset + spec.g1DataBytes);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock));
    offset += spec.g1DataBytes;
  }
  for (let b = 0; b < spec.g2Blocks; b += 1) {
    const block = data.subarray(offset, offset + spec.g2DataBytes);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock));
    offset += spec.g2DataBytes;
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const totalBytes =
    spec.totalDataBytes + (spec.g1Blocks + spec.g2Blocks) * spec.ecPerBlock;
  const interleaved = new Uint8Array(totalBytes);
  let out = 0;

  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        interleaved[out] = block[i]!;
        out += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      interleaved[out] = ec[i]!;
      out += 1;
    }
  }
  return interleaved;
}

function createMatrix(size: number): {
  modules: boolean[][];
  isFunction: boolean[][];
} {
  const modules = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  const isFunction = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  return { modules, isFunction };
}

function setFunc(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number,
  dark: boolean,
): void {
  modules[row]![col] = dark;
  isFunction[row]![col] = true;
}

function drawFinder(
  modules: boolean[][],
  isFunction: boolean[][],
  top: number,
  left: number,
  size: number,
): void {
  for (let r = -1; r <= 7; r += 1) {
    for (let c = -1; c <= 7; c += 1) {
      const rr = top + r;
      const cc = left + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inBox = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      const dark =
        inBox &&
        (r === 0 ||
          r === 6 ||
          c === 0 ||
          c === 6 ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      setFunc(modules, isFunction, rr, cc, dark);
    }
  }
}

function drawAlignment(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number,
): void {
  for (let r = -2; r <= 2; r += 1) {
    for (let c = -2; c <= 2; c += 1) {
      const dark = Math.max(Math.abs(r), Math.abs(c)) !== 1;
      setFunc(modules, isFunction, centerRow + r, centerCol + c, dark);
    }
  }
}

function placeFunctionPatterns(
  spec: QrVersionSpec,
  modules: boolean[][],
  isFunction: boolean[][],
): void {
  const size = spec.version * 4 + 17;
  drawFinder(modules, isFunction, 0, 0, size);
  drawFinder(modules, isFunction, 0, size - 7, size);
  drawFinder(modules, isFunction, size - 7, 0, size);

  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setFunc(modules, isFunction, 6, i, dark);
    setFunc(modules, isFunction, i, 6, dark);
  }

  for (const r of spec.alignmentCenters) {
    for (const c of spec.alignmentCenters) {
      if (
        (r === 6 && c === 6) ||
        (r === 6 && c === size - 7) ||
        (r === size - 7 && c === 6)
      ) {
        continue;
      }
      drawAlignment(modules, isFunction, r, c);
    }
  }

  // Reserve format info strips + dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(modules, isFunction, 8, i, false);
      setFunc(modules, isFunction, i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    setFunc(modules, isFunction, 8, i, false);
  }
  for (let i = size - 7; i < size; i += 1) {
    setFunc(modules, isFunction, i, 8, false);
  }
  setFunc(modules, isFunction, size - 8, 8, true);

  if (spec.version >= 7) {
    let rem = spec.version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(modules, isFunction, a, b, dark);
      setFunc(modules, isFunction, b, a, dark);
    }
  }
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  mask: number,
  size: number,
): void {
  // ECC Level M = 00
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i += 1) {
    setFunc(modules, isFunction, 8, i, ((bits >>> i) & 1) !== 0);
  }
  setFunc(modules, isFunction, 8, 7, ((bits >>> 6) & 1) !== 0);
  setFunc(modules, isFunction, 8, 8, ((bits >>> 7) & 1) !== 0);
  setFunc(modules, isFunction, 7, 8, ((bits >>> 8) & 1) !== 0);
  for (let i = 9; i < 15; i += 1) {
    setFunc(modules, isFunction, 14 - i, 8, ((bits >>> i) & 1) !== 0);
  }

  for (let i = 0; i < 8; i += 1) {
    setFunc(modules, isFunction, 8, size - 1 - i, ((bits >>> i) & 1) !== 0);
  }
  for (let i = 8; i < 15; i += 1) {
    setFunc(modules, isFunction, size - 15 + i, 8, ((bits >>> i) & 1) !== 0);
  }
  setFunc(modules, isFunction, size - 8, 8, true);
}

function placeCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  codewords: Uint8Array,
  size: number,
): void {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const row = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const col = right - j;
        if (isFunction[row]![col]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          dark =
            ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex += 1;
        }
        modules[row]![col] = dark;
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(
  modules: boolean[][],
  isFunction: boolean[][],
  mask: number,
  size: number,
): void {
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFunction[r]![c] && maskCondition(mask, r, c)) {
        modules[r]![c] = !modules[r]![c]!;
      }
    }
  }
}

function penaltyScore(modules: boolean[][], size: number): number {
  let score = 0;

  // Rule 1: 5+ consecutive same-color modules
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r]![c]!;
      if (
        modules[r]![c + 1] === color &&
        modules[r + 1]![c] === color &&
        modules[r + 1]![c + 1] === color
      ) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like patterns in rows/cols
  const matchesPattern = (line: boolean[], start: number): boolean =>
    line[start]! &&
    !line[start + 1]! &&
    line[start + 2]! &&
    line[start + 3]! &&
    line[start + 4]! &&
    !line[start + 5]! &&
    line[start + 6]!;

  for (let r = 0; r < size; r += 1) {
    const row = modules[r]!;
    for (let c = 0; c <= size - 11; c += 1) {
      if (
        (!row[c] &&
          !row[c + 1] &&
          !row[c + 2] &&
          !row[c + 3] &&
          matchesPattern(row, c + 4)) ||
        (matchesPattern(row, c) &&
          !row[c + 7] &&
          !row[c + 8] &&
          !row[c + 9] &&
          !row[c + 10])
      ) {
        score += 40;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    const col = modules.map((row) => row[c]!);
    for (let r = 0; r <= size - 11; r += 1) {
      if (
        (!col[r] &&
          !col[r + 1] &&
          !col[r + 2] &&
          !col[r + 3] &&
          matchesPattern(col, r + 4)) ||
        (matchesPattern(col, r) &&
          !col[r + 7] &&
          !col[r + 8] &&
          !col[r + 9] &&
          !col[r + 10])
      ) {
        score += 40;
      }
    }
  }

  // Rule 4: dark module balance
  let darkCount = 0;
  for (const row of modules) {
    for (const cell of row) {
      if (cell) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  score += k * 10;

  return score;
}

export interface QrMatrixV1 {
  readonly version: number;
  readonly size: number;
  readonly modules: boolean[][];
}

export function encodeQrMatrix(text: string): QrMatrixV1 {
  if (typeof text !== "string" || text.length === 0) {
    throw new TypeError("QR text must be a non-empty string.");
  }
  const bytes = new TextEncoder().encode(text);
  const spec = chooseVersion(bytes.length);
  const codewords = buildCodewords(bytes, spec);
  const size = spec.version * 4 + 17;

  const { modules, isFunction } = createMatrix(size);
  placeFunctionPatterns(spec, modules, isFunction);
  placeCodewords(modules, isFunction, codewords, size);

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    applyMask(modules, isFunction, mask, size);
    drawFormatBits(modules, isFunction, mask, size);
    const score = penaltyScore(modules, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
    }
    applyMask(modules, isFunction, mask, size);
  }

  applyMask(modules, isFunction, bestMask, size);
  drawFormatBits(modules, isFunction, bestMask, size);

  return {
    version: spec.version,
    size,
    modules,
  };
}

export function renderQrSvg(
  text: string,
  options?: { readonly quietZone?: number },
): string {
  const quietZone = options?.quietZone ?? 4;
  if (!Number.isSafeInteger(quietZone) || quietZone < 0 || quietZone > 16) {
    throw new RangeError("quietZone must be an integer between 0 and 16.");
  }
  const { size, modules } = encodeQrMatrix(text);
  const total = size + quietZone * 2;
  const parts: string[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><path d="${parts.join("")}" fill="#000000"/></svg>`;
}
