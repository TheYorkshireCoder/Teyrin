import assert from "node:assert/strict";
import test from "node:test";

import { planBuild, assertBuildPlanV1 } from "./build-plan-v1.js";
import { discoverProject } from "./project-discovery-v1.js";
import { createReleaseProfile } from "./release-profile-v1.js";

const EXPO = discoverProject({
  paths: ["package.json", "app.json", "eas.json"],
  contents: {
    "package.json": JSON.stringify({
      name: "clear-gap",
      version: "1.0.0",
      dependencies: { expo: "54.0.0" },
      scripts: { build: "expo export" },
    }),
    "app.json": JSON.stringify({
      expo: {
        name: "SampleApp",
        android: { package: "com.sampleapp.app" },
        ios: { bundleIdentifier: "com.sampleapp.app" },
      },
    }),
    "eas.json": "{}",
  },
});

function profile() {
  return createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_clear",
    projectId: "project_clear",
    projectName: "SampleApp",
    toolchain: EXPO,
  });
}

test("an iOS build on Windows is planned as remote EAS, not a fake local build", () => {
  const plan = planBuild({
    createdAt: "2026-12-06T10:00:00.000Z",
    hostPlatform: "win32",
    profile: profile(),
    request: { kind: "preview", platform: "ios" },
    toolchain: EXPO,
  });
  assert.equal(plan.environment, "remote_eas");
  assert.ok(plan.rationale.some((line) => line.includes("not macOS")));
  assert.equal(plan.requiresExpenditureApproval, true);
  assertBuildPlanV1(plan);
});

test("a local android release uses the project's own build step", () => {
  const plan = planBuild({
    createdAt: "2026-12-06T10:00:00.000Z",
    hostPlatform: "darwin",
    profile: profile(),
    request: { kind: "release", platform: "android" },
    toolchain: EXPO,
  });
  assert.equal(plan.environment, "local");
  assert.equal(plan.steps[0]?.command, "npm run build");
  assert.ok(plan.blockers.some((blocker) => blocker.code === "signing_missing"));
});

test("a remote build without an expenditure limit is blocked", () => {
  const plan = planBuild({
    createdAt: "2026-12-06T10:00:00.000Z",
    hostPlatform: "linux",
    profile: profile(),
    request: { environment: "remote_eas", kind: "production", platform: "ios" },
    toolchain: EXPO,
  });
  assert.ok(
    plan.blockers.some((blocker) => blocker.code === "expenditure_not_authorised"),
  );
});

test("a remote build within the owner's limit is not blocked on cost", () => {
  const withLimit = profile();
  const plan = planBuild({
    createdAt: "2026-12-06T10:00:00.000Z",
    hostPlatform: "darwin",
    profile: {
      ...withLimit,
      buildProfiles: withLimit.buildProfiles.map((build) => ({
        ...build,
        environment: "remote_eas" as const,
        estimatedCostUsdCents: 150,
      })),
      expenditureLimits: { monthlyUsdCents: 5_000, perBuildUsdCents: 200, perReleaseUsdCents: 500 },
      signingReferences: [
        {
          description: "iOS signing",
          kind: "ios_signing",
          provider: "app_store_connect",
          reference: "asc_ios_profile",
        },
      ],
    },
    request: { kind: "release", platform: "android" },
    toolchain: EXPO,
  });
  assert.equal(
    plan.blockers.filter((blocker) => blocker.code === "expenditure_not_authorised").length,
    0,
  );
  assert.equal(plan.estimatedCostUsdCents, 150);
});

test("a project with no build command is blocked with actionable text", () => {
  const bare = discoverProject({ paths: ["README.md"] });
  const bareProfile = createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_bare",
    projectId: "project_bare",
    projectName: "Bare",
    toolchain: bare,
  });
  const plan = planBuild({
    createdAt: "2026-12-06T10:00:00.000Z",
    hostPlatform: "darwin",
    profile: bareProfile,
    request: { kind: "release", platform: "android" },
    toolchain: bare,
  });
  assert.ok(plan.blockers.some((blocker) => blocker.code === "command_missing"));
});

test("requesting an unconfigured remote service is blocked", () => {
  const noEas = discoverProject({
    paths: ["package.json"],
    contents: { "package.json": JSON.stringify({ name: "web", scripts: { build: "vite build" } }) },
  });
  const p = createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_web",
    projectId: "project_web",
    projectName: "Web",
    toolchain: noEas,
  });
  const plan = planBuild({
    createdAt: "2026-12-06T10:00:00.000Z",
    hostPlatform: "darwin",
    profile: p,
    request: { environment: "remote_eas", kind: "preview", platform: "web" },
    toolchain: noEas,
  });
  assert.ok(plan.blockers.some((blocker) => blocker.code === "command_missing"));
  assert.equal(plan.requiresNetwork, true);
});

test("the same request plans the same id deterministically", () => {
  const input = {
    createdAt: "2026-12-06T10:00:00.000Z" as const,
    hostPlatform: "darwin" as const,
    profile: profile(),
    request: { kind: "release" as const, platform: "android" as const },
    toolchain: EXPO,
  };
  assert.equal(planBuild(input).planId, planBuild(input).planId);
  assert.notEqual(
    planBuild(input).planId,
    planBuild({ ...input, request: { kind: "debug", platform: "android" } }).planId,
  );
});
