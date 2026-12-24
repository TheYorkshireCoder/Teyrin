import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  EncryptedFileCloudflareSecretBroker,
  EncryptedFileGitHubSecretBroker,
  EncryptedFileNotionSecretBroker,
  EncryptedFileSentrySecretBroker,
  EncryptedFileSupabaseSecretBroker,
  SecretBrokerError,
} from "@teyrin/secret-broker";
import {
  DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  type ConnectionProfileV1,
} from "@teyrin/contracts";
import {
  GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
  GitHubConnector,
} from "@teyrin/github-connector";

import {
  CloudflareCustody,
  GitHubCustody,
  NotionCustody,
  SentryCustody,
  SupabaseCustody,
} from "../src/main/credential-custody.js";

const accessToken = ["github", "custody", "credential"].join("-");
const accessBeforeRenewal = ["github", "access", "before", "renewal"].join("-");
const accessAfterRenewal = ["github", "access", "after", "renewal"].join("-");
const refreshBeforeRenewal = ["github", "refresh", "before", "renewal"].join(
  "-",
);
const refreshAfterRenewal = ["github", "refresh", "after", "renewal"].join("-");
const connectionId = "conn_gh_custody";
const replacementConnectionId = "conn_gh_replacement";
const workspaceScope = {
  tenantId: "tenant",
  userId: "user",
  workspaceId: "workspace_a",
} as const;
const accountScope = {
  ...workspaceScope,
  workspaceId: DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
} as const;

/** Reversible stand-in for Electron safe storage. */
const encryption = {
  available: () => true,
  decrypt: (value: Buffer) =>
    Buffer.from(value.toString("utf8"), "base64").toString("utf8"),
  encrypt: (value: string) =>
    Buffer.from(Buffer.from(value, "utf8").toString("base64"), "utf8"),
};

function custodyFixture() {
  const root = mkdtempSync(join(tmpdir(), "teyrin-custody-"));
  const broker = (binding: string, directory: string) =>
    new EncryptedFileGitHubSecretBroker({
      binding,
      directory: join(root, directory),
      encryption,
    });
  const account = broker("tenant:user", "account");
  const workspaceA = broker("tenant:user:workspace_a", "workspace_a");
  const workspaceB = broker("tenant:user:workspace_b", "workspace_b");
  return {
    account,
    close: () => rmSync(root, { force: true, recursive: true }),
    custodyA: new GitHubCustody({ account, workspace: workspaceA }),
    custodyB: new GitHubCustody({ account, workspace: workspaceB }),
    workspaceA,
    workspaceB,
  };
}

function githubProfile(id: string, checkedAt: string): ConnectionProfileV1 {
  return {
    authType: "oauth_device",
    capabilityManifestHash:
      GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
    capabilityManifestId: GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
    checkedAt,
    connectedAt: checkedAt,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    createdAt: checkedAt,
    displayIdentity: "TheYorkshireCoder",
    id,
    provider: "github",
    scope: accountScope,
    providerPrincipalId: "123456789",
    status: "connected",
  };
}

test("connecting stores at account level and grants nothing to a workspace", async () => {
  const fixture = custodyFixture();
  try {
    await fixture.custodyA.storeGitHubCredential({
      accessToken,
      connectionId,
      credentialKind: "fine_grained_pat",
    });

    // The account holds it.
    assert.equal(
      (await fixture.account.issueGitHubAccessToken({ connectionId }))
        .accessToken,
      accessToken,
    );
    assert.equal(
      (
        await fixture.custodyA.issueGitHubDiscoveryAccessToken({
          connectionId,
        })
      ).accessToken,
      accessToken,
    );
    // The workspace has no decryptable copy at all, not merely no code path to
    // one. This is the property the amended ADR-0033 preserves.
    await assert.rejects(
      fixture.custodyA.issueGitHubAccessToken({ connectionId }),
      (error: unknown) =>
        error instanceof SecretBrokerError &&
        error.code === "credential_missing",
    );
    await assert.doesNotReject(
      fixture.custodyA.issueGitHubDiscoveryAccessToken({ connectionId }),
    );
  } finally {
    fixture.close();
  }
});

