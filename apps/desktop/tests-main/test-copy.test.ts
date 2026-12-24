import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  ComputerControlManagerV1,
  type ComputerActionResultV1,
  type ComputerControlSessionDriverV1,
  type ComputerUiInspectionV1,
  type ComputerWindowInfoV1,
} from "../src/main/computer-control.js";
import { wantsComputerControl } from "../src/main/computer-intent.js";
import { buildComputerTools } from "../src/main/computer-tools.js";
import type {
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "../src/main/connector-tools.js";
import {
  TEST_COPY_SWITCH,
  TestCopyProcessV1,
  buildTestCopyEnv,
  isTestCopyLaunch,
  planTestCopyLaunch,
  testCopyUserDataDir,
  testCopyWindowTitle,
  type TestCopySpawnV1,
} from "../src/main/test-copy.js";

test("a test copy gets its own profile beside the owner's and says so", () => {
  assert.equal(isTestCopyLaunch(["/Teyrin", TEST_COPY_SWITCH]), true);
  assert.equal(isTestCopyLaunch(["/Teyrin", "--teyrin-test-copy=x"]), false);
  assert.equal(
    testCopyUserDataDir("/Users/o/Library/Application Support/@teyrin/desktop"),
    join("/Users/o/Library/Application Support/@teyrin", "desktop-test-copy"),
  );
  assert.equal(testCopyWindowTitle("Teyrin"), "Test copy — Teyrin");
  assert.equal(testCopyWindowTitle("Test copy — Teyrin"), "Test copy — Teyrin");
  assert.equal(testCopyWindowTitle(""), "Test copy — Teyrin");
});

test("planning a test copy: installed binary or a built checkout", () => {
  const installed = planTestCopyLaunch({
    execPath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
    isPackaged: true,
    source: "installed",
  });
  assert.equal(
    installed.command,
    "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
  );
  assert.deepEqual(installed.args, [TEST_COPY_SWITCH]);
  assert.throws(
    () =>
      planTestCopyLaunch({
        execPath: "/x/Electron",
        isPackaged: false,
        source: "installed",
      }),
    /development build/,
  );

  const root = resolve("/Users/o/Developer/Teyrin");
  const mainEntry = join(root, "apps", "desktop", "dist", "main", "main.js");
  const electronBin = join(
    root,
    "apps",
    "desktop",
    "node_modules",
    "electron",
    "dist",
    "Electron.app",
    "Contents",
    "MacOS",
    "Electron",
  );
  const files = new Set([mainEntry, electronBin]);
  const workspace = planTestCopyLaunch({
    execPath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
    exists: (path) => files.has(path),
    isPackaged: true,
    platform: "darwin",
    source: "workspace",
    workspaceRoot: root,
  });
  assert.equal(workspace.command, electronBin);
  assert.deepEqual(workspace.args, [
    join(root, "apps", "desktop"),
    TEST_COPY_SWITCH,
  ]);

  assert.throws(
    () =>
      planTestCopyLaunch({
        execPath: "/x",
        exists: () => false,
        isPackaged: true,
        platform: "darwin",
        source: "workspace",
        workspaceRoot: root,
      }),
    /Build it first/,
  );
  assert.throws(
    () =>
      planTestCopyLaunch({
        execPath: "/x",
        isPackaged: true,
        source: "workspace",
        workspaceRoot: "relative/path",
      }),
    /checkout/,
  );
});

test("a test copy never inherits keys or Teyrin's own variables", () => {
  const env = buildTestCopyEnv({
    ANTHROPIC_API_KEY: "sk-ant-secret",
    ELECTRON_RUN_AS_NODE: "1",
    GITHUB_TOKEN: ["ghp", "abcdefghijklmnop"].join("_"),
    HOME: "/Users/o",
    NODE_OPTIONS: "--inspect",
    PATH: "/usr/bin",
    TEYRIN_AGENT: "1",
    teyrin_debug: "1",
  });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
});

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  readonly killed: string[] = [];
  constructor(readonly pid: number) {
    super();
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed.push(String(signal));
    return true;
  }
}

