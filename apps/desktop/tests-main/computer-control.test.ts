import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  INSPECT_SCRIPT,
  MAC_ACCESSIBILITY_HELP,
  createMacComputerDriver,
  macKeyStroke,
  macScrollPixels,
  monitorsFor,
} from "../src/main/computer-control-macos.js";

import { TrustedActionRepositoryV1 } from "@teyrin/actions";
import { LocalStateStore } from "@teyrin/local-state";
import type { BrowserWindowConstructorOptions } from "electron";

import {
  buildWindowsComputerHelperScript,
  clampToVirtualDesktop,
  ComputerControlManagerV1,
  ComputerControlStoppedError,
  ComputerCoordinateOutOfBoundsError,
  ComputerTargetMismatchError,
  computeVirtualDesktopBounds,
  createWindowsPersistentComputerDriver,
  EphemeralScreenshotStoreV1,
  formatKeyComboForDisplay,
  logicalToPhysicalPoint,
  normalizeToVirtualDesktopAbsolute,
  parseKeyCombo,
  physicalToLogicalPoint,
  resolvePointToAbsolute,
  type ComputerActionResultV1,
  type ComputerClickCommandV1,
  type ComputerControlDriverV1,
  type ComputerControlSessionDriverV1,
  type ComputerControlStateV1,
  type ComputerKeyCommandV1,
  type ComputerScrollCommandV1,
  type ComputerTypeCommandV1,
  type ComputerUiInspectionV1,
  type ComputerWindowInfoV1,
  type MonitorBoundsV1,
} from "../src/main/computer-control.js";
import {
  buildComputerTools,
  containsSecretPattern,
  UNTRUSTED_DESKTOP_UI_BANNER,
} from "../src/main/computer-tools.js";
import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import {
  CONTROL_STOP_FALLBACK_GUIDANCE,
  CONTROL_STOP_TRIGGER_URL,
  ControlStopOverlayV1,
  createControlStopOverlayMarkup,
  defaultControlStopAccelerator,
  defaultControlStopHotkeyLabel,
  type ControlStopOverlayWindowLikeV1,
} from "../src/main/control-stop-overlay.js";
import {
  ToolWriteGate,
  type ToolApprovalDecisionV1,
} from "../src/main/tool-approval.js";

/* ====================================================================== */
/* Test Fixtures & Harnesses                                               */
/* ====================================================================== */

const MULTI_MONITORS: readonly MonitorBoundsV1[] = [
  {
    dpiScale: 1,
    id: "monitor-left",
    logicalBounds: { height: 1080, width: 1920, x: -1920, y: 0 },
    name: "\\\\.\\DISPLAY2",
    physicalBounds: { height: 1080, width: 1920, x: -1920, y: 0 },
    primary: false,
  },
  {
    dpiScale: 2,
    id: "monitor-primary",
    logicalBounds: { height: 1080, width: 1920, x: 0, y: 0 },
    name: "\\\\.\\DISPLAY1",
    physicalBounds: { height: 2160, width: 3840, x: 0, y: 0 },
    primary: true,
  },
  {
    dpiScale: 1.25,
    id: "monitor-top",
    logicalBounds: { height: 864, width: 1536, x: 0, y: -864 },
    name: "\\\\.\\DISPLAY3",
    physicalBounds: { height: 1080, width: 1920, x: 0, y: -1080 },
    primary: false,
  },
];

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33, 0x44, 0x55,
  0x66,
]);

interface MockComputerHarness {
  readonly clicks: ComputerClickCommandV1[];
  closeCount: number;
  readonly driver: ComputerControlDriverV1;
  hangNextInspect: boolean;
  readonly keys: ComputerKeyCommandV1[];
  launchCount: number;
  readonly scrolls: ComputerScrollCommandV1[];
  readonly typed: ComputerTypeCommandV1[];
  windowInfo: ComputerWindowInfoV1;
}

function createMockComputerHarness(): MockComputerHarness {
  const harness: MockComputerHarness = {
    clicks: [],
    closeCount: 0,
    driver: {
      async launch() {
        harness.launchCount += 1;
        let alive = true;
        const session: ComputerControlSessionDriverV1 = {
          async click(command) {
            harness.clicks.push(command);
            if (harness.windowInfo.uipiBlocked) {
              return {
                action: "click",
                applied: false,
                uipiBlocked: true,
                ...(harness.windowInfo.uipiWarning
                  ? { uipiWarning: harness.windowInfo.uipiWarning }
                  : {}),
                window: harness.windowInfo,
              };
            }
            return {
              action: "click",
              applied: true,
              uipiBlocked: false,
              window: harness.windowInfo,
            };
          },
          async close() {
            alive = false;
            harness.closeCount += 1;
          },
          async inspectUi(_opts, signal) {
            if (harness.hangNextInspect) {
              harness.hangNextInspect = false;
              await new Promise<void>((_resolve, reject) => {
                signal?.addEventListener(
                  "abort",
                  () => reject(signal.reason ?? new Error("aborted")),
                  { once: true },
                );
              });
            }
            const virtualDesktop = computeVirtualDesktopBounds(MULTI_MONITORS);
            return {
              capturedAt: "2026-12-01T12:00:00.000Z",
              elements: [
                {
                  automationId: "SaveBtn",
                  bounds: { height: 32, width: 96, x: 100, y: 200 },
                  center: { x: 148, y: 216 },
                  controlType: "ControlType.Button",
                  depth: 2,
                  enabled: true,
                  index: 1,
                  name: "Save Document",
                },
                {
                  automationId: "SecretInput",
                  bounds: { height: 28, width: 200, x: 100, y: 260 },
                  center: { x: 200, y: 274 },
                  controlType: "ControlType.Edit",
                  depth: 2,
                  enabled: true,
                  index: 2,
                  isPassword: true,
                  name: "hidden-secret-value",
                },
              ],
              monitors: MULTI_MONITORS,
              truncated: false,
              virtualDesktop,
              window: harness.windowInfo,
            };
          },
          isAlive() {
            return alive;
          },
          async pressKey(command) {
            harness.keys.push(command);
            return {
              action: "key",
              applied: !harness.windowInfo.uipiBlocked,
              uipiBlocked: harness.windowInfo.uipiBlocked,
              ...(harness.windowInfo.uipiWarning
                ? { uipiWarning: harness.windowInfo.uipiWarning }
                : {}),
              window: harness.windowInfo,
            };
          },
          async screenshot() {
            return {
              height: 1080,
              monitors: MULTI_MONITORS,
              png: Buffer.from(SAMPLE_PNG),
              virtualDesktop: computeVirtualDesktopBounds(MULTI_MONITORS),
              width: 1920,
              window: harness.windowInfo,
            };
          },
          async scroll(command) {
            harness.scrolls.push(command);
            return {
              action: "scroll",
              applied: !harness.windowInfo.uipiBlocked,
              uipiBlocked: harness.windowInfo.uipiBlocked,
              ...(harness.windowInfo.uipiWarning
                ? { uipiWarning: harness.windowInfo.uipiWarning }
                : {}),
              window: harness.windowInfo,
            };
          },
          async typeText(command) {
            harness.typed.push(command);
            return {
              action: "type",
              applied: !harness.windowInfo.uipiBlocked,
              uipiBlocked: harness.windowInfo.uipiBlocked,
              ...(harness.windowInfo.uipiWarning
                ? { uipiWarning: harness.windowInfo.uipiWarning }
                : {}),
              window: harness.windowInfo,
            };
          },
        };
        return session;
      },
    },
    hangNextInspect: false,
    keys: [],
    launchCount: 0,
    scrolls: [],
    typed: [],
    windowInfo: {
      bounds: { height: 720, width: 1200, x: 50, y: 50 },
      integrityLevel: "medium",
      processId: 4242,
      processName: "notepad",
      title: "Untitled - Notepad",
      uipiBlocked: false,
    },
  };
  return harness;
}

