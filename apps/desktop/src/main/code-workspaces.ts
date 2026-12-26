import {
  PYTHON_ARTIFACT_INVENTORY_SCRIPT,
  PYTHON_DETECT_CRLF_SCRIPT,
  PYTHON_GLOB_SCRIPT,
  PYTHON_READ_RULES_SCRIPT,
  PYTHON_REPLACE_SCRIPT,
  SANDBOX_PATH_GUARD_SH,
} from "./code-workspace-python-scripts.js";
export { PYTHON_REPLACE_SCRIPT } from "./code-workspace-python-scripts.js";

import { createHash, randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import { applyUnifiedPatchToDirectory } from "./unified-patch.js";
import {
  buildSingleHunkPatch,
  convertPatchBodyToCrlf,
  parseUnifiedDiff,
  type ParsedDiffFileV1,
} from "./code-diff.js";
import {
  cleanupHostGitTeyrinArtifacts,
  deleteHostPath,
  detectHostTestCommand,
  globHostFiles,
  grepHostFiles,
  hostGitBranches,
  hostGitBranchHead,
  hostGitCheckout,
  hostGitCheckpoint,
  hostGitCommit,
  hostGitCompareRemote,
  hostGitCreatePushBundle,
  hostGitDiff,
  hostGitFastForwardPull,
  hostGitHasChangesSinceCheckpoint,
  hostGitImportFetchBundle,
  hostGitLog,
  hostGitMerge,
  hostGitOutgoing,
  hostGitParsedDiff,
  hostGitProbeHead,
  hostGitRevertFile,
  hostGitRevertHunk,
  hostGitSetAuthor,
  hostGitStatus,
  hostGitUndoTo,
  hostGitUpdateRemoteRef,
  HostWorkspaceError,
  inspectHostWorkspace,
  moveHostPath,
  NON_GIT_BASE_COMMIT,
  NonGitHostTracker,
  pruneHostGitRawPreStepBytes,
  readHostFile,
  readHostProjectRuleFiles,
  replaceHostFile,
  resolveHostFilePath,
  saveHostGitRawPreStepBytes,
  writeHostFile,
  hostEntryKind,
  MAX_HOST_DOCUMENT_BYTES,
  placeHostDocument,
} from "./code-host-workspace.js";
import {
  assertExportRelativePath,
  assertWorkspaceId,
  IMPORT_EXCLUDES,
  type CodeImportProgressV1,
  type CodeSandboxV1,
  type SandboxProcessHandleV1,
  type SandboxResultV1,
} from "./code-sandbox.js";
import { isGitAuthFailure, parseRemote, type HostGit } from "./host-git.js";
import { provisionToolchains } from "./code-toolchains.js";
import {
  createHostCommandRunner,
  type HostCommandRunnerV1,
  type HostRunOptionsV1,
} from "./host-command-runner.js";

/*
 * The coding agent's workspaces:
 * - Direct-Folder mode (`mode: "direct"`, default for `openFolder`) and
 *   in-place Worktree mode (`mode: "worktree"`, `directHost: true`):
 *   Zero-copy instant open (< 150 ms). Reading, globbing, grepping, editing,
 *   diffing, checkpoints, and local git run natively inside the granted
 *   host folder with strict `realpath` symlink containment and hardened
 *   `HostGit` (`localGitEnvironment`: no hooks/fsmonitor/filters/SSH/network).
 *   Security Rule #4 ("No raw host shell for the model") is 100% preserved:
 *   shell commands (`run`, `testCommand` execution, `diagnostics`, background
 *   processes, and terminal shells) lazily sync only working files (excluding
 *   `.git` / `.git/objects`) into the isolated offline `unshare` WSL sandbox
 *   and execute strictly inside WSL.
 * - Sandbox mode (`mode: "sandbox"`, used by `clone()` and explicit
 *   `openFolder(..., { mode: "sandbox" })`): copied into the isolated WSL
 *   sandbox with private `refs/teyrin/checkpoint` snapshots and approved host
 *   export.
 */

const MAX_WORKSPACES = 30;
const MAX_CHECKPOINTS = 60;
const MAX_FILE_BYTES = 1024 * 1024;
const CHECKPOINT_REF = "refs/teyrin/checkpoint";
/** Build output that never belongs in a checkpoint or a diff. */
const IGNORED = [
  "__pycache__/",
  "*.pyc",
  "node_modules/",
  ".venv/",
  ".pytest_cache/",
  ".mypy_cache/",
  ".teyrin-worktrees/",
];

export interface CheckpointActorV1 {
  readonly kind: "owner" | "agent" | "collaborator";
  readonly id?: string;
  readonly label?: string;
}

export interface CheckpointV1 {
  readonly at: string;
  readonly commit: string;
  readonly label: string;
  readonly actor?: CheckpointActorV1;
  readonly headBranch?: string;
  readonly headCommit?: string;
  readonly preStepCommit?: string;
}

export type CodeWorkspaceSourceV1 =
  | { readonly kind: "clone"; readonly url: string }
  | {
      readonly kind: "folder";
      readonly label: string;
      readonly hostPath?: string;
    }
  | {
      readonly kind: "worktree";
      readonly label: string;
      readonly hostRepoPath: string;
      readonly worktreePath: string;
      readonly branch: string;
    };

export interface CodeWorkspaceV1 {
  readonly baseCommit: string;
  readonly baseHeadCommit?: string;
  readonly baseBranch?: string;
  readonly checkpoints: readonly CheckpointV1[];
  readonly createdAt: string;
  /** True when a worktree workspace edits `worktreePath` directly in place. */
  readonly directHost?: boolean;
  readonly id: string;
  /** Cached indicator of whether a direct host folder is a git repository. */
  readonly isGitRepo?: boolean;
  readonly lastExportedCommit?: string;
  readonly name: string;
  readonly nestedGitRepos?: readonly string[];
  readonly pinnedRemoteUrl?: string;
  readonly source: CodeWorkspaceSourceV1;
  readonly mode?: "direct" | "sandbox" | "worktree";
  /**
   * Where commands run for a folder opened in place: Teyrin's isolated
   * sandbox (the default) or, when the owner switched it on, this computer.
   */
  readonly execution?: CodeExecutionTargetV1;
  readonly projectId?: string;
  readonly allowedBranches?: readonly string[];
}

export type CodeExecutionTargetV1 = "sandbox" | "host";

export interface CodeRemoteStatusV1 {
  readonly status:
    | "up_to_date"
    | "behind"
    | "ahead"
    | "diverged"
    | "local_only"
    | "no_remote"
    | "auth_required"
    | "unreachable";
  readonly currentBranch: string;
  readonly defaultBranch?: string;
  readonly remoteUrl?: string;
  readonly behindCount?: number;
  readonly aheadCount?: number;
  readonly defaultBehindCount?: number;
  readonly checkedAt: string;
  readonly summary: string;
}

export interface CodeSandboxRuleFileV1 {
  readonly bytes: number;
  readonly content: string;
  readonly relativePath: string;
  readonly truncated: boolean;
}

export interface CodeWorkspaceStoreV1 {
  load(): readonly CodeWorkspaceV1[];
  save(workspaces: readonly CodeWorkspaceV1[]): void;
}

export type CodeWorkspaceHostGitV1 = Pick<HostGit, "cloneBare" | "pushBundle"> &
  Partial<
    Pick<
      HostGit,
      | "lsRemote"
      | "readHostRemoteUrl"
      | "cloneLocalBare"
      | "fetchBundle"
      | "isGitRepository"
      | "readHostGitAuthor"
      | "createHostWorktree"
      | "removeHostWorktree"
      | "applyPatchToHost"
      | "runLocalGit"
    >
  >;

export interface WorkspaceScopeCheckV1 {
  readonly projectId?: string;
  readonly branch?: string;
}

export interface CodeReplaceEditV1 {
  readonly oldString: string;
  readonly newString: string;
  readonly replaceAll?: boolean;
}

export interface CodeBranchesV1 {
  readonly current: string;
  readonly local: readonly string[];
  readonly remote: readonly string[];
}

export interface CodeCommitLogEntryV1 {
  readonly hash: string;
  readonly author: string;
  readonly date: string;
  readonly subject: string;
}

export interface ExportPreviewV1 {
  readonly targetPath: string;
  readonly files: readonly { readonly path: string; readonly status: string }[];
  readonly patch: string;
  readonly cleanApply: boolean;
  readonly summary: string;
}

export interface ExportResultV1 {
  readonly targetPath: string;
  readonly appliedFiles: number;
  readonly summary: string;
}

export type CodeMergeModeV1 = "ff-only" | "no-ff" | "squash";

export interface CodeMergeOptionsV1 {
  /** Leave a conflicted merge in place to resolve. Defaults to aborting. */
  readonly abortOnConflict?: boolean;
  readonly actor?: CheckpointActorV1;
  /** Branch that receives the merge; the checked-out branch when omitted. */
  readonly into?: string;
  readonly message?: string;
  readonly mode?: CodeMergeModeV1;
  readonly signal?: AbortSignal;
  /** Local branch to merge in. */
  readonly source: string;
}

export interface CodeMergeResultV1 {
  readonly conflictedFiles?: readonly string[];
  readonly headSha?: string;
  readonly merged: boolean;
  readonly source: string;
  readonly summary: string;
  readonly target: string;
}

export interface ExportArtifactsResultV1 {
  readonly bytes: number;
  readonly files: number;
  readonly paths: readonly string[];
  readonly summary: string;
  readonly targetPath: string;
}

/** Bounds on one build-output export. */
export const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
export const MAX_ARTIFACT_FILES = 5_000;
/** Divisible by 3 so every base64 chunk decodes on its own. */
const ARTIFACT_CHUNK_BYTES = 3 * 1024 * 1024;

export interface CodeProgressEventV1 extends CodeImportProgressV1 {
  readonly operation?: "clone" | "open_folder" | "open_worktree";
}

export interface CodeGitAuthorInputV1 {
  readonly name: string;
  readonly email: string;
}

export class CodeWorkspaceError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CodeWorkspaceError";
  }
}

/**
 * Enforces per-project and per-branch collaboration boundaries when configured
 * on a workspace (foundation for shared project workspaces).
 */
export function assertWorkspaceScope(
  workspace: CodeWorkspaceV1,
  scope?: WorkspaceScopeCheckV1,
): void {
  if (!scope) return;
  if (scope.projectId !== undefined) {
    if (!workspace.projectId || workspace.projectId !== scope.projectId) {
      throw new CodeWorkspaceError(
        `Workspace ${workspace.id} is outside project scope "${scope.projectId}".`,
      );
    }
  }
  if (
    scope.branch !== undefined &&
    workspace.allowedBranches &&
    workspace.allowedBranches.length > 0
  ) {
    const allowed = workspace.allowedBranches.some((pattern) =>
      pattern.endsWith("/*")
        ? scope.branch!.startsWith(pattern.slice(0, -1))
        : scope.branch === pattern,
    );
    if (!allowed) {
      throw new CodeWorkspaceError(
        `Branch "${scope.branch}" is outside the allowed branches for workspace ${workspace.id}.`,
      );
    }
  }
}

export function workspaceRunsOnHost(workspace: CodeWorkspaceV1): boolean {
  const isDirect =
    (workspace.mode === "direct" &&
      workspace.source.kind === "folder" &&
      Boolean(workspace.source.hostPath)) ||
    (workspace.mode === "worktree" &&
      workspace.directHost === true &&
      workspace.source.kind === "worktree");
  return isDirect && workspace.execution !== "sandbox";
}

export class CodeWorkspaces {
  readonly #nonGitTrackers = new Map<string, NonGitHostTracker>();
  /** One automatic toolchain install per app session, shared by every run. */
  #toolchainAutoInstall: Promise<boolean> | undefined;
  readonly #sandboxSync = new Map<
    string,
    {
      deletedPaths: Set<string>;
      generation: number;
      syncedGeneration: number;
    }
  >();

  readonly #snapshotRootDir: string | undefined;

  public constructor(
    public readonly sandbox: CodeSandboxV1,
    private readonly store: CodeWorkspaceStoreV1,
    private readonly hostGit: CodeWorkspaceHostGitV1,
    private readonly now: () => Date = () => new Date(),
    options: { readonly snapshotRootDir?: string } = {},
  ) {
    this.#snapshotRootDir = options.snapshotRootDir;
  }

  #hostRunner: HostCommandRunnerV1 | undefined;

  /** Replaces the host command runner (tests use a fake one). */
  useHostCommandRunner(runner: HostCommandRunnerV1): void {
    this.#hostRunner = runner;
  }

  get hostCommandRunner(): HostCommandRunnerV1 {
    this.#hostRunner ??= createHostCommandRunner();
    return this.#hostRunner;
  }

  /** Where this workspace's commands run right now. */
  executionTarget(id: string): CodeExecutionTargetV1 {
    const workspace = this.get(id);
    if (!this.#directHost(workspace)) return "sandbox";
    return workspace.execution === "sandbox" ? "sandbox" : "host";
  }

  /**
   * The owner's switch between this computer (the default for direct folders
   * and direct worktrees) and the sandbox. Only a folder or worktree opened in
   * place can run on the host: a clone lives only in the sandbox.
   */
  /**
   * Starts a background process in a folder that runs on this computer. Only
   * `code-tools.ts` calls it, after the owner approved the command.
   */
  spawnOnHost(id: string, command: string): SandboxProcessHandleV1 {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (!direct || workspace.execution === "sandbox")
      throw new CodeWorkspaceError(
        "This workspace runs commands in the sandbox, not on this computer.",
      );
    return this.hostCommandRunner.spawn(direct.hostPath, command);
  }

  setExecutionTarget(
    id: string,
    target: CodeExecutionTargetV1,
  ): CodeWorkspaceV1 {
    const workspace = this.get(id);
    if (target === "host" && !this.#directHost(workspace))
      throw new CodeWorkspaceError(
        "Only a folder or worktree opened in place can run commands on this computer.",
      );
    const updated: CodeWorkspaceV1 = { ...workspace, execution: target };
    this.#update(id, updated);
    return updated;
  }

  list(): readonly CodeWorkspaceV1[] {
    return this.store.load();
  }

  /**
   * A directory on this machine that the main process can read for a
   * workspace. Direct folders and host worktrees return their host path; a
   * local sandbox copy (for example macOS Seatbelt) returns the sandbox
   * workspace directory when it really exists on this host. WSL, Lima and
   * other remote sandbox paths do not exist here, so they return undefined.
   */
  public hostReadableRoot(id: string): string | undefined {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) return direct.hostPath;
    let sandboxPath: string;
    try {
      sandboxPath = this.sandbox.workspacePath(id);
    } catch {
      return undefined;
    }
    try {
      return statSync(sandboxPath).isDirectory() ? sandboxPath : undefined;
    } catch {
      return undefined;
    }
  }

  get(id: string): CodeWorkspaceV1 {
    const workspace = this.store.load().find((entry) => entry.id === id);
    if (!workspace)
      throw new CodeWorkspaceError(
        `There is no workspace ${id}. Call code.workspaces to see them.`,
      );
    return workspace;
  }

  /**
   * Lazily syncs a Direct-Folder or in-place Worktree workspace's working
   * files into the isolated WSL sandbox (EXCLUDING `.git` / `.git/objects` so
   * large repos sync in ~200 ms instead of copying hundreds of MB) before any
   * shell command, test run, diagnostics pass, or background process runs.
   * Preserves Security Rule #4 ("No raw host shell for the model").
   */
  async ensureSandboxSynced(id: string): Promise<void> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (!direct) return;
    let state = this.#sandboxSync.get(id);
    if (!state) {
      state = {
        deletedPaths: new Set<string>(),
        generation: 1,
        syncedGeneration: 0,
      };
      this.#sandboxSync.set(id, state);
    }
    if (state.syncedGeneration === state.generation) return;

    const wasPreviouslySynced = state.syncedGeneration > 0;
    await this.sandbox.importFolder(direct.hostPath, id, {
      excludeGit: true,
    });
    if (state.deletedPaths.size > 0) {
      const toDelete = [...state.deletedPaths];
      state.deletedPaths.clear();
      if (wasPreviouslySynced) {
        const args = toDelete.map((rel) => sh(rel)).join(" ");
        await this.sandbox.run(id, `rm -rf -- ${args}`);
      }
    }
    state.syncedGeneration = state.generation;
  }

