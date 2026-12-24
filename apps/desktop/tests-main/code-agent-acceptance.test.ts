import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ChatLoopRunStoreV1, DesktopChatRuntime } from "@teyrin/chat-runtime";
import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import { composeChatToolRegistry } from "../src/main/chat-tools.js";
import { WslCodeSandbox } from "../src/main/code-sandbox.js";
import { codeTools } from "../src/main/code-tools.js";
import {
  CodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import type {
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "../src/main/connector-tools.js";
import type { HostGit } from "../src/main/host-git.js";

/*
 * M8 acceptance: through the real loop and the real WSL sandbox, the agent
 * clones a small repository, runs its failing test, fixes the code, runs the
 * tests green, shows the diff, commits on a branch and pushes it (approved).
 * The GitHub side is a local bare repository standing in for github.com, so
 * the test needs no network; everything else is the real path.
 */

const NOW = "2026-10-22T12:00:00.000Z";
const scope = {
  tenantId: "tenant_m8",
  userId: "user_m8",
  workspaceId: "workspace_m8",
};
const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: NOW,
  capabilities: ["chat.stream"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_m8",
  expiresAt: "2099-10-22T12:00:00.000Z",
  processInstanceId: "process_m8",
  scope,
  sessionId: "session_m8",
  transport: "electron-ipc",
};

function sandboxAvailable(): boolean {
  if (process.platform !== "win32") return false;
  const probe = spawnSync(
    "wsl.exe",
    ["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/bin/true"],
    { timeout: 60_000, windowsHide: true },
  );
  const git = spawnSync("git", ["--version"], { windowsHide: true });
  return probe.status === 0 && git.status === 0;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "owner@example.com",
      GIT_AUTHOR_NAME: "Owner",
      GIT_COMMITTER_EMAIL: "owner@example.com",
      GIT_COMMITTER_NAME: "Owner",
    },
    windowsHide: true,
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function completed(
  request: ModelRequest,
  content: unknown[],
  finish: string,
): ModelEvent[] {
  return [
    {
      model: request.model,
      occurredAt: NOW,
      provider: "stub",
      requestId: request.id,
      type: "response.started",
    },
    ...(finish === "stop"
      ? [
          {
            delta: content[0] as { text: string; type: "text" },
            index: 0,
            requestId: request.id,
            type: "response.delta" as const,
          },
        ]
      : []),
    {
      content,
      finishReason: finish,
      model: request.model,
      occurredAt: NOW,
      provider: "stub",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 10, promptTokens: 50, totalTokens: 60 },
    } as ModelEvent,
  ];
}

test("the agent clones a repository, fixes a failing test, runs it green, shows the diff and pushes", async (context) => {
  if (!sandboxAvailable()) {
    context.skip("the Teyrin WSL sandbox or git is not installed");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "teyrin-m8-"));
  // The "GitHub" repository: a calculator whose add is wrong.
  const origin = join(directory, "origin");
  mkdirSync(join(origin, "tests"), { recursive: true });
  writeFileSync(join(origin, "calc.py"), "def add(a, b):\n    return a - b\n");
  writeFileSync(join(origin, "tests", "__init__.py"), "");
  writeFileSync(
    join(origin, "tests", "test_calc.py"),
    "import unittest\n\nfrom calc import add\n\n\nclass AddTest(unittest.TestCase):\n    def test_adds(self):\n        self.assertEqual(add(2, 3), 5)\n",
  );
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "Calculator");
  const remote = join(directory, "remote.git");
  git(directory, "clone", "-q", "--bare", origin, remote);

  const pushes: { branch: string; token?: string }[] = [];
  const hostGit: Pick<HostGit, "cloneBare" | "pushBundle"> = {
    async cloneBare(target) {
      assert.equal(target.github, "owner/calculator");
      const scratch = mkdtempSync(join(directory, "clone-"));
      git(
        scratch,
        "clone",
        "-q",
        "--bare",
        "--depth",
        "50",
        `file:///${remote.replace(/\\/gu, "/")}`,
        "repo.git",
      );
      return {
        dispose: async () => rmSync(scratch, { force: true, recursive: true }),
        path: join(scratch, "repo.git"),
      };
    },
    async pushBundle(input) {
      // What main does after its fetch of the basis: take the branch from
      // the bundle into the remote.
      const bundle = join(directory, `push-${pushes.length}.bundle`);
      writeFileSync(bundle, input.bundle);
      git(
        remote,
        "fetch",
        "-q",
        bundle,
        `refs/heads/${input.branch}:refs/heads/${input.branch}`,
      );
      pushes.push({
        branch: input.branch,
        ...(input.token ? { token: input.token } : {}),
      });
      return `To ${input.remote.url}\n*\trefs/heads/${input.branch}:refs/heads/${input.branch}\t[new branch]\nDone`;
    },
  };

  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "m8-key" }),
    },
    profileId: "founder-alpha",
  });
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    new WslCodeSandbox(),
    { load: () => saved, save: (next) => (saved = next) },
    hostGit,
  );
  const approvals: ToolWriteRequestV1[] = [];
  const gate: ToolWriteGateV1 = {
    async run(request, execute) {
      approvals.push(request);
      return { status: "done", ...(await execute()) };
    },
  };
  const changed: string[] = [];
  try {
    const taskEvents = new TransactionalTaskEventStoreV2(store);
    const runStore = new ChatLoopRunStoreV1(store);
    const requests: ModelRequest[] = [];
    let workspaceId = "";
    const call = (name: string, args: Record<string, unknown>) => [
      {
        argumentsJson: JSON.stringify(args),
        id: `call_${requests.length}`,
        name,
        type: "tool_call",
      },
    ];
    const lastResult = (request: ModelRequest) => {
      const toolMsg = [...request.messages]
        .reverse()
        .find((message) => message.role === "tool");
      return JSON.stringify(toolMsg ?? request.messages.at(-1));
    };
    const script: ((request: ModelRequest) => unknown[] | string)[] = [
      () =>
        call("code.clone", {
          repository: "https://github.com/owner/calculator",
        }),
      (request) => {
        workspaceId =
          /workspace (ws_[a-f0-9]{12})/u.exec(lastResult(request))?.[1] ?? "";
        assert.ok(workspaceId, "the clone named its workspace");
        return call("code.test", { project: workspaceId });
      },
      (request) => {
        assert.match(lastResult(request), /The tests failed/u);
        assert.match(lastResult(request), /AssertionError: -1 != 5/u);
        return call("code.read", { path: "calc.py", project: workspaceId });
      },
      (request) => {
        assert.match(lastResult(request), /return a - b/u);
        return call("code.edit", {
          patch:
            "--- a/calc.py\n+++ b/calc.py\n@@ -1,2 +1,2 @@\n def add(a, b):\n-    return a - b\n+    return a + b\n",
          summary: "Fix add",
          project: workspaceId,
        });
      },
      () => call("code.test", { project: workspaceId }),
      (request) => {
        assert.match(lastResult(request), /The tests passed/u);
        return call("git.diff", { project: workspaceId });
      },
      (request) => {
        assert.match(lastResult(request), /- {4}return a - b/u);
        assert.match(lastResult(request), /\+ {4}return a \+ b/u);
        return call("git.commit", {
          branch: "fix-add",
          message: "Fix add",
          project: workspaceId,
        });
      },
      () => call("git.push", { branch: "fix-add", project: workspaceId }),
      (request) => {
        assert.match(lastResult(request), /Pushed fix-add/u);
        return "Fixed add, the tests pass, and fix-add is pushed.";
      },
    ];
    const syntheticGitHubCredential = [
      "ghu",
      "testtoken",
      "never",
      "shown",
    ].join("_");
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: {
        configuration: { parallelToolCalls: false },
        enabled: true,
        limits: runStore.limits,
        monotonicNowMs: () => Date.now(),
        registry: composeChatToolRegistry(
          codeTools({
            gate,
            github: {
              createPullRequest: async () => ({
                number: 1,
                webUrl: "https://github.com/owner/calculator/pull/1",
              }),
              withToken: (operation) => operation(syntheticGitHubCredential),
            },
            maxResultBytes: 24_000,
            onChange: (id) => changed.push(id),
            workspaces,
          }),
        ),
        runStore,
      },
      founderState: new FounderStateRepository(store, scope),
      now: () => new Date(NOW),
      providerFabric: {
        async *stream(request) {
          requests.push(request);
          const step = script[requests.length - 1];
          assert.ok(step, "the loop asked for more rounds than scripted");
          const next = step(request);
          yield* typeof next === "string"
            ? completed(request, [{ text: next, type: "text" }], "stop")
            : completed(request, next, "tool_call");
        },
      },
      resolveModelRoute: () => ({
        identityDigest: "e".repeat(64),
        model: "stub-model",
        profileId: "stub-profile",
        provider: "stub",
        reason: "Stub route.",
      }),
      taskEvents,
    });
    const prompt =
      "Clone owner/calculator, fix the failing test and push a branch";
    const taskId = `task_${createHash("sha256").update(prompt).digest("hex").slice(0, 12)}`;
    let answer = "";
    for await (const event of runtime.stream({
      idempotencyKey: taskId,
      inputClassification: "internal",
      request: {
        contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
        conversationId: "conversation_m8",
        modelRoute: "stub-model",
        prompt,
      },
      session,
      taskId,
    })) {
      if (event.type === "chat.delta") answer += event.content;
    }
    assert.equal(requests.length, script.length, "every scripted round ran");
    assert.match(answer, /fix-add is pushed/u);

    // Only the clone and the push asked the person.
    assert.deepEqual(
      approvals.map((request) => request.toolName),
      ["code.clone", "git.push"],
    );
    const push = approvals[1]!;
    assert.equal(push.destination, "GitHub · owner/calculator");
    assert.match(
      push.fields.find((field) => field.label === "Commits")?.value ?? "",
      /Fix add/u,
    );
    // The branch reached the remote with the fix, and only main had the token.
    assert.deepEqual(pushes, [
      { branch: "fix-add", token: syntheticGitHubCredential },
    ]);
    assert.match(git(remote, "show", "fix-add:calc.py"), /return a \+ b/u);
    assert.doesNotMatch(JSON.stringify(requests), /ghu_testtoken/u);

    // The diff panel's view, its steps, and Undo.
    const workspace = workspaces.get(workspaceId);
    assert.ok(workspace.checkpoints.some((entry) => entry.label === "Fix add"));
    assert.ok(changed.includes(workspaceId), "the Code screen was told");
    await workspaces.undoTo(workspaceId, workspace.baseCommit);
    assert.match(
      await workspaces.read(workspaceId, "calc.py"),
      /return a - b/u,
    );
    assert.equal((await workspaces.diff(workspaceId)).trim(), "");
  } finally {
    if (workspaces.list().length) {
      for (const entry of workspaces.list()) await workspaces.remove(entry.id);
    }
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
