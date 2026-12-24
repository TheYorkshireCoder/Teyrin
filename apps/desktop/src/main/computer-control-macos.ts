/**
 * macOS Computer Control driver (M10).
 *
 * Uses only what macOS ships: one `osascript` JavaScript process kept for the
 * session (Accessibility, CoreGraphics events, System Events where an app
 * needs it) and `screencapture`. No helper binary, no private interfaces, no
 * new dependency.
 *
 * An app is worked in where it is, behind the owner's own windows, whenever
 * it allows that; the few steps that need it in front give the owner back
 * the app they were in.
 *
 * Coordinates: screenshots are drawn at the main display's size in points,
 * so a pixel in a screenshot is exactly the point clicked. The main display
 * is reported as one monitor at scale 1.
 *
 * Permissions: macOS asks the owner to allow Teyrin under Privacy & Security
 * → Accessibility (input and the UI tree) and → Screen Recording
 * (screenshots). Without them the driver stops with plain instructions; it
 * never tries to get round them.
 */
import { execFile } from "node:child_process";
import { createMacScriptHelper } from "./mac-script-helper.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  computeVirtualDesktopBounds,
  type ComputerActionResultV1,
  type ComputerControlDriverV1,
  type ComputerControlSessionDriverV1,
  type ComputerKeyCommandV1,
  type ComputerRawScreenshotV1,
  type ComputerUiaElementV1,
  type ComputerUiInspectionV1,
  type ComputerWindowInfoV1,
  type MonitorBoundsV1,
} from "./computer-control.js";