  /**
   * Opens a folder the owner chose.
   * Defaults to `mode: "direct"` (instant zero-copy open with native Node.js
   * file ops + hardened `HostGit`; commands default to `execution: "host"`
   * on this computer with per-command approval, or can be switched to the sandbox).
   * Pass `{ mode: "sandbox" }` to copy into the sandbox upfront.
   */
  async openFolder(
    hostPath: string,
    options: {
      readonly execution?: CodeExecutionTargetV1;
      readonly mode?: "direct" | "sandbox";
      readonly projectId?: string;
      readonly allowedBranches?: readonly string[];
      readonly onProgress?: (progress: CodeImportProgressV1) => void;
      readonly resolveAuthor?: () => Promise<CodeGitAuthorInputV1 | undefined>;
    } = {},
  ): Promise<CodeWorkspaceV1> {
    this.#assertRoom();
    const resolvedHost = resolve(hostPath);
    const id = newWorkspaceId();
    const requestedMode = options.mode ?? "direct";

    if (requestedMode === "direct") {
      options.onProgress?.({
        detail: "Opening folder…",
        phase: "loading",
      });
      const inspection = await this.#wrapHost(() =>
        inspectHostWorkspace(resolvedHost, this.#hostGitLocal(), [
          resolvedHost,
        ]),
      );
      const nestedGitRepos = inspection.isGit
        ? []
        : await detectNestedGitRepos(resolvedHost);
      const pinnedRemoteUrl = inspection.originUrl
        ? safeParseRemote(inspection.originUrl)?.url
        : undefined;
      const workspace: CodeWorkspaceV1 = {
        baseCommit: inspection.baseCommit,
        ...(inspection.baseHeadCommit
          ? { baseHeadCommit: inspection.baseHeadCommit }
          : {}),
        ...(inspection.baseBranch ? { baseBranch: inspection.baseBranch } : {}),
        checkpoints: [],
        createdAt: this.now().toISOString(),
        execution: options.execution ?? "host",
        id,
        isGitRepo: inspection.isGit,
        mode: "direct",
        name: (basename(resolvedHost) || "Folder").slice(0, 120),
        ...(nestedGitRepos.length > 0 ? { nestedGitRepos } : {}),
        ...(pinnedRemoteUrl ? { pinnedRemoteUrl } : {}),
        source: {
          hostPath: resolvedHost,
          kind: "folder",
          label: basename(resolvedHost),
        },
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.allowedBranches?.length
          ? { allowedBranches: [...options.allowedBranches] }
          : {}),
      };
      const allAfterOpen = [...this.store.load(), workspace];
      this.store.save(allAfterOpen);
      if (inspection.isGit) {
        const keep = this.#activePreStepCommitsForHost(
          resolvedHost,
          allAfterOpen,
        );
        void pruneHostGitRawPreStepBytes(
          resolvedHost,
          keep,
          this.#hostGitLocal(),
          [resolvedHost],
        ).catch(() => undefined);
      }
      return workspace;
    }

    const [, author, nestedGitRepos] = await Promise.all([
      this.sandbox.importFolder(resolvedHost, id, {
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      }),
      options.resolveAuthor
        ? options.resolveAuthor().catch(() => undefined)
        : Promise.resolve(undefined),
      detectNestedGitRepos(resolvedHost),
    ]);
    return this.#register(
      id,
      basename(resolvedHost) || "Folder",
      {
        kind: "folder",
        label: basename(resolvedHost),
        hostPath: resolvedHost,
      },
      {
        ...(author ? { author } : {}),
        mode: "sandbox",
        ...(nestedGitRepos.length > 0 ? { nestedGitRepos } : {}),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.allowedBranches?.length
          ? { allowedBranches: [...options.allowedBranches] }
          : {}),
      },
    );
  }

  /**
   * Creates a dedicated host git worktree on a new branch and opens it
   * directly in place (`mode: "worktree"`, `directHost: true` — instant,
   * zero WSL copy, with lazy WSL sync only if running shell commands).
   * Pass `{ mode: "sandbox" }` to import the repo into WSL upfront.
   */
  async openWorktree(
    hostRepoPath: string,
    options: {
      readonly branch?: string;
      /** Run commands on this computer, as the folder the worktree comes from does. */
      readonly execution?: CodeExecutionTargetV1;
      readonly mode?: "direct" | "sandbox";
      readonly projectId?: string;
      readonly allowedBranches?: readonly string[];
      readonly onProgress?: (progress: CodeImportProgressV1) => void;
      readonly resolveAuthor?: () => Promise<CodeGitAuthorInputV1 | undefined>;
    } = {},
  ): Promise<CodeWorkspaceV1> {
    if (!this.hostGit.createHostWorktree)
      throw new CodeWorkspaceError("Host git worktrees are not available.");
    this.#assertRoom();
    const resolvedRepo = resolve(hostRepoPath);
    const id = newWorkspaceId();
    const slug = slugify(basename(resolvedRepo) || "repo");
    const branchName = options.branch
      ? assertBranch(options.branch)
      : assertBranch(`teyrin/${slug}-${id.slice(3, 9)}`);
    const worktreePath = join(resolvedRepo, ".teyrin-worktrees", id);
    options.onProgress?.({
      detail: "Creating isolated git worktree…",
      phase: "creating_worktree",
    });
    const useSandbox = options.mode === "sandbox";
    const [created, author, rawOrigin] = await Promise.all([
      this.hostGit.createHostWorktree(resolvedRepo, worktreePath, branchName),
      useSandbox && options.resolveAuthor
        ? options.resolveAuthor().catch(() => undefined)
        : Promise.resolve(undefined),
      useSandbox
        ? Promise.resolve(undefined)
        : this.hostGit.readHostRemoteUrl?.(resolvedRepo).catch(() => undefined),
    ]);

    if (!useSandbox) {
      const pinnedRemoteUrl = rawOrigin
        ? safeParseRemote(rawOrigin)?.url
        : undefined;
      const workspace: CodeWorkspaceV1 = {
        baseBranch: created.branch,
        baseCommit: created.baseCommit,
        checkpoints: [],
        createdAt: this.now().toISOString(),
        directHost: true,
        execution: options.execution ?? "host",
        id,
        isGitRepo: true,
        mode: "worktree",
        name: (basename(resolvedRepo) || "Worktree").slice(0, 120),
        ...(pinnedRemoteUrl ? { pinnedRemoteUrl } : {}),
        source: {
          branch: created.branch,
          hostRepoPath: resolvedRepo,
          kind: "worktree",
          label: basename(resolvedRepo) || "Worktree",
          worktreePath: created.worktreePath,
        },
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.allowedBranches?.length
          ? { allowedBranches: [...options.allowedBranches] }
          : {}),
      };
      const allAfterOpen = [...this.store.load(), workspace];
      this.store.save(allAfterOpen);
      const keep = this.#activePreStepCommitsForHost(
        created.worktreePath,
        allAfterOpen,
      );
      void pruneHostGitRawPreStepBytes(
        created.worktreePath,
        keep,
        this.#hostGitLocal(),
        [created.worktreePath, resolvedRepo],
      ).catch(() => undefined);
      return workspace;
    }

    try {
      let pinnedRemoteUrl: string | undefined;
      if (this.hostGit.cloneLocalBare) {
        const bare = await this.hostGit.cloneLocalBare(resolvedRepo, {
          headBranch: created.branch,
        });
        const parsedOrigin = bare.originUrl
          ? safeParseRemote(bare.originUrl)
          : undefined;
        pinnedRemoteUrl = parsedOrigin?.url;
        try {
          await this.sandbox.importFolder(bare.path, id, {
            exact: true,
            into: ".git",
            ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          });
        } finally {
          await bare.dispose();
        }
        options.onProgress?.({
          detail: "Checking out worktree branch…",
          phase: "checkout",
        });
        const checkout = await this.sandbox.run(
          id,
          [
            "set -euo pipefail",
            "git config --bool core.bare false",
            "git config core.compression 0",
            "git config core.looseCompression 0",
            "git config core.preloadIndex true",
            "git config core.filemode false",
            "git config core.autocrlf false",
            "git config gc.auto 0",
            ...(parsedOrigin
              ? [
                  `git config remote.origin.url ${sh(parsedOrigin.url)}`,
                  "git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'",
                ]
              : []),
            `git checkout -q -f ${sh(created.branch)}`,
          ].join("\n"),
          { timeoutMs: 5 * 60_000 },
        );
        if (checkout.exitCode !== 0) {
          throw new CodeWorkspaceError(
            `The worktree could not be checked out: ${checkout.output.trim().slice(-500)}`,
          );
        }
      } else {
        const fallbackOrigin = await this.hostGit
          .readHostRemoteUrl?.(resolvedRepo)
          .catch(() => undefined);
        pinnedRemoteUrl = fallbackOrigin
          ? safeParseRemote(fallbackOrigin)?.url
          : undefined;
        await this.sandbox.importFolder(created.worktreePath, id, {
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        });
      }
      return await this.#register(
        id,
        basename(resolvedRepo) || "Worktree",
        {
          kind: "worktree",
          label: basename(resolvedRepo) || "Worktree",
          hostRepoPath: resolvedRepo,
          worktreePath: created.worktreePath,
          branch: created.branch,
        },
        {
          ...(author ? { author } : {}),
          initialBranch: created.branch,
          mode: "worktree",
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          ...(pinnedRemoteUrl ? { pinnedRemoteUrl } : {}),
          ...(options.projectId ? { projectId: options.projectId } : {}),
          ...(options.allowedBranches?.length
            ? { allowedBranches: [...options.allowedBranches] }
            : {}),
        },
      );
    } catch (error) {
      await this.sandbox.removeWorkspace(id).catch(() => undefined);
      await this.hostGit
        .removeHostWorktree?.(resolvedRepo, created.worktreePath)
        .catch(() => undefined);
      throw error;
    }
  }

  /**
   * Clones a repository: main fetches a bare copy (see `host-git.ts`), it is
   * copied into the sandbox as the workspace's git directory, and the files
   * are checked out there.
   */
  async clone(
    url: string,
    options: {
      readonly branch?: string;
      readonly signal?: AbortSignal;
      readonly token?: string;
      readonly projectId?: string;
      readonly allowedBranches?: readonly string[];
      readonly onProgress?: (progress: CodeImportProgressV1) => void;
      readonly resolveAuthor?: () => Promise<CodeGitAuthorInputV1 | undefined>;
    } = {},
  ): Promise<CodeWorkspaceV1> {
    this.#assertRoom();
    const remote = parseRemote(url);
    const branch = options.branch ? assertBranch(options.branch) : undefined;
    options.onProgress?.({
      detail: "Cloning repository…",
      phase: "cloning",
    });
    const [bare, author] = await Promise.all([
      this.hostGit.cloneBare(remote, {
        ...(branch ? { branch } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.token && remote.github ? { token: options.token } : {}),
      }),
      options.resolveAuthor
        ? options.resolveAuthor().catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    const id = newWorkspaceId();
    try {
      await this.sandbox.importFolder(bare.path, id, {
        exact: true,
        into: ".git",
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      });
    } finally {
      await bare.dispose();
    }
    options.onProgress?.({
      detail: "Checking out files…",
      phase: "checkout",
    });
    const checkout = await this.sandbox.run(
      id,
      [
        "set -e",
        "git config --bool core.bare false",
        "git config core.compression 0",
        "git config core.looseCompression 0",
        "git config core.preloadIndex true",
        "git config core.filemode false",
        "git config core.autocrlf false",
        "git config gc.auto 0",
        `git config remote.origin.url ${sh(remote.url)}`,
        "git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'",
        "b=$(git symbolic-ref --short HEAD)",
        `git update-ref "refs/remotes/origin/$b" HEAD`,
        `git symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$b"`,
        `git config "branch.$b.remote" origin && git config "branch.$b.merge" "refs/heads/$b"`,
        "git reset --hard -q",
      ].join("\n"),
      { timeoutMs: 5 * 60_000 },
    );
    if (checkout.exitCode !== 0) {
      await this.sandbox.removeWorkspace(id);
      throw new CodeWorkspaceError(
        `The clone could not be checked out: ${checkout.output.trim().slice(-500)}`,
      );
    }
    return this.#register(
      id,
      remote.github ?? remote.url.split("/").slice(-2).join("/"),
      {
        kind: "clone",
        url: remote.url,
      },
      {
        ...(author ? { author } : {}),
        mode: "sandbox",
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        pinnedRemoteUrl: remote.url,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.allowedBranches?.length
          ? { allowedBranches: [...options.allowedBranches] }
          : {}),
      },
    );
  }

  async remove(
    id: string,
    options: { readonly removeHostWorktree?: boolean } = {},
  ): Promise<void> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    const wasSynced = (this.#sandboxSync.get(id)?.syncedGeneration ?? 0) > 0;
    this.#sandboxSync.delete(id);
    this.#nonGitTrackers.delete(id);
    if (this.#snapshotRootDir) {
      await rm(join(this.#snapshotRootDir, id), {
        force: true,
        recursive: true,
      }).catch(() => undefined);
    }
    if (!direct || wasSynced) {
      await this.sandbox.removeWorkspace(id);
    }
    const shouldRemoveWorktree =
      options.removeHostWorktree ?? workspace.source.kind === "worktree";
    if (
      shouldRemoveWorktree &&
      workspace.source.kind === "worktree" &&
      this.hostGit.removeHostWorktree
    ) {
      try {
        await this.hostGit.removeHostWorktree(
          workspace.source.hostRepoPath,
          workspace.source.worktreePath,
        );
      } catch {
        // Ignore cleanup failure if the host worktree was already deleted.
      }
    }
    const remainingWorkspaces = this.store
      .load()
      .filter((entry) => entry.id !== id);
    if (direct?.isGit) {
      const stillReferenced = remainingWorkspaces.some(
        (entry) => this.#directHost(entry)?.hostPath === direct.hostPath,
      );
      if (!stillReferenced) {
        await cleanupHostGitTeyrinArtifacts(
          direct.hostPath,
          this.#hostGitLocal(),
          direct.safeDirectories,
        );
      } else {
        const keep = this.#activePreStepCommitsForHost(
          direct.hostPath,
          remainingWorkspaces,
        );
        await pruneHostGitRawPreStepBytes(
          direct.hostPath,
          keep,
          this.#hostGitLocal(),
          direct.safeDirectories,
        );
      }
    }
    this.store.save(remainingWorkspaces);
  }

  #activePreStepCommitsForHost(
    hostPath: string,
    workspaces: readonly CodeWorkspaceV1[],
  ): Set<string> {
    const keep = new Set<string>();
    for (const ws of workspaces) {
      if (this.#directHost(ws)?.hostPath !== hostPath) continue;
      for (const cp of ws.checkpoints) {
        if (cp.preStepCommit) keep.add(cp.preStepCommit);
      }
    }
    return keep;
  }

  /** Lines of a file, numbered, from a starting line. */
  async read(
    id: string,
    path: string,
    fromLine = 1,
    lines = 2_000,
  ): Promise<string> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) {
      return this.#wrapHost(() =>
        readHostFile(direct.hostPath, path, fromLine, lines),
      );
    }
    const file = resolveReadScopeOrPath(path);
    const start = Math.max(1, Math.trunc(fromLine));
    const count = Math.max(1, Math.min(2_000, Math.trunc(lines)));
    const result = await this.sandbox.run(
      id,
      [
        SANDBOX_PATH_GUARD_SH,
        `f=${sh(file)}`,
        `teyrin_check_path read "$f" || exit $?`,
        `if [ -d "$f" ]; then ls -1Ap -- "$f" | head -500; exit 0; fi`,
        `[ -f "$f" ] || { echo "No such file: $f"; exit 2; }`,
        `if grep -Iq . -- "$f" 2>/dev/null || [ ! -s "$f" ]; then`,
        `  total=$(wc -l < "$f"); echo "$f ($total lines)"`,
        `  awk -v s=${start} -v e=${start + count - 1} -- 'NR>=s && NR<=e { printf "%6d  %s\\n", NR, $0 }' < "$f"`,
        `else echo "$f is a binary file"; fi`,
      ].join("\n"),
      { maxOutputBytes: 96 * 1024 },
    );
    if (result.exitCode === 13)
      throw new CodeWorkspaceError(
        result.output.trim().slice(0, 300) ||
          `Refusing to access "${file}" outside the workspace.`,
      );
    return result.output;
  }

  /** Text search across tracked and new files, with line numbers. */
  async search(id: string, query: string, path?: string): Promise<string> {
    return this.#scopedSearch(id, path, (scoped) =>
      this.#searchOnce(id, query, scoped),
    );
  }

  async #searchOnce(id: string, query: string, path?: string): Promise<string> {
    const workspace = this.get(id);
    if (!query || query.length > 500)
      throw new CodeWorkspaceError("The search needs 1 to 500 characters.");
    const direct = this.#directHost(workspace);
    if (direct) {
      return this.#wrapHost(() =>
        grepHostFiles(direct.hostPath, query, {
          caseSensitive: false,
          hostGit: this.#hostGitLocal(),
          isGitRepo: direct.isGit,
          maxMatches: 200,
          ...(path ? { path } : {}),
          regex: false,
          safeDirectories: direct.safeDirectories,
        }),
      );
    }
    const scope = path ? resolveReadScopeOrPath(path) : ".";
    const result = await this.sandbox.run(
      id,
      [
        SANDBOX_PATH_GUARD_SH,
        `scope=${sh(scope)}`,
        `teyrin_check_path read "$scope" || exit $?`,
        `git grep --untracked -n -I -i --max-count=20 -e ${sh(query)} -- "$scope" | head -200`,
      ].join("\n"),
      { maxOutputBytes: 48 * 1024 },
    );
    if (result.exitCode === 13)
      throw new CodeWorkspaceError(
        result.output.trim().slice(0, 300) ||
          `Refusing to search "${scope}" outside the workspace.`,
      );
    return result.output.trim() || "No matches.";
  }

  /** Fast file globbing respecting `.gitignore` and build exclusions. */
  async glob(
    id: string,
    pattern: string,
    options: { readonly path?: string; readonly maxResults?: number } = {},
  ): Promise<readonly string[]> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) {
      return this.#wrapHost(() =>
        globHostFiles(direct.hostPath, pattern, options),
      );
    }
    const cleanPattern = pattern.trim().replace(/\\/gu, "/");
    if (
      !cleanPattern ||
      cleanPattern.length > 500 ||
      /[\0\r\n]/u.test(cleanPattern)
    )
      throw new CodeWorkspaceError("The glob pattern is invalid.");
    const scope = options.path ? resolveReadScopeOrPath(options.path) : ".";
    const maxResults = Math.max(
      1,
      Math.min(2_000, Math.trunc(options.maxResults ?? 200)),
    );
    const payload = Buffer.from(
      JSON.stringify({
        ignored: IGNORED,
        maxResults,
        path: scope,
        pattern: cleanPattern,
      }),
      "utf8",
    );
    const result = await this.sandbox.run(
      id,
      `python3 -c ${sh(PYTHON_GLOB_SCRIPT)}`,
      { input: payload, maxOutputBytes: 128 * 1024 },
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Glob failed: ${result.output.trim().slice(0, 300)}`,
      );
    return result.output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  /**
   * Pattern search preferring `rg` (ripgrep) when available in the sandbox and
   * falling back seamlessly to `git grep --untracked` (or fast native search
   * in Direct-Folder mode).
   */
  async grep(
    id: string,
    query: string,
    options: GrepOptions = {},
  ): Promise<string> {
    const { path, ...rest } = options;
    return this.#scopedSearch(id, path, (scoped) =>
      this.#grepOnce(id, query, scoped ? { ...rest, path: scoped } : rest),
    );
  }

  /**
   * Runs a search, and when a path finds nothing because it does not exist,
   * says so instead of "No matches." so a model never concludes the code is
   * missing. A path naming the workspace itself searches the whole workspace.
   */
  async #scopedSearch(
    id: string,
    path: string | undefined,
    search: (path?: string) => Promise<string>,
  ): Promise<string> {
    const output = await search(path);
    if (!path || output !== "No matches.") return output;
    if (await this.#pathExists(id, path)) return output;
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    const named = path
      .trim()
      .replace(/^\.\/+/u, "")
      .replace(/\/+$/u, "");
    if (
      named === workspace.name ||
      (direct !== undefined && named === basename(direct.hostPath))
    )
      return search(undefined);
    return `No file or folder "${path.slice(0, 120)}" in this workspace, so nothing was searched. Paths are relative to the workspace root; leave path out to search everything.`;
  }

  async #pathExists(id: string, path: string): Promise<boolean> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) {
      try {
        const resolved = await resolveHostFilePath(direct.hostPath, path, {
          allowRoot: true,
        });
        await lstat(resolved.fullPath);
        return true;
      } catch {
        return false;
      }
    }
    let scope: string;
    try {
      scope = resolveReadScopeOrPath(path);
    } catch {
      return false;
    }
    const result = await this.sandbox.run(
      id,
      [
        SANDBOX_PATH_GUARD_SH,
        `teyrin_check_path read ${sh(scope)} || exit $?`,
        `[ -e ${sh(scope)} ] && echo present`,
      ].join("\n"),
      { maxOutputBytes: 1024 },
    );
    return result.output.trim() === "present";
  }

  async #grepOnce(
    id: string,
    query: string,
    options: GrepOptions,
  ): Promise<string> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) {
      return this.#wrapHost(() =>
        grepHostFiles(direct.hostPath, query, {
          ...options,
          hostGit: this.#hostGitLocal(),
          isGitRepo: direct.isGit,
          safeDirectories: direct.safeDirectories,
        }),
      );
    }
    if (!query || query.length > 500 || /[\0\r\n]/u.test(query))
      throw new CodeWorkspaceError("The search needs 1 to 500 characters.");
    const scope = options.path ? resolveReadScopeOrPath(options.path) : ".";
    const include = options.include?.trim();
    if (
      include !== undefined &&
      (!include || include.length > 200 || /[\0\r\n]/u.test(include))
    )
      throw new CodeWorkspaceError("The include glob is invalid.");
    const contextLines = Math.max(
      0,
      Math.min(10, Math.trunc(options.contextLines ?? 0)),
    );
    const maxMatches = Math.max(
      1,
      Math.min(500, Math.trunc(options.maxMatches ?? 200)),
    );
    const maxLines = maxMatches * (contextLines > 0 ? contextLines * 2 + 2 : 1);

    const rgArgs = [
      "rg",
      "--no-heading",
      "--line-number",
      "--color=never",
      "--max-count=50",
      "--glob",
      "!.git/**",
      "--glob",
      "!.git",
      ...(options.regex ? [] : ["--fixed-strings"]),
      options.caseSensitive ? "--case-sensitive" : "--ignore-case",
      ...(contextLines > 0 ? ["-C", String(contextLines)] : []),
      ...(include ? ["--glob", include] : []),
      "-e",
      query,
      "--",
      scope,
    ].map(sh);

    const gitGrepPathspecs: string[] = [];
    if (include) {
      const normalized = include.replace(/\\/gu, "/");
      if (scope === ".") {
        gitGrepPathspecs.push(`:(glob)${normalized}`);
        if (!normalized.includes("/"))
          gitGrepPathspecs.push(`:(glob)**/${normalized}`);
      } else {
        gitGrepPathspecs.push(`:(glob)${scope}/${normalized}`);
        if (!normalized.includes("/"))
          gitGrepPathspecs.push(`:(glob)${scope}/**/${normalized}`);
      }
    } else {
      gitGrepPathspecs.push(scope);
    }

    const gitGrepArgs = [
      "git",
      "grep",
      "--untracked",
      "-n",
      "-I",
      "--max-count=50",
      options.regex ? "-E" : "-F",
      ...(options.caseSensitive ? [] : ["-i"]),
      ...(contextLines > 0 ? ["-C", String(contextLines)] : []),
      "-e",
      query,
      "--",
      ...gitGrepPathspecs,
    ].map(sh);

    const script = [
      SANDBOX_PATH_GUARD_SH,
      `teyrin_check_path read ${sh(scope)} || exit $?`,
      `if command -v rg >/dev/null 2>&1; then`,
      `  ${rgArgs.join(" ")} 2>/dev/null | head -n ${maxLines}`,
      `else`,
      `  ${gitGrepArgs.join(" ")} 2>/dev/null | head -n ${maxLines}`,
      `fi`,
    ].join("\n");

    const result = await this.sandbox.run(id, script, {
      maxOutputBytes: 64 * 1024,
    });
    if (result.exitCode === 13)
      throw new CodeWorkspaceError(
        result.output.trim().slice(0, 300) ||
          `Refusing to search "${scope}" outside the workspace.`,
      );
    return result.output.trim() || "No matches.";
  }

  /** Writes a whole file. */
  async write(
    id: string,
    path: string,
    content: string,
    label: string,
    actor?: CheckpointActorV1,
    options?: { readonly createOnly?: boolean },
  ): Promise<string> {
    const workspace = this.get(id);
    const file = assertNotGitPath(assertRelativePath(path));
    const bytes = Buffer.from(content, "utf8");
    if (bytes.byteLength > MAX_FILE_BYTES)
      throw new CodeWorkspaceError("A file can be at most 1 MB.");
    const direct = this.#directHost(workspace);
    if (direct) {
      const preStepCommit = await this.#prepareDirectMutation(
        id,
        direct,
        label,
        [file],
      );
      const message = await this.#wrapHost(() =>
        writeHostFile(direct.hostPath, file, content, options?.createOnly),
      );
      this.#markHostDirty(id);
      await this.checkpoint(id, label, actor, {
        ...(preStepCommit ? { preStepCommit } : {}),
      });
      return message;
    }
    const result = await this.sandbox.run(
      id,
      [
        SANDBOX_PATH_GUARD_SH,
        `f=${sh(file)}`,
        `teyrin_check_path write "$f" || exit $?`,
        `mkdir -p -- "$(dirname -- "$f")" || exit 2`,
        `teyrin_check_path write "$f" || exit $?`,
        `if [ -d "$f" ]; then echo "Target is a directory: $f"; exit 2; fi`,
        `tmp="$(dirname -- "$f")/.teyrin-tmp-$$-$RANDOM"`,
        `trap 'rm -f -- "$tmp"' EXIT`,
        `cat > "$tmp" || exit 2`,
        `teyrin_check_path write "$f" || exit $?`,
        `if [ -d "$f" ] || [ -L "$f" ]; then echo "Refusing to overwrite directory or symlink: $f"; exit 2; fi`,
        ...(options?.createOnly
          ? [
              `if [ -e "$f" ] || ! ln -- "$tmp" "$f" 2>/dev/null; then echo "Could not create $f. If it already exists, use code.replace or send a unified patch."; exit 2; fi`,
              `rm -f -- "$tmp" || exit 2`,
            ]
          : [`mv -f -- "$tmp" "$f" || exit 2`]),
        `trap - EXIT`,
      ].join("\n"),
      {
        input: bytes,
      },
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `The file could not be written: ${result.output.slice(0, 300)}`,
      );
    await this.checkpoint(id, label, actor);
    return `Wrote ${file} (${bytes.byteLength} bytes).`;
  }

  /** Documents saved into folders this session, by workspace and path. */
  readonly #savedDocuments = new Map<
    string,
    { readonly owner: string; readonly sha256: string }
  >();

  /**
   * Saves a finished document into the workspace as an undoable change. A file
   * that is already there keeps its name and this one gets a number, unless it
   * is the version the same chat saved before and nobody has changed since.
   */
  async saveDocument(
    id: string,
    file: {
      readonly bytes: Uint8Array;
      readonly extension: string;
      /** The name to use when `path` is empty or a folder. */
      readonly fileName: string;
      readonly path?: string;
    },
    owner: string,
    actor?: CheckpointActorV1,
  ): Promise<{
    readonly path: string;
    readonly replaced: boolean;
    readonly wanted: string;
  }> {
    const workspace = this.get(id);
    const bytes = Buffer.from(file.bytes);
    if (bytes.byteLength > MAX_HOST_DOCUMENT_BYTES)
      throw new CodeWorkspaceError("That document is too large to save there.");
    const direct = this.#directHost(workspace);
    const given = (file.path ?? "").trim().replaceAll("\\", "/");
    const inFolder =
      given === "" ||
      given === "." ||
      given.endsWith("/") ||
      (direct !== undefined &&
        (await this.#wrapHost(() => hostEntryKind(direct.hostPath, given))) ===
          "folder");
    const folder = inFolder ? given.replace(/\/+$/u, "") : undefined;
    const wanted = assertNotGitPath(
      assertRelativePath(
        folder === undefined
          ? given
          : folder === "" || folder === "."
            ? file.fileName
            : `${folder}/${file.fileName}`,
      ),
    );
    const suffix = `.${file.extension}`;
    const stem = wanted.toLowerCase().endsWith(suffix)
      ? wanted.slice(0, -suffix.length)
      : wanted;
    for (let number = 1; number <= 99; number += 1) {
      const path = `${stem}${number === 1 ? "" : ` (${number})`}${suffix}`;
      const key = `${id}\0${path}`;
      const earlier = this.#savedDocuments.get(key);
      const ownSha256 = earlier?.owner === owner ? earlier.sha256 : undefined;
      // Someone else's file is never tracked, so undo can never touch it.
      if (
        direct &&
        ownSha256 === undefined &&
        (await this.#wrapHost(() => hostEntryKind(direct.hostPath, path)))
      )
        continue;
      const preStepCommit = direct
        ? await this.#prepareDirectMutation(id, direct, `Save ${path}`, [path])
        : undefined;
      const outcome = direct
        ? await this.#wrapHost(() =>
            placeHostDocument(direct.hostPath, path, bytes, ownSha256),
          )
        : await this.#placeSandboxDocument(id, path, bytes, ownSha256);
      if (outcome === "taken") continue;
      this.#savedDocuments.set(key, {
        owner,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      if (direct) this.#markHostDirty(id);
      await this.checkpoint(id, `Save ${path}`, actor, {
        ...(preStepCommit ? { preStepCommit } : {}),
      });
      return {
        path,
        replaced: outcome === "replaced",
        wanted: `${stem}${suffix}`,
      };
    }
    throw new CodeWorkspaceError(
      `There are already too many files named like ${stem}${suffix}. Give another name.`,
    );
  }

  /** The same rules as `placeHostDocument`, for a workspace in the sandbox. */
  async #placeSandboxDocument(
    id: string,
    path: string,
    bytes: Buffer,
    replaceSha256: string | undefined,
  ): Promise<"created" | "replaced" | "taken"> {
    const result = await this.sandbox.run(
      id,
      [
        SANDBOX_PATH_GUARD_SH,
        `f=${sh(path)}`,
        `teyrin_check_path write "$f" || exit $?`,
        `mkdir -p -- "$(dirname -- "$f")" || exit 2`,
        `teyrin_check_path write "$f" || exit $?`,
        `known=${sh(replaceSha256 ?? "")}`,
        `tmp="$(dirname -- "$f")/.teyrin-tmp-$$-$RANDOM"`,
        `trap 'rm -f -- "$tmp"' EXIT`,
        `cat > "$tmp" || exit 2`,
        `teyrin_check_path write "$f" || exit $?`,
        `if [ -e "$f" ] || [ -L "$f" ]; then`,
        `  [ -n "$known" ] && [ -f "$f" ] && [ ! -L "$f" ] || { echo TAKEN; exit 0; }`,
        `  now=$( (sha256sum -- "$f" 2>/dev/null || shasum -a 256 -- "$f") | cut -d' ' -f1 | tr -d '\\\\')`,
        `  [ "$now" = "$known" ] || { echo TAKEN; exit 0; }`,
        `  mv -f -- "$tmp" "$f" || exit 2`,
        `  said=REPLACED`,
        `else`,
        `  if ! ln -- "$tmp" "$f" 2>/dev/null; then`,
        `    [ -e "$f" ] || [ -L "$f" ] && { echo TAKEN; exit 0; }`,
        `    echo "cannot create $f"; exit 2`,
        `  fi`,
        `  rm -f -- "$tmp" || exit 2`,
        `  said=CREATED`,
        `fi`,
        `trap - EXIT`,
        `echo "$said"`,
      ].join("\n"),
      { input: bytes },
    );
    const said = result.output.trim().split("\n").at(-1);
    if (result.exitCode !== 0 || !said)
      throw new CodeWorkspaceError(
        `The document could not be saved: ${result.output.slice(0, 300)}`,
      );
    return said === "TAKEN"
      ? "taken"
      : said === "REPLACED"
        ? "replaced"
        : "created";
  }

  /**
   * Exact-string single or atomic multi-edit replacement via stdin JSON
   * payload (or direct atomic write in Direct-Folder mode). Fails atomically
   * if any edit misses or matches ambiguously without `replaceAll: true`.
   */
  async replace(
    id: string,
    path: string,
    edits: readonly CodeReplaceEditV1[],
    label: string,
    actor?: CheckpointActorV1,
  ): Promise<string> {
    const workspace = this.get(id);
    const file = assertNotGitPath(assertRelativePath(path));
    if (edits.length === 0 || edits.length > 100)
      throw new CodeWorkspaceError("Provide between 1 and 100 edits.");
    for (const [index, edit] of edits.entries()) {
      if (!edit.oldString)
        throw new CodeWorkspaceError(
          `Edit #${index + 1} needs a non-empty oldString.`,
        );
    }
    const direct = this.#directHost(workspace);
    if (direct) {
      const preStepCommit = await this.#prepareDirectMutation(
        id,
        direct,
        label,
        [file],
      );
      const message = await this.#wrapHost(() =>
        replaceHostFile(direct.hostPath, file, edits),
      );
      this.#markHostDirty(id);
      await this.checkpoint(id, label, actor, {
        ...(preStepCommit ? { preStepCommit } : {}),
      });
      return message;
    }
    const payload = Buffer.from(
      JSON.stringify({
        edits: edits.map((edit) => ({
          newString: edit.newString,
          oldString: edit.oldString,
          replaceAll: edit.replaceAll === true,
        })),
        maxBytes: MAX_FILE_BYTES,
        path: file,
      }),
      "utf8",
    );
    if (payload.byteLength > 2 * MAX_FILE_BYTES)
      throw new CodeWorkspaceError("Edit payload is too large.");
    // Pass PYTHON_REPLACE_SCRIPT over stdin alongside the JSON payload (NUL-separated)
    // so Windows CreateProcess never hits ENAMETOOLONG on the 32 KB command-line cap.
    const framedInput = Buffer.concat([
      Buffer.from(PYTHON_REPLACE_SCRIPT, "utf8"),
      Buffer.from([0]),
      payload,
    ]);
    const bootstrap =
      'import io,sys; raw=sys.stdin.buffer.read(); s,p=raw.split(b"\\0",1); sys.stdin=io.TextIOWrapper(io.BytesIO(p),encoding="utf-8"); exec(compile(s,"<replace>","exec"),{"__name__":"__main__"})';
    const result = await this.sandbox.run(id, `python3 -c ${sh(bootstrap)}`, {
      input: framedInput,
    });
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        result.output.trim().slice(0, 2_000) ||
          "The edit could not be applied.",
      );
    await this.checkpoint(id, label, actor);
    return result.output.trim() || `Updated ${file}.`;
  }

  /** Deletes a file or non-.git directory and takes a checkpoint. */
  async deletePath(
    id: string,
    path: string,
    label: string,
    actor?: CheckpointActorV1,
  ): Promise<string> {
    const workspace = this.get(id);
    const file = assertNotGitPath(assertRelativePath(path));
    const direct = this.#directHost(workspace);
    if (direct) {
      const preStepCommit = await this.#prepareDirectMutation(
        id,
        direct,
        label,
        [file],
      );
      const message = await this.#wrapHost(() =>
        deleteHostPath(direct.hostPath, file),
      );
      this.#markHostDirty(id, file);
      await this.checkpoint(id, label, actor, {
        ...(preStepCommit ? { preStepCommit } : {}),
      });
      return message;
    }
    const result = await this.sandbox.run(
      id,
      [
        SANDBOX_PATH_GUARD_SH,
        `f=${sh(file)}`,
        `teyrin_check_path write "$f" || exit $?`,
        `if [ ! -e "$f" ]; then echo "No such file or directory: $f"; exit 2; fi`,
        `if [ -d "$f" ]; then rm -rf -- "$f"; else rm -f -- "$f"; fi`,
      ].join("\n"),
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        result.output.trim().slice(0, 300) || `Could not delete ${file}.`,
      );
    await this.checkpoint(id, label, actor);
    return `Deleted ${file}.`;
  }

  /** Moves or renames a file or directory (using `git mv` when tracked). */
  async movePath(
    id: string,
    fromPath: string,
    toPath: string,
    label: string,
    actor?: CheckpointActorV1,
  ): Promise<string> {
    const workspace = this.get(id);
    const src = assertNotGitPath(assertRelativePath(fromPath));
    const dst = assertNotGitPath(assertRelativePath(toPath));
    if (src === dst)
      throw new CodeWorkspaceError(
        "Source and destination paths are identical.",
      );
    const direct = this.#directHost(workspace);
    if (direct) {
      const preStepCommit = await this.#prepareDirectMutation(
        id,
        direct,
        label,
        [src, dst],
      );
      const message = await this.#wrapHost(() =>
        moveHostPath(direct.hostPath, src, dst, {
          hostGit: this.#hostGitLocal(),
          isGitRepo: direct.isGit,
          safeDirectories: direct.safeDirectories,
        }),
      );
      this.#markHostDirty(id, src);
      await this.checkpoint(id, label, actor, {
        ...(preStepCommit ? { preStepCommit } : {}),
      });
      return message;
    }
    const result = await this.sandbox.run(
      id,
      [
        SANDBOX_PATH_GUARD_SH,
        `src=${sh(src)}`,
        `dst=${sh(dst)}`,
        `teyrin_check_path write "$src" || exit $?`,
        `teyrin_check_path write "$dst" || exit $?`,
        `if [ ! -e "$src" ]; then echo "No such file or directory: $src"; exit 2; fi`,
        `mkdir -p -- "$(dirname -- "$dst")"`,
        `teyrin_check_path write "$dst" || exit $?`,
        `if git ls-files --error-unmatch -- "$src" >/dev/null 2>&1; then`,
        `  git mv -- "$src" "$dst" 2>/dev/null || mv -- "$src" "$dst"`,
        `else`,
        `  mv -- "$src" "$dst"`,
        `fi`,
      ].join("\n"),
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        result.output.trim().slice(0, 300) ||
          `Could not move ${src} to ${dst}.`,
      );
    await this.checkpoint(id, label, actor);
    return `Moved ${src} to ${dst}.`;
  }

  /** Applies a unified diff; a patch that does not apply is reported, not forced. */
  async applyPatch(
    id: string,
    patch: string,
    label: string,
    actor?: CheckpointActorV1,
  ): Promise<string> {
    const workspace = this.get(id);
    const bytes = Buffer.from(
      patch.endsWith("\n") ? patch : `${patch}\n`,
      "utf8",
    );
    if (bytes.byteLength > 2 * MAX_FILE_BYTES)
      throw new CodeWorkspaceError("A patch can be at most 2 MB.");
    const direct = this.#directHost(workspace);
    if (direct) {
      const patchPaths = extractPatchTargetPaths(patch);
      const preStepCommit = await this.#prepareDirectMutation(
        id,
        direct,
        label,
        patchPaths,
      );
      if (!direct.isGit || !this.hostGit.applyPatchToHost) {
        try {
          const applied = await applyUnifiedPatchToDirectory(
            direct.hostPath,
            patch,
          );
          this.#markHostDirty(id);
          await this.checkpoint(id, label, actor, {
            ...(preStepCommit ? { preStepCommit } : {}),
          });
          return applied.summary;
        } catch (error) {
          const detail =
            error instanceof Error
              ? error.message.slice(-1_500)
              : String(error);
          throw new CodeWorkspaceError(
            `The patch did not apply, so nothing changed:\n${detail}\nRead the file again and send a patch against its current text.`,
          );
        }
      }
      let message: string;
      try {
        message = await this.hostGit.applyPatchToHost(direct.hostPath, bytes, {
          safeDirectories: direct.safeDirectories,
        });
      } catch (error) {
        const detail =
          error instanceof Error ? error.message.slice(-1_500) : String(error);
        throw new CodeWorkspaceError(
          `The patch did not apply, so nothing changed:\n${detail}\nRead the file again and send a patch against its current text.`,
        );
      }
      this.#markHostDirty(id);
      await this.checkpoint(id, label, actor, {
        ...(preStepCommit ? { preStepCommit } : {}),
      });
      return message || "Patch applied.";
    }
    const result = await this.sandbox.run(
      id,
      `git apply --whitespace=nowarn --recount --verbose - 2>&1`,
      { input: bytes },
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `The patch did not apply, so nothing changed:\n${result.output.trim().slice(-1_500)}\nRead the file again and send a patch against its current text.`,
      );
    await this.checkpoint(id, label, actor);
    return result.output.trim() || "Patch applied.";
  }

  /**
   * Runs a shell command in the isolated sandbox (WSL on Windows, Lima on
   * macOS). For Direct-Folder and in-place Worktree workspaces, working files
   * are lazily synced in (excluding `.git`) right before execution. When the
   * owner switched the folder to "Run on this computer" (Security Rule 4), the
   * command runs on the host in that folder instead, after code-tools has
   * shown it for approval.
   */
  async run(
    id: string,
    command: string,
    timeoutMs: number,
    options: {
      readonly actor?: CheckpointActorV1;
      readonly explicitTimeout?: boolean;
      readonly explicitTimeoutMs?: number;
      readonly idleTimeoutMs?: number;
      readonly network?: boolean;
      readonly onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
      /** Only used when the command runs on this computer. */
      readonly onTimeLimit?: HostRunOptionsV1["onTimeLimit"];
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<SandboxResultV1> {
    const workspace = this.get(id);
    if (!command.trim() || command.length > 8_000)
      throw new CodeWorkspaceError("The command needs 1 to 8000 characters.");
    const direct = this.#directHost(workspace);
    if (direct && workspace.execution !== "sandbox") {
      // The owner switched this folder to run on this computer; code-tools
      // has already shown this exact command for approval.
      return this.hostCommandRunner.run(direct.hostPath, command, {
        ...(options.explicitTimeout !== undefined
          ? { explicitTimeout: options.explicitTimeout }
          : {}),
        ...(options.explicitTimeoutMs !== undefined
          ? { explicitTimeoutMs: options.explicitTimeoutMs }
          : {}),
        ...(options.idleTimeoutMs !== undefined
          ? { idleTimeoutMs: options.idleTimeoutMs }
          : {}),
        maxOutputBytes: 64 * 1024,
        ...(options.onOutput ? { onOutput: options.onOutput } : {}),
        ...(options.onTimeLimit ? { onTimeLimit: options.onTimeLimit } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs,
      });
    }
    if (direct) {
      await this.ensureSandboxSynced(id);
    }
    const runOnce = () =>
      this.sandbox.run(id, `set -o pipefail\n${command}\n`, {
        maxOutputBytes: 64 * 1024,
        ...(options.network ? { network: true } : {}),
        ...(options.onOutput ? { onOutput: options.onOutput } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs,
      });
    let result = await runOnce();
    if (
      isMissingToolchainFailure(result) &&
      !options.signal?.aborted &&
      (await this.#installMissingToolchainsOnce(options.onOutput))
    ) {
      result = await runOnce();
    }
    if (!direct) {
      await this.checkpoint(
        id,
        `After: ${command.trim().split("\n")[0]!.slice(0, 80)}`,
        options.actor,
      );
    }
    return result;
  }

  /**
   * A fresh sandbox has no Node.js, pnpm, uv or pytest. The first command that
   * fails because one is missing installs the recommended set once (from the
   * official sources, checksum-checked, inside the sandbox only) and is then
   * run again, so a task does not stop at "npm: command not found".
   */
  #installMissingToolchainsOnce(
    onOutput?: (chunk: string, stream: "stdout" | "stderr") => void,
  ): Promise<boolean> {
    if (!this.sandbox.runSystem) return Promise.resolve(false);
    this.#toolchainAutoInstall ??= (async () => {
      onOutput?.(
        "[teyrin] Installing missing developer tools in the sandbox (first run only)…\n",
        "stderr",
      );
      try {
        const provisioned = await provisionToolchains(this.sandbox);
        return provisioned.installed.length > 0;
      } catch {
        return false;
      }
    })();
    return this.#toolchainAutoInstall;
  }

  /** The project's test command, guessed from its files when not given. */
  async testCommand(id: string): Promise<string | undefined> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) {
      return detectHostTestCommand(direct.hostPath);
    }
    const result = await this.sandbox.run(
      id,
      [
        `if [ -f package.json ] && grep -q '"test"' package.json; then`,
        `  if [ -f pnpm-lock.yaml ]; then echo "pnpm test"`,
        `  elif [ -f yarn.lock ]; then echo "yarn test"`,
        `  elif [ -f bun.lockb ] || [ -f bun.lock ]; then echo "bun test"`,
        `  else echo "npm test --silent"; fi`,
        `elif [ -f Cargo.toml ]; then echo "cargo test"`,
        `elif [ -f go.mod ]; then echo "go test ./..."`,
        `elif ls pytest.ini pyproject.toml setup.cfg tox.ini conftest.py 2>/dev/null | grep -q . && python3 -c 'import pytest' 2>/dev/null; then echo "python3 -m pytest -q"`,
        `elif ls *.py >/dev/null 2>&1 || [ -d tests ] || [ -d test ]; then echo "python3 -m unittest discover -v"`,
        `elif [ -f Makefile ] && grep -q '^test:' Makefile; then echo "make test"; fi`,
      ].join("\n"),
    );
    return result.output.trim() || undefined;
  }

  /** A single Git snapshot for scorecard matching. Never touch sandbox-only roots. */
  async cleanHostRevision(id: string): Promise<string | undefined> {
    const direct = this.#directHost(this.get(id));
    if (!direct?.isGit || this.executionTarget(id) !== "host") return undefined;
    const git = this.#hostGitLocal();
    const result = await git.runLocalGit?.(
      direct.hostPath,
      [
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ],
      { safeDirectories: direct.safeDirectories, timeoutMs: 2000 },
    );
    if (!result || result.exitCode !== 0 || result.truncated) return undefined;
    const lines = result.output.trimEnd().split(/\r?\n/u);
    if (lines.some((line) => !line.startsWith("# branch."))) return undefined;
    return /^# branch\.oid ([a-f0-9]{40}|[a-f0-9]{64})$/u.exec(
      lines[0] ?? "",
    )?.[1];
  }

  async status(id: string): Promise<string> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        return this.#nonGitTracker(id, direct.hostPath).status();
      }
      return this.#wrapHost(() =>
        hostGitStatus(
          direct.hostPath,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
    }
    return (
      await this.sandbox.run(id, "git status --short --branch 2>&1")
    ).output.trim();
  }

  /**
   * Resolves the comparison base for diff / revert operations.
   * For Direct-Folder and in-place Worktree git repos without an explicit
   * checkpoint override, compares against the repository's live HEAD commit
   * (`"HEAD"`) so the Code Diff panel always reflects uncommitted changes
   * relative to the current HEAD (even after new commits are made).
   */
  #diffBaseCommit(workspace: CodeWorkspaceV1, fromCheckpoint?: string): string {
    if (fromCheckpoint) return assertCommit(fromCheckpoint);
    const direct = this.#directHost(workspace);
    if (direct && direct.isGit) {
      return "HEAD";
    }
    return workspace.baseCommit;
  }

  /** The whole change since the workspace was opened, new files included. */
  async diff(id: string, fromCheckpoint?: string): Promise<string> {
    const workspace = this.get(id);
    const base = this.#diffBaseCommit(workspace, fromCheckpoint);
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        return this.#nonGitTracker(id, direct.hostPath).diff(base);
      }
      return this.#wrapHost(() =>
        hostGitDiff(
          direct.hostPath,
          base,
          this.#hostGitLocal(),
          direct.safeDirectories,
          { maxOutputBytes: 256 * 1024, stat: true },
        ),
      );
    }
    const result = await this.sandbox.run(
      id,
      [
        `if [ "$(git rev-parse HEAD 2>/dev/null || true)" = "${base}" ] && [ -z "$(git status --porcelain --ignore-submodules=dirty 2>/dev/null)" ]; then`,
        `  exit 0`,
        `fi`,
        "export GIT_INDEX_FILE=.git/teyrin-diff-index",
        "trap 'rm -f \"$GIT_INDEX_FILE\"' EXIT",
        'rm -f "$GIT_INDEX_FILE"',
        "git read-tree HEAD && git add -A >/dev/null 2>&1",
        `git diff --cached --stat ${base} && echo && git diff --cached ${base}`,
      ].join("\n"),
      { maxOutputBytes: 256 * 1024 },
    );
    return result.output;
  }

  /** Structured unified diff (without `--stat` clutter) for hunk-level UI and revert. */
  async parsedDiff(
    id: string,
    fromCheckpoint?: string,
  ): Promise<ParsedDiffFileV1[]> {
    const workspace = this.get(id);
    const base = this.#diffBaseCommit(workspace, fromCheckpoint);
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        return this.#nonGitTracker(id, direct.hostPath).parsedDiff(base);
      }
      return this.#wrapHost(() =>
        hostGitParsedDiff(
          direct.hostPath,
          base,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
    }
    const result = await this.sandbox.run(
      id,
      [
        `if [ "$(git rev-parse HEAD 2>/dev/null || true)" = "${base}" ] && [ -z "$(git status --porcelain --ignore-submodules=dirty 2>/dev/null)" ]; then`,
        `  exit 0`,
        `fi`,
        "export GIT_INDEX_FILE=.git/teyrin-diff-index",
        "trap 'rm -f \"$GIT_INDEX_FILE\"' EXIT",
        'rm -f "$GIT_INDEX_FILE"',
        "git read-tree HEAD && git add -A >/dev/null 2>&1",
        `git diff --cached ${base}`,
      ].join("\n"),
      { maxOutputBytes: 512 * 1024 },
    );
    return parseUnifiedDiff(result.output);
  }

  /** Reverts a single file back to `workspace.baseCommit` and takes a checkpoint. */
  async revertFile(
    id: string,
    filePath: string,
    actor?: CheckpointActorV1,
  ): Promise<string> {
    const workspace = this.get(id);
    const file = assertNotGitPath(assertRelativePath(filePath));
    const direct = this.#directHost(workspace);
    if (direct) {
      const preStepCommit = await this.#prepareDirectMutation(
        id,
        direct,
        `Reverted ${file}`,
        [file],
      );
      const diffBase = this.#diffBaseCommit(workspace);
      const message = direct.isGit
        ? await this.#wrapHost(() =>
            hostGitRevertFile(
              direct.hostPath,
              file,
              diffBase,
              this.#hostGitLocal(),
              direct.safeDirectories,
            ),
          )
        : await this.#wrapHost(() =>
            this.#nonGitTracker(id, direct.hostPath).revertFile(file),
          );
      this.#markHostDirty(id);
      await this.checkpoint(id, `Reverted ${file}`, actor, {
        ...(preStepCommit ? { preStepCommit } : {}),
      });
      return message;
    }
    const diffFiles = await this.parsedDiff(id);
    const matched = diffFiles.find(
      (item) =>
        item.displayPath === file ||
        item.newPath === file ||
        item.oldPath === file,
    );
    const isRenamed =
      matched !== undefined &&
      matched.oldPath !== "/dev/null" &&
      matched.newPath !== "/dev/null" &&
      (matched.status === "renamed" || matched.oldPath !== matched.newPath);

    let script: string;
    if (isRenamed) {
      const oldFile = assertNotGitPath(assertRelativePath(matched.oldPath));
      const newFile = assertNotGitPath(assertRelativePath(matched.newPath));
      script = [
        "set -euo pipefail",
        `old_f=${sh(oldFile)}`,
        `new_f=${sh(newFile)}`,
        `git rm -rf --cached --ignore-unmatch -q -- "$new_f" >/dev/null 2>&1 || true`,
        `rm -rf -- "$new_f"`,
        `if git cat-file -e ${workspace.baseCommit}:"$old_f" 2>/dev/null; then`,
        `  mkdir -p -- "$(dirname -- "$old_f")"`,
        `  git checkout ${workspace.baseCommit} -- "$old_f"`,
        `fi`,
        `find . -depth -mindepth 1 -not -path './.git' -not -path './.git/*' -type d -empty -delete`,
      ].join("\n");
    } else {
      const target =
        matched &&
        matched.status === "deleted" &&
        matched.oldPath !== "/dev/null"
          ? assertNotGitPath(assertRelativePath(matched.oldPath))
          : file;
      script = [
        "set -euo pipefail",
        `f=${sh(target)}`,
        `if git cat-file -e ${workspace.baseCommit}:"$f" 2>/dev/null; then`,
        `  mkdir -p -- "$(dirname -- "$f")"`,
        `  git checkout ${workspace.baseCommit} -- "$f"`,
        `else`,
        `  git rm -rf --cached --ignore-unmatch -q -- "$f" >/dev/null 2>&1 || true`,
        `  rm -rf -- "$f"`,
        `  find . -depth -mindepth 1 -not -path './.git' -not -path './.git/*' -type d -empty -delete`,
        `fi`,
      ].join("\n");
    }

    const result = await this.sandbox.run(id, script);
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Could not revert ${file}: ${result.output.trim().slice(0, 300)}`,
      );
    await this.checkpoint(id, `Reverted ${file}`, actor);
    return `Reverted ${file}.`;
  }

  /**
   * Reverts a single hunk of `filePath` via a generated single-hunk reverse
   * patch applied with `git apply -R --recount -`, then takes a checkpoint.
   * Detects CRLF working-tree files so Windows line endings reverse cleanly.
   */
  async revertHunk(
    id: string,
    filePath: string,
    hunkIndex: number,
    actor?: CheckpointActorV1,
  ): Promise<string> {
    const workspace = this.get(id);
    const file = assertNotGitPath(assertRelativePath(filePath));
    if (!Number.isSafeInteger(hunkIndex) || hunkIndex < 0)
      throw new CodeWorkspaceError("Hunk index is invalid.");
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        throw new CodeWorkspaceError(
          "Hunk-level revert requires a git repository; use revertFile or Undo instead.",
        );
      }
      const preStepCommit = await this.#prepareDirectMutation(
        id,
        direct,
        `Reverted hunk in ${file}`,
        [file],
      );
      const diffBase = this.#diffBaseCommit(workspace);
      const message = await this.#wrapHost(() =>
        hostGitRevertHunk(
          direct.hostPath,
          file,
          hunkIndex,
          diffBase,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
      this.#markHostDirty(id);
      await this.checkpoint(id, `Reverted hunk in ${file}`, actor, {
        ...(preStepCommit ? { preStepCommit } : {}),
      });
      return message;
    }
    const files = await this.parsedDiff(id);
    const entry = files.find(
      (item) =>
        item.displayPath === file ||
        item.newPath === file ||
        item.oldPath === file,
    );
    if (!entry) throw new CodeWorkspaceError(`No changes found for ${file}.`);

    const usesCrlf = await this.#detectFileCrlf(
      id,
      entry.newPath,
      workspace.baseCommit,
      entry.oldPath,
    );

    let patch: string;
    try {
      patch = buildSingleHunkPatch(entry, hunkIndex, { crlf: usesCrlf });
    } catch (error) {
      throw new CodeWorkspaceError(
        error instanceof Error ? error.message : "Could not build hunk patch.",
      );
    }

    let result = await this.sandbox.run(
      id,
      "git apply -R --whitespace=nowarn --recount --verbose - 2>&1",
      { input: Buffer.from(patch, "utf8") },
    );
    if (result.exitCode !== 0 && !usesCrlf) {
      const crlfPatch = convertPatchBodyToCrlf(patch);
      if (crlfPatch !== patch) {
        const retry = await this.sandbox.run(
          id,
          "git apply -R --whitespace=nowarn --recount --verbose - 2>&1",
          { input: Buffer.from(crlfPatch, "utf8") },
        );
        if (retry.exitCode === 0) result = retry;
      }
    }
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Could not revert hunk in ${file}: ${result.output.trim().slice(-600)}`,
      );
    await this.checkpoint(id, `Reverted hunk in ${file}`, actor);
    return `Reverted hunk ${hunkIndex + 1} in ${file}.`;
  }

  /**
   * Previews exporting the workspace's changes back to its granted host folder
   * or worktree (or an explicitly user-chosen target folder).
   */
  async previewExportToHost(
    id: string,
    targetHostPath?: string,
  ): Promise<ExportPreviewV1> {
    const workspace = this.get(id);
    const targetPath = resolveHostExportTarget(workspace, targetHostPath);
    const direct = this.#directHost(workspace);
    if (direct && isDefaultExportTarget(workspace, targetPath)) {
      return {
        cleanApply: true,
        files: [],
        patch: "",
        summary:
          "This workspace edits the granted folder directly in place — no separate export is needed.",
        targetPath,
      };
    }
    const exportBase = workspace.lastExportedCommit ?? workspace.baseCommit;
    const patch = await this.#exportPatch(id, exportBase);
    const parsed = parseUnifiedDiff(patch);
    const files = parsed.map((entry) => ({
      path: entry.displayPath,
      status: entry.status,
    }));
    if (!patch.trim() || files.length === 0) {
      return {
        cleanApply: true,
        files: [],
        patch: "",
        summary: "No changes to export.",
        targetPath,
      };
    }
    const isGit = (await this.hostGit.isGitRepository?.(targetPath)) ?? false;
    let cleanApply = true;
    if (isGit && this.hostGit.applyPatchToHost) {
      try {
        await this.hostGit.applyPatchToHost(
          targetPath,
          Buffer.from(patch, "utf8"),
          { checkOnly: true },
        );
      } catch {
        cleanApply = false;
      }
    } else {
      for (const entry of parsed) {
        if (entry.oldPath !== "/dev/null")
          assertNotGitPath(assertRelativePath(entry.oldPath));
        if (entry.newPath !== "/dev/null")
          assertNotGitPath(assertRelativePath(entry.newPath));
      }
    }
    const summary = cleanApply
      ? `${files.length} changed file(s) ready to apply to ${targetPath}.`
      : `${files.length} changed file(s) have conflicts when applying to ${targetPath}.`;
    return { cleanApply, files, patch, summary, targetPath };
  }

  /**
   * Applies the workspace's changes since the last export (or `baseCommit`) to
   * the granted host worktree/repo (via `git apply`) or non-git host folder
   * (strictly validated relative file writes & deletes with symlink defenses).
   */
  async exportToHost(
    id: string,
    targetHostPath?: string,
    options: {
      readonly expectedPatch?: string;
      readonly expectedPatchSha256?: string;
    } = {},
  ): Promise<ExportResultV1> {
    const workspace = this.get(id);
    const targetPath = resolveHostExportTarget(workspace, targetHostPath);
    const direct = this.#directHost(workspace);
    if (direct && isDefaultExportTarget(workspace, targetPath)) {
      return {
        appliedFiles: 0,
        summary:
          "This workspace edits the granted folder directly in place — no separate export is needed.",
        targetPath,
      };
    }
    const exportBase = workspace.lastExportedCommit ?? workspace.baseCommit;
    const livePatch = await this.#exportPatch(id, exportBase);
    if (options.expectedPatchSha256 !== undefined) {
      const actualSha256 = sha256Hex(livePatch);
      if (actualSha256 !== options.expectedPatchSha256) {
        throw new CodeWorkspaceError(
          "Workspace changes drifted after export was approved (snapshot hash mismatch). Preview and approve the updated export again.",
        );
      }
    }
    const patch = options.expectedPatch ?? livePatch;
    const parsed = parseUnifiedDiff(patch);
    if (!patch.trim() || parsed.length === 0) {
      return {
        appliedFiles: 0,
        summary: "No changes to export.",
        targetPath,
      };
    }

    const isDefaultTarget = isDefaultExportTarget(workspace, targetPath);
    const recordExportWatermark = async () => {
      if (!isDefaultTarget) return;
      const cp = await this.checkpoint(id, "Exported to host");
      const refreshed = this.get(id);
      const exportedCommit = cp?.commit ?? refreshed.checkpoints.at(-1)?.commit;
      if (exportedCommit && /^[a-f0-9]{40}$/u.test(exportedCommit)) {
        this.#update(id, {
          ...refreshed,
          lastExportedCommit: exportedCommit,
        });
      }
    };

    const isGit = (await this.hostGit.isGitRepository?.(targetPath)) ?? false;
    if (isGit && this.hostGit.applyPatchToHost) {
      await this.hostGit.applyPatchToHost(
        targetPath,
        Buffer.from(patch, "utf8"),
      );
      await recordExportWatermark();
      return {
        appliedFiles: parsed.length,
        summary: `Applied ${parsed.length} file(s) to ${targetPath}.`,
        targetPath,
      };
    }

    // Non-git host folder: validate every path, reject symlinks in WSL and on
    // the Windows host, write/delete strictly inside targetPath, and prune empty dirs.
    const resolvedRoot = resolve(targetPath);
    await mkdir(resolvedRoot, { recursive: true });
    const realRoot = await realpath(resolvedRoot);
    for (const entry of parsed) {
      if (entry.status === "deleted") {
        const rel = assertNotGitPath(assertRelativePath(entry.oldPath));
        const dest = await assertHostTargetContained(
          resolvedRoot,
          realRoot,
          rel,
        );
        await rm(dest, { force: true });
        await pruneEmptyHostDirs(resolvedRoot, dest);
        continue;
      }
      if (entry.status === "renamed" && entry.oldPath !== entry.newPath) {
        const oldRel = assertNotGitPath(assertRelativePath(entry.oldPath));
        const oldDest = await assertHostTargetContained(
          resolvedRoot,
          realRoot,
          oldRel,
        );
        await rm(oldDest, { force: true });
        await pruneEmptyHostDirs(resolvedRoot, oldDest);
      }
      const newRel = assertNotGitPath(assertRelativePath(entry.newPath));
      const newDest = await assertHostTargetContained(
        resolvedRoot,
        realRoot,
        newRel,
      );
      const raw = await this.sandbox.run(
        id,
        [
          `f=${sh(newRel)}`,
          `if [ -L "$f" ]; then echo "SYMLINK_FORBIDDEN" >&2; exit 42; fi`,
          `cur="$f"`,
          `while [ "$cur" != "." ] && [ "$cur" != "/" ]; do`,
          `  if [ -L "$cur" ]; then echo "SYMLINK_FORBIDDEN" >&2; exit 42; fi`,
          `  cur=$(dirname -- "$cur")`,
          `done`,
          `[ -f "$f" ] || { echo "NOT_A_REGULAR_FILE" >&2; exit 43; }`,
          `base64 -w0 -- "$f"`,
        ].join("\n"),
        {
          maxOutputBytes: 4 * MAX_FILE_BYTES,
        },
      );
      if (raw.exitCode === 42 || raw.output.includes("SYMLINK_FORBIDDEN"))
        throw new CodeWorkspaceError(
          `Refusing to export symlink "${newRel}" from sandbox.`,
        );
      if (raw.exitCode !== 0 || raw.truncated)
        throw new CodeWorkspaceError(
          `Could not export ${newRel}: ${raw.output.trim().slice(0, 300)}`,
        );
      await mkdir(dirname(newDest), { recursive: true });
      await assertHostTargetContained(resolvedRoot, realRoot, newRel);
      await writeFile(newDest, Buffer.from(raw.output.trim(), "base64"));
    }
    await recordExportWatermark();
    return {
      appliedFiles: parsed.length,
      summary: `Exported ${parsed.length} file(s) to ${resolvedRoot}.`,
      targetPath: resolvedRoot,
    };
  }

  /**
   * Merges the local branch `source` into the checked-out branch (or into
   * `into`, switching to it first). Works for Direct-Folder and in-place
   * Worktree workspaces (hardened host git) and for Sandbox-copy workspaces
   * (git inside WSL). A conflict aborts the merge by default and reports the
   * conflicted files; a clean merge is recorded as a checkpoint.
   */
  async merge(
    id: string,
    options: CodeMergeOptionsV1,
  ): Promise<CodeMergeResultV1> {
    const workspace = this.get(id);
    const source = assertBranch(options.source);
    const into = options.into ? assertBranch(options.into) : undefined;
    const mode = options.mode ?? "no-ff";
    if (mode !== "ff-only" && mode !== "no-ff" && mode !== "squash")
      throw new CodeWorkspaceError(
        "Merge mode must be ff-only, no-ff or squash.",
      );
    const message = options.message?.trim();
    if (message !== undefined && (!message || message.length > 2_000))
      throw new CodeWorkspaceError(
        "The merge message needs 1 to 2000 characters.",
      );
    const abortOnConflict = options.abortOnConflict !== false;
    const direct = this.#directHost(workspace);
    if (direct && !direct.isGit)
      throw new CodeWorkspaceError("This folder is not a git repository.");
    // The branch that receives the merge must be one this workspace may change.
    const current = (await this.branches(id)).current;
    const target = into ?? current;
    if (!target)
      throw new CodeWorkspaceError(
        "Switch to a branch before merging (HEAD is detached).",
      );
    assertWorkspaceScope(workspace, { branch: assertBranch(target) });
    if (into && into !== current) {
      await this.checkout(id, into);
    }
    const label = `Merge ${source} into ${target}`.slice(0, 200);

    let result: CodeMergeResultV1;
    if (direct) {
      const merged = await this.#wrapHost(() =>
        hostGitMerge(
          direct.hostPath,
          source,
          this.#hostGitLocal(),
          direct.safeDirectories,
          {
            abortOnConflict,
            mode,
            ...(message ? { message } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          },
        ),
      );
      result = {
        ...merged,
        source,
        target,
      };
      this.#markHostDirty(id);
    } else {
      result = await this.#sandboxMerge(
        id,
        source,
        target,
        mode,
        message,
        abortOnConflict,
        options.signal,
      );
    }
    if (result.merged || (result.conflictedFiles && !abortOnConflict)) {
      await this.checkpoint(id, label, options.actor);
    }
    return result;
  }

  async #sandboxMerge(
    id: string,
    source: string,
    target: string,
    mode: CodeMergeModeV1,
    message: string | undefined,
    abortOnConflict: boolean,
    signal: AbortSignal | undefined,
  ): Promise<CodeMergeResultV1> {
    const text =
      message ??
      (mode === "squash"
        ? `Squash merge branch '${source}' into ${target}`
        : `Merge branch '${source}' into ${target}`);
    const encoded = Buffer.from(text, "utf8").toString("base64");
    const mergeCommand =
      mode === "ff-only"
        ? `git merge --ff-only --no-edit "refs/heads/$src" 2>&1`
        : mode === "squash"
          ? `git merge --squash --no-edit "refs/heads/$src" 2>&1`
          : `git merge --no-ff -m "$msg" "refs/heads/$src" 2>&1`;
    const abortCommand =
      mode === "squash" ? "git reset --merge" : "git merge --abort";
    const result = await this.sandbox.run(
      id,
      [
        `src=${sh(source)}`,
        `msg=$(printf %s ${sh(encoded)} | base64 -d)`,
        // Merge commits need an identity even when none is configured.
        `git config user.email >/dev/null 2>&1 || { export GIT_AUTHOR_NAME=Teyrin GIT_AUTHOR_EMAIL=teyrin@localhost GIT_COMMITTER_NAME=Teyrin GIT_COMMITTER_EMAIL=teyrin@localhost; }`,
        `cur=$(git symbolic-ref --short -q HEAD) || { echo "TEYRIN_ERR:Switch to a branch before merging (HEAD is detached)."; exit 10; }`,
        `[ "$cur" != "$src" ] || { echo "TEYRIN_ERR:Cannot merge $src into itself; switch to the branch that should receive it."; exit 10; }`,
        `git rev-parse --verify -q "refs/heads/$src" >/dev/null || { echo "TEYRIN_ERR:There is no local branch $src to merge."; exit 10; }`,
        `if git rev-parse --verify -q MERGE_HEAD >/dev/null; then echo "TEYRIN_ERR:A merge is already in progress; finish or abort it first."; exit 10; fi`,
        `[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "TEYRIN_ERR:There are uncommitted changes. Commit them before merging so nothing is lost."; exit 10; }`,
        `before=$(git rev-parse HEAD)`,
        `out=$(${mergeCommand}); rc=$?`,
        `if [ $rc -ne 0 ]; then`,
        `  files=$(git diff --name-only --diff-filter=U)`,
        `  if [ -n "$files" ]; then`,
        `    printf '%s\\n' "$files" | head -n 200 | while IFS= read -r f; do echo "TEYRIN_CONFLICT:$f"; done`,
        ...(abortOnConflict
          ? [
              `    ${abortCommand} >/dev/null 2>&1 || { echo "TEYRIN_ERR:The conflicted merge could not be aborted."; exit 11; }`,
              `    echo "TEYRIN_ABORTED"`,
            ]
          : []),
        `    exit 20`,
        `  fi`,
        `  echo "TEYRIN_FAIL:$(printf %s "$out" | head -c 500 | tr '\\n' ' ')"; exit 21`,
        `fi`,
        ...(mode === "squash"
          ? [
              `if ! git diff --cached --quiet; then git commit -q -m "$msg" >/dev/null 2>&1 || { echo "TEYRIN_ERR:The squashed changes are staged but could not be committed."; exit 12; }; fi`,
            ]
          : []),
        `echo "TEYRIN_BEFORE:$before"`,
        `echo "TEYRIN_HEAD:$(git rev-parse HEAD)"`,
      ].join("\n"),
      {
        maxOutputBytes: 32 * 1024,
        timeoutMs: 120_000,
        ...(signal ? { signal } : {}),
      },
    );
    const lines = result.output.split(/\r?\n/u);
    const marker = (prefix: string) =>
      lines
        .filter((line) => line.startsWith(prefix))
        .map((line) => line.slice(prefix.length).trim());
    const errors = marker("TEYRIN_ERR:");
    if (errors.length > 0) throw new CodeWorkspaceError(errors[0]!);
    const conflictedFiles = marker("TEYRIN_CONFLICT:").filter(Boolean);
    if (result.exitCode === 20 && conflictedFiles.length > 0) {
      return {
        conflictedFiles,
        merged: false,
        source,
        summary: abortOnConflict
          ? `Merging ${source} into ${target} conflicts in ${conflictedFiles.length} file(s): ${conflictedFiles.join(", ")}. The merge was aborted and nothing changed.`
          : `Merging ${source} into ${target} conflicts in ${conflictedFiles.length} file(s): ${conflictedFiles.join(", ")}. Resolve them, then commit to finish the merge.`,
        target,
      };
    }
    if (result.exitCode === 21) {
      const reason = marker("TEYRIN_FAIL:")[0] ?? "";
      return {
        merged: false,
        source,
        summary:
          mode === "ff-only"
            ? `${source} cannot be fast-forwarded into ${target}${reason ? `: ${reason}` : "."}`
            : `The merge did not complete${reason ? `: ${reason}` : "."}`,
        target,
      };
    }
    const headSha = marker("TEYRIN_HEAD:")[0];
    const before = marker("TEYRIN_BEFORE:")[0];
    if (result.exitCode !== 0 || !headSha || !/^[a-f0-9]{40}$/u.test(headSha))
      throw new CodeWorkspaceError(
        `The merge failed: ${result.output.trim().slice(0, 300) || "no output"}`,
      );
    return {
      headSha,
      merged: true,
      source,
      summary:
        headSha === before
          ? `${target} already contains ${source}; nothing to merge.`
          : `Merged ${source} into ${target} (${mode}) at ${headSha.slice(0, 8)}.`,
      target,
    };
  }

  /**
   * Copies build output (for example `dist`, `release`, an installer or an
   * APK) produced by `code.run` in the WSL sandbox back into the workspace's
   * granted host folder. Paths must be relative and inside the workspace;
   * `.git`, traversal, symlinks and special files are refused, and the copy is
   * bounded in size and file count. With `dryRun` it only measures.
   */
  async exportArtifacts(
    id: string,
    relativePaths: readonly string[],
    options: {
      readonly dryRun?: boolean;
      /** The listing the person approved; a different one aborts the copy. */
      readonly expectedInventory?: {
        readonly bytes: number;
        readonly files: number;
      };
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ExportArtifactsResultV1> {
    const workspace = this.get(id);
    const targetPath = resolveHostExportTarget(workspace);
    const paths = normalizeArtifactPaths(relativePaths);
    const inventory = await this.#inventoryArtifacts(id, paths, options.signal);
    const totalBytes = inventory.reduce((sum, file) => sum + file.size, 0);
    if (
      options.expectedInventory &&
      (options.expectedInventory.files !== inventory.length ||
        options.expectedInventory.bytes !== totalBytes)
    )
      throw new CodeWorkspaceError(
        "The build output changed after the export was approved. Review and approve the export again.",
      );
    const summaryOf = (verb: "Exported" | "Would export") =>
      `${verb} ${inventory.length} file(s) (${formatArtifactBytes(totalBytes)}) from ${paths.join(", ")} to ${targetPath}.`;
    if (options.dryRun) {
      return {
        bytes: totalBytes,
        files: inventory.length,
        paths,
        summary: summaryOf("Would export"),
        targetPath,
      };
    }
    const resolvedRoot = resolve(targetPath);
    await mkdir(resolvedRoot, { recursive: true });
    const realRoot = await realpath(resolvedRoot);
    for (const file of inventory) {
      if (options.signal?.aborted)
        throw new CodeWorkspaceError("The artifact export was cancelled.");
      const dest = await assertHostTargetContained(
        resolvedRoot,
        realRoot,
        file.path,
      );
      const existing = await lstat(dest).catch(() => undefined);
      if (existing && !existing.isFile())
        throw new CodeWorkspaceError(
          `Refusing to replace a non-file at "${file.path}" in the host folder.`,
        );
      await mkdir(dirname(dest), { recursive: true });
      await assertHostTargetContained(resolvedRoot, realRoot, file.path);
      const temp = `${dest}.teyrin-part-${randomBytes(4).toString("hex")}`;
      try {
        await writeFile(temp, Buffer.alloc(0));
        let written = 0;
        while (written < file.size) {
          if (options.signal?.aborted)
            throw new CodeWorkspaceError("The artifact export was cancelled.");
          const expected = Math.min(ARTIFACT_CHUNK_BYTES, file.size - written);
          const chunk = await this.sandbox.run(
            id,
            [
              `f=${sh(file.path)}`,
              `skip=${Math.floor(written / ARTIFACT_CHUNK_BYTES)}`,
              `cur="$f"`,
              `while [ "$cur" != "." ] && [ "$cur" != "/" ]; do`,
              `  if [ -L "$cur" ]; then echo "SYMLINK_FORBIDDEN" >&2; exit 42; fi`,
              `  cur=$(dirname -- "$cur")`,
              `done`,
              `[ -f "$f" ] || { echo "NOT_A_REGULAR_FILE" >&2; exit 43; }`,
              `dd if="$f" bs=${ARTIFACT_CHUNK_BYTES} skip="$skip" count=1 status=none 2>/dev/null | base64 -w0`,
            ].join("\n"),
            {
              maxOutputBytes: Math.ceil((ARTIFACT_CHUNK_BYTES * 4) / 3) + 1_024,
              timeoutMs: 120_000,
              ...(options.signal ? { signal: options.signal } : {}),
            },
          );
          if (
            chunk.exitCode === 42 ||
            chunk.output.includes("SYMLINK_FORBIDDEN")
          )
            throw new CodeWorkspaceError(
              `Refusing to export symlink "${file.path}" from the sandbox.`,
            );
          if (chunk.exitCode !== 0 || chunk.truncated)
            throw new CodeWorkspaceError(
              `Could not export ${file.path}: ${chunk.output.trim().slice(0, 300)}`,
            );
          const bytes = Buffer.from(chunk.output.trim(), "base64");
          if (bytes.length !== expected)
            throw new CodeWorkspaceError(
              `${file.path} changed while it was being exported; run the build again and export again.`,
            );
          await writeFile(temp, bytes, { flag: "a" });
          written += bytes.length;
        }
        await assertHostTargetContained(resolvedRoot, realRoot, file.path);
        await rename(temp, dest);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    }
    if (this.#directHost(workspace)) this.#markHostDirty(id);
    return {
      bytes: totalBytes,
      files: inventory.length,
      paths,
      summary: summaryOf("Exported"),
      targetPath: resolvedRoot,
    };
  }

  async #inventoryArtifacts(
    id: string,
    paths: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<readonly { readonly path: string; readonly size: number }[]> {
    const result = await this.sandbox.run(
      id,
      `python3 -c ${sh(PYTHON_ARTIFACT_INVENTORY_SCRIPT)}`,
      {
        input: Buffer.from(
          JSON.stringify({
            maxBytes: MAX_ARTIFACT_BYTES,
            maxFiles: MAX_ARTIFACT_FILES,
            paths,
          }),
          "utf8",
        ),
        maxOutputBytes: 2 * 1024 * 1024,
        timeoutMs: 120_000,
        ...(signal ? { signal } : {}),
      },
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.output.trim());
    } catch {
      throw new CodeWorkspaceError(
        `Could not list the build output: ${result.output.trim().slice(0, 300) || "no output"}`,
      );
    }
    const record = parsed as {
      readonly error?: unknown;
      readonly files?: unknown;
    };
    if (typeof record.error === "string")
      throw new CodeWorkspaceError(record.error.slice(0, 400));
    if (
      result.exitCode !== 0 ||
      result.truncated ||
      !Array.isArray(record.files)
    )
      throw new CodeWorkspaceError("Could not list the build output.");
    const files: { path: string; size: number }[] = [];
    let total = 0;
    for (const entry of record.files as readonly unknown[]) {
      if (
        !Array.isArray(entry) ||
        typeof entry[0] !== "string" ||
        typeof entry[1] !== "number" ||
        !Number.isSafeInteger(entry[1]) ||
        entry[1] < 0
      )
        throw new CodeWorkspaceError("The build output listing was invalid.");
      // The listing came out of the sandbox: validate every path again here.
      const path = assertNotGitPath(
        assertRelativePath(assertExportRelativePath(entry[0])),
      );
      total += entry[1];
      files.push({ path, size: entry[1] });
    }
    if (files.length === 0)
      throw new CodeWorkspaceError(
        `Nothing to export: ${paths.join(", ")} contains no files. Run the build first.`,
      );
    if (files.length > MAX_ARTIFACT_FILES)
      throw new CodeWorkspaceError(
        `Too many files to export (limit ${MAX_ARTIFACT_FILES}).`,
      );
    if (total > MAX_ARTIFACT_BYTES)
      throw new CodeWorkspaceError(
        `The build output is larger than ${formatArtifactBytes(MAX_ARTIFACT_BYTES)}.`,
      );
    return files;
  }

  /** Sets repo-local `user.name` and `user.email` inside the workspace. */
  async setAuthor(id: string, name: string, email: string): Promise<void> {
    const workspace = this.get(id);
    const cleanName = name.trim();
    const cleanEmail = email.trim();
    if (
      !cleanName ||
      cleanName.length > 120 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/u.test(cleanName)
    )
      throw new CodeWorkspaceError("Git author name is invalid.");
    if (
      !cleanEmail ||
      cleanEmail.length > 254 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f\s]/u.test(cleanEmail) ||
      !cleanEmail.includes("@")
    )
      throw new CodeWorkspaceError("Git author email is invalid.");
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) return;
      await this.#wrapHost(() =>
        hostGitSetAuthor(
          direct.hostPath,
          cleanName,
          cleanEmail,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
      return;
    }
    const result = await this.sandbox.run(
      id,
      `git config user.name ${sh(cleanName)} && git config user.email ${sh(cleanEmail)}`,
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Could not set git author: ${result.output.trim().slice(0, 300)}`,
      );
  }

  /** Lists the current, local, and remote branches in the workspace. */
  async branches(id: string): Promise<CodeBranchesV1> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) return { current: "", local: [], remote: [] };
      return this.#wrapHost(() =>
        hostGitBranches(
          direct.hostPath,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
    }
    const result = await this.sandbox.run(
      id,
      [
        `printf 'CURRENT:%s\\n' "$(git symbolic-ref --short HEAD 2>/dev/null || git rev-parse --short HEAD 2>/dev/null || true)"`,
        `git for-each-ref --format='LOCAL:%(refname:short)' refs/heads`,
        `git for-each-ref --format='REMOTE:%(refname:short)|%(symref)' refs/remotes`,
      ].join("\n"),
    );
    let current = "";
    const local: string[] = [];
    const remote: string[] = [];
    for (const line of result.output.split(/\r?\n/u)) {
      if (line.startsWith("CURRENT:")) {
        current = line.slice("CURRENT:".length).trim();
      } else if (line.startsWith("LOCAL:")) {
        const name = line.slice("LOCAL:".length).trim();
        if (name) local.push(name);
      } else if (line.startsWith("REMOTE:")) {
        const body = line.slice("REMOTE:".length);
        const [name, symref] = body.split("|");
        if (name && !symref) remote.push(name.trim());
      }
    }
    return { current, local, remote };
  }

  /** Switches to (or creates and switches to) a branch, enforcing scope rules. */
  async checkout(
    id: string,
    branch: string,
    options: { readonly create?: boolean } = {},
  ): Promise<string> {
    const workspace = this.get(id);
    const name = assertBranch(branch);
    assertWorkspaceScope(workspace, { branch: name });
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        throw new CodeWorkspaceError("This folder is not a git repository.");
      }
      const message = await this.#wrapHost(() =>
        hostGitCheckout(
          direct.hostPath,
          name,
          this.#hostGitLocal(),
          direct.safeDirectories,
          options,
        ),
      );
      this.#markHostDirty(id);
      return message;
    }
    const script = options.create
      ? `git switch -c ${sh(name)} 2>&1`
      : [
          `if git rev-parse --verify -q ${sh(`refs/heads/${name}`)} >/dev/null; then`,
          `  git switch ${sh(name)} 2>&1`,
          `elif git rev-parse --verify -q ${sh(`refs/remotes/origin/${name}`)} >/dev/null; then`,
          `  git switch -c ${sh(name)} --track ${sh(`origin/${name}`)} 2>&1`,
          `else`,
          `  echo ${sh(`There is no branch ${name}.`)} >&2; exit 2`,
          `fi`,
        ].join("\n");
    const result = await this.sandbox.run(id, script);
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Could not switch to branch ${name}: ${result.output.trim().slice(0, 400)}`,
      );
    return `Switched to branch ${name}.`;
  }

  /** Returns a concise commit log for the workspace (optionally filtered by path). */
  async log(
    id: string,
    options: { readonly limit?: number; readonly path?: string } = {},
  ): Promise<readonly CodeCommitLogEntryV1[]> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) return [];
      return this.#wrapHost(() =>
        hostGitLog(
          direct.hostPath,
          this.#hostGitLocal(),
          direct.safeDirectories,
          options,
        ),
      );
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 20)));
    const file = options.path ? assertRelativePath(options.path) : undefined;
    const result = await this.sandbox.run(
      id,
      `git log -n ${limit} --format='%H%x1f%an%x1f%aI%x1f%s'${file ? ` -- ${sh(file)}` : ""}`,
      { maxOutputBytes: 64 * 1024 },
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Could not read commit log: ${result.output.trim().slice(0, 300)}`,
      );
    return result.output
      .split(/\r?\n/u)
      .filter(Boolean)
      .flatMap((line) => {
        const [hash, author, date, ...subjectParts] = line.split("\x1f");
        if (!hash || !author || !date) return [];
        return [
          {
            author,
            date,
            hash,
            subject: subjectParts.join("\x1f"),
          },
        ];
      });
  }

  /** Commits everything, first switching to (or creating) `branch` if given. */
  async commit(
    id: string,
    message: string,
    branch?: string,
    actor?: CheckpointActorV1,
  ): Promise<string> {
    const workspace = this.get(id);
    if (!message.trim() || message.length > 2_000)
      throw new CodeWorkspaceError(
        "The commit message needs 1 to 2000 characters.",
      );
    const name = branch ? assertBranch(branch) : undefined;
    if (name) assertWorkspaceScope(workspace, { branch: name });
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        throw new CodeWorkspaceError("This folder is not a git repository.");
      }
      const preStepCommit = await this.#prepareDirectMutation(
        id,
        direct,
        `Commit: ${message.split("\n")[0]!.slice(0, 80)}`,
        [],
      );
      const summary = await this.#wrapHost(() =>
        hostGitCommit(
          direct.hostPath,
          message,
          this.#hostGitLocal(),
          direct.safeDirectories,
          name,
        ),
      );
      this.#markHostDirty(id);
      await this.checkpoint(
        id,
        `Commit: ${message.split("\n")[0]!.slice(0, 80)}`,
        actor,
        { ...(preStepCommit ? { preStepCommit } : {}) },
      );
      return summary;
    }
    const result = await this.sandbox.run(
      id,
      [
        ...(name
          ? [
              `if git rev-parse --verify -q ${sh(`refs/heads/${name}`)} >/dev/null; then git switch -q ${sh(name)}; else git switch -q -c ${sh(name)}; fi || exit 2`,
            ]
          : []),
        `git add -A && git commit -q -F - && git log -1 --format='%h %s (on %D)'`,
      ].join("\n"),
      { input: Buffer.from(message, "utf8") },
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Nothing was committed: ${result.output.trim().slice(0, 500)}`,
      );
    await this.checkpoint(
      id,
      `Commit: ${message.split("\n")[0]!.slice(0, 80)}`,
      actor,
    );
    return result.output.trim();
  }

  /**
   * Captures any manual edits made outside Teyrin right before a direct-host
   * step runs, so undoing this step later only touches files changed by this
   * step and never deletes unrelated manual work.
   */
  async #prepareDirectMutation(
    id: string,
    direct: {
      readonly hostPath: string;
      readonly isGit: boolean;
      readonly safeDirectories: readonly string[];
    },
    label: string,
    relPaths: readonly string[],
  ): Promise<string | undefined> {
    if (!direct.isGit) {
      if (relPaths.length > 0) {
        await this.#wrapHost(() =>
          this.#nonGitTracker(id, direct.hostPath).recordBeforeMutation(
            relPaths,
          ),
        );
      }
      return undefined;
    }
    const workspace = this.get(id);
    const last = workspace.checkpoints.at(-1);
    const prevHeadCommit = last?.headCommit ?? workspace.baseCommit;
    const prevHeadBranch = last?.headBranch ?? workspace.baseBranch ?? "";
    const latestCommit = last?.commit ?? workspace.baseCommit;
    const hasExternalChanges = await this.#wrapHost(() =>
      hostGitHasChangesSinceCheckpoint(
        direct.hostPath,
        latestCommit,
        prevHeadCommit,
        prevHeadBranch,
        this.#hostGitLocal(),
        direct.safeDirectories,
      ),
    );
    const pre = hasExternalChanges
      ? await this.#wrapHost(() =>
          hostGitCheckpoint(
            direct.hostPath,
            `Pre-step: ${label.slice(0, 160)}`,
            prevHeadCommit,
            prevHeadBranch,
            workspace.baseCommit,
            this.#hostGitLocal(),
            direct.safeDirectories,
          ),
        )
      : undefined;
    const preCommit = pre?.commit ?? latestCommit;
    if (relPaths.length > 0 && preCommit) {
      await this.#wrapHost(() =>
        saveHostGitRawPreStepBytes(
          direct.hostPath,
          preCommit,
          relPaths,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
    }
    return preCommit;
  }

  /** Records the working tree (and HEAD state) as a checkpoint when it changed. */
  async checkpoint(
    id: string,
    label: string,
    actor?: CheckpointActorV1,
    options?: { readonly preStepCommit?: string },
  ): Promise<CheckpointV1 | undefined> {
    const workspace = this.get(id);
    const last = workspace.checkpoints.at(-1);
    const prevHeadCommit = last?.headCommit ?? workspace.baseCommit;
    const prevHeadBranch = last?.headBranch ?? workspace.baseBranch ?? "";
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        const commit = await this.#nonGitTracker(
          id,
          direct.hostPath,
        ).checkpoint(label);
        if (!commit) return undefined;
        const checkpoint: CheckpointV1 = {
          at: this.now().toISOString(),
          commit,
          label: label.slice(0, 200),
          ...(actor ? { actor } : {}),
        };
        this.#update(id, {
          ...workspace,
          checkpoints: [...workspace.checkpoints, checkpoint].slice(
            -MAX_CHECKPOINTS,
          ),
        });
        return checkpoint;
      }
      const created = await this.#wrapHost(() =>
        hostGitCheckpoint(
          direct.hostPath,
          label,
          prevHeadCommit,
          prevHeadBranch,
          workspace.baseCommit,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
      if (!created) return undefined;
      const checkpoint: CheckpointV1 = {
        at: this.now().toISOString(),
        commit: created.commit,
        label: label.slice(0, 200),
        ...(actor ? { actor } : {}),
        ...(created.headBranch ? { headBranch: created.headBranch } : {}),
        ...(created.headCommit ? { headCommit: created.headCommit } : {}),
        ...(options?.preStepCommit
          ? { preStepCommit: options.preStepCommit }
          : {}),
      };
      const nextCheckpoints = [...workspace.checkpoints, checkpoint];
      const trimmedCheckpoints = nextCheckpoints.slice(-MAX_CHECKPOINTS);
      this.#update(id, {
        ...workspace,
        checkpoints: trimmedCheckpoints,
      });
      if (nextCheckpoints.length > MAX_CHECKPOINTS) {
        const keep = this.#activePreStepCommitsForHost(
          direct.hostPath,
          this.store.load(),
        );
        void pruneHostGitRawPreStepBytes(
          direct.hostPath,
          keep,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ).catch(() => undefined);
      }
      return checkpoint;
    }
    const result = await this.sandbox.run(
      id,
      [
        "export GIT_INDEX_FILE=.git/teyrin-checkpoint-index",
        "trap 'rm -f \"$GIT_INDEX_FILE\"' EXIT",
        'rm -f "$GIT_INDEX_FILE"',
        "git read-tree HEAD >/dev/null 2>&1; git add -A >/dev/null 2>&1",
        "tree=$(git write-tree) || exit 3",
        `parent=$(git rev-parse --verify -q ${CHECKPOINT_REF} || git rev-parse HEAD)`,
        "head_commit=$(git rev-parse HEAD 2>/dev/null || true)",
        "head_branch=$(git symbolic-ref --short HEAD 2>/dev/null || true)",
        `if [ "$(git rev-parse "$parent^{tree}")" = "$tree" ] && [ "$head_commit" = ${sh(prevHeadCommit)} ] && [ "$head_branch" = ${sh(prevHeadBranch)} ]; then echo "unchanged"; exit 0; fi`,
        `c=$(git commit-tree "$tree" -p "$parent" -m ${sh(label.slice(0, 200))}) && git update-ref ${CHECKPOINT_REF} "$c" && printf '__TEYRIN_CP__:%s\\t%s\\t%s\\n' "$c" "$head_commit" "$head_branch"`,
      ].join("\n"),
    );
    if (result.exitCode !== 0) return undefined;
    const markerLine = result.output
      .split(/\r?\n/u)
      .find((line) => line.startsWith("__TEYRIN_CP__:"));
    if (!markerLine) return undefined;
    const [commit = "", rawHeadCommit = "", rawHeadBranch = ""] = markerLine
      .slice("__TEYRIN_CP__:".length)
      .split("\t");
    if (!/^[a-f0-9]{40}$/u.test(commit)) return undefined;
    const headCommit = /^[a-f0-9]{40}$/u.test(rawHeadCommit.trim())
      ? rawHeadCommit.trim()
      : undefined;
    const headBranch = rawHeadBranch.trim() || undefined;
    const checkpoint: CheckpointV1 = {
      at: this.now().toISOString(),
      commit,
      label: label.slice(0, 200),
      ...(actor ? { actor } : {}),
      ...(headBranch ? { headBranch } : {}),
      ...(headCommit ? { headCommit } : {}),
    };
    this.#update(id, {
      ...workspace,
      checkpoints: [...workspace.checkpoints, checkpoint].slice(
        -MAX_CHECKPOINTS,
      ),
    });
    return checkpoint;
  }

  /**
   * Puts the working tree, empty directories, and HEAD/branch back as they
   * were at a checkpoint (or at the start). Later checkpoints are dropped.
   */
  async undoTo(id: string, commit: string): Promise<CodeWorkspaceV1> {
    const workspace = this.get(id);
    const target = assertCommit(commit);
    const index = workspace.checkpoints.findIndex(
      (entry) => entry.commit === target,
    );
    if (target !== workspace.baseCommit && index < 0)
      throw new CodeWorkspaceError(
        "That checkpoint is not part of this workspace.",
      );
    const targetCheckpoint =
      index >= 0 ? workspace.checkpoints[index] : undefined;
    const targetHeadCommit =
      target === workspace.baseCommit
        ? (workspace.baseHeadCommit ?? workspace.baseCommit)
        : targetCheckpoint?.headCommit;
    const rawTargetHeadBranch =
      target === workspace.baseCommit
        ? workspace.baseBranch
        : targetCheckpoint?.headBranch;
    const targetHeadBranch =
      rawTargetHeadBranch && isValidBranchName(rawTargetHeadBranch)
        ? rawTargetHeadBranch
        : undefined;

    const direct = this.#directHost(workspace);
    if (direct) {
      if (direct.isGit) {
        const fromCommit =
          workspace.checkpoints.at(-1)?.commit ?? workspace.baseCommit;
        const undoneEntries = workspace.checkpoints.slice(index + 1);
        const undoneCommits = undoneEntries.map((entry) => entry.commit);
        const undoneSteps = undoneEntries.map((entry) => ({
          commit: entry.commit,
          ...(entry.preStepCommit
            ? { preStepCommit: entry.preStepCommit }
            : {}),
        }));
        const retainedCheckpoints = workspace.checkpoints.slice(0, index + 1);
        const simulatedAll = this.store
          .load()
          .map((entry) =>
            entry.id === id
              ? { ...entry, checkpoints: retainedCheckpoints }
              : entry,
          );
        const keepPreStepCommits = this.#activePreStepCommitsForHost(
          direct.hostPath,
          simulatedAll,
        );
        await this.#wrapHost(() =>
          hostGitUndoTo(direct.hostPath, target, {
            fromCommit,
            hostGit: this.#hostGitLocal(),
            keepPreStepCommits,
            safeDirectories: direct.safeDirectories,
            ...(targetHeadBranch ? { targetHeadBranch } : {}),
            ...(targetHeadCommit ? { targetHeadCommit } : {}),
            undoneCommits,
            undoneSteps,
          }),
        );
      } else {
        await this.#wrapHost(() =>
          this.#nonGitTracker(id, direct.hostPath).undoTo(target, {
            expectedCheckpoints: workspace.checkpoints.length,
          }),
        );
      }
      this.#markHostDirty(id);
      const updated = {
        ...workspace,
        checkpoints: workspace.checkpoints.slice(0, index + 1),
      };
      this.#update(id, updated);
      return updated;
    }

    const headRestoreSteps: string[] = [];
    if (targetHeadCommit && targetHeadBranch) {
      headRestoreSteps.push(
        `git checkout -q -f -B ${sh(targetHeadBranch)} ${targetHeadCommit}`,
      );
    } else if (targetHeadCommit) {
      headRestoreSteps.push(`git checkout --detach -q -f ${targetHeadCommit}`);
    }

    const result = await this.sandbox.run(
      id,
      [
        "set -euo pipefail",
        ...headRestoreSteps,
        "export GIT_INDEX_FILE=.git/teyrin-restore-index",
        "trap 'rm -f \"$GIT_INDEX_FILE\"' EXIT",
        'rm -f "$GIT_INDEX_FILE"',
        `git read-tree ${target}`,
        "git checkout-index -a -f",
        "git ls-files -z --others --exclude-standard | xargs -0 -r rm -f --",
        "find . -depth -mindepth 1 -not -path './.git' -not -path './.git/*' -type d -empty -delete",
        `git update-ref ${CHECKPOINT_REF} ${target}`,
      ].join("\n"),
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Undo failed: ${result.output.slice(0, 300)}`,
      );
    const updated = {
      ...workspace,
      checkpoints: workspace.checkpoints.slice(0, index + 1),
    };
    this.#update(id, updated);
    return updated;
  }

  /**
   * Where this workspace would fetch/push: prefers the main-process pinned URL
   * and rejects if sandbox `.git/config` `origin` was mutated to another URL.
   */
  async remote(
    id: string,
  ): Promise<ReturnType<typeof parseRemote> | undefined> {
    const workspace = this.get(id);
    const pinnedUrl =
      workspace.pinnedRemoteUrl ??
      (workspace.source.kind === "clone"
        ? safeParseRemote(workspace.source.url)?.url
        : undefined);
    const direct = this.#directHost(workspace);
    const observedUrl = direct
      ? direct.isGit
        ? ((await this.hostGit
            .readHostRemoteUrl?.(direct.hostPath)
            .catch(() => undefined)) ?? "")
        : ""
      : (
          await this.sandbox.run(
            id,
            "git remote get-url origin 2>/dev/null || true",
          )
        ).output.trim();
    if (pinnedUrl) {
      const pinned = parseRemote(pinnedUrl);
      if (observedUrl) {
        const parsedObserved = safeParseRemote(observedUrl);
        if (!parsedObserved || parsedObserved.url !== pinned.url) {
          throw new CodeWorkspaceError(
            `Sandbox remote origin was modified from pinned "${pinned.url}" to "${observedUrl.slice(0, 200)}". Refusing remote operation.`,
          );
        }
      }
      return pinned;
    }
    if (!observedUrl) return undefined;
    try {
      return parseRemote(observedUrl);
    } catch {
      return undefined;
    }
  }

  /**
   * Read-only remote freshness check via `hostGit.lsRemote`. Compares local
   * HEAD, tracking refs, and default branch against live remote heads without
   * mutating the workspace or throwing on network/offline errors. Returns
   * `"auth_required"` on private GitHub auth errors instead of `"unreachable"`.
   */
  async remoteStatus(
    id: string,
    options: {
      readonly signal?: AbortSignal;
      readonly token?: string;
    } = {},
  ): Promise<CodeRemoteStatusV1> {
    const workspace = this.get(id);
    const checkedAt = this.now().toISOString();
    const direct = this.#directHost(workspace);
    let currentBranch = "";
    let headSha = "";
    let localOriginHead = "";

    if (direct) {
      if (!direct.isGit) {
        return {
          checkedAt,
          currentBranch: "",
          status: "no_remote",
          summary: "No remote repository configured.",
        };
      }
      const probe = await this.#wrapHost(() =>
        hostGitProbeHead(
          direct.hostPath,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
      currentBranch = probe.currentBranch;
      headSha = probe.headSha;
      localOriginHead = probe.localOriginHead;
    } else {
      const headProbe = await this.sandbox.run(
        id,
        [
          `printf 'BRANCH:%s\\n' "$(git symbolic-ref --short HEAD 2>/dev/null || true)"`,
          `printf 'HEAD:%s\\n' "$(git rev-parse --verify -q HEAD 2>/dev/null || true)"`,
          `printf 'ORIGIN_HEAD:%s\\n' "$(git symbolic-ref --short -q refs/remotes/origin/HEAD 2>/dev/null || true)"`,
        ].join("\n"),
      );
      for (const line of headProbe.output.split(/\r?\n/u)) {
        if (line.startsWith("BRANCH:")) {
          currentBranch = line.slice("BRANCH:".length).trim();
        } else if (line.startsWith("HEAD:")) {
          const val = line.slice("HEAD:".length).trim();
          if (/^[a-f0-9]{40}$/u.test(val)) headSha = val;
        } else if (line.startsWith("ORIGIN_HEAD:")) {
          localOriginHead = line
            .slice("ORIGIN_HEAD:".length)
            .trim()
            .replace(/^origin\//u, "");
        }
      }
    }

    let remote: ReturnType<typeof parseRemote> | undefined;
    try {
      remote = await this.remote(id);
    } catch (error) {
      return {
        checkedAt,
        currentBranch,
        status: "unreachable",
        summary:
          error instanceof Error && error.message
            ? error.message
            : "Could not reach remote right now.",
      };
    }
    if (!remote) {
      return {
        checkedAt,
        currentBranch,
        status: "no_remote",
        summary: "No remote repository configured.",
      };
    }
    if (!this.hostGit.lsRemote) {
      return {
        checkedAt,
        currentBranch,
        remoteUrl: remote.url,
        status: "unreachable",
        summary: "Could not reach remote right now.",
      };
    }

    let live: Awaited<ReturnType<HostGit["lsRemote"]>>;
    try {
      live = await this.hostGit.lsRemote(remote, {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.token && remote.github ? { token: options.token } : {}),
      });
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      const isAuthError =
        isGitAuthFailure(error) ||
        (Boolean(remote.github) &&
          !options.token &&
          /\b404\b|not found|auth|permission|username|prompt/iu.test(
            errorText,
          ));
      if (isAuthError) {
        return {
          checkedAt,
          currentBranch,
          remoteUrl: remote.url,
          status: "auth_required",
          summary: remote.github
            ? "Connect GitHub in Settings to check if up to date."
            : "Authentication is required to check if up to date.",
        };
      }
      return {
        checkedAt,
        currentBranch,
        remoteUrl: remote.url,
        status: "unreachable",
        summary: "Could not reach remote right now.",
      };
    }

    const defaultBranch =
      live.defaultBranch ??
      (live.heads["main"]
        ? "main"
        : live.heads["master"]
          ? "master"
          : localOriginHead || undefined);
    const remoteHost = remote.github ? "GitHub" : "remote";
    const remoteBranchSha = currentBranch
      ? live.heads[currentBranch]
      : undefined;
    const remoteDefaultSha = defaultBranch
      ? live.heads[defaultBranch]
      : undefined;

    if (remoteBranchSha && headSha && headSha === remoteBranchSha) {
      return {
        aheadCount: 0,
        behindCount: 0,
        checkedAt,
        currentBranch,
        ...(defaultBranch ? { defaultBranch } : {}),
        remoteUrl: remote.url,
        status: "up_to_date",
        summary: `Up to date with origin/${currentBranch}`,
      };
    }

    let remoteKnown = false;
    let branchBehind: number | undefined;
    let branchAhead: number | undefined;
    let trackAhead: number | undefined;
    let defaultBehindCount: number | undefined;
    let defaultUnfetched = false;

    if (direct) {
      const compared = await this.#wrapHost(() =>
        hostGitCompareRemote(
          direct.hostPath,
          {
            currentBranch,
            ...(defaultBranch ? { defaultBranch } : {}),
            ...(remoteBranchSha ? { remoteBranchSha } : {}),
            ...(remoteDefaultSha ? { remoteDefaultSha } : {}),
          },
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
      remoteKnown = compared.remoteKnown;
      branchBehind = compared.branchBehind;
      branchAhead = compared.branchAhead;
      trackAhead = compared.trackAhead;
      defaultBehindCount = compared.defaultBehindCount;
      defaultUnfetched = compared.defaultUnfetched;
    } else {
      const compareLines: string[] = [];
      if (remoteBranchSha && /^[a-f0-9]{40}$/u.test(remoteBranchSha)) {
        compareLines.push(
          `if git cat-file -e ${remoteBranchSha}^{commit} 2>/dev/null; then`,
          `  echo "REMOTE_KNOWN:1"`,
          `  counts=$(git rev-list --left-right --count ${remoteBranchSha}...HEAD 2>/dev/null || true)`,
          `  printf 'BRANCH_COUNTS:%s\\n' "$counts"`,
          `else`,
          `  echo "REMOTE_KNOWN:0"`,
          ...(currentBranch
            ? [
                `  local_track=$(git rev-parse --verify -q ${sh(`refs/remotes/origin/${currentBranch}`)} 2>/dev/null || true)`,
                `  if [ -n "$local_track" ]; then`,
                `    tcounts=$(git rev-list --left-right --count "$local_track"...HEAD 2>/dev/null || true)`,
                `    printf 'TRACK_COUNTS:%s\\n' "$tcounts"`,
                `  fi`,
              ]
            : []),
          `fi`,
        );
      } else if (
        defaultBranch &&
        remoteDefaultSha &&
        /^[a-f0-9]{40}$/u.test(remoteDefaultSha)
      ) {
        compareLines.push(
          `local_def=$(git rev-parse --verify -q ${sh(`refs/remotes/origin/${defaultBranch}`)} 2>/dev/null || git rev-parse --verify -q ${sh(`refs/heads/${defaultBranch}`)} 2>/dev/null || true)`,
          `printf 'LOCAL_DEF:%s\\n' "$local_def"`,
          `if [ "$local_def" = ${sh(remoteDefaultSha)} ]; then`,
          `  echo "DEF_BEHIND:0"`,
          `elif git cat-file -e ${remoteDefaultSha}^{commit} 2>/dev/null; then`,
          `  base_ref="$local_def"`,
          `  [ -n "$base_ref" ] || base_ref="HEAD"`,
          `  def_behind=$(git rev-list --count "$base_ref"..${remoteDefaultSha} 2>/dev/null || true)`,
          `  printf 'DEF_BEHIND:%s\\n' "$def_behind"`,
          `else`,
          `  echo "DEF_UNFETCHED:1"`,
          `fi`,
        );
      }

      const cmp =
        compareLines.length > 0
          ? await this.sandbox.run(id, compareLines.join("\n"))
          : { exitCode: 0, output: "", timedOut: false, truncated: false };

      for (const line of cmp.output.split(/\r?\n/u)) {
        if (line === "REMOTE_KNOWN:1") remoteKnown = true;
        else if (line.startsWith("BRANCH_COUNTS:")) {
          const [b, a] = line
            .slice("BRANCH_COUNTS:".length)
            .trim()
            .split(/\s+/u);
          const bn = Number(b);
          const an = Number(a);
          if (Number.isSafeInteger(bn) && bn >= 0) branchBehind = bn;
          if (Number.isSafeInteger(an) && an >= 0) branchAhead = an;
        } else if (line.startsWith("TRACK_COUNTS:")) {
          const [, a] = line.slice("TRACK_COUNTS:".length).trim().split(/\s+/u);
          const an = Number(a);
          if (Number.isSafeInteger(an) && an >= 0) trackAhead = an;
        } else if (line.startsWith("DEF_BEHIND:")) {
          const dn = Number(line.slice("DEF_BEHIND:".length).trim());
          if (Number.isSafeInteger(dn) && dn >= 0) defaultBehindCount = dn;
        } else if (line === "DEF_UNFETCHED:1") {
          defaultUnfetched = true;
        }
      }
    }

    if (remoteBranchSha) {
      if (
        remoteKnown &&
        branchBehind !== undefined &&
        branchAhead !== undefined
      ) {
        if (branchBehind === 0 && branchAhead === 0) {
          return {
            aheadCount: 0,
            behindCount: 0,
            checkedAt,
            currentBranch,
            ...(defaultBranch ? { defaultBranch } : {}),
            remoteUrl: remote.url,
            status: "up_to_date",
            summary: `Up to date with origin/${currentBranch}`,
          };
        }
        if (branchBehind > 0 && branchAhead === 0) {
          return {
            aheadCount: 0,
            behindCount: branchBehind,
            checkedAt,
            currentBranch,
            ...(defaultBranch ? { defaultBranch } : {}),
            remoteUrl: remote.url,
            status: "behind",
            summary: `Behind origin/${currentBranch} by ${branchBehind} ${branchBehind === 1 ? "commit" : "commits"}`,
          };
        }
        if (branchBehind === 0 && branchAhead > 0) {
          return {
            aheadCount: branchAhead,
            behindCount: 0,
            checkedAt,
            currentBranch,
            ...(defaultBranch ? { defaultBranch } : {}),
            remoteUrl: remote.url,
            status: "ahead",
            summary: `Ahead of origin/${currentBranch} by ${branchAhead} ${branchAhead === 1 ? "commit" : "commits"}`,
          };
        }
        return {
          aheadCount: branchAhead,
          behindCount: branchBehind,
          checkedAt,
          currentBranch,
          ...(defaultBranch ? { defaultBranch } : {}),
          remoteUrl: remote.url,
          status: "diverged",
          summary: `Diverged from origin/${currentBranch} (ahead by ${branchAhead}, behind by ${branchBehind})`,
        };
      }

      // Remote branch moved to a commit not yet fetched into local git history.
      if (trackAhead !== undefined && trackAhead > 0) {
        return {
          aheadCount: trackAhead,
          checkedAt,
          currentBranch,
          ...(defaultBranch ? { defaultBranch } : {}),
          remoteUrl: remote.url,
          status: "diverged",
          summary: `Diverged from origin/${currentBranch} (ahead by ${trackAhead}, new commits on ${remoteHost})`,
        };
      }
      return {
        checkedAt,
        currentBranch,
        ...(defaultBranch ? { defaultBranch } : {}),
        remoteUrl: remote.url,
        status: "behind",
        summary: `Behind origin/${currentBranch} (new commits on ${remoteHost})`,
      };
    }

    // Current branch does not exist on the remote yet (unpushed feature/worktree branch).
    let summary = `Local branch (not on ${remoteHost} yet)`;
    if (defaultBranch && remoteDefaultSha) {
      if (defaultBehindCount === 0) {
        summary = `Local branch (not on ${remoteHost} yet); ${defaultBranch} is up to date`;
      } else if (defaultBehindCount !== undefined && defaultBehindCount > 0) {
        summary = `Local branch (not on ${remoteHost} yet); ${defaultBranch} is behind by ${defaultBehindCount} ${defaultBehindCount === 1 ? "commit" : "commits"}`;
      } else if (defaultUnfetched) {
        summary = `Local branch (not on ${remoteHost} yet); ${defaultBranch} has new commits on ${remoteHost}`;
      }
    }
    return {
      checkedAt,
      currentBranch,
      ...(defaultBranch ? { defaultBranch } : {}),
      ...(defaultBehindCount !== undefined && defaultBehindCount > 0
        ? { defaultBehindCount }
        : {}),
      remoteUrl: remote.url,
      status: "local_only",
      summary,
    };
  }

  /**
   * Safely reads bounded repository rule files (`AGENTS.md`, `CLAUDE.md`,
   * `.teyrin/instructions.md`) directly from inside the sandbox, rejecting
   * symlinks and path traversal (used for cloned workspaces with no hostPath).
   */
  async readProjectRuleFiles(
    id: string,
    relativePaths: readonly string[],
    maxTotalBytes = 32 * 1024,
  ): Promise<readonly CodeSandboxRuleFileV1[]> {
    const workspace = this.get(id);
    const safePaths = relativePaths.map((entry) => assertRelativePath(entry));
    const direct = this.#directHost(workspace);
    if (direct) {
      return readHostProjectRuleFiles(
        direct.hostPath,
        safePaths,
        maxTotalBytes,
      );
    }
    const payload = Buffer.from(
      JSON.stringify({
        maxTotalBytes: Math.max(1_024, Math.min(64 * 1024, maxTotalBytes)),
        paths: safePaths,
      }),
      "utf8",
    );
    const result = await this.sandbox.run(
      id,
      `python3 -c ${sh(PYTHON_READ_RULES_SCRIPT)}`,
      { input: payload, maxOutputBytes: 96 * 1024, timeoutMs: 10_000 },
    );
    if (result.exitCode !== 0 || !result.output.trim()) return [];
    try {
      const parsed = JSON.parse(result.output) as {
        readonly rules?: readonly CodeSandboxRuleFileV1[];
      };
      if (!Array.isArray(parsed.rules)) return [];
      return parsed.rules.filter(
        (entry): entry is CodeSandboxRuleFileV1 =>
          Boolean(entry) &&
          typeof entry.relativePath === "string" &&
          typeof entry.content === "string" &&
          typeof entry.bytes === "number" &&
          typeof entry.truncated === "boolean",
      );
    } catch {
      return [];
    }
  }

  /** Returns the exact 40-char commit SHA currently at `refs/heads/<branch>`. */
  async branchHead(id: string, branch: string): Promise<string> {
    const workspace = this.get(id);
    const name = assertBranch(branch);
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        throw new CodeWorkspaceError("This folder is not a git repository.");
      }
      return this.#wrapHost(() =>
        hostGitBranchHead(
          direct.hostPath,
          name,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
    }
    const result = await this.sandbox.run(
      id,
      `git rev-parse --verify -q ${sh(`refs/heads/${name}`)} || { echo "There is no branch ${name}."; exit 2; }`,
    );
    const sha = result.output.trim();
    if (result.exitCode !== 0 || !/^[a-f0-9]{40}$/u.test(sha))
      throw new CodeWorkspaceError(
        result.output.trim().slice(0, 300) || `There is no branch ${name}.`,
      );
    return sha;
  }

  /** The commits a push of `branch` would send, oldest first. */
  async outgoing(id: string, branch: string): Promise<string> {
    const workspace = this.get(id);
    const name = assertBranch(branch);
    const direct = this.#directHost(workspace);
    if (direct) {
      if (!direct.isGit) {
        throw new CodeWorkspaceError("This folder is not a git repository.");
      }
      return this.#wrapHost(() =>
        hostGitOutgoing(
          direct.hostPath,
          name,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
    }
    const result = await this.sandbox.run(
      id,
      [
        `git rev-parse --verify -q ${sh(`refs/heads/${name}`)} >/dev/null || { echo "There is no branch ${name}."; exit 2; }`,
        "base=$(git rev-parse --verify -q refs/remotes/origin/HEAD || true)",
        `git log --reverse --format='%h %s' ${sh(`refs/heads/${name}`)} \${base:+"^$base"} | tail -50`,
      ].join("\n"),
    );
    if (result.exitCode !== 0)
      throw new CodeWorkspaceError(result.output.trim().slice(0, 300));
    return result.output.trim();
  }

  /**
   * Fetches remote refs through main via `hostGit.fetchBundle` and imports the
   * resulting bundle safely into the workspace without credentials ever entering WSL.
   */
  async fetch(
    id: string,
    options: {
      readonly branch?: string;
      readonly signal?: AbortSignal;
      readonly token?: string;
    } = {},
  ): Promise<{
    readonly remote: string;
    readonly refs: readonly { readonly ref: string; readonly commit: string }[];
  }> {
    if (!this.hostGit.fetchBundle)
      throw new CodeWorkspaceError("Host git fetch is not available.");
    const workspace = this.get(id);
    const remote = await this.remote(id);
    if (!remote)
      throw new CodeWorkspaceError(
        "This workspace has no remote to fetch from.",
      );
    const branch = options.branch ? assertBranch(options.branch) : undefined;
    const fetched = await this.hostGit.fetchBundle({
      remote,
      ...(branch ? { branch } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.token && remote.github ? { token: options.token } : {}),
    });
    if (fetched.refs.length === 0 || fetched.bundle.byteLength === 0) {
      return { refs: [], remote: remote.url };
    }
    const refspec = branch
      ? `refs/heads/${branch}:refs/remotes/origin/${branch}`
      : "+refs/heads/*:refs/remotes/origin/*";
    const direct = this.#directHost(workspace);
    if (direct) {
      await this.#wrapHost(() =>
        hostGitImportFetchBundle(
          direct.hostPath,
          fetched.bundle,
          refspec,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
      return { refs: fetched.refs, remote: remote.url };
    }
    const importResult = await this.sandbox.run(
      id,
      [
        "set -e",
        "trap 'rm -f .git/teyrin-fetch.bundle' EXIT",
        "cat > .git/teyrin-fetch.bundle",
        `git fetch --quiet .git/teyrin-fetch.bundle ${sh(refspec)}`,
      ].join("\n"),
      { input: fetched.bundle, timeoutMs: 3 * 60_000 },
    );
    if (importResult.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Could not import fetched refs: ${importResult.output.trim().slice(0, 300)}`,
      );
    return { refs: fetched.refs, remote: remote.url };
  }

  /**
   * Fetches from origin and fast-forwards the current (or named) branch via
   * `git merge --ff-only`, taking a checkpoint on success. Fails cleanly with
   * instructions if the local branch has diverged.
   */
  async pull(
    id: string,
    options: {
      readonly actor?: CheckpointActorV1;
      readonly branch?: string;
      readonly signal?: AbortSignal;
      readonly token?: string;
    } = {},
  ): Promise<string> {
    const workspace = this.get(id);
    const direct = this.#directHost(workspace);
    let targetBranch = options.branch
      ? assertBranch(options.branch)
      : undefined;
    if (!targetBranch) {
      const current = direct
        ? (
            await this.#wrapHost(() =>
              hostGitProbeHead(
                direct.hostPath,
                this.#hostGitLocal(),
                direct.safeDirectories,
              ),
            )
          ).currentBranch
        : (
            await this.sandbox.run(
              id,
              "git symbolic-ref --short HEAD 2>/dev/null || true",
            )
          ).output.trim();
      if (!current)
        throw new CodeWorkspaceError(
          "HEAD is detached; pass a branch name to pull.",
        );
      targetBranch = assertBranch(current);
    }
    assertWorkspaceScope(workspace, { branch: targetBranch });
    await this.fetch(id, {
      branch: targetBranch,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.token ? { token: options.token } : {}),
    });
    if (direct) {
      const merged = await this.#wrapHost(() =>
        hostGitFastForwardPull(
          direct.hostPath,
          targetBranch,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
      this.#markHostDirty(id);
      await this.checkpoint(id, `Pull ${targetBranch}`, options.actor);
      return merged;
    }
    const mergeResult = await this.sandbox.run(
      id,
      `git merge --ff-only -- ${sh(`refs/remotes/origin/${targetBranch}`)} 2>&1`,
    );
    if (mergeResult.exitCode !== 0)
      throw new CodeWorkspaceError(
        `Could not fast-forward ${targetBranch} from origin/${targetBranch} (the local branch may have diverged or have uncommitted changes). Reconcile or commit/undo local changes before pulling:\n${mergeResult.output.trim().slice(-600)}`,
      );
    await this.checkpoint(id, `Pull ${targetBranch}`, options.actor);
    return mergeResult.output.trim() || `Pulled ${targetBranch}.`;
  }

  /**
   * Pushes a branch through main to any valid HTTPS remote. Packs new commits
   * into a bundle (git objects, nothing that runs); main pushes them with the
   * GitHub credential ONLY when pushing to github.com.
   */
  async push(
    id: string,
    branch: string,
    options: {
      readonly expectedHeadCommit?: string;
      readonly signal?: AbortSignal;
      readonly token?: string;
    } = {},
  ): Promise<string> {
    const workspace = this.get(id);
    const remote = await this.remote(id);
    if (!remote)
      throw new CodeWorkspaceError("This workspace has no remote to push to.");
    const name = assertBranch(branch);
    assertWorkspaceScope(workspace, { branch: name });
    const expectedHead = options.expectedHeadCommit
      ? assertCommit(options.expectedHeadCommit)
      : undefined;
    const direct = this.#directHost(workspace);
    if (direct) {
      const packed = await this.#wrapHost(() =>
        hostGitCreatePushBundle(
          direct.hostPath,
          name,
          this.#hostGitLocal(),
          direct.safeDirectories,
          expectedHead,
        ),
      );
      const output = await this.hostGit.pushBundle({
        ...(packed.basis ? { basis: packed.basis } : {}),
        branch: name,
        bundle: packed.bundle,
        remote,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.token && remote.github ? { token: options.token } : {}),
      });
      await this.#wrapHost(() =>
        hostGitUpdateRemoteRef(
          direct.hostPath,
          name,
          this.#hostGitLocal(),
          direct.safeDirectories,
        ),
      );
      return output;
    }
    const ref = sh(`refs/heads/${name}`);
    const result = await this.sandbox.run(
      id,
      [
        `head_sha=$(git rev-parse --verify -q ${ref}) || { echo "There is no branch ${name}; create it with git.commit first." >&2; exit 2; }`,
        ...(expectedHead
          ? [
              `if [ "$head_sha" != ${sh(expectedHead)} ]; then echo "Branch ${name} moved from ${expectedHead} to $head_sha after approval." >&2; exit 5; fi`,
            ]
          : []),
        "base=$(git rev-parse --verify -q refs/remotes/origin/HEAD || true)",
        `basis=""; [ -n "$base" ] && basis=$(git merge-base ${ref} "$base" || true)`,
        `if [ -n "$basis" ] && [ "$basis" = "$head_sha" ]; then echo "Nothing new to push: commit first." >&2; exit 3; fi`,
        `if [ -n "$basis" ]; then git bundle create .git/teyrin.bundle ${ref} "^$basis" >/dev/null 2>&1 || exit 4; else git bundle create .git/teyrin.bundle ${ref} >/dev/null 2>&1 || exit 4; fi`,
        ...(expectedHead
          ? [
              `packed_sha=$(git bundle list-heads .git/teyrin.bundle ${ref} | awk '{print $1; exit}')`,
              `if [ "$packed_sha" != ${sh(expectedHead)} ]; then rm -f .git/teyrin.bundle; echo "Branch ${name} changed during push packaging." >&2; exit 5; fi`,
            ]
          : []),
        `printf '%s\\n' "$basis"; base64 -w0 .git/teyrin.bundle; rm -f .git/teyrin.bundle`,
      ].join("\n"),
      { maxOutputBytes: 96 * 1024 * 1024 },
    );
    if (result.exitCode !== 0 || result.truncated)
      throw new CodeWorkspaceError(
        result.output.trim().slice(0, 300) || "The branch could not be packed.",
      );
    const [basis, encoded] = result.output.split("\n");
    const output = await this.hostGit.pushBundle({
      ...(basis?.trim() ? { basis: basis.trim() } : {}),
      branch: name,
      bundle: Buffer.from(encoded ?? "", "base64"),
      remote,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.token && remote.github ? { token: options.token } : {}),
    });
    // Record the pushed branch as the remote's, so later diffs and pushes
    // build on it.
    await this.sandbox.run(
      id,
      `git update-ref ${sh(`refs/remotes/origin/${name}`)} ${ref}`,
    );
    return output;
  }

  async #detectFileCrlf(
    id: string,
    newPath: string,
    baseCommit: string,
    oldPath: string,
  ): Promise<boolean> {
    const script = [
      `python3 -c ${sh(PYTHON_DETECT_CRLF_SCRIPT)} -- ${sh(newPath)} ${sh(baseCommit)} ${sh(oldPath)}`,
    ].join("\n");
    const result = await this.sandbox.run(id, script, {
      maxOutputBytes: 1_024,
      timeoutMs: 10_000,
    });
    return result.exitCode === 0 && result.output.trim() === "crlf";
  }

  async #exportPatch(id: string, baseCommit: string): Promise<string> {
    const result = await this.sandbox.run(
      id,
      [
        "export GIT_INDEX_FILE=.git/teyrin-export-index",
        "trap 'rm -f \"$GIT_INDEX_FILE\"' EXIT",
        'rm -f "$GIT_INDEX_FILE"',
        "git read-tree HEAD && git add -A >/dev/null 2>&1",
        `git diff --binary --cached ${baseCommit}`,
      ].join("\n"),
      { maxOutputBytes: 2 * MAX_FILE_BYTES },
    );
    if (result.exitCode !== 0 || result.truncated)
      throw new CodeWorkspaceError(
        `Could not prepare export diff: ${result.output.trim().slice(0, 300)}`,
      );
    return result.output;
  }

  async #register(
    id: string,
    name: string,
    source: CodeWorkspaceSourceV1,
    options: {
      readonly allowedBranches?: readonly string[];
      readonly author?: CodeGitAuthorInputV1;
      readonly initialBranch?: string;
      readonly mode?: "sandbox" | "worktree";
      readonly nestedGitRepos?: readonly string[];
      readonly onProgress?: (progress: CodeImportProgressV1) => void;
      readonly pinnedRemoteUrl?: string;
      readonly projectId?: string;
    } = {},
  ): Promise<CodeWorkspaceV1> {
    options.onProgress?.({
      detail: "Creating initial git snapshot…",
      phase: "snapshotting",
    });
    const initBranchFlag = options.initialBranch
      ? ` -b ${sh(options.initialBranch)}`
      : "";
    const authorLines: string[] = [];
    if (options.author) {
      const cleanName = options.author.name.trim();
      const cleanEmail = options.author.email.trim();
      const validName =
        Boolean(cleanName) &&
        cleanName.length <= 120 &&
        // eslint-disable-next-line no-control-regex
        !/[\u0000-\u001f\u007f]/u.test(cleanName);
      const validEmail =
        Boolean(cleanEmail) &&
        cleanEmail.length <= 254 &&
        // eslint-disable-next-line no-control-regex
        !/[\u0000-\u001f\u007f\s]/u.test(cleanEmail) &&
        cleanEmail.includes("@");
      if (validName && validEmail) {
        authorLines.push(
          `git config user.name ${sh(cleanName)}`,
          `git config user.email ${sh(cleanEmail)}`,
        );
      }
    }
    const init = await this.sandbox.run(
      id,
      [
        "set -euo pipefail",
        // A copied host worktree has a `.git` pointer file pointing to Windows;
        // replace it with a self-contained sandbox git repo.
        `if [ -f .git ]; then rm -f .git; fi`,
        `if [ ! -d .git ]; then git init -q${initBranchFlag}; fresh=1; fi`,
        `git config core.compression 0`,
        `git config core.looseCompression 0`,
        `git config core.preloadIndex true`,
        `git config core.filemode false`,
        `git config core.autocrlf false`,
        `git config gc.auto 0`,
        `git config advice.addEmbeddedRepo false`,
        `mkdir -p .git/info && printf '%s\\n' ${IGNORED.map(sh).join(" ")} >> .git/info/exclude`,
        `created_initial=0`,
        `if [ -n "\${fresh:-}" ] || ! git rev-parse --verify -q HEAD >/dev/null; then git add -A >/dev/null 2>&1 && git commit -q --allow-empty -m "Teyrin import"; created_initial=1; fi`,
        ...authorLines,
        `head_commit=$(git rev-parse HEAD)`,
        `head_branch=$(git symbolic-ref --short HEAD 2>/dev/null || true)`,
        `if [ "$created_initial" = "1" ] || [ -z "$(git status --porcelain --ignore-submodules=dirty 2>/dev/null)" ]; then`,
        `  base_commit="$head_commit"`,
        `else`,
        `  git update-index -q --refresh >/dev/null 2>&1 || true`,
        `  export GIT_INDEX_FILE=.git/teyrin-register-index`,
        `  trap 'rm -f "$GIT_INDEX_FILE"' EXIT`,
        `  rm -f "$GIT_INDEX_FILE"`,
        `  git read-tree HEAD >/dev/null 2>&1 && git add -A >/dev/null 2>&1`,
        `  tree=$(git write-tree)`,
        `  if [ "$(git rev-parse 'HEAD^{tree}')" = "$tree" ]; then`,
        `    base_commit="$head_commit"`,
        `  else`,
        `    base_commit=$(git commit-tree "$tree" -p "$head_commit" -m "Teyrin import snapshot")`,
        `  fi`,
        `fi`,
        `git update-ref ${CHECKPOINT_REF} "$base_commit"`,
        `origin_url=$(git remote get-url origin 2>/dev/null || true)`,
        `printf 'BASE:%s\\nBRANCH:%s\\nHEAD:%s\\nORIGIN:%s\\n' "$base_commit" "$head_branch" "$head_commit" "$origin_url"`,
      ].join("\n"),
    );
    let baseCommit = "";
    let baseHeadCommit: string | undefined;
    let baseBranch: string | undefined;
    let discoveredOrigin: string | undefined;
    const lines = init.output
      .trim()
      .split(/\r?\n/u)
      .map((line) => line.trim());
    for (const line of lines) {
      if (line.startsWith("BASE:")) {
        baseCommit = line.slice("BASE:".length).trim();
      } else if (line.startsWith("BRANCH:")) {
        baseBranch = line.slice("BRANCH:".length).trim() || undefined;
      } else if (line.startsWith("HEAD:")) {
        const val = line.slice("HEAD:".length).trim();
        if (/^[a-f0-9]{40}$/u.test(val)) baseHeadCommit = val;
      } else if (line.startsWith("ORIGIN:")) {
        discoveredOrigin = line.slice("ORIGIN:".length).trim() || undefined;
      }
    }
    if (!/^[a-f0-9]{40}$/u.test(baseCommit)) {
      if (lines.length >= 2 && /^[a-f0-9]{40}$/u.test(lines.at(-2) ?? "")) {
        baseCommit = lines.at(-2)!;
        baseBranch = lines.at(-1) || undefined;
      } else if (/^[a-f0-9]{40}$/u.test(lines.at(-1) ?? "")) {
        baseCommit = lines.at(-1)!;
      }
    }
    if (init.exitCode !== 0 || !/^[a-f0-9]{40}$/u.test(baseCommit))
      throw new CodeWorkspaceError(
        `The workspace could not be prepared: ${init.output.slice(0, 300)}`,
      );
    const pinnedRemoteUrl =
      options.pinnedRemoteUrl ??
      (discoveredOrigin ? safeParseRemote(discoveredOrigin)?.url : undefined);
    const workspace: CodeWorkspaceV1 = {
      baseCommit,
      ...(baseHeadCommit && baseHeadCommit !== baseCommit
        ? { baseHeadCommit }
        : {}),
      ...(baseBranch ? { baseBranch } : {}),
      checkpoints: [],
      createdAt: this.now().toISOString(),
      id,
      name: name.slice(0, 120),
      ...(options.nestedGitRepos && options.nestedGitRepos.length > 0
        ? { nestedGitRepos: [...options.nestedGitRepos] }
        : {}),
      ...(pinnedRemoteUrl ? { pinnedRemoteUrl } : {}),
      source,
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.allowedBranches?.length
        ? { allowedBranches: [...options.allowedBranches] }
        : {}),
    };
    this.store.save([...this.store.load(), workspace]);
    return workspace;
  }

  #directHost(workspace: CodeWorkspaceV1):
    | {
        readonly hostPath: string;
        readonly isGit: boolean;
        readonly safeDirectories: readonly string[];
      }
    | undefined {
    if (
      workspace.mode === "direct" &&
      workspace.source.kind === "folder" &&
      workspace.source.hostPath
    ) {
      const cachedGit =
        workspace.isGitRepo ?? workspace.baseCommit !== NON_GIT_BASE_COMMIT;
      const isGit =
        cachedGit || existsSync(join(workspace.source.hostPath, ".git"));
      return {
        hostPath: workspace.source.hostPath,
        isGit,
        safeDirectories: [workspace.source.hostPath],
      };
    }
    if (
      workspace.mode === "worktree" &&
      workspace.directHost === true &&
      workspace.source.kind === "worktree"
    ) {
      return {
        hostPath: workspace.source.worktreePath,
        isGit: true,
        safeDirectories: [
          workspace.source.worktreePath,
          workspace.source.hostRepoPath,
        ],
      };
    }
    return undefined;
  }

  #hostGitLocal() {
    return {
      ...(this.hostGit.applyPatchToHost
        ? {
            applyPatchToHost: this.hostGit.applyPatchToHost.bind(this.hostGit),
          }
        : {}),
      isGitRepository: this.hostGit.isGitRepository
        ? this.hostGit.isGitRepository.bind(this.hostGit)
        : async () => false,
      ...(this.hostGit.readHostRemoteUrl
        ? {
            readHostRemoteUrl: this.hostGit.readHostRemoteUrl.bind(
              this.hostGit,
            ),
          }
        : {}),
      ...(this.hostGit.runLocalGit
        ? { runLocalGit: this.hostGit.runLocalGit.bind(this.hostGit) }
        : {}),
    };
  }

  #nonGitTracker(id: string, hostPath: string): NonGitHostTracker {
    let tracker = this.#nonGitTrackers.get(id);
    if (!tracker) {
      tracker = new NonGitHostTracker(hostPath, {
        ...(this.#snapshotRootDir
          ? { storageDir: join(this.#snapshotRootDir, id) }
          : {}),
      });
      this.#nonGitTrackers.set(id, tracker);
    }
    return tracker;
  }

  #markHostDirty(id: string, deletedRelPath?: string): void {
    let state = this.#sandboxSync.get(id);
    if (!state) {
      state = {
        deletedPaths: new Set<string>(),
        generation: 1,
        syncedGeneration: 0,
      };
      this.#sandboxSync.set(id, state);
    } else {
      state.generation += 1;
    }
    if (deletedRelPath) state.deletedPaths.add(deletedRelPath);
  }

  async #wrapHost<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof HostWorkspaceError) {
        throw new CodeWorkspaceError(error.message);
      }
      throw error;
    }
  }

  #update(id: string, workspace: CodeWorkspaceV1): void {
    this.store.save(
      this.store.load().map((entry) => (entry.id === id ? workspace : entry)),
    );
  }

  #assertRoom(): void {
    if (this.store.load().length >= MAX_WORKSPACES)
      throw new CodeWorkspaceError(
        `At most ${MAX_WORKSPACES} workspaces; remove one first.`,
      );
  }
}
const NESTED_GIT_EXCLUDES = new Set(
  IMPORT_EXCLUDES.filter((entry) => !entry.includes("*")).map((entry) =>
    entry.toLowerCase(),
  ),
);
const MAX_NESTED_GIT_REPOS = 10;

