import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";

import type { CodeSandboxV1 } from "../src/main/code-sandbox.js";
import {
  FounderDesktopRuntime,
  type FounderChatInput,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";

/**
 * Feature matrix: one conversation per kind of project folder walks through
 * every chat mode in turn, on the same durable path the app uses, with a
 * stub model. Every turn must finish with a reply. Cross-mode plumbing bugs
 * (a stored reply that breaks the next request, a mode that dead-ends in a
 * folder without Git) fail here for every model at once, so they are caught
 * without spending anything.
 */

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-01T09:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_matrix",
  expiresAt: "2099-12-01T09:00:00.000Z",
  processInstanceId: "process_matrix",
  scope: {
    tenantId: "tenant_matrix",
    userId: "user_matrix",
    workspaceId: "workspace_matrix",
  },
  sessionId: "session_matrix",
  transport: "electron-ipc",
};

const encryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function textReply(model: string, text: string): Response {
  const chunks = [
    {
      choices: [
        { delta: { content: text, role: "assistant" }, finish_reason: null },
      ],
      model,
    },
    { choices: [{ delta: {}, finish_reason: "stop" }], model },
    {
      choices: [],
      model,
      usage: { completion_tokens: 8, prompt_tokens: 40, total_tokens: 48 },
    },
  ];
  return new Response(
    [
      ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" }, status: 200 },
  );
}

const fakeSandbox: CodeSandboxV1 = {
  importFolder: async () => undefined,
  removeWorkspace: async () => undefined,
  run: async () => ({
    exitCode: 0,
    output: "",
    timedOut: false,
    truncated: false,
  }),
  workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
};

type FolderKind = "none" | "plain folder" | "git repository";

async function harness(
  folder: FolderKind,
  respond: (callIndex: number) => Response,
) {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-matrix-data-"));
  const project = mkdtempSync(join(tmpdir(), "teyrin-matrix-project-"));
  mkdirSync(join(project, "src"));
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "matrix", scripts: { test: "node --test" } }),
  );
  writeFileSync(join(project, "src", "index.js"), "export const one = 1;\n");
  writeFileSync(join(project, "PLAN.md"), "# Plan\n\n1. Set up the project.\n");
  if (folder === "git repository") {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git(
      "-c",
      "user.name=Matrix",
      "-c",
      "user.email=matrix@example.com",
      "commit",
      "-qm",
      "start",
    );
  }
  let calls = 0;
  const runtime = await FounderDesktopRuntime.create(
    userData,
    session,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async () => respond(calls++),
          policy,
        }),
      createCodeSandbox: () => fakeSandbox,
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption,
      grantedProjectRoot: project,
      probeOllamaModelCapabilities: async () => ({
        capabilities: [],
        hasToolsTemplate: false,
        supportsNativeTools: false,
      }),
    },
  );
  await runtime.configureProvider("openai", "sk-test-openai-matrix-1234567890");
  await runtime.setConfidentialCloudAccess({
    allowed: true,
    providerId: "openai",
  });
  runtime.setAutomaticMemoryPreference("off");
  if (folder !== "none") await runtime.openCodeFolder(project);
  return {
    project,
    runtime,
    cleanup() {
      runtime.close();
      rmSync(userData, { force: true, recursive: true });
      rmSync(project, { force: true, recursive: true });
    },
  };
}

interface TurnOutcome {
  readonly ok: boolean;
  readonly detail: string;
}

async function turn(
  runtime: FounderDesktopRuntime,
  chat: FounderChatInput,
  signal?: AbortSignal,
): Promise<TurnOutcome> {
  const execution = runtime.prepareChatExecution(chat);
  let text = "";
  let completed = false;
  try {
    for await (const event of runtime.streamChat(chat, undefined, {
      approveWrite: async () => ({ alwaysAllow: false, approved: true }),
      execution,
      ...(signal ? { signal } : {}),
    })) {
      if (event.type === "chat.response_reset") text = "";
      if (event.type === "chat.delta") text += event.content;
      if (event.type === "chat.completed") completed = true;
    }
  } catch (error) {
    return {
      detail:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
      ok: false,
    };
  }
  return completed
    ? {
        detail:
          text.trim().slice(0, Number(process.env.MATRIX_DETAIL ?? 60)) ||
          "(empty reply)",
        ok: true,
      }
    : { detail: "no chat.completed", ok: false };
}

