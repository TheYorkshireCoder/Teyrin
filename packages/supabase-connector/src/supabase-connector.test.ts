import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertConnectorManifestV2,
  type CanonicalScopeV2,
} from "@teyrin/contracts";
import {
  DeveloperIntelligenceError,
  DeveloperIntelligenceRepository,
} from "@teyrin/developer-intelligence";
import { LocalStateStore } from "@teyrin/local-state";

import {
  SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1,
  SUPABASE_CONNECTOR_MANIFEST_V2,
  SUPABASE_METADATA_METHODS_V1,
  SupabaseConnector,
  SupabaseConnectorError,
  SupabaseDevelopmentRuntime,
  SupabaseManagementMetadataTransport,
  analyseSupabaseMetadataV1,
  type SupabaseMetadataMethodV1,
  type SupabaseMetadataTransport,
  type SupabaseSecretBroker,
} from "./index.js";

const NOW = new Date("2026-08-14T12:00:00.000Z");
const PROJECT_REF = "abcdefghijklmnopqrst";
const OTHER_PROJECT_REF = "qrstabcdefghijklmnop";
const TOKEN = ["fixture", "supabase", "access"].join("-");
const scope: CanonicalScopeV2 = {
  tenantId: "tenant_alpha",
  userId: "user_founder",
  workspaceId: "workspace_personal",
};

class FixtureBroker implements SupabaseSecretBroker {
  readonly stored = new Map<string, { projectRef: string; token: string }>();

  async storeSupabaseCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<void> {
    this.stored.set(input.connectionId, {
      projectRef: input.projectRef,
      token: input.accessToken,
    });
  }

  async issueSupabaseAccessToken(input: {
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<{ readonly accessToken: string }> {
    const stored = this.stored.get(input.connectionId);
    if (!stored || stored.projectRef !== input.projectRef) {
      throw new Error("credential binding mismatch");
    }
    return { accessToken: stored.token };
  }

  async revokeSupabaseCredential(connectionId: string): Promise<void> {
    this.stored.delete(connectionId);
  }
}

class FixtureTransport implements SupabaseMetadataTransport {
  readonly calls: SupabaseMetadataMethodV1[] = [];
  failure?: SupabaseConnectorError;

  async read(input: {
    readonly method: SupabaseMetadataMethodV1;
  }): Promise<readonly unknown[]> {
    this.calls.push(input.method);
    if (this.failure) throw this.failure;
    return metadataRows(input.method);
  }
}

test("capability manifest is closed and explicitly denies rows, SQL and writes", () => {
  assert.deepEqual(
    SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1.allowedMethods,
    SUPABASE_METADATA_METHODS_V1,
  );
  assert.equal(
    (
      SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1.allowedMethods as readonly string[]
    ).includes("supabase.logs.summary"),
    false,
  );
  for (const denied of [
    "supabase.rows.read",
    "supabase.sql.execute",
    "supabase.migration.apply",
    "supabase.policy.write",
    "supabase.function.invoke",
  ]) {
    assert.ok(
      SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1.deniedCapabilities.includes(
        denied as never,
      ),
    );
  }
  assertConnectorManifestV2(SUPABASE_CONNECTOR_MANIFEST_V2);
  assert.deepEqual(SUPABASE_CONNECTOR_MANIFEST_V2.authModes, [
    "oauth_browser",
    "personal_token",
  ]);
});

test("management transport maps a method to an immutable catalog query", async () => {
  const requests: { body: string; headers: Headers; url: string }[] = [];
  const transport = new SupabaseManagementMetadataTransport({
    fetchImplementation: async (url, init) => {
      requests.push({
        body: String(init.body),
        headers: new Headers(init.headers),
        url,
      });
      return jsonResponse([]);
    },
  });
  await transport.read({
    accessToken: TOKEN,
    method: "supabase.schema.snapshot",
    projectRef: PROJECT_REF,
  });
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0]?.url,
    `https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query/read-only`,
  );
  assert.equal(requests[0]?.headers.get("authorization"), `Bearer ${TOKEN}`);
  const body = JSON.parse(requests[0]?.body ?? "") as { query: string };
  assert.match(body.query, /pg_catalog\.pg_class/u);
  assert.doesNotMatch(body.query, /select\s+\*/iu);
  assert.doesNotMatch(body.query, /insert|update|delete|alter|drop/iu);

  await assert.rejects(
    transport.read({
      accessToken: TOKEN,
      method: "supabase.rows.read" as SupabaseMetadataMethodV1,
      projectRef: PROJECT_REF,
    }),
    (error: unknown) =>
      error instanceof SupabaseConnectorError && error.code === "configuration",
  );
  assert.equal(requests.length, 1, "unapproved method must cause zero fetches");
});