async function hasGitEntry(dirPath: string): Promise<boolean> {
  try {
    await lstat(join(dirPath, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Shallow scan (depth <= 2, capped at 10) for nested `.git` child repositories
 * when opening a non-git parent folder (skips `IMPORT_EXCLUDES` and symlinks).
 */
export async function detectNestedGitRepos(
  hostPath: string,
): Promise<readonly string[]> {
  try {
    if (await hasGitEntry(hostPath)) return [];
    const found: string[] = [];
    const level1 = await readdir(hostPath, { withFileTypes: true }).catch(
      () => [],
    );
    level1.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of level1) {
      if (found.length >= MAX_NESTED_GIT_REPOS) break;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (
        entry.name === ".git" ||
        NESTED_GIT_EXCLUDES.has(entry.name.toLowerCase())
      )
        continue;
      const childPath = join(hostPath, entry.name);
      if (await hasGitEntry(childPath)) {
        found.push(entry.name);
        continue;
      }
      const level2 = await readdir(childPath, { withFileTypes: true }).catch(
        () => [],
      );
      level2.sort((left, right) => left.name.localeCompare(right.name));
      for (const grand of level2) {
        if (found.length >= MAX_NESTED_GIT_REPOS) break;
        if (grand.isSymbolicLink() || !grand.isDirectory()) continue;
        if (
          grand.name === ".git" ||
          NESTED_GIT_EXCLUDES.has(grand.name.toLowerCase())
        )
          continue;
        if (await hasGitEntry(join(childPath, grand.name))) {
          found.push(`${entry.name}/${grand.name}`);
        }
      }
    }
    return found;
  } catch {
    return [];
  }
}

function resolveHostExportTarget(
  workspace: CodeWorkspaceV1,
  explicitTarget?: string,
): string {
  const defaultTarget =
    workspace.source.kind === "worktree"
      ? workspace.source.worktreePath
      : workspace.source.kind === "folder"
        ? workspace.source.hostPath
        : undefined;
  const chosen = explicitTarget ?? defaultTarget;
  if (!chosen || !chosen.trim() || /[\0\r\n]/u.test(chosen))
    throw new CodeWorkspaceError(
      "This workspace has no host folder target. Choose a folder first.",
    );
  const resolved = resolve(chosen);
  if (!isAbsolute(resolved))
    throw new CodeWorkspaceError("Export target must be an absolute path.");
  return resolved;
}

function assertPathWithinRoot(root: string, relPath: string): string {
  const resolvedRoot = resolve(root);
  const candidate = resolve(resolvedRoot, relPath);
  const rel = relative(resolvedRoot, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel))
    throw new CodeWorkspaceError(
      `Refusing to write outside "${resolvedRoot}": "${relPath}".`,
    );
  return candidate;
}

function isDefaultExportTarget(
  workspace: CodeWorkspaceV1,
  resolvedTarget: string,
): boolean {
  const defaultTarget =
    workspace.source.kind === "worktree"
      ? workspace.source.worktreePath
      : workspace.source.kind === "folder"
        ? workspace.source.hostPath
        : undefined;
  if (!defaultTarget) return false;
  return (
    normalizeHostPathForCompare(defaultTarget) ===
    normalizeHostPathForCompare(resolvedTarget)
  );
}

function normalizeHostPathForCompare(value: string): string {
  const resolved = resolve(value).replace(/[\\/]+$/u, "");
  if (process.platform === "win32") return resolved.toLowerCase();
  if (process.platform === "darwin")
    return resolved.normalize("NFC").toLowerCase();
  return resolved;
}

function isRealPathWithinRoot(
  realRoot: string,
  realCandidate: string,
): boolean {
  const normRoot = normalizeHostPathForCompare(realRoot);
  const normCandidate = normalizeHostPathForCompare(realCandidate);
  if (normCandidate === normRoot) return true;
  return normCandidate.startsWith(`${normRoot}${sep}`);
}

async function assertHostTargetContained(
  resolvedRoot: string,
  realRoot: string,
  relPath: string,
): Promise<string> {
  const candidate = assertPathWithinRoot(resolvedRoot, relPath);
  const segments = relPath.split("/").filter(Boolean);
  let current = resolvedRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let info: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      info = await lstat(current);
    } catch {
      break;
    }
    if (info.isSymbolicLink()) {
      throw new CodeWorkspaceError(
        `Refusing to export through symlink or junction at "${relPath}".`,
      );
    }
    const realCurrent = await realpath(current);
    if (!isRealPathWithinRoot(realRoot, realCurrent)) {
      throw new CodeWorkspaceError(
        `Refusing to export outside "${resolvedRoot}": "${relPath}".`,
      );
    }
  }
  return candidate;
}

