/* global Buffer, process, require */
// Runs inside Electron: fills in real PDF forms and measures a real drawing in
// the locked-down window, and prints one line of JSON. Started by
// file-page-view.test.mjs. TEYRIN_KEEP=<folder> also saves the results.
const { mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { app, protocol } = require("electron");

const main =
  process.env.TEYRIN_MAIN_DIR ?? join(__dirname, "..", "dist", "main");
const viewer = require(join(main, "file-page-view.js"));
app.setPath("userData", mkdtempSync(join(tmpdir(), "teyrin-form-")));
viewer.registerFileViewScheme(protocol);
app.on("window-all-closed", () => {});

function pdf(objects) {
  let text = "%PDF-1.7\n";
  const offsets = objects.map((body, index) => {
    const at = text.length;
    text += `${index + 1} 0 obj${body}endobj\n`;
    return at;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(text, "latin1");
}
const stream = (body, extra = "") =>
  `<<${extra}/Length ${body.length}>>stream\n${body}\nendstream`;
const FONT = "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>";
const words = (x, y, text, size = 11) =>
  `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET\n`;

// A form with its own fields.
const FORM = pdf([
  "<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[6 0 R 7 0 R 8 0 R 9 0 R 14 0 R]/DR<</Font<</Helv 5 0 R>>>>/DA(/Helv 10 Tf 0 g)>>>>",
  "<</Type/Pages/Kids[3 0 R]/Count 1>>",
  "<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>/Annots[6 0 R 7 0 R 8 0 R 10 0 R 11 0 R 14 0 R]>>",
  stream(
    words(50, 780, "Supplier questionnaire", 16) +
      words(50, 720, "Company name") +
      words(50, 680, "Insured?") +
      words(50, 640, "Country") +
      words(50, 600, "Size: small / large") +
      words(50, 560, "Postcode"),
  ),
  FONT,
  "<</Type/Annot/Subtype/Widget/FT/Tx/T(company)/TU(Company name)/Rect[200 712 500 732]/P 3 0 R/F 4/DA(/Helv 10 Tf 0 g)/MK<</BC[0]>>>>",
  "<</Type/Annot/Subtype/Widget/FT/Btn/T(insured)/Rect[200 676 214 690]/P 3 0 R/F 4/AS/Off/V/Off/AP<</N<</Yes 12 0 R/Off 13 0 R>>>>/MK<</BC[0]>>>>",
  "<</Type/Annot/Subtype/Widget/FT/Ch/Ff 131072/T(country)/Opt[(France)(Kenya)(Japan)]/Rect[200 632 340 652]/P 3 0 R/F 4/DA(/Helv 10 Tf 0 g)>>",
  "<</FT/Btn/Ff 49152/T(size)/Kids[10 0 R 11 0 R]>>",
  "<</Type/Annot/Subtype/Widget/Parent 9 0 R/TU(Small)/Rect[200 596 214 610]/P 3 0 R/F 4/AS/Off/AP<</N<</a 12 0 R/Off 13 0 R>>>>>>",
  "<</Type/Annot/Subtype/Widget/Parent 9 0 R/TU(Large)/Rect[240 596 254 610]/P 3 0 R/F 4/AS/Off/AP<</N<</b 12 0 R/Off 13 0 R>>>>>>",
  stream(
    "0 0 0 rg 2 2 10 10 re f",
    "/Type/XObject/Subtype/Form/BBox[0 0 14 14]",
  ),
  stream("0 G 1 1 12 12 re S", "/Type/XObject/Subtype/Form/BBox[0 0 14 14]"),
  "<</Type/Annot/Subtype/Widget/FT/Tx/MaxLen 8/T(postcode)/Rect[200 552 300 572]/P 3 0 R/F 4/DA(/Helv 10 Tf 0 g)>>",
]);
// A printed form with no fields, upright, and on a sheet stored on its side.
const flatForm = (turned) => {
  const say = (x, y, text) =>
    turned
      ? `BT /F1 11 Tf 0 1 -1 0 ${842 - y} ${x} Tm (${text}) Tj ET\n`
      : words(x, y, text);
  return pdf([
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${turned ? "842 595" : "595 842"}]/Rotate ${turned ? 90 : 0}/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>`,
    stream(
      say(50, 700, "Your name:") +
        say(50, 660, "Date:") +
        say(320, 660, "Date:"),
    ),
    FONT,
  ]);
};
// A 6 m by 4 m room at 1:100, with a 1.5 m by 1 m cupboard: 23.5 m2 net.
const mm = (one) => (one * 72) / 25.4;
const DRAWING = pdf([
  "<</Type/Catalog/Pages 2 0 R>>",
  "<</Type/Pages/Kids[3 0 R]/Count 1>>",
  `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${mm(420)} ${mm(297)}]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>`,
  stream(
    `q 1 0 0 1 ${mm(100)} ${mm(100)} cm 1 w 0 0 ${mm(60)} ${mm(40)} re S 0 0 ${mm(15)} ${mm(10)} re S Q\n` +
      words(mm(20), mm(20), "Scale 1:100 at A3") +
      words(mm(120), mm(90), "6000"),
  ),
  FONT,
]);
const at = (x, y) => [(x / 420) * 100, ((297 - y) / 297) * 100];

const keep = (name, bytes) => {
  if (process.env.TEYRIN_KEEP && bytes)
    writeFileSync(join(process.env.TEYRIN_KEEP, name), bytes);
};
const run = async () => {
  const fill = viewer.createElectronPdfFormFiller();
  const measure = viewer.createElectronPageMeasurer();
  keep("form.pdf", FORM);
  const filled = await fill(FORM, {
    fields: [
      { name: "Company name", value: "Oak & Co 有限公司 شركة" },
      { name: "insured", value: "yes" },
      { name: "Country", value: "Kenya" },
      { name: "size", value: "Large" },
      { name: "postcode", value: "TOO LONG FOR IT" },
      { name: "signature", value: "x" },
    ],
    texts: [],
  });
  keep("form-filled.pdf", filled?.bytes);
  const again = await fill(filled.bytes, {
    fields: [{ name: "postcode", value: "LS1 4AP" }],
    // Beside a label that has its own field, so it goes in the field.
    texts: [{ find: "Company name", text: "Oak & Co" }],
  });
  keep("form-again.pdf", again?.bytes);
  const answers = {
    fields: [{ name: "name", value: "x" }],
    texts: [
      { find: "Your name:", text: "Amina Диана 山田" },
      { find: "Date:", occurrence: 2, text: "24 March 2027" },
      { left: 10, page: 1, text: "Two\nlines", top: 60 },
      { left: 40, page: 1, text: "شركة المثال\nالكويت", top: 60 },
      { find: "Not printed", text: "x" },
    ],
  };
  const flat = await fill(flatForm(false), answers);
  keep("flat-filled.pdf", flat?.bytes);
  const turned = await fill(flatForm(true), answers);
  keep("turned-filled.pdf", turned?.bytes);
  const nothing = await fill(flatForm(false), {
    fields: [{ name: "name", value: "x" }],
    texts: [],
  });
  const broken = await fill(Buffer.from("not a pdf"), {
    fields: [],
    texts: [],
  });
  const room = [
    at(100.6, 100.5),
    at(159, 101),
    at(160.8, 139.5),
    at(99.2, 140.4),
  ];
  const measured = await measure(DRAWING, {
    page: 1,
    shapes: [room, [at(100.5, 99.6), at(160.4, 100.3)], [at(300, 200)]],
  });
  if (measured?.picture) keep("measured.png", measured.picture.bytes);
  process.stdout.write(
    `RESULT ${JSON.stringify({
      again: [again.filled, again.names.length, again.placed],
      broken: broken ?? null,
      filled: { ...filled, bytes: filled.bytes?.length > 0 },
      flat: { ...flat, bytes: flat.bytes?.length > 0 },
      measured: {
        exact: measured.shapes.map((one) => one.map((spot) => spot.exact)),
        picture: measured.picture.bytes.length > 0,
        scales: measured.scales,
        shapes: measured.shapes
          .slice(0, 2)
          .map((one) => one.map((spot) => [spot.x, spot.y].map(Math.round))),
      },
      nothing: { ...nothing },
      turned: turned.placed,
    })}\n`,
  );
};
app
  .whenReady()
  .then(run)
  .catch((error) => process.stderr.write(`${error?.stack ?? error}\n`))
  .finally(() => app.exit(0));