test("cancels an oversized chunked provider response before consuming it", async () => {
  const chunk = new Uint8Array(64 * 1024);
  let cancelled = false;
  let pulls = 0;
  const transport = new SupabaseManagementMetadataTransport({
    fetchImplementation: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel: () => {
            cancelled = true;
          },
          pull: (controller) => {
            pulls += 1;
            if (pulls > 80) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
        }),
        { status: 200 },
      ),
  });

  await assert.rejects(
    transport.read({
      accessToken: TOKEN,
      method: "supabase.schema.snapshot",
      projectRef: PROJECT_REF,
    }),
    (error: unknown) =>
      error instanceof SupabaseConnectorError &&
      error.code === "invalid_provider_response",
  );
  assert.equal(cancelled, true);
  assert.ok(pulls < 80, "the remaining provider chunks must not be consumed");
});

test("aborts a stalled project descriptor request", async () => {
  const broker = new FixtureBroker();
  let aborted = false;
  const connector = new SupabaseConnector({
    fetchImplementation: async (_url, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      }),
    requestTimeoutMs: 5,
    scope,
    secretBroker: broker,
  });

  await assert.rejects(
    connector.connectPersonalToken(TOKEN, PROJECT_REF),
    (error: unknown) =>
      error instanceof SupabaseConnectorError &&
      error.code === "provider_unavailable" &&
      /timed out/u.test(error.message),
  );
  assert.equal(aborted, true);
  assert.equal(broker.stored.size, 0);
});

test("normalises metadata, persists one exact-project snapshot and survives restart", async () => {
  const fixture = runtimeFixture();
  try {
    const transport = new FixtureTransport();
    const broker = new FixtureBroker();
    const connector = supabaseConnector(broker, transport);
    const runtime = new SupabaseDevelopmentRuntime({
      connector,
      now: () => NOW,
      repository: fixture.repository,
    });
    const connection = await connector.connectPersonalToken(TOKEN, PROJECT_REF);
    runtime.registerConnection(connection, "register_fixture");
    const grant = await runtime.grantProject({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_fixture",
      projectRef: PROJECT_REF,
    });
    const snapshot = await runtime.syncProject({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_fixture",
    });
    assert.deepEqual(transport.calls, SUPABASE_METADATA_METHODS_V1);
    assert.equal(snapshot.components[0]?.providerResourceVersion.length, 64);

    const evidence = fixture.repository
      .listEvidence()
      .filter((item) => item.locator.snapshotId === snapshot.id);
    assert.ok(evidence.some((item) => item.kind === "rls_policy"));
    assert.ok(evidence.some((item) => item.kind === "view"));
    assert.ok(evidence.some((item) => item.kind === "worker_function"));
    const verification = evidence.find((item) => item.kind === "verification");
    assert.ok(verification);
    const payload = fixture.repository.readEvidence(
      verification.id,
      NOW,
    ).payload;
    const decoded = JSON.parse(
      Buffer.from(payload.bytesBase64, "base64").toString("utf8"),
    ) as { findings: readonly { code: string }[] };
    assert.deepEqual(decoded.findings.map((finding) => finding.code).sort(), [
      "broad_rls_role",
      "missing_rls",
      "missing_with_check",
      "security_definer_search_path",
      "view_owner_rights",
    ]);

    const restarted = new DeveloperIntelligenceRepository({
      manifests: [SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1],
      scope,
      store: fixture.store,
    });
    assert.equal(
      restarted.readEvidence(verification.id, NOW).envelope.id,
      verification.id,
    );
  } finally {
    fixture.close();
  }
});