async function pruneEmptyHostDirs(
  resolvedRoot: string,
  deletedFilePath: string,
): Promise<void> {
  const normRoot = normalizeHostPathForCompare(resolvedRoot);
  let current = dirname(deletedFilePath);
  while (normalizeHostPathForCompare(current) !== normRoot) {
    const rel = relative(resolvedRoot, current);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) break;
    try {
      const entries = await readdir(current);
      if (entries.length > 0) break;
      await rmdir(current);
    } catch {
      break;
    }
    current = dirname(current);
  }
}

function safeParseRemote(
  value: string,
): ReturnType<typeof parseRemote> | undefined {
  try {
    return parseRemote(value);
  } catch {
    return undefined;
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function assertNotGitPath(cleanPath: string): string {
  if (
    cleanPath.split("/").some((segment) => {
      const lower = segment.toLowerCase().replace(/[. ]+$/u, "");
      return lower === ".git" || lower === "git~1";
    })
  )
    throw new CodeWorkspaceError(
      `Refusing to modify internal git metadata path "${cleanPath}".`,
    );
  return cleanPath;
}

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32);
  return cleaned || "workspace";
}

function newWorkspaceId(): string {
  return assertWorkspaceId(`ws_${randomBytes(6).toString("hex")}`);
}

/** A single-quoted shell word. */
export function sh(value: string): string {
  if (value.includes("\0"))
    throw new CodeWorkspaceError("Text cannot contain NUL.");
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

interface GrepOptions {
  readonly path?: string;
  readonly regex?: boolean;
  readonly caseSensitive?: boolean;
  readonly include?: string;
  readonly contextLines?: number;
  readonly maxMatches?: number;
}

function resolveReadScopeOrPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "." || trimmed === "./" || trimmed === ".\\") return ".";
  return assertNotGitPath(assertRelativePath(rawPath));
}

