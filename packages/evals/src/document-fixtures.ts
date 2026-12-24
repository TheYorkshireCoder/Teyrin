import { createHash } from "node:crypto";

export const FIXTURE_DOCUMENT_PHRASE =
  "Teyrin fixture document code WILLOW-27." as const;

export const PDF_FIXTURE_BYTES = createPdfFixture();
export const DOCX_FIXTURE_BYTES = createDocxFixture();
export const PDF_FIXTURE_SHA256 = sha256(PDF_FIXTURE_BYTES);
export const DOCX_FIXTURE_SHA256 = sha256(DOCX_FIXTURE_BYTES);

interface StoredZipEntry {
  readonly data: Uint8Array;
  readonly name: string;
}

function createPdfFixture(): Uint8Array {
  const content =
    "BT\n/F1 12 Tf\n72 720 Td\n(" + FIXTURE_DOCUMENT_PHRASE + ") Tj\nET\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " +
      byteLength(content) +
      " >>\nstream\n" +
      content +
      "endstream",
  ];
  let document = "%PDF-1.4\n%TEYRIN\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(byteLength(document));
    document += index + 1 + " 0 obj\n" + object + "\nendobj\n";
  }
  const xrefOffset = byteLength(document);
  document += "xref\n0 " + (objects.length + 1) + "\n";
  document += "0000000000 65535 f \n";
  for (const offset of offsets) {
    document += String(offset).padStart(10, "0") + " 00000 n \n";
  }
  document +=
    "trailer\n<< /Size " +
    (objects.length + 1) +
    " /Root 1 0 R >>\nstartxref\n" +
    xrefOffset +
    "\n%%EOF\n";
  return encode(document);
}

function createDocxFixture(): Uint8Array {
  const entries: readonly StoredZipEntry[] = [
    {
      data: encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      ),
      name: "[Content_Types].xml",
    },
    {
      data: encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      ),
      name: "_rels/.rels",
    },
    {
      data: encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' +
          FIXTURE_DOCUMENT_PHRASE +
          '</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>',
      ),
      name: "word/document.xml",
    },
  ];
  return createStoredZip(entries);
}

function createStoredZip(entries: readonly StoredZipEntry[]): Uint8Array {
  const localRecords: Uint8Array[] = [];
  const centralRecords: Uint8Array[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = encode(entry.name);
    const checksum = crc32(entry.data);
    const local = concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(checksum),
      u32(entry.data.length),
      u32(entry.data.length),
      u16(name.length),
      u16(0),
      name,
      entry.data,
    ]);
    localRecords.push(local);
    centralRecords.push(
      concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(checksum),
        u32(entry.data.length),
        u32(entry.data.length),
        u16(name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(localOffset),
        name,
      ]),
    );
    localOffset += local.length;
  }
  const centralDirectory = concat(centralRecords);
  return concat([
    ...localRecords,
    centralDirectory,
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(centralDirectory.length),
    u32(localOffset),
    u16(0),
  ]);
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

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function byteLength(value: string): number {
  return encode(value).length;
}

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  return bytes;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const value = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    value.set(part, offset);
    offset += part.length;
  }
  return value;
}
