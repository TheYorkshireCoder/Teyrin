/**
 * Portable Git-repository project bindings across multiple computers.
 *
 * Synced projects store only normalised repository identities (never credentials
 * and never machine-specific absolute folder paths). Each computer resolves
 * those portable bindings against its own local granted folders.
 */

export interface PortableRepoBindingV1 {
  readonly defaultBranch?: string;
  readonly displayName: string;
  readonly normalizedRemote: string;
  readonly projectId: string;
}

export interface LocalFolderEntryV1 {
  readonly folderId: string;
  readonly hostPath: string;
  readonly normalizedRemote?: string;
}

export type ResolvedRepoBindingV1 =
  | {
      readonly binding: PortableRepoBindingV1;
      readonly folderId: string;
      readonly hostPath: string;
      readonly status: "linked";
    }
  | {
      readonly binding: PortableRepoBindingV1;
      readonly cloneUrlHint: string;
      readonly status: "needs_clone_or_link";
    };

/**
 * Normalises HTTPS or SSH Git remotes into `host/owner/repo` with credentials
 * and trailing `.git` stripped.
 */
export function normalizeGitRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new TypeError("Git remote URL cannot be empty.");
  }

  // SCP-style SSH remote: git@github.com:org/repo.git
  const scpMatch = /^(?:[^@\s/]+@)?([A-Za-z0-9.-]+):([^/\s].*)$/u.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    const host = scpMatch[1]!.toLowerCase();
    const repoPath = scpMatch[2]!
      .replace(/\.git$/iu, "")
      .replace(/^\/+|\/+$/gu, "");
    if (!repoPath) throw new TypeError("Git remote path is missing.");
    return `${host}/${repoPath.toLowerCase()}`;
  }

  // Already normalised `host/owner/repo` form (idempotent).
  if (
    !trimmed.includes("://") &&
    !trimmed.includes("@") &&
    /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}\/[^\s]+$/u.test(trimmed)
  ) {
    return trimmed
      .replace(/\.git$/iu, "")
      .replace(/\/+$/gu, "")
      .toLowerCase();
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError("Git remote URL is invalid.");
  }
  if (!["https:", "ssh:", "git:"].includes(parsed.protocol)) {
    throw new TypeError("Git remote URL must use HTTPS or SSH.");
  }
  const host = parsed.hostname.toLowerCase();
  const repoPath = parsed.pathname
    .replace(/\.git$/iu, "")
    .replace(/^\/+|\/+$/gu, "");
  if (!host || !repoPath) {
    throw new TypeError(
      "Git remote URL must include host and repository path.",
    );
  }
  return `${host}/${repoPath.toLowerCase()}`;
}

export function resolveProjectRepoBinding(
  binding: PortableRepoBindingV1,
  localFolders: readonly LocalFolderEntryV1[],
): ResolvedRepoBindingV1 {
  const target = normalizeGitRemoteUrl(binding.normalizedRemote);
  const matched = localFolders.find(
    (folder) =>
      folder.normalizedRemote &&
      normalizeGitRemoteUrl(folder.normalizedRemote) === target,
  );
  if (matched) {
    return {
      binding,
      folderId: matched.folderId,
      hostPath: matched.hostPath,
      status: "linked",
    };
  }
  return {
    binding,
    cloneUrlHint: `https://${target}.git`,
    status: "needs_clone_or_link",
  };
}
