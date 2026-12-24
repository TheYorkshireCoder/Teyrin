import assert from "node:assert/strict";
import test from "node:test";

import {
  DEVELOPMENT_AGENT_POLICY_VERSION,
  DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
  assertDevelopmentEgressConsentV1,
  assertDevelopmentOperationV1,
  assertDevelopmentRepositoryGrantV1,
  assertDevelopmentValidationRecipeV1,
  assertDevelopmentWorktreeV1,
  assertPublishDevelopmentBranchV1,
} from "./development-agent-v1.js";

const digest = "a".repeat(64);
const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
} as const;

test("accepts a scoped repository grant and isolated worktree", () => {
  assert.doesNotThrow(() =>
    assertDevelopmentRepositoryGrantV1({
      contractVersion: DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
      expiresAt: "2026-08-24T00:00:00.000Z",
      grantId: "grant_1",
      repositoryFingerprint: digest,
      repositoryId: "repo_1",
      scope,
    }),
  );
  assert.doesNotThrow(() =>
    assertDevelopmentWorktreeV1({
      baseCommit: "b".repeat(40),
      branchName: "codex/epic-11e-task",
      contractVersion: DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
      createdAt: "2026-08-23T12:00:00.000Z",
      grantId: "grant_1",
      repositoryId: "repo_1",
      taskId: "task_1",
      worktreeId: "worktree_1",
    }),
  );
});

test("rejects traversal, .git access and mutation without optimistic hash", () => {
  const base = {
    contractVersion: DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
    idempotencyKey: "operation_1",
    requestHash: digest,
    taskId: "task_1",
    worktreeId: "worktree_1",
  } as const;
  assert.throws(
    () =>
      assertDevelopmentOperationV1({
        ...base,
        operation: "read_file",
        relativePath: "../secret",
      }),
    /unsafe/,
  );
  assert.throws(
    () =>
      assertDevelopmentOperationV1({
        ...base,
        operation: "read_file",
        relativePath: ".git/config",
      }),
    /\.git/,
  );
  assert.throws(
    () =>
      assertDevelopmentOperationV1({
        ...base,
        operation: "write_file",
        relativePath: "src/index.ts",
        mutation: {
          content: "changed",
          operation: "write_file",
          relativePath: "src/index.ts",
        },
      }),
    /optimistic hash/,
  );
});

test("binds coding egress to its distinct purpose, model and endpoint", () => {
  const consent = {
    classification: "confidential",
    consentId: "consent_1",
    contractVersion: DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
    endpointOrigin: "https://provider.example",
    endpointPolicyDigest: digest,
    expiresAt: "2026-08-24T00:00:00.000Z",
    grantId: "grant_1",
    modelFamily: "family_a",
    policyVersion: DEVELOPMENT_AGENT_POLICY_VERSION,
    profileId: "profile_1",
    purpose: "development_source",
    retentionPolicy: "zero_retention",
    scope,
    sourceSnapshotHash: digest,
  } as const;
  assert.doesNotThrow(() => assertDevelopmentEgressConsentV1(consent));
  assert.throws(
    () =>
      assertDevelopmentEgressConsentV1({
        ...consent,
        purpose: "repository_review",
      }),
    /purpose/,
  );
  assert.throws(
    () =>
      assertDevelopmentEgressConsentV1({
        ...consent,
        endpointPolicyDigest: "changed",
      }),
    /SHA-256/,
  );
});

test("validation and publication accept only closed, hash-bound values", () => {
  assert.doesNotThrow(() =>
    assertDevelopmentValidationRecipeV1({
      allowedEnvironment: ["CI"],
      contractVersion: DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
      maximumOutputBytes: 65536,
      name: "repo.pnpm_check",
      timeoutMs: 600000,
    }),
  );
  assert.throws(
    () =>
      assertDevelopmentValidationRecipeV1({
        allowedEnvironment: [],
        command: "whoami",
        contractVersion: DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
        maximumOutputBytes: 65536,
        name: "repo.pnpm_check",
        timeoutMs: 600000,
      }),
    /must not contain command/,
  );
  assert.doesNotThrow(() =>
    assertPublishDevelopmentBranchV1({
      branchName: "codex/epic-11e-task",
      contractVersion: DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
      diffHash: digest,
      handoffHash: digest,
      repositoryId: "repo_1",
      taskId: "task_1",
      worktreeId: "worktree_1",
    }),
  );
  assert.throws(
    () =>
      assertPublishDevelopmentBranchV1({
        branchName: "main",
        contractVersion: DEVELOPMENT_AGENT_V1_CONTRACT_VERSION,
        diffHash: digest,
        handoffHash: digest,
        repositoryId: "repo_1",
        taskId: "task_1",
        worktreeId: "worktree_1",
      }),
    /branch name/i,
  );
});
