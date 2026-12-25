import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";

import { isRoutineComputerAction } from "../src/main/computer-approval.js";
import {
  ComputerControlManagerV1,
  validateAppName,
} from "../src/main/computer-control.js";
import {
  createLinuxComputerDriver,
  LINUX_MISSING_PARTS_HELP,
  LINUX_NO_PORTAL_HELP,
  LINUX_NOT_ALLOWED_HELP,
  linuxHelperEnv,
  wheelNotches,
} from "../src/main/computer-control-linux.js";
import { computerControlSupported } from "../src/main/computer-intent.js";
import { buildComputerTools } from "../src/main/computer-tools.js";
import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import {
  createControlInputGuard,
  guardPageFromControlInput,
} from "../src/main/control-input-guard.js";
import { ControlStopOverlayV1 } from "../src/main/control-stop-overlay.js";
import {
  createControlStopPill,
  usesControlStopPill,
} from "../src/main/control-stop-pill.js";
import { desktopEntryName } from "../src/main/installed-apps.js";

/** Stands in for the Python helper: says ready, then echoes what it is told. */
const HELPER = `
const lines = require("node:readline").createInterface({ input: process.stdin });
const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const window = { bounds: { x: 0, y: 0, width: 700, height: 520 }, processId: 42,
  processName: "Text Editor (texteditor)", title: "Notes", uipiBlocked: false };
const place = { x: 0, y: 0, width: 1920, height: 1200 };
const monitors = [{ id: "display-1", name: "Screen", primary: true, dpiScale: 1,
  logicalBounds: place, physicalBounds: place }];
const button = (index, name, controlType = "push button") => ({ index, name, controlType,
  bounds: { x: 0, y: 0, width: 10, height: 10 }, center: { x: 5, y: 5 }, depth: 1,
  enabled: true, placed: false });
let started = false;
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (!started) {
    started = true;
    const ready = JSON.parse(process.argv[1]);
    return say({ event: "ready", ...ready, token: ready.token ?? "kept:" + request.token });
  }
  const { id, op } = request;
  if (op === "type" && request.text === "hang") return;
  if (op === "type" && request.text === "stop") return say({ event: "stopped" });
  if (op === "type" && request.text === "refuse") return say({ id, ok: false, error: "Another window came to the front." });
  const result = op === "open" ? { name: "Text Editor", window }
    : op === "press" ? { how: "pressed", window: { ...window, title: request.index + ":" + request.name + ":" + request.pid } }
    : op === "inspect" ? { elements: [button(1, "Save"), button(2, "Delete"), button(3, "")], monitors, truncated: false, window }
    : op === "scroll" ? { ...window, title: request.dx + "," + request.dy }
    : window;
  say({ id, ok: true, result });
});`;

const helper =
  (ready: object = { wayland: true }) =>
  () =>
    spawn(process.execPath, ["-e", HELPER, JSON.stringify(ready)], {
      stdio: "pipe",
    });

test("a Linux session works in the opened app and frees the desktop after", async () => {
  const sending: boolean[] = [];
  const driver = createLinuxComputerDriver({
    onInput: (active) => sending.push(active),
    start: helper(),
  });
  const session = await driver.launch();
  const opened = await session.openApp!({ name: "Text Editor" });
  assert.equal(opened.window.processId, 42);
  const seen = await session.inspectUi();
  assert.equal(seen.elements[0]!.placed, false);
  const pressed = await session.pressElement!(seen.elements[0]!);
  assert.equal(pressed.window.title, "1:Save:42");
  const scrolled = await session.scroll({ deltaX: 0, deltaY: 240 } as never);
  // Up for the tools is negative for the desktop.
  assert.equal(scrolled.window.title, "0,-2");
  assert.deepEqual(sending.slice(0, 2), [true, false]);
  assert.equal(sending.filter(Boolean).length * 2, sending.length);
  await assert.rejects(
    session.typeText({ text: "refuse" }),
    /Another window came to the front/,
  );
  assert.equal(session.isAlive(), true);
  await session.close();
  assert.equal(session.isAlive(), false);
  await assert.rejects(session.typeText({ text: "x" }), /closed/);
});

