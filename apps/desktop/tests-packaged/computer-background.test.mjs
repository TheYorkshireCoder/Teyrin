// Drives a small window of its own through the real Mac driver, from behind.
// Needs an unlocked screen and Accessibility permission for whatever runs it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import process from "node:process";
import test from "node:test";
import { setTimeout } from "node:timers";

const require = createRequire(import.meta.url);
const TARGET = String.raw`
ObjC.import('AppKit');
function run() {
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy(1);
  const field = $.NSTextField.alloc.initWithFrame($.NSMakeRect(20, 150, 300, 24));
  const label = $.NSTextField.labelWithString($('Waiting'));
  label.frame = $.NSMakeRect(20, 100, 380, 24);
  ObjC.registerSubclass({ name: 'TeyrinTarget', methods: { 'greet:': { types: ['void', ['id']], implementation: () => {
    label.stringValue = $('Hello ' + ObjC.unwrap(field.stringValue));
  } } } });
  const target = $.TeyrinTarget.alloc.init;
  const button = $.NSButton.buttonWithTitleTargetAction($('Greet'), target, 'greet:');
  button.frame = $.NSMakeRect(20, 50, 100, 30);
  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(80, 80, 420, 220), 15, 2, false);
  win.title = $('Teyrin target');
  [field, label, button].forEach((view) => win.contentView.addSubview(view));
  win.makeFirstResponder(field);
  win.orderBack(null);
  $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(60, app, 'terminate:', null, false);
  app.run;
}`;

test("the Mac driver works in an app without taking the front", async (t) => {
  if (process.platform !== "darwin") return t.skip("Mac only");
  const {
    createMacComputerDriver,
  } = require("../dist/main/computer-control-macos.js");
  const session = await createMacComputerDriver().launch();
  const app = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", TARGET], {
    stdio: "ignore",
  });
  try {
    const front = async () => (await session.inspectUi()).window;
    await session.aimAt(undefined);
    const before = await front();
    if (/^(?:loginwindow|ScreenSaverEngine)$/u.test(before.processName)) {
      return t.skip("the screen is locked");
    }
    let window;
    for (let tries = 0; !window && tries < 40; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      window = await session.aimAt(app.pid);
    }
    assert.equal(window?.title, "Teyrin target");
    // A new app may come forward by itself as it starts. Put the owner's app
    // back first, so anything in front after this is the driver's doing.
    await session.focusProcess(before.processId);
    const stillBehind = async (step) => {
      await session.aimAt(undefined);
      assert.equal((await front()).processId, before.processId, step);
      await session.aimAt(app.pid);
    };
    await stillBehind("the target starts behind");
    const find = async (name, type) => {
      const { elements } = await session.inspectUi();
      return elements.find(
        (el) =>
          (!name || el.name.includes(name)) &&
          (!type || el.controlType === type),
      );
    };
    const click = ({ center }) =>
      session.click({
        absoluteX: 0,
        absoluteY: 0,
        button: "left",
        clickCount: 1,
        physicalX: center.x,
        physicalY: center.y,
      });
    const started = performance.now();
    await click(await find("", "TextField"));
    const typed = await session.typeText({ text: "Ada" });
    await click(await find("Greet", "Button"));
    assert.ok(await find("Hello Ada"), "the click and the text arrived");
    t.diagnostic(
      `three steps in ${Math.round(performance.now() - started)} ms`,
    );
    assert.equal(typed.how, "typed", "typing did not need the front");
    await stillBehind("clicking and typing left the owner's app in front");
  } finally {
    app.kill("SIGKILL");
    await session.close();
  }
});
