/* global process */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

/*
 * Draws a real PDF in the built, locked-down drawing window. Needs a desktop
 * session, so it is separate from the main tests.
 */
const electron = (await import("electron")).default;

async function inElectron(harness) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout, stderr } = await promisify(execFile)(
    electron,
    [
      join(import.meta.dirname, harness),
      // Or macOS may ask about reopening windows after a run was stopped.
      "-ApplePersistenceIgnoreState",
      "YES",
    ],
    { env, killSignal: "SIGKILL", timeout: 30_000 },
  );
  const line = /^RESULT (.*)$/mu.exec(stdout)?.[1];
  assert.ok(line, `${stdout}\n${stderr}`);
  return JSON.parse(line);
}

test("a PDF page is drawn as it looks, in a window that reaches nothing else", async () => {
  assert.deepEqual(await inElectron("file-page-view-harness.cjs"), {
    brokenDrawn: false,
    corner: [true, true],
    missing: [0, 1],
    mm: { height: 297, width: 210 },
    otherFile: 404,
    pictureSquare: true,
    printedVector: [2, true],
    reached: false,
    stopped: true,
    whole: [true, false],
  });
});

test("PDF forms are filled in and drawings measured, in any language", async () => {
  assert.deepEqual(await inElectron("pdf-forms-harness.cjs"), {
    again: [2, 5, 0],
    broken: null,
    filled: {
      bytes: true,
      filled: 4,
      missing: ["signature"],
      names: ["company", "insured", "country", "size", "postcode"],
      placed: 0,
      problems: ["postcode holds at most 8 characters"],
    },
    flat: {
      bytes: true,
      filled: 0,
      missing: ["name", "Not printed"],
      names: [],
      placed: 4,
      problems: [],
    },
    // Points put roughly on the corners land exactly on them.
    measured: {
      exact: [[true, true, true, true], [true, true], [false]],
      picture: true,
      scales: ["1:100"],
      shapes: [
        [
          [100, 197],
          [160, 197],
          [160, 157],
          [100, 157],
        ],
        [
          [100, 197],
          [160, 197],
        ],
      ],
    },
    nothing: {
      filled: 0,
      missing: ["name"],
      names: [],
      placed: 0,
      problems: [],
    },
    turned: 4,
  });
});
