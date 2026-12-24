import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "../src/main/connector-tools.js";
import { NON_GIT_BASE_COMMIT } from "../src/main/code-host-workspace.js";
import type { SandboxResultV1 } from "../src/main/code-sandbox.js";
import { CodeTerminalManager } from "../src/main/code-terminal.js";
import { codeTools, commandPlaceNote } from "../src/main/code-tools.js";
import {
  CodeWorkspaces,
  parseCodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import {
  buildHostCommandEnv,
  createHostCommandRunner,
  resolveHostShell,
  type HostCommandRunnerV1,
} from "../src/main/host-command-runner.js";
import {
  HOST_RUN_UNSCOPED_KEY,
  canAlwaysAllowRuleKey,
  resolveApprovalRuleKey,
} from "../src/main/tool-approval.js";

const quotedNode = `"${process.execPath}"`;

function folderWorkspace(hostPath: string): CodeWorkspaceV1 {
  return {
    baseCommit: NON_GIT_BASE_COMMIT,
    checkpoints: [],
    createdAt: "2026-12-03T08:00:00.000Z",
    id: "ws_00000000beef",
    isGitRepo: false,
    mode: "direct",
    name: "tracker",
    source: { hostPath, kind: "folder", label: "tracker" },
  };
}

function setup(
  hostPath: string,
  decision: "approve" | "decline" = "approve",
  extra: readonly CodeWorkspaceV1[] = [],
) {
  const sandboxRuns: string[] = [];
  const hostRuns: { command: string; folder: string }[] = [];
  const hostSpawns: { command: string; folder: string; killed: boolean }[] = [];
  const approvals: ToolWriteRequestV1[] = [];
  let saved: readonly CodeWorkspaceV1[] = [folderWorkspace(hostPath), ...extra];
  const sandbox = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_id: string, script: string): Promise<SandboxResultV1> {
      sandboxRuns.push(script.trim());
      return {
        exitCode: 0,
        output: "sandbox\n",
        timedOut: false,
        truncated: false,
      };
    },
    async spawnCommand(_id: string, script: string) {
      sandboxRuns.push(`spawn:${script.trim()}`);
      return {
        kill: () => undefined,
        onData: () => () => undefined,
        onExit: () => () => undefined,
        write: () => undefined,
      };
    },
    workspacePath: (id: string) => `/home/teyrin-code/workspaces/${id}`,
  };
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("no clone in this test");
      },
      pushBundle: async () => "pushed",
    } as never,
  );
  const fakeHost: HostCommandRunnerV1 = {
    shell: {
      args: (command) => ["-c", command],
      file: "/bin/zsh",
      label: "zsh",
    },
    async run(folder, command) {
      hostRuns.push({ command, folder });
      return {
        exitCode: 0,
        output: "4 tests passed\n",
        timedOut: false,
        truncated: false,
      };
    },
    spawn(folder, command) {
      const entry = { command, folder, killed: false };
      hostSpawns.push(entry);
      return {
        kill: () => {
          entry.killed = true;
        },
        onData: () => () => undefined,
        onExit: () => () => undefined,
        write: () => undefined,
      };
    },
  };
  workspaces.useHostCommandRunner(fakeHost);
  const gate: ToolWriteGateV1 = {
    async run(request, execute) {
      approvals.push(request);
      if (decision === "decline") return { status: "declined" };
      return { status: "done", ...(await execute()) };
    },
  };
  const terminal = new CodeTerminalManager(sandbox);
  const tools = codeTools({
    gate,
    maxResultBytes: 16_000,
    terminal,
    workspaces,
  });
  const tool = (name: string) => {
    const found = tools.find((entry) => entry.name === name);
    assert.ok(found, name);
    return found;
  };
  return {
    approvals,
    hostRuns,
    hostSpawns,
    sandboxRuns,
    terminal,
    tool,
    workspaces,
  };
}

