import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

import {
  setStepTimingDirectory,
  startStepTimer,
  stepTimingLogPath,
} from "../src/main/step-timing.js";

let directory = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "teyrin-timing-"));
  setStepTimingDirectory(directory);
});
afterEach(() => {
  setStepTimingDirectory(undefined);
  rmSync(directory, { force: true, recursive: true });
});

const lines = () =>
  readFileSync(stepTimingLogPath(directory), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

function hold(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

test("a wait and a freeze are told apart, and only times are written", async () => {
  const timing = startStepTimer("chat");
  await wait(400);
  timing.mark("files_listed");
  hold(500);
  timing.mark("asked_ai");
  timing.mark("asked_ai");
  timing.finish();
  timing.finish();
  const [line, ...more] = lines();
  assert.equal(more.length, 0);
  assert.deepEqual(Object.keys(line!).sort(), [
    "at",
    "freezes",
    "job",
    "schemaVersion",
    "steps",
    "totalMs",
  ]);
  const steps = line!.steps as Record<string, number>;
  assert.ok(steps.asked_ai! - steps.files_listed! >= 490);
  const freezes = line!.freezes as { fromMs: number; ms: number }[];
  const held = freezes.find((entry) => entry.ms >= 400);
  assert.ok(held, "the freeze is recorded");
  assert.ok(held.fromMs >= 250, "the wait before it is not a freeze");
});

test("a private chat leaves nothing behind", () => {
  const timing = startStepTimer("chat", false);
  timing.mark("asked_ai");
  timing.finish();
  assert.equal(existsSync(stepTimingLogPath(directory)), false);
});

test("the log is kept small and a log that cannot be written is ignored", () => {
  const path = stepTimingLogPath(directory);
  writeFileSync(path, "x".repeat(300 * 1024));
  startStepTimer("open_folder").finish();
  assert.equal(lines().length, 1);
  assert.equal(existsSync(`${path}.old`), true);
  setStepTimingDirectory(join(path, "not-a-folder"));
  assert.doesNotThrow(() => startStepTimer("chat").finish());
});
