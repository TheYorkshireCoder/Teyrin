import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { deleteRaceChats, deleteRaceFolders } from "./head-to-head.mjs";

test("a finished race deletes its own chats and reports any left behind", async () => {
  const deleted = [];
  globalThis.window = {
    teyrin: {
      chat: {
        delete: async (id) => {
          if (id === "stuck") throw new Error("busy");
          deleted.push(id);
        },
      },
    },
  };
  try {
    const page = { evaluate: async (run, input) => run(input) };
    const left = await deleteRaceChats(page, new Set(["one", "stuck", "two"]));
    assert.deepEqual(deleted, ["one", "two"]);
    assert.equal(left, 1);
  } finally {
    delete globalThis.window;
  }
});

test("only race folders directly inside the temporary folder are deleted", () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-clean-up-"));
  try {
    const race = join(root, "teyrin-h2h-csv-abc123");
    const other = join(root, "my-project");
    const nested = join(other, "teyrin-h2h-not-ours");
    for (const dir of [race, nested]) mkdirSync(dir, { recursive: true });
    deleteRaceFolders([race, other, nested], root);
    assert.equal(existsSync(race), false);
    assert.equal(existsSync(nested), true);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