test("granting re-wraps the credential under that workspace alone", async () => {
  const fixture = custodyFixture();
  try {
    await fixture.custodyA.storeGitHubCredential({
      accessToken,
      connectionId,
      credentialKind: "fine_grained_pat",
    });
    assert.equal(
      await fixture.custodyA.hasWorkspaceProjection(connectionId),
      false,
    );
    await fixture.custodyA.projectToWorkspace(connectionId);
    assert.equal(
      await fixture.custodyA.hasWorkspaceProjection(connectionId),
      true,
    );

    assert.equal(
      (await fixture.custodyA.issueGitHubAccessToken({ connectionId }))
        .accessToken,
      accessToken,
    );

    // Granting workspace A must not reach workspace B, and B's own broker must
    // not decrypt A's copy even though both sit under one account.
    await assert.rejects(
      fixture.custodyB.issueGitHubAccessToken({ connectionId }),
    );
    await assert.rejects(
      fixture.workspaceB.issueGitHubAccessToken({ connectionId }),
    );
    assert.equal(
      (
        await fixture.custodyB.issueGitHubDiscoveryAccessToken({
          connectionId,
        })
      ).accessToken,
      accessToken,
    );
  } finally {
    fixture.close();
  }
});

test("a projected workspace reads the latest account token after silent rotation", async () => {
  const fixture = custodyFixture();
  try {
    await fixture.custodyA.storeGitHubCredential({
      accessToken: accessBeforeRenewal,
      clientId: "github-client",
      connectionId,
      credentialKind: "device_access_token",
      expiresAt: "2026-08-21T08:00:00.000Z",
      refreshToken: refreshBeforeRenewal,
    });
    await fixture.custodyA.projectToWorkspace(connectionId);

    // The GitHub connector rotates the account credential. The workspace copy
    // remains only the exact-scope capability proof; it must not pin the
    // connection to the expired eight-hour access token.
    await fixture.custodyA.storeGitHubCredential({
      accessToken: accessAfterRenewal,
      clientId: "github-client",
      connectionId,
      credentialKind: "device_access_token",
      expiresAt: "2026-08-21T16:00:00.000Z",
      refreshToken: refreshAfterRenewal,
    });

    const issued = await fixture.custodyA.issueGitHubAccessToken({
      connectionId,
    });
    assert.equal(issued.accessToken, accessAfterRenewal);
    assert.equal(issued.refreshToken, refreshAfterRenewal);
    await assert.rejects(
      fixture.custodyB.issueGitHubAccessToken({ connectionId }),
    );
  } finally {
    fixture.close();
  }
});

test("real custody adopts an account-only device credential without a temporary workspace projection", async () => {
  const fixture = custodyFixture();
  try {
    await fixture.custodyA.storeGitHubCredential({
      accessToken: accessBeforeRenewal,
      clientId: "github-client",
      connectionId,
      credentialKind: "device_access_token",
      expiresAt: "2030-01-01T08:00:00.000Z",
      refreshToken: refreshBeforeRenewal,
    });
    await fixture.custodyA.projectToWorkspace(connectionId);
    await fixture.custodyA.storeGitHubCredential({
      accessToken: accessAfterRenewal,
      clientId: "github-client",
      connectionId: replacementConnectionId,
      credentialKind: "device_access_token",
      expiresAt: "2030-01-01T16:00:00.000Z",
      refreshToken: refreshAfterRenewal,
    });

    await assert.rejects(
      fixture.workspaceA.issueGitHubAccessToken({
        connectionId: replacementConnectionId,
      }),
    );

    const connector = new GitHubConnector({
      now: () => new Date("2030-01-01T12:00:00.000Z"),
      scope: workspaceScope,
      secretBroker: fixture.custodyA,
    });
    const adopted = await connector.adoptReauthorisedDeviceConnection(
      githubProfile(connectionId, "2030-01-01T08:00:00.000Z"),
      {
        profile: githubProfile(
          replacementConnectionId,
          "2030-01-01T12:00:00.000Z",
        ),
        providerPermissions: ["contents:read"],
      },
    );

    assert.equal(adopted.profile.id, connectionId);
    assert.equal(
      (
        await fixture.custodyA.issueGitHubDiscoveryAccessToken({
          connectionId,
        })
      ).accessToken,
      accessAfterRenewal,
    );
    assert.equal(
      (await fixture.custodyA.issueGitHubAccessToken({ connectionId }))
        .accessToken,
      accessAfterRenewal,
    );
    await assert.rejects(
      fixture.account.issueGitHubAccessToken({
        connectionId: replacementConnectionId,
      }),
    );
  } finally {
    fixture.close();
  }
});

