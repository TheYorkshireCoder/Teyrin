import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { assertModelToolDefinition, type JsonObject } from "@teyrin/contracts";
import { pdfWithPages } from "@teyrin/file-extraction/fixtures";
import {
  buildOfficeFile,
  buildPrimaveraXer,
  parseProgrammePlan,
  BUILT_IN_LANGUAGES,
  PRICED_LABELS,
  scheduleProgramme,
} from "@teyrin/office-writer";

import {
  documentTools,
  fileTools,
  PRICED_LABEL_LIST,
  PRINTED_LANGUAGES,
} from "../src/main/chat-tools.js";
import { MEASURE_TOOL } from "../src/main/measure-tool.js";
import type { DocumentAuthoring } from "../src/main/document-authoring.js";
import type { PageMeasureV1, PdfTextV1 } from "../src/main/file-page-view.js";
import {
  concernsMeasuring,
  concernsPrices,
  concernsProgramme,
  filterToolsForProfile,
  selectAdaptiveToolProfile,
} from "../src/main/tool-profiles.js";
import { CHAT, pick, PNG, SIGNAL, withRuntime } from "./document-harness.js";

const toolsFor = (authoring: DocumentAuthoring) =>
  documentTools(
    {
      create: (plan, signal) =>
        authoring.create(plan, "task_plan", "request_plan", signal, "internal"),
      edit: (request, signal) =>
        authoring.edit(
          request,
          CHAT,
          "task_plan",
          "request_plan",
          signal,
          "internal",
        ),
      priced: (plan, signal) =>
        authoring.priced(plan, "task_plan", "request_plan", signal, "internal"),
      read: (id, part) => authoring.read(id, part),
    },
    24_000,
  );
const idOf = (content: string, before: string) =>
  new RegExp(`${before}[^;]*\\(artifactId: ([^)]+)\\)`, "u").exec(content)![1]!;

const APPLICATION: JsonObject = {
  currency: "GBP",
  date: "2027-01-31",
  kind: "payment_application",
  language: "en",
  number: "1",
  retentionPercent: 5,
  sections: [
    {
      lines: [
        {
          description: "Groundworks",
          amount: 10_000,
          percentComplete: 50,
          ref: "1",
        },
        {
          description: "Frame",
          amount: 20_000,
          percentComplete: 0,
          ref: "2",
        },
      ],
    },
  ],
  taxes: [{ name: "VAT 20%", rate: 20 }],
};

test("an application for payment is made, and the next one follows from it", async () => {
  await withRuntime(
    async ({ authoring, printed }) => {
      const tool = pick(toolsFor(authoring), "documents.priced");
      assert.equal(tool.effectClass, "write");
      const first = await tool.execute(APPLICATION, SIGNAL);
      assert.equal(first.status, "success", first.content);
      assert.equal(printed.length, 1);
      assert.equal(first.artifactLocators?.length, 2);
      // 5,000 less 5% is 4,750; with VAT 5,700.
      assert.match(first.content, /Total: £5,700\.00/u);

      const workbook = idOf(first.content, "Excel workbook");
      const second = await tool.execute(
        {
          artifactId: workbook,
          next: true,
          number: "2",
          sections: [
            {
              lines: [
                { percentComplete: 100, ref: "1" },
                { percentComplete: 25, ref: "2" },
              ],
            },
          ],
        },
        SIGNAL,
      );
      assert.equal(second.status, "success", second.content);
      // 15,000 less 750 less the 4,750 before is 9,500; with VAT 11,400.
      assert.match(second.content, /Total: £11,400\.00/u);

      // Another copy, for Word, and nothing else made again.
      const word = await tool.execute(
        { artifactId: workbook, formats: ["docx"] },
        SIGNAL,
      );
      assert.equal(word.status, "success", word.content);
      assert.equal(word.artifactLocators?.length, 1);
      assert.match(
        (await authoring.read(idOf(word.content, "Word document"), 1)) ?? "",
        /Groundworks/u,
      );

      const wrong = await tool.execute({ artifactId: "artifact_no" }, SIGNAL);
      assert.equal(wrong.status, "error");
      const unknown = await tool.execute(
        {
          ...APPLICATION,
          taxes: [],
          sections: [
            { lines: [{ description: "x", amount: 1, taxes: ["GST"] }] },
          ],
        },
        SIGNAL,
      );
      assert.equal(unknown.status, "error");
      assert.match(unknown.content, /GST/u);
    },
    { country: () => "GB" },
  );
});

