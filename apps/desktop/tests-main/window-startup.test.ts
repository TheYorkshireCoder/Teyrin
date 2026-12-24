import assert from "node:assert/strict";
import test from "node:test";

import {
  presentPrimaryWindowMaximized,
  whenReadyToPresent,
  type PrimaryWindowPresentation,
} from "../src/main/window-startup.js";

function windowFixture(options?: {
  readonly destroyed?: boolean;
  readonly maximizeHiddenWindow?: boolean;
  readonly minimized?: boolean;
}): { readonly calls: string[]; readonly window: PrimaryWindowPresentation } {
  const calls: string[] = [];
  let maximized = false;
  let visible = false;
  return {
    calls,
    window: {
      focus: () => calls.push("focus"),
      isDestroyed: () => options?.destroyed ?? false,
      isMaximized: () => maximized,
      isMinimized: () => options?.minimized ?? false,
      maximize: () => {
        calls.push("maximize");
        if (visible || options?.maximizeHiddenWindow) maximized = true;
      },
      restore: () => calls.push("restore"),
      show: () => {
        calls.push("show");
        visible = true;
      },
    },
  };
}

test("presents a hidden primary window maximized even when Windows ignores the first request", () => {
  const fixture = windowFixture();
  presentPrimaryWindowMaximized(fixture.window);
  assert.deepEqual(fixture.calls, ["maximize", "show", "maximize", "focus"]);
});

test("restores and maximizes the primary window on a second launch", () => {
  const fixture = windowFixture({ minimized: true });
  presentPrimaryWindowMaximized(fixture.window);
  assert.deepEqual(fixture.calls, [
    "restore",
    "maximize",
    "show",
    "maximize",
    "focus",
  ]);
});

test("does not touch a destroyed primary window", () => {
  const fixture = windowFixture({ destroyed: true });
  presentPrimaryWindowMaximized(fixture.window);
  assert.deepEqual(fixture.calls, []);
});

test("a Linux window is shown once even if it is never painted while hidden", () => {
  for (const [platform, events, shown] of [
    ["linux", ["did-finish-load"], 1],
    ["linux", ["ready-to-show", "did-finish-load"], 1],
    ["darwin", ["did-finish-load"], 0],
    ["darwin", ["ready-to-show"], 1],
  ] as const) {
    const listeners = new Map<string, () => void>();
    const once = (event: string, listener: () => void) =>
      listeners.set(event, listener);
    let count = 0;
    whenReadyToPresent(
      { once, webContents: { once } },
      () => (count += 1),
      platform,
    );
    for (const event of events) listeners.get(event)?.();
    assert.equal(count, shown, `${platform}: ${events.join(", ")}`);
  }
});
