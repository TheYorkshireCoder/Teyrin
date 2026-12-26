import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  isCoveredByTaskApp,
  isRoutineComputerAction,
  withRoutineComputerApproval,
} from "../src/main/computer-approval.js";
import {
  ComputerControlManagerV1,
  isWindowsSettings,
  type ComputerControlSessionDriverV1,
  type ComputerUiaElementV1,
  type ComputerWindowInfoV1,
} from "../src/main/computer-control.js";
import {
  COMPOSE_SCRIPT,
  createMacComputerDriver,
} from "../src/main/computer-control-macos.js";
import {
  buildComputerTools,
  COMPUTER_ACTION_KIND,
} from "../src/main/computer-tools.js";
import { approvalSafetyFloor } from "../src/main/approval-safety-floor.js";
import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import { createMacScriptHelper } from "../src/main/mac-script-helper.js";

const windowOf = (
  processId: number,
  processName: string,
): ComputerWindowInfoV1 => ({
  bounds: { height: 600, width: 800, x: 0, y: 0 },
  processId,
  processName,
  title: `${processName} window`,
  uipiBlocked: false,
});

const element = (
  index: number,
  name: string,
  x: number,
  controlType = "Button",
): ComputerUiaElementV1 => ({
  bounds: { height: 20, width: 40, x, y: 100 },
  center: { x: x + 20, y: 110 },
  controlType,
  depth: 1,
  enabled: true,
  index,
  name,
});

/** An app behind the owner's own, that records what reaches it. */
function setUp(
  options: {
    readonly aims?: boolean;
    readonly app?: string;
    readonly storeCopy?: boolean;
    readonly title?: string;
  } = {},
) {
  const app = {
    ...windowOf(42, options.app ?? "Notes"),
    ...(options.title === undefined ? {} : { title: options.title }),
  };
  const calls: string[] = [];
  const state = {
    elements: [element(1, "New", 0), element(2, "Bold", 100)],
  };
  const did = (action: string) => {
    calls.push(action);
    return { action, applied: true, uipiBlocked: false, window: app };
  };
  const monitor = {
    dpiScale: 1,
    id: "main",
    logicalBounds: { height: 900, width: 1440, x: 0, y: 0 },
    name: "Main",
    physicalBounds: { height: 900, width: 1440, x: 0, y: 0 },
    primary: true,
  };
  const session: ComputerControlSessionDriverV1 = {
    aimAt: async (processId) =>
      processId === 42 && options.aims !== false ? app : undefined,
    click: async ({ physicalX }) => did(`click:${physicalX}`),
    close: async () => undefined,
    drag: async () => did("drag"),
    focusProcess: async () => {
      calls.push("front");
      return app;
    },
    inspectUi: async () => ({
      capturedAt: "",
      elements: state.elements,
      monitors: [monitor],
      truncated: false,
      virtualDesktop: {
        bottom: 900,
        height: 900,
        left: 0,
        right: 1440,
        top: 0,
        width: 1440,
      } as never,
      window: app,
    }),
    isAlive: () => true,
    openApp: async ({ background }) => did(`open:${background}`),
    pressKey: async ({ combo }) => did(`key:${combo}`),
    screenshot: async () => {
      throw new Error("not used");
    },
    scroll: async () => did("scroll"),
    typeText: async ({ text }) => did(`type:${text}`),
  };
  const manager = new ComputerControlManagerV1({
    driver: { launch: async () => session },
    refuseWindowsSettings: options.storeCopy === true,
    selfProcessId: 7,
  });
  const asked: ToolWriteRequestV1[] = [];
  const covered: string[] = [];
  const taskApps = new Set<string>();
  const policy = withRoutineComputerApproval(
    undefined,
    { autoApproveRoutine: false, enabled: true },
    COMPUTER_ACTION_KIND,
    taskApps,
  );
  const tools = buildComputerTools({
    gate: {
      run: async (
        request: ToolWriteRequestV1,
        run: () => Promise<{ readonly message: string }>,
      ) => {
        // As the real gate does: the floor first, then the owner's policy.
        if (!approvalSafetyFloor(request) && policy(request as never).allowed) {
          covered.push(request.toolName);
        } else asked.push(request);
        return { status: "done", ...(await run()) } as never;
      },
    } as never,
    manager,
    maxResultBytes: 20_000,
    permissionProblem: () => undefined,
    platform: "darwin",
    taskApps,
  });
  const use = async (name: string, args: object) => {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, name);
    return tool.execute(args as never, new AbortController().signal, {
      toolCallId: `call-${name}`,
    } as never);
  };
  return { asked, calls, covered, manager, state, use };
}