test("currency comes from the request, then the country, then the computer", async () => {
  const invoice: JsonObject = {
    kind: "invoice",
    language: "en",
    sections: [
      { lines: [{ description: "Work", price: 1234.5, quantity: 1 }] },
    ],
  };
  await withRuntime(
    async ({ authoring }) => {
      const tool = pick(toolsFor(authoring), "documents.priced");
      const said = await tool.execute({ ...invoice, currency: "EUR" }, SIGNAL);
      assert.match(said.content, /Total: €1,234\.50/u);
      assert.doesNotMatch(said.content, /this computer/u);
      const there = await tool.execute(
        { ...invoice, country: "JP", language: "ja" },
        SIGNAL,
      );
      assert.match(there.content, /1,235/u);
      assert.match(there.content, /Made "請求書"/u);
      assert.doesNotMatch(there.content, /still in English/u);
      const swahili = await tool.execute(
        { ...invoice, country: "KE", language: "sw" },
        SIGNAL,
      );
      assert.match(swahili.content, /still in English.*Invoice.*Amount/u);
      const named = await tool.execute(
        {
          ...invoice,
          country: "KE",
          labels: [{ english: "Invoice", translation: "Ankara" }],
          language: "sw",
        },
        SIGNAL,
      );
      assert.match(named.content, /Made "Ankara"/u);
      const here = await tool.execute(invoice, SIGNAL);
      assert.match(here.content, /USD, was taken from this computer/u);
      assert.match(here.content, /Total: (?:US)?\$1,234\.50/u);
      assert.match(here.content, /not a structured e-invoice/u);
    },
    { country: () => "US" },
  );
  assert.equal(PRICED_LABEL_LIST, PRICED_LABELS.join(", "));
  assert.equal(PRINTED_LANGUAGES, BUILT_IN_LANGUAGES.join(", "));
});

test("a contract is edited with tracked changes and comments in the person's name", async () => {
  await withRuntime(async ({ authoring, directory, files }) => {
    const contract = await buildOfficeFile({
      blocks: [
        {
          text: "Payment is due within 30 days of invoice.",
          type: "paragraph",
        },
        { text: "Either party may end this agreement.", type: "paragraph" },
      ],
      kind: "document",
      title: "Supply agreement",
    });
    writeFileSync(join(directory, "Agreement.docx"), contract.bytes);
    const { fileId } = await files.importSelectedFile(
      join(directory, "Agreement.docx"),
      { conversationId: CHAT, destination: "chat_only" },
    );
    const edit = pick(toolsFor(authoring), "documents.edit");
    const done = await edit.execute(
      {
        author: "Oak & Co",
        fileId,
        operations: [
          { find: "30 days", op: "replace_text", replace: "14 days" },
          {
            find: "Either party",
            op: "add_comment",
            text: "How much notice?",
          },
        ],
        trackChanges: true,
      },
      SIGNAL,
    );
    assert.equal(done.status, "success", done.content);
    const id = done.artifactLocators![0]!.artifactId;
    const read = await authoring.read(id, 1);
    assert.match(read ?? "", /Tracked changes[\s\S]*Oak & Co/u);
    assert.match(read ?? "", /How much notice\?/u);

    const accepted = await edit.execute(
      { artifactId: id, operations: [{ op: "accept_changes" }] },
      SIGNAL,
    );
    assert.equal(accepted.status, "success", accepted.content);
    const after = await authoring.read(
      accepted.artifactLocators![0]!.artifactId,
      1,
    );
    assert.match(after ?? "", /within 14 days/u);
    assert.doesNotMatch(after ?? "", /30 days/u);
  });
});