test("a direct folder defaults to running on this computer and can switch to the sandbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-exec-"));
  try {
    const { approvals, hostRuns, sandboxRuns, tool, workspaces } = setup(dir);
    assert.equal(workspaces.executionTarget("ws_00000000beef"), "host");
    const ran = await tool("code.run").execute(
      { command: "npm test" },
      undefined,
      { toolCallId: "c1" },
    );
    assert.equal(ran.status, "success");
    assert.match(ran.content, /^Ran on this computer in zsh/u);
    assert.deepEqual(hostRuns, [{ command: "npm test", folder: dir }]);
    assert.equal(sandboxRuns.length, 0, "host mode never touches the sandbox");
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.kind, "code.host_run");
    assert.equal(approvals[0]!.question, "Run this command on this computer?");
    assert.ok(approvals[0]!.fields.some((field) => field.value === "npm test"));

    // code.test and code.network_run go through the same card.
    await tool("code.test").execute({ command: "npm test" }, undefined, {
      toolCallId: "c2",
    });
    await tool("code.network_run").execute({ command: "npm ci" }, undefined, {
      toolCallId: "c3",
    });
    assert.equal(approvals.length, 3);
    assert.ok(approvals.every((request) => request.kind === "code.host_run"));
    assert.equal(hostRuns.length, 3);

    // The owner can switch any direct folder to the offline sandbox at any time.
    workspaces.setExecutionTarget("ws_00000000beef", "sandbox");
    assert.equal(workspaces.list()[0]!.execution, "sandbox");
    assert.equal(workspaces.executionTarget("ws_00000000beef"), "sandbox");
    await tool("code.run").execute({ command: "ls" }, undefined, {
      toolCallId: "c4",
    });
    assert.equal(sandboxRuns.length, 1);
    assert.equal(hostRuns.length, 3);
    assert.equal(approvals.length, 3, "offline sandbox commands need no card");

    // Switching back restores host execution.
    workspaces.setExecutionTarget("ws_00000000beef", "host");
    assert.equal(workspaces.list()[0]!.execution, "host");
    assert.equal(workspaces.executionTarget("ws_00000000beef"), "host");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("background processes in a host folder start on this computer after approval and stop with Stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-proc-"));
  try {
    const { approvals, hostSpawns, sandboxRuns, terminal, tool, workspaces } =
      setup(dir);
    workspaces.setExecutionTarget("ws_00000000beef", "host");
    const started = await tool("code.process_start").execute(
      { command: "npm run dev", label: "dev server" },
      undefined,
      { toolCallId: "p1" },
    );
    assert.match(started.content, /^Started on this computer in zsh/u);
    assert.deepEqual(
      hostSpawns.map(({ command, folder }) => ({ command, folder })),
      [{ command: "npm run dev", folder: dir }],
    );
    assert.equal(sandboxRuns.length, 0);
    assert.equal(
      approvals[0]!.question,
      "Start this background process on this computer?",
    );
    const [proc] = terminal.listProcesses("ws_00000000beef");
    assert.ok(proc);
    terminal.stopProcess(proc.id);
    assert.equal(hostSpawns[0]!.killed, true);
    terminal.disposeAll();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("the Build note tells any model that commands run on this computer", () => {
  const note = commandPlaceNote("C:\\Users\\owner\\tracker");
  assert.match(note, /owner's computer, in C:\\Users\\owner\\tracker/u);
  assert.match(note, /owner approves them/u);
});

test("a declined host command never runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-decline-"));
  try {
    const { hostRuns, tool, workspaces } = setup(dir, "decline");
    workspaces.setExecutionTarget("ws_00000000beef", "host");
    const result = await tool("code.run").execute(
      { command: "rm -rf build" },
      undefined,
      { toolCallId: "c1" },
    );
    assert.equal(hostRuns.length, 0);
    assert.doesNotMatch(result.content, /Ran on this computer/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("only folders opened in place can run on this computer, and the choice persists", () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-persist-"));
  try {
    const { workspaces } = setup(dir);
    const updated = workspaces.setExecutionTarget("ws_00000000beef", "host");
    const [reloaded] = parseCodeWorkspaces([
      JSON.parse(JSON.stringify(updated)) as Record<string, unknown>,
    ]);
    assert.equal(reloaded?.execution, "host");
    const sandboxed = workspaces.setExecutionTarget(
      "ws_00000000beef",
      "sandbox",
    );
    const [reloadedSandbox] = parseCodeWorkspaces([
      JSON.parse(JSON.stringify(sandboxed)) as Record<string, unknown>,
    ]);
    assert.equal(reloadedSandbox?.execution, "sandbox");
    const [junk] = parseCodeWorkspaces([
      {
        ...(JSON.parse(JSON.stringify(updated)) as Record<string, unknown>),
        execution: "root",
      },
    ]);
    assert.equal(junk?.execution, "sandbox");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }

  let saved: readonly CodeWorkspaceV1[] = [
    {
      baseCommit: "a".repeat(40),
      checkpoints: [],
      createdAt: "2026-12-03T08:00:00.000Z",
      id: "ws_22222222beef",
      name: "owner/demo",
      source: { kind: "clone", url: "https://github.com/owner/demo.git" },
    },
  ];
  const clones = new CodeWorkspaces(
    {
      importFolder: async () => undefined,
      removeWorkspace: async () => undefined,
      run: async () => ({
        exitCode: 0,
        output: "",
        timedOut: false,
        truncated: false,
      }),
      workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
    },
    { load: () => saved, save: (next) => (saved = next) },
    {} as never,
  );
  assert.throws(
    () => clones.setExecutionTarget("ws_22222222beef", "host"),
    /opened in place/u,
  );
});

test("always-allow for host commands is kept per folder", () => {
  const request = (workspace: string): ToolWriteRequestV1 => ({
    destination: "This computer",
    fields: [],
    kind: "code.host_run",
    payload: { command: "npm test", workspace },
    question: "Run this command on this computer?",
    toolCallId: "c1",
    toolName: "code.host_run",
  });
  assert.equal(
    resolveApprovalRuleKey(request("ws_00000000beef")),
    "code.host_run:ws_00000000beef",
  );
  assert.notEqual(
    resolveApprovalRuleKey(request("ws_00000000beef")),
    resolveApprovalRuleKey(request("ws_11111111beef")),
  );
  // An unidentified folder fails closed: no standing permission can cover it.
  assert.equal(
    resolveApprovalRuleKey(request("../../evil")),
    HOST_RUN_UNSCOPED_KEY,
  );
  assert.equal(resolveApprovalRuleKey(request("")), HOST_RUN_UNSCOPED_KEY);
  assert.equal(canAlwaysAllowRuleKey(HOST_RUN_UNSCOPED_KEY), false);
  assert.equal(canAlwaysAllowRuleKey("code.host_run:ws_00000000beef"), true);
});

test("host commands get the owner's environment without credentials", () => {
  const env = buildHostCommandEnv({
    ANTHROPIC_API_KEY: "sk-ant",
    AWS_SECRET_ACCESS_KEY: "aws",
    ELECTRON_RUN_AS_NODE: "1",
    GITHUB_TOKEN: "ghp",
    HOME: "/Users/owner",
    NODE_OPTIONS: "--inspect",
    NPM_CONFIG_PREFIX: "/Users/owner/.npm-global",
    PATH: "/opt/homebrew/bin:/usr/bin",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    TEYRIN_SESSION: "x",
  });
  assert.equal(env["PATH"], "/opt/homebrew/bin:/usr/bin");
  assert.equal(env["HOME"], "/Users/owner");
  assert.equal(env["NPM_CONFIG_PREFIX"], "/Users/owner/.npm-global");
  assert.equal(env["SSH_AUTH_SOCK"], "/tmp/agent.sock");
  for (const gone of [
    "ANTHROPIC_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "ELECTRON_RUN_AS_NODE",
    "GITHUB_TOKEN",
    "NODE_OPTIONS",
    "TEYRIN_SESSION",
  ])
    assert.equal(env[gone], undefined, gone);
});

test("the host shell is the owner's shell on macOS and Git Bash or cmd.exe on Windows", () => {
  const mac = resolveHostShell({
    env: { SHELL: "/bin/zsh" },
    fileExists: () => true,
    platform: "darwin",
  });
  assert.equal(mac.label, "zsh");
  assert.deepEqual(mac.args("npm test"), ["-c", "npm test"]);
  assert.equal(
    resolveHostShell({
      env: { SHELL: "/tmp/evil" },
      fileExists: () => true,
      platform: "darwin",
    }).file,
    "/bin/zsh",
  );

  const gitBash = resolveHostShell({
    env: { ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" },
    fileExists: (path) => path.endsWith("bash.exe"),
    platform: "win32",
  });
  assert.equal(gitBash.label, "Git Bash");
  assert.match(gitBash.file, /Git[\\/]bin[\\/]bash\.exe$/u);

  const cmd = resolveHostShell({
    env: { SystemRoot: "C:\\Windows" },
    fileExists: () => false,
    platform: "win32",
  });
  assert.equal(cmd.label, "cmd.exe");
  assert.equal(cmd.verbatimArguments, true);
  assert.deepEqual(cmd.args("npm test && npm run build"), [
    "/d",
    "/s",
    "/c",
    '"npm test && npm run build"',
  ]);
});

test("the real host runner runs in the folder, reports exit codes, and stops on timeout or Stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-real-"));
  try {
    const runner = createHostCommandRunner();
    const ok = await runner.run(
      dir,
      `${quotedNode} -e "console.log(process.cwd())"`,
      {
        timeoutMs: 20_000,
      },
    );
    assert.equal(ok.exitCode, 0);
    assert.ok(ok.output.trim().length > 0);

    const failed = await runner.run(dir, `${quotedNode} -e "process.exit(3)"`, {
      timeoutMs: 20_000,
    });
    assert.equal(failed.exitCode, 3);

    const started = Date.now();
    const slow = await runner.run(
      dir,
      `${quotedNode} -e "setTimeout(()=>{},30000)"`,
      {
        timeoutMs: 1_000,
      },
    );
    assert.equal(slow.timedOut, true);
    assert.ok(Date.now() - started < 15_000);

    const controller = new AbortController();
    const pending = runner.run(
      dir,
      `${quotedNode} -e "setTimeout(()=>{},30000)"`,
      {
        signal: controller.signal,
        timeoutMs: 30_000,
      },
    );
    setTimeout(() => controller.abort(), 300);
    const stopped = await pending;
    assert.notEqual(stopped.exitCode, 0);
    assert.match(stopped.output, /Stopped/u);

    const capped = await runner.run(
      dir,
      `${quotedNode} -e "process.stdout.write('x'.repeat(5000))"`,
      { maxOutputBytes: 1_000, timeoutMs: 20_000 },
    );
    assert.equal(capped.truncated, true);

    const server = runner.spawn(
      dir,
      `${quotedNode} -e "console.log('ready');setTimeout(()=>{},30000)"`,
    );
    let seen = "";
    server.onData((chunk) => (seen += chunk));
    const exited = new Promise<void>((resolveExit) =>
      server.onExit(() => resolveExit()),
    );
    const deadline = Date.now() + 10_000;
    while (!seen.includes("ready") && Date.now() < deadline)
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    assert.match(seen, /ready/u);
    server.kill();
    await exited;
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a worktree inside a folder that runs on this computer shares that folder's Always allow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-worktree-"));
  try {
    const worktree = (id: string, worktreePath: string): CodeWorkspaceV1 => ({
      baseBranch: "teyrin/tracker",
      baseCommit: "a".repeat(40),
      checkpoints: [],
      createdAt: "2026-12-08T08:00:00.000Z",
      directHost: true,
      execution: "host",
      id,
      isGitRepo: true,
      mode: "worktree",
      name: "tracker",
      source: {
        branch: "teyrin/tracker",
        hostRepoPath: dir,
        kind: "worktree",
        label: "tracker",
        worktreePath,
      },
    });
    const inside = worktree(
      "ws_0000000cafe1",
      join(dir, ".teyrin-worktrees", "ws_0000000cafe1"),
    );
    const elsewhere = worktree(
      "ws_0000000cafe2",
      join(tmpdir(), "somewhere-else", "ws_0000000cafe2"),
    );
    for (const entry of [inside, elsewhere])
      if (entry.source.kind === "worktree")
        mkdirSync(entry.source.worktreePath, { recursive: true });
    const { approvals, hostRuns, tool, workspaces } = setup(dir, "approve", [
      inside,
      elsewhere,
    ]);
    workspaces.setExecutionTarget("ws_00000000beef", "host");
    assert.equal(workspaces.executionTarget(inside.id), "host");

    const ran = await tool("code.run").execute(
      { command: "npm test", project: inside.id },
      undefined,
      { toolCallId: "w1" },
    );
    assert.equal(ran.status, "success", ran.content);
    assert.equal(
      hostRuns.at(-1)?.folder,
      inside.source.kind === "worktree" ? inside.source.worktreePath : "",
    );
    assert.equal(
      resolveApprovalRuleKey(approvals.at(-1)!),
      "code.host_run:ws_00000000beef",
      "the folder's permission covers its own worktrees",
    );

    await tool("code.run").execute(
      { command: "npm test", project: elsewhere.id },
      undefined,
      { toolCallId: "w2" },
    );
    assert.equal(
      resolveApprovalRuleKey(approvals.at(-1)!),
      `code.host_run:${elsewhere.id}`,
      "a worktree outside the folder keeps its own permission",
    );

    // Once the folder goes back to the sandbox, its worktrees no longer
    // borrow its permission.
    workspaces.setExecutionTarget("ws_00000000beef", "sandbox");
    await tool("code.run").execute(
      { command: "npm test", project: inside.id },
      undefined,
      { toolCallId: "w3" },
    );
    assert.equal(
      resolveApprovalRuleKey(approvals.at(-1)!),
      `code.host_run:${inside.id}`,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
