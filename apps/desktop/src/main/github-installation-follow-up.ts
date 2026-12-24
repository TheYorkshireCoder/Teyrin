export type GitHubRepositoryRecoveryV1 =
  "install_app" | "reauthorize" | "select_repositories";

/**
 * A completed browser sign-in is not itself evidence that the GitHub App has
 * no repository access. A transient listing failure must keep the recovery
 * path on reauthorisation rather than incorrectly send the person to change
 * their GitHub App repository selection.
 */
export function requiresGitHubInstallationFollowUp(
  repositoryCount: number,
  recovery: GitHubRepositoryRecoveryV1 | undefined,
): boolean {
  return (
    repositoryCount === 0 &&
    (recovery === "install_app" || recovery === "select_repositories")
  );
}