test("a PDF form is filled in as a new file, and says what it could not do", async () => {
  const asked: { bytes: Uint8Array; texts: readonly PdfTextV1[] }[] = [];
  await withRuntime(
    async ({ authoring, directory, files }) => {
      const form = pdfWithPages(["Your name:"]);
      writeFileSync(join(directory, "Form.pdf"), form);
      const { fileId } = await files.importSelectedFile(
        join(directory, "Form.pdf"),
        { conversationId: CHAT, destination: "chat_only" },
      );
      const edit = pick(toolsFor(authoring), "documents.edit");
      const done = await edit.execute(
        {
          fileId,
          operations: [
            { fields: [{ name: "Company", value: "Oak" }], op: "fill_fields" },
            { find: "Your name:", op: "place_text", text: "山田" },
          ],
        },
        SIGNAL,
      );
      assert.equal(done.status, "success", done.content);
      assert.match(done.content, /"Form \(filled in\)"/u);
      assert.match(done.content, /Not found on the form: Tax number/u);
      assert.deepEqual(asked[0]!.texts, [{ find: "Your name:", text: "山田" }]);

      // The filled-in copy can be carried on with.
      const more = await edit.execute(
        {
          artifactId: done.artifactLocators![0]!.artifactId,
          operations: [{ left: 5, op: "place_text", text: "x", top: 9 }],
        },
        SIGNAL,
      );
      assert.equal(more.status, "success", more.content);
      assert.notEqual(asked[1]!.bytes.byteLength, 0);

      for (const [operation, said] of [
        [{ op: "replace_text", find: "a", replace: "b" }, /only be filled in/u],
        [{ op: "place_text", text: "x" }, /needs find/u],
        [
          { op: "fill_fields", fields: [{ name: "Nothing", value: "" }] },
          /fields are: Company; Tax/u,
        ],
      ] as const) {
        const refused = await edit.execute(
          { fileId, operations: [operation as unknown as JsonObject] },
          SIGNAL,
        );
        assert.equal(refused.status, "error");
        assert.match(refused.content, said);
      }
    },
    {
      fillPdf: async (bytes, { fields, texts }) => {
        asked.push({ bytes, texts });
        const none = fields[0]?.name === "Nothing";
        return {
          ...(none ? {} : { bytes: pdfWithPages(["Your name: filled"]) }),
          filled: fields.length,
          missing: ["Tax number"],
          names: ["Company", "Tax"],
          placed: texts.length,
          problems: [],
        };
      },
    },
  );
});