function createTestWriteGate(
  decision:
    | ToolApprovalDecisionV1
    | ((
        req: ToolWriteRequestV1,
        signal?: AbortSignal,
      ) => Promise<ToolApprovalDecisionV1> | ToolApprovalDecisionV1),
): {
  readonly cleanup: () => void;
  readonly gate: ToolWriteGate;
  readonly requests: ToolWriteRequestV1[];
} {
  const scope = {
    tenantId: "tenant_test",
    userId: "user_test",
    workspaceId: "workspace_test",
  } as const;
  const directory = mkdtempSync(join(tmpdir(), "teyrin-computer-ledger-"));
  const localState = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(9),
        keyId: "key_test",
      }),
    },
    profileId: "computer_test",
  });
  const ledger = new TrustedActionRepositoryV1(localState, scope);
  const requests: ToolWriteRequestV1[] = [];
  const alwaysAllowed = new Set<string>();
  const gate = new ToolWriteGate({
    approve: async (request, signal) => {
      requests.push(request);
      return typeof decision === "function"
        ? await decision(request, signal)
        : decision;
    },
    authority: {
      deviceId: "device_test",
      scope,
      sessionEpoch: 1,
    },
    ledger,
    preferences: {
      allowAlways: (toolName) => alwaysAllowed.add(toolName),
      isAlwaysAllowed: (toolName) => alwaysAllowed.has(toolName),
    },
    taskId: "task_computer_test",
  });

  return {
    cleanup: () => {
      localState.close();
      rmSync(directory, { force: true, recursive: true });
    },
    gate,
    requests,
  };
}

/* ====================================================================== */
/* 1. Multi-Monitor Virtual Desktop Normalization & DPI Scaling Math       */
/* ====================================================================== */

test("multi-monitor virtual desktop math handles negative left/top monitors, DPI scaling, and strict clamping", () => {
  const vd = computeVirtualDesktopBounds(MULTI_MONITORS);
  assert.deepEqual(vd, {
    height: 3240, // -1080 .. 2160
    left: -1920,
    top: -1080,
    width: 5760, // -1920 .. 3840
  });

  // Top-left corner of negative virtual desktop maps to (0, 0).
  const topLeft = normalizeToVirtualDesktopAbsolute({ x: -1920, y: -1080 }, vd);
  assert.equal(topLeft.x, 0);
  assert.equal(topLeft.y, 0);
  assert.equal(topLeft.clamped, false);

  // Bottom-right corner of 4K primary monitor maps to (65535, 65535).
  const bottomRight = normalizeToVirtualDesktopAbsolute(
    { x: 3839, y: 2159 },
    vd,
  );
  assert.equal(bottomRight.x, 65_535);
  assert.equal(bottomRight.y, 65_535);
  assert.equal(bottomRight.clamped, false);

  // Primary origin (0, 0) lies 1920px right of left=-1920 and 1080px below top=-1080.
  const origin = normalizeToVirtualDesktopAbsolute({ x: 0, y: 0 }, vd);
  assert.equal(origin.x, Math.round((1920 * 65_535) / 5759));
  assert.equal(origin.y, Math.round((1080 * 65_535) / 3239));
  assert.equal(origin.clamped, false);

  // Out-of-bounds coordinates are strictly clamped into [0, 65535].
  const clampedLow = normalizeToVirtualDesktopAbsolute(
    { x: -99_999, y: -50_000 },
    vd,
  );
  assert.equal(clampedLow.clamped, true);
  assert.equal(clampedLow.x, 0);
  assert.equal(clampedLow.y, 0);
  assert.equal(clampedLow.physicalX, -1920);
  assert.equal(clampedLow.physicalY, -1080);

  const clampedHigh = clampToVirtualDesktop({ x: 99_999, y: 99_999 }, vd);
  assert.equal(clampedHigh.clamped, true);
  assert.equal(clampedHigh.x, 3839);
  assert.equal(clampedHigh.y, 2159);

  // Logical <-> Physical conversion with 200% DPI primary & 100% DPI negative-left monitor.
  const physOnPrimary = logicalToPhysicalPoint(
    { x: 500, y: 300 },
    MULTI_MONITORS,
  );
  assert.equal(physOnPrimary.monitorId, "monitor-primary");
  assert.equal(physOnPrimary.dpiScale, 2);
  assert.equal(physOnPrimary.x, 1000);
  assert.equal(physOnPrimary.y, 600);

  const backToLogical = physicalToLogicalPoint(
    { x: 1000, y: 600 },
    MULTI_MONITORS,
  );
  assert.equal(backToLogical.monitorId, "monitor-primary");
  assert.equal(backToLogical.x, 500);
  assert.equal(backToLogical.y, 300);

  const physOnLeft = logicalToPhysicalPoint(
    { x: -1000, y: 500 },
    MULTI_MONITORS,
  );
  assert.equal(physOnLeft.monitorId, "monitor-left");
  assert.equal(physOnLeft.dpiScale, 1);
  assert.equal(physOnLeft.x, -1000);
  assert.equal(physOnLeft.y, 500);

  // Unit normalized [0..1] maps cleanly across negative virtual desktop.
  const resolvedMid = resolvePointToAbsolute(
    { x: 0.5, y: 0.5 },
    "normalized",
    MULTI_MONITORS,
    vd,
  );
  assert.equal(resolvedMid.clamped, false);
  assert.ok(Math.abs(resolvedMid.x - 32_768) <= 20);
  assert.ok(Math.abs(resolvedMid.y - 32_768) <= 20);
});

test("parseKeyCombo normalizes valid key combos and rejects malformed or bare-modifier inputs", () => {
  assert.deepEqual(parseKeyCombo("ctrl+s"), {
    combo: "Ctrl+S",
    key: "S",
    modifiers: ["Ctrl"],
  });
  assert.deepEqual(parseKeyCombo("Control+Shift+Esc"), {
    combo: "Ctrl+Shift+Escape",
    key: "Escape",
    modifiers: ["Ctrl", "Shift"],
  });
  assert.deepEqual(parseKeyCombo("Enter"), {
    combo: "Enter",
    key: "Enter",
    modifiers: [],
  });
  assert.deepEqual(parseKeyCombo("Alt+f4"), {
    combo: "Alt+F4",
    key: "F4",
    modifiers: ["Alt"],
  });

  assert.throws(() => parseKeyCombo("Ctrl"), /primary key/);
  assert.throws(() => parseKeyCombo(""), /empty/);
  assert.throws(() => parseKeyCombo("Ctrl+UnknownKeyName"), /Unsupported key/);

  assert.equal(
    formatKeyComboForDisplay(parseKeyCombo("cmd+s"), "darwin"),
    "Cmd+S",
  );
  assert.equal(
    formatKeyComboForDisplay(parseKeyCombo("cmd+option+End"), "darwin"),
    "Cmd+Option+End",
  );
  assert.equal(
    formatKeyComboForDisplay(parseKeyCombo("cmd+s"), "win32"),
    "Win+S",
  );
  assert.equal(
    formatKeyComboForDisplay(parseKeyCombo("Enter"), "darwin"),
    "Enter",
  );

  const winHelper = buildWindowsComputerHelperScript();
  assert.match(winHelper, /keyName\.Trim\(\)\.ToLowerInvariant\(\)/);
  assert.match(winHelper, /case "escape":/);
  assert.match(winHelper, /case "esc":/);
  assert.match(winHelper, /case "return":/);
});

/* ====================================================================== */
/* 2. Persistent Session Reuse, NDJSON Transport & Instant stopAll()       */
/* ====================================================================== */

