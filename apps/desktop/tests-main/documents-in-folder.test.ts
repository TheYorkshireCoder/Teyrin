import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";

import {
  documentTools,
  type DocumentToolHandlersV1,
} from "../src/main/chat-tools.js";
import type { CodeSandboxV1 } from "../src/main/code-sandbox.js";
import {
  CodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import {
  documentTypeOf,
  NOT_SAVED,
  saveDocumentsToFolder,
  withTypeOf,
} from "../src/main/document-folder.js";
import {
  filterActiveCodingSessionTools,
  wantsDocumentsInCoding,
} from "../src/main/founder-runtime-chat-tools.js";
import { FounderDesktopRuntime } from "../src/main/founder-runtime.js";
import { HostGit } from "../src/main/host-git.js";

const PDF = { bytes: Buffer.from([1, 0, 255, 2]), fileName: "Quote 7.pdf" };
const XLSX = { bytes: Buffer.from([3, 0, 254, 4]), fileName: "Quote 7.xlsx" };
const DOCX = { bytes: Buffer.from([5, 0, 253, 6]), fileName: "Quote 7.docx" };

const noSandbox: CodeSandboxV1 = {
  importFolder: async () => undefined,
  removeWorkspace: async () => undefined,
  run: async () => ({
    exitCode: 1,
    output: "not expected",
    timedOut: false,
    truncated: false,
  }),
  workspacePath: (id) => `/workspaces/${id}`,
};

async function withFolder(
  run: (parts: {
    readonly folder: string;
    readonly save: (
      saveTo: string,
      documents?: readonly (typeof PDF)[],
      owner?: string,
    ) => ReturnType<typeof saveDocumentsToFolder>;
    readonly workspace: CodeWorkspaceV1;
    readonly workspaces: CodeWorkspaces;
  }) => Promise<void>,
  options: { readonly git?: boolean } = {},
): Promise<void> {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "teyrin-doc-folder-")),
  );
  const folder = join(directory, "Mill Lane");
  mkdirSync(folder);
  if (options.git) {
    const git = (...args: string[]) =>
      assert.equal(
        spawnSync(
          "git",
          ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args],
          { cwd: folder },
        ).status,
        0,
      );
    git("init", "-q");
    writeFileSync(join(folder, "readme.md"), "hello\n");
    git("add", ".");
    git("commit", "-q", "-m", "start");
  }
  let stored: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    noSandbox,
    { load: () => stored, save: (next) => (stored = next) },
    new HostGit(),
  );
  try {
    const workspace = await workspaces.openFolder(folder);
    await run({
      folder,
      save: (saveTo, documents = [DOCX], owner = "chat_1") =>
        saveDocumentsToFolder({
          classification: "confidential",
          documents,
          owner,
          root: folder,
          saveTo,
          workspaceId: workspace.id,
          workspaces,
        }),
      workspace,
      workspaces,
    });
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

test("a document goes into the folder byte for byte, under the name asked for", async () => {
  await withFolder(async ({ folder, save }) => {
    const { message, paths } = await save("quote.docx");
    assert.deepEqual(paths, ["quote.docx"]);
    assert.match(message, /Saved in the project folder as "quote\.docx"/u);
    assert.deepEqual(readFileSync(join(folder, "quote.docx")), DOCX.bytes);

    // Models repeat the full path, or put the folder's own name in front.
    assert.deepEqual((await save(join(folder, "full.docx"))).paths, [
      "full.docx",
    ]);
    assert.deepEqual((await save("quotes/new/patel")).paths, [
      "quotes/new/patel.docx",
    ]);
    // A folder keeps the document's own name.
    assert.deepEqual((await save("quotes")).paths, ["quotes/Quote 7.docx"]);
    assert.deepEqual((await save(".")).paths, ["Quote 7.docx"]);
    assert.deepEqual((await save("Rev 1.2")).paths, ["Rev 1.2.docx"]);
    assert.equal(
      readdirSync(folder).some((name) => name.includes("teyrin-tmp")),
      false,
    );
  });
});

test("only the type that was named is saved, and every file when none was", async () => {
  await withFolder(async ({ folder, save }) => {
    const all = [PDF, XLSX, DOCX];
    assert.deepEqual((await save("quote.docx", all)).paths, ["quote.docx"]);
    assert.deepEqual((await save("job 7", all)).paths, [
      "job 7.pdf",
      "job 7.xlsx",
      "job 7.docx",
    ]);
    const other = await save("letter.docx", [PDF]);
    assert.deepEqual(other.paths, ["letter.pdf"]);
    assert.match(other.message, /No \.docx file was made/u);
    assert.deepEqual(readFileSync(join(folder, "letter.pdf")), PDF.bytes);
  });
  assert.equal(documentTypeOf("a/b.XLSX"), "xlsx");
  assert.equal(documentTypeOf("Rev 1.2"), undefined);
  const priced = ["pdf", "xlsx", "docx"];
  assert.deepEqual(withTypeOf({}, "quote.docx", priced), {
    formats: ["docx"],
  });
  assert.deepEqual(withTypeOf({ formats: ["docx"] }, "quote.docx", priced), {
    formats: ["docx"],
  });
  assert.deepEqual(withTypeOf({}, "plan.xer", ["project_xml", "p6_xer"]), {
    formats: ["p6_xer"],
  });
  assert.deepEqual(withTypeOf({}, "plan.docx", ["project_xml", "pdf"]), {});
});

test("a file already in the folder is never overwritten", async () => {
  await withFolder(async ({ folder, save }) => {
    writeFileSync(join(folder, "quote.docx"), "the person's own quote");
    const first = await save("quote.docx");
    assert.deepEqual(first.paths, ["quote (2).docx"]);
    assert.match(first.message, /already has a file called "quote\.docx"/u);
    assert.equal(
      readFileSync(join(folder, "quote.docx"), "utf8"),
      "the person's own quote",
    );

    // The same chat's next version takes the place of its own last one…
    const own = await save("letter.docx");
    assert.deepEqual(own.paths, ["letter.docx"]);
    const newer = { ...DOCX, bytes: Buffer.from("newer") };
    const again = await save("letter.docx", [newer]);
    assert.deepEqual(again.paths, ["letter.docx"]);
    assert.match(again.message, /in place of the version you saved/u);
    // …but not another chat's, nor one the person has changed since.
    assert.deepEqual((await save("letter.docx", [DOCX], "chat_2")).paths, [
      "letter (2).docx",
    ]);
    writeFileSync(join(folder, "letter.docx"), "edited by hand");
    assert.deepEqual((await save("letter.docx")).paths, ["letter (3).docx"]);
    assert.equal(
      readFileSync(join(folder, "letter.docx"), "utf8"),
      "edited by hand",
    );
  });
});

test("a restricted document is only put in a folder by the person", async () => {
  await withFolder(async ({ folder, workspace, workspaces }) => {
    const refused = await saveDocumentsToFolder({
      classification: "restricted",
      documents: [DOCX],
      owner: "chat_1",
      root: folder,
      saveTo: "quote.docx",
      workspaceId: workspace.id,
      workspaces,
    });
    assert.ok(refused.message.startsWith(NOT_SAVED));
    assert.deepEqual(readdirSync(folder), []);
  });
});

test("nothing is written outside the folder, through a link, or in .git", async () => {
  await withFolder(
    async ({ folder, save }) => {
      const outside = join(folder, "..", "outside");
      mkdirSync(outside);
      symlinkSync(outside, join(folder, "link"));
      symlinkSync(join(outside, "gone.docx"), join(folder, "dangling.docx"));
      for (const saveTo of [
        "../outside/x.docx",
        join(outside, "x.docx"),
        "link/x.docx",
        "link",
        "dangling.docx",
        ".git/x.docx",
        ".GIT/hooks/x.docx",
        "a/../../outside/x.docx",
      ])
        await assert.rejects(save(saveTo), Error, saveTo);
      assert.deepEqual(readdirSync(outside), []);
      assert.equal(existsSync(join(folder, ".git", "x.docx")), false);
    },
    { git: true },
  );
});

test("a saved document can be undone, and undo leaves the person's files alone", async () => {
  for (const git of [false, true])
    await withFolder(
      async ({ folder, save, workspace, workspaces }) => {
        writeFileSync(join(folder, "quote.docx"), "mine");
        await workspaces.checkpoint(workspace.id, "Before");
        const before =
          workspaces.get(workspace.id).checkpoints.at(-1)?.commit ??
          workspace.baseCommit;
        await save("quote.docx");
        assert.ok(existsSync(join(folder, "quote (2).docx")));
        await workspaces.undoTo(workspace.id, before);
        assert.equal(existsSync(join(folder, "quote (2).docx")), false);
        assert.equal(readFileSync(join(folder, "quote.docx"), "utf8"), "mine");
      },
      { git },
    );
});

// The sandbox is Linux, and its scripts use Linux's own versions of the tools.
const sandboxTools = { skip: process.platform !== "linux" };
test(
  "the same rules hold for a project in the coding sandbox",
  sandboxTools,
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "teyrin-doc-sandbox-"));
    let stored: readonly CodeWorkspaceV1[] = [
      {
        baseBranch: "main",
        baseCommit: "a".repeat(40),
        checkpoints: [],
        createdAt: "2026-12-25T12:00:00.000Z",
        id: "sandboxed",
        name: "sandboxed",
        source: { kind: "clone", url: "https://github.com/acme/site" },
      } as unknown as CodeWorkspaceV1,
    ];
    const workspaces = new CodeWorkspaces(
      {
        ...noSandbox,
        async run(_id, script, options) {
          const done = spawnSync("bash", ["-c", script], {
            cwd: directory,
            ...(options?.input ? { input: options.input } : {}),
          });
          return {
            exitCode: done.status ?? 1,
            output: `${done.stdout}${done.stderr}`,
            timedOut: false,
            truncated: false,
          };
        },
      },
      { load: () => stored, save: (next) => (stored = next) },
      new HostGit(),
    );
    const save = (path: string, bytes = DOCX.bytes, owner = "chat_1") =>
      workspaces.saveDocument(
        "sandboxed",
        { bytes, extension: "docx", fileName: "Quote.docx", path },
        owner,
      );
    try {
      assert.equal((await save("out/quote.docx")).path, "out/quote.docx");
      assert.deepEqual(
        readFileSync(join(directory, "out/quote.docx")),
        DOCX.bytes,
      );
      assert.equal(
        (await save("out/quote.docx", Buffer.from("v2"))).replaced,
        true,
      );
      assert.equal(
        (await save("out/quote.docx", DOCX.bytes, "chat_2")).path,
        "out/quote (2).docx",
      );
      writeFileSync(join(directory, "out/quote.docx"), "by hand");
      assert.equal((await save("out/quote.docx")).path, "out/quote (3).docx");
      await assert.rejects(save("../x.docx"));
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  },
);

