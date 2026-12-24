import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import type { DataClassification, ResearchEvidence } from "@teyrin/contracts";

import { documentTools, memoryTools } from "../src/main/chat-tools.js";
import type {
  DocumentToolHandlersV1,
  MemoryToolHandlersV1,
} from "../src/main/chat-tools.js";
import { codeTools } from "../src/main/code-tools.js";
import { DocumentAuthoring } from "../src/main/document-authoring.js";
import type {
  CodeWorkspaces,
  CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import type {
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "../src/main/connector-tools.js";
import {
  createWebResearchToolRegistryV1,
  WebResearchSessionV1,
} from "../src/main/web-research-session.js";

const sha256 = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

// ---------------------------------------------------------------------------
// 1. Public web search on confidential coding chats
// ---------------------------------------------------------------------------

function webSession(
  options: {
    readonly allow?: boolean;
    readonly classification?: "confidential" | "internal" | "restricted";
  } = {},
) {
  const searches: string[] = [];
  const fetches: string[] = [];
  const evidence: ResearchEvidence = {
    citation: {
      checksum: "a".repeat(64),
      classification: "public",
      locator: "https://example.com/features",
      permissionStatus: "active",
      sourceId: "source_1",
      title: "Features",
      versionId: "version_1",
    },
    classification: "public",
    content: "Public feature list.",
    provider: "tavily",
    score: 1,
  };
  const session = new WebResearchSessionV1({
    ...(options.allow === undefined
      ? {}
      : { allowConfidentialPublicQueries: options.allow }),
    fetchPublicSource: async (input) => {
      fetches.push(input.url);
      const content = "Fetched public page.";
      return {
        content,
        contentHash: sha256(content),
        contentType: "text/plain",
        extractionVersion: "readable-html-v1",
        rawContentHash: sha256(content),
        truncated: false,
        url: input.url,
      };
    },
    initialClassification: options.classification ?? "internal",
    initialConsentGranted: true,
    initialOptions: { domains: [], maxResults: 2 },
    limits: {
      maxBytes: 100_000,
      maxContentCharacters: 1_000,
      maxCostMilliUsd: 25,
      maxWallClockMs: 10_000,
    },
    reserveCost: () => true,
    search: async (query) => {
      searches.push(query);
      return [evidence];
    },
    sessionId: "web_codex_audit",
    userPrompt: "Review this repository",
  });
  return { fetches, searches, session };
}

test("web tools are offered on confidential chats only when the session opts in, never on restricted", () => {
  const closedFixture = webSession();
  const closed = createWebResearchToolRegistryV1(closedFixture.session, 8_000);
  assert.equal(
    closed.entries({ classification: "confidential", round: 1 }).length,
    0,
  );
  closedFixture.session.seal();

  const openFixture = webSession({
    allow: true,
    classification: "confidential",
  });
  const open = createWebResearchToolRegistryV1(openFixture.session, 8_000);
  const confidential = open.entries({
    classification: "confidential",
    round: 1,
  });
  assert.deepEqual(confidential.map((tool) => tool.name).sort(), [
    "web.fetch",
    "web.search",
  ]);
  for (const tool of confidential) {
    assert.ok(tool.applicableClassifications.includes("confidential"));
    assert.ok(!tool.applicableClassifications.includes("restricted"));
  }
  assert.equal(
    open.entries({ classification: "restricted", round: 1 }).length,
    0,
  );
  openFixture.session.seal();
});

test("a session for classified prompts needs the opt-in, and is never allowed for restricted", () => {
  assert.throws(
    () => webSession({ classification: "confidential" }),
    /Classified prompts/u,
  );
  assert.throws(
    () => webSession({ allow: true, classification: "restricted" }),
    /Classified prompts/u,
  );
  webSession({ allow: true, classification: "confidential" }).session.seal();
});

test("web.search on a confidential coding chat sends clean public queries and blocks sensitive ones", async () => {
  const { searches, session } = webSession({
    allow: true,
    classification: "confidential",
  });
  const clean = await session.search(
    { query: "Cherry Studio AI desktop features" },
    undefined,
    { toolCallId: "call_clean" },
  );
  assert.equal(clean.status, "success");
  assert.equal(clean.classification, "public");
  assert.deepEqual(searches, ["Cherry Studio AI desktop features"]);

  const blockedQueries = [
    "confidential Acme payroll settlement proposal",
    "why does api_key=sk-live-1234567890abcdef fail",
    ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_") +
      " token rejected",
    "error in C:\\Users\\owner\\Projects\\teyrin\\secrets.ts",
  ];
  for (const [index, query] of blockedQueries.entries()) {
    const blocked = await session.search({ query }, undefined, {
      toolCallId: `call_blocked_${index}`,
    });
    assert.equal(blocked.status, "error", query);
    assert.equal(
      blocked.content,
      "Web search query was blocked because it contains sensitive data. Rephrase with public terms only.",
    );
  }
  assert.equal(searches.length, 1, "no blocked query left the machine");
  session.seal();
});

test("web.fetch on a confidential coding chat blocks credentialed or secret-bearing URLs", async () => {
  const { fetches, session } = webSession({
    allow: true,
    classification: "confidential",
  });
  const ok = await session.fetch(
    { url: "https://example.com/docs" },
    undefined,
    {
      toolCallId: "fetch_ok",
    },
  );
  assert.equal(ok.status, "success");
  // The tool contract already refuses URLs that carry credentials.
  await assert.rejects(
    session.fetch({ url: "https://user:hunter2@example.com/docs" }, undefined, {
      toolCallId: "fetch_credentials",
    }),
  );
  const blockedUrls = [
    `https://example.com/?token=${["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_")}`,
    "https://example.com/?q=confidential%20client%20payroll",
  ];
  for (const [index, url] of blockedUrls.entries()) {
    const blocked = await session.fetch({ url }, undefined, {
      toolCallId: `fetch_blocked_${index}`,
    });
    assert.equal(blocked.status, "error", url);
  }
  assert.deepEqual(fetches, ["https://example.com/docs"]);
  session.seal();
});

test("ordinary internal sessions also block outbound sensitive queries under H2 filtering", async () => {
  const { searches, session } = webSession({ classification: "internal" });
  const blocked = await session.search(
    { query: "confidential payroll benchmark" },
    undefined,
    { toolCallId: "call_default_blocked" },
  );
  assert.equal(blocked.status, "error");
  assert.equal(
    blocked.content,
    "Web search query was blocked because it contains sensitive data. Rephrase with public terms only.",
  );
  assert.equal(searches.length, 0);

  const clean = await session.search(
    { query: "Node release schedule" },
    undefined,
    { toolCallId: "call_default_clean" },
  );
  assert.equal(clean.status, "success");
  assert.equal(searches.length, 1);
  session.seal();
});

// ---------------------------------------------------------------------------
// 2. Memory tools keep sensitivity labels
// ---------------------------------------------------------------------------

function memory(
  overrides: Partial<MemoryToolHandlersV1> = {},
): MemoryToolHandlersV1 {
  return {
    forget: () => ({ forgotten: false, message: "none" }),
    recordDecision: () => ({
      decisionId: "d1",
      message: "ok",
      status: "active",
      title: "t",
    }),
    save: (input) => ({
      action: "added",
      reason: "ok",
      recordId: "mem_1",
      scope: "user_private",
      text: input.text,
    }),
    search: () => [],
    ...overrides,
  };
}

function memoryTool(handlers: MemoryToolHandlersV1, name: string) {
  const found = memoryTools(handlers, 8_000).find((tool) => tool.name === name);
  assert.ok(found, name);
  return found;
}

test("memory_search raises the turn classification to its most sensitive hit", async () => {
  const hit = (
    recordId: string,
    classification?: "confidential" | "internal" | "restricted",
  ) => ({
    category: "fact",
    ...(classification ? { classification } : {}),
    recordId,
    scope: "user_private" as const,
    score: 1,
    text: `memory ${recordId}`,
  });
  const search = (hits: ReturnType<typeof hit>[]) =>
    memoryTool(memory({ search: () => hits }), "memory_search").execute(
      { query: "anything" },
      undefined,
      { toolCallId: "call_mem" },
    );
  assert.equal(
    (await search([hit("a", "internal"), hit("b", "confidential")]))
      .classification,
    "confidential",
  );
  assert.equal(
    (await search([hit("a", "confidential"), hit("b", "restricted")]))
      .classification,
    "restricted",
  );
  assert.equal((await search([hit("a")])).classification, "internal");
  assert.equal((await search([])).classification, "internal");
  const tool = memoryTool(memory(), "memory_search");
  assert.equal(
    tool.deriveResultClassification({ content: "", status: "success" }),
    "confidential",
  );
  assert.equal(
    tool.deriveResultClassification({
      classification: "restricted",
      content: "",
      status: "success",
    }),
    "restricted",
  );
});

test("memory_save classifies the saved text and never hardcodes internal", async () => {
  const saved: (string | undefined)[] = [];
  const tool = memoryTool(
    memory({
      save: (input) => {
        saved.push(input.classification);
        return {
          action: "added",
          reason: "ok",
          recordId: "m",
          scope: "user_private",
          text: input.text,
        };
      },
    }),
    "memory_save",
  );
  const run = (text: string) =>
    tool.execute({ text }, undefined, { toolCallId: "call_save" });
  assert.equal(
    (await run("I prefer short answers")).classification,
    "internal",
  );
  assert.equal(
    (await run("The client contract is confidential, do not share"))
      .classification,
    "confidential",
  );
  assert.equal(
    (await run("deploy password: hunter2hunter2")).classification,
    "restricted",
  );
  assert.deepEqual(saved, ["internal", "confidential", "restricted"]);
});

test("memory_save keeps a higher classification reported by the store", async () => {
  const tool = memoryTool(
    memory({
      save: (input) => ({
        action: "candidate",
        classification: "restricted",
        reason: "ok",
        recordId: "m",
        scope: "user_private",
        text: input.text,
      }),
    }),
    "memory_save",
  );
  const result = await tool.execute({ text: "I like tea" }, undefined, {
    toolCallId: "c",
  });
  assert.equal(result.classification, "restricted");
});

// ---------------------------------------------------------------------------
// 3. documents.create / documents.edit are writes
// ---------------------------------------------------------------------------

test("documents.create and documents.edit are write tools; documents.read stays read", () => {
  const tools = documentTools({} as unknown as DocumentToolHandlersV1, 8_000);
  const effect = (name: string) =>
    tools.find((tool) => tool.name === name)?.effectClass;
  assert.equal(effect("documents.create"), "write");
  assert.equal(effect("documents.edit"), "write");
  assert.equal(effect("documents.read"), "read");
});

// ---------------------------------------------------------------------------
// 4. code.delete needs approval in a direct host folder
// ---------------------------------------------------------------------------

const BASE_WORKSPACE = {
  baseCommit: "a".repeat(40),
  checkpoints: [],
  createdAt: "2026-10-22T12:00:00.000Z",
  id: "ws_0123456789ab",
  name: "owner/demo",
} as const;
const DIRECT = {
  ...BASE_WORKSPACE,
  mode: "direct",
  source: { hostPath: "C:\\Projects\\demo", kind: "folder" },
} as unknown as CodeWorkspaceV1;
const SANDBOX = {
  ...BASE_WORKSPACE,
  source: { kind: "clone", url: "https://github.com/owner/demo.git" },
} as unknown as CodeWorkspaceV1;

function deleteHarness(
  workspace: CodeWorkspaceV1,
  decision: "approve" | "decline",
) {
  const deleted: string[] = [];
  const approvals: ToolWriteRequestV1[] = [];
  const workspaces = {
    deletePath: async (_id: string, path: string) => {
      deleted.push(path);
      return `Deleted ${path}.`;
    },
    get: () => workspace,
    list: () => [workspace],
  } as unknown as CodeWorkspaces;
  const gate: ToolWriteGateV1 = {
    async run(request, execute) {
      approvals.push(request);
      if (decision === "decline") return { status: "declined" };
      return { status: "done", ...(await execute()) };
    },
  };
  const tool = codeTools({
    activeWorkspaceId: workspace.id,
    gate,
    maxResultBytes: 16_000,
    workspaces,
  }).find((entry) => entry.name === "code.delete");
  assert.ok(tool);
  return { approvals, deleted, tool };
}

test("code.delete in a direct host folder asks first and deletes only when approved", async () => {
  const approved = deleteHarness(DIRECT, "approve");
  const result = await approved.tool.execute(
    { path: "src/old.ts" },
    undefined,
    { toolCallId: "call_delete_1" },
  );
  assert.equal(result.status, "success");
  assert.deepEqual(approved.deleted, ["src/old.ts"]);
  assert.equal(approved.approvals.length, 1);
  const request = approved.approvals[0]!;
  assert.equal(request.question, "Delete file from host folder?");
  assert.equal(request.toolName, "code.delete");
  assert.deepEqual(
    request.fields.map((field) => [field.label, field.value]),
    [
      ["Workspace", "owner/demo"],
      ["Path", "src/old.ts"],
    ],
  );
});

test("code.delete aborts without touching the disk when the owner declines", async () => {
  const declined = deleteHarness(DIRECT, "decline");
  const result = await declined.tool.execute(
    { path: "src/old.ts" },
    undefined,
    { toolCallId: "call_delete_2" },
  );
  assert.equal(result.status, "error");
  assert.match(result.content, /declined/u);
  assert.deepEqual(declined.deleted, []);
  assert.equal(declined.approvals.length, 1);
});

test("code.delete inside an isolated sandbox copy needs no extra approval", async () => {
  const sandbox = deleteHarness(SANDBOX, "decline");
  const result = await sandbox.tool.execute({ path: "src/old.ts" }, undefined, {
    toolCallId: "call_delete_3",
  });
  assert.equal(result.status, "success");
  assert.deepEqual(sandbox.deleted, ["src/old.ts"]);
  assert.equal(sandbox.approvals.length, 0);
});

// ---------------------------------------------------------------------------
// Office edits never downgrade the classification (F01)
// ---------------------------------------------------------------------------

function officeHarness(attachedClassification?: DataClassification) {
  const stored = new Map<
    string,
    {
      bytes: Uint8Array;
      classification: DataClassification;
      format: "docx" | "pptx" | "xlsx";
      title: string;
    }
  >();
  let seq = 0;
  const authoring = new DocumentAuthoring(
    {
      artifactLocatorsForTask: () => [],
      createOfficeArtifact: async (file, options) => {
        seq += 1;
        const artifactId = `art_${seq}`;
        stored.set(artifactId, {
          ...file,
          classification: options.classification,
        });
        return {
          artifactId,
          createdAt: "2026-11-28T12:00:00.000Z",
          format: file.format,
          sizeBytes: file.bytes.byteLength,
          status: "ready",
          title: file.title,
          verification: "passed",
          versionId: `ver_${artifactId}`,
        };
      },
      officeArtifact: (id) => stored.get(id),
    },
    {
      officeFile: (_conversationId, fileId) => {
        const source = stored.get("art_1");
        return fileId === "file_1" && source && attachedClassification
          ? {
              bytes: source.bytes,
              classification: attachedClassification,
              displayName: "Plan.docx",
              format: source.format,
            }
          : undefined;
      },
    },
  );
  const plan = {
    blocks: [{ text: "Hello world", type: "paragraph" }],
    kind: "document",
    title: "Plan",
  };
  const operations = [{ find: "Hello", op: "replace_text", replace: "Bye" }];
  return { authoring, operations, plan, stored };
}

test("editing an internal Office doc during a restricted turn saves a restricted copy", async () => {
  const { authoring, operations, plan, stored } = officeHarness();
  await authoring.create(plan, "task_1", "req_1", undefined, "internal");
  assert.equal(stored.get("art_1")?.classification, "internal");
  await authoring.edit(
    { artifactId: "art_1", operations },
    "conv_1",
    "task_2",
    "req_2",
    undefined,
    "restricted",
  );
  assert.equal(stored.get("art_2")?.classification, "restricted");
});

test("editing a restricted Office doc from an internal turn stays restricted", async () => {
  const { authoring, operations, plan, stored } = officeHarness();
  await authoring.create(plan, "task_1", "req_1", undefined, "restricted");
  await authoring.edit(
    { artifactId: "art_1", operations },
    "conv_1",
    "task_2",
    "req_2",
    undefined,
    "internal",
  );
  assert.equal(stored.get("art_2")?.classification, "restricted");
});

test("editing an attached restricted file keeps its own classification, not a hardcoded confidential", async () => {
  const { authoring, operations, plan, stored } = officeHarness("restricted");
  await authoring.create(plan, "task_1", "req_1", undefined, "internal");
  await authoring.edit(
    { fileId: "file_1", operations },
    "conv_1",
    "task_2",
    "req_2",
    undefined,
    "internal",
  );
  assert.equal(stored.get("art_2")?.classification, "restricted");
});