test("ComputerControlManagerV1 reuses ONE persistent helper session across commands and kills immediately on stopAll()", async () => {
  const harness = createMockComputerHarness();
  const states: ComputerControlStateV1[] = [];
  const manager = new ComputerControlManagerV1({
    driver: harness.driver,
    onStateChange: (s) => states.push(s),
  });

  await manager.inspectUi();
  const shot = await manager.screenshot({ scope: "window" });
  const shotBufferRef = shot.png;
  await manager.click({ button: "left", clickCount: 1, x: -500, y: 200 });
  await manager.typeText("Hello world");
  await manager.pressKey("Ctrl+S");
  await manager.scroll({ deltaY: -240, x: 100, y: 100 });

  // Critical invariant: persistent helper spawned ONCE across all 6 operations!
  assert.equal(harness.launchCount, 1);
  assert.equal(harness.clicks.length, 1);
  assert.equal(harness.typed.length, 1);
  assert.equal(harness.keys.length, 1);
  assert.equal(harness.scrolls.length, 1);
  assert.equal(manager.getState().active, true);
  assert.equal(manager.getState().ephemeralScreenshotCount, 1);

  // Trigger an in-flight hang and immediately fire stopAll().
  harness.hangNextInspect = true;
  const hangingInspect = manager.inspectUi();
  await manager.stopAll("Global Ctrl+Shift+Esc pressed");

  await assert.rejects(hangingInspect, (err: unknown) => {
    assert.ok(err instanceof ComputerControlStoppedError);
    assert.match(err.message, /Ctrl\+Shift\+Esc/);
    return true;
  });

  assert.equal(harness.closeCount, 1);
  assert.equal(manager.getState().active, false);
  assert.equal(manager.getState().ephemeralScreenshotCount, 0);
  assert.equal(
    manager.getState().stoppedReason,
    "Global Ctrl+Shift+Esc pressed",
  );
  // Ephemeral screenshot buffer must be zero-filled immediately on stopAll()!
  assert.ok(shotBufferRef.every((byte) => byte === 0));
  assert.equal(states.at(-1)?.active, false);
});

test("createWindowsPersistentComputerDriver reuses one NDJSON child process, handles non-Windows gracefully, and compiles native C# helpers", async () => {
  // Non-Windows platforms fail cleanly with a clear error message.
  const nonWinDriver = createWindowsPersistentComputerDriver({
    platform: "darwin",
  });
  await assert.rejects(nonWinDriver.launch(), /only available on Windows/);

  // Embedded PowerShell+C# helper script includes all required Win32 / UIA / UIPI hooks.
  const helperScript = buildWindowsComputerHelperScript();
  assert.match(helperScript, /SetProcessDpiAwarenessContext/);
  assert.match(helperScript, /EnumDisplayMonitors/);
  assert.match(helperScript, /SendInput/);
  assert.match(helperScript, /MOUSEEVENTF_VIRTUALDESK/);
  assert.match(helperScript, /KEYEVENTF_UNICODE/);
  assert.match(helperScript, /UIAutomationClient/);
  assert.match(helperScript, /ERROR_ACCESS_DENIED/);
  assert.match(helperScript, /TokenIntegrityLevel/);

  // Verify NDJSON protocol over a single mock persistent child process.
  let spawnCount = 0;
  let killCount = 0;
  const receivedOps: string[] = [];

  const driver = createWindowsPersistentComputerDriver({
    platform: "win32",
    spawnHelper: () => {
      spawnCount += 1;
      const proc =
        new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(proc, {
        kill: () => {
          killCount += 1;
          proc.emit("exit", 0);
          return true;
        },
        stderr,
        stdin,
        stdout,
      });

      // Emit ready banner once persistent helper starts.
      queueMicrotask(() => {
        stdout.write(`${JSON.stringify({ pid: 9999, type: "ready" })}\n`);
      });

      let buf = "";
      stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id: string; op: string };
          receivedOps.push(req.op);
          if (req.op === "shutdown") {
            stdout.write(
              `${JSON.stringify({ id: req.id, ok: true, result: { closed: true } })}\n`,
            );
            continue;
          }
          const win: ComputerWindowInfoV1 = {
            bounds: { height: 600, width: 800, x: 0, y: 0 },
            integrityLevel: "medium",
            processId: 1234,
            processName: "calc",
            title: "Calculator",
            uipiBlocked: false,
          };
          if (req.op === "focus") {
            stdout.write(
              `${JSON.stringify({ id: req.id, ok: true, result: win })}\n`,
            );
          } else if (req.op === "inspect_ui") {
            const payload: ComputerUiInspectionV1 = {
              capturedAt: "2026-12-01T12:00:00.000Z",
              elements: [],
              monitors: MULTI_MONITORS,
              truncated: false,
              virtualDesktop: computeVirtualDesktopBounds(MULTI_MONITORS),
              window: win,
            };
            stdout.write(
              `${JSON.stringify({ id: req.id, ok: true, result: payload })}\n`,
            );
          } else {
            const payload: ComputerActionResultV1 = {
              action: req.op,
              applied: true,
              uipiBlocked: false,
              window: win,
            };
            stdout.write(
              `${JSON.stringify({ id: req.id, ok: true, result: payload })}\n`,
            );
          }
        }
      });

      return proc;
    },
  });

  const manager = new ComputerControlManagerV1({ driver });
  const ui = await manager.inspectUi();
  assert.equal(ui.window.title, "Calculator");
  const clickRes = await manager.click({ x: 100, y: 100 });
  assert.equal(clickRes.applied, true);
  assert.equal(spawnCount, 1);
  // The click first puts the working app (calc) back in front.
  assert.deepEqual(receivedOps, ["inspect_ui", "focus", "click"]);

  await manager.stopAll("Done");
  assert.ok(killCount >= 1);
  assert.ok(receivedOps.includes("shutdown"));
});

/* ====================================================================== */
/* 3. UIPI Elevation Warning Detection & Reporting                         */
/* ====================================================================== */

test("UIPI elevation warning is detected and surfaced cleanly instead of silently dropping clicks", async () => {
  const harness = createMockComputerHarness();
  harness.windowInfo = {
    bounds: { height: 700, width: 900, x: 0, y: 0 },
    integrityLevel: "high",
    processId: 7777,
    processName: "Taskmgr",
    title: "Task Manager (Administrator)",
    uipiBlocked: true,
    uipiWarning:
      "Foreground window belongs to an elevated process (ERROR_ACCESS_DENIED). Windows UIPI blocks synthetic input.",
  };

  const manager = new ComputerControlManagerV1({ driver: harness.driver });
  const ui = await manager.inspectUi();
  assert.equal(ui.window.uipiBlocked, true);
  assert.match(ui.window.uipiWarning ?? "", /UIPI|elevated/i);
  assert.equal(manager.getState().uipiBlocked, true);

  const clickRes = await manager.click({ x: 200, y: 200 });
  assert.equal(clickRes.applied, false);
  assert.equal(clickRes.uipiBlocked, true);
  assert.match(clickRes.uipiWarning ?? "", /UIPI|elevated/i);
});

/* ====================================================================== */
/* 4. EphemeralScreenshotStoreV1 — TTL, Cap Eviction & Zero-Fill Wipe      */
/* ====================================================================== */

