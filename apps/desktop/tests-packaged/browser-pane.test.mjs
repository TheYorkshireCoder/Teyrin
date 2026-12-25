/* global process */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import console from "node:console";
import test from "node:test";
import { promisify } from "node:util";

/*
 * Runs the built browser pane in a real, hidden Electron window. Needs a
 * desktop session, so it is separate from the main tests.
 */
const electron = (await import("electron")).default;

test("the browser pane is shared, walled off, and handed back", async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout, stderr } = await promisify(execFile)(
    electron,
    [
      join(import.meta.dirname, "browser-pane-harness.cjs"),
      // After a crash macOS would ask about reopening windows, and wait.
      "-ApplePersistenceIgnoreState",
      "YES",
    ],
    {
      env,
      killSignal: "SIGKILL",
      timeout: 45_000,
    },
  );
  const line = /^RESULT (.*)$/mu.exec(stdout)?.[1];
  assert.ok(line, `${stdout}\n${stderr}`);
  const result = JSON.parse(line);
  console.log("open", result.openMs, "shot", result.offstageShotMs);
  console.log("covered", result.coveredMs);

  console.log("first", result.firstMs);
  assert.equal(result.first.title, "Home", "a new tab opens for Teyrin");
  assert.deepEqual(result.firstShot, result.hiddenShot);
  assert.equal(result.firstBack, false, "the empty page is not in the way");
  console.log("followed a link", result.followMs);
  assert.match(result.followed, /second/u);
  assert.ok(result.followMs < 2_000, "a link is not held up by drawing");

  assert.equal(result.owner.tabs[0].title, "Home");
  assert.equal(result.owner.controlled, false);
  assert.ok(result.ownerBlocked, "a metadata address is refused");

  assert.equal(result.controlled, true);
  assert.match(result.read, /Hello Ada/u);
  assert.match(result.read, /Drawn/u, "a page that updates as it draws does");
  assert.match(result.read, /node:undefined bridge:undefined/u);
  assert.equal(result.ownEscapes, 0, "Teyrin's own Escape is not a stop");
  assert.equal(result.ownerEscapes, 1, "the owner's Escape is");

  assert.deepEqual(result.hiddenShot, { height: 800, width: 1280 });
  assert.ok(result.offstageShotMs < 1_500, `${result.offstageShotMs} ms`);
  assert.deepEqual(result.shownShot, { height: 400, width: 500 });
  assert.deepEqual(result.bounds, { height: 400, width: 500, x: 100, y: 50 });

  assert.match(result.coveredRead, /Drawn/u, "a covered page still updates");
  assert.ok(result.coveredMs < 1_500, `${result.coveredMs} ms`);

  assert.equal(result.tabs.length, 2);
  assert.equal(result.tabs[1].title, "Second");
  assert.equal(result.file, "a,b\n1,2\n");
  assert.match(result.redirect, /Blocked/u);

  assert.equal(result.after.controlled, false);
  assert.ok(result.after.tabs.length > 0, "the owner keeps the pages");
  assert.ok(result.attached.every((attached) => !attached));
  assert.equal(result.cookies, 0);
  assert.equal(result.cleared, 0);
  assert.ok(result.announced);
});
