import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createBuildArtifact } from "./build-artifact-v1.js";
import { BuildArtifactStore, parseHttpRange } from "./artifact-store.js";

const COMMIT = "a".repeat(40);

function withTempDirectory(run: (directory: string) => Promise<void> | void) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-release-"));
  return Promise.resolve(run(directory)).finally(() =>
    rmSync(directory, { force: true, recursive: true }),
  );
}

function artifact(id: string, sizeBytes: number, sha256?: string) {
  return createBuildArtifact({
    artifactId: id,
    buildId: "build_1",
    buildKind: "release",
    buildNumber: "42",
    commitSha: COMMIT,
    createdAt: "2026-12-06T10:00:00.000Z",
    environment: "local",
    fileName: "app-release.apk",
    mediaType: "application/vnd.android.package-archive",
    platform: "android",
    projectId: "project_1",
    projectName: "Field Radar",
    ...(sha256 ? { sha256 } : {}),
    signingStatus: "signed",
    sizeBytes,
    status: "building",
    verification: { checks: [], status: "passed" },
    version: "1.0.0",
  });
}

test("ingest copies bytes, hashes them and records delivery metadata", async () => {
  await withTempDirectory(async (root) => {
    const storeDirectory = join(root, "artifacts");
    const source = join(root, "app-release.apk");
    writeFileSync(source, "hello build bytes");
    const store = new BuildArtifactStore(storeDirectory);
    const stored = await store.ingest({
      artifact: artifact("build_1.1", 17),
      sourcePath: source,
    });
    assert.equal(stored.artifact.sha256?.length, 64);
    assert.equal(stored.artifact.sizeBytes, 17);
    assert.equal(stored.downloadName, "Field-Radar-1.0.0-42-android.apk");
    const download = store.download("build_1.1");
    assert.equal(download?.sizeBytes, 17);
    assert.equal(store.list().length, 1);
  });
});

test("re-ingesting the same artifact id is idempotent; different bytes are refused", async () => {
  await withTempDirectory(async (root) => {
    const source = join(root, "app.apk");
    writeFileSync(source, "same bytes");
    const store = new BuildArtifactStore(join(root, "store"));
    const first = await store.ingest({ artifact: artifact("a1", 10), sourcePath: source });
    const second = await store.ingest({
      artifact: { ...artifact("a1", 10), sha256: first.artifact.sha256 },
      sourcePath: source,
    });
    assert.equal(second.artifact.sha256, first.artifact.sha256);
    writeFileSync(source, "different bytes");
    await assert.rejects(
      store.ingest({ artifact: artifact("a1", 10), sourcePath: source }),
      /different bytes/iu,
    );
  });
});

test("a declared checksum that does not match the bytes fails closed", async () => {
  await withTempDirectory(async (root) => {
    const source = join(root, "app.apk");
    writeFileSync(source, "bytes");
    const store = new BuildArtifactStore(join(root, "store"));
    await assert.rejects(
      store.ingest({
        artifact: artifact("a2", 5, "f".repeat(64)),
        sourcePath: source,
      }),
      /checksum/iu,
    );
    assert.equal(store.list().length, 0);
  });
});

test("openStream returns a requested byte range", async () => {
  await withTempDirectory(async (root) => {
    const source = join(root, "app.apk");
    writeFileSync(source, "0123456789");
    const store = new BuildArtifactStore(join(root, "store"));
    await store.ingest({ artifact: artifact("a3", 10), sourcePath: source });
    const range = store.openStream("a3", { end: 4, start: 2 });
    assert.equal(range?.start, 2);
    assert.equal(range?.end, 4);
    const chunks: Buffer[] = [];
    for await (const chunk of range!.stream) chunks.push(Buffer.from(chunk as Buffer));
    assert.equal(Buffer.concat(chunks).toString("utf8"), "234");
  });
});

test("parseHttpRange understands suffix, open and malformed ranges", () => {
  assert.deepEqual(parseHttpRange("bytes=0-9", 100), { end: 9, start: 0 });
  assert.deepEqual(parseHttpRange("bytes=90-", 100), { end: 99, start: 90 });
  assert.deepEqual(parseHttpRange("bytes=-10", 100), { end: 99, start: 90 });
  assert.equal(parseHttpRange("bytes=200-300", 100), "invalid");
  assert.equal(parseHttpRange("items=0-1", 100), "invalid");
  assert.equal(parseHttpRange(undefined, 100), undefined);
});

test("removing an artifact removes both metadata and bytes", async () => {
  await withTempDirectory(async (root) => {
    const source = join(root, "app.apk");
    writeFileSync(source, "bytes");
    const store = new BuildArtifactStore(join(root, "store"));
    await store.ingest({ artifact: artifact("a4", 5), sourcePath: source });
    assert.equal(store.remove("a4"), true);
    assert.equal(store.get("a4"), undefined);
    assert.equal(store.remove("a4"), false);
  });
});
