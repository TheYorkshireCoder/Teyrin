// Starts the real app with an empty, throwaway profile and checks what a new
// person meets first, then that a crashed window is recorded and comes back.
// Needs `pnpm run build`; it sends no messages and uses no keys.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";

import { _electron as electron } from "@playwright/test";

const DESKTOP_DIR = resolve(import.meta.dirname, "..");
const built = existsSync(join(DESKTOP_DIR, "dist/main/main.js"));
const { version } = JSON.parse(
  readFileSync(join(DESKTOP_DIR, "package.json"), "utf8"),
);
// A release build has a feedback address; an ordinary build has none.
const canSendFeedback =
  built &&
  Boolean(
    JSON.parse(
      readFileSync(join(DESKTOP_DIR, "dist/main/build-info.json"), "utf8"),
    ).feedbackUrl,
  );
// Replies can be reported only when the built app ships a valid HTTPS phone-link relay.
const canReportReplies = (() => {
  if (!built) return false;
  try {
    const value = JSON.parse(
      readFileSync(join(DESKTOP_DIR, "dist/main/phone-link.json"), "utf8"),
    );
    if (value?.schemaVersion !== 1 || typeof value?.relayUrl !== "string") {
      return false;
    }
    return new URL(value.relayUrl).protocol === "https:";
  } catch {
    return false;
  }
})();

test(
  "a fresh app starts, and survives a crashed window",
  { skip: built ? false : "needs pnpm run build", timeout: 90_000 },
  async () => {
    const profile = realpathSync(mkdtempSync(join(tmpdir(), "teyrin-start-")));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await electron.launch({
      args: [DESKTOP_DIR, `--user-data-dir=${profile}`, "--use-mock-keychain"],
      env,
    });
    try {
      const page = await app.firstWindow();
      await page
        .getByRole("navigation", { name: "Primary" })
        .waitFor({ timeout: 30_000 });
      assert.equal(
        await app.evaluate(({ app: main }) => main.getPath("userData")),
        profile,
      );
      const about = () => page.evaluate(() => globalThis.teyrin.about.get());
      assert.deepEqual(await about(), {
        canReportReplies,
        canSendFeedback,
        crashes: 0,
        version,
      });
      const update = await page.evaluate(() =>
        globalThis.teyrin.appUpdate.status(),
      );
      assert.equal(update.state, "unsupported");

      const back = app.evaluate(
        ({ BrowserWindow }) =>
          new Promise((done) => {
            const contents = BrowserWindow.getAllWindows()[0].webContents;
            contents.once("render-process-gone", () =>
              contents.once("did-finish-load", () => done(true)),
            );
            contents.forcefullyCrashRenderer();
          }),
      );
      assert.equal(await back, true);
      const state = await app.evaluate(async ({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        return contents.executeJavaScript("window.teyrin.about.get()", true);
      });
      assert.equal(state.crashes, 1);
      const record = readFileSync(join(profile, "logs/crashes.jsonl"), "utf8");
      assert.equal(JSON.parse(record).kind, "window");
    } finally {
      await app.close().catch(() => app.process().kill("SIGKILL"));
      rmSync(profile, { force: true, recursive: true });
    }
  },
);
