import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  listAsarFileEntries,
  resolveAsarTarget,
} from "./check-package-artifact.mjs";

function makeAsarBuffer(headerTree, payloadText = "") {
  const json = Buffer.from(JSON.stringify(headerTree), "utf8");
  const header = Buffer.alloc(16);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(8 + json.length, 4);
  header.writeUInt32LE(4 + json.length, 8);
  header.writeUInt32LE(json.length, 12);
  return Buffer.concat([header, json, Buffer.from(payloadText, "utf8")]);
}

test("resolveAsarTarget resolves direct app.asar and macOS .app/Contents/Resources/app.asar", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-asar-check-"));
  try {
    const appDir = join(root, "Teyrin.app");
    const resourcesDir = join(appDir, "Contents", "Resources");
    await mkdir(resourcesDir, { recursive: true });
    const macAsar = join(resourcesDir, "app.asar");
    await writeFile(macAsar, "stub", "utf8");

    const fromBundle = await resolveAsarTarget(appDir);
    assert.equal(fromBundle.target, macAsar);
    assert.equal(fromBundle.info?.isFile(), true);

    const fromDirect = await resolveAsarTarget(macAsar);
    assert.equal(fromDirect.target, macAsar);
    assert.equal(fromDirect.info?.isFile(), true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("listAsarFileEntries reads real ASAR directory entries and fails closed on malformed headers", () => {
  const valid = makeAsarBuffer({
    files: {
      dist: {
        files: {
          main: {
            files: {
              "verification-scope.js": { offset: "0", size: 24 },
              "sample.test.js": { offset: "24", size: 10 },
            },
          },
        },
      },
    },
  });
  assert.deepEqual(listAsarFileEntries(valid), [
    "dist/main/verification-scope.js",
    "dist/main/sample.test.js",
  ]);

  assert.throws(
    () => listAsarFileEntries(Buffer.from("not-an-asar")),
    /truncated/,
  );
  const badLen = Buffer.alloc(16);
  badLen.writeUInt32LE(999, 12);
  assert.throws(() => listAsarFileEntries(badLen), /out of bounds/);
  assert.throws(
    () => listAsarFileEntries(makeAsarBuffer({})),
    /missing root files/,
  );
});

test("check-package-artifact ignores .test.js string literals in regular files while rejecting real .test.js and .js.map entries", async () => {
  const scriptPath = fileURLToPath(
    new URL("./check-package-artifact.mjs", import.meta.url),
  );
  const root = await mkdtemp(join(tmpdir(), "teyrin-asar-cli-"));
  try {
    const cleanAsar = join(root, "clean.asar");
    await writeFile(
      cleanAsar,
      makeAsarBuffer(
        {
          files: {
            "verification-scope.js": { offset: "0", size: 40 },
          },
        },
        'export const gates = ["ipc-security.test.js"];',
      ),
    );
    execFileSync(process.execPath, [scriptPath, cleanAsar], {
      encoding: "utf8",
    });

    const dirtyTestAsar = join(root, "dirty-test.asar");
    await writeFile(
      dirtyTestAsar,
      makeAsarBuffer({
        files: {
          "dist/main/leak.test.js": { offset: "0", size: 0 },
        },
      }),
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [scriptPath, dirtyTestAsar], {
          encoding: "utf8",
          stdio: "pipe",
        }),
      (err) => String(err.stderr).includes("Compiled tests present"),
    );

    const dirtyMapAsar = join(root, "dirty-map.asar");
    await writeFile(
      dirtyMapAsar,
      makeAsarBuffer({
        files: {
          "dist/main/app.js.map": { offset: "0", size: 0 },
        },
      }),
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [scriptPath, dirtyMapAsar], {
          encoding: "utf8",
          stdio: "pipe",
        }),
      (err) => String(err.stderr).includes("Source maps present"),
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