test("EphemeralScreenshotStoreV1 enforces TTL expiry, count cap eviction, and zero-fills buffers immediately", () => {
  let nowMs = 1_000_000;
  const store = new EphemeralScreenshotStoreV1({
    maxCount: 3,
    now: () => nowMs,
    ttlMs: 60_000,
  });

  const e1 = store.put(Buffer.from([1, 2, 3, 4]), {
    height: 100,
    scope: "screen",
    width: 100,
    windowTitle: "Win 1",
  });
  const e2 = store.put(Buffer.from([5, 6, 7, 8]), {
    height: 100,
    scope: "screen",
    width: 100,
    windowTitle: "Win 2",
  });
  const e3 = store.put(Buffer.from([9, 10, 11, 12]), {
    height: 100,
    scope: "screen",
    width: 100,
    windowTitle: "Win 3",
  });
  assert.equal(store.size, 3);
  assert.equal(store.listMetadata().length, 3);
  // Metadata listing never exposes raw png buffers.
  assert.equal(
    Object.prototype.hasOwnProperty.call(store.listMetadata()[0], "png"),
    false,
  );

  // Adding a 4th screenshot evicts e1 and zero-fills e1.png immediately.
  const e4 = store.put(Buffer.from([13, 14, 15, 16]), {
    height: 100,
    scope: "window",
    width: 100,
    windowTitle: "Win 4",
  });
  assert.equal(store.size, 3);
  assert.equal(store.get(e1.id), undefined);
  assert.ok(e1.png.every((b) => b === 0));
  assert.ok(e2.png.some((b) => b !== 0));

  // Advance clock past 60s TTL -> e2, e3, e4 expire and are zero-filled.
  nowMs += 60_001;
  assert.equal(store.get(e2.id), undefined);
  assert.equal(store.size, 0);
  assert.ok(e2.png.every((b) => b === 0));
  assert.ok(e3.png.every((b) => b === 0));
  assert.ok(e4.png.every((b) => b === 0));

  // Fresh screenshot wiped immediately via wipeAll().
  const e5 = store.put(Buffer.from([21, 22, 23, 24]), {
    height: 200,
    scope: "screen",
    width: 200,
    windowTitle: "Win 5",
  });
  assert.equal(store.size, 1);
  const wipedCount = store.wipeAll();
  assert.equal(wipedCount, 1);
  assert.equal(store.size, 0);
  assert.ok(e5.png.every((b) => b === 0));
});

/* ====================================================================== */
/* 5. ControlStopOverlayV1 — Content Protection, Hardening & Stop Trigger  */
/* ====================================================================== */

test("ControlStopOverlayV1 enforces setContentProtection(true), screen-saver alwaysOnTop, Electron hardening, and Stop button callback", async () => {
  let capturedOptions: BrowserWindowConstructorOptions | undefined;
  const contentProtectionCalls: boolean[] = [];
  const alwaysOnTopCalls: Array<{ flag: boolean; level?: string }> = [];
  const loadedUrls: string[] = [];
  let visible = false;
  let destroyed = false;
  let windowOpenHandler: (() => { readonly action: "deny" }) | undefined;
  let willNavigateHandler:
    ((event: { preventDefault(): void }, url: string) => void) | undefined;
  let registeredHotkeyCallback: (() => void) | undefined;
  const unregisteredHotkeys: string[] = [];
  const stopReasons: string[] = [];

  const mockWindowFactory = (
    options: BrowserWindowConstructorOptions,
  ): ControlStopOverlayWindowLikeV1 => {
    capturedOptions = options;
    return {
      destroy() {
        destroyed = true;
        visible = false;
      },
      hide() {
        visible = false;
      },
      isDestroyed() {
        return destroyed;
      },
      isVisible() {
        return visible;
      },
      loadURL(url) {
        loadedUrls.push(url);
      },
      on() {
        return undefined;
      },
      setAlwaysOnTop(flag, level) {
        alwaysOnTopCalls.push({ flag, ...(level ? { level } : {}) });
      },
      setContentProtection(enable) {
        contentProtectionCalls.push(enable);
      },
      setPosition() {
        return undefined;
      },
      setVisibleOnAllWorkspaces() {
        return undefined;
      },
      show() {
        visible = true;
      },
      showInactive() {
        visible = true;
      },
      webContents: {
        on(_event, listener) {
          willNavigateHandler = listener;
        },
        setWindowOpenHandler(handler) {
          windowOpenHandler = handler;
        },
      },
    };
  };

  assert.equal(defaultControlStopHotkeyLabel("win32"), "Ctrl+Shift+Esc");
  assert.equal(defaultControlStopHotkeyLabel("darwin"), "Cmd+Shift+Esc");

  const overlay = new ControlStopOverlayV1({
    onStop: (reason) => {
      stopReasons.push(reason);
    },
    platform: "win32",
    registerGlobalShortcut: (_acc, cb) => {
      registeredHotkeyCallback = cb;
      return true;
    },
    unregisterGlobalShortcut: (acc) => {
      unregisteredHotkeys.push(acc);
    },
    windowFactory: mockWindowFactory,
  });

  overlay.setControllerActive("computer", true);

  // Verify Electron security & overlay window options.
  assert.ok(capturedOptions);
  assert.equal(capturedOptions.alwaysOnTop, true);
  assert.equal(capturedOptions.frame, false);
  assert.equal(capturedOptions.skipTaskbar, true);
  assert.equal(capturedOptions.resizable, false);
  assert.equal(capturedOptions.focusable, false);
  assert.equal(capturedOptions.webPreferences?.contextIsolation, true);
  assert.equal(capturedOptions.webPreferences?.sandbox, true);
  assert.equal(capturedOptions.webPreferences?.nodeIntegration, false);
  assert.equal(capturedOptions.webPreferences?.webSecurity, true);

  // Verify capture exclusion (WDA_EXCLUDEFROMCAPTURE) & screen-saver alwaysOnTop.
  assert.ok(contentProtectionCalls.length >= 1);
  assert.ok(contentProtectionCalls.every((v) => v === true));
  assert.ok(
    alwaysOnTopCalls.some(
      (call) => call.flag === true && call.level === "screen-saver",
    ),
  );
  assert.equal(visible, true);
  assert.equal(overlay.getState().label, "Computer control active");
  assert.equal(overlay.getState().hotkeyLabel, "Ctrl+Shift+Esc");
  assert.match(
    decodeURIComponent(loadedUrls.at(-1) ?? ""),
    /Computer control active/,
  );
  assert.match(decodeURIComponent(loadedUrls.at(-1) ?? ""), /Ctrl\+Shift\+Esc/);

  // Dual controller label when browser also activates.
  overlay.setControllerActive("browser", true);
  assert.equal(overlay.getState().label, "Browser & computer control active");

  // Popup handler always denies.
  assert.deepEqual(windowOpenHandler?.(), { action: "deny" });

  // Arbitrary navigation is denied and does NOT trigger onStop.
  let arbitraryPrevented = false;
  willNavigateHandler?.(
    { preventDefault: () => (arbitraryPrevented = true) },
    "https://malicious.example/",
  );
  assert.equal(arbitraryPrevented, true);
  assert.equal(stopReasons.length, 0);

  // Clicking the Stop button triggers CONTROL_STOP_TRIGGER_URL -> prevented & fires onStop().
  let stopPrevented = false;
  willNavigateHandler?.(
    { preventDefault: () => (stopPrevented = true) },
    CONTROL_STOP_TRIGGER_URL,
  );
  await Promise.resolve();
  assert.equal(stopPrevented, true);
  assert.equal(stopReasons.length, 1);
  assert.match(stopReasons[0]!, /Stop button clicked/);
  assert.equal(visible, false);
  assert.equal(unregisteredHotkeys.length, 1);

  // Re-show for browser and verify global hotkey callback triggers onStop().
  overlay.setControllerActive("browser", true);
  assert.equal(overlay.getState().label, "Browser control active");
  assert.ok(registeredHotkeyCallback);
  registeredHotkeyCallback();
  await Promise.resolve();
  assert.equal(stopReasons.length, 2);
  assert.match(stopReasons[1]!, /Ctrl\+Shift\+Esc/);

  overlay.dispose();
  assert.equal(destroyed, true);
});

/* ====================================================================== */
/* 6. Approval-Gated computer-tools.ts (Read-Only vs Gated Writes & Stop)  */
/* ====================================================================== */

