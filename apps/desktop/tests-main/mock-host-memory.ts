import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import type { TestContext } from "node:test";

import { LocalResourceManagerV1 } from "../src/main/local-resource-manager.js";

export const GB = 1024 * 1024 * 1024;

/** Sets this computer's memory, whatever it really has free at the time. */
export function mockHostMemory(t: TestContext, freeBytes: number): void {
  t.mock.method(os, "totalmem", () => 16 * GB);
  t.mock.method(os, "freemem", () => freeBytes);
  t.mock.method(process, "availableMemory", () => freeBytes);
  // Without this, code that imported these by name still sees the real figures.
  syncBuiltinESMExports();
  // The system's own reading of how short of memory it is would win otherwise.
  t.mock.method(
    LocalResourceManagerV1.prototype,
    "sampleMemoryPressure",
    async () => {
      throw new Error("No real memory readings in this test.");
    },
  );
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}
