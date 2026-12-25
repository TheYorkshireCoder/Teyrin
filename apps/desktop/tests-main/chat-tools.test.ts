import assert from "node:assert/strict";
import test from "node:test";

import {
  composeChatToolRegistry,
  DocumentRequestError,
  documentTools,
  workspaceSearchTool,
} from "../src/main/chat-tools.js";
import type { TrustedChatToolV1 } from "@teyrin/chat-runtime";

const citation = (sourceId: string) => ({
  checksum: "a".repeat(64),
  classification: "internal" as const,
  locator: `file://${sourceId}.txt`,
  permissionStatus: "active" as const,
  sourceId,
  title: sourceId,
  versionId: `${sourceId}_v1`,
});

test("the registry offers a tool only when eligible and for classifications it accepts", () => {
  const search = workspaceSearchTool(async () => [], 8_000);
  const ineligible: TrustedChatToolV1 = {
    applicableClassifications: ["public", "internal"],
    cancellation: "abort_signal",
    definition: {
      description: "Ineligible stub tool",
      inputSchema: {
        additionalProperties: false,
        properties: {},
        type: "object",
      },
      name: "github.list_prs",
    },
    deriveResultClassification: () => "internal",
    effectClass: "read",
    execute: async () => ({ content: "", status: "success" }),
    isEligible: () => false,
    label: "Checking pull requests…",
    maxResultBytes: 8_000,
    name: "github.list_prs",
  };
  const registry = composeChatToolRegistry([search, ineligible]);
  assert.deepEqual(
    registry
      .entries({ classification: "restricted", round: 1 })
      .map((tool) => tool.name),
    ["workspace.search"],
    "ineligible or classification-mismatched tools are excluded",
  );
  assert.throws(() => composeChatToolRegistry([search, search]), /Duplicate/);
});

test("workspace search returns cited excerpts within its byte budget", async () => {
  const tool = workspaceSearchTool(
    async (query) => [
      {
        citation: citation("notes"),
        classification: "confidential",
        content: `About ${query}: ${"x".repeat(3_000)}`,
      },
      {
        citation: citation("plan"),
        classification: "internal",
        content: "y".repeat(3_000),
      },
    ],
    4_000,
  );
  const result = await tool.execute({ query: "budget" }, undefined);
  assert.match(result.content, /^\[1\] file:\/\/notes\.txt/);
  assert.equal(result.citations?.length, 1, "the second excerpt did not fit");
  assert.equal(result.classification, "confidential");
  assert.ok(Buffer.byteLength(result.content, "utf8") <= 4_000);
  const empty = await workspaceSearchTool(async () => [], 4_000).execute(
    { query: "nothing" },
    undefined,
  );
  assert.match(empty.content, /No matching passages/);
  await assert.rejects(tool.execute({ query: "" }, undefined), /query/);
});

test("documents.create attaches what it made and says when it cannot", async () => {
  const locator = {
    artifactId: "artifact_1",
    contentHash: "b".repeat(64),
    taskId: "task_1",
    versionId: "version_1",
  };
  const edits: unknown[] = [];
  const [create, read, edit] = documentTools(
    {
      read: async (artifactId) =>
        artifactId === "artifact_1" ? "Deck (PPTX, 2 slides)" : undefined,
      create: async (plan) => {
        if (plan["kind"] !== "presentation")
          throw new DocumentRequestError("slides[0].title must be text.");
        return { artifactLocators: [locator], message: "Created the deck." };
      },
      edit: async (request) => {
        edits.push(request);
        return {
          artifactLocators: [locator],
          message: "Saved an edited copy.",
        };
      },
    },
    8_000,
  );
  const created = await create!.execute(
    { kind: "presentation", slides: [{ title: "One" }], title: "Deck" },
    undefined,
  );
  assert.deepEqual(created.artifactLocators, [locator]);
  assert.equal(created.status, "success");
  assert.equal(created.classification, "internal");

  const [internalCreate, customRead] = documentTools(
    {
      artifactClassification: (artifactId) =>
        artifactId === "artifact_internal" ? "internal" : undefined,
      create: async () => ({
        artifactLocators: [locator],
        classification: "internal",
        message: "Created the internal deck.",
      }),
      edit: async () => ({
        artifactLocators: [locator],
        message: "Saved an edited copy.",
      }),
      read: async () => "Deck (PPTX, 2 slides)",
    },
    8_000,
  );
  const createdInternal = await internalCreate!.execute(
    { kind: "presentation", slides: [{ title: "One" }], title: "Deck" },
    undefined,
  );
  assert.equal(createdInternal.classification, "internal");
  const readInternal = await customRead!.execute(
    { artifactId: "artifact_internal" },
    undefined,
  );
  assert.equal(readInternal.classification, "internal");
  const readDefault = await customRead!.execute(
    { artifactId: "artifact_unknown" },
    undefined,
  );
  assert.equal(readDefault.classification, "confidential");
  const refused = await create!.execute(
    { kind: "document", title: "x" },
    undefined,
  );
  assert.equal(refused.status, "error");
  assert.match(
    refused.content,
    /could not be built, so there is no file yet: slides\[0\]\.title must be text\. Fix the request/u,
  );
  assert.equal(refused.artifactLocators, undefined);

  assert.equal(
    (await read!.execute({ artifactId: "artifact_1" }, undefined)).content,
    "Deck (PPTX, 2 slides)",
  );
  assert.equal(
    (await read!.execute({ artifactId: "artifact_9" }, undefined)).status,
    "error",
  );
  const both = await edit!.execute(
    {
      artifactId: "artifact_1",
      fileId: "file_1",
      operations: [{ op: "replace_text" }],
    },
    undefined,
  );
  assert.match(both.content, /exactly one of fileId/u);
  await edit!.execute(
    {
      fileId: "file_abc",
      operations: [
        {
          op: "add_sheet",
          sheetPlan: { columns: ["a"], name: "New", rows: [] },
        },
        {
          cells: [{ ref: "D2", value: "=B2+C2" }],
          op: "set_cells",
          sheet: "Costs",
        },
      ],
    },
    undefined,
  );
  assert.deepEqual(edits, [
    {
      fileId: "file_abc",
      operations: [
        { op: "add_sheet", sheet: { columns: ["a"], name: "New", rows: [] } },
        {
          cells: [{ ref: "D2", value: "=B2+C2" }],
          op: "set_cells",
          sheet: "Costs",
        },
      ],
    },
  ]);
});

test("documentTools forwards multimodal preview images on create and edit results", async () => {
  const locator = {
    artifactId: "artifact_img",
    contentHash: "c".repeat(64),
    taskId: "task_img",
    versionId: "version_img",
  };
  const previewImage = {
    mediaType: "image/png" as const,
    type: "image" as const,
    url: "data:image/png;base64,iVBORw0KGgo=",
  };
  const [create, , edit] = documentTools(
    {
      create: async () => ({
        artifactLocators: [locator],
        images: [previewImage],
        message: "Created with preview.",
      }),
      edit: async () => ({
        artifactLocators: [locator],
        images: [previewImage],
        message: "Edited with preview.",
      }),
      read: async () => undefined,
    },
    8_000,
  );
  const created = await create!.execute(
    {
      kind: "presentation",
      slides: [{ title: "One" }],
      theme: "warm",
      title: "Deck",
    },
    undefined,
  );
  assert.deepEqual(created.images, [previewImage]);
  const edited = await edit!.execute(
    {
      artifactId: "artifact_img",
      operations: [{ op: "replace_paragraph", paragraph: 1, text: "Updated" }],
    },
    undefined,
  );
  assert.deepEqual(edited.images, [previewImage]);
});
