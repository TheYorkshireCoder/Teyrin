import assert from "node:assert/strict";
import test from "node:test";

import type {
  CodeSandboxV1,
  SandboxProcessHandleV1,
} from "../src/main/code-sandbox.js";
import {
  BoundedTextBuffer,
  CodeTerminalError,
  CodeTerminalManager,
  MAX_SHELL_WRITE_BYTES,
  stripAnsi,
  type TerminalEventV1,
  type TerminalStatusEventV1,
} from "../src/main/code-terminal.js";

const WS_A = "ws_00000000000a";
const WS_B = "ws_00000000000b";
const WS_C = "ws_00000000000c";

interface FakeHandle extends SandboxProcessHandleV1 {
  readonly writes: string[];
  killed: boolean;
  emitData(chunk: string, stream?: "stdout" | "stderr"): void;
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
}

function createFakeHandle(): FakeHandle {
  const dataListeners = new Set<
    (chunk: string, stream: "stdout" | "stderr") => void
  >();
  const exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null) => void
  >();
  const writes: string[] = [];
  let exited = false;
  let killed = false;

  const handle: FakeHandle = {
    emitData(chunk: string, stream: "stdout" | "stderr" = "stdout") {
      if (exited) return;
      for (const listener of dataListeners) listener(chunk, stream);
    },
    emitExit(code: number | null, signal: NodeJS.Signals | null = null) {
      if (exited) return;
      exited = true;
      for (const listener of exitListeners) listener(code, signal);
    },
    get killed() {
      return killed;
    },
    set killed(value: boolean) {
      killed = value;
    },
    kill() {
      killed = true;
      handle.emitExit(null, "SIGTERM");
    },
    onData(listener) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    write(data: string) {
      writes.push(data);
    },
    writes,
  };
  return handle;
}

function createFakeSandbox(options?: {
  readonly delayShellMs?: number;
  readonly delayProcessMs?: number;
}) {
  const shellSpawns: Array<{ workspaceId: string; handle: FakeHandle }> = [];
  const commandSpawns: Array<{
    workspaceId: string;
    script: string;
    network: boolean;
    handle: FakeHandle;
  }> = [];

  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    run: async () => ({
      exitCode: 0,
      output: "",
      timedOut: false,
      truncated: false,
    }),
    async spawnCommand(workspaceId, script, opts = {}) {
      if (options?.delayProcessMs) {
        await new Promise((r) => setTimeout(r, options.delayProcessMs));
      }
      const handle = createFakeHandle();
      commandSpawns.push({
        handle,
        network: opts.network === true,
        script,
        workspaceId,
      });
      return handle;
    },
    async spawnShell(workspaceId) {
      if (options?.delayShellMs) {
        await new Promise((r) => setTimeout(r, options.delayShellMs));
      }
      const handle = createFakeHandle();
      shellSpawns.push({ handle, workspaceId });
      return handle;
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };

  return { commandSpawns, sandbox, shellSpawns };
}

test("BoundedTextBuffer evicts oldest bytes cleanly on UTF-8 boundaries", () => {
  const buf = new BoundedTextBuffer(10);
  buf.append("123456");
  buf.append("7890");
  assert.equal(buf.text(), "1234567890");
  buf.append("AB");
  assert.equal(buf.text(), "34567890AB");
  assert.equal(buf.byteLength, 10);

  // Multi-byte UTF-8 emoji (4 bytes each) should never leave replacement chars.
  const utf8Buf = new BoundedTextBuffer(9);
  utf8Buf.append("🚀🔥✨"); // 12 bytes
  const text = utf8Buf.text();
  assert.ok(Buffer.byteLength(text, "utf8") <= 9);
  assert.ok(!text.includes("\uFFFD"), "no broken UTF-8 code points");
  assert.equal(text, "🔥✨");
});