export type MacScriptRunnerV1 = (
  script: string,
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<string>;

export type MacCommandRunnerV1 = (
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<void>;

export interface MacComputerDriverOptionsV1 {
  readonly platform?: NodeJS.Platform;
  /** Runs an osascript JavaScript program and returns its stdout. */
  readonly runScript?: MacScriptRunnerV1;
  /** Runs screencapture / sips. */
  readonly runCommand?: MacCommandRunnerV1;
  readonly readPng?: (path: string) => Promise<Buffer>;
  /** Waits between checks while an app comes to the front. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export const MAC_ACCESSIBILITY_HELP =
  "Teyrin needs Accessibility permission to control this Mac. Open System Settings → Privacy & Security → Accessibility, switch on Teyrin, then try again.";
export const MAC_SCREEN_RECORDING_HELP =
  "Teyrin needs Screen Recording permission to see the screen. Open System Settings → Privacy & Security → Screen & System Audio Recording, switch on Teyrin, then restart Teyrin.";

const SCRIPT_TIMEOUT_MS = 20_000;
const FRONT_WAIT_TRIES = 20;
const FRONT_WAIT_MS = 150;

/** Terminals and script tools by bundle id: never opened (Rule 4). */
const BLOCKED_BUNDLE_IDS = new Set([
  "co.zeit.hyper",
  "com.apple.Automator",
  "com.apple.ScriptEditor2",
  "com.apple.shortcuts",
  "com.apple.Terminal",
  "com.github.wez.wezterm",
  "com.googlecode.iterm2",
  "com.mitchellh.ghostty",
  "dev.warp.Warp-Stable",
  "net.kovidgoyal.kitty",
  "org.alacritty",
]);
const TYPE_CHUNK = 200;

/** Shared JXA helpers: the frontmost window and the main display. */
const JXA_PRELUDE = String.raw`
const BLOCKED = ${JSON.stringify([...BLOCKED_BUNDLE_IDS])};
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']]);
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id *']]);
ObjC.bindFunction('AXUIElementSetAttributeValue', ['int', ['id', 'id', 'id']]);
ObjC.bindFunction('AXUIElementPerformAction', ['int', ['id', 'id']]);
ObjC.bindFunction('AXUIElementCopyElementAtPosition', ['int', ['id', 'float', 'float', 'id *']]);
function get(el, name) {
  const out = Ref();
  return $.AXUIElementCopyAttributeValue(el, $(name), out) === 0 ? out[0] : undefined;
}
function getText(el, name) {
  const value = get(el, name);
  const plain = value === undefined ? undefined : ObjC.unwrap(value);
  return typeof plain === 'string' ? plain : undefined;
}
// macOS describes a frame as "x:1.0 y:2.0 w:3.0 h:4.0".
function frameOf(el) {
  const value = get(el, 'AXFrame');
  const found = value && /x:(-?[\d.]+) y:(-?[\d.]+) w:([\d.]+) h:([\d.]+)/.exec(ObjC.unwrap(value.description) || '');
  return found ? { x: Number(found[1]), y: Number(found[2]), width: Number(found[3]), height: Number(found[4]) } : undefined;
}
// The window an app is working in, asked of the app directly.
function mainWindow(pid) {
  if (!pid) return undefined;
  const app = $.AXUIElementCreateApplication(pid);
  for (const name of ['AXFocusedWindow', 'AXMainWindow']) {
    const el = get(app, name);
    if (el && getText(el, 'AXRole') === 'AXWindow') return el;
  }
  const all = get(app, 'AXWindows');
  const first = all && all.count > 0 ? all.objectAtIndex(0) : undefined;
  return first && getText(first, 'AXRole') === 'AXWindow' ? first : undefined;
}
// The window of one process, or of whichever app is in front.
function frontWindow(aimed) {
  let app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (aimed) {
    app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(aimed);
    if (app.isNil() || app.terminated) app = undefined;
  }
  const name = app ? (ObjC.unwrap(app.localizedName) || '') : '';
  const pid = app ? app.processIdentifier : 0;
  let title = '';
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const direct = mainWindow(pid);
  const frame = direct && frameOf(direct);
  if (frame) {
    return { bounds: frame, processId: pid, processName: name, title: getText(direct, 'AXTitle') || '', uipiBlocked: false };
  }
  try {
    const proc = Application('System Events').processes.whose({ unixId: pid })[0];
    const w = proc.windows[0];
    title = w.name() || '';
    const p = w.position();
    const s = w.size();
    bounds = { x: p[0], y: p[1], width: s[0], height: s[1] };
  } catch (e) {}
  return { bounds: bounds, processId: pid, processName: name, title: title, uipiBlocked: false };
}
function mainDisplay() {
  const f = $.NSScreen.mainScreen.frame;
  return {
    x: Math.round(f.origin.x),
    y: 0,
    width: Math.round(f.size.width),
    height: Math.round(f.size.height),
    scale: $.NSScreen.mainScreen.backingScaleFactor,
    primary: true,
  };
}
function allDisplays() {
  const screens = $.NSScreen.screens;
  const count = screens ? screens.count : 0;
  if (count <= 0) return [mainDisplay()];
  const primary = screens.objectAtIndex(0);
  const primaryTopY = primary.frame.size.height;
  const out = [];
  for (let i = 0; i < count; i++) {
    const s = screens.objectAtIndex(i);
    const f = s.frame;
    out.push({
      x: Math.round(f.origin.x),
      y: Math.round(primaryTopY - (f.origin.y + f.size.height)),
      width: Math.round(f.size.width),
      height: Math.round(f.size.height),
      scale: s.backingScaleFactor,
      primary: i === 0,
    });
  }
  return out;
}
function needTrust() {
  if (!$.AXIsProcessTrusted()) throw new Error('ACCESSIBILITY');
}
// Input never goes to a terminal, however it came to be the one in use.
function needInput(aimed) {
  needTrust();
  const app = aimed
    ? $.NSRunningApplication.runningApplicationWithProcessIdentifier(aimed)
    : $.NSWorkspace.sharedWorkspace.frontmostApplication;
  const id = app && !app.isNil() ? ObjC.unwrap(app.bundleIdentifier) : '';
  if (BLOCKED.indexOf(id) >= 0) throw new Error('TERMINAL_APP');
}
`;

const GEOMETRY_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  return JSON.stringify({
    display: mainDisplay(),
    displays: allDisplays(),
    trusted: !!$.AXIsProcessTrusted(),
    screenRecording: typeof $.CGPreflightScreenCaptureAccess === 'function' ? !!$.CGPreflightScreenCaptureAccess() : true,
    window: frontWindow(),
  });
}`;

/**
 * For working in an app that is not in front, through the interfaces macOS
 * provides for it: Accessibility actions first, then events addressed to that
 * one process. The owner's pointer, keyboard and front window are left alone.
 */
const AIMED_PRELUDE = `${JXA_PRELUDE}
function windowNumber(pid) {
  let best;
  try {
    const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0)));
    for (const w of all) {
      if (w.kCGWindowOwnerPID !== pid || w.kCGWindowLayer !== 0) continue;
      const area = w.kCGWindowBounds.Width * w.kCGWindowBounds.Height * (w.kCGWindowIsOnscreen ? 100 : 1);
      if (!best || area > best.area) best = { area: area, id: w.kCGWindowNumber };
    }
  } catch (e) {}
  return best ? best.id : 0;
}
function answer(pid, how) {
  return JSON.stringify(Object.assign(frontWindow(pid), { how: how }));
}
`;

const AIMED_WINDOW_SCRIPT = `${AIMED_PRELUDE}
function run(argv) {
  const pid = Number(argv[0]);
  return JSON.stringify(Object.assign(frontWindow(pid), { windowId: windowNumber(pid) }));
}`;

const AIMED_CLICK_SCRIPT = `${AIMED_PRELUDE}
function run(argv) {
  needInput(Number(argv[4]));
  const x = Number(argv[0]);
  const y = Number(argv[1]);
  const count = Number(argv[3]) === 2 ? 2 : 1;
  const pid = Number(argv[4]);
  const app = $.AXUIElementCreateApplication(pid);
  if (count === 1 && argv[2] !== 'middle') {
    const hit = Ref();
    let el = $.AXUIElementCopyElementAtPosition(app, x, y, hit) === 0 ? hit[0] : undefined;
    const wanted = argv[2] === 'right' ? 'AXShowMenu' : 'AXPress';
    for (let up = 0; el && up < 4; up++) {
      const role = getText(el, 'AXRole');
      if (!role || role === 'AXWindow' || role === 'AXApplication') break;
      if (argv[2] === 'left' && /^AX(TextField|TextArea|SearchField|ComboBox)$/.test(role)) {
        if ($.AXUIElementSetAttributeValue(el, $('AXFocused'), $(true)) === 0) {
          delay(0.05);
          return answer(pid, 'focused');
        }
        break;
      }
      if ($.AXUIElementPerformAction(el, $(wanted)) === 0) {
        delay(0.15);
        return answer(pid, 'pressed');
      }
      el = get(el, 'AXParent');
    }
  }
  const number = windowNumber(pid);
  const kinds = { left: [1, 2, 0], right: [3, 4, 1], middle: [25, 26, 2] };
  const k = kinds[argv[2]] || kinds.left;
  const post = (type, clicks) => {
    const event = $.CGEventCreateMouseEvent(null, type, { x: x, y: y }, k[2]);
    $.CGEventSetIntegerValueField(event, 1, clicks);
    $.CGEventSetIntegerValueField(event, 91, number);
    $.CGEventSetIntegerValueField(event, 92, number);
    $.CGEventPostToPid(pid, event);
    delay(0.02);
  };
  post(5, 0);
  for (let i = 1; i <= count; i++) {
    post(k[0], i);
    post(k[1], i);
  }
  delay(0.15);
  return answer(pid, 'sent');
}`;

const AIMED_SCROLL_SCRIPT = `${AIMED_PRELUDE}
function run(argv) {
  needInput(Number(argv[4]));
  const pid = Number(argv[4]);
  const win = frontWindow(pid).bounds;
  const x = argv[2] !== '' ? Number(argv[2]) : win.x + win.width / 2;
  const y = argv[3] !== '' ? Number(argv[3]) : win.y + win.height / 2;
  const event = $.CGEventCreateScrollWheelEvent2(null, 0, 2, Number(argv[0]), Number(argv[1]), 0);
  $.CGEventSetLocation(event, { x: x, y: y });
  $.CGEventSetIntegerValueField(event, 91, windowNumber(pid));
  $.CGEventSetIntegerValueField(event, 92, windowNumber(pid));
  $.CGEventPostToPid(pid, event);
  delay(0.1);
  return answer(pid, 'sent');
}`;

/** "front" when the app will not take text while another app is in front. */
const AIMED_TYPE_SCRIPT = `${AIMED_PRELUDE}
function run(argv) {
  needInput(Number(argv[1]));
  const pid = Number(argv[1]);
  const field = get($.AXUIElementCreateApplication(pid), 'AXFocusedUIElement');
  if (!field) return answer(pid, 'front');
  const before = getText(field, 'AXValue');
  if ($.AXUIElementSetAttributeValue(field, $('AXSelectedText'), $(argv[0])) !== 0) return answer(pid, 'front');
  delay(0.05);
  // Some apps accept the text and then ignore it.
  const after = getText(field, 'AXValue');
  if (after === undefined || after === before) return answer(pid, 'front');
  return answer(pid, 'typed');
}`;

const AIMED_KEY_SCRIPT = `${AIMED_PRELUDE}
function run(argv) {
  needInput(Number(argv[2]));
  const pid = Number(argv[2]);
  for (const down of [true, false]) {
    const event = $.CGEventCreateKeyboardEvent(null, Number(argv[0]), down);
    $.CGEventSetFlags(event, Number(argv[1]));
    $.CGEventPostToPid(pid, event);
  }
  delay(0.1);
  return answer(pid, 'sent');
}`;

const DRAG_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  needInput();
  const [x1, y1, x2, y2] = argv.map(Number);
  const post = (type, x, y) => $.CGEventPost(0, $.CGEventCreateMouseEvent(null, type, { x: x, y: y }, 0));
  post(5, x1, y1);
  delay(0.05);
  post(1, x1, y1);
  try {
    for (let i = 1; i <= 20; i++) {
      delay(0.015);
      post(6, x1 + ((x2 - x1) * i) / 20, y1 + ((y2 - y1) * i) / 20);
    }
    delay(0.1);
  } finally {
    // Never leave the button held down.
    post(2, x2, y2);
  }
  delay(0.15);
  return JSON.stringify(frontWindow());
}`;

