import assert from "node:assert/strict";
import test from "node:test";

import { discoverProject } from "./project-discovery-v1.js";
import {
  assertReleaseProfileV1,
  createReleaseProfile,
  reviseReleaseProfile,
} from "./release-profile-v1.js";

const TOOLCHAIN = discoverProject({
  paths: [
    "package.json",
    "app.json",
    "eas.json",
    "android/app/build.gradle",
    "ios/Podfile",
  ],
  contents: {
    "package.json": JSON.stringify({
      name: "fieldradar",
      version: "2.4.0",
      dependencies: { expo: "54.0.0" },
      scripts: { build: "expo export", test: "jest" },
    }),
    "app.json": JSON.stringify({
      expo: {
        name: "FieldRadar",
        slug: "fieldradar",
        android: { package: "com.fieldradar.app" },
        ios: { bundleIdentifier: "com.fieldradar.app" },
      },
    }),
    "eas.json": "{}",
  },
});

test("creates a profile that reuses the project's own commands", () => {
  const profile = createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_fieldradar",
    projectId: "project_fieldradar",
    projectName: "FieldRadar",
    toolchain: TOOLCHAIN,
  });
  assertReleaseProfileV1(profile);
  assert.deepEqual(profile.platforms, ["android", "ios"]);
  assert.ok(profile.buildProfiles.every((build) => build.steps.length === 1));
  assert.equal(profile.destinations.find((destination) => destination.kind === "google_play")?.identifier, "com.fieldradar.app");
  assert.equal(profile.preferredTracks["google-play"], "internal");
  assert.deepEqual(profile.testCommands, ["npm run test"]);
  assert.deepEqual(profile.expenditureLimits, {
    monthlyUsdCents: 0,
    perBuildUsdCents: 0,
    perReleaseUsdCents: 0,
  });
  // Every store action always requires approval.
  assert.deepEqual(profile.approvalRequirements, {
    production: true,
    submit: true,
    upload: true,
  });
});

test("revising a profile only moves its revision", () => {
  const profile = createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_a",
    projectId: "project_a",
    projectName: "A",
    toolchain: TOOLCHAIN,
  });
  const revised = reviseReleaseProfile(profile, "2026-12-06T11:00:00.000Z");
  assert.equal(revised.revision, 2);
  assert.equal(revised.updatedAt, "2026-12-06T11:00:00.000Z");
  assert.equal(revised.createdAt, profile.createdAt);
  assertReleaseProfileV1(revised);
});

test("a credential reference that looks like a secret is refused", () => {
  const profile = createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_b",
    projectId: "project_b",
    projectName: "B",
  });
  assert.throws(
    () =>
      assertReleaseProfileV1({
        ...profile,
        signingReferences: [
          {
            description: "Android keystore",
            kind: "android_signing",
            provider: "google_play",
            reference: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ",
          },
        ],
      }),
    /secure credential store/iu,
  );
  assert.throws(
    () =>
      assertReleaseProfileV1({
        ...profile,
        signingReferences: [
          {
            description: "Android keystore",
            kind: "android_signing",
            provider: "google_play",
            reference: "-----BEGIN PRIVATE KEY-----",
          },
        ],
      }),
    /secure credential store/iu,
  );
});

test("profile approval requirements cannot be relaxed", () => {
  const profile = createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_c",
    projectId: "project_c",
    projectName: "C",
  });
  assert.throws(
    () =>
      assertReleaseProfileV1({
        ...profile,
        approvalRequirements: { production: true, submit: false, upload: true },
      }),
    /owner approval/iu,
  );
});

test("a profile rejects an unknown contract and duplicate destinations", () => {
  const profile = createReleaseProfile({
    createdAt: "2026-12-06T10:00:00.000Z",
    profileId: "profile_d",
    projectId: "project_d",
    projectName: "D",
  });
  assert.throws(
    () => assertReleaseProfileV1({ ...profile, contractVersion: "2020-01-01" }),
    /contract/iu,
  );
  const destination = {
    displayName: "Google Play",
    id: "play",
    kind: "google_play",
    platform: "android",
  };
  assert.throws(
    () => assertReleaseProfileV1({ ...profile, destinations: [destination, destination] }),
    /unique/iu,
  );
});