test("recordCommandOutput buffers output and broadcasts live terminal events", () => {
  const { sandbox } = createFakeSandbox();
  const manager = new CodeTerminalManager(sandbox, {
    maxBufferBytes: 1_024,
    now: () => new Date("2026-11-26T12:00:00.000Z"),
  });
  const events: TerminalEventV1[] = [];
  const unsubscribe = manager.subscribe((event) => events.push(event));

  manager.recordCommandOutput(WS_A, "code.test", "running tests\n", "stdout");
  manager.recordCommandOutput(WS_A, "code.test", "1 failed\n", "stderr");

  assert.equal(events.length, 2);
  assert.deepEqual(events[0], {
    at: "2026-11-26T12:00:00.000Z",
    chunk: "running tests\n",
    label: "code.test",
    source: "command",
    stream: "stdout",
    workspaceId: WS_A,
  });
  assert.equal(events[1]!.stream, "stderr");
  assert.equal(manager.getBuffer(WS_A), "running tests\n1 failed\n");

  manager.clearBuffer(WS_A);
  assert.equal(manager.getBuffer(WS_A), "");

  unsubscribe();
  manager.recordCommandOutput(WS_A, "code.run", "after unsub\n", "stdout");
  assert.equal(events.length, 2);
});

test("persistent PTY shell starts once, reuses live shell, streams output, enforces 16KB write cap, and cleans up on exit", async () => {
  const { sandbox, shellSpawns } = createFakeSandbox();
  const manager = new CodeTerminalManager(sandbox);
  const events: TerminalEventV1[] = [];
  manager.subscribe((event) => events.push(event));

  assert.equal(manager.isShellRunning(WS_A), false);
  assert.throws(() => manager.writeShell(WS_A, "ls\n"), CodeTerminalError);

  const first = await manager.startShell(WS_A);
  assert.deepEqual(first, { reused: false, running: true, workspaceId: WS_A });
  assert.equal(manager.isShellRunning(WS_A), true);
  assert.equal(shellSpawns.length, 1);

  const second = await manager.startShell(WS_A);
  assert.deepEqual(second, { reused: true, running: true, workspaceId: WS_A });
  assert.equal(shellSpawns.length, 1, "reused existing shell");

  manager.writeShell(WS_A, "echo hi\n");
  assert.deepEqual(shellSpawns[0]!.handle.writes, ["echo hi\n"]);

  // Enforce 16 KB write cap.
  const oversize = "a".repeat(MAX_SHELL_WRITE_BYTES + 1);
  assert.throws(() => manager.writeShell(WS_A, oversize), CodeTerminalError);

  shellSpawns[0]!.handle.emitData("hi\n", "stdout");
  shellSpawns[0]!.handle.emitData("err\n", "stderr");
  assert.equal(manager.getBuffer(WS_A), "hi\nerr\n");
  assert.equal(events[0]!.source, "shell");
  assert.equal(events[1]!.stream, "stderr");

  // Natural exit clears running state.
  shellSpawns[0]!.handle.emitExit(0);
  assert.equal(manager.isShellRunning(WS_A), false);

  // Starting again spawns a fresh shell.
  const third = await manager.startShell(WS_A);
  assert.equal(third.reused, false);
  assert.equal(shellSpawns.length, 2);
  assert.equal(manager.stopShell(WS_A), true);
  assert.equal(shellSpawns[1]!.handle.killed, true);
  assert.equal(manager.isShellRunning(WS_A), false);
  assert.equal(manager.stopShell(WS_A), false);
});

test("concurrent startShell calls for the same workspace deduplicate cleanly", async () => {
  const { sandbox, shellSpawns } = createFakeSandbox({ delayShellMs: 25 });
  const manager = new CodeTerminalManager(sandbox);

  const [a, b] = await Promise.all([
    manager.startShell(WS_A),
    manager.startShell(WS_A),
  ]);
  assert.equal(shellSpawns.length, 1);
  assert.equal(a.running, true);
  assert.equal(b.running, true);
  assert.equal(b.reused, true);
});