test("Stop, the desktop's own stop and a hang each end the session", async () => {
  const launch = () =>
    createLinuxComputerDriver({
      commandTimeoutMs: 300,
      start: helper(),
    }).launch();
  const [first, second, third] = await Promise.all([
    launch(),
    launch(),
    launch(),
  ]);
  const stop = new AbortController();
  const typing = first.typeText({ text: "hang" }, stop.signal);
  stop.abort();
  await assert.rejects(typing, /stopped/);
  await assert.rejects(second.typeText({ text: "stop" }), /screen sharing/);
  await assert.rejects(third.typeText({ text: "hang" }), /too long/);
  for (const session of [first, second, third]) {
    assert.equal(session.isAlive(), false);
  }
});

test("a refusal says what to do, and the owner is not asked twice", async () => {
  for (const [error, help] of [
    ["NOT_ALLOWED", LINUX_NOT_ALLOWED_HELP],
    ["NO_PORTAL", LINUX_NO_PORTAL_HELP],
    ["MISSING_PARTS Atspi", LINUX_MISSING_PARTS_HELP],
  ] as const) {
    await assert.rejects(
      createLinuxComputerDriver({ start: helper({ error }) }).launch(),
      (thrown: Error) => thrown.message === help,
    );
  }
  const given: string[] = [];
  const driver = createLinuxComputerDriver({
    start: () => {
      const child = helper()();
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((text: string) => {
        given.push(text);
        return write(text);
      }) as never;
      return child;
    },
  });
  await (await driver.launch()).close();
  await (await driver.launch()).close();
  assert.deepEqual(given, ['{"token":null}\n', '{"token":"kept:null"}\n']);
});

test("the helper is given nothing of Teyrin's own surroundings", () => {
  const env = linuxHelperEnv({
    ANTHROPIC_API_KEY: "secret",
    DISPLAY: ":0",
    LD_PRELOAD: "/tmp/x.so",
    PATH: "/tmp/evil",
    PYTHONPATH: "/tmp",
  });
  assert.deepEqual(env, {
    DISPLAY: ":0",
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/games:/snap/bin",
  });
  assert.deepEqual([0, 1, -30, 120, -360].map(wheelNotches), [0, 1, -1, 1, -3]);
  assert.equal(computerControlSupported("linux"), true);
});

test("controls without a position are pressed by number, and unknown ones ask", async () => {
  const manager = new ComputerControlManagerV1({
    driver: createLinuxComputerDriver({ start: helper() }),
    selfProcessId: 7,
  });
  const asked: ToolWriteRequestV1[] = [];
  const tools = buildComputerTools({
    gate: {
      run: async (
        request: ToolWriteRequestV1,
        run: () => Promise<{ readonly message: string }>,
      ) => {
        asked.push(request);
        return { status: "done", ...(await run()) } as never;
      },
    } as never,
    manager,
    maxResultBytes: 20_000,
    permissionProblem: () => undefined,
    platform: "linux",
    taskApps: new Set<string>(),
  });
  const use = (name: string, args: object) =>
    tools
      .find((tool) => tool.name === name)!
      .execute(args as never, new AbortController().signal, {
        toolCallId: `call-${asked.length}`,
      } as never);
  const opened = await use("computer.open_app", { name: "Text Editor" });
  assert.match(
    opened.content,
    /\[1\] push button "Save" \(click by elementIndex\)/,
  );
  await use("computer.click", { elementIndex: 1 });
  await use("computer.click", { elementIndex: 2 });
  await use("computer.click", { elementIndex: 3 });
  // Nothing says what is under a bare position, so it is never routine.
  await use("computer.click", { x: 5, y: 5 });
  assert.deepEqual(
    asked.slice(1).map(({ payload }) => isRoutineComputerAction(payload)),
    [true, false, false, false],
  );
  assert.ok(tools.some(({ name }) => name === "computer.drag"));
  assert.ok(!("elementName" in (asked.at(-1)!.payload as object)));
  await manager.stopAll("done");
});

