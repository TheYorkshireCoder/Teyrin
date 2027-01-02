import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { JsonObject } from "@teyrin/contracts";
import { pdfWithPages } from "@teyrin/file-extraction/fixtures";
import { PROGRAMME_LABELS } from "@teyrin/office-writer";

import {
  documentTools,
  fileTools,
  PROGRAMME_LABEL_LIST,
} from "../src/main/chat-tools.js";
import { withLeanDocumentTools } from "../src/main/lean-document-tools.js";
import { placePictures } from "../src/main/picture-sources.js";
import {
  readFileView,
  type FilePageViewerV1,
} from "../src/main/file-page-view.js";
import { createOwnerSkillsContext } from "../src/main/skill-tools.js";
import {
  BUILT_IN_SKILLS_V1,
  rankSkillsForTask,
  SkillsStudioService,
} from "../src/main/skills-studio.js";
import {
  concernsProgramme,
  CONSTRUCTION_DOCUMENT_RE,
  TRADE_DOCUMENT_RE,
  filterToolsForProfile,
  selectAdaptiveToolProfile,
} from "../src/main/tool-profiles.js";
import { CHAT, pick, PNG, SIGNAL, withRuntime } from "./document-harness.js";

const PLAN: JsonObject = {
  assumptions: ["One gang for each trade"],
  publicHolidays: "GB-ENG",
  formats: ["project_xml", "pdf", "p6_xer"],
  language: "en",
  startDate: "2026-04-01",
  tasks: [
    { id: "S", name: "Substructure" },
    { days: 4, id: "S10", name: "Excavate", parent: "S" },
    {
      after: ["S10"],
      calendar: "every_day",
      days: 7,
      id: "S20",
      name: "Cure",
      parent: "S",
    },
    { after: ["S20"], days: 0, id: "Z", name: "Completion" },
  ],
  title: "Mill Lane",
};

test("the programme's words given to the model are the ones it prints", () => {
  assert.equal(PROGRAMME_LABEL_LIST, PROGRAMME_LABELS.join(", "));
});

test("a programme is made, read back, changed and read from an attachment", async () => {
  await withRuntime(async ({ authoring, directory, files, printed }) => {
    const tool = pick(
      documentTools(
        {
          create: (plan) => authoring.create(plan, "task_plan", "request_plan"),
          edit: (request) =>
            authoring.edit(request, CHAT, "task_plan", "request_plan"),
          programme: (plan, signal) =>
            authoring.programme(
              plan,
              CHAT,
              "task_plan",
              "request_plan",
              signal,
              "internal",
            ),
          read: (id, part) => authoring.read(id, part),
        },
        24_000,
      ),
      "documents.programme",
    );
    assert.equal(tool.effectClass, "write");
    const made = await tool.execute(PLAN, SIGNAL);
    assert.equal(made.status, "success", made.content);
    // Good Friday and Easter Monday are not worked; concrete cures over both.
    assert.match(made.content, /Starts 2026-04-01, finishes 2026-04-1[45]/u);
    assert.match(made.content, /P6 XER; A3 Gantt chart PDF/u);
    assert.equal(printed.length, 1);

    const id = /artifactId: ([^)]+)\)/u.exec(made.content)![1]!;
    assert.match(JSON.stringify(await authoring.read(id, 1)), /S10.*Excavate/u);

    const longer = await tool.execute(
      {
        artifactId: id,
        tasks: [{ days: 9, id: "S10" }],
      },
      SIGNAL,
    );
    assert.equal(longer.status, "success", longer.content);
    assert.match(longer.content, /finishes 2026-04-2\d/u);

    // Another copy, with nothing changed: only what was asked for.
    assert.match(made.content, new RegExp(`artifactId ${id} and only`, "u"));
    const excel = await tool.execute(
      { artifactId: id, formats: ["xlsx"] },
      SIGNAL,
    );
    assert.equal(excel.status, "success", excel.content);
    assert.match(excel.content, /^Made "Mill Lane": Excel workbook[^;]*\.$/mu);
    assert.equal(excel.artifactLocators?.length, 1);
    assert.equal(printed.length, 2);
    const sheet = /Gantt chart \(artifactId: ([^)]+)\)/u.exec(
      excel.content,
    )![1]!;
    assert.match(JSON.stringify(await authoring.read(sheet, 1)), /Excavate/u);

    const asText = await tool.execute(
      { ...PLAN, tasks: JSON.stringify(PLAN["tasks"]) },
      SIGNAL,
    );
    assert.equal(asText.status, "success", asText.content);

    const wrong = await tool.execute(
      {
        ...PLAN,
        tasks: [{ after: ["Q"], days: 1, id: "A", name: "A" }],
      },
      SIGNAL,
    );
    assert.equal(wrong.status, "error");
    assert.match(wrong.content, /Q/u);

    const outcome = await authoring.programme(PLAN, CHAT, "task_p", "req_p");
    writeFileSync(join(directory, "mill.xml"), outcome.bytes!);
    const attached = await files.importSelectedFile(
      join(directory, "mill.xml"),
      { conversationId: CHAT, destination: "chat_only" },
    );
    const text = await authoring.programmeText(CHAT, attached.fileId, 1);
    assert.match(text ?? "", /Mill Lane: a programme of 4 lines/u);
    assert.equal(
      await authoring.programmeText("another", attached.fileId, 1),
      undefined,
    );
  });
});

