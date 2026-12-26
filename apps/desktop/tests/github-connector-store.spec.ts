import { expect, test } from "@playwright/test";

test("renders canonical GitHub account and per-repository health without hiding a denied sibling", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = {
      connectorFabric: {
        accounts: [
          {
            displayIdentity: "stale-login",
            id: "conn_github_stale",
            provider: "github",
            status: "needs_reauthorisation",
          },
          {
            displayIdentity: "canonical-login",
            id: "conn_github_canonical",
            provider: "github",
            status: "connected",
          },
        ],
        grants: [
          {
            connectionId: "conn_github_canonical",
            id: "grant_fieldradar",
            providerResourceId: "repo_fieldradar",
            status: "active",
          },
          {
            connectionId: "conn_github_canonical",
            id: "grant_removed",
            providerResourceId: "repo_removed",
            status: "active",
          },
        ],
        health: [],
      },
      github: {
        account: {
          authType: "oauth_device",
          connectionId: "conn_github_canonical",
          connectionStatus: "connected",
          credentialExpiresAt: "2026-08-23T12:00:00.000Z",
          credentialKind: "device_access_token",
          displayIdentity: "canonical-login",
          providerPrincipalFingerprint: "principal-safe-fingerprint",
          state: "signed_in",
        },
        discovery: {
          approvedRepositoryCount: 2,
          checkedAt: "2026-08-22T12:00:00.000Z",
          exposedRepositoryCount: 3,
          installationCount: 2,
          repositoriesPerInstallation: [
            {
              installationFingerprint: "installation-safe-fingerprint",
              repositoryCount: 3,
            },
          ],
          readableRepositoryCount: 1,
          state: "ready",
          resetAvailable: false,
        },
        repositories: [
          {
            approved: true,
            available: true,
            connectionId: "conn_github_canonical",
            defaultBranch: "main",
            displayName: "TheYorkshireCoder/FieldRadar",
            evidence: "complete",
            grantId: "grant_fieldradar",
            lastSuccessfulSyncAt: "2026-08-22T11:55:00.000Z",
            permission: "active",
            private: true,
            projection: "present",
            providerRepositoryId: "repo_fieldradar",
            readable: true,
            recovery: "none",
          },
          {
            approved: true,
            available: false,
            connectionId: "conn_github_canonical",
            defaultBranch: "main",
            displayName: "TheYorkshireCoder/RemovedRepository",
            evidence: "stale",
            grantId: "grant_removed",
            permission: "unavailable",
            private: true,
            projection: "present",
            providerRepositoryId: "repo_removed",
            readable: false,
            recovery: "manage_installation",
          },
          {
            approved: false,
            available: true,
            connectionId: "conn_github_canonical",
            defaultBranch: "main",
            displayName: "TheYorkshireCoder/AvailableRepository",
            evidence: "missing",
            permission: "unavailable",
            private: true,
            projection: "missing",
            providerRepositoryId: "repo_available",
            readable: false,
            recovery: "approve",
          },
        ],
      },
      githubRepositories: [
        {
          connectionId: "conn_github_canonical",
          defaultBranch: "main",
          fullName: "TheYorkshireCoder/FieldRadar",
          private: true,
          providerRepositoryId: "repo_fieldradar",
        },
        {
          connectionId: "conn_github_canonical",
          defaultBranch: "main",
          fullName: "TheYorkshireCoder/AvailableRepository",
          private: true,
          providerRepositoryId: "repo_available",
        },
      ],
      view: {
        changeMap: { edges: [], nodes: [], omissions: [] },
        connections: [],
        contractVersion: "2026-08-14.1",
        generatedAt: "2026-08-22T12:00:00.000Z",
        snapshots: [],
        workspaceId: "workspace_1",
      },
    };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          (
            window as typeof window & { copiedGitHubDiagnosis?: string }
          ).copiedGitHubDiagnosis = value;
        },
      },
    });
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        connectors: {
          catalogue: async () => [
            {
              available: true,
              canRead: ["Approved repositories"],
              cannotDo: ["Push code"],
              category: "development",
              description: "Repositories, pull requests and checks.",
              displayName: "GitHub",
              provider: "github",
              setupMethod: "oauth_browser",
            },
          ],
        },
        // Stands in for main's one-record-per-account summary.
        connections: {
          list: async () => {
            const current = state as unknown as {
              connectorFabric: {
                accounts: {
                  displayIdentity: string;
                  id: string;
                  provider: string;
                  status: string;
                }[];
                grants: {
                  connectionId: string;
                  displayName?: string;
                  id: string;
                  resourceKind?: string;
                  status: string;
                }[];
                health: { connectionId: string; lifecycle?: string }[];
              };
              github: {
                account?: { connectionId: string; state: string };
                discovery: { readableRepositoryCount: number; state: string };
              };
            };
            const fabric = current.connectorFabric;
            const gh = current.github;
            return fabric.accounts
              .filter((account) =>
                account.provider === "github"
                  ? account.id === gh.account?.connectionId
                  : account.status !== "revoked",
              )
              .map((account) => {
                const health = fabric.health.find(
                  (candidate) => candidate.connectionId === account.id,
                );
                const lifecycle =
                  account.provider !== "github"
                    ? (health?.lifecycle ?? "connected_no_resources")
                    : gh.account?.state === "revoked"
                      ? "revoked"
                      : gh.account?.state === "reauthorisation_required" ||
                          gh.discovery.state === "reauthorise"
                        ? "reconnect_required"
                        : gh.discovery.state === "degraded"
                          ? "degraded"
                          : gh.discovery.readableRepositoryCount > 0
                            ? "ready"
                            : "connected_no_resources";
                return {
                  connectionId: account.id,
                  displayIdentity: account.displayIdentity,
                  lifecycle,
                  provider: account.provider,
                  resources: fabric.grants
                    .filter(
                      (grant) =>
                        grant.connectionId === account.id &&
                        grant.status === "active",
                    )
                    .map((grant) => ({
                      displayName: grant.displayName ?? grant.id,
                      id: grant.id,
                      kind: grant.resourceKind ?? "resource",
                    })),
                  status:
                    lifecycle === "reconnect_required" ||
                    lifecycle === "revoked"
                      ? "needs_reauth"
                      : lifecycle === "degraded"
                        ? "error"
                        : "connected",
                };
              });
          },
        },
        developer: {
          copyGitHubDiagnosis: async () =>
            JSON.stringify({
              account: { connectionFingerprint: "safe-connection" },
              repositories: [
                {
                  grantFingerprint: "safe-grant",
                  repositoryFingerprint: "safe-repository",
                },
              ],
              version: "github_connection_diagnosis_v1",
            }),
          getState: async () => state,
          manageGitHubInstallation: async () => ({ opened: true }),
          onDeviceCode: () => () => undefined,
          onInstallRequired: () => () => undefined,
          refreshState: async () => state,
        },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: false,
            connections: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();

  const github = page.getByRole("article").filter({ hasText: "GitHub" });
  const githubFacts = github.locator(".store-card__github-facts");
  await expect(githubFacts).toHaveCount(0);
  await github.getByRole("button", { name: "Manage" }).click();
  await expect(
    githubFacts.getByText("Signed in as", { exact: true }).locator(".."),
  ).toContainText("canonical-login");
  await expect(
    githubFacts
      .getByText("GitHub App installations found", { exact: true })
      .locator(".."),
  ).toContainText("2");
  await expect(
    githubFacts
      .getByText("Repositories exposed by GitHub", { exact: true })
      .locator(".."),
  ).toContainText("3");
  await expect(
    githubFacts
      .getByText("Repositories approved in this workspace", { exact: true })
      .locator(".."),
  ).toContainText("2");
  await expect(
    githubFacts
      .getByText("Repositories currently readable", { exact: true })
      .locator(".."),
  ).toContainText("1");
  await expect(github).not.toContainText("stale-login");
  await expect(github).toContainText("TheYorkshireCoder/FieldRadar");
  await expect(github).toContainText("Readable");
  await expect(github).toContainText("TheYorkshireCoder/RemovedRepository");
  await expect(github).toContainText("Approval retained · not exposed");
  await expect(github).toContainText("TheYorkshireCoder/AvailableRepository");
  await expect(github).toContainText("Available");
  await expect(
    github.getByRole("button", { name: "Manage access" }),
  ).toHaveCount(2);
  await expect(github.getByRole("button", { name: "Select" })).toBeVisible();
  await expect(
    github.getByRole("button", { name: "Reset GitHub connection" }),
  ).toHaveCount(0);

  await github.getByRole("button", { name: "Copy diagnosis" }).click();
  await expect(page.getByText("Safe GitHub diagnosis copied.")).toBeVisible();
  const copied = await page.evaluate(
    () =>
      (window as typeof window & { copiedGitHubDiagnosis?: string })
        .copiedGitHubDiagnosis,
  );
  expect(copied).toContain("github_connection_diagnosis_v1");
  expect(copied).not.toContain("canonical-login");
  expect(copied).not.toContain("conn_github_canonical");
  expect(copied).not.toContain("repo_fieldradar");
});