test("lengths, areas and counts are worked out from the drawing's scale", async () => {
  const spot = (x: number, y: number, exact = true) => ({ exact, x, y });
  // A 60 by 40 mm room on paper, and a 60 mm written dimension.
  const result: PageMeasureV1 = {
    pageCount: 2,
    picture: { bytes: PNG, mediaType: "image/png", pageCount: 2 },
    scales: ["1:100", "1:20"],
    shapes: [
      [spot(0, 0), spot(60, 0), spot(60, 40), spot(0, 40)],
      [spot(0, 0), spot(15, 0), spot(15, 10), spot(0, 10, false)],
      [spot(0, 0), spot(60, 0), spot(60, 40)],
      [spot(1, 1, false), spot(2, 2, false)],
      [spot(0, 0), spot(60, 0)],
    ],
  };
  const measure = pick(
    fileTools(
      {
        list: () => Promise.resolve([]),
        measure: (fileId, request) =>
          Promise.resolve(
            fileId === "file_plan"
              ? {
                  classification: "confidential" as const,
                  displayName: "A-100.pdf",
                  result:
                    request.page === 1
                      ? {
                          ...result,
                          shapes: result.shapes.slice(0, request.shapes.length),
                        }
                      : { pageCount: 2, scales: [], shapes: [] },
                }
              : undefined,
          ),
        read: () => Promise.resolve(undefined),
        search: () => Promise.resolve([]),
      },
      24_000,
    ),
    "files.measure",
  );
  const p = [1, 1];
  const shapes: JsonObject[] = [
    { kind: "area", name: "Room", points: [p, p, p, p] },
    { kind: "area", minus: true, name: "Cupboard", points: [p, p, p, p] },
    { kind: "length", name: "Skirting", points: [p, p, p] },
    { kind: "count", name: "Sockets", points: [p, p] },
  ];
  const run = (more: JsonObject) =>
    measure.execute({ fileId: "file_plan", shapes, ...more }, SIGNAL);

  const proved = await run({
    known: { from: p, millimetres: 6_000, to: p },
    scale: 100,
  });
  assert.equal(proved.status, "success", proved.content);
  assert.equal(proved.classification, "confidential");
  assert.match(
    proved.content,
    /1\. Room: 24\.00 m² \(258\.3 ft²\), 20\.00 m round/u,
  );
  assert.match(
    proved.content,
    /2\. Cupboard: less 1\.500 m².*1 of 4 points met no/u,
  );
  assert.match(proved.content, /3\. Skirting: 10\.00 m \(32\.81 ft\)/u);
  assert.match(proved.content, /4\. Sockets: 2/u);
  assert.match(proved.content, /Total area: 22\.50 m²/u);
  assert.match(proved.content, /proves the scale of 1:100/u);
  assert.match(proved.content, /More than one scale/u);
  assert.equal(proved.images?.length, 1);

  // An A1 sheet printed at A3 is caught by the written dimension.
  const shrunk = await run({
    known: { from: p, millimetres: 12_000, to: p },
    scale: 100,
  });
  assert.match(shrunk.content, /gives 1:200, not 1:100/u);
  assert.match(shrunk.content, /Room: 96\.00 m²/u);
  assert.match((await run({ scale: 50 })).content, /taken on trust/u);

  const wrong: JsonObject[] = [
    {},
    { page: 2, scale: 100 },
    { fileId: "file_other", scale: 100 },
    { scale: 100, shapes: [{ kind: "area", name: "x", points: [p, p] }] },
    {
      scale: 100,
      shapes: [{ kind: "length", name: "x", points: [p, [101, 2]] }],
    },
  ];
  for (const bad of wrong)
    assert.equal((await run(bad)).status, "error", JSON.stringify(bad));
});

test("the right tools are offered in whatever language people write", () => {
  const names = [
    "documents.create",
    "documents.edit",
    "documents.priced",
    "documents.programme",
    "files.measure",
  ].map((name) => ({ name }));
  for (const prompt of [
    "Make an invoice for three doors at £250 each",
    "Fais une facture pour trois portes à 250 € chacune",
    "Mach mir ein Angebot für drei Türen",
    "Hazme un presupuesto para tres puertas",
    "Faça um orçamento para três portas",
    "请根据这些图纸做一份工程量清单",
    "請求書を作って",
    "견적서를 만들어 주세요",
    "أنشئ فاتورة لثلاثة أبواب",
    "Сделай счёт на три двери",
    "तीन दरवाज़ों का चालान बनाओ",
    "Üç kapı için fatura hazırla",
    "Lập báo giá cho ba cánh cửa",
    "Prepare the next application for payment",
  ]) {
    assert.ok(concernsPrices(prompt), prompt);
    for (const isLocalModel of [false, true]) {
      const decision = selectAdaptiveToolProfile({
        chatMode: "ask",
        codingSessionActive: false,
        hasAttachedFiles: true,
        isLocalModel,
        prompt,
      });
      assert.equal(
        filterToolsForProfile(names, decision, { prompt }).length,
        names.length,
        prompt,
      );
    }
  }
  for (const prompt of [
    "Erstelle einen Bauzeitenplan aus diesen Plänen",
    "Crea un cronograma de obra",
    "帮我做一个施工进度计划",
    "工程表を作成して",
    "أعد جدول زمني للمشروع",
    "Составь график работ",
  ])
    assert.ok(concernsProgramme(prompt), prompt);
  for (const prompt of [
    "What is the floor area of the flat?",
    "Mide la superficie de la cocina",
    "Wie groß ist die Fläche der Küche?",
    "测量厨房的面积",
    "احسب مساحة المطبخ",
  ])
    assert.ok(concernsMeasuring(prompt), prompt);
  for (const prompt of [
    "How was the steel manufactured?",
    "They devised a plan",
    "Escape the single quotes in this string",
    "Write a poem about the sea",
  ])
    assert.ok(!concernsPrices(prompt), prompt);
});

