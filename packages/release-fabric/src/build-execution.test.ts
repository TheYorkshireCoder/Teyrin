import assert from "node:assert/strict";
import test from "node:test";

import { executeBuildPlan, type BuildExecutionPortsV1 } from "./build-execution.js";
import { planBuild } from "./build-plan-v1.js";
import { discoverProject } from "./project-discovery-v1.js";
import { createReleaseProfile } from "./release-profile-v1.js";

const TOOLCHAIN = discoverProject({
  paths: ["package.json", "app.json"],
  contents: {
    "package.json": JSON.stringify({
      name: "tey",
      version: "1.0.0",
      dependencies: { expo: "54.0.0" },
      scripts: { build: "expo export" },
    }),
    "app.json": JSON.stringify({ expo: { android: { package: "com.tey.app" } } }),
  },
});

const PROFILE = {
  ...createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_tey",
    projectId: "project_tey",
    projectName: "Tey",
    toolchain: TOOLCHAIN,
  }),
  signingReferences: [
    {
      description: "Android signing",
      kind: "android_signing" as const,
      provider: "google_play",
      reference: "android_signing_key",
    },
  ],
};

function plan() {
  return planBuild({
    createdAt: "2026-12-06T10:00:00.000Z",
    hostPlatform: "darwin",
    profile: PROFILE,
    request: { kind: "release", platform: "android" },
    toolchain: TOOLCHAIN,
  });
}

function ports(overrides: Partial<BuildExecutionPortsV1> = {}): BuildExecutionPortsV1 {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 6, 10, 0, tick++));
  return {
    collectArtifacts: {
      collect: async () => [
        {
          fileName: "app-release.apk",
          path: "android/app/build/outputs/apk/release/app-release.apk",
          sha256: "c".repeat(64),
          signingStatus: "signed",
          sizeBytes: 12_345,
        },
      ],
    },
    now,
    runCommand: { run: async () => ({ cancelled: false, exitCode: 0, stderr: "", stdout: "ok", timedOut: false }) },
    ...overrides,
  };
}

const INPUT = {
  buildId: "build_1",
  buildNumber: "42",
  commitSha: "d".repeat(40),
  projectName: "Tey",
  version: "1.0.0",
};

test("a passing build produces a checksummed artifact", async () => {
  const result = await executeBuildPlan(plan(), INPUT, ports());
  assert.equal(result.status, "succeeded");
  assert.equal(result.steps[0]?.status, "passed");
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0]?.sha256, "c".repeat(64));
  assert.equal(result.artifacts[0]?.signingStatus, "signed");
  assert.equal(result.artifacts[0]?.commitSha, INPUT.commitSha);
});

test("a failing command stops the build and reports the real exit code", async () => {
  const result = await executeBuildPlan(
    plan(),
    INPUT,
    ports({
      runCommand: {
        run: async () => ({ cancelled: false, exitCode: 2, stderr: "gradle failed", stdout: "", timedOut: false }),
      },
    }),
  );
  assert.equal(result.status, "failed");
  assert.match(result.failureDetail ?? "", /exit code 2/iu);
  assert.match(result.failureDetail ?? "", /gradle failed/iu);
  assert.equal(result.artifacts.length, 0);
});

test("a command that produces nothing is a failure, not a success", async () => {
  const result = await executeBuildPlan(
    plan(),
    INPUT,
    ports({ collectArtifacts: { collect: async () => [] } }),
  );
  assert.equal(result.status, "failed");
  assert.match(result.failureDetail ?? "", /no artifact/iu);
});

test("a blocked plan never runs a command", async () => {
  let ran = 0;
  const result = await executeBuildPlan(
    { ...plan(), blockers: [{ code: "signing_missing", detail: "no signing" }] },
    INPUT,
    ports({
      runCommand: {
        run: async () => {
          ran += 1;
          return { cancelled: false, exitCode: 0, stderr: "", stdout: "", timedOut: false };
        },
      },
    }),
  );
  assert.equal(ran, 0);
  assert.equal(result.status, "failed");
  assert.match(result.failureDetail ?? "", /no signing/iu);
});

test("stopping mid-build reports cancelled", async () => {
  const controller = new AbortController();
  const result = await executeBuildPlan(
    plan(),
    { ...INPUT, signal: controller.signal },
    ports({
      runCommand: {
        run: async () => {
          controller.abort();
          return { cancelled: true, exitCode: null, stderr: "", stdout: "", timedOut: false };
        },
      },
    }),
  );
  assert.equal(result.status, "cancelled");
  assert.equal(result.artifacts.length, 0);
});

test("step hooks report running and final status for the UI", async () => {
  const events: { index: number; status: string }[] = [];
  const result = await executeBuildPlan(
    plan(),
    INPUT,
    ports(),
    { onStep: (progress) => events.push({ index: progress.index, status: progress.status }) },
  );
  assert.equal(result.status, "succeeded");
  assert.deepEqual(events, [
    { index: 0, status: "running" },
    { index: 0, status: "passed" },
  ]);
});