test("computer-tools: inspect_ui & screenshot are read-only untrusted data; click/type/key/scroll ALWAYS gate through ToolWriteGate", async () => {
  const harness = createMockComputerHarness();
  const manager = new ComputerControlManagerV1({ driver: harness.driver });

  // --- Phase A: Declined gate proves none of the 4 consequential tools bypass approval ---
  const declined = createTestWriteGate({
    alwaysAllow: false,
    approved: false,
  });
  try {
    const tools = buildComputerTools({
      gate: declined.gate,
      manager,
      maxResultBytes: 16_000,
    });
    const byName = (name: string) => {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `Missing tool ${name}`);
      return tool;
    };

    // Read-only tools execute automatically without invoking the write gate.
    assert.equal(byName("computer.inspect_ui").effectClass, "read");
    assert.equal(byName("computer.screenshot").effectClass, "read");

    const uiRes = await byName("computer.inspect_ui").execute({}, undefined);
    assert.equal(uiRes.status, "success");
    assert.equal(uiRes.classification, "confidential");
    assert.ok(uiRes.content.includes(UNTRUSTED_DESKTOP_UI_BANNER));
    assert.match(uiRes.content, /Untitled - Notepad/);
    assert.match(uiRes.content, /Save Document/);
    // Password field value must be masked!
    assert.ok(!uiRes.content.includes("hidden-secret-value"));
    assert.match(uiRes.content, /\[password field\]/);
    assert.equal(declined.requests.length, 0);

    const shotRes = await byName("computer.screenshot").execute(
      { scope: "window" },
      undefined,
    );
    assert.equal(shotRes.status, "success");
    assert.equal(shotRes.classification, "confidential");
    assert.ok(shotRes.content.includes(UNTRUSTED_DESKTOP_UI_BANNER));
    assert.equal(shotRes.images?.length, 1);
    assert.equal(shotRes.images?.[0]?.mediaType, "image/png");
    assert.match(shotRes.images?.[0]?.url ?? "", /^data:image\/png;base64,/);
    assert.equal(declined.requests.length, 0);

    // Consequential tools ALWAYS pass through ToolWriteGate.
    for (const [toolName, args, callId] of [
      ["computer.click", { elementIndex: 1 }, "call_click_1"],
      ["computer.type", { text: "Draft notes" }, "call_type_1"],
      ["computer.key", { combo: "Ctrl+S" }, "call_key_1"],
      ["computer.scroll", { deltaY: -120 }, "call_scroll_1"],
    ] as const) {
      assert.equal(byName(toolName).effectClass, "write");
      const res = await byName(toolName).execute(args, undefined, {
        toolCallId: callId,
      });
      assert.equal(res.status, "error");
      assert.match(res.content, /declined/i);
    }

    assert.equal(declined.requests.length, 4);
    // Every approval card displays the exact active window title.
    for (const req of declined.requests) {
      assert.match(req.destination, /Untitled - Notepad/);
      assert.ok(
        req.fields.some(
          (f) => f.label === "Window" && f.value.includes("Untitled - Notepad"),
        ),
      );
    }
    // Verify specific payload details shown in approval cards.
    assert.ok(
      declined.requests[0]!.fields.some(
        (f) => f.label === "Target" && f.value.includes("Save Document"),
      ),
    );
    assert.ok(
      declined.requests[1]!.fields.some(
        (f) => f.label === "Text" && f.value === "Draft notes",
      ),
    );
    assert.ok(
      declined.requests[2]!.fields.some(
        (f) => f.label === "Key combo" && f.value === "Ctrl+S",
      ),
    );
    assert.ok(
      declined.requests[3]!.fields.some(
        (f) => f.label === "Scroll" && f.value.includes("deltaY=-120"),
      ),
    );

    // Zero driver mutations executed while declined.
    assert.equal(harness.clicks.length, 0);
    assert.equal(harness.typed.length, 0);
    assert.equal(harness.keys.length, 0);
    assert.equal(harness.scrolls.length, 0);
  } finally {
    declined.cleanup();
  }

  // --- Phase B: Secret pattern refusal + approved execution ---
  const approved = createTestWriteGate({
    alwaysAllow: false,
    approved: true,
  });
  try {
    const tools = buildComputerTools({
      gate: approved.gate,
      manager,
      maxResultBytes: 16_000,
    });
    const byName = (name: string) => tools.find((t) => t.name === name)!;

    // Secret-looking text is REFUSED before reaching gate or driver, and never echoed!
    const syntheticToken = ["sk", "live", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");
    assert.equal(containsSecretPattern(syntheticToken).matched, true);
    const secretTypeRes = await byName("computer.type").execute(
      { text: syntheticToken },
      undefined,
      { toolCallId: "call_type_secret" },
    );
    assert.equal(secretTypeRes.status, "error");
    assert.match(secretTypeRes.content, /Refused to type text/i);
    assert.ok(!secretTypeRes.content.includes(syntheticToken));
    assert.equal(approved.requests.length, 0);
    assert.equal(harness.typed.length, 0);

    // Approved click by automationId, type, key, scroll succeed cleanly.
    const clickOk = await byName("computer.click").execute(
      { automationId: "SaveBtn", button: "left", clickCount: 2 },
      undefined,
      { toolCallId: "call_click_ok" },
    );
    assert.equal(clickOk.status, "success");
    assert.equal(harness.clicks.length, 1);
    assert.equal(harness.clicks[0]?.clickCount, 2);
    assert.equal(harness.clicks[0]?.physicalX, 148);
    assert.equal(harness.clicks[0]?.physicalY, 216);

    const typeOk = await byName("computer.type").execute(
      { text: "Quarterly update" },
      undefined,
      { toolCallId: "call_type_ok" },
    );
    assert.equal(typeOk.status, "success");
    assert.equal(harness.typed[0]?.text, "Quarterly update");

    const keyOk = await byName("computer.key").execute(
      { combo: "Ctrl+S" },
      undefined,
      { toolCallId: "call_key_ok" },
    );
    assert.equal(keyOk.status, "success");
    assert.equal(harness.keys[0]?.combo, "Ctrl+S");

    const scrollOk = await byName("computer.scroll").execute(
      { deltaX: 0, deltaY: -360 },
      undefined,
      { toolCallId: "call_scroll_ok" },
    );
    assert.equal(scrollOk.status, "success");
    assert.equal(harness.scrolls[0]?.deltaY, -360);
  } finally {
    approved.cleanup();
  }

  // --- Phase C: stopAll() halts a gated tool waiting on approval instantaneously ---
  const haltingGate = createTestWriteGate(async (_req, signal) => {
    return await new Promise<ToolApprovalDecisionV1>((resolve) => {
      if (signal?.aborted) {
        resolve({ alwaysAllow: false, approved: false });
        return;
      }
      signal?.addEventListener(
        "abort",
        () => resolve({ alwaysAllow: false, approved: false }),
        { once: true },
      );
    });
  });
  try {
    const tools = buildComputerTools({
      gate: haltingGate.gate,
      manager,
      maxResultBytes: 16_000,
    });
    const clickTool = tools.find((t) => t.name === "computer.click")!;
    const clicksBefore = harness.clicks.length;

    const pendingClick = clickTool.execute({ x: 100, y: 100 }, undefined, {
      toolCallId: "call_click_stop",
    });
    // Wait a tick so the tool enters gate.run approval wait.
    await new Promise((r) => setTimeout(r, 15));
    await manager.stopAll("Emergency Stop clicked");

    const res = await pendingClick;
    assert.equal(res.status, "error");
    assert.equal(harness.clicks.length, clicksBefore);
    assert.equal(manager.getState().active, false);
    assert.equal(manager.getState().ephemeralScreenshotCount, 0);
  } finally {
    haltingGate.cleanup();
  }
});

