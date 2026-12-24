import assert from "node:assert/strict";
import test from "node:test";

import {
  CONNECTOR_CONTRACT_VERSION,
  assertMicrosoftAuthorisationRequest,
  assertMicrosoftCapabilityUpgradeRequest,
} from "./connector.js";

const request = {
  capabilities: ["identity", "mail", "files"],
  clientId: "11111111-1111-4111-8111-111111111111",
  contractVersion: CONNECTOR_CONTRACT_VERSION,
  redirectUri: "http://127.0.0.1:43125/oauth/callback",
  scope: {
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  },
  tenantId: "22222222-2222-4222-8222-222222222222",
} as const;

test("accepts a tenant-bound read-only localhost authorisation request", () => {
  assert.doesNotThrow(() => assertMicrosoftAuthorisationRequest(request));
});

test("accepts only a connection-bound incremental capability request", () => {
  assert.doesNotThrow(() =>
    assertMicrosoftCapabilityUpgradeRequest({
      ...request,
      capabilities: ["sites"],
      connectionId: "conn_ms_founder",
    }),
  );
  assert.throws(
    () =>
      assertMicrosoftCapabilityUpgradeRequest({
        ...request,
        capabilities: ["sites"],
        connectionId: "../other-connection",
      }),
    /connection identifier/,
  );
});

test("rejects unsafe redirects, identifiers, and capabilities", () => {
  assert.throws(
    () =>
      assertMicrosoftAuthorisationRequest({
        ...request,
        redirectUri: "https://evil.example/callback",
      }),
    /localhost/,
  );
  assert.throws(
    () =>
      assertMicrosoftAuthorisationRequest({
        ...request,
        redirectUri: "http://localhost.evil.example:43125/callback",
      }),
    /localhost/,
  );
  assert.throws(
    () =>
      assertMicrosoftAuthorisationRequest({
        ...request,
        scope: { ...request.scope, workspaceId: "../workspace" },
      }),
    /workspaceId/,
  );
  assert.throws(
    () =>
      assertMicrosoftAuthorisationRequest({
        ...request,
        capabilities: ["mail.write"],
      }),
    /capabilities/,
  );
});
