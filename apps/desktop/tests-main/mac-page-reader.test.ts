import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  drawPagesOnMac,
  MAC_PAGE_READER_PROFILE,
  readPagesOnMac,
} from "../src/main/mac-page-reader.js";
import { renderScannedPdfPages } from "../src/main/workspace-file-runtime.js";

const onMac = { skip: process.platform !== "darwin" && "needs macOS" };

/** A PDF whose pages are only pictures of words, as a scanner makes. */
const MAKE_SCAN = String.raw`
ObjC.import('AppKit'); ObjC.import('PDFKit');
function run(args) {
  const doc = $.PDFDocument.alloc.init;
  JSON.parse(args[1]).forEach((lines, index) => {
    const image = $.NSImage.alloc.initWithSize($.NSMakeSize(612, 792));
    image.lockFocus;
    $.NSColor.whiteColor.set;
    $.NSRectFill($.NSMakeRect(0, 0, 612, 792));
    lines.forEach((line, row) => $(line).drawAtPointWithAttributes($.NSMakePoint(72, 650 - row * 50),
      $.NSDictionary.dictionaryWithObjectForKey($.NSFont.systemFontOfSize(24), $.NSFontAttributeName)));
    image.unlockFocus;
    doc.insertPageAtIndex($.PDFPage.alloc.initWithImage(image), index);
  });
  doc.writeToFile($(args[0]));
}`;

function scan(pages: readonly (readonly string[])[]): Uint8Array {
  const folder = mkdtempSync(join(tmpdir(), "teyrin-scan-test-"));
  try {
    const path = join(folder, "scan.pdf");
    execFileSync("/usr/bin/osascript", [
      "-l",
      "JavaScript",
      "-e",
      MAKE_SCAN,
      path,
      JSON.stringify(pages),
    ]);
    return new Uint8Array(readFileSync(path));
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

test("a scanned PDF is read with nothing installed", onMac, async () => {
  const pdf = scan([["Invoice 4471", "Total due: £1,284.50"], [], ["Page 3"]]);
  const read = await readPagesOnMac(pdf, [1, 2, 3, 9]);
  assert.equal(read.get(1), "Invoice 4471\nTotal due: £1,284.50");
  assert.equal(read.has(2), false, "a blank page has no words");
  assert.equal(read.get(3), "Page 3");
  assert.equal(read.has(9), false, "a page that is not there is left out");
});

test(
  "a page is drawn as a picture, and a broken file gives nothing",
  onMac,
  async () => {
    const pdf = scan([["Hello"]]);
    const [page] = await drawPagesOnMac(pdf, [1], 100, 20_000);
    assert.equal(page?.page, 1);
    assert.equal(page.bytes.readUInt32BE(16), 850);
    const rendered = await renderScannedPdfPages(pdf, [1], { dpi: 100 });
    assert.equal(rendered.toolUsed, "macos-pdfkit");
    const broken = new TextEncoder().encode("%PDF-1.4 not really");
    assert.equal((await readPagesOnMac(broken, [1])).size, 0);
  },
);

test(
  "the process that opens a PDF cannot read the owner's files, write, or go online",
  onMac,
  async () => {
    const folder = mkdtempSync(join(homedir(), ".teyrin-reader-test-"));
    try {
      const secret = join(folder, "private.txt");
      writeFileSync(secret, "private words");
      const inside = (...command: string[]) =>
        spawnSync(
          "/usr/bin/sandbox-exec",
          ["-p", MAC_PAGE_READER_PROFILE("/tmp/input.pdf"), ...command],
          { cwd: "/", encoding: "utf8", timeout: 10_000 },
        );
      assert.equal(inside("/bin/echo", "runs").stdout, "runs\n");
      assert.doesNotMatch(inside("/bin/cat", secret).stdout, /private/u);
      const written = join(tmpdir(), `teyrin-reader-write-${process.pid}`);
      assert.notEqual(inside("/usr/bin/touch", written).status, 0);
      assert.equal(existsSync(written), false);
      const server = createServer().listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const call = ["-z", "-w", "2", "127.0.0.1", String(port)];
      assert.equal(spawnSync("/usr/bin/nc", call).status, 0);
      assert.notEqual(inside("/usr/bin/nc", ...call).status, 0);
      server.close();
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  },
);
