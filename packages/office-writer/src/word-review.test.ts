import assert from "node:assert/strict";
import test from "node:test";

import { extractFile } from "@teyrin/file-extraction";
import {
  DOMParser,
  type Element as XmlElement,
  XMLSerializer,
} from "@xmldom/xmldom";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import { buildOfficeFile, editOfficeFile, parseDocumentPlan } from "./index.js";
import {
  settleChanges,
  TrackedEditor,
  visibleText,
  wordEdits,
} from "./word-review.js";
import { NS } from "./xml.js";

const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const reviewer = { author: "Ana Souza", date: "2027-01-05T09:00:00Z" };

async function contract(): Promise<Uint8Array> {
  const plan = parseDocumentPlan({
    blocks: [
      { level: 1, text: "Payment", type: "heading" },
      {
        text: "The Client shall pay each invoice within **thirty (30) days** of the date of the invoice.",
        type: "paragraph",
      },
      { text: "Interest accrues at 8% a year.", type: "paragraph" },
      { level: 1, text: "Liability", type: "heading" },
      { text: "The Supplier’s liability is unlimited.", type: "paragraph" },
      {
        columns: ["Item", "Price"],
        rows: [["Design", "1,000"]],
        type: "table",
      },
    ],
    kind: "document",
    title: "Services agreement",
  });
  return (await buildOfficeFile(plan)).bytes;
}
const documentXml = (bytes: Uint8Array) =>
  strFromU8(unzipSync(bytes)["word/document.xml"]!);
async function read(bytes: Uint8Array): Promise<string> {
  const found = await extractFile(bytes, DOCX);
  assert.equal(found.status, "extracted");
  return found.status === "extracted"
    ? found.units.map((unit) => `${unit.label}: ${unit.text}`).join("\n")
    : "";
}

test("only the words that differ are marked", () => {
  assert.deepEqual(
    wordEdits("within thirty (30) days of", "within fourteen (14) days of"),
    [
      { end: 13, insert: "fourteen", start: 7 },
      { end: 17, insert: "14", start: 15 },
    ],
  );
  assert.deepEqual(wordEdits("same", "same"), []);
  // Chinese is not spaced into words, so it is compared letter by letter.
  assert.deepEqual(wordEdits("期限为三天", "期限为七天"), [
    { end: 4, insert: "七", start: 3 },
  ]);
  assert.equal(
    wordEdits("pays 1,250.50 now", "pays 1,350.50 now")[0]!.insert,
    "1,350.50",
  );
});

test("tracked edits can be read, accepted and rejected", async () => {
  const original = await contract();
  const before = await read(original);
  const { bytes, changes } = editOfficeFile(
    original,
    "docx",
    [
      {
        find: "thirty (30) days",
        op: "replace_text",
        replace: "fourteen (14) days",
      },
      { find: "Interest accrues", op: "delete_paragraph" },
      {
        find: "Supplier's liability",
        op: "replace_paragraph",
        text: "The Supplier's liability is limited to the fees paid in the last 12 months.",
      },
      {
        blocks: [
          { text: "Nothing limits liability for fraud.", type: "paragraph" },
        ],
        find: "Supplier's",
        op: "insert_after",
      },
      { column: 2, op: "replace_table_cell", row: 2, text: "1,200" },
      {
        find: "of the date of the invoice",
        op: "add_comment",
        text: "Should this run from receipt?\nCheck with finance.",
      },
    ],
    { reviewer, track: true },
  );
  assert.equal(changes.length, 6);
  const xml = documentXml(bytes);
  assert.match(
    xml,
    /<w:del [^>]*w:author="Ana Souza"[^>]*w:date="2027-01-05T09:00:00Z"/u,
  );
  assert.match(xml, /<w:delText[^>]*>thirty</u);
  // The bold of the words replaced is kept.
  assert.match(
    xml,
    /<w:ins [^>]*><w:r><w:rPr>(?:(?!<\/w:rPr>).)*<w:b\/>.*?fourteen</u,
  );
  const shown = await read(bytes);
  assert.match(
    shown,
    /Comment 0 \(Ana Souza, 2027-01-05\) on "of the date of the invoice": Should this run from receipt\? Check with finance\./u,
  );
  assert.match(shown, /Ana Souza, 2027-01-05 deleted "thirty"/u);

  const settle = (op: string) => editOfficeFile(bytes, "docx", [{ op }]).bytes;
  const withoutNotes = (text: string) =>
    text
      .split("\n")
      .filter(
        (line) =>
          !/^(?:Comments?|Tracked)/u.test(line) &&
          line !== "Check with finance.",
      )
      .join("\n");
  assert.equal(withoutNotes(await read(settle("reject_changes"))), before);
  const accepted = withoutNotes(await read(settle("accept_changes")));
  assert.match(accepted, /within fourteen \(14\) days of the date/u);
  assert.doesNotMatch(accepted, /Interest accrues/u);
  assert.match(
    accepted,
    /limited to the fees paid in the last 12 months\.\n\nNothing limits liability for fraud\./u,
  );
  assert.match(accepted, /Design \| 1,200/u);
  assert.doesNotMatch(
    documentXml(settle("accept_changes")),
    /<w:(?:ins|del) /u,
  );
});

