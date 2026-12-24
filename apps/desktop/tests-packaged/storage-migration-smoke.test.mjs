/* global process, setTimeout, window */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { _electron as electron } from "@playwright/test";
import { LocalStateStore } from "@teyrin/local-state";

/*
 * Starts the built desktop app (dist/main) on a disposable profile that holds
 * a legacy local-state database, and checks that startup migrates it before
 * the main window opens. Run after `corepack pnpm run build`.
 */

const electronExecutable = (await import("electron")).default;
const mainEntry = join(import.meta.dirname, "..", "dist", "main", "main.js");

function writeLegacyDatabase(path) {
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: {
      getProfileKey: () => ({ key: new Uint8Array(32).fill(5), keyId: "k" }),
    },
    profileId: "smoke",
  });
  const scope = { tenantId: "t", userId: "u", workspaceId: "w" };
  store.transaction((transaction) => {
    for (let version = 1; version <= 30; version++) {
      transaction.appendHistory({
        payload: { version },
        resourceId: "conversations",
        scope,
        table: "conversation.index",
      });
    }
  });
  store.close();
  const database = new DatabaseSync(path);
  database.exec("PRAGMA user_version = 0");
  database
    .prepare("UPDATE local_state_rows SET created_at = ?")
    .run("2020-01-01T00:00:00.000Z");
  database.close();
}

async function waitForMainWindow(app) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const main = app
      .windows()
      .find((page) => page.url().endsWith("index.html"));
    if (main) return main;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The main window did not open.");
}

function rowCount(path) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(
      database.prepare("SELECT COUNT(*) AS n FROM local_state_rows").get().n,
    );
  } finally {
    database.close();
  }
}

test(
  "startup migrates a legacy database and then opens the main window",
  { skip: !existsSync(mainEntry) && "build the desktop app first" },
  async () => {
    const profile = mkdtempSync(join(tmpdir(), "teyrin-storage-smoke-"));
    const legacy = join(profile, "secure", "smoke-legacy.sqlite");
    mkdirSync(join(profile, "secure"), { recursive: true });
    writeLegacyDatabase(legacy);
    const environment = { ...process.env };
    delete environment.VITE_DEV_SERVER_URL;
    let app;
    try {
      app = await electron.launch({
        args: [
          mainEntry,
          `--user-data-dir=${profile}`,
          "--disable-gpu",
          ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
        ],
        env: environment,
        executablePath: electronExecutable,
      });
      // The storage splash opens first; wait for the real window.
      const page = await waitForMainWindow(app);
      await page.waitForFunction(() => Boolean(window.teyrin), undefined, {
        timeout: 30_000,
      });
      // The splash, if it was shown, is gone once the main window exists.
      const titles = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((window) => window.getTitle()),
      );
      assert.equal(titles.length, 1, `windows: ${titles.join(", ")}`);
      assert.equal(rowCount(legacy), 1);
      assert.equal(rowCount(`${legacy}.pre-storage-v1.bak`), 30);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { force: true, recursive: true });
    }
  },
);
