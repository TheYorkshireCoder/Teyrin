/* global AbortController, Buffer, process, require */
// Runs inside Electron: draws a real PDF in the drawing window and prints one
// line of JSON. Started by file-page-view.test.mjs.
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { app, nativeImage, protocol, session } = require("electron");

// The packaged smoke test can point this at the app that ships.
const main =
  process.env.TEYRIN_MAIN_DIR ?? join(__dirname, "..", "dist", "main");
const viewer = require(join(main, "file-page-view.js"));

app.setPath("userData", mkdtempSync(join(tmpdir(), "teyrin-view-")));
viewer.registerFileViewScheme(protocol);
app.on("window-all-closed", () => {});

// A black square in the top right quarter of an A4 page, and nothing else.
const content = "0 0 0 rg 400 650 100 100 re f";
const objects = [
  "<</Type/Catalog/Pages 2 0 R>>",
  "<</Type/Pages/Kids[3 0 R]/Count 1>>",
  "<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R>>",
  `<</Length ${content.length}>>stream\n${content}\nendstream`,
];
let pdf = "%PDF-1.4\n";
const offsets = objects.map((body, index) => {
  const at = pdf.length;
  pdf += `${index + 1} 0 obj${body}endobj\n`;
  return at;
});
const xref = pdf.length;
pdf += `xref\n0 5\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size 5/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;

const dark = (view, x, y) => {
  const image = nativeImage.createFromBuffer(Buffer.from(view.bytes));
  const { height, width } = image.getSize();
  const at = (Math.floor(height * y) * width + Math.floor(width * x)) * 4;
  return image.toBitmap()[at] < 80;
};
const WHOLE = { height: 100, left: 0, top: 0, width: 100 };

const run = async () => {
  const draw = viewer.createElectronFilePageViewer();
  const file = { bytes: Buffer.from(pdf), mediaType: "application/pdf" };
  const whole = await draw(file, { area: WHOLE, page: 1 });
  const corner = await draw(file, {
    area: { height: 20, left: 65, top: 8, width: 22 },
    page: 1,
  });
  const missing = await draw(file, { area: WHOLE, page: 4 });
  const broken = await draw(
    { bytes: Buffer.from("not a pdf"), mediaType: "application/pdf" },
    { area: WHOLE, page: 1 },
  );
  const picture = await draw(
    { bytes: whole.bytes, mediaType: whole.mediaType },
    { area: WHOLE, page: 1 },
  );
  const stop = new AbortController();
  stop.abort();
  const stopped = await draw(file, { area: WHOLE, page: 1 }, stop.signal);
  const walled = session.fromPartition("teyrin-file-view", { cache: false });
  const reached = await walled.fetch("https://example.com/").then(
    () => true,
    () => false,
  );
  const otherFile = await walled
    .fetch("teyrin-file-view://unknown/file")
    .then((reply) => reply.status);
  process.stdout.write(
    `RESULT ${JSON.stringify({
      brokenDrawn: Boolean(broken),
      corner: [dark(corner, 0.5, 0.5), corner.bytes.length > 0],
      mm: whole.pageMm,
      missing: [missing.bytes.length, missing.pageCount],
      otherFile,
      pictureSquare: dark(picture, 450 / 595, 142 / 842),
      reached,
      stopped: stopped === undefined,
      whole: [dark(whole, 450 / 595, 142 / 842), dark(whole, 0.2, 0.8)],
    })}\n`,
  );
};

app
  .whenReady()
  .then(run)
  .catch((error) => process.stderr.write(`${error?.stack ?? error}\n`))
  .finally(() => app.exit(0));