test("comments can be answered and closed", async () => {
  const first = editOfficeFile(
    await contract(),
    "docx",
    [{ find: "unlimited", op: "add_comment", text: "Too wide." }],
    { reviewer },
  ).bytes;
  const { bytes } = editOfficeFile(
    first,
    "docx",
    [
      { commentId: 0, op: "reply_comment", text: "Agreed, capped now." },
      { commentId: 0, op: "resolve_comment" },
    ],
    { reviewer: { ...reviewer, author: "Teyrin" } },
  );
  const text = await read(bytes);
  assert.match(
    text,
    /Comment 0 \(Ana Souza, 2027-01-05, resolved\) on "unlimited"/u,
  );
  assert.match(
    text,
    /Comment 1 \(Teyrin, 2027-01-05\) in reply to comment 0: Agreed/u,
  );
  assert.throws(
    () =>
      editOfficeFile(bytes, "docx", [{ commentId: 9, op: "resolve_comment" }]),
    /comments are 0, 1/u,
  );
});

test("any mix of edits rejects back to the original exactly", () => {
  // A small repeatable generator, so a failure can be run again.
  let seed = 7;
  const next = (limit: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % limit;
  };
  const words =
    "the Client shall pay £5 within 30 days, notice; tab\there and “then” 天".split(
      " ",
    );
  const phrase = () =>
    Array.from({ length: 1 + next(9) }, () => words[next(words.length)]).join(
      " ",
    );
  const esc = (text: string) =>
    text.replace(/\t/gu, '</w:t><w:tab/><w:t xml:space="preserve">');
  for (let round = 0; round < 300; round += 1) {
    const runs = Array.from({ length: 1 + next(5) }, () => {
      const run = `<w:r>${next(2) ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t xml:space="preserve">${esc(phrase())} </w:t></w:r>`;
      return next(5) === 0
        ? `<w:ins w:id="${100 + next(900)}" w:author="Other" w:date="2026-01-01T00:00:00Z">${run}</w:ins>`
        : next(6) === 0
          ? `<w:hyperlink w:anchor="a">${run}</w:hyperlink>`
          : run;
    }).join("");
    const document = new DOMParser().parseFromString(
      `<w:document xmlns:w="${NS.wordprocessing}"><w:body><w:p>${runs}</w:p><w:p><w:r><w:t>End</w:t></w:r></w:p></w:body></w:document>`,
      "text/xml",
    );
    const paragraph = document.getElementsByTagNameNS(
      NS.wordprocessing,
      "p",
    )[0]!;
    const before = visibleText(paragraph);
    const editor = new TrackedEditor(document, reviewer);
    let after = before;
    for (let turn = 0; turn < 3; turn += 1) {
      const at = next(after.length + 1);
      const end = Math.min(after.length, at + next(12));
      after = after.slice(0, at) + (next(3) ? phrase() : "") + after.slice(end);
      editor.rewrite(paragraph, after);
      assert.equal(visibleText(paragraph), after, `round ${round}`);
    }
    const text = new XMLSerializer().serializeToString(document);
    const copy = () => new DOMParser().parseFromString(text, "text/xml");
    for (const [accept, wanted] of [
      [true, after],
      [false, before],
    ] as const) {
      const settled = copy();
      settleChanges(settled, accept, "Ana Souza");
      assert.equal(
        visibleText(settled.getElementsByTagNameNS(NS.wordprocessing, "p")[0]!),
        wanted,
        `round ${round} ${accept ? "accept" : "reject"}`,
      );
    }
    assert.doesNotMatch(text, /<w:ins [^>]*><w:ins /u);
  }
});