test("an attached P6 programme and CAD drawing are read, changed and measured", async () => {
  await withRuntime(async ({ authoring, directory, files }) => {
    const attach = async (name: string, bytes: Uint8Array) => {
      writeFileSync(join(directory, name), bytes);
      return files.importSelectedFile(join(directory, name), {
        conversationId: CHAT,
        destination: "chat_only",
      });
    };
    const programme = scheduleProgramme(
      parseProgrammePlan({
        startDate: "2027-03-01",
        tasks: [
          { days: 5, id: "A10", name: "Dig" },
          { after: ["A10"], days: 3, id: "A20", name: "Pour" },
        ],
        title: "Harbour wall",
      }),
    );
    const xer = await attach("wall.xer", buildPrimaveraXer(programme));
    assert.equal(xer.mediaType, "application/x-xer");
    const text = await authoring.programmeText(CHAT, xer.fileId, 1);
    assert.match(text ?? "", /Harbour wall: a programme of 2 lines/u);
    assert.match(text ?? "", /A20 Pour \| 3d .*after A10/u);
    const revised = await authoring.programme(
      { fileId: xer.fileId, tasks: [{ days: 10, id: "A10" }] },
      CHAT,
      "task_plan",
      "request_xer",
    );
    assert.match(revised.message, /2027-03-17/u);

    // An attached file's id in the wrong place is still understood.
    const tool = pick(
      documentTools(
        {
          create: (plan) => authoring.create(plan, "task_plan", "request_a"),
          edit: (request) =>
            authoring.edit(request, CHAT, "task_plan", "request_b"),
          programme: (plan) =>
            authoring.programme(plan, CHAT, "task_plan", "request_c"),
          read: (id, part) => authoring.read(id, part),
        },
        24_000,
      ),
      "documents.programme",
    );
    const swapped = await tool.execute(
      { artifactId: xer.fileId, remove: ["A20"] },
      SIGNAL,
    );
    assert.equal(swapped.status, "success", swapped.content);

    const dxf = [
      ["0", "SECTION", "2", "HEADER", "9", "$INSUNITS", "70", "6"],
      ["0", "ENDSEC", "0", "SECTION", "2", "ENTITIES"],
      ["0", "LWPOLYLINE", "8", "ROOM", "70", "1", "10", "0", "20", "0"],
      ["10", "5", "20", "0", "10", "5", "20", "4", "10", "0", "20", "4"],
      ["0", "ENDSEC", "0", "EOF", ""],
    ];
    const plan = await attach("plan.dxf", Buffer.from(dxf.flat().join("\n")));
    assert.equal(plan.extractionStatus, "extracted");
    const read = await files.read(CHAT, plan.fileId, 1);
    assert.match(JSON.stringify(read), /ROOM: 20 m²/u);
    const page = files.viewableFile(CHAT, plan.fileId);
    assert.equal(page?.mediaType, "application/pdf");
    assert.equal(Buffer.from(page!.bytes.subarray(0, 5)).toString(), "%PDF-");
  });
});

