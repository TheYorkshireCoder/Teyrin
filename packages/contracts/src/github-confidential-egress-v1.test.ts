import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  GITHUB_CONFIDENTIAL_EGRESS_CONSENT_V1_CONTRACT_VERSION,
  GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1,
  GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION,
  assertConfidentialRepositoryEgressConsentV1,
  assertGitHubConnectionReconciliationJournalEntryV1,
} from "./github-confidential-egress-v1.js";

const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
} as const;

function consent() {
  return {
    classification: "confidential",
    contractVersion: GITHUB_CONFIDENTIAL_EGRESS_CONSENT_V1_CONTRACT_VERSION,
    createdAt: "2026-08-22T09:00:00.000Z",
    destinationModel: "model_1",
    destinationProfileDigest: "a".repeat(64),
    destinationProfileId: "profile_1",
    destinationProviderId: "provider_1",
    id: "consent_1",
    policyVersion: GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1,
    purpose: "github_repository_review",
    resourceGrantId: "grant_1",
    scope,
    sourceConnectionId: "connection_1",
    sourceProvider: "github",
    sourceProviderPrincipalId: "1234567",
    status: "active",
  } as const;
}

test("confidential repository egress consent requires an exact strict tuple", () => {
  assert.doesNotThrow(() =>
    assertConfidentialRepositoryEgressConsentV1(consent()),
  );
  assert.throws(
    () =>
      assertConfidentialRepositoryEgressConsentV1({
        ...consent(),
        destinationProfileDigest: "b".repeat(64),
        unexpected: true,
      }),
    /unknown key/u,
  );
  assert.throws(
    () =>
      assertConfidentialRepositoryEgressConsentV1({
        ...consent(),
        sourceProviderPrincipalId: "login-name",
      }),
    /numeric GitHub principal/u,
  );
});

test("consent revocation is explicit and irreversible in the contract", () => {
  assert.throws(
    () =>
      assertConfidentialRepositoryEgressConsentV1({
        ...consent(),
        status: "revoked",
      }),
    /revokedAt/u,
  );
  assert.doesNotThrow(() =>
    assertConfidentialRepositoryEgressConsentV1({
      ...consent(),
      revokedAt: "2026-08-22T10:00:00.000Z",
      status: "revoked",
    }),
  );
});

test("reconciliation journal entries require a bounded exact chain shape", () => {
  const planned = {
    canonicalConnectionId: "connection_1",
    connectionIds: ["connection_1", "connection_2"],
    contractVersion: GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION,
    entryHash: "c".repeat(64),
    journalId: "journal_1",
    occurredAt: "2026-08-22T09:00:00.000Z",
    phase: "planned",
    provider: "github",
    providerPrincipalId: "1234567",
    scope,
  } as const;
  assert.doesNotThrow(() =>
    assertGitHubConnectionReconciliationJournalEntryV1(planned),
  );
  assert.throws(
    () =>
      assertGitHubConnectionReconciliationJournalEntryV1({
        ...planned,
        phase: "credential_ready",
      }),
    /previous entry hash/u,
  );
});

test("published confidential egress schema is strict and requires the full tuple", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL(
        "../schemas/confidential-repository-egress-consent-v1.schema.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    readonly additionalProperties?: boolean;
    readonly properties: Readonly<Record<string, unknown>>;
    readonly required: readonly string[];
  };
  assert.equal(schema.additionalProperties, false);
  for (const field of [
    "destinationModel",
    "destinationProfileDigest",
    "destinationProfileId",
    "destinationProviderId",
    "resourceGrantId",
    "scope",
    "sourceConnectionId",
    "sourceProviderPrincipalId",
  ]) {
    assert.equal(
      schema.required.includes(field),
      true,
      `${field} must be required`,
    );
  }
  assert.equal("revokedAt" in schema.properties, true);
});