test("a drawing is shown to the model as a picture of the part it asks for", async () => {
  await withRuntime(async ({ directory, files }) => {
    writeFileSync(join(directory, "A-100.pdf"), pdfWithPages(["Plan"]));
    const drawing = await files.importSelectedFile(
      join(directory, "A-100.pdf"),
      { conversationId: CHAT, destination: "chat_only" },
    );
    const asked: Parameters<FilePageViewerV1>[1][] = [];
    const tools = (offered: boolean) =>
      fileTools(
        {
          list: () => files.manifest(CHAT),
          read: (id, part) => files.read(CHAT, id, part),
          search: (query, options) => files.search(CHAT, query, options),
          ...(offered
            ? {
                view: async (id, options) => {
                  const file = files.viewableFile(CHAT, id);
                  if (!file) return undefined;
                  asked.push(options);
                  return {
                    classification: file.classification,
                    displayName: file.displayName,
                    view:
                      options.page === 3
                        ? undefined
                        : {
                            bytes: options.page > 1 ? new Uint8Array() : PNG,
                            mediaType: "image/png" as const,
                            pageCount: 1,
                            pageMm: { height: 594, width: 841 },
                          },
                  };
                },
              }
            : {}),
        },
        24_000,
      );
    assert.ok(!tools(false).some((one) => one.name === "files.view"));
    const view = pick(tools(true), "files.view");
    assert.equal(view.effectClass, "read");
    const { fileId } = drawing;

    const whole = await view.execute({ fileId }, SIGNAL);
    assert.equal(whole.status, "success");
    assert.match(whole.images![0]!.url, /^data:image\/png;base64,/u);
    assert.match(whole.content, /A1 841 × 594 mm: the whole page/u);
    assert.match(whole.content, /about 3 × 2 parts/u);

    // Out-of-range areas are brought back on to the page.
    await view.execute(
      {
        area: { height: 90, left: 60, top: 50, width: 90 },
        fileId,
      },
      SIGNAL,
    );
    assert.deepEqual(asked.at(-1)!.area, {
      height: 50,
      left: 60,
      top: 50,
      width: 40,
    });

    assert.match(
      (await view.execute({ fileId, page: 2 }, SIGNAL)).content,
      /no page 2/u,
    );
    const blank = await view.execute(
      { fileId, page: 3 },
      new AbortController().signal,
    );
    assert.equal(blank.status, "error");
    assert.match(blank.content, /don't describe/u);
    assert.equal(
      (
        await view.execute(
          { fileId: "file_other" },
          new AbortController().signal,
        )
      ).status,
      "error",
    );
    assert.equal(files.viewableFile("another", fileId), undefined);
  });
});

test("only a real picture is accepted from the drawing window", () => {
  const data = PNG.toString("base64");
  assert.equal(
    readFileView({ data, pages: 2, type: "image/png" })?.pageCount,
    2,
  );
  assert.equal(readFileView({ pages: 2 })?.bytes.byteLength, 0);
  for (const bad of [
    undefined,
    "x",
    { data, pages: 0, type: "image/png" },
    { data, pages: 1, type: "image/jpeg" },
    { data, pages: 1, type: "text/html" },
    {
      data: Buffer.from("<svg/>").toString("base64"),
      pages: 1,
      type: "image/png",
    },
  ])
    assert.equal(readFileView(bad), undefined);
});

test("the programme tool is offered for planners' words, not for television", () => {
  for (const prompt of [
    "Produce a detailed XML programme I can upload to MS Project",
    "Do the same for Asta and P6",
    "make me a gantt chart",
    "What's on the critical path?",
    "build a construction schedule from these drawings",
  ])
    assert.ok(concernsProgramme(prompt), prompt);
  for (const prompt of [
    "Write a Python program that sorts a list",
    "What meetings are on my schedule today?",
    "Summarise this project",
  ])
    assert.ok(!concernsProgramme(prompt), prompt);
  assert.ok(
    concernsProgramme("make the roof two weeks longer", [
      { content: "Made the programme.", role: "assistant" },
    ]),
  );
});

test("asking for a construction document offers the tools and the skill", async () => {
  const tools = ["documents.create", "documents.edit", "files.view"].map(
    (name) => ({ name }),
  );
  for (const prompt of [
    "Write an RFI about the steel column bases",
    "Prepare RAMS for the roof works",
    "Draft a delay notice for the late steel",
    "Create a snag list for block A",
    "Produce a WBS from these drawings",
  ]) {
    const decision = selectAdaptiveToolProfile({
      chatMode: "ask",
      codingSessionActive: false,
      hasAttachedFiles: true,
      isLocalModel: false,
      prompt,
    });
    assert.deepEqual(
      filterToolsForProfile(tools, decision, { prompt }).map((one) => one.name),
      tools.map((one) => one.name),
      prompt,
    );
    assert.equal(
      rankSkillsForTask(BUILT_IN_SKILLS_V1, { task: prompt })[0]?.skill.name,
      "construction-documents",
      prompt,
    );
  }
  for (const [prompt, skill] of [
    ["Answer this supplier questionnaire", "tenders-forms-contracts"],
    ["Mark up this contract with tracked changes", "tenders-forms-contracts"],
    ["Write a schedule of condition", "property-reports"],
    ["Draft an SOP for changing the die", "manufacturing-quality"],
    ["Prepare a cash flow forecast", "accounts-and-cash-flow"],
    ["Create an allergen matrix for the menu", "food-and-hospitality"],
  ] as const) {
    assert.equal(
      rankSkillsForTask(BUILT_IN_SKILLS_V1, { task: prompt })[0]?.skill.name,
      skill,
      prompt,
    );
    assert.ok(TRADE_DOCUMENT_RE.test(prompt), prompt);
  }
  for (const prompt of ["Register a click handler", "What is a variation?"])
    assert.ok(!CONSTRUCTION_DOCUMENT_RE.test(prompt), prompt);

  const directory = mkdtempSync(join(tmpdir(), "teyrin-skill-"));
  try {
    const skills = await createOwnerSkillsContext(
      new SkillsStudioService({ userDataDir: directory }),
    );
    // The list shown to the model is cut short, so the names must fit.
    assert.match(skills!.index, /RFI, WBS, RAMS.*progress report/u);
    const loaded = await skills!.tool.execute(
      { name: "construction-documents" },
      SIGNAL,
    );
    assert.equal(loaded.status, "success");
    assert.match(loaded.content, /one question per RFI/u);
    assert.match(loaded.content, /competent person must check/u);
    // Whole descriptions reach the model, and none rests on one country.
    for (const { body, description } of BUILT_IN_SKILLS_V1) {
      assert.ok(description.length <= 200, description);
      assert.doesNotMatch(body, /\b(?:UK|British|HMRC|£|JCT|NEC)\b/u);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a programme request reaches the programme and drawing tools", () => {
  const tools = [
    "files.list",
    "files.read",
    "files.search",
    "files.view",
    "documents.create",
    "documents.edit",
    "documents.programme",
    "documents.read",
    "web.search",
    "mail.send",
  ].map((name) => ({ name }));
  for (const chatMode of ["ask", "build"] as const) {
    const prompt =
      "Review these drawings and the NBS and produce a detailed programme for MS Project";
    const decision = selectAdaptiveToolProfile({
      chatMode,
      codingSessionActive: false,
      hasAttachedFiles: true,
      isLocalModel: false,
      prompt,
    });
    const names = filterToolsForProfile(tools, decision, { prompt }).map(
      (tool) => tool.name,
    );
    for (const name of ["files.view", "files.read", "documents.programme"])
      assert.ok(names.includes(name), `${chatMode}: ${name}`);
    if (chatMode === "ask") assert.ok(!names.includes("mail.send"));
  }
});

test("chat repairs text drawings and prints illustrated PDF, Word and Word revisions", async () => {
  const snapshots: string[] = [];
  await withRuntime(
    async ({ authoring, printed, documents }) => {
      const tool = pick(
        documentTools(
          {
            create: (plan) =>
              authoring.create(plan, "task_plan", "request_plan"),
            edit: (request) =>
              authoring.edit(request, CHAT, "task_plan", "request_plan"),
            read: (id, part) => authoring.read(id, part),
          },
          24000,
        ),
        "documents.create",
      );
      assert.match(JSON.stringify(tool.definition.inputSchema), /schematic/u);
      const broken = await tool.execute(
        {
          kind: "pdf",
          title: "Exhibition",
          blocks: [{ type: "quote", text: "+-------+\n| Lobby |\n+-------+" }],
        },
        SIGNAL,
      );
      assert.equal(broken.status, "error");
      assert.match(broken.content, /schematic/u);
      assert.equal(printed.length, 0);
      const blocks: JsonObject[] = [
        {
          type: "diagram",
          diagramType: "schematic",
          steps: [{ label: "Gallery", shape: "box", bounds: [0, 0, 320, 180] }],
        },
        {
          type: "diagram",
          diagramType: "layers",
          steps: [
            { label: "Glass", detail: "Face" },
            { label: "Print" },
            { label: "Backing" },
          ],
        },
      ];
      const pdf = await tool.execute(
        { blocks, kind: "pdf", title: "Exhibition" },
        SIGNAL,
      );
      assert.equal(pdf.status, "success", pdf.content);
      assert.equal(printed[0]?.match(/<svg /gu)?.length, 2);
      assert.match(printed[0]!, />Glass<.*>Face<.*>Print<.*>Backing</su);
      const word = await authoring.create(
        { blocks, kind: "document", title: "Exhibition" },
        "task_plan",
        "request_word",
      );
      assert.ok(word.artifactId);
      assert.equal(snapshots.length, 2);
      assert.match(snapshots[0]!, />Gallery</u);
      assert.match(snapshots[1]!, />Backing</u);
      const revision = await authoring.edit(
        {
          artifactId: word.artifactId,
          operations: [{ op: "append_blocks", blocks: blocks.slice(0, 1) }],
        },
        CHAT,
        "task_plan",
        "request_edit",
      );
      assert.ok(
        revision.artifactId && documents.officeArtifact(revision.artifactId),
      );
      assert.equal(snapshots.length, 3);
    },
    {
      renderHtmlToPng: async (html, size) => {
        if (size.width === 920 && size.height === 520) snapshots.push(html);
        return PNG;
      },
    },
  );
});

test("a failed illustration render cannot silently turn a drawing into text", async () => {
  await withRuntime(
    async ({ authoring }) => {
      for (const kind of ["pdf", "document"]) {
        await assert.rejects(
          authoring.create(
            {
              kind,
              title: "Exhibit",
              blocks: [
                {
                  type: "diagram",
                  diagramType: "layers",
                  steps: [{ label: "Glass" }],
                },
              ],
            },
            "task_plan",
            "request_plan",
          ),
          /render the drawing/u,
        );
      }
    },
    {
      renderHtmlToPdf: async () => undefined,
      renderHtmlToPng: async () => undefined,
    },
  );
});

test("a compact follow-up can reuse pictures, convert HTML and inspect the resulting PDF", async () => {
  await withRuntime(async ({ authoring, documents, printed }) => {
    const args = {
      kind: "html",
      title: "Assembly notes",
      content:
        '<html><body><svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg></body></html>',
    };
    const html = await authoring.create(
      args,
      "task_plan",
      "request_html",
      SIGNAL,
      "confidential",
    );
    assert.ok(html.artifactId);
    const source = documents.readStructuredArtifact(html.artifactId)!;
    const pdf = await authoring.printHtml(
      source,
      "Assembly notes",
      "task_plan",
      "request_pdf",
      SIGNAL,
      "internal",
    );
    assert.ok(pdf.artifactId);
    assert.equal(pdf.kind, "pdf");
    assert.equal(pdf.classification, "confidential");
    assert.equal(printed[0], args.content);

    const tools = withLeanDocumentTools(
      documentTools(
        {
          create: async (plan, signal) =>
            authoring.create(
              placePictures(plan, (id) =>
                id === "picture_1"
                  ? {
                      bytes: PNG,
                      classification: "internal",
                      mediaType: "image/png",
                      name: "Assembly",
                    }
                  : undefined,
              ).request,
              "task_plan",
              "request_new",
              signal,
            ),
          edit: async () => {
            throw new Error("no edit needed");
          },
          read: (id, part) => authoring.read(id, part),
          listPrintableDocuments: () => [
            {
              artifactId: pdf.artifactId!,
              classification: pdf.classification!,
              title: "Assembly notes (PDF)",
            },
          ],
          viewPdfPage: async (id, { page }) => {
            if (id !== pdf.artifactId) return undefined;
            const file = documents.pdfArtifact(id)!;
            return {
              classification: file.classification,
              displayName: file.title,
              view: {
                bytes: page === 1 ? PNG : new Uint8Array(),
                mediaType: "image/png",
                pageCount: 1,
              },
            };
          },
        },
        12_000,
      ),
    );
    const read = pick(tools, "documents.read");
    const list = await read.execute({}, SIGNAL);
    assert.match(list.content, /Assembly notes \(PDF\)/u);
    assert.equal(list.classification, "confidential");
    const text = await read.execute({ artifactId: pdf.artifactId }, SIGNAL);
    assert.match(text.content, /Extracted text only/u);
    assert.equal(text.images, undefined);
    const page = await read.execute(
      { artifactId: pdf.artifactId, viewPage: 1 },
      SIGNAL,
    );
    assert.equal(page.status, "success");
    assert.equal(page.classification, "confidential");
    assert.equal(page.images?.length, 1);
    for (const denied of [
      { artifactId: "artifact_other_chat", viewPage: 1 },
      { artifactId: pdf.artifactId, viewPage: 2 },
    ]) {
      const result = await read.execute(denied, SIGNAL);
      assert.equal(result.status, "error");
      assert.equal(result.images, undefined);
    }

    const create = pick(tools, "documents.create");
    const schema = JSON.stringify(create.definition.inputSchema);
    assert.match(schema, /"imageId"/u);
    assert.match(schema, /"sourceHtmlArtifactId"/u);
    assert.match(schema, /"image"/u);
    const made = await create.execute(
      {
        kind: "pdf",
        blocks: [{ type: "image", imageId: "picture_1", altText: "Assembly" }],
        title: "With a picture",
      },
      SIGNAL,
    );
    assert.equal(made.status, "success", made.content);
    assert.match(printed[1]!, /<img[^>]+data:image\/png/u);
    const styled = await create.execute({ ...args, kind: "pdf" }, SIGNAL);
    assert.equal(styled.status, "success", styled.content);
    assert.equal(printed[2], args.content);
  });
});