function windowFor(processId: number, title: string): ComputerWindowInfoV1 {
  return {
    bounds: { height: 600, width: 800, x: 0, y: 0 },
    processId,
    processName: "Teyrin",
    title,
  } as ComputerWindowInfoV1;
}

test("computer.open_test_copy asks first, starts the copy, works in it, and Stop closes it", async () => {
  const children: FakeChild[] = [];
  const spawned: {
    args: readonly string[];
    command: string;
    env: NodeJS.ProcessEnv;
  }[] = [];
  const spawn: TestCopySpawnV1 = (command, args, options) => {
    spawned.push({ args, command, env: options.env });
    const child = new FakeChild(90_001 + children.length);
    children.push(child);
    return child as unknown as ReturnType<TestCopySpawnV1>;
  };
  // Process-group signals cannot reach a fake pid; record them instead.
  const originalKill = process.kill;
  const groupSignals: string[] = [];
  process.kill = ((pid: number, signal?: string | number) => {
    groupSignals.push(`${pid}:${String(signal)}`);
    return true;
  }) as typeof process.kill;
  try {
    const testCopyProcess = new TestCopyProcessV1({
      env: () => ({ PATH: "/usr/bin" }),
      spawn,
    });
    let front = windowFor(7, "Teyrin");
    let focusCalls = 0;
    const action = (name: string): ComputerActionResultV1 => ({
      action: name,
      applied: true,
      uipiBlocked: false,
      window: front,
    });
    const session: ComputerControlSessionDriverV1 = {
      click: async () => action("click"),
      close: async () => undefined,
      focusProcess: async (processId) => {
        focusCalls += 1;
        // The copy's window appears on the second look.
        if (focusCalls >= 2) front = windowFor(processId, "Test copy — Teyrin");
        return front;
      },
      inspectUi: async () =>
        ({
          elements: [],
          monitors: [],
          virtualDesktop: { height: 0, width: 0, x: 0, y: 0 },
          window: front,
        }) as unknown as ComputerUiInspectionV1,
      isAlive: () => true,
      pressKey: async () => action("key"),
      screenshot: async () => {
        throw new Error("not used");
      },
      scroll: async () => action("scroll"),
      typeText: async () => action("type"),
    };
    const manager = new ComputerControlManagerV1({
      driver: { launch: async () => session },
      selfProcessId: 7,
    });
    manager.onStop(() => {
      testCopyProcess.stop();
    });
    const requests: ToolWriteRequestV1[] = [];
    let approve = false;
    const gate = {
      run: async (
        request: ToolWriteRequestV1,
        execute: () => Promise<{ message: string }>,
      ) => {
        requests.push(request);
        if (!approve) return { status: "declined" as const };
        try {
          const done = await execute();
          return { message: done.message, status: "done" as const };
        } catch (error) {
          return {
            message: error instanceof Error ? error.message : String(error),
            status: "failed" as const,
          };
        }
      },
    } as unknown as ToolWriteGateV1;
    const tools = buildComputerTools({
      gate,
      manager,
      maxResultBytes: 16_000,
      permissionProblem: () => undefined,
      testCopy: {
        availableSources: () => ["installed"],
        plan: (source) =>
          planTestCopyLaunch({
            execPath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
            isPackaged: true,
            source,
          }),
        process: testCopyProcess,
      },
    });
    const open = tools.find((tool) => tool.name === "computer.open_test_copy");
    const close = tools.find(
      (tool) => tool.name === "computer.close_test_copy",
    );
    assert.ok(open && close);
    assert.equal(open.effectClass, "write");

    // Without the owner's yes nothing starts.
    const declined = await open.execute({}, undefined, {
      toolCallId: "call_tc_1",
    });
    assert.equal(declined.status, "error");
    assert.equal(spawned.length, 0);
    assert.equal(requests.length, 1);
    assert.ok(
      requests[0]!.fields.some(
        (field) =>
          field.label === "Profile" && /none of your keys/.test(field.value),
      ),
    );

    // A workspace copy is refused when the chat has no Teyrin checkout.
    const noCheckout = await open.execute({ source: "workspace" }, undefined, {
      toolCallId: "call_tc_2",
    });
    assert.equal(noCheckout.status, "error");
    assert.match(noCheckout.content, /no Teyrin checkout/);

    approve = true;
    const started = await open.execute({}, undefined, {
      toolCallId: "call_tc_3",
    });
    assert.equal(started.status, "success", started.content);
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0]!.args, [TEST_COPY_SWITCH]);
    assert.deepEqual(spawned[0]!.env, { PATH: "/usr/bin" });
    assert.equal(manager.getTarget()?.processId, 90_001);
    assert.equal(manager.getTarget()?.title, "Test copy — Teyrin");
    assert.equal(testCopyProcess.pid, 90_001);

    // Stop (or the halt hotkey) ends the copy's whole process group.
    await manager.stopAll();
    assert.equal(testCopyProcess.pid, undefined);
    if (process.platform !== "win32") {
      assert.ok(groupSignals.includes("-90001:SIGTERM"));
    }

    const closed = await close.execute({}, undefined);
    assert.match(closed.content, /No test copy/);
  } finally {
    process.kill = originalKill;
  }
});

