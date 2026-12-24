import { createHash } from "node:crypto";

import { FIXTURE_DOCUMENT_PHRASE } from "./document-fixtures.js";

export function assertValidPdfFixture(bytes: Uint8Array): void {
  const text = Buffer.from(bytes).toString("latin1");
  if (!text.startsWith("%PDF-1.4\n%TEYRIN\n")) {
    throw new TypeError("PDF fixture header is invalid.");
  }
  if (!text.includes(FIXTURE_DOCUMENT_PHRASE)) {
    throw new TypeError("PDF fixture text is missing.");
  }
  for (const required of [
    "/Type /Catalog",
    "/Type /Pages",
    "/Type /Page",
    "/Type /Font",
    "/BaseFont /Helvetica",
    "stream\n",
    "endstream",
  ]) {
    if (!text.includes(required)) {
      throw new TypeError("PDF fixture structure is incomplete.");
    }
  }
  for (const forbidden of [
    "/AA",
    "/JS",
    "/JavaScript",
    "/Launch",
    "/OpenAction",
  ]) {
    if (text.includes(forbidden)) {
      throw new TypeError("PDF fixture contains active content.");
    }
  }
  const xrefOffset = text.indexOf("xref\n0 6\n");
  if (xrefOffset < 0) throw new TypeError("PDF fixture xref is missing.");
  const startXref = /startxref\n(\d+)\n%%EOF\n$/u.exec(text);
  if (!startXref || Number(startXref[1]) !== xrefOffset) {
    throw new TypeError("PDF fixture xref offset is invalid.");
  }
  for (let object = 1; object <= 5; object += 1) {
    const objectOffset = text.indexOf(object + " 0 obj\n");
    const xrefEntry = String(objectOffset).padStart(10, "0") + " 00000 n \n";
    if (objectOffset < 0 || !text.slice(xrefOffset).includes(xrefEntry)) {
      throw new TypeError("PDF fixture xref entry is invalid.");
    }
  }
}

export function assertValidDocxFixture(bytes: Uint8Array): void {
  const entries = parseStoredZip(bytes);
  const expected = ["[Content_Types].xml", "_rels/.rels", "word/document.xml"];
  if (
    entries.size !== expected.length ||
    expected.some((name) => entries.get(name) === undefined)
  ) {
    throw new TypeError("DOCX fixture parts are incomplete.");
  }
  const contentTypes = utf8(entries.get("[Content_Types].xml")!);
  const relationships = utf8(entries.get("_rels/.rels")!);
  const document = utf8(entries.get("word/document.xml")!);
  if (
    !contentTypes.includes(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
    ) ||
    !relationships.includes('Target="word/document.xml"') ||
    relationships.includes("TargetMode=") ||
    !document.includes(FIXTURE_DOCUMENT_PHRASE)
  ) {
    throw new TypeError("DOCX fixture content is invalid.");
  }
  if (
    /vbaProject|macro|<w:object|<w:altChunk|javascript:/iu.test(
      contentTypes + relationships + document,
    )
  ) {
    throw new TypeError("DOCX fixture contains active content.");
  }
}

export function fixtureDocumentSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseStoredZip(bytes: Uint8Array): ReadonlyMap<string, Uint8Array> {
  const eocd = findEndOfCentralDirectory(bytes);
  const count = readU16(bytes, eocd + 10);
  const directorySize = readU32(bytes, eocd + 12);
  const directoryOffset = readU32(bytes, eocd + 16);
  if (directoryOffset + directorySize !== eocd) {
    throw new TypeError("DOCX fixture central directory is invalid.");
  }
  const entries = new Map<string, Uint8Array>();
  let offset = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (readU32(bytes, offset) !== 0x02014b50) {
      throw new TypeError("DOCX fixture central record is invalid.");
    }
    const flags = readU16(bytes, offset + 8);
    const compression = readU16(bytes, offset + 10);
    const checksum = readU32(bytes, offset + 16);
    const compressedSize = readU32(bytes, offset + 20);
    const uncompressedSize = readU32(bytes, offset + 24);
    const nameLength = readU16(bytes, offset + 28);
    const extraLength = readU16(bytes, offset + 30);
    const commentLength = readU16(bytes, offset + 32);
    const localOffset = readU32(bytes, offset + 42);
    if (
      flags !== 0 ||
      compression !== 0 ||
      compressedSize !== uncompressedSize
    ) {
      throw new TypeError("DOCX fixture compression is invalid.");
    }
    const name = utf8(slice(bytes, offset + 46, nameLength));
    const data = readLocalStoredEntry(
      bytes,
      localOffset,
      name,
      checksum,
      uncompressedSize,
    );
    if (entries.has(name)) {
      throw new TypeError("DOCX fixture contains duplicate parts.");
    }
    entries.set(name, data);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (offset !== directoryOffset + directorySize) {
    throw new TypeError("DOCX fixture central directory length is invalid.");
  }
  return entries;
}

function readLocalStoredEntry(
  bytes: Uint8Array,
  offset: number,
  expectedName: string,
  expectedChecksum: number,
  expectedLength: number,
): Uint8Array {
  if (readU32(bytes, offset) !== 0x04034b50) {
    throw new TypeError("DOCX fixture local record is invalid.");
  }
  const flags = readU16(bytes, offset + 6);
  const compression = readU16(bytes, offset + 8);
  const checksum = readU32(bytes, offset + 14);
  const compressedSize = readU32(bytes, offset + 18);
  const uncompressedSize = readU32(bytes, offset + 22);
  const nameLength = readU16(bytes, offset + 26);
  const extraLength = readU16(bytes, offset + 28);
  const name = utf8(slice(bytes, offset + 30, nameLength));
  if (
    flags !== 0 ||
    compression !== 0 ||
    name !== expectedName ||
    checksum !== expectedChecksum ||
    compressedSize !== expectedLength ||
    uncompressedSize !== expectedLength
  ) {
    throw new TypeError("DOCX fixture local metadata is invalid.");
  }
  const data = slice(
    bytes,
    offset + 30 + nameLength + extraLength,
    expectedLength,
  );
  if (crc32(data) !== expectedChecksum) {
    throw new TypeError("DOCX fixture checksum is invalid.");
  }
  return data;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  for (let offset = bytes.length - 22; offset >= 0; offset -= 1) {
    if (readU32(bytes, offset) === 0x06054b50) return offset;
  }
  throw new TypeError("DOCX fixture end record is missing.");
}

function readU16(bytes: Uint8Array, offset: number): number {
  requireRange(bytes, offset, 2);
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint16(offset, true);
}

function readU32(bytes: Uint8Array, offset: number): number {
  requireRange(bytes, offset, 4);
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(offset, true);
}

function slice(bytes: Uint8Array, offset: number, length: number): Uint8Array {
  requireRange(bytes, offset, length);
  return bytes.slice(offset, offset + length);
}

function requireRange(bytes: Uint8Array, offset: number, length: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > bytes.length
  ) {
    throw new TypeError("DOCX fixture byte range is invalid.");
  }
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
  }
  return (value ^ 0xffffffff) >>> 0;
}