export function assertRelativePath(path: string): string {
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 500 ||
    // eslint-disable-next-line no-control-regex -- intentionally rejects NUL and all ASCII control characters
    /[\u0000-\u001f\u007f]/u.test(path)
  ) {
    throw new CodeWorkspaceError(
      `"${String(path).slice(0, 80)}" is not a path inside the workspace.`,
    );
  }
  const normalized = path.replace(/\\/gu, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) {
    throw new CodeWorkspaceError(
      `"${path.slice(0, 80)}" is not a path inside the workspace.`,
    );
  }
  const stripped = normalized.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
  if (!stripped || stripped.startsWith("/") || /^[A-Za-z]:/u.test(stripped)) {
    throw new CodeWorkspaceError(
      `"${path.slice(0, 80)}" is not a path inside the workspace.`,
    );
  }
  const segments = stripped.split("/");
  if (segments.some((part) => part === "..")) {
    throw new CodeWorkspaceError(
      `"${path.slice(0, 80)}" is not a path inside the workspace.`,
    );
  }
  const collapsed = segments.filter((part) => part !== "" && part !== ".");
  if (collapsed.length === 0 || /^[A-Za-z]:/u.test(collapsed[0]!)) {
    throw new CodeWorkspaceError(
      `"${path.slice(0, 80)}" is not a path inside the workspace.`,
    );
  }
  return collapsed.join("/");
}