test("withdrawing a grant removes the workspace copy but keeps the connection", async () => {
  const fixture = custodyFixture();
  try {
    await fixture.custodyA.storeGitHubCredential({
      accessToken,
      connectionId,
      credentialKind: "device_access_token",
    });
    await fixture.custodyA.projectToWorkspace(connectionId);
    await fixture.custodyA.withdrawFromWorkspace(connectionId);
    assert.equal(
      await fixture.custodyA.hasWorkspaceProjection(connectionId),
      false,
    );

    await assert.rejects(
      fixture.custodyA.issueGitHubAccessToken({ connectionId }),
    );
    // The account copy survives, so another workspace can still be granted
    // without asking the user to authenticate again.
    assert.equal(
      (await fixture.account.issueGitHubAccessToken({ connectionId }))
        .accessToken,
      accessToken,
    );
    // Re-granting restores it, and the credential kind is preserved.
    await fixture.custodyA.projectToWorkspace(connectionId);
    assert.equal(
      (await fixture.custodyA.issueGitHubAccessToken({ connectionId }))
        .accessToken,
      accessToken,
    );
  } finally {
    fixture.close();
  }
});

test("disconnecting clears both the workspace copy and the account original", async () => {
  const fixture = custodyFixture();
  try {
    await fixture.custodyA.storeGitHubCredential({
      accessToken,
      connectionId,
      credentialKind: "fine_grained_pat",
    });
    await fixture.custodyA.projectToWorkspace(connectionId);
    await fixture.custodyA.revokeGitHubCredential(connectionId);

    await assert.rejects(
      fixture.account.issueGitHubAccessToken({ connectionId }),
    );
    await assert.rejects(
      fixture.workspaceA.issueGitHubAccessToken({ connectionId }),
    );
    // Revocation stays idempotent so an interrupted disconnect is retryable.
    await assert.doesNotReject(
      fixture.custodyA.revokeGitHubCredential(connectionId),
    );
  } finally {
    fixture.close();
  }
});