test("every document and measuring tool can be offered to a model", async () => {
  await withRuntime(async ({ authoring }) => {
    const tools = [
      ...toolsFor(authoring),
      ...documentTools(
        {
          create: (plan) => authoring.create(plan, "task_plan", "request_a"),
          edit: (request) =>
            authoring.edit(request, CHAT, "task_plan", "request_b"),
          programme: (plan) =>
            authoring.programme(plan, CHAT, "task_plan", "request_c"),
          read: (id, part) => authoring.read(id, part),
        },
        24_000,
      ),
    ];
    assert.ok(tools.length >= 6);
    for (const tool of tools) assertModelToolDefinition(tool.definition);
    assertModelToolDefinition(MEASURE_TOOL);
  });
});

test("documents.priced preserves unrelated manual edits via 3-way merge and refuses same-cell conflicts", async () => {
  await withRuntime(async ({ authoring, documents }) => {
    const pricedTool = pick(toolsFor(authoring), "documents.priced");
    const created = await pricedTool.execute(
      {
        currency: "GBP",
        formats: ["xlsx"],
        kind: "quote",
        language: "en",
        lines: [
          { description: "Door supply", price: 250, quantity: 2 },
          { description: "Lock fitting", price: 90, quantity: 1 },
        ],
      },
      SIGNAL,
    );
    assert.equal(created.status, "success", created.content);
    const artifactId = idOf(created.content, "Excel workbook");

    const orig = documents.officeArtifact(artifactId);
    assert.equal(orig?.format, "xlsx");

    // Simulate owner manually editing the "Lock fitting" description cell directly in Excel.
    const { strFromU8, strToU8, unzipSync, zipSync } = await import("fflate");
    const { parseWorkbookDataV1 } = await import("@teyrin/office-writer");
    const parsed = parseWorkbookDataV1(orig.bytes);
    let lockRef = "";
    for (const row of parsed.sheets[0]!.rows) {
      for (const cell of row) {
        if (cell.raw === "Lock fitting") lockRef = cell.ref;
      }
    }
    assert.ok(lockRef);

    const files = unzipSync(orig.bytes);
    const sheetXml = strFromU8(files["xl/worksheets/sheet1.xml"]!);
    assert.ok(sheetXml.includes(">Lock fitting<"));
    files["xl/worksheets/sheet1.xml"] = strToU8(
      sheetXml.replace(">Lock fitting<", ">Lock fitting (manual note)<"),
    );
    const manuallyEditedBytes = zipSync(files, {
      level: 6,
      mtime: new Date("2026-01-01T00:00:00Z"),
    });
    const origOffice = documents.officeArtifact.bind(documents);
    documents.officeArtifact = (id: string) =>
      id === artifactId
        ? { ...orig, bytes: manuallyEditedBytes }
        : origOffice(id);

    // 1. Revising an unrelated line ("Door supply") preserves the owner's manual note!
    const cleanRev = await pricedTool.execute(
      {
        artifactId,
        formats: ["xlsx"],
        sections: [
          {
            lines: [{ description: "Oak door supply", price: 300, ref: "1.1" }],
          },
        ],
      },
      SIGNAL,
    );
    assert.equal(cleanRev.status, "success", cleanRev.content);
    assert.match(cleanRev.content, /Preserved 1 unrelated manual cell edit/u);
    const mergedId = idOf(cleanRev.content, "Excel workbook");
    const mergedVals = parseWorkbookDataV1(
      documents.officeArtifact(mergedId)!.bytes,
    )
      .sheets[0]!.rows.flat()
      .map((c) => c.raw);
    assert.ok(mergedVals.includes("Oak door supply"));
    assert.ok(mergedVals.includes("Lock fitting (manual note)"));

    // 2. Revising the SAME manually edited cell fails closed with a conflict message.
    const conflictRev = await pricedTool.execute(
      {
        artifactId,
        formats: ["xlsx"],
        sections: [
          {
            lines: [{ description: "Heavy lock fitting", ref: "1.2" }],
          },
        ],
      },
      SIGNAL,
    );
    assert.equal(conflictRev.status, "error");
    assert.match(conflictRev.content, /conflicting changes/iu);
    assert.match(conflictRev.content, new RegExp(lockRef, "u"));
  });
});
