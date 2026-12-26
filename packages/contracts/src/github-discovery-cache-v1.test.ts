import assert from "node:assert/strict";
import test from "node:test";

import {
  DEVELOPER_GITHUB_DISCOVERY_CACHE_V1_CONTRACT_VERSION,
  assertDeveloperGitHubDiscoveryCacheV1,
} from "./github-discovery-cache-v1.js";

const cache = () => ({
  checkedAt: "2026-09-02T12:00:00.000Z",
  connectionId: "connection_github_1",
  contractVersion: DEVELOPER_GITHUB_DISCOVERY_CACHE_V1_CONTRACT_VERSION,
  installationCount: 1,
  providerPrincipalFingerprint: "a".repeat(24),
  repositories: [
    {
      defaultBranch: "main",
      fullName: "TheYorkshireCoder/FieldRadar",
      private: true,
      providerRepositoryId: "repo_1",
    },
    {
      defaultBranch: "main",
      fullName: "TheYorkshireCoder/Teyrin",
      private: true,
      providerRepositoryId: "repo_2",
    },
  ],
  repositoriesPerInstallation: [
    {
      installationFingerprint: "b".repeat(24),
      repositoryCount: 2,
    },
  ],
  repositorySetDigest: "c".repeat(64),
  staleAt: "2026-09-02T17:00:00.000Z",
});

test("accepts a bounded metadata-only GitHub discovery cache", () => {
  assert.doesNotThrow(() => assertDeveloperGitHubDiscoveryCacheV1(cache()));
});

test("rejects authority, secret, duplicate, and count mismatches", () => {
  assert.throws(
    () =>
      assertDeveloperGitHubDiscoveryCacheV1({
        ...cache(),
        accessToken: "secret",
      }),
    /must not contain/u,
  );
  assert.throws(
    () =>
      assertDeveloperGitHubDiscoveryCacheV1({
        ...cache(),
        repositories: [
          ...cache().repositories,
          { ...cache().repositories[0]! },
        ],
      }),
    /unique/u,
  );
  assert.throws(
    () =>
      assertDeveloperGitHubDiscoveryCacheV1({
        ...cache(),
        repositoriesPerInstallation: [],
      }),
    /does not match/u,
  );
});

test("requires deterministic ordering and bounded fingerprints", () => {
  assert.throws(
    () =>
      assertDeveloperGitHubDiscoveryCacheV1({
        ...cache(),
        repositories: [...cache().repositories].reverse(),
      }),
    /deterministically sorted/u,
  );
  assert.throws(
    () =>
      assertDeveloperGitHubDiscoveryCacheV1({
        ...cache(),
        providerPrincipalFingerprint: "not-a-fingerprint",
      }),
    /safe fingerprint/u,
  );
});