test("projected developer custody classes isolate account and workspace vaults", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-dev-custody-"));
  const mkPair = <T>(
    factory: (options: {
      binding: string;
      directory: string;
      encryption: typeof encryption;
    }) => T,
    name: string,
  ) => ({
    account: factory({
      binding: "tenant:user",
      directory: join(root, name, "account"),
      encryption,
    }),
    workspace: factory({
      binding: "tenant:user:workspace_a",
      directory: join(root, name, "workspace_a"),
      encryption,
    }),
  });

  try {
    const supabase = new SupabaseCustody(
      mkPair((o) => new EncryptedFileSupabaseSecretBroker(o), "supabase"),
    );
    const sbToken = ["supabase", "custody", "token"].join("-");
    await supabase.storeSupabaseCredential({
      accessToken: sbToken,
      connectionId: "conn_sb_custody",
      projectRef: "abcdefghijklmnop",
    });
    await assert.rejects(
      supabase.issueSupabaseAccessToken({
        connectionId: "conn_sb_custody",
        projectRef: "abcdefghijklmnop",
      }),
    );
    await supabase.projectToWorkspace("conn_sb_custody", "abcdefghijklmnop");
    assert.equal(
      (
        await supabase.issueSupabaseAccessToken({
          connectionId: "conn_sb_custody",
          projectRef: "abcdefghijklmnop",
        })
      ).accessToken,
      sbToken,
    );
    await supabase.withdrawFromWorkspace("conn_sb_custody");
    await assert.rejects(
      supabase.issueSupabaseAccessToken({
        connectionId: "conn_sb_custody",
        projectRef: "abcdefghijklmnop",
      }),
    );
    await supabase.projectToWorkspace("conn_sb_custody", "abcdefghijklmnop");
    await supabase.revokeSupabaseCredential("conn_sb_custody");
    await assert.rejects(
      supabase.projectToWorkspace("conn_sb_custody", "abcdefghijklmnop"),
    );

    const cloudflare = new CloudflareCustody(
      mkPair((o) => new EncryptedFileCloudflareSecretBroker(o), "cloudflare"),
    );
    const cfToken = ["cloudflare", "custody", "token"].join("-");
    await cloudflare.storeCloudflareCredential({
      accountId: "account-one",
      apiToken: cfToken,
      connectionId: "conn_cf_custody",
    });
    await assert.rejects(
      cloudflare.issueCloudflareApiToken({
        accountId: "account-one",
        connectionId: "conn_cf_custody",
      }),
    );
    await cloudflare.projectToWorkspace("conn_cf_custody", "account-one");
    assert.equal(
      (
        await cloudflare.issueCloudflareApiToken({
          accountId: "account-one",
          connectionId: "conn_cf_custody",
        })
      ).apiToken,
      cfToken,
    );
    await cloudflare.revokeCloudflareCredential("conn_cf_custody");
    await assert.rejects(
      cloudflare.issueCloudflareApiToken({
        accountId: "account-one",
        connectionId: "conn_cf_custody",
      }),
    );

    const sentry = new SentryCustody(
      mkPair((o) => new EncryptedFileSentrySecretBroker(o), "sentry"),
    );
    const snToken = ["sentry", "custody", "token"].join("-");
    await sentry.storeSentryCredential({
      accessToken: snToken,
      connectionId: "conn_sn_custody",
      organisationSlug: "teyrin-org",
    });
    await assert.rejects(
      sentry.issueSentryAccessToken({
        connectionId: "conn_sn_custody",
        organisationSlug: "teyrin-org",
      }),
    );
    await sentry.projectToWorkspace("conn_sn_custody", "teyrin-org");
    assert.equal(
      (
        await sentry.issueSentryAccessToken({
          connectionId: "conn_sn_custody",
          organisationSlug: "teyrin-org",
        })
      ).accessToken,
      snToken,
    );
    await sentry.revokeSentryCredential("conn_sn_custody");
    await assert.rejects(
      sentry.issueSentryAccessToken({
        connectionId: "conn_sn_custody",
        organisationSlug: "teyrin-org",
      }),
    );

    const notion = new NotionCustody(
      mkPair((o) => new EncryptedFileNotionSecretBroker(o), "notion"),
    );
    const ntToken = ["notion", "custody", "token"].join("-");
    await notion.storeNotionCredential({
      accessToken: ntToken,
      connectionId: "conn_nt_custody",
    });
    await assert.rejects(
      notion.issueNotionAccessToken({ connectionId: "conn_nt_custody" }),
    );
    await notion.projectToWorkspace("conn_nt_custody");
    assert.equal(
      (await notion.issueNotionAccessToken({ connectionId: "conn_nt_custody" }))
        .accessToken,
      ntToken,
    );
    await notion.revokeNotionCredential("conn_nt_custody");
    await assert.rejects(
      notion.issueNotionAccessToken({ connectionId: "conn_nt_custody" }),
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