test("background processes capture rolling output, stream events, and track lifecycle", async () => {
  let tick = 0;
  const { commandSpawns, sandbox } = createFakeSandbox();
  const manager = new CodeTerminalManager(sandbox, {
    maxProcessOutputBytes: 1_024,
    now: () => new Date(1_700_000_000_000 + ++tick * 1_000),
  });
  const events: TerminalEventV1[] = [];
  manager.subscribe((event) => events.push(event));

  const proc = await manager.startProcess(WS_A, "npm run dev", {
    label: "Vite dev server",
    network: false,
  });
  assert.match(proc.id, /^proc_[a-f0-9]{8}$/u);
  assert.equal(proc.workspaceId, WS_A);
  assert.equal(proc.label, "Vite dev server");
  assert.equal(proc.status, "running");
  assert.equal(proc.network, false);
  assert.equal(commandSpawns[0]!.network, false);

  commandSpawns[0]!.handle.emitData("VITE ready on :5173\n", "stdout");
  commandSpawns[0]!.handle.emitData("warning: slow\n", "stderr");

  assert.equal(
    manager.readProcessOutput(proc.id),
    "VITE ready on :5173\nwarning: slow\n",
  );
  assert.equal(manager.readProcessOutput(proc.id, 14), "warning: slow\n");
  assert.equal(events.length, 2);
  assert.equal(events[0]!.source, "process");
  assert.equal(events[0]!.processId, proc.id);
  assert.equal(manager.getBuffer(WS_A), "VITE ready on :5173\nwarning: slow\n");

  // Natural exit updates status & exitCode.
  commandSpawns[0]!.handle.emitExit(0);
  const afterExit = manager.getProcess(proc.id);
  assert.equal(afterExit?.status, "exited");
  assert.equal(afterExit?.exitCode, 0);
  assert.ok(afterExit?.endedAt);

  // Explicit stop marks stopped and kills handle.
  const proc2 = await manager.startProcess(WS_A, "python3 -m http.server", {
    network: true,
  });
  assert.equal(proc2.network, true);
  assert.equal(commandSpawns[1]!.network, true);
  const stopped = manager.stopProcess(proc2.id);
  assert.equal(stopped.status, "stopped");
  assert.ok(stopped.endedAt);
  assert.equal(commandSpawns[1]!.handle.killed, true);

  assert.equal(manager.listProcesses(WS_A).length, 2);
  assert.equal(manager.listProcesses(WS_B).length, 0);
  assert.throws(
    () => manager.readProcessOutput("proc_ffffffff"),
    CodeTerminalError,
  );
});

test("background process caps enforce 4 per workspace and 8 total across workspaces", async () => {
  const { sandbox } = createFakeSandbox();
  const manager = new CodeTerminalManager(sandbox);

  const wsAProcs = [];
  for (let i = 0; i < 4; i += 1) {
    wsAProcs.push(await manager.startProcess(WS_A, `sleep ${i + 10}`));
  }
  await assert.rejects(
    () => manager.startProcess(WS_A, "sleep 99"),
    /At most 4 background processes/u,
  );

  for (let i = 0; i < 4; i += 1) {
    await manager.startProcess(WS_B, `sleep ${i + 20}`);
  }
  // 8 total running across WS_A + WS_B; WS_C cannot start a 9th.
  await assert.rejects(
    () => manager.startProcess(WS_C, "sleep 30"),
    /At most 8 background processes/u,
  );

  // Stopping one frees both workspace and global slots.
  manager.stopProcess(wsAProcs[0]!.id);
  const freed = await manager.startProcess(WS_C, "sleep 31");
  assert.equal(freed.status, "running");
});

