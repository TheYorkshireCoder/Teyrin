import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CHROME_EXTENSION_FOLDER_NAME,
  placeChromeExtension,
  refreshChromeExtension,
} from "../src/main/chrome-extension-folder.js";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "teyrin-ext-")));
  const source = join(root, "source");
  const apps = join(root, "Applications");
  const home = join(root, "home");
  for (const folder of [source, apps, home]) await mkdir(folder);
  await writeFile(join(source, "manifest.json"), '{"name":"Teyrin"}');
  await writeFile(join(source, "background.js"), "one");
  return { apps, home, root, source };
}

test("the extension is copied somewhere Chrome can open and kept up to date", async (t) => {
  const { apps, home, root, source } = await fixture();
  t.after(() => rm(root, { force: true, recursive: true }));
  const parents = [apps, home];

  await refreshChromeExtension({ parents, source });
  await assert.rejects(
    readFile(join(apps, CHROME_EXTENSION_FOLDER_NAME, "manifest.json")),
  );

  const placed = await placeChromeExtension({ parents, source });
  assert.equal(placed, join(apps, CHROME_EXTENSION_FOLDER_NAME));
  await writeFile(join(source, "background.js"), "two");
  await refreshChromeExtension({ parents, source });
  assert.equal(await readFile(join(placed, "background.js"), "utf8"), "two");
});

test("another folder of the same name, or a link, is left alone", async (t) => {
  const { apps, home, root, source } = await fixture();
  t.after(() => rm(root, { force: true, recursive: true }));
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "manifest.json"), '{"name":"Teyrin"}');
  await symlink(
    elsewhere,
    join(apps, CHROME_EXTENSION_FOLDER_NAME),
    process.platform === "win32" ? "junction" : "dir",
  );
  await mkdir(join(home, CHROME_EXTENSION_FOLDER_NAME));
  await writeFile(
    join(home, CHROME_EXTENSION_FOLDER_NAME, "notes.txt"),
    "mine",
  );

  const parents = [apps, home];
  await refreshChromeExtension({ parents, source });
  assert.equal(await placeChromeExtension({ parents, source }), source);
  await assert.rejects(readFile(join(elsewhere, "background.js")));
  await assert.rejects(
    readFile(join(home, CHROME_EXTENSION_FOLDER_NAME, "background.js")),
  );
});

test("a place that cannot be written to is skipped", async (t) => {
  const { apps, home, root, source } = await fixture();
  const unwritable =
    process.platform === "win32" ? join(root, "occupied-file") : apps;
  if (process.platform === "win32") {
    await writeFile(unwritable, "not a directory");
  } else {
    await chmod(apps, 0o500);
  }
  t.after(async () => {
    if (process.platform !== "win32") await chmod(apps, 0o700);
    await rm(root, { force: true, recursive: true });
  });
  assert.equal(
    await placeChromeExtension({ parents: [unwritable, home], source }),
    join(home, CHROME_EXTENSION_FOLDER_NAME),
  );
});