/**
 * Draws a capture where it sits on the display, one pixel to a point, so a
 * place in the picture is the place to click; or a close-up of part of it.
 */
export const COMPOSE_SCRIPT = String.raw`
ObjC.import('AppKit');
function run(argv) {
  const spec = JSON.parse(argv[2]);
  const image = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
  if (image.isNil()) throw new Error('The picture could not be read.');
  const view = spec.region || { x: 0, y: 0, width: spec.display.width, height: spec.display.height };
  const zoom = spec.region ? Math.max(1, Math.min(4, 1200 / view.width)) : 1;
  const width = Math.round(view.width * zoom);
  const height = Math.round(view.height * zoom);
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, width, height, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
  $.NSColor.colorWithCalibratedWhiteAlpha(0.5, 1).set;
  $.NSRectFill($.NSMakeRect(0, 0, width, height));
  const at = spec.at;
  image.drawInRectFromRectOperationFraction(
    $.NSMakeRect((at.x - view.x) * zoom, height - (at.y - view.y + at.height) * zoom, at.width * zoom, at.height * zoom),
    $.NSZeroRect, 2, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  const png = rep.representationUsingTypeProperties(4, $({}));
  if (!png.writeToFileAtomically($(argv[1]), true)) throw new Error('The picture could not be saved.');
  return JSON.stringify({ height: height, width: width });
}`;

/** Finds an installed app by name: its path, bundle id and display name. */
const RESOLVE_APP_SCRIPT = String.raw`
ObjC.import('AppKit');
function run(argv) {
  const path = ObjC.unwrap($.NSWorkspace.sharedWorkspace.fullPathForApplication(argv[0]));
  if (!path) throw new Error('APP_NOT_FOUND');
  const b = $.NSBundle.bundleWithPath(path);
  const info = (key) => (b && !b.isNil() ? ObjC.unwrap(b.objectForInfoDictionaryKey(key)) || '' : '');
  return JSON.stringify({
    bundleId: b && !b.isNil() ? ObjC.unwrap(b.bundleIdentifier) || '' : '',
    name: info('CFBundleDisplayName') || info('CFBundleName'),
    path: path,
  });
}`;

