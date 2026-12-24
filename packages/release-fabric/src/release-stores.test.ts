import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createReleaseProfile } from "./release-profile-v1.js";
import { ReleaseProfileStore, ReleaseRunStore } from "./stores.js";

const NOW = () => new Date("2026-12-06T12:00:00.000Z");

function withTemp(run: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-stores-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

function profile(profileId = "profile_1") {
  return createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId,
    projectId: "project_1",
    projectName: "FieldRadar",
  });
}

test("profiles persist, reload and can be removed", () => {
  withTemp((directory) => {
    const store = new ReleaseProfileStore(directory, NOW);
    store.save(profile());
    assert.equal(store.get("profile_1")?.projectName, "FieldRadar");
    const reopened = new ReleaseProfileStore(directory, NOW);
    assert.equal(reopened.list().length, 1);
    assert.equal(reopened.remove("profile_1"), true);
    assert.equal(reopened.remove("profile_1"), false);
    assert.equal(reopened.list().length, 0);
  });
});

test("a profile id cannot be reused for a different project", () => {
  withTemp((directory) => {
    const store = new ReleaseProfileStore(directory, NOW);
    store.save(profile());
    assert.throws(
      () =>
        store.save({
          ...profile(),
          projectId: "project_2",
        }),
      /another project/iu,
    );
  });
});

test("corrupt profile data fails closed and keeps the file", () => {
  withTemp((directory) => {
    const path = join(directory, "release-profiles.v1.json");
    writeFileSync(path, "{not json");
    const store = new ReleaseProfileStore(directory, NOW);
    assert.throws(() => store.list(), /left untouched/iu);
    assert.equal(readFileSync(path, "utf8"), "{not json");
  });
});

test("release runs are created once per identical submission", () => {
  withTemp((directory) => {
    const store = new ReleaseRunStore(directory, NOW);
    const input = {
      buildId: "build_1",
      buildNumber: "42",
      commitSha: "a".repeat(40),
      createdAt: "2026-12-06T10:00:00.000Z",
      destinationId: "google-play",
      platform: "android" as const,
      profileId: "profile_1",
      projectId: "project_1",
      runId: "run_1",
      version: "1.0.0",
    };
    const first = store.create(input);
    const duplicate = store.create({ ...input, runId: "run_2" });
    assert.equal(duplicate.runId, "run_1");
    assert.equal(store.list().length, 1);
    assert.equal(first.stage, "created");
    assert.equal(store.get("run_1")?.idempotencyKey, first.idempotencyKey);
  });
});

test("saving a run that was never created is refused", () => {
  withTemp((directory) => {
    const store = new ReleaseRunStore(directory, NOW);
    assert.throws(
      () =>
        store.save({
          attempt: 1,
          buildNumber: "1",
          commitSha: "a".repeat(40),
          contractVersion: "2026-12-06",
          createdAt: "2026-12-06T10:00:00.000Z",
          destinationId: "google-play",
          history: [],
          idempotencyKey: "rel_1",
          platform: "android",
          profileId: "p",
          projectId: "p",
          runId: "run_missing",
          stage: "created",
          updatedAt: "2026-12-06T10:00:00.000Z",
          version: "1.0.0",
        }),
      /does not exist/iu,
    );
  });
});
