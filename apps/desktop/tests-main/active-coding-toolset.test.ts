import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CODING_CHAT_LOOP_LIMITS_V1,
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";

import {
  clearRepoMapPromptCache,
  getRepoMapPromptBlock,
} from "../src/main/code-repo-map.js";
import {
  ACTIVE_CODING_CORE_TOOL_NAMES,
  filterActiveCodingSessionTools,
  filterActiveCodingTools,
  requestsActiveCodingSpecialistTool,
  requestsExplicitInteractiveBrowserInCoding,
} from "../src/main/founder-runtime-chat-tools.js";
import {
  buildRouteResolutionMemoKey,
  isHardRouteFailureError,
} from "../src/main/founder-runtime-chat.js";
import { rtChatLoopLimits } from "../src/main/founder-runtime-executions.js";
import { buildCodingWorkflowSystemPrompt } from "../src/main/founder-runtime-helpers.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";

const ALL_CODE_TOOL_NAMES: readonly string[] = [
  "code.workspaces",
  "code.clone",
  "code.read",
  "code.lookup",
  "code.search",
  "code.semantic_search",
  "code.glob",
  "code.grep",
  "code.symbols",
  "code.references",
  "code.definition",
  "code.replace",
  "code.edit",
  "code.delete",
  "code.move",
  "code.diagnostics",
  "code.run",
  "code.network_run",
  "code.test",
  "code.verify",
  "code.command_output",
  "code.process_start",
  "code.network_process",
  "code.process_list",
  "code.process_output",
  "code.process_stop",
  "code.export_to_host",
  "git.status",
  "git.remote_status",
  "git.diff",
  "git.branch",
  "git.checkout",
  "git.log",
  "git.commit",
  "git.fetch",
  "git.pull",
  "git.push",
  "git.merge",
  "code.export_artifacts",
  "github.create_pull_request",
  "github.get_pr_checks",
  "github.merge_pull_request",
  "github.list_workflow_runs",
  "github.trigger_workflow",
  "github.create_release",
];

const NOISY_OR_SPECIALIST_TOOLS: readonly string[] = [
  "code.workspaces",
  "code.clone",
  "code.search",
  "code.semantic_search",
  "code.symbols",
  "code.references",
  "code.definition",
  "code.diagnostics",
  "code.network_run",
  "code.process_start",
  "code.network_process",
  "code.process_list",
  "code.process_output",
  "code.process_stop",
  "code.export_to_host",
  "code.export_artifacts",
  "code.start_worktree",
  "git.remote_status",
  "git.fetch",
  "git.pull",
  "git.push",
  "git.merge",
];