/** The front window and the process ids running a bundle id. */
const FRONT_FOR_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  const pids = [];
  if (argv[0]) {
    const list = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]);
    for (let i = 0; i < list.count; i++) pids.push(list.objectAtIndex(i).processIdentifier);
  }
  const aimed = argv[1] === 'background' ? pids.map((pid) => frontWindow(pid)).find((w) => w.bounds.width > 0) : undefined;
  return JSON.stringify({ aimed: aimed, pids: pids, window: frontWindow() });
}`;

/** Whether a process is still running, its app path, and the front window. */
const APP_FOR_PID_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
  if (!app || app.isNil() || app.terminated) return JSON.stringify({ running: false, window: frontWindow() });
  const url = app.bundleURL;
  return JSON.stringify({
    bundleId: ObjC.unwrap(app.bundleIdentifier) || '',
    path: url && !url.isNil() ? ObjC.unwrap(url.path) || '' : '',
    running: true,
    window: frontWindow(),
  });
}`;

/**
 * Brings one process forward by its id. Two copies of the same app (the
 * owner's Teyrin and a test copy) share a bundle, so "open -a" cannot pick
 * between them; the process id can.
 */
export const ACTIVATE_PID_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  const pid = Number(argv[0]);
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!app || app.isNil() || app.terminated) return JSON.stringify({ running: false, window: frontWindow() });
  app.activateWithOptions(3);
  delay(0.2);
  let window = frontWindow();
  if (window.processId !== pid) {
    try {
      const procs = Application('System Events').processes.whose({ unixId: pid });
      if (procs.length > 0) procs[0].frontmost = true;
      delay(0.2);
      window = frontWindow();
    } catch (e) {}
  }
  return JSON.stringify({ running: true, window: window });
}`;

const CLICK_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  needInput();
  const x = Number(argv[0]);
  const y = Number(argv[1]);
  const kinds = { left: [1, 2, 0], right: [3, 4, 1], middle: [25, 26, 2] };
  const k = kinds[argv[2]] || kinds.left;
  const count = Number(argv[3]) === 2 ? 2 : 1;
  const pt = { x: x, y: y };
  $.CGEventPost(0, $.CGEventCreateMouseEvent(null, 5, pt, 0));
  delay(0.03);
  for (let i = 1; i <= count; i++) {
    const down = $.CGEventCreateMouseEvent(null, k[0], pt, k[2]);
    $.CGEventSetIntegerValueField(down, 1, i);
    $.CGEventPost(0, down);
    const up = $.CGEventCreateMouseEvent(null, k[1], pt, k[2]);
    $.CGEventSetIntegerValueField(up, 1, i);
    $.CGEventPost(0, up);
    delay(0.03);
  }
  delay(0.15);
  return JSON.stringify(frontWindow());
}`;

const SCROLL_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  needInput();
  const dy = Number(argv[0]);
  const dx = Number(argv[1]);
  if (argv[2] !== '') {
    $.CGEventPost(0, $.CGEventCreateMouseEvent(null, 5, { x: Number(argv[2]), y: Number(argv[3]) }, 0));
    delay(0.03);
  }
  $.CGEventPost(0, $.CGEventCreateScrollWheelEvent2(null, 0, 2, dy, dx, 0));
  delay(0.1);
  return JSON.stringify(frontWindow());
}`;

const TYPE_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  needInput();
  Application('System Events').keystroke(argv[0]);
  delay(0.05);
  return JSON.stringify(frontWindow());
}`;

