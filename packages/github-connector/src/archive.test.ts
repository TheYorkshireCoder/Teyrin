import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import test from "node:test";

import { extractTarGz } from "./archive.js";

const BLOCK = 512;

/**
 * Builds a minimal ustar archive for the tests below.
 *
 * A hand-built writer, not a library, so the test corpus is made of exactly
 * the byte layouts the reader has to defend against - including malformed
 * ones a real library would refuse to construct in the first place.
 */
function tarEntry(input: {
  readonly name: string;
  readonly content?: Buffer;
  readonly typeflag?: string;
  readonly sizeOverride?: string;
}): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(input.name.slice(0, 100), 0, "utf8");
  const size = input.content?.byteLength ?? 0;
  const sizeField = (
    input.sizeOverride ?? size.toString(8).padStart(11, "0")
  ).padEnd(12, "\0");
  header.write(sizeField, 124, "ascii");
  header.write((input.typeflag ?? "0").padEnd(1, "\0"), 156, "ascii");
  header.write("ustar", 257, "ascii");
  const body = input.content ?? Buffer.alloc(0);
  const padded = Buffer.alloc(Math.ceil(body.byteLength / BLOCK) * BLOCK);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}

function tarball(entries: readonly Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(BLOCK * 2)]);
}

const DEFAULT_LIMITS = {
  maxEntries: 1_000,
  maxEntryBytes: 1_000_000,
  maxTotalBytes: 10_000_000,
  maxUncompressedBytes: 50_000_000,
};

function extract(entries: readonly Buffer[], limits = DEFAULT_LIMITS) {
  return extractTarGz(gzipSync(tarball(entries)), limits);
}

test("an ordinary file is extracted with the archive root prefix stripped", () => {
  const content = Buffer.from("export const value = 1;\n", "utf8");
  const result = extract([
    tarEntry({ name: "owner-repo-abc123/src/value.ts", content }),
  ]);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0]?.path, "src/value.ts");
  assert.deepEqual(result.entries[0]?.bytes, content);
  assert.equal(result.truncated, false);
});

test("a directory entry produces no file", () => {
  const result = extract([
    tarEntry({ name: "owner-repo-abc123/src/", typeflag: "5" }),
  ]);
  assert.deepEqual(result.entries, []);
});

test("a filename containing a space is not rejected", () => {
  // A path check that trips on ordinary punctuation is worse than no check:
  // it fails silently on completely normal repositories.
  const content = Buffer.from("data", "utf8");
  const result = extract([
    tarEntry({ name: "owner-repo-abc123/docs/release notes.md", content }),
  ]);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0]?.path, "docs/release notes.md");
});

test("parent-directory traversal is refused", () => {
  const result = extract([
    tarEntry({
      name: "owner-repo-abc123/../../etc/passwd",
      content: Buffer.from("x"),
    }),
  ]);
  assert.deepEqual(result.entries, []);
  assert.equal(result.omissions[0]?.reason, "unsafe_path");
});

test("an absolute path is refused", () => {
  const result = extract([
    tarEntry({
      name: "owner-repo-abc123//etc/passwd",
      content: Buffer.from("x"),
    }),
  ]);
  // Stripping the archive prefix from "owner-repo-abc123//etc/passwd" leaves
  // "/etc/passwd" - still absolute, and still refused.
  assert.deepEqual(result.entries, []);
});

test("a symlink is never followed", () => {
  const result = extract([
    tarEntry({ name: "owner-repo-abc123/link", typeflag: "2" }),
  ]);
  assert.deepEqual(result.entries, []);
  assert.equal(result.omissions[0]?.reason, "not_a_regular_file");
});

test("a hardlink is never followed", () => {
  const result = extract([
    tarEntry({ name: "owner-repo-abc123/link", typeflag: "1" }),
  ]);
  assert.deepEqual(result.entries, []);
  assert.equal(result.omissions[0]?.reason, "not_a_regular_file");
});

test("a device file is skipped, not extracted as data", () => {
  const result = extract([
    tarEntry({ name: "owner-repo-abc123/dev", typeflag: "3" }),
  ]);
  assert.deepEqual(result.entries, []);
});