test("the document tools offer saveTo only while there is a folder to save in", async () => {
  const locator = {
    artifactId: "artifact_1",
    contentHash: "a".repeat(64),
    taskId: "task_1",
    versionId: "version_1",
  };
  const made = async () => ({
    artifactLocators: [locator],
    message: "Created the quote.",
  });
  const plans: unknown[] = [];
  const handlers: DocumentToolHandlersV1 = {
    create: async (plan) => {
      plans.push(plan);
      return made();
    },
    edit: made,
    priced: async (plan) => {
      plans.push(plan);
      return made();
    },
    programme: made,
    read: async () => undefined,
  };
  const plain = documentTools(handlers, 8_000);
  assert.equal(
    plain.some(({ name }) => name === "documents.save"),
    false,
  );
  assert.equal(JSON.stringify(plain).includes("saveTo"), false);

  const saves: unknown[] = [];
  const tools = documentTools(
    {
      ...handlers,
      folder: {
        made: (id) => (id === "missing" ? [] : [locator]),
        save: async (locators, saveTo) => {
          saves.push([locators.length, saveTo]);
          return saveTo === "bad" ? `${NOT_SAVED}: no.` : `Saved ${saveTo}.`;
        },
      },
    },
    8_000,
  );
  const call = (name: string, args: Record<string, string>) =>
    tools.find((tool) => tool.name === name)!.execute(args, undefined);

  const created = await call("documents.create", {
    kind: "document",
    saveTo: "quote.docx",
    title: "Quote",
  });
  assert.match(created.content, /^Saved quote\.docx\.\nCreated the quote\./u);
  assert.deepEqual(plans, [{ kind: "document", title: "Quote" }]);
  await call("documents.priced", { saveTo: "quote.docx" });
  assert.deepEqual(plans[1], { formats: ["docx"] });
  await call("documents.create", { kind: "document", title: "Quote" });
  assert.equal(saves.length, 2);

  const saved = await call("documents.save", { saveTo: "a.docx" });
  assert.equal(saved.status, "success");
  const refused = await call("documents.save", { saveTo: "bad" });
  assert.equal(refused.status, "error");
  const missing = await call("documents.save", {
    artifactId: "missing",
    saveTo: "a.docx",
  });
  assert.equal(missing.status, "error");
});