test("rejects provider fields outside the fixed schema before persistence", async () => {
  const fixture = runtimeFixture();
  try {
    const broker = new FixtureBroker();
    const transport: SupabaseMetadataTransport = {
      read: async ({ method }) =>
        method === "supabase.schema.snapshot"
          ? [
              {
                rls_enabled: true,
                rls_forced: false,
                schema_name: "public",
                secret_value: "must-not-cross",
                table_name: "profiles",
              },
            ]
          : metadataRows(method),
    };
    const connector = supabaseConnector(broker, transport);
    const runtime = new SupabaseDevelopmentRuntime({
      connector,
      now: () => NOW,
      repository: fixture.repository,
    });
    const connection = await connector.connectPersonalToken(TOKEN, PROJECT_REF);
    runtime.registerConnection(connection, "register_hostile");
    const grant = await runtime.grantProject({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_hostile",
      projectRef: PROJECT_REF,
    });
    await assert.rejects(
      runtime.syncProject({
        connectionId: connection.profile.id,
        grantId: grant.id,
        idempotencyKey: "sync_hostile",
      }),
      (error: unknown) =>
        error instanceof SupabaseConnectorError &&
        error.code === "invalid_provider_response",
    );
    assert.equal(fixture.repository.listEvidence().length, 0);
  } finally {
    fixture.close();
  }
});

test("cross-workspace and unknown project requests cause zero provider metadata fetches", async () => {
  const fixture = runtimeFixture();
  const otherFixture = runtimeFixture({
    ...scope,
    workspaceId: "workspace_other",
  });
  try {
    const transport = new FixtureTransport();
    const broker = new FixtureBroker();
    const connector = supabaseConnector(broker, transport);
    const runtime = new SupabaseDevelopmentRuntime({
      connector,
      now: () => NOW,
      repository: fixture.repository,
    });
    const connection = await connector.connectPersonalToken(TOKEN, PROJECT_REF);
    runtime.registerConnection(connection, "register_scope");
    const grant = await runtime.grantProject({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_scope",
      projectRef: PROJECT_REF,
    });

    const otherRuntime = new SupabaseDevelopmentRuntime({
      connector,
      now: () => NOW,
      repository: otherFixture.repository,
    });
    await assert.rejects(
      otherRuntime.syncProject({
        connectionId: connection.profile.id,
        grantId: grant.id,
        idempotencyKey: "sync_other_scope",
      }),
      DeveloperIntelligenceError,
    );
    assert.equal(transport.calls.length, 0);

    await assert.rejects(
      broker.issueSupabaseAccessToken({
        connectionId: connection.profile.id,
        projectRef: OTHER_PROJECT_REF,
      }),
      /binding mismatch/u,
    );
    assert.equal(transport.calls.length, 0);
  } finally {
    otherFixture.close();
    fixture.close();
  }
});