test("asking for a test copy or a UI review of Teyrin offers computer control", () => {
  for (const prompt of [
    "start a test copy of Teyrin and review the settings screen",
    "Open a test copy and check onboarding",
    "do a UX review of Teyrin",
    "UI/UX review of the Teyrin chat screen",
    "look at Teyrin's own UI and tell me what's off",
  ]) {
    assert.equal(wantsComputerControl(prompt), true, prompt);
  }
  assert.equal(wantsComputerControl("review this pull request"), false);
});

test("M2: computer.open_test_copy enforces requiresOneTimeApproval, discloses unsandboxed workspace execution, and win32 stop uses taskkill /T /F", async () => {
  const manager = new ComputerControlManagerV1({
    driver: {
      launch: async () => {
        throw new Error("not launched");
      },
    },
    selfProcessId: 7,
  });
  const requests: ToolWriteRequestV1[] = [];
  const gate = {
    run: async (request: ToolWriteRequestV1) => {
      requests.push(request);
      return { status: "declined" as const };
    },
  } as unknown as ToolWriteGateV1;

  const execCalls: { file: string; args: readonly string[] }[] = [];
  const proc = new TestCopyProcessV1({
    env: () => ({ PATH: "/usr/bin" }),
    execFile: (file, args, _options, cb) => {
      execCalls.push({ file, args });
      cb(null);
    },
    platform: "win32",
    spawn: () =>
      new FakeChild(90_005) as unknown as ReturnType<TestCopySpawnV1>,
  });
  proc.start({
    args: ["--teyrin-test-copy"],
    command: "C:\\Teyrin\\Teyrin.exe",
    cwd: "C:\\Teyrin",
    description: "a test copy",
    source: "installed",
  });
  assert.equal(proc.stop(), true);
  assert.deepEqual(execCalls, [
    { file: "taskkill", args: ["/pid", "90005", "/T", "/F"] },
  ]);

  const tools = buildComputerTools({
    gate,
    manager,
    maxResultBytes: 16_000,
    permissionProblem: () => undefined,
    testCopy: {
      availableSources: () => ["workspace", "installed"],
      plan: (source) => ({
        args: ["--teyrin-test-copy"],
        command:
          source === "workspace" ? "/repo/Electron" : "/Applications/Teyrin",
        cwd: "/repo",
        description: `test copy (${source})`,
        source,
      }),
      process: proc,
    },
  });
  const open = tools.find((tool) => tool.name === "computer.open_test_copy");
  assert.ok(open);
  await open.execute({ source: "installed" }, undefined, {
    toolCallId: "tc_1",
  });
  await open.execute({ source: "workspace" }, undefined, {
    toolCallId: "tc_2",
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.requiresOneTimeApproval, true);
  assert.equal(requests[1]!.requiresOneTimeApproval, true);
  assert.ok(
    requests[1]!.fields.some(
      (field) =>
        field.label === "Trust boundary" &&
        /unsandboxed/u.test(field.value) &&
        /installed/u.test(field.value),
    ),
  );
  assert.match(requests[1]!.question, /unsandboxed/u);
});
