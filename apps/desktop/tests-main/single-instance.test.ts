import assert from "node:assert/strict";
import test from "node:test";

import { establishSingleInstance } from "../src/main/single-instance.js";

test("a second desktop process exits before it can issue workspace authority", () => {
  let quit = false;
  let listenerRegistered = false;
  const primary = establishSingleInstance({
    focusPrimaryWindow: () => undefined,
    onSecondInstance: () => {
      listenerRegistered = true;
    },
    quit: () => {
      quit = true;
    },
    requestLock: () => false,
  });
  assert.equal(primary, false);
  assert.equal(quit, true);
  assert.equal(listenerRegistered, false);
});

test("the primary process focuses its one window for a second launch", () => {
  let focused = 0;
  let secondInstance: (() => void) | undefined;
  const primary = establishSingleInstance({
    focusPrimaryWindow: () => {
      focused += 1;
    },
    onSecondInstance: (listener) => {
      secondInstance = listener;
    },
    quit: () => undefined,
    requestLock: () => true,
  });
  assert.equal(primary, true);
  secondInstance?.();
  assert.equal(focused, 1);
});
