import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";

import { strFromU8, unzipSync } from "fflate";

import { fitInside, imagePixels } from "./image-size.js";
import { buildOfficeFile, editOfficeFile, parseDocumentPlan } from "./index.js";

/** A real, plain-coloured PNG. */
function png(width: number, height: number, colour: readonly number[]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    let crc = 0xffffffff;
    for (const byte of body) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([
    Buffer.from([0]),
    ...Array.from({ length: width }, () => Buffer.from(colour)),
  ]);
  const bytes = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return {
    bytes,
    dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
  };
}

const tall = png(100, 200, [200, 40, 40]);
const wide = png(300, 100, [40, 40, 200]);

const text = (file: Uint8Array, name: string) =>
  strFromU8(unzipSync(file)[name]!);
const shape = (xml: string, tag: string) => {
  const [, width, height] = new RegExp(
    `<${tag}[^>]*cx="(\\d+)" cy="(\\d+)"`,
    "u",
  ).exec(xml)!;
  return Number(width) / Number(height);
};
const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 0.02, `${actual} is not ${expected}`);

test("a picture's size is read from the file, and it is fitted without stretching", () => {
  assert.deepEqual(imagePixels(tall.bytes), { height: 200, width: 100 });
  const jpeg = Buffer.from(
    "ffd8ffe000104a46494600010100000100010000ffc4000400" +
      "00ffc0000b080064012c01011100",
    "hex",
  );
  assert.deepEqual(imagePixels(jpeg), { height: 100, width: 300 });
  assert.equal(
    imagePixels(Buffer.from("not a picture at all........")),
    undefined,
  );
  assert.deepEqual(fitInside(tall.bytes, { height: 100, width: 500 }), {
    height: 100,
    width: 50,
  });
});

test("new Word files and slides keep each picture's own shape", async () => {
  const word = await buildOfficeFile(
    parseDocumentPlan({
      blocks: [{ altText: "A tall one", dataUrl: tall.dataUrl, type: "image" }],
      kind: "document",
      title: "Pictures",
    }),
  );
  near(shape(text(word.bytes, "word/document.xml"), "wp:extent"), 0.5);
  const deck = await buildOfficeFile(
    parseDocumentPlan({
      kind: "presentation",
      slides: [{ image: { dataUrl: wide.dataUrl }, title: "Wide" }],
      title: "Pictures",
    }),
  );
  const slide = Object.entries(unzipSync(deck.bytes))
    .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
    .map(([, bytes]) => strFromU8(bytes))
    .find((xml) => xml.includes("<p:pic>"))!;
  near(shape(slide.slice(slide.indexOf("<p:pic>")), "a:ext"), 3);
});

test("a picture is added to an existing Word file, then swapped", async () => {
  const start = await buildOfficeFile(
    parseDocumentPlan({
      blocks: [
        { level: 1, text: "Photos", type: "heading" },
        { text: "Before", type: "paragraph" },
      ],
      kind: "document",
      title: "Report",
    }),
  );
  const added = editOfficeFile(start.bytes, "docx", [
    {
      afterHeading: "Photos",
      blocks: [{ caption: "The site", dataUrl: tall.dataUrl, type: "image" }],
      op: "append_blocks",
    },
  ]);
  const parts = unzipSync(added.bytes);
  assert.deepEqual(Buffer.from(parts["word/media/teyrin1.png"]!), tall.bytes);
  assert.match(strFromU8(parts["[Content_Types].xml"]!), /Extension="png"/u);
  const id = /r:embed="(rId\d+)"/u.exec(
    text(added.bytes, "word/document.xml"),
  )![1]!;
  assert.match(
    text(added.bytes, "word/_rels/document.xml.rels"),
    new RegExp(`Id="${id}"[^>]*media/teyrin1\\.png`, "u"),
  );
  assert.match(text(added.bytes, "word/document.xml"), /The site/u);

  const swapped = editOfficeFile(added.bytes, "docx", [
    { image: { dataUrl: wide.dataUrl }, op: "replace_image", picture: 1 },
  ]);
  const xml = text(swapped.bytes, "word/document.xml");
  near(shape(xml, "wp:extent"), 3);
  near(shape(xml.slice(xml.indexOf("<pic:spPr")), "a:ext"), 3);
  assert.doesNotMatch(xml, new RegExp(`r:embed="${id}"`, "u"));
  assert.deepEqual(swapped.changes, ["Replaced picture 1."]);
  assert.throws(
    () =>
      editOfficeFile(swapped.bytes, "docx", [
        { image: { dataUrl: wide.dataUrl }, op: "replace_image", picture: 2 },
      ]),
    /has 1 picture; there is no picture 2/u,
  );
});

test("a slide with a picture is added to an existing deck, then swapped", async () => {
  const start = await buildOfficeFile(
    parseDocumentPlan({
      kind: "presentation",
      slides: [{ body: "Hello", title: "One" }],
      title: "Deck",
    }),
  );
  const added = editOfficeFile(start.bytes, "pptx", [
    {
      op: "append_slides",
      slides: [
        {
          bullets: ["First", "Second"],
          image: { dataUrl: tall.dataUrl },
          title: "With a picture",
        },
      ],
    },
  ]);
  const name = Object.keys(unzipSync(added.bytes)).find(
    (part) =>
      /^ppt\/slides\/slide\d+\.xml$/u.test(part) &&
      text(added.bytes, part).includes("With a picture"),
  )!;
  const picture = (file: Uint8Array) => {
    const xml = text(file, name);
    return xml.slice(xml.indexOf("<p:pic>"));
  };
  near(shape(picture(added.bytes), "a:ext"), 0.5);
  // This deck has no title area to inherit, so the title needs its own place,
  // and the slide carries the look of the one before it.
  const slide = text(added.bytes, name);
  const before = text(added.bytes, "ppt/slides/slide2.xml");
  const [, width, height] =
    /type="title".*?<a:ext cx="(\d+)" cy="(\d+)"\/>/su.exec(slide)!;
  assert.ok(Number(width) > 10_000_000 && Number(height) > 500_000);
  const background = /<p:bg>.*?<\/p:bg>/su;
  assert.equal(background.exec(slide)![0], background.exec(before)![0]);
  assert.equal(slide.match(/cx="685800" cy="45720"/gu)?.length, 1);
  const swapped = editOfficeFile(added.bytes, "pptx", [
    {
      image: { dataUrl: wide.dataUrl },
      op: "replace_image",
      picture: 1,
      slide: Number(/\d+/u.exec(name.split("/").at(-1)!)![0]),
    },
  ]);
  near(shape(picture(swapped.bytes), "a:ext"), 3);
  assert.throws(
    () =>
      editOfficeFile(added.bytes, "pptx", [
        {
          op: "append_slides",
          slides: [
            {
              image: { dataUrl: tall.dataUrl },
              table: { columns: ["A"], rows: [["1"]] },
              title: "Too much",
            },
          ],
        },
      ]),
    /separate slides/u,
  );
  if (process.env["TEYRIN_KEEP_PICTURE_FILES"]) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(process.env["TEYRIN_KEEP_PICTURE_FILES"], added.bytes);
  }
});
