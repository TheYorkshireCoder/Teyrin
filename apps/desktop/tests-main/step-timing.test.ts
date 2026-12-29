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

test("tool-first, text-only, and cancelled turns record full lifecycle milestones without closing early", async () => {
  // 1. Tool-first reply: first provider event must NOT stop recording tools, first_token, first_useful_text, or completed.
  const toolTurn = startStepTimer("chat");
  toolTurn.mark("asked_ai");
  await wait(15);
  toolTurn.mark("first_provider_event");
  toolTurn.mark("first_token");
  toolTurn.mark("first_useful_text");
  toolTurn.recordTool?.("weather.forecast", 210, "ok");
  toolTurn.recordTool?.("web.search", 380, "ok");
  // Simulate response_reset after tool round before final recommendation streams:
  toolTurn.resetStep?.("first_useful_text");
  await wait(20);
  toolTurn.mark("first_useful_text");
  await wait(10);
  toolTurn.mark("completed");
  toolTurn.finish(true);
  // Idempotent duplicate finish in finally block must not emit a second line:
  toolTurn.finish(false);

  // 2. Text-only reply:
  const textTurn = startStepTimer("chat");
  textTurn.mark("asked_ai");
  textTurn.mark("first_provider_event");
  textTurn.mark("first_token");
  textTurn.mark("first_useful_text");
  textTurn.mark("completed");
  textTurn.finish(true);

  // 3. Cancelled / errored reply records unfinished: true cleanly:
  const cancelledTurn = startStepTimer("chat");
  cancelledTurn.mark("asked_ai");
  cancelledTurn.mark("first_provider_event");
  cancelledTurn.recordTool?.("web.search", 95, "error");
  cancelledTurn.finish(false);

  const recorded = lines();
  assert.equal(recorded.length, 3);

  const toolSteps = recorded[0]!.steps as Record<string, number>;
  assert.equal(typeof toolSteps.asked_ai, "number");
  assert.equal(typeof toolSteps.first_provider_event, "number");
  assert.equal(typeof toolSteps.first_token, "number");
  assert.equal(typeof toolSteps.first_useful_text, "number");
  assert.equal(typeof toolSteps.completed, "number");
  assert.ok(
    toolSteps.first_useful_text! >= toolSteps.first_token!,
    "reset first_useful_text should be measured separately after tool round",
  );
  assert.ok(toolSteps.completed! >= toolSteps.first_useful_text!);
  assert.deepEqual(recorded[0]!.tools, [
    { category: "weather.forecast", ms: 210, status: "ok" },
    { category: "web.search", ms: 380, status: "ok" },
  ]);
  assert.equal(recorded[0]!.unfinished, undefined);

  const textSteps = recorded[1]!.steps as Record<string, number>;
  assert.equal(typeof textSteps.first_provider_event, "number");
  assert.equal(typeof textSteps.first_useful_text, "number");
  assert.equal(typeof textSteps.completed, "number");
  assert.equal(recorded[1]!.tools, undefined);

  assert.equal(recorded[2]!.unfinished, true);
  assert.deepEqual(recorded[2]!.tools, [
    { category: "web.search", ms: 95, status: "error" },
  ]);
});
