import assert from "node:assert/strict";
import test from "node:test";

import {
  BACKGROUND_LAUNCH_FLAG,
  formatTrayStatusSummary,
  isBackgroundLaunch,
  resolveLoginItemSettings,
  shouldHideToTrayOnClose,
} from "../src/main/tray-lifecycle.js";

test("isBackgroundLaunch detects --background flag cleanly", () => {
  assert.equal(isBackgroundLaunch(["Teyrin.exe"]), false);
  assert.equal(
    isBackgroundLaunch(["Teyrin.exe", BACKGROUND_LAUNCH_FLAG]),
    true,
  );
});

test("shouldHideToTrayOnClose keeps companion alive unless quitting or disabled", () => {
  assert.equal(
    shouldHideToTrayOnClose({
      companionEnabled: true,
      isQuitting: false,
      runInTray: true,
    }),
    true,
  );
  assert.equal(
    shouldHideToTrayOnClose({
      companionEnabled: true,
      isQuitting: true,
      runInTray: true,
    }),
    false,
  );
  assert.equal(
    shouldHideToTrayOnClose({
      companionEnabled: true,
      isQuitting: false,
      runInTray: false,
    }),
    false,
  );
  assert.equal(
    shouldHideToTrayOnClose({
      companionEnabled: false,
      isQuitting: false,
      runInTray: true,
    }),
    false,
  );
});

test("a packaged test copy cannot add or remove the owner's login item", () => {
  for (const platform of ["darwin", "win32"] as const) {
    for (const startWithWindows of [false, true]) {
      assert.equal(
        resolveLoginItemSettings({
          execPath: "test-copy",
          isTestCopy: true,
          isPackaged: true,
          platform,
          startWithWindows,
        }),
        null,
      );
    }
  }
});

test("resolveLoginItemSettings skips unpackaged dev runs and sets --background for packaged installs", () => {
  assert.equal(
    resolveLoginItemSettings({
      execPath: "electron.exe",
      isPackaged: false,
      startWithWindows: true,
    }),
    null,
  );
  assert.deepEqual(
    resolveLoginItemSettings({
      execPath: "C:\\Apps\\Teyrin.exe",
      isPackaged: true,
      platform: "win32",
      startWithWindows: true,
    }),
    {
      args: ["--background"],
      openAtLogin: true,
      path: "C:\\Apps\\Teyrin.exe",
    },
  );
  assert.deepEqual(
    resolveLoginItemSettings({
      execPath: "C:\\Apps\\Teyrin.exe",
      isPackaged: true,
      platform: "win32",
      startWithWindows: false,
    }),
    {
      args: ["--background"],
      openAtLogin: false,
      path: "C:\\Apps\\Teyrin.exe",
    },
  );
});

test("formatTrayStatusSummary reports off, ready, and connected states", () => {
  assert.deepEqual(
    formatTrayStatusSummary({
      companionEnabled: false,
      connectedClients: 0,
      running: false,
    }),
    {
      statusLabel: "Mobile Companion: Off",
      tooltip: "Teyrin",
    },
  );
  assert.deepEqual(
    formatTrayStatusSummary({
      companionEnabled: true,
      connectedClients: 0,
      running: true,
    }),
    {
      statusLabel: "Mobile Companion: Ready",
      tooltip: "Teyrin — Mobile Companion ready",
    },
  );
  assert.deepEqual(
    formatTrayStatusSummary({
      companionEnabled: true,
      connectedClients: 2,
      running: true,
    }),
    {
      statusLabel: "Mobile Companion: Connected (2)",
      tooltip: "Teyrin — Mobile Companion active (2 connected)",
    },
  );
});