test("computer-tools surfaces UIPI elevation warnings in inspect_ui and click approval cards and supports logical/normalized coordinates", async () => {
  const harness = createMockComputerHarness();
  harness.windowInfo = {
    bounds: { height: 600, width: 900, x: 0, y: 0 },
    integrityLevel: "high",
    processId: 8888,
    processName: "powershell",
    title: "Administrator: Windows PowerShell",
    uipiBlocked: true,
    uipiWarning:
      "Foreground window belongs to an elevated process (ERROR_ACCESS_DENIED).",
  };
  const manager = new ComputerControlManagerV1({ driver: harness.driver });
  const approved = createTestWriteGate({ alwaysAllow: false, approved: true });
  try {
    const tools = buildComputerTools({
      gate: approved.gate,
      manager,
      maxResultBytes: 16_000,
    });
    const inspectTool = tools.find((t) => t.name === "computer.inspect_ui")!;
    const clickTool = tools.find((t) => t.name === "computer.click")!;

    const uiRes = await inspectTool.execute({}, undefined);
    assert.equal(uiRes.status, "success");
    assert.match(uiRes.content, /UIPI Status: BLOCKED/);
    assert.match(uiRes.content, /ERROR_ACCESS_DENIED/);

    const clickRes = await clickTool.execute(
      { coordinateSpace: "logical", x: 500, y: 300 },
      undefined,
      { toolCallId: "call_uipi_click" },
    );
    assert.equal(clickRes.status, "success");
    assert.match(clickRes.content, /blocked by Windows UIPI/i);
    assert.ok(
      approved.requests[0]?.fields.some(
        (f) => f.label === "UIPI Warning" && f.value.includes("elevated"),
      ),
    );
    // Verify logical (500, 300) on 200% DPI primary monitor scaled to physical (1000, 600).
    assert.equal(harness.clicks[0]?.physicalX, 1000);
    assert.equal(harness.clicks[0]?.physicalY, 600);
  } finally {
    approved.cleanup();
  }
});

test("ControlStopOverlayV1 stays visible with updated label when one of two active controllers stops", () => {
  let visible = false;
  const overlay = new ControlStopOverlayV1({
    onStop: () => undefined,
    platform: "darwin",
    windowFactory: () => ({
      destroy() {
        visible = false;
      },
      hide() {
        visible = false;
      },
      isDestroyed: () => false,
      isVisible: () => visible,
      loadURL: () => undefined,
      on: () => undefined,
      setAlwaysOnTop: () => undefined,
      setContentProtection: () => undefined,
      setPosition: () => undefined,
      show() {
        visible = true;
      },
      showInactive() {
        visible = true;
      },
      webContents: {
        on: () => undefined,
        setWindowOpenHandler: () => ({ action: "deny" }),
      },
    }),
  });

  overlay.setControllerActive("browser", true);
  overlay.setControllerActive("computer", true);
  assert.equal(overlay.getState().visible, true);
  assert.equal(overlay.getState().label, "Browser & computer control active");
  assert.equal(overlay.getState().hotkeyLabel, "Cmd+Shift+Esc");

  overlay.setControllerActive("computer", false);
  assert.equal(overlay.getState().visible, true);
  assert.equal(overlay.getState().label, "Browser control active");

  overlay.setControllerActive("browser", false);
  assert.equal(overlay.getState().visible, false);
  assert.equal(visible, false);
  overlay.dispose();
});