const MODE_WALK: readonly {
  readonly mode: NonNullable<FounderChatInput["chatMode"]>;
  readonly prompt: string;
}[] = [
  { mode: "ask", prompt: "Review the project documents and summarise them." },
  { mode: "plan", prompt: "Plan the first phase of the build." },
  { mode: "build", prompt: "Start building the project setup task." },
  {
    mode: "orchestrate",
    prompt: "Build the project setup task with the team.",
  },
  { mode: "auto", prompt: "try again. local only and 180 minutes" },
  { mode: "ask", prompt: "What did you just do?" },
  { mode: "build", prompt: "Carry on with the next step." },
];

const FOLDERS: readonly FolderKind[] = [
  "none",
  "plain folder",
  "git repository",
];

test("feature matrix: every chat mode, in sequence, in every kind of folder, finishes with a reply", async () => {
  const rows: string[] = [];
  const failures: string[] = [];
  for (const folder of FOLDERS) {
    const h = await harness(folder, () => textReply("gpt-5.2", "Done."));
    try {
      for (const [index, step] of MODE_WALK.entries()) {
        const outcome = await turn(h.runtime, {
          chatMode: step.mode,
          conversationId: `conv_matrix_${folder.replace(/\s+/gu, "_")}`,
          prompt: step.prompt,
          routeId: "auto",
        });
        rows.push(
          `| ${folder} | ${index + 1}. ${step.mode} | ${outcome.ok ? "pass" : "FAIL"} | ${outcome.detail.replace(/\|/gu, "/")} |`,
        );
        if (!outcome.ok)
          failures.push(`${folder} / ${step.mode}: ${outcome.detail}`);
      }
    } finally {
      h.cleanup();
    }
  }
  console.log(
    [
      "| Folder | Turn | Result | Detail |",
      "| --- | --- | --- | --- |",
      ...rows,
    ].join("\n"),
  );
  assert.deepEqual(failures, []);
});

test("feature matrix: a chat recovers after a failed provider turn and after a stopped turn", async () => {
  for (const folder of FOLDERS) {
    // The first model call fails outright with a non-retryable error; everything after it succeeds.
    const h = await harness(folder, (callIndex) =>
      callIndex === 0
        ? new Response("upstream bad request", { status: 400 })
        : textReply("gpt-5.2", "Done."),
    );
    const conversationId = `conv_recover_${folder.replace(/\s+/gu, "_")}`;
    try {
      const failed = await turn(h.runtime, {
        chatMode: "build",
        conversationId,
        prompt: "Start building the project setup task.",
        routeId: "openai",
      });
      assert.equal(failed.ok, false, `${folder}: the first turn should fail`);

      const recovered = await turn(h.runtime, {
        chatMode: "build",
        conversationId,
        prompt: "try again",
        routeId: "openai",
      });
      assert.ok(
        recovered.ok,
        `${folder}: retry after a failure: ${recovered.detail}`,
      );

      const controller = new AbortController();
      controller.abort();
      await turn(
        h.runtime,
        {
          chatMode: "ask",
          conversationId,
          prompt: "Summarise the plan.",
          routeId: "openai",
        },
        controller.signal,
      );
      const afterStop = await turn(h.runtime, {
        chatMode: "ask",
        conversationId,
        prompt: "Summarise the plan.",
        routeId: "openai",
      });
      assert.ok(
        afterStop.ok,
        `${folder}: a turn after Stop: ${afterStop.detail}`,
      );
    } finally {
      h.cleanup();
    }
  }
});