const scope = {
  tenantId: "tenant_slim_toolset",
  userId: "user_slim_toolset",
  workspaceId: "workspace_slim_toolset",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-01T09:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_slim_toolset",
  expiresAt: "2099-12-01T09:00:00.000Z",
  processInstanceId: "process_slim_toolset",
  scope,
  sessionId: "session_slim_toolset",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function textSseReply(model: string, text: string): Response {
  const lines = [
    `data: ${JSON.stringify({
      choices: [
        { delta: { content: text, role: "assistant" }, finish_reason: null },
      ],
      model,
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      model,
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [],
      model,
      usage: { completion_tokens: 8, prompt_tokens: 32, total_tokens: 40 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

test("filterActiveCodingTools slims an active coding session to <= 16 essential coding/git tools without bloat", () => {
  const allTools = ALL_CODE_TOOL_NAMES.map((name) => ({ name }));
  const slimmed = filterActiveCodingTools(allTools, {
    codingSessionActive: true,
    isDirectHost: true,
    prompt:
      "Implement the CSV parser fix in src/parser.ts, add unit tests, and run typecheck and tests.",
  });
  const names = slimmed.map((entry) => entry.name);

  assert.ok(
    names.length <= 16,
    `Expected <= 16 coding tools in active coding session, got ${names.length}: ${names.join(", ")}`,
  );
  assert.deepEqual(new Set(names), ACTIVE_CODING_CORE_TOOL_NAMES);
  for (const hidden of NOISY_OR_SPECIALIST_TOOLS) {
    assert.equal(
      names.includes(hidden),
      false,
      `Expected ${hidden} to be hidden by default in an active coding session`,
    );
  }

  // Non-active sessions keep the full input list untouched.
  const untouched = filterActiveCodingTools(allTools, {
    codingSessionActive: false,
    isDirectHost: true,
    prompt: "Implement the CSV parser fix in src/parser.ts.",
  });
  assert.equal(untouched.length, allTools.length);
});

test("filterActiveCodingTools unlocks specialist coding/git tools on demand when requested by the prompt", () => {
  const allTools = ALL_CODE_TOOL_NAMES.map((name) => ({ name }));
  const namesFor = (
    prompt: string,
    extra?: { isDirectHost?: boolean; wantsBrowserInspection?: boolean },
  ) =>
    new Set(
      filterActiveCodingTools(allTools, {
        codingSessionActive: true,
        isDirectHost: extra?.isDirectHost ?? true,
        prompt,
        ...(extra?.wantsBrowserInspection !== undefined
          ? { wantsBrowserInspection: extra.wantsBrowserInspection }
          : {}),
      }).map((entry) => entry.name),
    );

  // Worktree request
  assert.equal(
    requestsActiveCodingSpecialistTool("code.start_worktree", {
      prompt: "Start a worktree and implement the new billing module.",
    }),
    true,
  );
  const worktreeSet = namesFor("Start a worktree for this refactor");
  assert.ok(worktreeSet.has("git.branch"));
  assert.ok(worktreeSet.has("git.checkout"));

  // Push / Pull / Merge
  assert.ok(namesFor("Commit and git push my changes").has("git.push"));
  assert.ok(namesFor("Pull latest changes from origin").has("git.pull"));
  const mergeSet = namesFor("Merge feature/auth into main");
  assert.ok(mergeSet.has("git.merge"));
  assert.ok(mergeSet.has("git.branch"));
  assert.ok(mergeSet.has("git.checkout"));

  // Background process / dev server
  const processSet = namesFor(
    "Start the dev server in a background process and check output",
  );
  assert.ok(processSet.has("code.process_start"));
  assert.ok(processSet.has("code.process_list"));
  assert.ok(processSet.has("code.process_output"));
  assert.ok(processSet.has("code.process_stop"));

  // Diagnostics / symbols / references / definition / semantic search
  assert.ok(
    namesFor("Run diagnostics across the repo").has("code.diagnostics"),
  );
  const symbolSet = namesFor(
    "Find all symbols in src/app.ts and find all references to parseConfig",
  );
  assert.ok(symbolSet.has("code.symbols"));
  assert.ok(symbolSet.has("code.references"));
  assert.ok(namesFor("Go to definition of AuthService").has("code.definition"));
  assert.ok(
    namesFor("Use semantic search to locate retry logic").has(
      "code.semantic_search",
    ),
  );

  // Clone / Export / Pull Request
  assert.ok(namesFor("Clone https://github.com/acme/demo").has("code.clone"));
  assert.ok(namesFor("Export my changes to host").has("code.export_to_host"));
  assert.ok(
    namesFor("Export the build artifacts").has("code.export_artifacts"),
  );
  const prSet = namesFor("Push the branch and open a pull request on GitHub");
  assert.ok(prSet.has("git.push"));
  assert.ok(prSet.has("github.create_pull_request"));

  // Sandbox dependency install unlocks code.network_run, while direct-host does not need it
  assert.ok(
    namesFor("Run pnpm install to add zod", { isDirectHost: false }).has(
      "code.network_run",
    ),
  );
  assert.equal(
    namesFor("Run pnpm install to add zod", { isDirectHost: true }).has(
      "code.network_run",
    ),
    false,
  );
});

test("filterActiveCodingTools avoids false positives on ordinary TypeScript/JS phrasing", () => {
  const allTools = ALL_CODE_TOOL_NAMES.map((name) => ({ name }));
  const names = new Set(
    filterActiveCodingTools(allTools, {
      codingSessionActive: true,
      isDirectHost: true,
      prompt:
        "Add export function mergeUsers to merge two arrays, format currency with the £ symbol, use structuredClone, and handle push notifications.",
    }).map((entry) => entry.name),
  );

  assert.deepEqual(names, ACTIVE_CODING_CORE_TOOL_NAMES);
  assert.equal(names.has("code.export_to_host"), false);
  assert.equal(names.has("code.export_artifacts"), false);
  assert.equal(names.has("git.merge"), false);
  assert.equal(names.has("code.symbols"), false);
  assert.equal(names.has("code.clone"), false);
  assert.equal(names.has("git.push"), false);
});

test("buildCodingWorkflowSystemPrompt only describes the workspace on a build turn and points read-only turns at the read tools", () => {
  for (const mode of ["direct", "sandbox", "worktree"] as const) {
    const prompt = buildCodingWorkflowSystemPrompt({
      branch: "main",
      chatMode: "build",
      loadedRules: ["AGENTS.md"],
      mode,
      name: "SampleRepo",
      remoteUrl: "https://github.com/owner/sample.git",
    });

    assert.match(
      prompt,
      /Guidance:\s*coding-guidance\/\d{4}-\d{2}-\d{2}\.\d+/u,
    );
    // How to work is said once, in CODING_SYSTEM_POLICY.
    assert.ok(prompt.trimEnd().endsWith("</active_code_workspace>"));
  }

  for (const chatMode of ["ask", "plan"] as const) {
    const readOnlyPrompt = buildCodingWorkflowSystemPrompt({
      branch: "main",
      chatMode,
      loadedRules: [],
      mode: "direct",
      name: "SampleRepo",
    });
    assert.doesNotMatch(readOnlyPrompt, /\bcode\.write\b/u);
    assert.match(
      readOnlyPrompt,
      /Guidance:\s*coding-guidance\/\d{4}-\d{2}-\d{2}\.\d+/u,
    );
    assert.ok(readOnlyPrompt.includes("code.lookup"));
    assert.ok(readOnlyPrompt.includes("code.read"));
    assert.ok(readOnlyPrompt.includes("code.glob"));
    assert.ok(readOnlyPrompt.includes("code.grep"));
    assert.match(readOnlyPrompt, /Use code\.lookup first/iu);
    assert.match(
      readOnlyPrompt,
      /already in context unless edited or regenerated/iu,
    );
  }
});

test("end-to-end streamChat offers a slim coding toolset in an active workspace and unlocks specialist tools on demand while keeping Plan mode read-only", async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-slim-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-slim-repo-"));
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({
      name: "slim-sample",
      private: true,
      scripts: { test: "node --test" },
    }),
    "utf8",
  );
  writeFileSync(
    join(repoDir, "src", "index.ts"),
    "export const version = 1;\n",
    "utf8",
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-q",
    "-m",
    "init",
  );

  const offeredPerCall: string[][] = [];
  const runtime = await FounderDesktopRuntime.create(
    userDataDir,
    session,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly model?: string;
              readonly tools?: readonly {
                readonly function?: { readonly name?: string };
              }[];
            };
            offeredPerCall.push(
              (body.tools ?? []).map((entry) =>
                (entry.function?.name ?? "").replace("__", "."),
              ),
            );
            return textSseReply(body.model ?? "gpt-6.2-sol", "Done.");
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
      grantedProjectRoot: repoDir,
    },
  );

  try {
    await runtime.configureProvider("openai", "sk-test-openai-slim-1234567890");
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    runtime.setAutomaticMemoryPreference("off");
    const ws = await runtime.openCodeFolder(repoDir);

    // The same folder through a shortcut is the same folder, not a second one.
    const shortcut = join(userDataDir, "shortcut");
    symlinkSync(repoDir, shortcut);
    assert.equal((await runtime.openCodeFolder(shortcut)).id, ws.id);
    assert.equal(runtime.codeState().workspaces.length, 1);
    assert.equal(runtime.codeState().workspaces[0]?.missing, undefined);
    // One that is no longer there says so, and can still be removed.
    const goneDir = mkdtempSync(join(tmpdir(), "teyrin-gone-"));
    const gone = await runtime.openCodeFolder(goneDir);
    rmSync(goneDir, { recursive: true });
    assert.equal(
      runtime.codeState().workspaces.find(({ id }) => id === gone.id)?.missing,
      true,
    );
    await runtime.removeCodeWorkspace(gone.id);
    runtime.selectCodeWorkspace(ws.id);
    assert.deepEqual(
      runtime.codeState().workspaces.map(({ id }) => id),
      [ws.id],
    );

    const runChat = async (
      conversationId: string,
      chatMode: "auto" | "build" | "plan",
      prompt: string,
    ): Promise<readonly string[]> => {
      const idx = offeredPerCall.length;
      for await (const event of runtime.streamChat(
        {
          chatMode,
          codeWorkspaceId: ws.id,
          conversationId,
          prompt,
          routeId: "openai",
        },
        undefined,
        {
          approveWrite: async () => ({ alwaysAllow: false, approved: true }),
        },
      )) {
        void event;
      }
      return offeredPerCall[idx] ?? [];
    };

    // 1. Standard active coding prompt -> slim <= 16 coding/git tools, no bloat
    const standardTools = await runChat(
      "conv_slim_standard",
      "auto",
      "Fix the bug in src/index.ts and run unit tests.",
    );
    const codingToolsStandard = standardTools.filter(
      (name) =>
        name.startsWith("code.") ||
        name.startsWith("git.") ||
        name.startsWith("github."),
    );
    assert.ok(
      codingToolsStandard.length <= 16,
      `Expected <= 16 coding/git tools, got ${codingToolsStandard.length}: ${codingToolsStandard.join(", ")}`,
    );
    assert.deepEqual(
      new Set(codingToolsStandard),
      ACTIVE_CODING_CORE_TOOL_NAMES,
    );
    assert.equal(standardTools.includes("code.start_worktree"), false);
    assert.equal(standardTools.includes("code.workspaces"), false);
    assert.equal(standardTools.includes("code.symbols"), false);
    assert.equal(standardTools.includes("git.push"), false);
    assert.equal(standardTools.includes("build.discover"), false);
    assert.equal(standardTools.includes("release.prepare"), false);

    // 2. Specialist prompt requesting worktree + git push -> unlocked on demand
    const specialistTools = await runChat(
      "conv_slim_specialist",
      "build",
      "Start a worktree, update src/index.ts, and git push the branch.",
    );
    assert.ok(specialistTools.includes("code.start_worktree"));
    assert.ok(specialistTools.includes("git.push"));
    assert.ok(specialistTools.includes("git.branch"));
    assert.ok(specialistTools.includes("git.checkout"));

    // 3. Plan mode remains strictly read-only even if prompt asks for git push / edits
    const planTools = await runChat(
      "conv_slim_plan",
      "plan",
      "Plan how to edit src/index.ts and git push it.",
    );
    assert.ok(planTools.includes("code.read"));
    assert.equal(planTools.includes("code.edit"), false);
    assert.equal(planTools.includes("code.replace"), false);
    assert.equal(planTools.includes("git.push"), false);
    assert.equal(planTools.includes("code.start_worktree"), false);
  } finally {
    runtime.close();
    rmSync(userDataDir, { force: true, recursive: true });
    rmSync(repoDir, { force: true, recursive: true });
  }
});

function toolCallSseReply(
  model: string,
  toolCall: {
    readonly argumentsJson: string;
    readonly id: string;
    readonly name: string;
  },
): Response {
  const lines = [
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            role: "assistant",
            tool_calls: [
              {
                function: {
                  arguments: toolCall.argumentsJson,
                  name: toolCall.name,
                },
                id: toolCall.id,
                index: 0,
                type: "function",
              },
            ],
          },
          finish_reason: null,
        },
      ],
      model,
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      model,
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [],
      model,
      usage: { completion_tokens: 12, prompt_tokens: 40, total_tokens: 52 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

test("end-to-end streamChat wires createCodingCompletionStopHookV1 to block premature pauses after partial verification", async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-stophook-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-stophook-repo-"));
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({
      name: "stophook-sample",
      private: true,
      scripts: { test: "node --test" },
    }),
    "utf8",
  );
  writeFileSync(
    join(repoDir, "src", "index.ts"),
    "export const version = 1;\n",
    "utf8",
  );
  // Both edits must be verified by an actual test, not an echo command.
  writeFileSync(
    join(repoDir, "version.test.cjs"),
    [
      'const test = require("node:test");',
      'const assert = require("node:assert/strict");',
      'const { readFileSync } = require("node:fs");',
      'test("version was upgraded", () => {',
      '  const source = readFileSync("src/index.ts", "utf8").trim();',
      "  assert.match(source, /^export const version = [23];$/);",
      "});",
    ].join("\n"),
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-q",
    "-m",
    "init",
  );

  let modelTurn = 0;
  let sawStopHookContinuationPrompt = false;
  const runtime = await FounderDesktopRuntime.create(
    userDataDir,
    session,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            modelTurn += 1;
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly messages?: readonly {
                readonly content?: unknown;
                readonly role?: string;
              }[];
              readonly model?: string;
            };
            const model = body.model ?? "gpt-6.2-sol";
            const serializedMessages = JSON.stringify(body.messages ?? []);
            if (
              serializedMessages.includes(
                "Do not pause to ask whether to continue",
              )
            ) {
              sawStopHookContinuationPrompt = true;
            }
            if (modelTurn === 1) {
              return toolCallSseReply(model, {
                argumentsJson: JSON.stringify({
                  new_string: "export const version = 2;",
                  old_string: "export const version = 1;",
                  path: "src/index.ts",
                }),
                id: "call_stop_edit_1",
                name: "code__replace",
              });
            }
            if (modelTurn === 2) {
              return toolCallSseReply(model, {
                argumentsJson: JSON.stringify({
                  command: "node --test",
                }),
                id: "call_stop_test_1",
                name: "code__test",
              });
            }
            if (modelTurn === 3) {
              return textSseReply(
                model,
                "Layer 1 is done. Pausing here to ask whether you want me to continue with the remaining layers.",
              );
            }
            if (modelTurn === 4) {
              return toolCallSseReply(model, {
                argumentsJson: JSON.stringify({
                  new_string: "export const version = 3;",
                  old_string: "export const version = 2;",
                  path: "src/index.ts",
                }),
                id: "call_stop_edit_2",
                name: "code__replace",
              });
            }
            if (modelTurn === 5) {
              return toolCallSseReply(model, {
                argumentsJson: JSON.stringify({
                  command: "node --test",
                }),
                id: "call_stop_test_2",
                name: "code__test",
              });
            }
            return textSseReply(
              model,
              "All layers completed and verified cleanly.",
            );
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
      grantedProjectRoot: repoDir,
    },
  );

  try {
    await runtime.configureProvider("openai", "sk-test-openai-stop-1234567890");
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    runtime.setAutomaticMemoryPreference("off");
    const ws = await runtime.openCodeFolder(repoDir);

    let completed = false;
    let finalDelta = "";
    for await (const event of runtime.streamChat(
      {
        chatMode: "build",
        codeWorkspaceId: ws.id,
        conversationId: "conv_stop_hook_integration",
        prompt:
          "Implement all layers in src/index.ts, run tests, and verify everything passes.",
        routeId: "openai",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
      },
    )) {
      if (event.type === "chat.response_reset") {
        finalDelta = "";
      } else if (event.type === "chat.delta") {
        finalDelta += event.content;
      } else if (event.type === "chat.completed") {
        completed = true;
      }
    }

    assert.equal(completed, true);
    assert.equal(
      sawStopHookContinuationPrompt,
      true,
      "Expected createCodingCompletionStopHookV1 to intercept the premature pause and trigger a continuation round",
    );
    assert.equal(modelTurn, 6);
    assert.match(finalDelta, /All layers completed and verified cleanly/u);
    assert.equal(
      readFileSync(join(repoDir, "src", "index.ts"), "utf8"),
      "export const version = 3;\n",
    );
  } finally {
    runtime.close();
    rmSync(userDataDir, { force: true, recursive: true });
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("active coding sessions exclude non-coding bloat (including browser.* on Playwright E2E prompts) and only unlock browser.* on explicit interactive browser wording", async () => {
  // Unit-level browser gating checks
  assert.equal(
    requestsExplicitInteractiveBrowserInCoding(
      "Add Playwright E2E tests and capture failure screenshots of localhost:3000",
    ),
    false,
  );
  assert.equal(
    requestsExplicitInteractiveBrowserInCoding(
      "Write e2e spec.ts that opens the app in a browser and takes a screenshot",
    ),
    false,
  );
  assert.equal(
    requestsExplicitInteractiveBrowserInCoding(
      "Open http://localhost:3000 in browser and inspect the page",
    ),
    true,
  );
  assert.equal(
    requestsExplicitInteractiveBrowserInCoding(
      "Visit https://example.com and check the heading",
    ),
    true,
  );
  assert.equal(
    requestsExplicitInteractiveBrowserInCoding(
      "Browse to https://docs.example.com",
    ),
    true,
  );

  // Unit-level non-coding family filtering check
  const sampleTools = [
    ...Array.from(ACTIVE_CODING_CORE_TOOL_NAMES),
    "documents.create",
    "documents.edit",
    "documents.read",
    "browser.open",
    "browser.read_page",
    "browser.screenshot",
    "mail.search",
    "calendar.list_all_events",
    "weather.forecast",
    "media.generate_image",
    "workspace.search",
    "web.search",
    "web.fetch",
    "project.list_linked",
    "memory_search",
    "memory_save",
    "decision_record",
    "mcp.remote.query",
    "agents.run",
  ].map((name) => ({ name }));

  const filteredCodingNames = new Set(
    filterActiveCodingSessionTools(sampleTools, {
      prompt:
        "Implement the dashboard modal, add Playwright E2E tests and screenshots, and run pnpm test.",
    }).map((entry) => entry.name),
  );
  for (const core of ACTIVE_CODING_CORE_TOOL_NAMES) {
    assert.ok(filteredCodingNames.has(core), `missing core tool ${core}`);
  }
  assert.ok(filteredCodingNames.has("agents.run"));
  for (const blocked of [
    "documents.create",
    "documents.edit",
    "documents.read",
    "browser.open",
    "browser.read_page",
    "browser.screenshot",
    "mail.search",
    "calendar.list_all_events",
    "weather.forecast",
    "media.generate_image",
    "workspace.search",
    "web.search",
    "web.fetch",
    "project.list_linked",
    "memory_search",
    "memory_save",
    "decision_record",
    "mcp.remote.query",
  ]) {
    assert.equal(
      filteredCodingNames.has(blocked),
      false,
      `Expected ${blocked} to be excluded in active coding session`,
    );
  }

  // End-to-end check across Playwright E2E prompt, Round 1 -> Round 2 confidential
  // escalation stability, and explicit live-browser prompt.
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-noncoding-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-noncoding-repo-"));
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name: "slim-e2e-sample", private: true }),
    "utf8",
  );
  writeFileSync(
    join(repoDir, "src", "index.ts"),
    "export const flag = true;\n",
    "utf8",
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-q",
    "-m",
    "init",
  );

  interface CapturedRequest {
    readonly messagesJson: string;
    readonly toolNames: readonly string[];
  }
  const captured: CapturedRequest[] = [];
  let doCodeReadOnFirstCall = true;
  const runtime = await FounderDesktopRuntime.create(
    userDataDir,
    session,
    undefined,
    1,
    "project_slim_e2e",
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly messages?: unknown;
              readonly model?: string;
              readonly tools?: readonly {
                readonly function?: { readonly name?: string };
              }[];
            };
            captured.push({
              messagesJson: JSON.stringify(body.messages ?? []),
              toolNames: (body.tools ?? []).map((entry) =>
                (entry.function?.name ?? "").replace("__", "."),
              ),
            });
            if (doCodeReadOnFirstCall) {
              doCodeReadOnFirstCall = false;
              return toolCallSseReply(body.model ?? "gpt-6.2-sol", {
                argumentsJson: JSON.stringify({ path: "src/index.ts" }),
                id: "call_read_stable_1",
                name: "code__read",
              });
            }
            return textSseReply(body.model ?? "gpt-6.2-sol", "All checked.");
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
      grantedProjectRoot: repoDir,
    },
  );

  try {
    await runtime.configureProvider("openai", "sk-test-openai-slim-e2e-123456");
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    const ws = await runtime.openCodeFolder(repoDir);

    // 1. Active coding prompt mentioning Playwright E2E tests and screenshots
    for await (const event of runtime.streamChat(
      {
        chatMode: "auto",
        codeWorkspaceId: ws.id,
        conversationId: "conv_playwright_coding",
        prompt:
          "Fix src/index.ts and add Playwright E2E tests and screenshots for the login page.",
        routeId: "openai",
      },
      async () => [],
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
      },
    )) {
      void event;
    }

    assert.ok(
      captured.length >= 2,
      `Expected at least Round 1 + Round 2 after code.read, got ${captured.length}`,
    );
    const round1 = captured[0]!;
    const round2 = captured[1]!;

    // Round 1 must NOT include non-coding bloat or browser promo
    for (const forbiddenPrefix of [
      "documents.",
      "browser.",
      "mail.",
      "calendar.",
      "weather.",
      "media.",
      "workspace.",
      "web.",
      "project.",
      "memory_",
    ]) {
      assert.equal(
        round1.toolNames.some((name) => name.startsWith(forbiddenPrefix)),
        false,
        `Unexpected ${forbiddenPrefix}* tool offered in active coding session: ${round1.toolNames.join(", ")}`,
      );
    }
    assert.equal(round1.toolNames.includes("decision_record"), false);
    assert.equal(round1.toolNames.includes("agent.spawn_parallel"), false);
    assert.equal(
      round1.messagesJson.includes("browser.open"),
      false,
      "System prompt must not advertise browser.open when browser.* tools are not offered",
    );

    // Round 1 -> Round 2 confidential escalation must NOT mutate/drop tools
    assert.deepEqual(
      round2.toolNames,
      round1.toolNames,
      "Round 2 confidential escalation must preserve exact Round 1 tool list for prefix cache stability",
    );

    // 2. Explicit interactive live-browser prompt DOES unlock browser.*
    const idxBefore = captured.length;
    for await (const event of runtime.streamChat(
      {
        chatMode: "build",
        codeWorkspaceId: ws.id,
        conversationId: "conv_explicit_browser",
        prompt: "Open http://localhost:3000 in browser and inspect the page.",
        routeId: "openai",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
      },
    )) {
      void event;
    }
    const explicitBrowserReq = captured[idxBefore]!;
    assert.ok(
      explicitBrowserReq.toolNames.includes("browser.open"),
      `Expected browser.open for explicit live-browser prompt, got: ${explicitBrowserReq.toolNames.join(", ")}`,
    );
    assert.ok(explicitBrowserReq.toolNames.includes("browser.read_page"));
    assert.ok(explicitBrowserReq.toolNames.includes("browser.screenshot"));
    assert.ok(explicitBrowserReq.messagesJson.includes("browser.open"));

    // Same running desktop and selected project, different conversation.
    // Verify what actually reaches the provider after a phone sends no folder.
    for (const [index, prompt] of [
      "Compare two lightweight laptops for photo editing",
      "Explain why a loaf collapses after proving",
      "Look into activities we can do with the kids there",
      "Résume les principales conclusions de cette étude.",
    ].entries()) {
      const before = captured.length;
      for await (const event of runtime.streamChat(
        {
          chatMode: "ask",
          codeWorkspaceId: null,
          conversationId: `conv_new_ordinary_${index}`,
          prompt,
          routeId: "openai",
        },
        undefined,
        { approveWrite: async () => ({ alwaysAllow: false, approved: false }) },
      )) {
        void event;
      }
      const request = captured
        .slice(before)
        .find(
          (entry) =>
            entry.messagesJson.includes(prompt) && entry.toolNames.length > 0,
        );
      assert.ok(request, prompt);
      assert.equal(request.toolNames.includes("agents.run"), false, prompt);
      assert.equal(request.toolNames.includes("code.run"), false, prompt);
      assert.equal(request.messagesJson.includes(repoDir), false, prompt);
      assert.equal(
        request.messagesJson.includes("Fix src/index.ts"),
        false,
        prompt,
      );
      assert.match(
        request.messagesJson,
        /Base the answer on the actual question/u,
      );
    }
  } finally {
    runtime.close();
    rmSync(userDataDir, { force: true, recursive: true });
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("rtChatLoopLimits lifts maxEstimatedCostUsdCents to coding default when codingActive is true while preserving general-chat caps", async () => {
  const makeCtx = (savedCostCents: number) =>
    ({
      state: {
        founderState: {
          loadChatLimitsPreference: () => ({
            maxEstimatedCostUsdCents: savedCostCents,
            maxModelRounds: 20,
            maxToolCalls: 40,
            maxToolCallsPerRound: 6,
          }),
        },
      },
    }) as unknown as FounderRuntimeContext;

  const generalLimits = await rtChatLoopLimits(makeCtx(50), false);
  assert.equal(generalLimits.maxEstimatedCostUsdCents, 50);

  const codingLimits = await rtChatLoopLimits(makeCtx(50), true);
  assert.equal(
    codingLimits.maxEstimatedCostUsdCents,
    CODING_CHAT_LOOP_LIMITS_V1.maxEstimatedCostUsdCents,
  );
  assert.equal(
    codingLimits.maxToolCalls,
    CODING_CHAT_LOOP_LIMITS_V1.maxToolCalls,
  );
  assert.equal(
    codingLimits.maxModelRounds,
    CODING_CHAT_LOOP_LIMITS_V1.maxModelRounds,
  );

  const higherCap = CODING_CHAT_LOOP_LIMITS_V1.maxEstimatedCostUsdCents + 500;
  const higherCodingLimits = await rtChatLoopLimits(makeCtx(higherCap), true);
  assert.equal(higherCodingLimits.maxEstimatedCostUsdCents, higherCap);
});

test("resolveModelRoute memoises unchanged round 2+ calls while re-resolving on F01 classification escalation, and defers route cooldown on transient blips", async () => {
  // Pure unit checks for hard vs transient route error classification and memo key
  assert.equal(
    isHardRouteFailureError(
      Object.assign(new Error("Unauthorized"), { status: 401 }),
    ),
    true,
  );
  assert.equal(
    isHardRouteFailureError(
      Object.assign(new Error("Payment required"), { status: 402 }),
    ),
    true,
  );
  assert.equal(
    isHardRouteFailureError(
      Object.assign(new Error("Forbidden"), { status: 403 }),
    ),
    true,
  );
  assert.equal(
    isHardRouteFailureError(new Error("invalid_model: unknown model foo")),
    true,
  );
  assert.equal(
    isHardRouteFailureError(
      Object.assign(new Error("503 Service Unavailable"), { status: 503 }),
    ),
    false,
  );
  assert.equal(
    isHardRouteFailureError(
      Object.assign(new Error("429 Too Many Requests"), { status: 429 }),
    ),
    false,
  );
  assert.equal(
    isHardRouteFailureError(new Error("fetch failed ECONNRESET")),
    false,
  );
  assert.equal(
    isHardRouteFailureError(new Error("Provider request timed out.")),
    false,
  );

  const keyInternal = buildRouteResolutionMemoKey(
    {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
      vision: false,
    },
    { excludedRoutes: [] },
  );
  const keyConfidential = buildRouteResolutionMemoKey(
    {
      dataClassifications: ["internal", "confidential"],
      effectiveDataClassification: "confidential",
      toolCalling: true,
      vision: false,
    },
    { excludedRoutes: [] },
  );
  const keyVision = buildRouteResolutionMemoKey(
    {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
      vision: true,
    },
    { excludedRoutes: [] },
  );
  const keyExcluded = buildRouteResolutionMemoKey(
    {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
      vision: false,
    },
    { excludedRoutes: [{ model: "deepseek-flash", provider: "DeepSeek" }] },
  );
  assert.notEqual(keyInternal, keyConfidential);
  assert.notEqual(keyInternal, keyVision);
  assert.notEqual(keyInternal, keyExcluded);

  // End-to-end test:
  // 1) Multi-round coding turn (Round 1 internal -> code.read escalates Round 2 to confidential ->
  //    Round 3 stays confidential unchanged) reuses cached route on Round 3 without re-probing!
  // 2) Round 2 hits a single transient 503 -> retry succeeds -> route is NOT placed in cooldown.
  // 3) F01 fail-closed: when confidential cloud is disabled, Round 1 (internal) succeeds ->
  //    code.read escalates Round 2 to confidential -> re-resolves fresh and blocks cloud dispatch!
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-memo-route-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-memo-route-repo-"));
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
  writeFileSync(join(repoDir, "src", "b.ts"), "export const b = 2;\n", "utf8");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-q",
    "-m",
    "init",
  );

  let providerLoadCount = 0;
  let modelCallCount = 0;
  let injectTransient503Once = true;
  let loadsAfterRound1 = 0;
  let loadsAfterRound2 = 0;
  let loadsAtRound3 = 0;

  const runtime = await FounderDesktopRuntime.create(
    userDataDir,
    session,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            modelCallCount += 1;
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly model?: string;
            };
            const model = body.model ?? "gpt-6.2-sol";
            if (modelCallCount === 1) {
              loadsAfterRound1 = providerLoadCount;
              return toolCallSseReply(model, {
                argumentsJson: JSON.stringify({ path: "src/a.ts" }),
                id: "call_memo_read_1",
                name: "code__read",
              });
            }
            if (modelCallCount === 2 && injectTransient503Once) {
              injectTransient503Once = false;
              return new Response(
                JSON.stringify({
                  error: { message: "503 Service Unavailable" },
                }),
                {
                  headers: { "content-type": "application/json" },
                  status: 503,
                },
              );
            }
            if (modelCallCount === 3) {
              loadsAfterRound2 = providerLoadCount;
              return toolCallSseReply(model, {
                argumentsJson: JSON.stringify({ path: "src/b.ts" }),
                id: "call_memo_read_2",
                name: "code__read",
              });
            }
            if (modelCallCount === 4) {
              loadsAtRound3 = providerLoadCount;
              return textSseReply(model, "Read both files.");
            }
            // Second turn (Auto route) verifies transient 503 did NOT bench openai
            if (modelCallCount === 5) {
              return textSseReply(model, "Still healthy on OpenAI.");
            }
            // Third conversation (F01 fail-closed test): Round 1 triggers code.read
            if (modelCallCount === 6) {
              return toolCallSseReply(model, {
                argumentsJson: JSON.stringify({ path: "src/a.ts" }),
                id: "call_f01_read_1",
                name: "code__read",
              });
            }
            return textSseReply(
              model,
              "Should never reach cloud on confidential.",
            );
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
      grantedProjectRoot: repoDir,
    },
  );

  try {
    await runtime.configureProvider("openai", "sk-test-openai-memo-1234567890");
    await runtime.configureProvider("deepseek", "sk-test-deepseek-memo-123456");
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    await runtime.setRouteTable({
      coding: { model: "gpt-6.2-sol", providerId: "openai" },
    });
    runtime.setAutomaticMemoryPreference("off");
    const ws = await runtime.openCodeFolder(repoDir);

    const origGetConfidential =
      runtime.getConfidentialCloudProviders.bind(runtime);
    runtime.getConfidentialCloudProviders = () => {
      providerLoadCount += 1;
      return origGetConfidential();
    };

    let completed = false;
    for await (const event of runtime.streamChat(
      {
        chatMode: "build",
        codeWorkspaceId: ws.id,
        conversationId: "conv_memo_and_retry",
        prompt: "Read src/a.ts and src/b.ts and summarize them.",
        routeId: "openai",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
      },
    )) {
      if (event.type === "chat.completed") completed = true;
    }

    assert.equal(completed, true);
    assert.equal(
      modelCallCount,
      4,
      "Expected Round 1, transient 503, Round 2 retry, Round 3 final",
    );
    // Round 1 -> Round 2 escalated internal -> confidential, so re-resolved fresh
    assert.ok(
      loadsAfterRound2 > loadsAfterRound1,
      `Expected classification escalation (internal -> confidential) to re-resolve fresh (${loadsAfterRound1} -> ${loadsAfterRound2})`,
    );
    // Round 2 -> Round 3 stayed confidential with same excludedRoutes/vision -> ZERO extra provider loads!
    assert.equal(
      loadsAtRound3,
      loadsAfterRound2,
      "Expected unchanged Round 3 route resolution to reuse cached route without re-running rtLoadProvidersForRun",
    );

    // Transient 503 that recovered on retry must NOT have benched openai for the next Auto turn
    let nextTurnProvider: string | undefined;
    for await (const event of runtime.streamChat(
      {
        chatMode: "build",
        codeWorkspaceId: ws.id,
        conversationId: "conv_after_transient_503",
        prompt: "Review src/a.ts briefly.",
        routeId: "auto",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
      },
    )) {
      if (event.type === "chat.routed") {
        nextTurnProvider = event.route?.profileId;
      }
    }
    assert.equal(
      nextTurnProvider,
      "openai",
      "Single transient 503 blip that recovered on retry must not bench openai in cooldown",
    );

    // F01 fail-closed verification: revoke confidential cloud, start a new turn.
    // Round 1 (internal) runs code.read -> Round 2 escalates to confidential -> MUST re-resolve & fail closed!
    await runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "openai",
    });
    let f01Error: unknown;
    try {
      for await (const event of runtime.streamChat(
        {
          chatMode: "build",
          codeWorkspaceId: ws.id,
          conversationId: "conv_memo_f01_fail_closed",
          prompt: "Read src/a.ts.",
          routeId: "openai",
        },
        undefined,
        {
          approveWrite: async () => ({ alwaysAllow: false, approved: true }),
        },
      )) {
        void event;
      }
    } catch (error) {
      f01Error = error;
    }
    assert.ok(
      f01Error instanceof Error,
      "F01 classification escalation must re-resolve and block unapproved confidential cloud dispatch",
    );
    assert.match(f01Error.message, /confidential/iu);
    assert.equal(
      modelCallCount,
      6,
      "Cloud provider must NEVER be called on Round 2 after confidential escalation when unapproved",
    );
  } finally {
    runtime.close();
    rmSync(userDataDir, { force: true, recursive: true });
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("getRepoMapPromptBlock caches by canonical root and git HEAD/index and invalidates on git commit", async () => {
  clearRepoMapPromptCache();
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-repomap-cache-"));
  try {
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "src", "alpha.ts"),
      "export function alphaInit() { return 1; }\n",
      "utf8",
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "add",
      ".",
    );
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-q",
      "-m",
      "init",
    );

    const first = await getRepoMapPromptBlock(repoDir);
    assert.match(first, /alphaInit/u);

    // Unstaged file edit inside TTL with unchanged git HEAD/index hits the cache
    writeFileSync(
      join(repoDir, "src", "beta.ts"),
      "export function betaAdded() { return 2; }\n",
      "utf8",
    );
    const cached = await getRepoMapPromptBlock(repoDir);
    assert.equal(
      cached,
      first,
      "Expected cached repo map block within TTL when git HEAD/index is unchanged",
    );

    // Committing updates git HEAD/index and invalidates the cache immediately
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "add",
      ".",
    );
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-q",
      "-m",
      "add beta",
    );
    const refreshed = await getRepoMapPromptBlock(repoDir);
    assert.match(refreshed, /betaAdded/u);
    assert.notEqual(refreshed, first);
  } finally {
    clearRepoMapPromptCache();
    rmSync(repoDir, { force: true, recursive: true });
  }
});