test("F5 regression: ControlStopOverlayV1 accurately reflects shortcutRegistered true/false, dynamic toggle, Stop click, and teardown", async () => {
  const decodeDataUrl = (url: string): string => {
    const prefix = "data:text/html;charset=utf-8,";
    assert.ok(url.startsWith(prefix));
    return decodeURIComponent(url.slice(prefix.length));
  };

  // 1. Pure markup check for shortcutRegistered true vs false
  const registeredHtml = createControlStopOverlayMarkup({
    hotkeyLabel: "Ctrl+Shift+Esc",
    label: "Computer control active",
    shortcutRegistered: true,
  });
  assert.ok(registeredHtml.includes("Ctrl+Shift+Esc"));
  assert.ok(!registeredHtml.includes(CONTROL_STOP_FALLBACK_GUIDANCE));

  const unavailableHtml = createControlStopOverlayMarkup({
    hotkeyLabel: "Ctrl+Shift+Esc",
    label: "Computer control active",
    shortcutRegistered: false,
  });
  assert.ok(
    !unavailableHtml.includes("Ctrl+Shift+Esc"),
    "unavailable shortcut must never advertise Ctrl+Shift+Esc",
  );
  assert.ok(unavailableHtml.includes(CONTROL_STOP_FALLBACK_GUIDANCE));
  assert.ok(unavailableHtml.includes(CONTROL_STOP_TRIGGER_URL));

  // 2. External shortcut registration status (like main.ts startup) + dynamic toggle + Stop click
  const loadedHtml: string[] = [];
  let visible = false;
  let stopCalls = 0;
  let willNavigateHandler:
    ((event: { preventDefault(): void }, url: string) => void) | undefined;

  const makeMockWindow = (): ControlStopOverlayWindowLikeV1 => ({
    destroy() {
      visible = false;
    },
    hide() {
      visible = false;
    },
    isDestroyed: () => false,
    isVisible: () => visible,
    loadURL(url: string) {
      loadedHtml.push(decodeDataUrl(url));
    },
    on: () => undefined,
    setAlwaysOnTop: () => undefined,
    setBounds: () => undefined,
    setContentProtection: () => undefined,
    setPosition: () => undefined,
    show() {
      visible = true;
    },
    showInactive() {
      visible = true;
    },
    webContents: {
      on(_event, listener) {
        willNavigateHandler = listener;
      },
      setWindowOpenHandler: () => ({ action: "deny" }),
    },
  });

  const externalOverlay = new ControlStopOverlayV1({
    onStop: () => {
      stopCalls += 1;
    },
    platform: "win32",
    shortcutRegistered: false,
    windowFactory: makeMockWindow,
  });

  externalOverlay.setControllerActive("computer", true);
  assert.equal(externalOverlay.getState().visible, true);
  assert.equal(externalOverlay.getState().shortcutRegistered, false);
  assert.equal(
    externalOverlay.getState().shortcutGuidance,
    CONTROL_STOP_FALLBACK_GUIDANCE,
  );
  assert.ok(!loadedHtml.at(-1)!.includes("Ctrl+Shift+Esc"));
  assert.ok(loadedHtml.at(-1)!.includes(CONTROL_STOP_FALLBACK_GUIDANCE));

  // Dynamic toggle to true while visible immediately advertises shortcut.
  externalOverlay.setShortcutRegistered(true);
  assert.equal(externalOverlay.getState().shortcutRegistered, true);
  assert.equal(externalOverlay.getState().shortcutGuidance, "Ctrl+Shift+Esc");
  assert.ok(loadedHtml.at(-1)!.includes("Ctrl+Shift+Esc"));

  // Dynamic toggle back to false removes shortcut advertisement immediately.
  externalOverlay.setShortcutRegistered(false);
  assert.equal(externalOverlay.getState().shortcutRegistered, false);
  assert.ok(!loadedHtml.at(-1)!.includes("Ctrl+Shift+Esc"));
  assert.ok(loadedHtml.at(-1)!.includes(CONTROL_STOP_FALLBACK_GUIDANCE));

  // Clicking Stop while shortcut is unavailable invokes onStop once and hides overlay.
  let prevented = false;
  assert.ok(willNavigateHandler);
  willNavigateHandler(
    {
      preventDefault() {
        prevented = true;
      },
    },
    CONTROL_STOP_TRIGGER_URL,
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(prevented, true);
  assert.equal(stopCalls, 1);
  assert.equal(externalOverlay.getState().visible, false);
  assert.equal(visible, false);
  externalOverlay.dispose();

  // 3. Direct shortcut registration alongside a second app owning the accelerator + teardown
  let secondAppOwnsShortcut = true;
  const unregistered: string[] = [];
  const loadedWithRegister: string[] = [];
  const managedOverlay = new ControlStopOverlayV1({
    onStop: () => undefined,
    platform: "win32",
    registerGlobalShortcut: () => !secondAppOwnsShortcut,
    unregisterGlobalShortcut: (accelerator) => {
      unregistered.push(accelerator);
    },
    windowFactory: () => ({
      ...makeMockWindow(),
      loadURL(url: string) {
        loadedWithRegister.push(decodeDataUrl(url));
      },
    }),
  });

  // Another app owns Ctrl+Shift+Esc -> registration returns false -> fallback copy rendered.
  managedOverlay.setControllerActive("browser", true);
  assert.equal(managedOverlay.getState().shortcutRegistered, false);
  assert.ok(!loadedWithRegister.at(-1)!.includes("Ctrl+Shift+Esc"));
  assert.ok(
    loadedWithRegister.at(-1)!.includes(CONTROL_STOP_FALLBACK_GUIDANCE),
  );

  // Hide and simulate second app releasing shortcut -> next show succeeds & advertises shortcut.
  managedOverlay.setControllerActive("browser", false);
  assert.equal(unregistered.length, 0);
  secondAppOwnsShortcut = false;
  managedOverlay.setControllerActive("browser", true);
  assert.equal(managedOverlay.getState().shortcutRegistered, true);
  assert.ok(loadedWithRegister.at(-1)!.includes("Ctrl+Shift+Esc"));

  // Teardown unregisters accelerator cleanly.
  managedOverlay.dispose();
  assert.deepEqual(unregistered, [defaultControlStopAccelerator()]);
  assert.equal(managedOverlay.getState().shortcutRegistered, false);
});

test("macOS driver maps keys, scroll and clicks to CoreGraphics and System Events, and needs Accessibility first", async () => {
  assert.deepEqual(macKeyStroke(parseKeyCombo("cmd+shift+t")), {
    kind: "char",
    using: ["command down", "shift down"],
    value: "t",
  });
  assert.deepEqual(macKeyStroke(parseKeyCombo("option+Left")), {
    kind: "code",
    using: ["option down"],
    value: "123",
  });
  assert.equal(macKeyStroke(parseKeyCombo("Enter")).value, "36");
  assert.equal(macScrollPixels(-120), -40);

  const display = { height: 1080, scale: 2, width: 1920 };
  const window = {
    bounds: { height: 600, width: 800, x: 10, y: 20 },
    processId: 42,
    processName: "Notes",
    title: "Shopping",
    uipiBlocked: false,
  };
  const scripts: { args: readonly string[]; script: string }[] = [];
  const commands: { args: readonly string[]; command: string }[] = [];
  let trusted = false;
  const driver = createMacComputerDriver({
    platform: "darwin",
    readPng: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    runCommand: async (command, args) => {
      commands.push({ args, command });
    },
    runScript: async (script, args) => {
      scripts.push({ args, script });
      if (script.includes("screenRecording:")) {
        return JSON.stringify({
          display,
          screenRecording: true,
          trusted,
          window,
        });
      }
      if (script.includes("initWithContentsOfFile")) {
        return JSON.stringify({ height: display.height, width: display.width });
      }
      return JSON.stringify(window);
    },
  });

  await assert.rejects(
    () => driver.launch(),
    (error: unknown) => {
      assert.equal((error as Error).message, MAC_ACCESSIBILITY_HELP);
      return true;
    },
  );

  trusted = true;
  const session = await driver.launch();
  const clicked = await session.click({
    absoluteX: 0,
    absoluteY: 0,
    button: "right",
    clickCount: 2,
    physicalX: 300.4,
    physicalY: 200.6,
  });
  assert.equal(clicked.window.title, "Shopping");
  assert.deepEqual(scripts.at(-1)?.args, ["300", "201", "right", "2"]);
  assert.match(scripts.at(-1)?.script ?? "", /CGEventCreateMouseEvent/);

  await session.typeText({ text: "x".repeat(450) });
  assert.equal(
    scripts.filter((entry) => entry.script.includes("keystroke(argv[0])"))
      .length,
    3,
  );

  const shot = await session.screenshot();
  assert.equal(shot.width, 1920);
  assert.equal(shot.monitors[0]?.dpiScale, 1);
  assert.equal(commands[0]?.command, "/usr/sbin/screencapture");
  // Nothing is being worked in from behind, so it is the whole display.
  assert.equal(commands[0]?.args.includes("-l"), false);

  await session.close();
  assert.equal(session.isAlive(), false);
  await assert.rejects(() => session.typeText({ text: "late" }));

  await assert.rejects(
    () => createMacComputerDriver({ platform: "win32" }).launch(),
    /only available on macOS/,
  );
});

/* ====================================================================== */
/* Working app: open_app and putting it back in front                      */
/* ====================================================================== */

function windowFor(
  processId: number,
  processName: string,
): ComputerWindowInfoV1 {
  return {
    bounds: { height: 600, width: 800, x: 0, y: 0 },
    processId,
    processName,
    title: `${processName} window`,
    uipiBlocked: false,
  };
}

test("the manager brings the opened app back in front before typing", async () => {
  const calls: string[] = [];
  let front = windowFor(7, "Teyrin");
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
      calls.push(`focus:${processId}`);
      if (processId === 42) front = windowFor(42, "Notes");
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
    openApp: async ({ name }) => {
      calls.push(`open:${name}`);
      front = windowFor(42, "Notes");
      return action("open_app");
    },
    pressKey: async () => action("key"),
    screenshot: async () => {
      throw new Error("not used");
    },
    scroll: async () => action("scroll"),
    typeText: async ({ text }) => {
      calls.push(`type:${text}:${front.processName}`);
      return action("type");
    },
  };
  const manager = new ComputerControlManagerV1({
    driver: { launch: async () => session },
    selfProcessId: 7,
  });

  await manager.openApp("Notes.app");
  assert.equal(manager.getTarget()?.processName, "Notes");

  // The owner clicks Approve in Teyrin, which brings Teyrin forward.
  front = windowFor(7, "Teyrin");
  await manager.typeText("hello");
  assert.deepEqual(calls, ["open:Notes", "focus:42", "type:hello:Notes"]);
  assert.equal(manager.getTarget()?.processId, 42);

  // If the app has gone, nothing is typed into whatever is in front.
  session.focusProcess = async () => windowFor(7, "Teyrin");
  await assert.rejects(() => manager.typeText("again"), /back to the front/);
  assert.equal(manager.getTarget(), undefined);
  assert.equal(calls.filter((entry) => entry.startsWith("type:")).length, 1);

  await manager.stopAll();
  assert.equal(manager.getTarget(), undefined);
});

test("open_app refuses paths, commands and terminals", async () => {
  const manager = new ComputerControlManagerV1({
    driver: {
      launch: async () => {
        throw new Error("should not launch");
      },
    },
  });
  for (const bad of [
    "/bin/zsh",
    "Notes; rm -rf ~",
    "'Notes'",
    "",
    "a".repeat(90),
  ]) {
    await assert.rejects(() => manager.openApp(bad), /plain app name/);
  }
  for (const shell of [
    "Terminal",
    "iTerm",
    "powershell",
    "cmd.exe",
    "Script Editor",
  ]) {
    await assert.rejects(
      () => manager.openApp(shell),
      /terminals or script hosts/,
    );
  }
});

