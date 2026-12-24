import {
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertSha256,
  assertTimestamp,
  isRecord,
} from "./v2.js";

/**
 * Encrypted, account-scoped last-known-good GitHub discovery data.
 *
 * This cache contains repository metadata only. It is never a read authority:
 * live connector verification and workspace grants remain the source of truth.
 */
export const DEVELOPER_GITHUB_DISCOVERY_CACHE_V1_CONTRACT_VERSION =
  "2026-09-02.1" as const;

export interface DeveloperGitHubDiscoveryRepositoryV1 {
  readonly defaultBranch: string;
  readonly fullName: string;
  readonly private: boolean;
  readonly providerRepositoryId: string;
}

export interface DeveloperGitHubDiscoveryInstallationV1 {
  readonly installationFingerprint: string;
  readonly repositoryCount: number;
}

export interface DeveloperGitHubDiscoveryCacheV1 {
  readonly checkedAt: string;
  readonly connectionId: string;
  readonly contractVersion: typeof DEVELOPER_GITHUB_DISCOVERY_CACHE_V1_CONTRACT_VERSION;
  readonly installationCount: number;
  readonly providerPrincipalFingerprint: string;
  readonly repositories: readonly DeveloperGitHubDiscoveryRepositoryV1[];
  readonly repositoriesPerInstallation: readonly DeveloperGitHubDiscoveryInstallationV1[];
  readonly repositorySetDigest: string;
  readonly staleAt: string;
}

export function assertDeveloperGitHubDiscoveryCacheV1(
  value: unknown,
): asserts value is DeveloperGitHubDiscoveryCacheV1 {
  if (!isRecord(value)) {
    throw new TypeError("GitHub discovery cache is required.");
  }
  assertExactKeys(
    value,
    [
      "checkedAt",
      "connectionId",
      "contractVersion",
      "installationCount",
      "providerPrincipalFingerprint",
      "repositories",
      "repositoriesPerInstallation",
      "repositorySetDigest",
      "staleAt",
    ],
    "GitHub discovery cache",
  );
  if (
    value.contractVersion !==
    DEVELOPER_GITHUB_DISCOVERY_CACHE_V1_CONTRACT_VERSION
  ) {
    throw new TypeError("Unsupported GitHub discovery cache contract.");
  }
  assertTimestamp(value.checkedAt, "GitHub discovery cache checkedAt");
  assertTimestamp(value.staleAt, "GitHub discovery cache staleAt");
  assertIdentifier(value.connectionId, "GitHub discovery cache connectionId");
  assertSha256(
    value.repositorySetDigest,
    "GitHub discovery cache repositorySetDigest",
  );
  assertFingerprint(
    value.providerPrincipalFingerprint,
    "GitHub discovery cache providerPrincipalFingerprint",
  );
  assertCount(
    value.installationCount,
    "GitHub discovery cache installationCount",
    256,
  );
  if (
    !Array.isArray(value.repositories) ||
    value.repositories.length > 10_000
  ) {
    throw new TypeError("GitHub discovery cache repositories are invalid.");
  }
  const repositoryIds = new Set<string>();
  let previousRepositoryKey = "";
  for (const repository of value.repositories) {
    assertRepository(repository);
    if (repositoryIds.has(repository.providerRepositoryId)) {
      throw new TypeError(
        "GitHub discovery cache repositories must be unique.",
      );
    }
    repositoryIds.add(repository.providerRepositoryId);
    const key = `${repository.providerRepositoryId}\u0000${repository.fullName}`;
    if (key < previousRepositoryKey) {
      throw new TypeError(
        "GitHub discovery cache repositories must be deterministically sorted.",
      );
    }
    previousRepositoryKey = key;
  }
  if (
    !Array.isArray(value.repositoriesPerInstallation) ||
    value.repositoriesPerInstallation.length > 256
  ) {
    throw new TypeError(
      "GitHub discovery cache installation summaries are invalid.",
    );
  }
  const installationIds = new Set<string>();
  for (const installation of value.repositoriesPerInstallation) {
    if (!isRecord(installation)) {
      throw new TypeError(
        "GitHub discovery cache installation summary is required.",
      );
    }
    assertExactKeys(
      installation,
      ["installationFingerprint", "repositoryCount"],
      "GitHub discovery cache installation summary",
    );
    assertFingerprint(
      installation.installationFingerprint,
      "GitHub discovery cache installationFingerprint",
    );
    assertCount(
      installation.repositoryCount,
      "GitHub discovery cache repositoryCount",
      10_000,
      true,
    );
    if (installationIds.has(installation.installationFingerprint)) {
      throw new TypeError(
        "GitHub discovery cache installation summaries must be unique.",
      );
    }
    installationIds.add(installation.installationFingerprint);
  }
  if (value.repositoriesPerInstallation.length !== value.installationCount) {
    throw new TypeError(
      "GitHub discovery cache installation count does not match its summaries.",
    );
  }
}

function assertRepository(
  value: unknown,
): asserts value is DeveloperGitHubDiscoveryRepositoryV1 {
  if (!isRecord(value)) {
    throw new TypeError("GitHub discovery cache repository is required.");
  }
  assertExactKeys(
    value,
    ["defaultBranch", "fullName", "private", "providerRepositoryId"],
    "GitHub discovery cache repository",
  );
  assertIdentifier(
    value.providerRepositoryId,
    "GitHub discovery cache providerRepositoryId",
  );
  assertBoundedText(value.fullName, "GitHub discovery cache fullName", 512);
  assertBoundedText(
    value.defaultBranch,
    "GitHub discovery cache defaultBranch",
    256,
  );
  if (typeof value.private !== "boolean") {
    throw new TypeError("GitHub discovery cache private flag is invalid.");
  }
}

function assertFingerprint(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/u.test(value)) {
    throw new TypeError(`${label} must be a safe fingerprint.`);
  }
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
): void {
  assertNonEmptyString(value, label);
  if (
    typeof value !== "string" ||
    value.length > maximum ||
    /\p{C}/u.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function assertCount(
  value: unknown,
  label: string,
  maximum: number,
  allowZero = false,
): asserts value is number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < (allowZero ? 0 : 0) ||
    value > maximum
  ) {
    throw new TypeError(`${label} is outside its bounded limit.`);
  }
}