test("a project folder offers the document tools for a document, not for code about one", () => {
  for (const prompt of [
    "Create quote.docx in this folder for Mrs Patel",
    "Write a quote for Mrs Patel: 2 doors at £320 each",
    "Write a risk assessment for the roof work and save it here",
  ])
    assert.equal(wantsDocumentsInCoding(prompt), true, prompt);
  for (const prompt of [
    "Fix the login bug and run the tests",
    "Add an invoice component to src/invoices.tsx and update the tests",
  ])
    assert.equal(wantsDocumentsInCoding(prompt), false, prompt);
  const recent = [
    { content: "Write me a quote as a Word doc", role: "user" as const },
    { content: "Here is the quote (docx).", role: "assistant" as const },
  ];
  assert.equal(wantsDocumentsInCoding("Save it in this folder", recent), true);
  assert.deepEqual(
    filterActiveCodingSessionTools([{ name: "documents.save" }], {
      prompt: "Save it in this folder",
      recentMessages: recent,
    }).length,
    1,
  );
});

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-25T09:00:00.000Z",
  capabilities: [
    "chat.stream",
    "provider.configure",
    "artifact.create",
    "artifact.read",
  ],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_folder_docs",
  expiresAt: "2099-12-25T09:00:00.000Z",
  processInstanceId: "process_folder_docs",
  scope: {
    tenantId: "tenant_folder_docs",
    userId: "user_folder_docs",
    workspaceId: "workspace_folder_docs",
  },
  sessionId: "session_folder_docs",
  transport: "electron-ipc",
};