test("macOS driver opens apps through Launch Services and restores focus", async () => {
  const notes = windowFor(42, "Notes");
  const teyrin = windowFor(7, "Teyrin");
  let front = teyrin;
  const commands: { args: readonly string[]; command: string }[] = [];
  let resolveResult: Record<string, string> | undefined = {
    bundleId: "com.apple.Notes",
    name: "Notes",
    path: "/System/Applications/Notes.app",
  };
  const driver = createMacComputerDriver({
    platform: "darwin",
    runCommand: async (command, args) => {
      commands.push({ args, command });
      front = notes;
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
      if (script.includes("fullPathForApplication")) {
        if (!resolveResult) throw new Error("Error: APP_NOT_FOUND");
        return JSON.stringify(resolveResult);
      }
      if (script.includes("runningApplicationsWithBundleIdentifier")) {
        return JSON.stringify({ pids: [42], window: front });
      }
      if (script.includes("runningApplicationWithProcessIdentifier")) {
        return JSON.stringify(
          args[0] === "42"
            ? {
                bundleId: "com.apple.Notes",
                path: "/System/Applications/Notes.app",
                running: true,
                window: front,
              }
            : { running: false, window: front },
        );
      }
      return JSON.stringify(front);
    },
    sleep: async () => undefined,
  });
  const session = await driver.launch();

  const opened = await session.openApp!({ name: "Notes" });
  assert.equal(opened.window.processId, 42);
  assert.equal(opened.detail, "Notes");
  assert.deepEqual(commands[0], {
    args: ["-a", "/System/Applications/Notes.app"],
    command: "/usr/bin/open",
  });

  // Already in front: no second open.
  assert.equal((await session.focusProcess!(42)).processId, 42);
  assert.equal(commands.length, 1);
  // Teyrin came forward after an approval: Notes is opened again.
  front = teyrin;
  assert.equal((await session.focusProcess!(42)).processId, 42);
  assert.equal(commands.length, 2);

  resolveResult = {
    bundleId: "com.apple.Terminal",
    name: "Terminal",
    path: "/System/Applications/Utilities/Terminal.app",
  };
  await assert.rejects(
    () => session.openApp!({ name: "Term" }),
    /terminals or script tools/,
  );
  resolveResult = undefined;
  await assert.rejects(
    () => session.openApp!({ name: "Nope" }),
    /no app called "Nope"/,
  );
  assert.equal(commands.length, 2);
});

test("macOS UI inspection reads visible text such as Calculator's result, capped below controls", () => {
  assert.match(INSPECT_SCRIPT, /textRoles = \{ AXStaticText: 1 \}/);
  assert.match(INSPECT_SCRIPT, /controlType: 'StaticText'/);
  assert.match(
    INSPECT_SCRIPT,
    /maxText = Math\.max\(20, Math\.floor\(maxElements \/ 3\)\)/,
  );
  // A password box is never read, by either route.
  assert.match(INSPECT_SCRIPT, /name: secret \? '' : words\(/);
  assert.match(
    INSPECT_SCRIPT,
    /p\.subrole === 'AXSecureTextField' \? '' : name/,
  );
});

test("IR-414-03: rejects out-of-bounds clamped clicks/scrolls, rejects moved windows or changed display scale/layout, and preserves macOS multi-display dpiScale", async () => {
  let monitors: MonitorBoundsV1[] = [
    {
      dpiScale: 2,
      id: "main",
      logicalBounds: { height: 900, width: 1440, x: 0, y: 0 },
      name: "Main display",
      physicalBounds: { height: 900, width: 1440, x: 0, y: 0 },
      primary: true,
    },
  ];
  let currentWindow: ComputerWindowInfoV1 = {
    bounds: { height: 600, width: 800, x: 100, y: 100 },
    processId: 400,
    processName: "Notes",
    title: "Notes",
    uipiBlocked: false,
  };
  const clicks: ComputerClickCommandV1[] = [];
  const scrolls: ComputerScrollCommandV1[] = [];

  const driver: ComputerControlDriverV1 = {
    async launch() {
      return {
        isAlive: () => true,
        async close() {},
        async inspectUi() {
          return {
            capturedAt: new Date().toISOString(),
            elements: [],
            monitors,
            truncated: false,
            virtualDesktop: computeVirtualDesktopBounds(monitors),
            window: currentWindow,
          };
        },
        async screenshot() {
          return {
            height: 900,
            monitors,
            png: Buffer.from(SAMPLE_PNG),
            virtualDesktop: computeVirtualDesktopBounds(monitors),
            width: 1440,
            window: currentWindow,
          };
        },
        async click(cmd) {
          clicks.push(cmd);
          return {
            action: "click",
            applied: true,
            uipiBlocked: false,
            window: currentWindow,
          };
        },
        async scroll(cmd) {
          scrolls.push(cmd);
          return {
            action: "scroll",
            applied: true,
            uipiBlocked: false,
            window: currentWindow,
          };
        },
        async typeText() {
          return {
            action: "type",
            applied: true,
            uipiBlocked: false,
            window: currentWindow,
          };
        },
        async pressKey() {
          return {
            action: "key",
            applied: true,
            uipiBlocked: false,
            window: currentWindow,
          };
        },
      };
    },
  };

  const manager = new ComputerControlManagerV1({
    driver,
    selfProcessId: 99999,
  });
  try {
    // 1. Out-of-bounds click (2100, 310 on 1440x900) MUST throw and dispatch 0 clicks
    await manager.inspectUi();
    await assert.rejects(
      () => manager.click({ x: 2100, y: 310 }),
      ComputerCoordinateOutOfBoundsError,
    );
    assert.equal(clicks.length, 0);

    // 2. Out-of-bounds scroll MUST throw and dispatch 0 scrolls
    await assert.rejects(
      () => manager.scroll({ deltaY: -120, x: -50, y: 100 }),
      ComputerCoordinateOutOfBoundsError,
    );
    assert.equal(scrolls.length, 0);

    // 3. Moving the window between observation and action MUST throw ComputerTargetMismatchError
    currentWindow = {
      ...currentWindow,
      bounds: { height: 600, width: 800, x: 1600, y: 120 },
    };
    await assert.rejects(
      () => manager.click({ x: 200, y: 200 }),
      ComputerTargetMismatchError,
    );
    assert.equal(clicks.length, 0);

    // 4. Changing display scale / adding a display after observation MUST throw ComputerTargetMismatchError
    await manager.screenshot();
    monitors = [
      ...monitors,
      {
        dpiScale: 1,
        id: "display-2",
        logicalBounds: { height: 1080, width: 1920, x: 1440, y: 0 },
        name: "Display 2",
        physicalBounds: { height: 1080, width: 1920, x: 1440, y: 0 },
        primary: false,
      },
    ];
    await assert.rejects(
      () => manager.click({ x: 200, y: 200 }),
      ComputerTargetMismatchError,
    );
    assert.equal(clicks.length, 0);

    // 5. Re-observing after layout/window settle allows valid in-bounds click
    await manager.inspectUi();
    await manager.click({ x: 200, y: 200 });
    assert.equal(clicks.length, 1);

    // 6. macOS monitorsFor preserves multi-display bounds in Cocoa point space
    const macMonitors = monitorsFor(
      { height: 900, primary: true, scale: 2, width: 1440, x: 0, y: 0 },
      [
        { height: 900, primary: true, scale: 2, width: 1440, x: 0, y: 0 },
        { height: 1080, primary: false, scale: 1, width: 1920, x: 1440, y: 0 },
      ],
    );
    assert.equal(macMonitors.length, 2);
    assert.equal(macMonitors[0]?.dpiScale, 1);
    assert.equal(macMonitors[0]?.physicalBounds.width, 1440);
    assert.equal(macMonitors[1]?.dpiScale, 1);
    assert.equal(macMonitors[1]?.physicalBounds.x, 1440);
  } finally {
    await manager.stopAll("test finished");
  }
});