function assertCommit(value: string): string {
  if (!/^[a-f0-9]{40}$/u.test(value))
    throw new CodeWorkspaceError("That checkpoint id is invalid.");
  return value;
}

export function assertBranch(value: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/u.test(value) ||
    value.includes("..") ||
    value.endsWith(".lock") ||
    value.endsWith("/")
  )
    throw new CodeWorkspaceError("That branch name is invalid.");
  return value;
}

/** Validated, de-duplicated relative paths of build output to export. */
function normalizeArtifactPaths(input: readonly string[]): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 20)
    throw new CodeWorkspaceError("Give 1 to 20 artifact paths to export.");
  const seen = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== "string")
      throw new CodeWorkspaceError("Artifact paths must be text.");
    let clean: string;
    try {
      clean = assertExportRelativePath(raw)
        .split("/")
        .filter((part) => part !== ".")
        .join("/");
      if (!clean || /^[A-Za-z]:/u.test(clean))
        throw new TypeError("not a relative path");
      clean = assertNotGitPath(assertRelativePath(clean));
    } catch {
      throw new CodeWorkspaceError(
        `"${raw.slice(0, 80)}" is not a valid artifact path inside the workspace.`,
      );
    }
    seen.add(clean);
  }
  return [...seen];
}

function formatArtifactBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function isValidBranchName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    assertBranch(value);
    return true;
  } catch {
    return false;
  }
}