function reply(
  text: string,
  call?: { readonly args: object; readonly name: string },
): Response {
  const lines = [
    {
      choices: [
        {
          delta: call
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    function: {
                      arguments: JSON.stringify(call.args),
                      name: call.name,
                    },
                    id: `call_${call.name}`,
                    index: 0,
                    type: "function",
                  },
                ],
              }
            : { content: text, role: "assistant" },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [{ delta: {}, finish_reason: call ? "tool_calls" : "stop" }],
    },
    {
      choices: [],
      usage: { completion_tokens: 8, prompt_tokens: 32, total_tokens: 40 },
    },
  ];
  return new Response(
    `${lines
      .map((line) => `data: ${JSON.stringify({ ...line, model: "m" })}\n\n`)
      .join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" }, status: 200 },
  );
}

test("a whole chat turn puts the document in the open folder, and look-only turns cannot", async () => {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "teyrin-doc-turn-")),
  );
  const folder = join(directory, "Jobs");
  const userData = join(directory, "data");
  mkdirSync(folder);
  mkdirSync(userData);
  const requests: { readonly body: string; readonly tools: string }[] = [];
  let next: { args: object; name: string } | undefined;
  const runtime = await FounderDesktopRuntime.create(
    userData,
    session,
    undefined,
    1,
    "project_folder_docs",
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly messages?: unknown;
              readonly tools?: unknown;
            };
            requests.push({
              body: JSON.stringify(body.messages ?? []),
              tools: JSON.stringify(body.tools ?? []),
            });
            const call = next;
            next = undefined;
            return reply("Done.", call);
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: {
        decryptString: (buffer) => buffer.toString("utf8"),
        encryptString: (plain) => Buffer.from(plain, "utf8"),
        isEncryptionAvailable: () => true,
      },
      grantedProjectRoot: folder,
    },
  );
  try {
    await runtime.configureProvider("openai", "sk-test-openai-folder-123456");
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    const workspace = await runtime.openCodeFolder(folder);
    const conversationId = runtime.reserveAttachmentConversation();
    const ask = async (
      prompt: string,
      call: typeof next,
      chatMode: "ask" | "auto" | "plan" = "auto",
    ) => {
      requests.length = 0;
      next = call;
      const chat = {
        chatMode,
        codeWorkspaceId: workspace.id,
        conversationId,
        prompt,
        routeId: "openai" as const,
      };
      const execution = runtime.prepareChatExecution(chat);
      for await (const event of runtime.streamChat(chat, undefined, {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
        execution,
      }))
        void event;
      return requests.at(-1)!.body;
    };
    const document = {
      blocks: [{ text: "2 doors at £320.00 each", type: "paragraph" }],
      kind: "document",
      title: "Quote for Mrs Patel",
    };

    const heard = await ask("Create quote.docx in this folder for Mrs Patel", {
      args: { ...document, saveTo: "quote.docx" },
      name: "documents__create",
    });
    assert.match(heard, /Saved in the project folder as/u);
    assert.equal(
      readFileSync(join(folder, "quote.docx")).subarray(0, 2).toString(),
      "PK",
    );

    // Asked for on a later message, the latest document is found by itself.
    await ask("Create a letter as a Word document", {
      args: { ...document, title: "Letter" },
      name: "documents__create",
    });
    assert.deepEqual(readdirSync(folder), ["quote.docx"]);
    await ask("Save it in this folder as letter.docx", {
      args: { saveTo: "letter.docx" },
      name: "documents__save",
    });
    assert.deepEqual(readdirSync(folder), ["letter.docx", "quote.docx"]);

    for (const mode of ["ask", "plan"] as const) {
      await ask(
        "Create other.docx in this folder",
        {
          args: { ...document, saveTo: "other.docx" },
          name: "documents__create",
        },
        mode,
      );
      assert.equal(requests[0]!.tools.includes("saveTo"), false, mode);
      assert.deepEqual(readdirSync(folder), ["letter.docx", "quote.docx"]);
    }
  } finally {
    runtime.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
