import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import test from "node:test";

import {
  FilesystemGrant,
  FilesystemGrantError,
  isPathContained,
  normaliseNativePath,
} from "./index.js";

// Appended boundary test: empty, falsy, and NUL-containing paths are rejected
// before any normalisation or traversal logic runs.
test("rejects empty and NUL-containing paths", () => {
  assert.equal(isPathContained("", "/Users/Owner/file.txt", "darwin"), false);
  assert.equal(
    isPathContained("/Users/Owner/Projects/Repo", "", "darwin"),
    false,
  );
  assert.equal(
    isPathContained(
      "/Users/Owner/Projects/Repo\0",
      "/Users/Owner/Projects/Repo/file.txt",
      "darwin",
    ),
    false,
  );
  assert.equal(
    isPathContained(
      "C:\\Users\\Owner\\Repo",
      "C:\\Users\\Owner\\Repo\\bad\0.txt",
      "win32",
    ),
    false,
  );
  assert.equal(
    isPathContained(
      "/Users/Owner/Projects/Repo/",
      "/Users/Owner/Projects/Repo/file.txt",
      "darwin",
    ),
    true,
  );
});

test("rejects grant paths containing ASCII control characters", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-grant-"));
  const grant = await FilesystemGrant.create(root);

  for (const relativePath of ["note\n.txt", "note\t.txt", "note\x7f.txt"]) {
    await assert.rejects(grant.readText(relativePath), {
      name: "FilesystemGrantError",
      message: "Filesystem grant path is not permitted.",
    });
    await assert.rejects(
      grant.readText(relativePath),
      /Filesystem grant path is not permitted\./,
    );
  }
});

test("rejects Windows console device names", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-grant-"));
  const grant = await FilesystemGrant.create(root);

  for (const relativePath of ["CONIN$.txt", "CONOUT$"]) {
    await assert.rejects(grant.readText(relativePath), {
      name: "FilesystemGrantError",
      message: "Filesystem grant path is not permitted.",
    });
    await assert.rejects(
      grant.readText(relativePath),
      /Filesystem grant path is not permitted\./,
    );
  }
});

test("rejects sibling-prefix paths on darwin", () => {
  assert.equal(
    isPathContained(
      "/Users/Owner/Projects/Repo",
      "/Users/Owner/Projects/Repo2/secret.txt",
      "darwin",
    ),
    false,
  );
});

test("rejects sibling-prefix paths on win32", () => {
  assert.equal(
    isPathContained(
      "C:\\Users\\Owner\\Repo",
      "C:\\Users\\Owner\\Repo2\\secret.txt",
      "win32",
    ),
    false,
  );
});

test("reads a regular file beneath a canonical grant", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-grant-"));
  await writeFile(join(root, "note.txt"), "approved local content", "utf8");
  const grant = await FilesystemGrant.create(root);

  assert.equal(await grant.readText("note.txt"), "approved local content");
  assert.deepEqual(
    await grant.readBytes("note.txt"),
    Buffer.from("approved local content"),
  );
});

test("reads binary bytes without applying text decoding", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-grant-"));
  const binary = Buffer.from([0x00, 0xc3, 0x28, 0xff]);
  await writeFile(join(root, "evidence.bin"), binary);
  const grant = await FilesystemGrant.create(root);

  assert.deepEqual(await grant.readBytes("evidence.bin"), binary);
  await assert.rejects(grant.readBytes("evidence.bin", 3), /read limit/i);
});

test("enforces the byte ceiling while reading and rejects invalid UTF-8", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-grant-"));
  await writeFile(join(root, "large.txt"), "12345", "utf8");
  await writeFile(join(root, "invalid.txt"), Buffer.from([0xc3, 0x28]));
  const grant = await FilesystemGrant.create(root);

  await assert.rejects(grant.readText("large.txt", 4), /read limit/i);
  await assert.rejects(grant.readText("invalid.txt", 4), /valid UTF-8/i);
});

test("normal failures do not disclose the canonical host path", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-grant-private-"));
  const grant = await FilesystemGrant.create(root);

  await assert.rejects(
    grant.readText("missing.txt"),
    (error: unknown) =>
      error instanceof Error &&
      !error.message.includes(root) &&
      !error.message.includes("missing.txt"),
  );
});

test("rejects traversal, absolute paths, devices, ADS, and reserved names", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-grant-"));
  await writeFile(join(root, "note.txt"), "approved local content", "utf8");
  const grant = await FilesystemGrant.create(root);

  for (const path of [
    "../outside.txt",
    ".\\note.txt",
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "\\\\server\\share\\note.txt",
    "\\\\?\\C:\\note.txt",
    "note.txt:secret",
    "NUL.txt",
    "note\0.txt",
  ]) {
    await assert.rejects(
      grant.readText(path),
      FilesystemGrantError,
      `expected ${path} to be rejected`,
    );
  }
});

test("rejects a symlink that targets content outside the grant", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-grant-root-"));
  const outside = await mkdtemp(join(tmpdir(), "teyrin-grant-outside-"));
  await writeFile(join(outside, "secret.txt"), "outside content", "utf8");
  try {
    await symlink(join(outside, "secret.txt"), join(root, "linked.txt"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    assert.equal(code, "EPERM");
    t.skip("The Windows test account cannot create file symlinks.");
    return;
  }
  const grant = await FilesystemGrant.create(root);

  await assert.rejects(grant.readText("linked.txt"), FilesystemGrantError);
});

test(
  "rejects a Windows junction in traversal",
  {
    skip:
      process.platform !== "win32" ? "Windows junction semantics only" : false,
  },
  async () => {
    assert.equal(process.platform, "win32");
    const root = await mkdtemp(join(tmpdir(), "teyrin-grant-root-"));
    const outside = await mkdtemp(join(tmpdir(), "teyrin-grant-outside-"));
    await writeFile(join(outside, "secret.txt"), "outside content", "utf8");
    await symlink(outside, join(root, "junction"), "junction");
    const grant = await FilesystemGrant.create(root);

    await assert.rejects(
      grant.readText("junction\\secret.txt"),
      FilesystemGrantError,
    );
  },
);

test(
  "canonical containment handles Windows case aliases without escaping the root",
  { skip: process.platform !== "win32" ? "Windows path casing only" : false },
  async () => {
    assert.equal(process.platform, "win32");
    const root = await mkdtemp(join(tmpdir(), "TeyrinGrantCase-"));
    await mkdir(join(root, "Nested"));
    await writeFile(join(root, "Nested", "note.txt"), "case-safe", "utf8");
    const grant = await FilesystemGrant.create(root.toUpperCase());

    assert.equal(await grant.readText("Nested\\note.txt"), "case-safe");
  },
);

test("normaliseNativePath and isPathContained enforce case-insensitive NFC APFS containment on darwin", () => {
  assert.equal(
    normaliseNativePath("/Users/Owner/Café", "darwin"),
    normaliseNativePath("/users/owner/cafe\u0301", "darwin"),
  );
  assert.equal(
    isPathContained(
      "/Users/Owner/Projects/Repo",
      "/users/owner/projects/repo/src/index.ts",
      "darwin",
    ),
    true,
  );
  assert.equal(
    isPathContained(
      "/Users/Owner/Projects/Repo",
      "/Users/Owner/Projects/Other/secret.txt",
      "darwin",
    ),
    false,
  );
});