test("a file over the per-entry limit is omitted, not truncated into content", () => {
  const content = Buffer.alloc(2_000, "a");
  const result = extract(
    [tarEntry({ name: "owner-repo-abc123/big.bin", content })],
    { ...DEFAULT_LIMITS, maxEntryBytes: 1_000 },
  );
  assert.deepEqual(result.entries, []);
  assert.equal(result.omissions[0]?.reason, "entry_too_large");
});

test("the total-byte budget stops accepting further files and marks truncated", () => {
  const a = Buffer.alloc(600, "a");
  const b = Buffer.alloc(600, "b");
  const result = extract(
    [
      tarEntry({ name: "owner-repo-abc123/a.bin", content: a }),
      tarEntry({ name: "owner-repo-abc123/b.bin", content: b }),
    ],
    { ...DEFAULT_LIMITS, maxTotalBytes: 1_000 },
  );
  assert.equal(result.entries.length, 1);
  assert.equal(result.truncated, true);
});

test("more entries than the limit stops the walk rather than reading forever", () => {
  const entries = Array.from({ length: 5 }, (_value, index) =>
    tarEntry({
      name: `owner-repo-abc123/f${index}.txt`,
      content: Buffer.from("x"),
    }),
  );
  const result = extract(entries, { ...DEFAULT_LIMITS, maxEntries: 3 });
  assert.equal(result.entries.length, 3);
  assert.equal(result.truncated, true);
});

test("a declared size larger than the archive itself is refused, not read out of bounds", () => {
  const result = extract([
    tarEntry({ name: "owner-repo-abc123/f.txt", sizeOverride: "17777777777" }),
  ]);
  assert.deepEqual(result.entries, []);
  assert.equal(result.omissions[0]?.reason, "truncated_body");
});

test("a base-256-encoded size is refused rather than decoded", () => {
  // The high bit of the first size byte signals GNU base-256 encoding, which
  // can claim a huge value no legitimate file under Teyrin's own ceilings
  // would ever need.
  const entry = tarEntry({ name: "owner-repo-abc123/f.txt" });
  entry[124] = 0x80;
  const result = extractTarGz(gzipSync(tarball([entry])), DEFAULT_LIMITS);
  assert.deepEqual(result.entries, []);
});

test("a decompression bomb is refused before it is fully inflated", () => {
  const huge = Buffer.alloc(5_000_000, "a");
  const bomb = gzipSync(
    tarball([tarEntry({ name: "owner-repo-abc123/f.bin", content: huge })]),
  );
  assert.throws(
    () =>
      extractTarGz(bomb, { ...DEFAULT_LIMITS, maxUncompressedBytes: 1_000 }),
    /could not be decompressed within its bound/,
  );
});

test("a corrupt gzip stream fails closed", () => {
  assert.throws(
    () => extractTarGz(Buffer.from("not gzip data"), DEFAULT_LIMITS),
    /could not be decompressed/,
  );
});

test("two files of the same name after prefix stripping are rejected", () => {
  const a = Buffer.from("first");
  const b = Buffer.from("second");
  assert.throws(
    () =>
      extract([
        tarEntry({ name: "owner-repo-abc123/same.txt", content: a }),
        tarEntry({ name: "owner-repo-abc123/same.txt", content: b }),
      ]),
    /duplicate or case-colliding paths/,
  );
});

test("case-colliding canonical paths are rejected", () => {
  assert.throws(
    () =>
      extract([
        tarEntry({ name: "owner-repo-abc123/README.md" }),
        tarEntry({ name: "owner-repo-abc123/readme.md" }),
      ]),
    /duplicate or case-colliding paths/,
  );
});

test("an empty archive extracts nothing and is not an error", () => {
  const result = extractTarGz(
    gzipSync(Buffer.alloc(BLOCK * 2)),
    DEFAULT_LIMITS,
  );
  assert.deepEqual(result.entries, []);
  assert.equal(result.truncated, false);
});

test("a path with a Windows drive letter is refused", () => {
  const result = extract([
    tarEntry({
      name: "owner-repo-abc123/C:/Windows/System32/evil.dll",
      content: Buffer.from("x"),
    }),
  ]);
  assert.deepEqual(result.entries, []);
});