test("provider access loss revokes the grant and cached evidence eligibility", async () => {
  const fixture = runtimeFixture();
  try {
    const transport = new FixtureTransport();
    const broker = new FixtureBroker();
    const connector = supabaseConnector(broker, transport);
    const runtime = new SupabaseDevelopmentRuntime({
      connector,
      now: () => NOW,
      repository: fixture.repository,
    });
    const connection = await connector.connectPersonalToken(TOKEN, PROJECT_REF);
    runtime.registerConnection(connection, "register_revoke");
    const grant = await runtime.grantProject({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_revoke",
      projectRef: PROJECT_REF,
    });
    await runtime.syncProject({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_before_revoke",
    });
    const evidenceId = fixture.repository.listEvidence()[0]?.id;
    assert.ok(evidenceId);
    transport.failure = new SupabaseConnectorError(
      "permission removed",
      "access_denied",
    );
    await assert.rejects(
      runtime.syncProject({
        connectionId: connection.profile.id,
        grantId: grant.id,
        idempotencyKey: "sync_after_revoke",
      }),
      /permission removed/u,
    );
    assert.equal(
      fixture.repository.listGrants().find((item) => item.id === grant.id)
        ?.status,
      "revoked",
    );
    assert.throws(
      () => fixture.repository.readEvidence(evidenceId, NOW),
      DeveloperIntelligenceError,
    );
  } finally {
    fixture.close();
  }
});

test("RLS, view and function analysis is deterministic", () => {
  const findings = analyseSupabaseMetadataV1([
    {
      kind: "table",
      rlsEnabled: false,
      rlsForced: false,
      schemaName: "public",
      tableName: "orders",
    },
    {
      kind: "view",
      schemaName: "public",
      securityBarrier: false,
      securityInvoker: false,
      viewName: "orders_view",
    },
    {
      functionName: "admin_report",
      kind: "worker_function",
      schemaName: "public",
      searchPathConfigured: false,
      securityDefiner: true,
      volatility: "volatile",
    },
  ]);
  assert.deepEqual(
    findings.map((finding) => finding.code),
    ["security_definer_search_path", "view_owner_rights", "missing_rls"],
  );
});

function runtimeFixture(runtimeScope: CanonicalScopeV2 = scope): {
  readonly close: () => void;
  readonly repository: DeveloperIntelligenceRepository;
  readonly store: LocalStateStore;
} {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-supabase-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "supabase.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(23),
        keyId: "supabase-test-key",
      }),
    },
    profileId: `supabase-${runtimeScope.workspaceId}`,
  });
  return {
    close: () => {
      store.close();
      rmSync(directory, { force: true, recursive: true });
    },
    repository: new DeveloperIntelligenceRepository({
      manifests: [SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1],
      scope: runtimeScope,
      store,
    }),
    store,
  };
}

function supabaseConnector(
  broker: SupabaseSecretBroker,
  transport: SupabaseMetadataTransport,
): SupabaseConnector {
  return new SupabaseConnector({
    fetchImplementation: async (url) => {
      assert.equal(url, `https://api.supabase.com/v1/projects/${PROJECT_REF}`);
      return jsonResponse({
        id: PROJECT_REF,
        name: "Founder test project",
        region: "eu-west-2",
        status: "ACTIVE_HEALTHY",
      });
    },
    now: () => NOW,
    scope,
    secretBroker: broker,
    transport,
  });
}

function metadataRows(method: SupabaseMetadataMethodV1): readonly unknown[] {
  switch (method) {
    case "supabase.schema.snapshot":
      return [
        {
          rls_enabled: false,
          rls_forced: false,
          schema_name: "public",
          table_name: "profiles",
        },
      ];
    case "supabase.migrations.snapshot":
      return [{ migration_name: "create profiles", version: "202608140001" }];
    case "supabase.rls.snapshot":
      return [
        {
          command: "UPDATE",
          permissive: true,
          policy_name: "profiles update",
          roles: ["public"],
          schema_name: "public",
          table_name: "profiles",
          using_expression_present: true,
          with_check_expression_present: false,
        },
      ];
    case "supabase.views.snapshot":
      return [
        {
          schema_name: "public",
          security_barrier: false,
          security_invoker: false,
          view_name: "profile_summary",
        },
      ];
    case "supabase.functions.snapshot":
      return [
        {
          function_name: "profile_admin",
          schema_name: "public",
          search_path_configured: false,
          security_definer: true,
          volatility: "volatile",
        },
      ];
  }
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status,
  });
}