test("a Word form is filled by field name and by printed label", async () => {
  const parts = unzipSync(await contract());
  const xml = strFromU8(parts["word/document.xml"]!);
  const w14 =
    'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"';
  const control = (about: string, text: string) =>
    `<w:sdt><w:sdtPr>${about}</w:sdtPr><w:sdtContent><w:r><w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr><w:t>${text}</w:t></w:r></w:sdtContent></w:sdt>`;
  const row = (...cells: string[]) =>
    `<w:tr>${cells.map((cell) => `<w:tc><w:p>${cell ? `<w:r><w:t>${cell}</w:t></w:r>` : ""}</w:p></w:tc>`).join("")}</w:tr>`;
  parts["word/document.xml"] = strToU8(
    xml.replace(
      /<w:sectPr/u,
      `<w:p>${control('<w:alias w:val="Company name"/><w:showingPlcHdr/><w:text/>', "Click here to enter text")}</w:p>` +
        `<w:p>${control(`<w:alias w:val="Insured"/><w14:checkbox ${w14}><w14:checked w14:val="0"/></w14:checkbox>`, "☐")}</w:p>` +
        `<w:p>${control('<w:alias w:val="Country"/><w:dropDownList><w:listItem w:displayText="France" w:value="FR"/><w:listItem w:displayText="Kenya" w:value="KE"/></w:dropDownList>', "Choose")}</w:p>` +
        `<w:p><w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="Text1"/><w:textInput/></w:ffData></w:fldChar></w:r><w:r><w:instrText> FORMTEXT </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>     </w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
        `<w:tbl>${row("Registered address:", "")}${row("Contact *", "……")}</w:tbl><w:p><w:r><w:t>Signed: ____________</w:t></w:r></w:p><w:sectPr`,
    ),
  );
  const form = zipSync(parts);
  const listed = await read(form);
  assert.match(listed, /Company name \(text\)\n/u);
  assert.match(listed, /Country \(choice: France; Kenya\)/u);
  const fields = [
    { name: "Company name", value: "Rivière & Fils" },
    { name: "insured", value: true },
    { name: "Country", value: "Kenya" },
    { name: "Text1", value: "PO 77" },
    { name: "Registered address", value: "1 Moi Avenue\nNairobi" },
    { name: "Contact", value: "Wanjiru" },
    { name: "Signed", value: "W. Kamau" },
    { name: "Shoe size", value: "9" },
  ];
  const { bytes, changes } = editOfficeFile(form, "docx", [
    { fields, op: "fill_fields" },
  ]);
  assert.deepEqual(changes, ["Filled in 7 fields. Not found: Shoe size."]);
  const text = await read(bytes);
  assert.match(text, /Company name \(text\) = Rivière & Fils/u);
  assert.match(text, /☒/u);
  assert.match(text, /PO 77/u);
  assert.match(text, /Registered address: \| 1 Moi Avenue Nairobi/u);
  assert.match(text, /Contact \* \| Wanjiru/u);
  assert.match(text, /Signed: W\. Kamau/u);
  assert.doesNotMatch(documentXml(bytes), /PlaceholderText|showingPlcHdr/u);
  assert.throws(
    () =>
      editOfficeFile(form, "docx", [
        { fields: [{ name: "Country", value: "Peru" }], op: "fill_fields" },
      ]),
    /one of: France; Kenya/u,
  );
});

test("a change can carry its own reason as a comment", async () => {
  const before = await contract();
  const { bytes, changes } = editOfficeFile(
    before,
    "docx",
    [
      {
        comment: "Too wide for this fee.",
        find: "unlimited",
        op: "replace_text",
        replace: "limited to the fees paid",
      },
    ],
    { reviewer, track: true },
  );
  assert.match(changes.join(" "), /Added its comment/u);
  assert.match(
    await read(bytes),
    /on "limited to the fees paid": Too wide for this fee\./u,
  );
  assert.throws(
    () =>
      editOfficeFile(before, "docx", [
        {
          blocks: [{ text: "x", type: "paragraph" }],
          comment: "Why",
          op: "append_blocks",
        },
      ]),
    /Use add_comment/u,
  );
});

test("Word edit supports table row append/insert/delete, highlights, clear_highlights, diagram text, header logo swap, and updateFields", async () => {
  const TINY_1PX_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const base = await buildOfficeFile({
    blocks: [
      { level: 1, text: "Register", type: "heading" },
      {
        text: "Alpha **split** beta gamma clause awaiting review.",
        type: "paragraph",
      },
      {
        bordered: true,
        columns: ["Rev", "Date", "Notes"],
        rows: [
          ["First Issue", "01.04.26", "Initial draft"],
          ["", "", ""],
        ],
        type: "table",
      },
      {
        columns: ["Only"],
        rows: [],
        type: "table",
      },
    ],
    brandProfile: {
      headerText: "Version 1: April 2026",
      logoDataUrl: `data:image/png;base64,${TINY_1PX_PNG_BASE64}`,
      logoPlacement: "header_left",
    },
    kind: "document",
    title: "Controlled Plan",
  });
  // Inject a SmartArt diagram part into the fixture zip.
  const parts = unzipSync(base.bytes);
  parts["word/diagrams/data1.xml"] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?><dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>Old Manager</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>',
  );
  const withDiagram = zipSync(parts, { level: 6 });

  const edited = editOfficeFile(withDiagram, "docx", [
    {
      cells: ["Second Issue", "15.05.26", "Added & updated <details>"],
      highlight: "yellow",
      op: "insert_table_row",
      row: 3,
      table: 1,
    },
    {
      op: "append_table_rows",
      rows: [["Third Issue", "01.06.26", "Final issue"]],
      table: 1,
    },
    {
      op: "delete_table_row",
      row: 4,
      table: 1,
    },
    {
      color: "yellow",
      find: "split beta",
      op: "highlight_text",
    },
    {
      find: "Version 1",
      op: "replace_text",
      replace: "Version 2",
    },
    {
      diagram: 1,
      find: "Old Manager",
      op: "replace_diagram_text",
      replace: "New Manager",
    },
    {
      image: {
        base64: TINY_1PX_PNG_BASE64,
        mediaType: "image/png",
      },
      location: "header",
      op: "replace_image",
      picture: 1,
    },
  ]);

  const outParts = unzipSync(edited.bytes);
  const settings = strFromU8(outParts["word/settings.xml"]!);
  assert.match(settings, /updateFields[^>]*w:val="true"/u);
  const outDoc = strFromU8(outParts["word/document.xml"]!);
  assert.match(outDoc, /Second Issue/u);
  assert.match(outDoc, /Added &amp; updated &lt;details&gt;/u);
  assert.match(outDoc, /Third Issue/u);
  assert.match(outDoc, /w:highlight w:val="yellow"/u);
  const outDiag = strFromU8(outParts["word/diagrams/data1.xml"]!);
  assert.match(outDiag, /New Manager/u);
  assert.doesNotMatch(outDiag, /Old Manager/u);

  const cleared = editOfficeFile(edited.bytes, "docx", [
    { color: "yellow", op: "clear_highlights" },
  ]);
  const clearedDoc = strFromU8(unzipSync(cleared.bytes)["word/document.xml"]!);
  assert.doesNotMatch(clearedDoc, /w:highlight w:val="yellow"/u);

  assert.throws(
    () =>
      editOfficeFile(withDiagram, "docx", [
        { op: "delete_table_row", row: 1, table: 2 },
      ]),
    /last row/u,
  );
});

async function makeRegisterDoc(extraCellXml?: string): Promise<Uint8Array> {
  const plan = parseDocumentPlan({
    blocks: [
      {
        columns: ["Name", "Notes"],
        rows: [
          ["Alice", "Review later"],
          ["Bob", "Confirmed"],
        ],
        type: "table",
      },
    ],
    kind: "document",
    title: "Register",
  });
  const built = await buildOfficeFile(plan);
  const parts = unzipSync(built.bytes);
  const docXml = strFromU8(parts["word/document.xml"]!);
  // Turn Bob's Notes cell into a 2-paragraph cell (plus optional hyperlink/nested/merge XML).
  const bobCell = '<w:t xml:space="preserve">Confirmed</w:t></w:r></w:p>';
  assert.match(
    docXml,
    new RegExp(bobCell.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
  );
  const secondPara =
    extraCellXml ??
    '<w:p><w:r><w:t xml:space="preserve">Bob-only second note</w:t></w:r></w:p>';
  parts["word/document.xml"] = strToU8(
    docXml.replace(bobCell, `${bobCell}${secondPara}`),
  );
  return zipSync(parts, { level: 6 });
}

function tableRowsAsMatrix(bytes: Uint8Array): string[][] {
  const doc = new DOMParser().parseFromString(
    strFromU8(unzipSync(bytes)["word/document.xml"]!),
    "application/xml",
  );
  const tbl = doc.getElementsByTagNameNS(NS.wordprocessing, "tbl")[0]!;
  return Array.from(tbl.childNodes)
    .filter((n) => n.nodeType === 1 && n.localName === "tr")
    .map((tr) =>
      Array.from(tr.childNodes)
        .filter((n) => n.nodeType === 1 && n.localName === "tc")
        .map((tc) =>
          Array.from(tc.childNodes)
            .filter((n) => n.nodeType === 1 && n.localName === "p")
            .map((p) => {
              const ts = (p as XmlElement).getElementsByTagNameNS(
                NS.wordprocessing,
                "t",
              );
              return Array.from(ts)
                .map((t) => t.textContent ?? "")
                .join("");
            })
            .filter((s) => s.length > 0)
            .join("\n"),
        ),
    );
}

test("round 6 P1: uneven rows clear omitted multi-paragraph cells and reject wider rows atomically", async () => {
  const base = await makeRegisterDoc();
  // Short appended row: Cara must have a blank Notes cell (no leaked "Bob-only second note").
  const appended = editOfficeFile(base, "docx", [
    { op: "append_table_rows", rows: [["Cara"]], table: 1 },
  ]);
  assert.deepEqual(tableRowsAsMatrix(appended.bytes), [
    ["Name", "Notes"],
    ["Alice", "Review later"],
    ["Bob", "Confirmed\nBob-only second note"],
    ["Cara", ""],
  ]);

  // Wide appended row must throw BEFORE appending Cara.
  assert.throws(
    () =>
      editOfficeFile(base, "docx", [
        {
          op: "append_table_rows",
          rows: [["Cara"], ["Dana", "New", "Third-field"]],
          table: 1,
        },
      ]),
    /exceeds the template row's 2 columns/u,
  );

  // Short inserted row clears omitted multi-paragraph cell.
  const inserted = editOfficeFile(base, "docx", [
    { cells: ["Cara"], op: "insert_table_row", row: 3, table: 1 },
  ]);
  assert.deepEqual(tableRowsAsMatrix(inserted.bytes), [
    ["Name", "Notes"],
    ["Alice", "Review later"],
    ["Cara", ""],
    ["Bob", "Confirmed\nBob-only second note"],
  ]);

  // Wide inserted row is rejected.
  assert.throws(
    () =>
      editOfficeFile(base, "docx", [
        {
          cells: ["Dana", "New", "Third-field"],
          op: "insert_table_row",
          row: 3,
          table: 1,
        },
      ]),
    /3 cells into a template row with 2 columns/u,
  );
});

test("round 6 P1: hyperlinks do not leak into cloned rows and merged/nested template rows are refused", async () => {
  // Hyperlink in template row must not copy <w:hyperlink> into appended/inserted rows.
  const withHyperlink = await makeRegisterDoc(
    '<w:p><w:hyperlink r:id="rId9"><w:r><w:t xml:space="preserve">Secret link</w:t></w:r></w:hyperlink></w:p>',
  );
  const parts = unzipSync(withHyperlink);
  const docWithLink = strFromU8(parts["word/document.xml"]!).replace(
    '<w:t xml:space="preserve">Confirmed</w:t>',
    '<w:t xml:space="preserve">Confirmed</w:t></w:r><w:hyperlink r:id="rId9"><w:r><w:rPr><w:color w:val="0000FF"/><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">link</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"></w:t>',
  );
  parts["word/document.xml"] = strToU8(docWithLink);
  const linkDoc = zipSync(parts, { level: 6 });
  const cloned = editOfficeFile(linkDoc, "docx", [
    { op: "append_table_rows", rows: [["Cara", "Plain note"]], table: 1 },
  ]);
  const outXml = strFromU8(unzipSync(cloned.bytes)["word/document.xml"]!);
  const caraRowMatch =
    /<w:tr>(?:(?!<\/w:tr>).)*Cara(?:(?!<\/w:tr>).)*<\/w:tr>/su.exec(outXml);
  assert.ok(caraRowMatch);
  assert.doesNotMatch(caraRowMatch[0], /w:hyperlink/u);
  assert.doesNotMatch(caraRowMatch[0], /Secret link/u);
  assert.doesNotMatch(caraRowMatch[0], /0000FF/u);

  // Horizontally merged cell (gridSpan=2) rejected.
  const mergedBase = unzipSync(await makeRegisterDoc());
  const rawMergedXml = strFromU8(mergedBase["word/document.xml"]!);
  const mergedXml = rawMergedXml.replace(
    /<w:tc><w:tcPr>/u,
    '<w:tc><w:tcPr><w:gridSpan w:val="2"/>',
  );
  // Apply to the last row (Bob), which is the default template row.
  const mergedDoc = new DOMParser().parseFromString(
    rawMergedXml,
    "application/xml",
  );
  const mergedRows = Array.from(
    mergedDoc.getElementsByTagNameNS(NS.wordprocessing, "tr"),
  );
  const bobTc = Array.from(mergedRows.at(-1)!.childNodes).find(
    (n) => n.nodeType === 1 && n.localName === "tc",
  ) as XmlElement;
  let bobTcPr = Array.from(bobTc.childNodes).find(
    (n) => n.nodeType === 1 && n.localName === "tcPr",
  ) as XmlElement | undefined;
  if (!bobTcPr) {
    bobTcPr = mergedDoc.createElementNS(NS.wordprocessing, "w:tcPr");
    bobTc.insertBefore(bobTcPr, bobTc.firstChild);
  }
  const gridSpan = mergedDoc.createElementNS(NS.wordprocessing, "w:gridSpan");
  gridSpan.setAttributeNS(NS.wordprocessing, "w:val", "2");
  bobTcPr.appendChild(gridSpan);
  assert.notEqual(mergedXml, rawMergedXml);
  mergedBase["word/document.xml"] = strToU8(
    new XMLSerializer().serializeToString(mergedDoc),
  );
  assert.throws(
    () =>
      editOfficeFile(zipSync(mergedBase, { level: 6 }), "docx", [
        { op: "append_table_rows", rows: [["Cara", "x"]], table: 1 },
      ]),
    /horizontally merged/u,
  );

  // Vertically merged cell (vMerge) rejected.
  const vMergeBase = unzipSync(await makeRegisterDoc());
  const vMergeDoc = new DOMParser().parseFromString(
    strFromU8(vMergeBase["word/document.xml"]!),
    "application/xml",
  );
  const vRows = Array.from(
    vMergeDoc.getElementsByTagNameNS(NS.wordprocessing, "tr"),
  );
  const vBobTc = Array.from(vRows.at(-1)!.childNodes).find(
    (n) => n.nodeType === 1 && n.localName === "tc",
  ) as XmlElement;
  let vBobTcPr = Array.from(vBobTc.childNodes).find(
    (n) => n.nodeType === 1 && n.localName === "tcPr",
  ) as XmlElement | undefined;
  if (!vBobTcPr) {
    vBobTcPr = vMergeDoc.createElementNS(NS.wordprocessing, "w:tcPr");
    vBobTc.insertBefore(vBobTcPr, vBobTc.firstChild);
  }
  const vMerge = vMergeDoc.createElementNS(NS.wordprocessing, "w:vMerge");
  vMerge.setAttributeNS(NS.wordprocessing, "w:val", "restart");
  vBobTcPr.appendChild(vMerge);
  vMergeBase["word/document.xml"] = strToU8(
    new XMLSerializer().serializeToString(vMergeDoc),
  );
  assert.throws(
    () =>
      editOfficeFile(zipSync(vMergeBase, { level: 6 }), "docx", [
        { op: "append_table_rows", rows: [["Cara", "x"]], table: 1 },
      ]),
    /vertically merged/u,
  );

  // Nested table in template row rejected.
  const nestedBase = await makeRegisterDoc(
    "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>nested</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p/>",
  );
  assert.throws(
    () =>
      editOfficeFile(nestedBase, "docx", [
        { op: "append_table_rows", rows: [["Cara", "x"]], table: 1 },
      ]),
    /nested table/u,
  );
});

test("round 6 P1: tracked append, insert and delete row settle cleanly on accept and reject", async () => {
  const base = await makeRegisterDoc();
  const baseMatrix = [
    ["Name", "Notes"],
    ["Alice", "Review later"],
    ["Bob", "Confirmed\nBob-only second note"],
  ];

  // Tracked append_table_rows
  const appTracked = editOfficeFile(
    base,
    "docx",
    [{ op: "append_table_rows", rows: [["Cara", "Added"]], table: 1 }],
    { reviewer, track: true },
  );
  const appAccepted = editOfficeFile(appTracked.bytes, "docx", [
    { op: "accept_changes" },
  ]);
  const appRejected = editOfficeFile(appTracked.bytes, "docx", [
    { op: "reject_changes" },
  ]);
  assert.deepEqual(tableRowsAsMatrix(appAccepted.bytes), [
    ...baseMatrix,
    ["Cara", "Added"],
  ]);
  assert.deepEqual(tableRowsAsMatrix(appRejected.bytes), baseMatrix);

  // Tracked insert_table_row
  const insTracked = editOfficeFile(
    base,
    "docx",
    [{ cells: ["Cara", "Middle"], op: "insert_table_row", row: 3, table: 1 }],
    { reviewer, track: true },
  );
  const insAccepted = editOfficeFile(insTracked.bytes, "docx", [
    { op: "accept_changes" },
  ]);
  const insRejected = editOfficeFile(insTracked.bytes, "docx", [
    { op: "reject_changes" },
  ]);
  assert.deepEqual(tableRowsAsMatrix(insAccepted.bytes), [
    ["Name", "Notes"],
    ["Alice", "Review later"],
    ["Cara", "Middle"],
    ["Bob", "Confirmed\nBob-only second note"],
  ]);
  assert.deepEqual(tableRowsAsMatrix(insRejected.bytes), baseMatrix);

  // Tracked delete_table_row (multi-paragraph row Bob)
  const delTracked = editOfficeFile(
    base,
    "docx",
    [{ op: "delete_table_row", row: 3, table: 1 }],
    { reviewer, track: true },
  );
  const delAccepted = editOfficeFile(delTracked.bytes, "docx", [
    { op: "accept_changes" },
  ]);
  const delRejected = editOfficeFile(delTracked.bytes, "docx", [
    { op: "reject_changes" },
  ]);
  assert.deepEqual(tableRowsAsMatrix(delAccepted.bytes), [
    ["Name", "Notes"],
    ["Alice", "Review later"],
  ]);
  assert.deepEqual(tableRowsAsMatrix(delRejected.bytes), baseMatrix);
});

test("round 6 P1: tracked edits refuse unsupported SmartArt diagram mutations before saving", async () => {
  const plan = parseDocumentPlan({
    blocks: [
      { text: "Site lead: Old Manager.", type: "paragraph" },
      { text: "Backup lead: Old Manager.", type: "paragraph" },
    ],
    kind: "document",
    title: "Linked Diagram Test",
  });
  const built = await buildOfficeFile(plan);
  const parts = unzipSync(built.bytes);
  parts["word/diagrams/data1.xml"] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?><dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>Old Manager</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>',
  );
  const fixture = zipSync(parts, { level: 6 });

  assert.throws(
    () =>
      editOfficeFile(
        fixture,
        "docx",
        [{ find: "Old Manager", op: "replace_text", replace: "New Manager" }],
        { reviewer, track: true },
      ),
    /word\/diagrams\/data1\.xml/u,
  );
  assert.throws(
    () =>
      editOfficeFile(
        fixture,
        "docx",
        [
          {
            diagram: 1,
            find: "Old Manager",
            op: "replace_diagram_text",
            replace: "New Manager",
          },
        ],
        { reviewer, track: true },
      ),
    /word\/diagrams\/data1\.xml/u,
  );
});

test("round 6 P2: highlight on replacement colours only newly replaced spans and reverses cleanly", async () => {
  const plan = parseDocumentPlan({
    blocks: [
      {
        text: "Contact New Manager or Old Manager today, or call Old Manager later.",
        type: "paragraph",
      },
      {
        columns: ["Role", "Holder"],
        rows: [["Manager", "Old Manager"]],
        type: "table",
      },
    ],
    kind: "document",
    title: "Highlight Precision",
  });
  const base = (await buildOfficeFile(plan)).bytes;

  const highlightedRuns = (bytes: Uint8Array): string[] => {
    const doc = new DOMParser().parseFromString(
      strFromU8(unzipSync(bytes)["word/document.xml"]!),
      "application/xml",
    );
    const out: string[] = [];
    for (const r of Array.from(
      doc.getElementsByTagNameNS(NS.wordprocessing, "r"),
    )) {
      if (r.getElementsByTagNameNS(NS.wordprocessing, "highlight").length > 0) {
        const ts = r.getElementsByTagNameNS(NS.wordprocessing, "t");
        out.push(
          Array.from(ts)
            .map((t) => t.textContent ?? "")
            .join(""),
        );
      }
    }
    return out;
  };

  // Direct replace_text with length change & pre-existing target text.
  const direct = editOfficeFile(base, "docx", [
    {
      find: "Old Manager",
      highlight: "yellow",
      op: "replace_text",
      replace: "Acting Site Manager",
    },
  ]);
  assert.deepEqual(highlightedRuns(direct.bytes), [
    "Acting Site Manager",
    "Acting Site Manager",
    "Acting Site Manager",
  ]);
  // Pre-existing "New Manager" remains unhighlighted.
  const directSameLen = editOfficeFile(base, "docx", [
    {
      find: "Old Manager",
      highlight: "yellow",
      op: "replace_text",
      replace: "New Manager",
    },
  ]);
  assert.deepEqual(highlightedRuns(directSameLen.bytes), [
    "New Manager",
    "New Manager",
    "New Manager",
  ]);

  // Tracked replace_text + highlight: accept keeps ONLY new spans highlighted; reject removes ALL highlights.
  const trackedEdit = editOfficeFile(
    base,
    "docx",
    [
      {
        find: "Old Manager",
        highlight: "yellow",
        op: "replace_text",
        replace: "New Manager",
      },
    ],
    { reviewer, track: true },
  );
  const accepted = editOfficeFile(trackedEdit.bytes, "docx", [
    { op: "accept_changes" },
  ]);
  assert.deepEqual(highlightedRuns(accepted.bytes), [
    "New Manager",
    "New Manager",
    "New Manager",
  ]);
  const rejected = editOfficeFile(trackedEdit.bytes, "docx", [
    { op: "reject_changes" },
  ]);
  assert.deepEqual(highlightedRuns(rejected.bytes), []);

  // Tracked replace_paragraph & replace_table_cell with highlight also restore cleanly on reject.
  const cellTracked = editOfficeFile(
    base,
    "docx",
    [
      {
        column: 2,
        highlight: "yellow",
        op: "replace_table_cell",
        row: 2,
        table: 1,
        text: "Acting Lead",
      },
    ],
    { reviewer, track: true },
  );
  const cellRejected = editOfficeFile(cellTracked.bytes, "docx", [
    { op: "reject_changes" },
  ]);
  assert.deepEqual(highlightedRuns(cellRejected.bytes), []);
  assert.deepEqual(tableRowsAsMatrix(cellRejected.bytes), [
    ["Role", "Holder"],
    ["Manager", "Old Manager"],
  ]);
  const cellAccepted = editOfficeFile(cellTracked.bytes, "docx", [
    { op: "accept_changes" },
  ]);
  assert.deepEqual(highlightedRuns(cellAccepted.bytes), ["Acting Lead"]);
});

test("a rule added to a numbered list joins it, however it is asked for", async () => {
  const plan = parseDocumentPlan({
    blocks: [
      { text: "Please follow these two rules.", type: "paragraph" },
      {
        items: [
          "**No smoking** – Please keep the cottage smoke-free.",
          "**Leave it tidy** – Wash up before you go.",
        ],
        type: "numbered",
      },
      { text: "Thank you for staying.", type: "paragraph" },
    ],
    kind: "document",
    title: "House rules",
  });
  const original = (await buildOfficeFile(plan)).bytes;
  const rule = "**Recycling on Thursdays** – Rinse everything first.";
  const added = (operations: readonly unknown[], from = original) =>
    editOfficeFile(from, "docx", operations).bytes;
  const lines = (bytes: Uint8Array) => {
    const document = new DOMParser().parseFromString(
      documentXml(bytes),
      "text/xml",
    );
    return Array.from(
      document.getElementsByTagNameNS(NS.wordprocessing, "p"),
    ).map((paragraph) => ({
      bold: Array.from(paragraph.getElementsByTagNameNS(NS.wordprocessing, "r"))
        .filter((run) => {
          const mark = run.getElementsByTagNameNS(NS.wordprocessing, "b")[0];
          return (
            mark && mark.getAttributeNS(NS.wordprocessing, "val") !== "false"
          );
        })
        .map((run) => run.textContent)
        .join(""),
      list:
        paragraph
          .getElementsByTagNameNS(NS.wordprocessing, "numId")[0]
          ?.getAttributeNS(NS.wordprocessing, "val") ?? "",
      text: visibleText(paragraph),
    }));
  };
  const find = "Leave it tidy";
  const withNumber = added([
    {
      blocks: [{ text: "3. Something else", type: "paragraph" }],
      find,
      op: "insert_after",
    },
  ]);
  for (const bytes of [
    added([
      {
        blocks: [{ items: [rule], type: "numbered" }],
        find,
        op: "insert_after",
      },
    ]),
    added([
      {
        blocks: [{ text: `3. ${rule}`, type: "paragraph" }],
        find,
        op: "insert_after",
      },
    ]),
    added(
      [{ find: "Something else", op: "replace_paragraph", text: `3. ${rule}` }],
      withNumber,
    ),
  ]) {
    const all = lines(bytes);
    const index = all.findIndex((line) => line.text.startsWith("Recycling"));
    assert.deepEqual(
      { bold: all[index]!.bold, text: all[index]!.text },
      {
        bold: "Recycling on Thursdays",
        text: "Recycling on Thursdays – Rinse everything first.",
      },
    );
    assert.ok(all[index]!.list);
    assert.equal(all[index]!.list, all[index - 1]!.list);
    assert.match(all[index + 1]!.text, /^Thank you/u);
  }
  assert.match(
    await read(
      added([
        { find: "two rules", op: "replace_text", replace: "**three** rules" },
      ]),
    ),
    /follow these three rules/u,
  );
});
