import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EncryptedFileGitHubSecretBroker,
  EncryptedFileGoogleSecretBroker,
  EncryptedFileCloudflareSecretBroker,
  EncryptedFileMicrosoftSecretBroker,
  EncryptedFileNotionSecretBroker,
  EncryptedFileSentrySecretBroker,
  EncryptedFileSupabaseSecretBroker,
  SecretBrokerError,
  type SecretEncryption,
} from "./index.js";

const fixtureGitHubAccess = ["github", "fixture", "credential"].join("-");
const fixtureSupabaseAccess = ["supabase", "fixture", "credential"].join("-");
const fixtureCloudflareAccess = ["cloudflare", "fixture", "credential"].join(
  "-",
);

const NOW = "2026-08-11T12:00:00.000Z";
const fixtureRefresh = ["fixture", "refresh", "credential"].join("-");
const rotatedRefresh = ["rotated", "refresh", "credential"].join("-");
const upgradedRefresh = ["upgraded", "refresh", "credential"].join("-");
const fixtureAccess = ["short", "lived", "access"].join("-");

test("encrypts Google refresh credentials and binds exact workspace grants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-google-broker-"));
  const connectionId = "conn_google_0123456789abcdef01234567";
  const grantId = "grant_google_0123456789abcdef01234567";
  const refreshToken = ["google", "fixture", "refresh"].join("-");
  try {
    const broker = new EncryptedFileGoogleSecretBroker({
      binding: "tenant:user:workspace-a",
      directory,
      encryption: testEncryption,
      fetchImplementation: async () =>
        new Response(
          JSON.stringify({ access_token: fixtureAccess, expires_in: 3600 }),
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        ),
      now: () => new Date(NOW),
    });
    await broker.storeGoogleRefreshCredential({
      clientId:
        "783903680599-a9iptv0olfstc4vml78sjfdt4o54hiqe.apps.googleusercontent.com",
      connectionId,
      grantedScopes: ["https://www.googleapis.com/auth/drive.readonly"],
      grantId,
      refreshToken,
    });
    const encrypted = await readFile(
      join(directory, `google_${grantId}.credential.json`),
      "utf8",
    );
    assert.equal(encrypted.includes(refreshToken), false);
    assert.equal(
      (
        await broker.issueGoogleAccessToken({
          connectionId,
          grantId,
          requestedScopes: ["https://www.googleapis.com/auth/drive.readonly"],
        })
      ).accessToken,
      fixtureAccess,
    );
    const foreign = new EncryptedFileGoogleSecretBroker({
      binding: "tenant:user:workspace-b",
      directory,
      encryption: testEncryption,
    });
    await assert.rejects(
      foreign.issueGoogleRefreshCredential({ connectionId, grantId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable",
    );
    await assert.rejects(
      broker.issueGoogleAccessToken({
        connectionId,
        grantId,
        requestedScopes: ["https://www.googleapis.com/auth/drive"],
      }),
      (error: unknown) =>
        error instanceof SecretBrokerError && error.code === "consent_required",
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("Google account disconnect attempts fixed-origin revocation but grant withdrawal stays local", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-google-revoke-"));
  const connectionId = "conn_google_0123456789abcdef01234567";
  const grantId = "grant_google_0123456789abcdef01234567";
  const refreshToken = ["google", "fixture", "revoke"].join("-");
  const requests: { readonly body: string; readonly url: string }[] = [];
  try {
    const broker = new EncryptedFileGoogleSecretBroker({
      binding: "tenant:user",
      directory,
      encryption: testEncryption,
      fetchImplementation: async (input, init) => {
        requests.push({
          body: String(init?.body ?? ""),
          url: String(input),
        });
        return new Response(null, { status: 200 });
      },
    });
    const base = {
      clientId:
        "783903680599-a9iptv0olfstc4vml78sjfdt4o54hiqe.apps.googleusercontent.com",
      connectionId,
      grantedScopes: ["https://www.googleapis.com/auth/drive.readonly"],
      refreshToken,
    };
    await broker.storeGoogleRefreshCredential(base);
    await broker.storeGoogleRefreshCredential({ ...base, grantId });
    await broker.revokeGoogleCredential({ connectionId, grantId });
    assert.equal(requests.length, 0);
    await broker.revokeGoogleCredential({ connectionId });
    assert.deepEqual(requests, [
      {
        body: `token=${refreshToken}`,
        url: "https://oauth2.googleapis.com/revoke",
      },
    ]);
    await assert.rejects(
      broker.issueGoogleRefreshCredential({ connectionId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "credential_missing",
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

const testEncryption: SecretEncryption = {
  available: () => true,
  decrypt: (encrypted) => Buffer.from(encrypted).reverse().toString("utf8"),
  encrypt: (plaintext) => Buffer.from(plaintext, "utf8").reverse(),
};

test("encrypts GitHub credentials and binds them to one canonical workspace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-github-broker-"));
  const connectionId = "conn_gh_fixture";
  try {
    const broker = new EncryptedFileGitHubSecretBroker({
      binding: "tenant:user:workspace-a",
      directory,
      encryption: testEncryption,
    });
    await broker.storeGitHubCredential({
      accessToken: fixtureGitHubAccess,
      connectionId,
      credentialKind: "fine_grained_pat",
    });
    const encrypted = await readFile(
      join(directory, `github_${connectionId}.credential.json`),
      "utf8",
    );
    assert.equal(encrypted.includes(fixtureGitHubAccess), false);
    assert.equal(
      (await broker.issueGitHubAccessToken({ connectionId })).accessToken,
      fixtureGitHubAccess,
    );

    const otherWorkspace = new EncryptedFileGitHubSecretBroker({
      binding: "tenant:user:workspace-b",
      directory,
      encryption: testEncryption,
    });
    await assert.rejects(
      otherWorkspace.issueGitHubAccessToken({ connectionId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable",
    );

    await broker.revokeGitHubCredential(connectionId);
    await assert.rejects(
      broker.issueGitHubAccessToken({ connectionId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "credential_missing",
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("encrypts Cloudflare credentials and binds workspace, account and connection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-cloudflare-broker-"));
  const connectionId = "conn_cf_fixture";
  const accountId = "0123456789abcdef0123456789abcdef";
  try {
    const broker = new EncryptedFileCloudflareSecretBroker({
      binding: "tenant:user:workspace-a",
      directory,
      encryption: testEncryption,
    });
    await broker.storeCloudflareCredential({
      accountId,
      apiToken: fixtureCloudflareAccess,
      connectionId,
    });
    const encrypted = await readFile(
      join(directory, `cloudflare_${connectionId}.credential.json`),
      "utf8",
    );
    assert.equal(encrypted.includes(fixtureCloudflareAccess), false);
    assert.equal(
      (await broker.issueCloudflareApiToken({ accountId, connectionId }))
        .apiToken,
      fixtureCloudflareAccess,
    );
    await assert.rejects(
      broker.issueCloudflareApiToken({
        accountId: "fedcba9876543210fedcba9876543210",
        connectionId,
      }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable",
    );
    const otherWorkspace = new EncryptedFileCloudflareSecretBroker({
      binding: "tenant:user:workspace-b",
      directory,
      encryption: testEncryption,
    });
    await assert.rejects(
      otherWorkspace.issueCloudflareApiToken({ accountId, connectionId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable",
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("encrypts Supabase credentials and binds workspace, project and connection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-supabase-broker-"));
  const connectionId = "conn_sb_fixture";
  const projectRef = "abcdefghijklmnopqrst";
  try {
    const broker = new EncryptedFileSupabaseSecretBroker({
      binding: "tenant:user:workspace-a",
      directory,
      encryption: testEncryption,
    });
    await broker.storeSupabaseCredential({
      accessToken: fixtureSupabaseAccess,
      connectionId,
      projectRef,
    });
    const encrypted = await readFile(
      join(directory, `supabase_${connectionId}.credential.json`),
      "utf8",
    );
    assert.equal(encrypted.includes(fixtureSupabaseAccess), false);
    assert.equal(
      (await broker.issueSupabaseAccessToken({ connectionId, projectRef }))
        .accessToken,
      fixtureSupabaseAccess,
    );
    await assert.rejects(
      broker.issueSupabaseAccessToken({
        connectionId,
        projectRef: "qrstabcdefghijklmnop",
      }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable",
    );

    const otherWorkspace = new EncryptedFileSupabaseSecretBroker({
      binding: "tenant:user:workspace-b",
      directory,
      encryption: testEncryption,
    });
    await assert.rejects(
      otherWorkspace.issueSupabaseAccessToken({ connectionId, projectRef }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable",
    );
    await broker.revokeSupabaseCredential(connectionId);
    await assert.rejects(
      broker.issueSupabaseAccessToken({ connectionId, projectRef }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "credential_missing",
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("encrypts refresh credentials, enforces consent, rotates, and revokes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-secret-broker-"));
  const requests: URLSearchParams[] = [];
  const broker = new EncryptedFileMicrosoftSecretBroker({
    directory,
    encryption: testEncryption,
    fetchImplementation: async (_input, init) => {
      requests.push(new URLSearchParams(String(init.body)));
      return new Response(
        JSON.stringify({
          access_token: fixtureAccess,
          expires_in: 3600,
          refresh_token: rotatedRefresh,
          scope: "Mail.Read User.Read",
          token_type: "Bearer",
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
    now: () => new Date(NOW),
  });
  await broker.storeMicrosoftRefreshCredential({
    clientId: "11111111-1111-4111-8111-111111111111",
    connectionId: "connection_1",
    grantedScopes: ["Mail.Read", "User.Read"],
    refreshToken: fixtureRefresh,
    tenantId: "22222222-2222-4222-8222-222222222222",
  });
  const path = join(directory, "connection_1.credential.json");
  const stored = await readFile(path, "utf8");
  assert.equal(stored.includes(fixtureRefresh), false);

  await assert.rejects(
    broker.replaceMicrosoftRefreshCredential(
      {
        clientId: "11111111-1111-4111-8111-111111111111",
        connectionId: "connection_1",
        grantedScopes: ["Mail.Read", "Sites.Read.All", "User.Read"],
        refreshToken: upgradedRefresh,
        tenantId: "22222222-2222-4222-8222-222222222222",
      },
      async () => {
        throw new Error("public state unavailable");
      },
    ),
    /public state unavailable/,
  );

  await assert.rejects(
    broker.issueMicrosoftAccessToken({
      connectionId: "connection_1",
      requestedScopes: ["Mail.Send"],
    }),
    (error: unknown) =>
      error instanceof SecretBrokerError && error.code === "consent_required",
  );
  const grant = await broker.issueMicrosoftAccessToken({
    connectionId: "connection_1",
    requestedScopes: ["Mail.Read"],
  });
  assert.equal(grant.accessToken, fixtureAccess);
  assert.equal(grant.expiresAt, "2026-08-11T12:59:00.000Z");
  assert.equal(requests[0]?.get("refresh_token"), fixtureRefresh);
  assert.equal((await readFile(path, "utf8")).includes(rotatedRefresh), false);

  let publicStatePersisted = false;
  await broker.replaceMicrosoftRefreshCredential(
    {
      clientId: "11111111-1111-4111-8111-111111111111",
      connectionId: "connection_1",
      grantedScopes: ["Mail.Read", "Sites.Read.All", "User.Read"],
      refreshToken: upgradedRefresh,
      tenantId: "22222222-2222-4222-8222-222222222222",
    },
    async () => {
      publicStatePersisted = true;
    },
  );
  await broker.issueMicrosoftAccessToken({
    connectionId: "connection_1",
    requestedScopes: ["Sites.Read.All"],
  });
  assert.equal(publicStatePersisted, true);
  assert.equal(requests[1]?.get("refresh_token"), upgradedRefresh);
  assert.equal((await readFile(path, "utf8")).includes(upgradedRefresh), false);

  await broker.revokeMicrosoftCredential("connection_1");
  await assert.rejects(
    broker.issueMicrosoftAccessToken({
      connectionId: "connection_1",
      requestedScopes: ["Mail.Read"],
    }),
    (error: unknown) =>
      error instanceof SecretBrokerError && error.code === "credential_missing",
  );
});

test("fails closed when operating-system encryption is unavailable", () => {
  assert.throws(
    () =>
      new EncryptedFileMicrosoftSecretBroker({
        directory: "unused",
        encryption: {
          ...testEncryption,
          available: () => false,
        },
      }),
    /secure storage is unavailable/,
  );
});

test("aborts stalled token refreshes and bounds provider responses", async () => {
  const createBroker = async (
    fetchImplementation: ConstructorParameters<
      typeof EncryptedFileMicrosoftSecretBroker
    >[0]["fetchImplementation"],
    requestTimeoutMs = 30_000,
  ) => {
    const broker = new EncryptedFileMicrosoftSecretBroker({
      directory: await mkdtemp(join(tmpdir(), "teyrin-secret-broker-bound-")),
      encryption: testEncryption,
      fetchImplementation,
      requestTimeoutMs,
    });
    await broker.storeMicrosoftRefreshCredential({
      clientId: "11111111-1111-4111-8111-111111111111",
      connectionId: "connection_1",
      grantedScopes: ["Mail.Read"],
      refreshToken: fixtureRefresh,
      tenantId: "22222222-2222-4222-8222-222222222222",
    });
    return broker;
  };

  let observedAbort = false;
  const stalled = await createBroker(
    async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      }),
    10,
  );
  await assert.rejects(
    stalled.issueMicrosoftAccessToken({
      connectionId: "connection_1",
      requestedScopes: ["Mail.Read"],
    }),
    (error: unknown) =>
      error instanceof SecretBrokerError &&
      error.code === "token_refresh_failed" &&
      /timed out/.test(error.message),
  );
  assert.equal(observedAbort, true);

  const oversized = await createBroker(async () =>
    Promise.resolve(
      new Response("{}", {
        headers: { "content-length": String(64 * 1_024 + 1) },
      }),
    ),
  );
  await assert.rejects(
    oversized.issueMicrosoftAccessToken({
      connectionId: "connection_1",
      requestedScopes: ["Mail.Read"],
    }),
    (error: unknown) =>
      error instanceof SecretBrokerError &&
      error.code === "token_refresh_failed" &&
      /too large/.test(error.message),
  );
});

test("rejects a same-id credential copied across workspace bindings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-secret-binding-"));
  const first = new EncryptedFileMicrosoftSecretBroker({
    binding: "tenant:user:workspace_a",
    directory,
    encryption: testEncryption,
  });
  await first.storeMicrosoftRefreshCredential({
    clientId: "11111111-1111-4111-8111-111111111111",
    connectionId: "connection_shared",
    grantedScopes: ["Mail.Read"],
    refreshToken: fixtureRefresh,
    tenantId: "22222222-2222-4222-8222-222222222222",
  });
  const second = new EncryptedFileMicrosoftSecretBroker({
    binding: "tenant:user:workspace_b",
    directory,
    encryption: testEncryption,
  });
  await assert.rejects(
    second.issueMicrosoftAccessToken({
      connectionId: "connection_shared",
      requestedScopes: ["Mail.Read"],
    }),
    (error: unknown) =>
      error instanceof SecretBrokerError &&
      error.code === "secure_storage_unavailable",
  );
});

/**
 * The cross-workspace guarantees the account-connection migration must not
 * weaken.
 *
 * Every developer credential is sealed to a binding, so a workspace cannot read
 * another workspace's credential even with the same connection identifier and
 * direct access to the encrypted file. This is enforced cryptographically
 * rather than by a code path, and that property is what makes the isolation
 * hold even if a later refactor gets a scope check wrong.
 */
test("no developer credential crosses a workspace binding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-isolation-"));
  const workspaceA = "tenant:user:workspace_a";
  const workspaceB = "tenant:user:workspace_b";

  const githubA = new EncryptedFileGitHubSecretBroker({
    binding: workspaceA,
    directory,
    encryption: testEncryption,
  });
  await githubA.storeGitHubCredential({
    accessToken: fixtureGitHubAccess,
    connectionId: "conn_gh_shared",
    credentialKind: "fine_grained_pat",
  });
  const githubB = new EncryptedFileGitHubSecretBroker({
    binding: workspaceB,
    directory,
    encryption: testEncryption,
  });
  await assert.rejects(
    githubB.issueGitHubAccessToken({ connectionId: "conn_gh_shared" }),
    (error: unknown) =>
      error instanceof SecretBrokerError &&
      error.code === "secure_storage_unavailable",
  );
  // The rightful workspace still reads it, so the refusal above is binding
  // enforcement rather than a broken envelope.
  assert.equal(
    (await githubA.issueGitHubAccessToken({ connectionId: "conn_gh_shared" }))
      .accessToken,
    fixtureGitHubAccess,
  );

  const supabaseA = new EncryptedFileSupabaseSecretBroker({
    binding: workspaceA,
    directory,
    encryption: testEncryption,
  });
  await supabaseA.storeSupabaseCredential({
    accessToken: fixtureSupabaseAccess,
    connectionId: "conn_sb_shared",
    projectRef: "abcdefghijklmnop",
  });
  await assert.rejects(
    new EncryptedFileSupabaseSecretBroker({
      binding: workspaceB,
      directory,
      encryption: testEncryption,
    }).issueSupabaseAccessToken({
      connectionId: "conn_sb_shared",
      projectRef: "abcdefghijklmnop",
    }),
  );

  const cloudflareA = new EncryptedFileCloudflareSecretBroker({
    binding: workspaceA,
    directory,
    encryption: testEncryption,
  });
  await cloudflareA.storeCloudflareCredential({
    accountId: "account-one",
    apiToken: fixtureCloudflareAccess,
    connectionId: "conn_cf_shared",
  });
  await assert.rejects(
    new EncryptedFileCloudflareSecretBroker({
      binding: workspaceB,
      directory,
      encryption: testEncryption,
    }).issueCloudflareApiToken({
      accountId: "account-one",
      connectionId: "conn_cf_shared",
    }),
  );
});

/**
 * The resource a credential is issued for is part of the seal, not merely a
 * parameter, so holding a connection is not enough to reach a different
 * project or account under it.
 */
test("a credential does not travel to another resource under the same binding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-isolation-resource-"));
  const binding = "tenant:user:workspace_a";

  const supabase = new EncryptedFileSupabaseSecretBroker({
    binding,
    directory,
    encryption: testEncryption,
  });
  await supabase.storeSupabaseCredential({
    accessToken: fixtureSupabaseAccess,
    connectionId: "conn_sb_one",
    projectRef: "abcdefghijklmnop",
  });
  await assert.rejects(
    supabase.issueSupabaseAccessToken({
      connectionId: "conn_sb_one",
      projectRef: "qrstuvwxyz012345",
    }),
  );

  const cloudflare = new EncryptedFileCloudflareSecretBroker({
    binding,
    directory,
    encryption: testEncryption,
  });
  await cloudflare.storeCloudflareCredential({
    accountId: "account-one",
    apiToken: fixtureCloudflareAccess,
    connectionId: "conn_cf_one",
  });
  await assert.rejects(
    cloudflare.issueCloudflareApiToken({
      accountId: "account-two",
      connectionId: "conn_cf_one",
    }),
  );
});

test("revoking a credential leaves nothing readable behind", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-isolation-revoke-"));
  const broker = new EncryptedFileGitHubSecretBroker({
    binding: "tenant:user:workspace_a",
    directory,
    encryption: testEncryption,
  });
  await broker.storeGitHubCredential({
    accessToken: fixtureGitHubAccess,
    connectionId: "conn_gh_revoked",
    credentialKind: "device_access_token",
  });
  await broker.revokeGitHubCredential("conn_gh_revoked");
  await assert.rejects(
    broker.issueGitHubAccessToken({ connectionId: "conn_gh_revoked" }),
    (error: unknown) =>
      error instanceof SecretBrokerError && error.code === "credential_missing",
  );
  // Revocation is idempotent so an interrupted disconnect can be retried.
  await assert.doesNotReject(broker.revokeGitHubCredential("conn_gh_revoked"));
});

test("encrypts Sentry credentials and binds workspace, organisation and connection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-sentry-broker-"));
  const connectionId = "conn_sn_fixture";
  const organisationSlug = "teyrin-org";
  const token = ["sentry", "fixture", "credential"].join("-");
  try {
    const broker = new EncryptedFileSentrySecretBroker({
      binding: "tenant:user:workspace-a",
      directory,
      encryption: testEncryption,
    });
    await broker.storeSentryCredential({
      accessToken: token,
      connectionId,
      organisationSlug,
    });
    const encrypted = await readFile(
      join(directory, `sentry_${connectionId}.credential.json`),
      "utf8",
    );
    assert.equal(encrypted.includes(token), false);
    assert.equal(
      (
        await broker.issueSentryAccessToken({
          connectionId,
          organisationSlug,
        })
      ).accessToken,
      token,
    );
    await assert.rejects(
      broker.issueSentryAccessToken({
        connectionId,
        organisationSlug: "other-org",
      }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable" &&
        !error.message.includes(token),
    );
    const otherWorkspace = new EncryptedFileSentrySecretBroker({
      binding: "tenant:user:workspace-b",
      directory,
      encryption: testEncryption,
    });
    await assert.rejects(
      otherWorkspace.issueSentryAccessToken({
        connectionId,
        organisationSlug,
      }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable",
    );
    await broker.revokeSentryCredential(connectionId);
    await assert.rejects(
      broker.issueSentryAccessToken({ connectionId, organisationSlug }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "credential_missing",
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("encrypts Notion credentials and binds them to one canonical workspace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-notion-broker-"));
  const connectionId = "conn_nt_fixture";
  const token = ["notion", "fixture", "credential"].join("-");
  try {
    const broker = new EncryptedFileNotionSecretBroker({
      binding: "tenant:user:workspace-a",
      directory,
      encryption: testEncryption,
    });
    await broker.storeNotionCredential({
      accessToken: token,
      connectionId,
    });
    const encrypted = await readFile(
      join(directory, `notion_${connectionId}.credential.json`),
      "utf8",
    );
    assert.equal(encrypted.includes(token), false);
    assert.equal(
      (await broker.issueNotionAccessToken({ connectionId })).accessToken,
      token,
    );
    const otherWorkspace = new EncryptedFileNotionSecretBroker({
      binding: "tenant:user:workspace-b",
      directory,
      encryption: testEncryption,
    });
    await assert.rejects(
      otherWorkspace.issueNotionAccessToken({ connectionId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable",
    );
    await broker.revokeNotionCredential(connectionId);
    await assert.rejects(
      broker.issueNotionAccessToken({ connectionId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "credential_missing",
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("rejects tampered envelopes without leaking decrypted secrets and reads legacy v1 format", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-tamper-broker-"));
  const connectionId = "conn_gh_legacy";
  const token = ["legacy", "github", "secret", "value"].join("-");
  try {
    const legacyPayload = JSON.stringify({
      accessToken: token,
      binding: "tenant:user:workspace-a",
      credentialKind: "fine_grained_pat",
      provider: "github",
    });
    const legacyEnvelope = JSON.stringify({
      algorithm: "os-secure-storage",
      ciphertext: testEncryption.encrypt(legacyPayload).toString("base64"),
      version: 1,
    });
    const filePath = join(directory, `github_${connectionId}.credential.json`);
    await writeFile(filePath, legacyEnvelope, "utf8");

    const broker = new EncryptedFileGitHubSecretBroker({
      binding: "tenant:user:workspace-a",
      directory,
      encryption: testEncryption,
    });
    assert.equal(
      (await broker.issueGitHubAccessToken({ connectionId })).accessToken,
      token,
    );

    // Corrupt decrypted payload (invalid JSON containing secret text) must fail
    // closed without leaking any part of the decrypted material in the error.
    await writeFile(
      filePath,
      JSON.stringify({
        algorithm: "os-secure-storage",
        ciphertext: testEncryption
          .encrypt(`not-json-${token}`)
          .toString("base64"),
        version: 1,
      }),
      "utf8",
    );
    await assert.rejects(
      broker.issueGitHubAccessToken({ connectionId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "secure_storage_unavailable" &&
        !error.message.includes(token),
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