const KEY_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  needInput();
  const using = argv[2] ? argv[2].split(',') : [];
  const se = Application('System Events');
  if (argv[0] === 'code') se.keyCode(Number(argv[1]), { using: using });
  else se.keystroke(argv[1], { using: using });
  delay(0.1);
  return JSON.stringify(frontWindow());
}`;

/**
 * Reads the front window's controls and its visible text (labels, results,
 * displays such as Calculator's answer), so text-only models can read what
 * is on screen without a screenshot. Text is capped at a third of the budget
 * so controls are never crowded out.
 */
export const INSPECT_SCRIPT = `${JXA_PRELUDE}
function run(argv) {
  needTrust();
  const maxDepth = Number(argv[0]);
  const maxElements = Number(argv[1]);
  const interactive = { AXButton: 1, AXCheckBox: 1, AXComboBox: 1, AXDisclosureTriangle: 1, AXIncrementor: 1, AXLink: 1, AXMenuButton: 1, AXMenuItem: 1, AXPopUpButton: 1, AXRadioButton: 1, AXSearchField: 1, AXSecureTextField: 1, AXSlider: 1, AXTab: 1, AXTextArea: 1, AXTextField: 1, AXCell: 1, AXRow: 1 };
  const textRoles = { AXStaticText: 1 };
  const maxText = Math.max(20, Math.floor(maxElements / 3));
  let textCount = 0;
  const out = [];
  let truncated = false;
  const win = frontWindow(Number(argv[2] || 0));
  const done = () => JSON.stringify({ elements: out, truncated: truncated, window: win, display: mainDisplay(), displays: allDisplays() });
  function note(role, depth, frame, rest) {
    out.push(Object.assign({
      bounds: frame,
      center: { x: Math.round(frame.x + frame.width / 2), y: Math.round(frame.y + frame.height / 2) },
      controlType: role.replace(/^AX/, ''),
      depth: depth,
      index: out.length + 1,
    }, rest));
  }
  const direct = mainWindow(win.processId);
  if (direct) {
    const words = (el, names) => {
      for (const n of names) { const t = getText(el, n); if (t && t.trim()) return t.trim().slice(0, 160); }
      return '';
    };
    const deadline = Date.now() + 6000;
    const look = (el, depth) => {
      if (depth > maxDepth) return;
      const kids = get(el, 'AXVisibleChildren') || get(el, 'AXChildren');
      for (let i = 0; kids && i < kids.count; i++) {
        if (out.length >= maxElements || Date.now() > deadline) { truncated = true; return; }
        const k = kids.objectAtIndex(i);
        const role = getText(k, 'AXRole') || '';
        const text = textRoles[role] && textCount < maxText;
        const frame = text || interactive[role] ? frameOf(k) : undefined;
        if (frame && frame.width > 0 && frame.height > 0) {
          if (text) {
            const said = words(k, ['AXValue', 'AXTitle', 'AXDescription']);
            if (said) { textCount += 1; note('StaticText', depth, frame, { enabled: true, isPassword: false, name: said }); }
          } else {
            const secret = role === 'AXSecureTextField' || getText(k, 'AXSubrole') === 'AXSecureTextField';
            const on = get(k, 'AXEnabled');
            // A password box is never read.
            note(role, depth, frame, { enabled: on === undefined || !!ObjC.unwrap(on), isPassword: secret, name: secret ? '' : words(k, ['AXTitle', 'AXDescription', 'AXValue', 'AXPlaceholderValue', 'AXHelp']) });
          }
        }
        look(k, depth + 1);
      }
    };
    look(direct, 1);
    if (out.length > 0) return done();
  }
  let root;
  try {
    root = Application('System Events').processes.whose({ unixId: win.processId })[0].windows[0];
    root.name();
  } catch (e) {
    return JSON.stringify({ elements: [], truncated: false, window: win, display: mainDisplay(), displays: allDisplays() });
  }
  function walk(el, depth) {
    if (depth > maxDepth) return;
    let kids = [];
    try { kids = el.uiElements(); } catch (e) { return; }
    for (let i = 0; i < kids.length; i++) {
      if (out.length >= maxElements) { truncated = true; return; }
      const k = kids[i];
      let p = {};
      try { p = k.properties(); } catch (e) { continue; }
      const role = String(p.role || '');
      const visible = p.position && p.size && p.size[0] > 0 && p.size[1] > 0;
      if (textRoles[role] && visible && textCount < maxText) {
        const text = String(p.value || p.name || p.description || '').trim().slice(0, 160);
        if (text && text !== 'text') {
          textCount += 1;
          out.push({
            bounds: { x: p.position[0], y: p.position[1], width: p.size[0], height: p.size[1] },
            center: { x: Math.round(p.position[0] + p.size[0] / 2), y: Math.round(p.position[1] + p.size[1] / 2) },
            controlType: 'StaticText',
            depth: depth,
            enabled: true,
            index: out.length + 1,
            isPassword: false,
            name: text,
          });
        }
      } else if (interactive[role] && visible) {
        const name = String(p.name || p.description || p.title || p.value || '').slice(0, 160);
        out.push({
          bounds: { x: p.position[0], y: p.position[1], width: p.size[0], height: p.size[1] },
          center: { x: Math.round(p.position[0] + p.size[0] / 2), y: Math.round(p.position[1] + p.size[1] / 2) },
          controlType: role.replace(/^AX/, ''),
          depth: depth,
          enabled: p.enabled !== false,
          index: out.length + 1,
          isPassword: role === 'AXSecureTextField' || p.subrole === 'AXSecureTextField',
          name: role === 'AXSecureTextField' || p.subrole === 'AXSecureTextField' ? '' : name,
        });
      }
      walk(k, depth + 1);
    }
  }
  walk(root, 1);
  return done();
}`;

/** macOS virtual key codes for the named keys parseKeyCombo produces. */
const MAC_KEY_CODES: Readonly<Record<string, number>> = {
  Backspace: 51,
  Delete: 117,
  Down: 125,
  End: 119,
  Enter: 36,
  Escape: 53,
  F1: 122,
  F2: 120,
  F3: 99,
  F4: 118,
  F5: 96,
  F6: 97,
  F7: 98,
  F8: 100,
  F9: 101,
  F10: 109,
  F11: 103,
  F12: 111,
  Home: 115,
  Insert: 114,
  Left: 123,
  PageDown: 121,
  PageUp: 116,
  Right: 124,
  Space: 49,
  Tab: 48,
  Up: 126,
};

const MAC_MODIFIERS: Readonly<Record<string, string>> = {
  Alt: "option down",
  Ctrl: "control down",
  Shift: "shift down",
  Win: "command down",
};

/** Letter and digit keys, which sit in the same place on Latin layouts. */
const MAC_CHARACTER_CODES: Readonly<Record<string, number>> = {
  a: 0,
  s: 1,
  d: 2,
  f: 3,
  h: 4,
  g: 5,
  z: 6,
  x: 7,
  c: 8,
  v: 9,
  b: 11,
  q: 12,
  w: 13,
  e: 14,
  r: 15,
  y: 16,
  t: 17,
  "1": 18,
  "2": 19,
  "3": 20,
  "4": 21,
  "6": 22,
  "5": 23,
  "9": 25,
  "7": 26,
  "8": 28,
  "0": 29,
  o: 31,
  u: 32,
  i: 34,
  p: 35,
  l: 37,
  j: 38,
  k: 40,
  n: 45,
  m: 46,
};
const MAC_MODIFIER_FLAGS: Readonly<Record<string, number>> = {
  Alt: 0x80000,
  Ctrl: 0x40000,
  Shift: 0x20000,
  Win: 0x100000,
};

/** A key press as a key code and flags, or undefined when it has no code. */
export function macKeyEvent(
  command: ComputerKeyCommandV1,
): { readonly code: number; readonly flags: number } | undefined {
  const code =
    MAC_KEY_CODES[command.key] ??
    MAC_CHARACTER_CODES[command.key.toLowerCase()];
  if (code === undefined) return undefined;
  return {
    code,
    flags: command.modifiers.reduce(
      (flags, modifier) => flags | (MAC_MODIFIER_FLAGS[modifier] ?? 0),
      0,
    ),
  };
}

/** How a parsed key combo is sent through System Events on macOS. */
export function macKeyStroke(command: ComputerKeyCommandV1): {
  readonly kind: "code" | "char";
  readonly value: string;
  readonly using: readonly string[];
} {
  const using = command.modifiers.map((modifier) => MAC_MODIFIERS[modifier]!);
  const code = MAC_KEY_CODES[command.key];
  if (code !== undefined) {
    return { kind: "code", using, value: String(code) };
  }
  if (/^F\d+$/u.test(command.key)) {
    throw new TypeError(`${command.key} is not available on this Mac.`);
  }
  return { kind: "char", using, value: command.key.toLowerCase() };
}

/** Converts a Windows-style wheel delta (120 per notch) to macOS pixels. */
export function macScrollPixels(delta: number): number {
  return Math.round((delta / 120) * 40);
}

function defaultRunCommand(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: SCRIPT_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || error.message).trim()));
          return;
        }
        resolve();
      },
    );
  });
}

export interface MacDisplayV1 {
  readonly height: number;
  readonly primary?: boolean;
  readonly scale: number;
  readonly width: number;
  readonly x?: number;
  readonly y?: number;
}

export function monitorsFor(
  display: MacDisplayV1,
  displays?: readonly MacDisplayV1[],
): readonly MonitorBoundsV1[] {
  const source =
    displays && displays.length > 0
      ? displays
      : [{ ...display, primary: true }];
  return source.map((item, idx) => {
    const bounds = {
      height: item.height,
      width: item.width,
      x: item.x ?? 0,
      y: item.y ?? 0,
    };
    // macOS CoreGraphics coordinates and point-scaled screenshots both address Cocoa points (1:1).
    const dpiScale = 1;
    return {
      dpiScale,
      id: idx === 0 ? "main" : `display-${idx + 1}`,
      logicalBounds: bounds,
      name: idx === 0 ? "Main display" : `Display ${idx + 1}`,
      physicalBounds: bounds,
      primary: item.primary ?? idx === 0,
    };
  });
}

function friendlyError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/ACCESSIBILITY|not allowed assistive|-1719|-25211/iu.test(message)) {
    return new Error(MAC_ACCESSIBILITY_HELP);
  }
  if (/TERMINAL_APP/u.test(message)) {
    return new Error(
      "Teyrin does not type or click in terminals or script tools. Commands run from the Code screen instead.",
    );
  }
  if (/not authorized to send Apple events|-1743/iu.test(message)) {
    return new Error(
      "Teyrin needs permission to control System Events. Open System Settings → Privacy & Security → Automation, allow Teyrin to control System Events, then try again.",
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export function createMacComputerDriver(
  options: MacComputerDriverOptionsV1 = {},
): ComputerControlDriverV1 {
  const platform = options.platform ?? process.platform;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const readPng = options.readPng ?? ((path: string) => readFile(path));
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  return {
    async launch(signal) {
      const helper = options.runScript ? undefined : createMacScriptHelper();
      const runScript = options.runScript ?? helper!.run;
      if (platform !== "darwin") {
        throw new Error(
          `macOS Computer Control is only available on macOS; current platform is "${platform}".`,
        );
      }
      const probe = JSON.parse(
        await runScript(GEOMETRY_SCRIPT, [], signal).catch((error: unknown) => {
          helper?.dispose();
          throw error;
        }),
      ) as {
        readonly display: MacDisplayV1;
        readonly screenRecording: boolean;
        readonly trusted: boolean;
      };
      if (!probe.trusted) {
        helper?.dispose();
        throw new Error(MAC_ACCESSIBILITY_HELP);
      }
      let closed = false;
      /** The process Teyrin is working in without bringing it forward. */
      let aimed: number | undefined;

      const call = async (
        script: string,
        args: readonly string[],
        callSignal?: AbortSignal,
      ): Promise<string> => {
        if (closed) throw new Error("Computer control session is closed.");
        try {
          return await runScript(script, args, callSignal);
        } catch (error) {
          throw friendlyError(error);
        }
      };

      const action = async (
        name: string,
        script: string,
        args: readonly string[],
        callSignal?: AbortSignal,
        detail?: string,
      ): Promise<ComputerActionResultV1> => {
        const window = JSON.parse(
          await call(script, args, callSignal),
        ) as ComputerWindowInfoV1;
        return {
          action: name,
          applied: true,
          ...(detail ? { detail } : {}),
          uipiBlocked: false,
          window,
        };
      };

      const aimedAction = async (
        name: string,
        script: string,
        args: readonly string[],
        callSignal?: AbortSignal,
        detail?: string,
      ): Promise<ComputerActionResultV1 & { readonly how: string }> => {
        const { how, ...window } = JSON.parse(
          await call(script, [...args, String(aimed)], callSignal),
        ) as ComputerWindowInfoV1 & { readonly how: string };
        return {
          action: name,
          applied: true,
          ...(detail ? { detail } : {}),
          how,
          uipiBlocked: false,
          window,
        };
      };

      /**
       * For the few steps an app only takes while in front: brings it
       * forward, does them, and gives the owner back the app they were in.
       */
      const brieflyInFront = async <T>(
        run: () => Promise<T>,
        callSignal?: AbortSignal,
      ): Promise<T> => {
        const target = aimed;
        if (target === undefined) return run();
        const { window: before } = JSON.parse(
          await call(FRONT_FOR_SCRIPT, [""], callSignal),
        ) as { window: ComputerWindowInfoV1 };
        const now = await session.focusProcess!(target, callSignal);
        // Never let the keys land in whatever else is in front.
        if (now.processId !== target) {
          throw new Error(
            "The app could not be brought forward, so nothing was sent.",
          );
        }
        try {
          return await run();
        } finally {
          if (before.processId !== target && !callSignal?.aborted) {
            await call(
              ACTIVATE_PID_SCRIPT,
              [String(before.processId)],
              callSignal,
            ).catch(() => undefined);
          }
        }
      };

      /**
       * Opens an app bundle through Launch Services, which brings it to the
       * front even while Teyrin is the active app, then waits until one of
       * the accepted processes owns the front window.
       */
      const bringForward = async (
        path: string,
        isTarget: (window: ComputerWindowInfoV1, pids: number[]) => boolean,
        bundleId: string,
        callSignal?: AbortSignal,
      ): Promise<ComputerWindowInfoV1> => {
        await runCommand("/usr/bin/open", ["-a", path], callSignal);
        let window: ComputerWindowInfoV1 | undefined;
        for (let attempt = 0; attempt < FRONT_WAIT_TRIES; attempt += 1) {
          if (callSignal?.aborted) break;
          const front = JSON.parse(
            await call(FRONT_FOR_SCRIPT, [bundleId], callSignal),
          ) as { pids: number[]; window: ComputerWindowInfoV1 };
          window = front.window;
          if (isTarget(front.window, front.pids)) return front.window;
          await sleep(FRONT_WAIT_MS);
        }
        if (!window) throw new Error("The app did not come to the front.");
        return window;
      };

      const session: ComputerControlSessionDriverV1 = {
        isAlive: () => !closed,
        async openApp(command, callSignal) {
          let app: { bundleId: string; name: string; path: string };
          try {
            app = JSON.parse(
              await call(RESOLVE_APP_SCRIPT, [command.name], callSignal),
            ) as typeof app;
          } catch (error) {
            if (
              error instanceof Error &&
              /APP_NOT_FOUND/u.test(error.message)
            ) {
              throw new Error(
                `There is no app called "${command.name}" on this Mac.`,
                { cause: error },
              );
            }
            throw error;
          }
          if (BLOCKED_BUNDLE_IDS.has(app.bundleId)) {
            throw new Error(
              `Teyrin does not open terminals or script tools (${app.name || command.name}). Commands run from the Code screen instead.`,
            );
          }
          if (command.background) {
            await runCommand(
              "/usr/bin/open",
              ["-g", "-a", app.path],
              callSignal,
            );
            for (let attempt = 0; attempt < FRONT_WAIT_TRIES; attempt += 1) {
              if (callSignal?.aborted) break;
              const now = JSON.parse(
                await call(
                  FRONT_FOR_SCRIPT,
                  [app.bundleId, "background"],
                  callSignal,
                ),
              ) as { aimed?: ComputerWindowInfoV1 };
              if (now.aimed) {
                aimed = now.aimed.processId;
                return {
                  action: "open_app",
                  applied: true,
                  detail: app.name || command.name,
                  uipiBlocked: false,
                  window: now.aimed,
                };
              }
              await sleep(FRONT_WAIT_MS);
            }
            // No window showed itself from behind: bring it forward instead.
          }
          aimed = undefined;
          const window = await bringForward(
            app.path,
            (front, pids) => pids.includes(front.processId),
            app.bundleId,
            callSignal,
          );
          return {
            action: "open_app",
            applied: true,
            detail: app.name || command.name,
            uipiBlocked: false,
            window,
          };
        },
        async aimAt(processId, callSignal) {
          aimed = undefined;
          if (processId === undefined) return undefined;
          const { windowId, ...window } = JSON.parse(
            await call(AIMED_WINDOW_SCRIPT, [String(processId)], callSignal),
          ) as ComputerWindowInfoV1 & { readonly windowId: number };
          if (window.bounds.width <= 0 || windowId === 0) return undefined;
          aimed = processId;
          return window;
        },
        async focusProcess(processId, callSignal) {
          const state = JSON.parse(
            await call(APP_FOR_PID_SCRIPT, [String(processId)], callSignal),
          ) as {
            bundleId?: string;
            path?: string;
            running: boolean;
            window: ComputerWindowInfoV1;
          };
          if (!state.running || state.window.processId === processId) {
            return state.window;
          }
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (callSignal?.aborted) break;
            const activated = JSON.parse(
              await call(ACTIVATE_PID_SCRIPT, [String(processId)], callSignal),
            ) as { running: boolean; window: ComputerWindowInfoV1 };
            if (
              !activated.running ||
              activated.window.processId === processId
            ) {
              return activated.window;
            }
            await sleep(FRONT_WAIT_MS);
          }
          if (!state.path) return state.window;
          return bringForward(
            state.path,
            (front) => front.processId === processId,
            state.bundleId ?? "",
            callSignal,
          );
        },
        async close() {
          closed = true;
          helper?.dispose();
        },
        async drag(command, callSignal) {
          return brieflyInFront(
            () =>
              action(
                "drag",
                DRAG_SCRIPT,
                [command.fromX, command.fromY, command.toX, command.toY].map(
                  (value) => String(Math.round(value)),
                ),
                callSignal,
              ),
            callSignal,
          );
        },
        async click(command, callSignal) {
          const args = [
            String(Math.round(command.physicalX)),
            String(Math.round(command.physicalY)),
            command.button,
            String(command.clickCount),
          ];
          return aimed === undefined
            ? action("click", CLICK_SCRIPT, args, callSignal)
            : aimedAction("click", AIMED_CLICK_SCRIPT, args, callSignal);
        },
        async scroll(command, callSignal) {
          const hasPoint =
            command.physicalX !== undefined && command.physicalY !== undefined;
          const args = [
            String(macScrollPixels(command.deltaY)),
            String(macScrollPixels(command.deltaX)),
            hasPoint ? String(Math.round(command.physicalX!)) : "",
            hasPoint ? String(Math.round(command.physicalY!)) : "",
          ];
          return aimed === undefined
            ? action("scroll", SCROLL_SCRIPT, args, callSignal)
            : aimedAction("scroll", AIMED_SCROLL_SCRIPT, args, callSignal);
        },
        async typeText(command, callSignal) {
          if (aimed !== undefined) {
            const typed = await aimedAction(
              "type",
              AIMED_TYPE_SCRIPT,
              [command.text],
              callSignal,
            );
            if (typed.how !== "front") return typed;
            return brieflyInFront(async () => {
              const target = aimed;
              aimed = undefined;
              try {
                return await session.typeText(command, callSignal);
              } finally {
                aimed = target;
              }
            }, callSignal);
          }
          let result: ComputerActionResultV1 | undefined;
          for (let i = 0; i < command.text.length; i += TYPE_CHUNK) {
            if (callSignal?.aborted) break;
            result = await action(
              "type",
              TYPE_SCRIPT,
              [command.text.slice(i, i + TYPE_CHUNK)],
              callSignal,
            );
          }
          return (
            result ?? (await action("type", TYPE_SCRIPT, [""], callSignal))
          );
        },
        async pressKey(command, callSignal) {
          const stroke = macKeyStroke(command);
          if (aimed !== undefined) {
            const event = macKeyEvent(command);
            if (event) {
              return aimedAction(
                "key",
                AIMED_KEY_SCRIPT,
                [String(event.code), String(event.flags)],
                callSignal,
                command.combo,
              );
            }
          }
          return brieflyInFront(
            () =>
              action(
                "key",
                KEY_SCRIPT,
                [stroke.kind, stroke.value, stroke.using.join(",")],
                callSignal,
                command.combo,
              ),
            callSignal,
          );
        },
        async inspectUi(inspectOptions, callSignal) {
          const raw = JSON.parse(
            await call(
              INSPECT_SCRIPT,
              [
                String(inspectOptions?.maxDepth ?? 6),
                String(inspectOptions?.maxElements ?? 80),
                String(aimed ?? 0),
              ],
              callSignal,
            ),
          ) as {
            readonly display: MacDisplayV1;
            readonly displays?: readonly MacDisplayV1[];
            readonly elements: ComputerUiaElementV1[];
            readonly truncated: boolean;
            readonly window: ComputerWindowInfoV1;
          };
          const monitors = monitorsFor(raw.display, raw.displays);
          const virtualDesktop = computeVirtualDesktopBounds(monitors);
          const inspection: ComputerUiInspectionV1 = {
            capturedAt: new Date().toISOString(),
            elements: raw.elements,
            monitors,
            truncated: raw.truncated,
            virtualDesktop,
            window: raw.window,
          };
          return inspection;
        },
        async screenshot(screenshotOptions, callSignal) {
          const geometry = JSON.parse(
            await call(GEOMETRY_SCRIPT, [], callSignal),
          ) as {
            readonly display: MacDisplayV1;
            readonly displays?: readonly MacDisplayV1[];
            readonly screenRecording: boolean;
            readonly window: ComputerWindowInfoV1;
          };
          if (!geometry.screenRecording) {
            throw new Error(MAC_SCREEN_RECORDING_HELP);
          }
          const { display } = geometry;
          let window = geometry.window;
          let windowId = 0;
          if (aimed !== undefined && screenshotOptions?.scope !== "screen") {
            const found = JSON.parse(
              await call(AIMED_WINDOW_SCRIPT, [String(aimed)], callSignal),
            ) as ComputerWindowInfoV1 & { readonly windowId: number };
            const { x, y } = found.bounds;
            // Only a window on the main display can be shown in place.
            if (x < display.width && y < display.height && x >= 0 && y >= 0) {
              ({ windowId, ...window } = found);
            }
          }
          const dir = await mkdtemp(join(tmpdir(), "teyrin-shot-"));
          try {
            const raw = join(dir, "screen.png");
            const placed = join(dir, "placed.png");
            await runCommand(
              "/usr/sbin/screencapture",
              windowId > 0
                ? ["-x", "-o", "-t", "png", "-l", String(windowId), raw]
                : ["-x", "-m", "-t", "png", raw],
              callSignal,
            );
            const size = JSON.parse(
              await call(
                COMPOSE_SCRIPT,
                [
                  raw,
                  placed,
                  JSON.stringify({
                    at:
                      windowId > 0
                        ? window.bounds
                        : {
                            height: display.height,
                            width: display.width,
                            x: 0,
                            y: 0,
                          },
                    display,
                    region: screenshotOptions?.region,
                  }),
                ],
                callSignal,
              ),
            ) as { readonly height: number; readonly width: number };
            const png = await readPng(placed);
            const monitors = monitorsFor(display, geometry.displays);
            const virtualDesktop = computeVirtualDesktopBounds(monitors);
            const shot: ComputerRawScreenshotV1 = {
              height: size.height,
              monitors,
              png,
              virtualDesktop,
              width: size.width,
              window,
            };
            return shot;
          } finally {
            await rm(dir, { force: true, recursive: true }).catch(
              () => undefined,
            );
          }
        },
      };
      return session;
    },
  };
}