function isValidBranchPattern(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 100) return false;
  if (value.endsWith("/*")) return isValidBranchName(value.slice(0, -2));
  return isValidBranchName(value);
}

/** Stored workspaces, keeping only well-formed entries. */
export function parseCodeWorkspaces(
  records: readonly Record<string, unknown>[],
): CodeWorkspaceV1[] {
  const commit = (value: unknown): value is string =>
    typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
  const text = (value: unknown): value is string =>
    typeof value === "string" && value.length <= 500;
  const hostPathText = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1_000 &&
    !/[\0\r\n]/u.test(value);

  const parseActor = (value: unknown): CheckpointActorV1 | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const raw = value as Record<string, unknown>;
    const kind = raw["kind"];
    if (kind !== "owner" && kind !== "agent" && kind !== "collaborator")
      return undefined;
    const id =
      typeof raw["id"] === "string" && raw["id"].length <= 120
        ? raw["id"]
        : undefined;
    const label =
      typeof raw["label"] === "string" && raw["label"].length <= 120
        ? raw["label"]
        : undefined;
    return {
      kind,
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
    };
  };

  const parseSource = (
    raw: Record<string, unknown> | undefined,
  ): CodeWorkspaceSourceV1 | undefined => {
    if (!raw) return undefined;
    if (raw["kind"] === "clone" && text(raw["url"])) {
      return { kind: "clone", url: raw["url"] };
    }
    if (raw["kind"] === "folder" && text(raw["label"])) {
      const hostPath = hostPathText(raw["hostPath"])
        ? raw["hostPath"]
        : undefined;
      return {
        kind: "folder",
        label: raw["label"],
        ...(hostPath ? { hostPath } : {}),
      };
    }
    if (
      raw["kind"] === "worktree" &&
      text(raw["label"]) &&
      hostPathText(raw["hostRepoPath"]) &&
      hostPathText(raw["worktreePath"]) &&
      isValidBranchName(raw["branch"])
    ) {
      return {
        branch: raw["branch"],
        hostRepoPath: raw["hostRepoPath"],
        kind: "worktree",
        label: raw["label"],
        worktreePath: raw["worktreePath"],
      };
    }
    return undefined;
  };

  return records.flatMap((record): CodeWorkspaceV1[] => {
    const source = parseSource(
      record["source"] as Record<string, unknown> | undefined,
    );
    const checkpoints = record["checkpoints"];
    if (
      typeof record["id"] !== "string" ||
      !/^ws_[a-f0-9]{12}$/u.test(record["id"]) ||
      !commit(record["baseCommit"]) ||
      !text(record["createdAt"]) ||
      !text(record["name"]) ||
      !Array.isArray(checkpoints) ||
      !source
    )
      return [];

    const mode =
      record["mode"] === "direct" ||
      record["mode"] === "sandbox" ||
      record["mode"] === "worktree"
        ? record["mode"]
        : undefined;
    const directHost = record["directHost"] === true ? true : undefined;
    const isDirect =
      mode === "direct" || (mode === "worktree" && directHost === true);
    const rawExecution = record["execution"];
    const execution: CodeExecutionTargetV1 | undefined =
      rawExecution === "host" && isDirect
        ? "host"
        : rawExecution === "sandbox"
          ? "sandbox"
          : rawExecution === undefined
            ? isDirect
              ? "host"
              : undefined
            : isDirect
              ? "sandbox"
              : undefined;
    const isGitRepo =
      typeof record["isGitRepo"] === "boolean"
        ? record["isGitRepo"]
        : undefined;
    const projectId =
      typeof record["projectId"] === "string" &&
      record["projectId"].length > 0 &&
      record["projectId"].length <= 120
        ? record["projectId"]
        : undefined;
    const baseBranch = isValidBranchName(record["baseBranch"])
      ? record["baseBranch"]
      : undefined;
    const baseHeadCommit = commit(record["baseHeadCommit"])
      ? record["baseHeadCommit"]
      : undefined;
    const lastExportedCommit = commit(record["lastExportedCommit"])
      ? record["lastExportedCommit"]
      : undefined;
    const pinnedRemoteUrl =
      typeof record["pinnedRemoteUrl"] === "string"
        ? safeParseRemote(record["pinnedRemoteUrl"])?.url
        : undefined;
    const allowedBranches = Array.isArray(record["allowedBranches"])
      ? record["allowedBranches"].filter(isValidBranchPattern)
      : undefined;
    const nestedGitRepos = Array.isArray(record["nestedGitRepos"])
      ? record["nestedGitRepos"]
          .filter(
            (entry): entry is string =>
              typeof entry === "string" &&
              entry.length > 0 &&
              entry.length <= 200 &&
              !entry.startsWith("/") &&
              !entry.includes("..") &&
              !/[\0\r\n]/u.test(entry),
          )
          .slice(0, MAX_NESTED_GIT_REPOS)
      : undefined;

    return [
      {
        baseCommit: record["baseCommit"],
        ...(baseHeadCommit ? { baseHeadCommit } : {}),
        ...(baseBranch ? { baseBranch } : {}),
        checkpoints: checkpoints.flatMap((entry: unknown): CheckpointV1[] => {
          const value = entry as Record<string, unknown>;
          if (
            !value ||
            !commit(value["commit"]) ||
            !text(value["at"]) ||
            !text(value["label"])
          )
            return [];
          const actor = parseActor(value["actor"]);
          const headBranch = isValidBranchName(value["headBranch"])
            ? value["headBranch"]
            : undefined;
          const headCommit = commit(value["headCommit"])
            ? value["headCommit"]
            : undefined;
          return [
            {
              at: value["at"],
              commit: value["commit"],
              label: value["label"],
              ...(actor ? { actor } : {}),
              ...(headBranch ? { headBranch } : {}),
              ...(headCommit ? { headCommit } : {}),
            },
          ];
        }),
        createdAt: record["createdAt"],
        ...(directHost ? { directHost } : {}),
        id: record["id"],
        ...(isGitRepo !== undefined ? { isGitRepo } : {}),
        ...(lastExportedCommit ? { lastExportedCommit } : {}),
        name: record["name"],
        ...(nestedGitRepos && nestedGitRepos.length > 0
          ? { nestedGitRepos }
          : {}),
        ...(pinnedRemoteUrl ? { pinnedRemoteUrl } : {}),
        source,
        ...(mode ? { mode } : {}),
        ...(projectId ? { projectId } : {}),
        ...(execution ? { execution } : {}),
        ...(allowedBranches && allowedBranches.length > 0
          ? { allowedBranches }
          : {}),
      },
    ];
  });
}

const MISSING_TOOLCHAIN_RE =
  /(?:^|[\s:])(?:node|npm|npx|pnpm|corepack|uv|uvx|pytest|pyright|rg)(?::\s*| )(?:command )?not found/mu;

/** True when a sandbox command failed only because a provisionable tool is missing. */
export function isMissingToolchainFailure(result: {
  readonly exitCode: number | null;
  readonly output: string;
}): boolean {
  return result.exitCode === 127 && MISSING_TOOLCHAIN_RE.test(result.output);
}

function extractPatchTargetPaths(patch: string): string[] {
  const seen = new Set<string>();
  for (const line of patch.split(/\r?\n/u)) {
    const match = /^(?:---|\+\+\+)\s+(?:[ab]\/)?([^\t\r\n]+)/u.exec(line);
    const raw = match?.[1]?.trim();
    if (!raw || raw === "/dev/null") continue;
    try {
      seen.add(assertNotGitPath(assertRelativePath(raw)));
    } catch {
      // Ignore unparseable header paths; patch application validates strictly.
    }
  }
  return [...seen];
}
