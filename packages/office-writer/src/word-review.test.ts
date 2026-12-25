import assert from "node:assert/strict";
import test from "node:test";

import { extractFile } from "@teyrin/file-extraction";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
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