test("stopWorkspace and disposeAll cleanly terminate shells and background processes", async () => {
  const { commandSpawns, sandbox, shellSpawns } = createFakeSandbox();
  const manager = new CodeTerminalManager(sandbox);

  await manager.startShell(WS_A);
  await manager.startShell(WS_B);
  const pA = await manager.startProcess(WS_A, "watch-a");
  const pB = await manager.startProcess(WS_B, "watch-b");

  manager.stopWorkspace(WS_A);
  assert.equal(manager.isShellRunning(WS_A), false);
  assert.equal(shellSpawns[0]!.handle.killed, true);
  assert.equal(manager.getProcess(pA.id)?.status, "stopped");
  assert.equal(commandSpawns[0]!.handle.killed, true);

  // WS_B is unaffected by stopWorkspace(WS_A).
  assert.equal(manager.isShellRunning(WS_B), true);
  assert.equal(manager.getProcess(pB.id)?.status, "running");

  manager.disposeAll();
  assert.equal(manager.isShellRunning(WS_B), false);
  assert.equal(shellSpawns[1]!.handle.killed, true);
  assert.equal(manager.getProcess(pB.id)?.status, "stopped");
  assert.equal(commandSpawns[1]!.handle.killed, true);

  // Disposed manager rejects new shells/processes.
  await assert.rejects(() => manager.startShell(WS_B), CodeTerminalError);
  await assert.rejects(
    () => manager.startProcess(WS_B, "echo nope"),
    CodeTerminalError,
  );
});

test("disposeAll kills an in-flight shell startup so no orphan process leaks", async () => {
  const { sandbox, shellSpawns } = createFakeSandbox({ delayShellMs: 30 });
  const manager = new CodeTerminalManager(sandbox);

  const pending = manager.startShell(WS_A);
  manager.disposeAll();
  await pending;

  assert.equal(shellSpawns.length, 1);
  assert.equal(shellSpawns[0]!.handle.killed, true);
  assert.equal(manager.isShellRunning(WS_A), false);
});

test("stripAnsi removes CSI, SGR, OSC, and bracketed-paste sequences cleanly", () => {
  assert.equal(
    stripAnsi(
      "\u001b[?2004h\u001b[32mPASS\u001b[0m tests/a.test.ts\u001b[?2004l",
    ),
    "PASS tests/a.test.ts",
  );
  assert.equal(
    stripAnsi(
      "\u001b]0;Terminal Title\u0007hello \u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\",
    ),
    "hello link",
  );
  assert.equal(stripAnsi("plain UTF-8 🚀"), "plain UTF-8 🚀");
  assert.equal(stripAnsi(""), "");
});

test("CodeTerminalManager emits explicit shell_exited and process_exited lifecycle events", async () => {
  const { commandSpawns, sandbox, shellSpawns } = createFakeSandbox();
  const manager = new CodeTerminalManager(sandbox);
  const allEvents: TerminalEventV1[] = [];
  const statusEvents: TerminalStatusEventV1[] = [];
  manager.subscribe((ev) => allEvents.push(ev));
  manager.onStatus((ev) => statusEvents.push(ev));

  await manager.startShell(WS_A);
  shellSpawns[0]!.handle.emitData("prompt$ ", "stdout");
  shellSpawns[0]!.handle.emitExit(0);

  const proc = await manager.startProcess(WS_A, "npm run dev", {
    label: "dev",
  });
  commandSpawns[0]!.handle.emitExit(143);

  const proc2 = await manager.startProcess(WS_A, "sleep 10", {
    label: "sleeper",
  });
  manager.stopProcess(proc2.id);

  assert.equal(statusEvents.length, 3);
  assert.equal(statusEvents[0]!.kind, "shell_exited");
  assert.equal(statusEvents[0]!.exitCode, 0);
  assert.equal(statusEvents[1]!.kind, "process_exited");
  assert.equal(statusEvents[1]!.processId, proc.id);
  assert.equal(statusEvents[1]!.status, "exited");
  assert.equal(statusEvents[1]!.exitCode, 143);
  assert.equal(statusEvents[2]!.kind, "process_exited");
  assert.equal(statusEvents[2]!.processId, proc2.id);
  assert.equal(statusEvents[2]!.status, "stopped");

  // Same exit events also reach subscribe() without polluting the text buffer.
  assert.ok(allEvents.some((ev) => ev.kind === "shell_exited"));
  assert.ok(
    allEvents.some(
      (ev) => ev.kind === "process_exited" && ev.processId === proc.id,
    ),
  );
  assert.equal(manager.getBuffer(WS_A), "prompt$ ");
});