test("an app is worked in from behind, and each step says what changed", async () => {
  const { calls, state, use } = setUp();
  const opened = await use("computer.open_app", { name: "Notes" });
  assert.match(opened.content, /\[1\] Button "New"/);

  state.elements = [...state.elements, element(3, "Title", 200, "TextField")];
  const clicked = await use("computer.click", { elementIndex: 1 });
  assert.match(clicked.content, /New or changed elements/);
  assert.match(clicked.content, /"Title"/);
  assert.doesNotMatch(clicked.content, /"Bold"/);

  const typed = await use("computer.type", { text: "Milk" });
  assert.match(typed.content, /Nothing in the window changed/);
  assert.deepEqual(calls, ["open:true", "click:20", "type:Milk"]);
});

test("a Store copy never changes Windows settings, and others always ask", async () => {
  for (const [app, title] of [
    ["ApplicationFrameHost", "Settings"],
    ["SystemSettings", "Whatever"],
    ["explorer", "Control Panel\\All Control Panel Items"],
    ["regedit", "Registry Editor"],
  ] as const) {
    const { calls, manager } = setUp({ app, storeCopy: true, title });
    await manager.inspectUi();
    for (const act of [
      () => manager.typeText("off"),
      () => manager.pressKey("Tab"),
      () => manager.click({ x: 20, y: 110 }),
      () => manager.scroll({ deltaY: 10 }),
      () => manager.clickElement(element(1, "On", 0)),
    ]) {
      await assert.rejects(act, /doesn't change Windows settings/, app);
    }
    assert.deepEqual(calls, []);
  }
  const store = setUp({ storeCopy: true });
  for (const name of ["Settings", "Control Panel", "SystemSettings.exe"]) {
    await assert.rejects(
      () => store.manager.openApp(name),
      /doesn't change Windows settings/,
    );
  }
  // With nothing chosen yet, whatever is in front could be Settings.
  await assert.rejects(() => store.manager.typeText("x"), /look at the screen/);
  // URI schemes and full paths to settings programs are refused too.
  for (const raw of [
    "ms-settings:display",
    "windowsdefender:",
    "C:\\Windows\\System32\\control.exe",
    "C:\\Windows\\regedit.exe",
  ]) {
    assert.equal(isWindowsSettings({ processName: raw, title: "" }), true, raw);
  }
  // Everyday apps shown the same way still work, except settings shortcuts.
  const calculator = setUp({
    app: "ApplicationFrameHost",
    storeCopy: true,
    title: "Calculator",
  });
  await calculator.manager.openApp("Calculator");
  await calculator.manager.typeText("2");
  await calculator.manager.pressKey("Ctrl+c");
  for (const shortcut of ["Win+i", "Super+u", "Win+x"]) {
    await assert.rejects(
      () => calculator.manager.pressKey(shortcut),
      /doesn't change Windows settings/,
      shortcut,
    );
  }
  assert.deepEqual(calculator.calls, ["open:true", "type:2", "key:Ctrl+C"]);

  // Another copy may, but never as a routine step.
  assert.equal(
    isRoutineComputerAction({
      action: "computer.click",
      app: "ApplicationFrameHost",
      elementName: "Next",
    }),
    false,
  );
});

test("an app that needs to be in front is brought there", async () => {
  const { calls, use } = setUp({ aims: false });
  await use("computer.open_app", { inFront: true, name: "Notes" });
  await use("computer.type", { text: "Milk" });
  assert.equal(calls[0], "open:false");
  assert.ok(calls.indexOf("front") < calls.indexOf("type:Milk"));
});

test("approving an everyday app covers ordinary steps in it and nothing else", async () => {
  const { asked, covered, state, use } = setUp();
  state.elements = [...state.elements, element(3, "Delete", 200)];
  await use("computer.open_app", { name: "Notes" });
  assert.match(asked[0]!.question, /work in Notes for this reply/);

  await use("computer.click", { elementIndex: 1 });
  await use("computer.type", { text: "Milk" });
  assert.deepEqual(covered, ["computer.click", "computer.type"]);

  await use("computer.click", { elementIndex: 3 });
  // The same button by position is still the same button.
  await use("computer.click", { x: 215, y: 105 });
  // Nothing known is there.
  await use("computer.click", { x: 700, y: 500 });
  await use("computer.key", { combo: "Cmd+Delete" });
  await use("computer.drag", {
    fromX: 1,
    fromY: 1,
    summary: "Move it",
    toX: 9,
    toY: 9,
  });
  assert.equal(asked.length, 6);
  assert.equal(covered.length, 2);
  assert.equal(
    isCoveredByTaskApp(
      { action: "computer.type", app: "Mail", text: "x" },
      new Set(["Mail"]),
    ),
    false,
  );
});

test("an app that sends or buys is never covered by opening it", async () => {
  const { asked, covered, use } = setUp({ app: "Mail" });
  await use("computer.open_app", { name: "Mail" });
  await use("computer.type", { text: "Hello" });
  assert.match(asked[0]!.question, /Allow Teyrin to open Mail/);
  assert.equal(asked.length, 2);
  assert.deepEqual(covered, []);
});

test("a run of steps lists them all, and stops when one no longer fits", async () => {
  const { asked, calls, covered, state, use } = setUp();
  await use("computer.open_app", { name: "Notes" });
  const done = await use("computer.steps", {
    steps: [
      { action: "click", elementIndex: 1 },
      { action: "type", text: "Milk" },
      { action: "key", combo: "Tab" },
    ],
  });
  assert.match(done.content, /All 3 steps done/);
  assert.deepEqual(covered, ["computer.steps"]);
  assert.deepEqual(calls.slice(1), ["click:20", "type:Milk", "key:Tab"]);

  // One dangerous step makes the whole run ask, with every step on the card.
  state.elements = [element(1, "New", 0), element(2, "Delete all", 100)];
  await use("computer.inspect_ui", {});
  const before = calls.length;
  await use("computer.steps", {
    steps: [
      { action: "click", elementIndex: 1 },
      { action: "click", elementIndex: 2 },
    ],
  });
  assert.equal(approvalSafetyFloor(asked.at(-1)!), "data_deletion");
  assert.deepEqual(
    asked
      .at(-1)!
      .fields?.map((field) => field.value)
      .slice(1),
    ['Click Button "New"', 'Click Button "Delete all"'],
  );
  assert.equal(calls.length, before + 2);

  const stopped = await use("computer.steps", {
    steps: [
      { action: "click", name: "Archive" },
      { action: "type", text: "never typed" },
    ],
  });
  assert.match(stopped.content, /Stopped at step 1: "Archive" is not in/);
  assert.equal(calls.includes("type:never typed"), false);

  const secret = await use("computer.steps", {
    steps: [{ action: "type", text: "password: hunter2222" }],
  });
  assert.match(secret.content, /Refused to type/);
});

test("waiting returns once the text appears", async () => {
  const { state, use } = setUp();
  await use("computer.open_app", { name: "Notes" });
  setTimeout(() => {
    state.elements = [element(1, "Upload complete", 0, "StaticText")];
  }, 100);
  const started = Date.now();
  const result = await use("computer.wait", {
    seconds: 10,
    text: "upload complete",
  });
  assert.match(result.content, /appeared/);
  assert.ok(Date.now() - started < 3_000);
});

test("the Mac driver aims input at the app, and only borrows the front when it must", async () => {
  const notes = windowOf(42, "Notes");
  const mine = windowOf(9, "Safari");
  let front = mine;
  let how = "typed";
  const sent: string[] = [];
  const driver = createMacComputerDriver({
    platform: "darwin",
    runCommand: async (_command, args) => {
      sent.push(`open ${args.join(" ")}`);
    },
    runScript: async (script, args) => {
      if (script.includes("screenRecording:")) {
        return JSON.stringify({
          display: { height: 900, scale: 2, width: 1440 },
          screenRecording: true,
          trusted: true,
          window: front,
        });
      }
      if (script.includes("windowId: windowNumber(pid)")) {
        return JSON.stringify({ ...notes, windowId: 5 });
      }
      if (script.includes("'AXSelectedText'")) {
        sent.push("text to the app");
        return JSON.stringify({ ...notes, how });
      }
      if (script.includes("keystroke(argv[0])")) {
        sent.push(`keystrokes to ${front.processName}`);
        return JSON.stringify(front);
      }
      if (script.includes("app.activateWithOptions(3)")) {
        front = args[0] === "42" ? notes : mine;
        return JSON.stringify({ running: true, window: front });
      }
      if (script.includes("bundleId")) {
        return JSON.stringify({ path: "/x", running: true, window: front });
      }
      return JSON.stringify({ pids: [], window: front });
    },
    sleep: async () => undefined,
  });
  const session = await driver.launch();
  assert.equal((await session.aimAt!(42))?.processId, 42);
  await session.typeText({ text: "Milk" });
  assert.deepEqual(sent, ["text to the app"]);
  assert.equal(front.processId, 9);

  how = "front";
  await session.typeText({ text: "Milk" });
  assert.deepEqual(sent.slice(1), ["text to the app", "keystrokes to Notes"]);
  assert.equal(front.processId, 9, "the owner has their own app back");
});

test(
  "the Mac helper keeps running between scripts and dies on Stop",
  { skip: process.platform !== "darwin" },
  async () => {
    const helper = createMacScriptHelper();
    try {
      const echo = "function run(a) { return a[0]; }";
      assert.equal(await helper.run(echo, ["é 😀 \n ok"]), "é 😀 \n ok");
      assert.equal(await helper.run(echo, ["again"]), "again");
      await assert.rejects(
        helper.run("function run() { throw new Error('BANG'); }", []),
        /BANG/,
      );
      const stop = new AbortController();
      const slow = helper.run(
        "function run() { delay(20); return ''; }",
        [],
        stop.signal,
      );
      setTimeout(() => stop.abort(), 50);
      await assert.rejects(slow, /stopped/);
      assert.equal(await helper.run(echo, ["back"]), "back");
    } finally {
      helper.dispose();
    }
  },
);

test(
  "a window's picture is placed where the window is on the screen",
  { skip: process.platform !== "darwin" },
  async () => {
    const helper = createMacScriptHelper();
    const dir = await mkdtemp(join(tmpdir(), "teyrin-compose-"));
    try {
      const raw = join(dir, "raw.png");
      const placed = join(dir, "placed.png");
      const picture = `ObjC.import('AppKit');
        const blank = (w, h) => $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, w, h, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0);`;
      await helper.run(
        `${picture}
        function run(a) {
          const rep = blank(20, 10);
          const red = $.NSColor.colorWithCalibratedRedGreenBlueAlpha(1, 0, 0, 1);
          for (let x = 0; x < 20; x++) for (let y = 0; y < 10; y++) rep.setColorAtXY(red, x, y);
          rep.representationUsingTypeProperties(4, $({})).writeToFileAtomically($(a[0]), true);
          return '';
        }`,
        [raw],
      );
      await helper.run(COMPOSE_SCRIPT, [
        raw,
        placed,
        JSON.stringify({
          at: { height: 10, width: 20, x: 30, y: 5 },
          display: { height: 50, width: 100 },
        }),
      ]);
      const isRed = await helper.run(
        `${picture}
        function run(a) {
          const rep = $.NSBitmapImageRep.imageRepWithContentsOfFile($(a[0]));
          return JSON.stringify([[31, 6], [48, 13], [28, 6], [31, 17], [31, 3]].map(([x, y]) => {
            const c = rep.colorAtXY(x, y);
            return c.redComponent > 0.9 && c.greenComponent < 0.3;
          }));
        }`,
        [placed],
      );
      assert.deepEqual(JSON.parse(isRed), [true, true, false, false, false]);
    } finally {
      helper.dispose();
      await rm(dir, { force: true, recursive: true });
    }
  },
);
