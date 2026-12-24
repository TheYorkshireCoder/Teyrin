import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { verifyRendererOutput } from "./verify-renderer-output.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "teyrin-renderer-output-"));
  const assetsPath = join(root, "assets");
  const htmlPath = join(root, "index.html");
  await mkdir(assetsPath);
  await writeFile(
    htmlPath,
    '<script type="module" src="./assets/current.js"></script><link rel="stylesheet" href="./assets/current.css">',
    "utf8",
  );
  await writeFile(join(assetsPath, "current.js"), "export {};", "utf8");
  await writeFile(join(assetsPath, "current.css"), "body {}", "utf8");
  return { assetsPath, htmlPath };
}

test("accepts exactly the assets referenced by renderer HTML", async () => {
  const paths = await fixture();
  assert.deepEqual(await verifyRendererOutput(paths), {
    assets: ["current.css", "current.js"],
  });
});

test("accepts an image asset referenced by the built JavaScript entry", async () => {
  const paths = await fixture();
  await writeFile(
    join(paths.assetsPath, "current.js"),
    'const mark = "teyrin-mark.png"; export { mark };',
    "utf8",
  );
  await writeFile(join(paths.assetsPath, "teyrin-mark.png"), "png", "utf8");
  assert.deepEqual(await verifyRendererOutput(paths), {
    assets: ["current.css", "current.js", "teyrin-mark.png"],
  });
});

test("accepts single-quoted renderer asset references", async () => {
  const paths = await fixture();
  await writeFile(
    paths.htmlPath,
    "<script type='module' src='./assets/current.js'></script><link rel='stylesheet' href='./assets/current.css'>",
    "utf8",
  );
  assert.deepEqual(await verifyRendererOutput(paths), {
    assets: ["current.css", "current.js"],
  });
});

test("strips query strings and fragments from renderer asset references", async () => {
  const paths = await fixture();
  await writeFile(
    paths.htmlPath,
    '<script type="module" src="./assets/current.js?v=1"></script><link rel="stylesheet" href="assets/current.css#main">',
    "utf8",
  );
  assert.deepEqual(await verifyRendererOutput(paths), {
    assets: ["current.css", "current.js"],
  });
});

test("rejects stale and missing renderer assets", async () => {
  const stale = await fixture();
  await writeFile(join(stale.assetsPath, "stale.js"), "export {};", "utf8");
  await assert.rejects(verifyRendererOutput(stale), /stale=stale\.js/u);

  const missing = await fixture();
  await writeFile(
    missing.htmlPath,
    '<script type="module" src="./assets/missing.js"></script>',
    "utf8",
  );
  await assert.rejects(verifyRendererOutput(missing), /missing=missing\.js/u);
});