test("terminals stay closed and sending apps always ask on Linux", () => {
  for (const name of ["Konsole", "Ptyxis", "GNOME Terminal", "xterm", "kgx"]) {
    assert.throws(() => validateAppName(name), /terminal/iu, name);
  }
  for (const app of [
    "Files (nautilus)",
    "Evolution",
    "Settings",
    "Software (gnome-software)",
    "KeePassXC",
    "Dolphin",
  ]) {
    assert.equal(
      isRoutineComputerAction({ action: "computer.type", app }),
      false,
      app,
    );
  }
  assert.equal(
    isRoutineComputerAction({
      action: "computer.type",
      app: "Text Editor (texteditor)",
    }),
    true,
  );
});

test("Teyrin's own windows ignore the mouse while it is being driven", () => {
  let clock = 1_000;
  const guard = createControlInputGuard(() => clock);
  const pages = ["file:///app/index.html", "data:text/html,stop"].map((url) => {
    let listener: ((event: { preventDefault(): void }) => void) | undefined;
    guardPageFromControlInput(
      {
        getURL: () => url,
        on: (_name: string, added: never) => {
          listener = added;
        },
      } as never,
      guard,
    );
    return () => {
      let blocked = false;
      listener!({ preventDefault: () => (blocked = true) });
      return blocked;
    };
  });
  const state = () => pages.map((click) => click());
  assert.deepEqual(state(), [false, false]);
  guard.sending(true);
  assert.deepEqual(state(), [true, false]);
  guard.sending(false);
  clock += 399;
  assert.deepEqual(state(), [true, false]);
  clock += 1;
  assert.deepEqual(state(), [false, false]);
});

test("the Wayland Stop button stops, and the usual window stands in for it", async () => {
  assert.equal(usesControlStopPill("linux", { DISPLAY: ":0" }), false);
  assert.equal(
    usesControlStopPill("linux", { DISPLAY: ":0", WAYLAND_DISPLAY: "w" }),
    true,
  );
  assert.equal(usesControlStopPill("darwin", { WAYLAND_DISPLAY: "w" }), false);

  const script = (says: string) => () =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.stdin.once("data", () => console.log(${JSON.stringify(says)})); process.stdin.on("end", () => process.exit());`,
      ],
      { stdio: "pipe" },
    );
  let close = (): void => undefined;
  const reason = await new Promise<string>((resolve) => {
    const overlay = new ControlStopOverlayV1({
      createPill: (events) =>
        createControlStopPill(events, script('{"event":"stop"}')),
      onStop: resolve,
      windowFactory: () => assert.fail("no window is needed"),
    });
    overlay.setControllerActive("computer", true);
    assert.equal(overlay.getState().visible, true);
    close = () => overlay.setControllerActive("computer", false);
  });
  assert.match(reason, /Stop button/);
  // Left running, either stand-in would keep this file from ever finishing.
  close();

  await new Promise<void>((resolve) => {
    const overlay = new ControlStopOverlayV1({
      createPill: (events) =>
        createControlStopPill(events, script('{"event":"failed"}')),
      onStop: () => undefined,
      windowFactory: () => {
        resolve();
        return {
          destroy: () => undefined,
          hide: () => undefined,
          isDestroyed: () => false,
          loadURL: () => undefined,
          on: () => undefined,
          setAlwaysOnTop: () => undefined,
          setContentProtection: () => undefined,
          setPosition: () => undefined,
          show: () => undefined,
          webContents: {
            on: () => undefined,
            setWindowOpenHandler: () => undefined,
          },
        } as never;
      },
    });
    overlay.setControllerActive("computer", true);
  });
});

test("app names are read from what the desktop shows", () => {
  const entry = (rest: string) =>
    `[Desktop Entry]\nType=Application\nName=Text Editor\nName[fr]=Éditeur\n${rest}\n[Desktop Action new]\nName=New window\n`;
  assert.equal(desktopEntryName(entry("")), "Text Editor");
  assert.equal(desktopEntryName(entry("NoDisplay=true")), undefined);
  assert.equal(
    desktopEntryName(entry("Categories=System;TerminalEmulator;")),
    undefined,
  );
});
