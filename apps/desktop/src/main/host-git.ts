import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";

import { convertPatchBodyToCrlf } from "./code-diff.js";
import {
  mergeMacOsPathEntries,
  MACOS_STANDARD_BIN_DIRS,
} from "./macos-path.js";

/*
 * The git steps that need the network (and, for private GitHub repositories,
 * the owner's credential) or direct operation on a granted host repository:
 * fetching, pushing, worktree management, author discovery and patch apply.
 * Network operations run in main, in a fresh bare repository with no user
 * config, no hooks and only the https transport, so nothing a repository
 * contains can run here. The sandbox hands over git objects (a bare clone or
 * bundle going in, a bundle coming out), never code, and never sees the
 * credential: it reaches git through one process's environment and a
 * credential helper scoped to github.com alone.
 */

const CLONE_TIMEOUT_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 3 * 60_000;
const PUSH_TIMEOUT_MS = 3 * 60_000;
const LOCAL_TIMEOUT_MS = 60_000;
const AUTHOR_TIMEOUT_MS = 10_000;
const LS_REMOTE_TIMEOUT_MS = 8_000;

export interface GitRemoteV1 {
  /** "owner/name" when the remote is on github.com. */
  readonly github?: string;
  readonly url: string;
}

export interface HostGitLsRemoteV1 {
  readonly defaultBranch?: string;
  readonly heads: Readonly<Record<string, string>>;
}

export interface HostGitLocalBareCloneV1 {
  readonly defaultRemoteHead?: string;
  readonly dispose: () => Promise<void>;
  readonly originUrl?: string;
  readonly path: string;
}

export interface HostGitFetchedBundleV1 {
  readonly bundle: Buffer;
  readonly refs: readonly { readonly ref: string; readonly commit: string }[];
}

const DEFAULT_GITIGNORE = [
  "# Added by Teyrin when it set up local Git. Edit freely.",
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "node_modules/",
  ".venv/",
  "venv/",
  "__pycache__/",
  "dist/",
  "build/",
  ".DS_Store",
  ".teyrin-worktrees/",
  "",
].join("\n");

export interface HostGitAuthorV1 {
  readonly name: string;
  readonly email: string;
}

export interface HostGitWorktreeV1 {
  readonly branch: string;
  readonly baseCommit: string;
  readonly worktreePath: string;
}

export interface HostGitRunResultV1 {
  readonly exitCode: number;
  readonly output: string;
  readonly truncated: boolean;
}

export type HostGitErrorCodeV1 = "auth_required";

export class HostGitError extends Error {
  public readonly code?: HostGitErrorCodeV1;

  public constructor(message: string, code?: HostGitErrorCodeV1) {
    super(message);
    this.name = "HostGitError";
    if (code !== undefined) this.code = code;
  }
}

const GIT_AUTH_ERROR_RE =
  /authentication failed|could not read username|terminal prompts disabled|repository not found|permission denied|invalid username or token|http basic:\s*access denied|returned error:\s*(?:401|403)\b|\b(?:401|403)\b/iu;

/**
 * Returns true when a git remote error indicates missing or rejected
 * credentials (e.g. a private GitHub repository without a connected token).
 */
export function isGitAuthFailure(errorOrMessage: unknown): boolean {
  if (errorOrMessage instanceof HostGitError) {
    if (errorOrMessage.code === "auth_required") return true;
    return GIT_AUTH_ERROR_RE.test(errorOrMessage.message);
  }
  const text =
    errorOrMessage instanceof Error
      ? errorOrMessage.message
      : typeof errorOrMessage === "string"
        ? errorOrMessage
        : "";
  return Boolean(text) && GIT_AUTH_ERROR_RE.test(text);
}

/** An https remote without credentials; GitHub ssh remotes become https. */
export function parseRemote(value: string): GitRemoteV1 {
  const trimmed = value.trim();
  const ssh =
    /^git@github\.com:([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?$/u.exec(
      trimmed,
    );
  if (ssh) return github(ssh[1]!, ssh[2]!);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new HostGitError("Give the repository's https URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new HostGitError(
      "Only https repository URLs without credentials can be used.",
    );
  if (url.hostname.toLowerCase() === "github.com") {
    const match =
      /^\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/u.exec(
        url.pathname,
      );
    if (!match)
      throw new HostGitError(
        "A GitHub URL looks like https://github.com/owner/name.",
      );
    return github(match[1]!, match[2]!);
  }
  return { url: url.toString().replace(/\/$/u, "") };
}

function github(owner: string, name: string): GitRemoteV1 {
  return {
    github: `${owner}/${name}`,
    url: `https://github.com/${owner}/${name}.git`,
  };
}

function assertHostBranch(value: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/u.test(value) ||
    value.includes("..") ||
    value.endsWith(".lock") ||
    value.endsWith("/")
  )
    throw new HostGitError("That branch name is invalid.");
  return value;
}

export class HostGit {
  public constructor(
    private readonly gitPath = "git",
    private readonly gitArgsPrefix: readonly string[] = [],
  ) {}

  /**
   * Read-only remote head discovery (`git ls-remote --heads --symref` plus
   * `HEAD` symref). Sends zero local code, never touches a host repo, and
   * scopes any GitHub credential strictly to `github.com` in main.
   */
  async lsRemote(
    remote: GitRemoteV1,
    options: {
      readonly signal?: AbortSignal;
      readonly token?: string;
    } = {},
  ): Promise<HostGitLsRemoteV1> {
    const githubToken = remote.github ? options.token : undefined;
    const scratch = await this.#scratch();
    try {
      const output = await this.#git(
        scratch.path,
        ["ls-remote", "--symref", "--", remote.url, "HEAD", "refs/heads/*"],
        {
          maxOutputBytes: 256 * 1024,
          scratch: scratch.path,
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: LS_REMOTE_TIMEOUT_MS,
          ...(githubToken ? { token: githubToken } : {}),
        },
      );
      return parseLsRemoteOutput(output);
    } catch (error) {
      if (isGitAuthFailure(error)) {
        const message =
          error instanceof Error
            ? error.message
            : "Git authentication required.";
        throw new HostGitError(message, "auth_required");
      }
      throw error;
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * Runs a strictly local, hardened git command inside a granted host folder
   * or worktree using `localGitEnvironment` (no hooks, no fsmonitor, no
   * external diff/filters, no SSH, no network protocols). Never throws on
   * non-zero exit code; callers inspect `exitCode` and `output`.
   */
  async runLocalGit(
    hostPath: string,
    args: readonly string[],
    options: {
      readonly fallbackAuthor?: HostGitAuthorV1;
      readonly indexFile?: string;
      readonly input?: Buffer;
      readonly maxOutputBytes?: number;
      readonly safeDirectories?: readonly string[];
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<HostGitRunResultV1> {
    const resolved = resolve(hostPath);
    const scratch = await this.#scratch(options.fallbackAuthor, true);
    try {
      const baseEnv = localGitEnvironment(
        scratch.path,
        options.safeDirectories ?? [resolved],
      );
      const env: NodeJS.ProcessEnv = options.indexFile
        ? { ...baseEnv, GIT_INDEX_FILE: options.indexFile }
        : baseEnv;
      return await this.#gitRaw(resolved, args, {
        env,
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.maxOutputBytes !== undefined
          ? { maxOutputBytes: options.maxOutputBytes }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: options.timeoutMs ?? LOCAL_TIMEOUT_MS,
      });
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * Reads a host git repository's configured `origin` remote URL read-only.
   * Returns `undefined` when no origin remote exists.
   */
  async readHostRemoteUrl(hostRepoPath: string): Promise<string | undefined> {
    const resolved = resolve(hostRepoPath);
    try {
      const info = await stat(resolved);
      if (!info.isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    const scratch = await this.#scratch();
    try {
      const output = (
        await this.#git(resolved, ["remote", "get-url", "origin"], {
          localOnly: true,
          safeDirectories: [resolved],
          scratch: scratch.path,
          timeoutMs: AUTHOR_TIMEOUT_MS,
        })
      ).trim();
      return output || undefined;
    } catch {
      return undefined;
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * Creates a local bare snapshot of a granted host repository's branches and
   * `refs/remotes/origin/*` refs into a temporary folder so worktree workspaces
   * preserve full git history, branches, and remote-tracking refs inside the
   * sandbox without copying a Windows `.git` pointer file.
   */
  async cloneLocalBare(
    hostRepoPath: string,
    options: {
      readonly headBranch: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<HostGitLocalBareCloneV1> {
    const validBranch = assertHostBranch(options.headBranch);
    const resolvedRepo = resolve(hostRepoPath);
    if (!(await this.isGitRepository(resolvedRepo)))
      throw new HostGitError(`"${resolvedRepo}" is not a git repository.`);
    const scratch = await this.#scratch();
    const target = join(scratch.path, "repo.git");
    const safeDirectories = [resolvedRepo, target];
    try {
      await this.#git(scratch.path, ["init", "--bare", "--quiet", target], {
        localOnly: true,
        safeDirectories,
        scratch: scratch.path,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: LOCAL_TIMEOUT_MS,
      });
      await this.#git(
        target,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--",
          resolvedRepo,
          "+refs/heads/*:refs/heads/*",
          "+refs/remotes/origin/*:refs/remotes/origin/*",
        ],
        {
          allowFileProtocol: true,
          localOnly: true,
          safeDirectories,
          scratch: scratch.path,
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: CLONE_TIMEOUT_MS,
        },
      );
      await this.#git(
        target,
        ["symbolic-ref", "HEAD", `refs/heads/${validBranch}`],
        {
          localOnly: true,
          safeDirectories,
          scratch: scratch.path,
          timeoutMs: AUTHOR_TIMEOUT_MS,
        },
      );
      let defaultRemoteHead: string | undefined;
      try {
        const symref = (
          await this.#git(
            resolvedRepo,
            ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"],
            {
              localOnly: true,
              safeDirectories,
              scratch: scratch.path,
              timeoutMs: AUTHOR_TIMEOUT_MS,
            },
          )
        ).trim();
        if (symref.startsWith("refs/remotes/origin/")) {
          defaultRemoteHead = symref;
          await this.#git(
            target,
            ["symbolic-ref", "refs/remotes/origin/HEAD", symref],
            {
              localOnly: true,
              safeDirectories,
              scratch: scratch.path,
              timeoutMs: AUTHOR_TIMEOUT_MS,
            },
          ).catch(() => undefined);
        }
      } catch {
        // Optional remote HEAD symref.
      }
      let originUrl: string | undefined;
      try {
        const rawOrigin = (
          await this.#git(resolvedRepo, ["remote", "get-url", "origin"], {
            localOnly: true,
            safeDirectories,
            scratch: scratch.path,
            timeoutMs: AUTHOR_TIMEOUT_MS,
          })
        ).trim();
        if (rawOrigin) originUrl = rawOrigin;
      } catch {
        // No origin configured.
      }
      return {
        ...(defaultRemoteHead ? { defaultRemoteHead } : {}),
        dispose: scratch.dispose,
        ...(originUrl ? { originUrl } : {}),
        path: target,
      };
    } catch (error) {
      await scratch.dispose();
      throw error;
    }
  }

  /**
   * A shallow bare clone of one branch into a new temporary folder, which the
   * caller copies into the sandbox and then removes with `dispose`.
   */
  async cloneBare(
    remote: GitRemoteV1,
    options: {
      readonly branch?: string;
      readonly signal?: AbortSignal;
      readonly token?: string;
    },
  ): Promise<{ readonly dispose: () => Promise<void>; readonly path: string }> {
    const branch = options.branch
      ? assertHostBranch(options.branch)
      : undefined;
    const scratch = await this.#scratch();
    const target = join(scratch.path, "repo.git");
    const githubToken = remote.github ? options.token : undefined;
    try {
      await this.#git(
        scratch.path,
        [
          "clone",
          "--bare",
          "--single-branch",
          "--no-tags",
          "--depth",
          "50",
          ...(branch ? ["--branch", branch] : []),
          "--",
          remote.url,
          target,
        ],
        {
          scratch: scratch.path,
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: CLONE_TIMEOUT_MS,
          ...(githubToken ? { token: githubToken } : {}),
        },
      );
    } catch (error) {
      await scratch.dispose();
      throw error;
    }
    return { dispose: scratch.dispose, path: target };
  }

  /**
   * Fetches remote refs into a scratch bare repository and packs them into a
   * git bundle buffer that can be imported safely into the sandbox without
   * credentials ever touching WSL.
   */
  async fetchBundle(input: {
    readonly remote: GitRemoteV1;
    readonly branch?: string;
    readonly signal?: AbortSignal;
    readonly token?: string;
  }): Promise<HostGitFetchedBundleV1> {
    const branch = input.branch ? assertHostBranch(input.branch) : undefined;
    const githubToken = input.remote.github ? input.token : undefined;
    const scratch = await this.#scratch();
    try {
      const repo = join(scratch.path, "fetch.git");
      const bundlePath = join(scratch.path, "fetched.bundle");
      const run = (args: readonly string[], cwd = repo) =>
        this.#git(cwd, args, {
          scratch: scratch.path,
          timeoutMs: FETCH_TIMEOUT_MS,
          ...(input.signal ? { signal: input.signal } : {}),
          ...(githubToken ? { token: githubToken } : {}),
        });
      await run(["init", "--bare", "--quiet", repo], scratch.path);
      const refspec = branch
        ? `refs/heads/${branch}:refs/heads/${branch}`
        : "+refs/heads/*:refs/heads/*";
      await run([
        "fetch",
        "--quiet",
        "--no-tags",
        "--depth",
        "50",
        "--",
        input.remote.url,
        refspec,
      ]);
      const refsOutput = await run([
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/heads",
      ]);
      const refs = refsOutput
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
        .flatMap((line) => {
          const [ref, commit] = line.split(" ");
          return ref && commit && /^[a-f0-9]{40}$/u.test(commit)
            ? [{ ref, commit }]
            : [];
        });
      if (refs.length === 0) {
        return { bundle: Buffer.alloc(0), refs: [] };
      }
      await run([
        "bundle",
        "create",
        bundlePath,
        ...refs.map((entry) => entry.ref),
      ]);
      const bundle = await readFile(bundlePath);
      return { bundle, refs };
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * Pushes `branch` from a bundle made in the sandbox to any valid HTTPS
   * remote. The GitHub token is wired strictly when `remote.github` is set.
   */
  async pushBundle(input: {
    readonly basis?: string;
    readonly branch: string;
    readonly bundle: Buffer;
    readonly remote: GitRemoteV1;
    readonly signal?: AbortSignal;
    readonly token?: string;
  }): Promise<string> {
    const branch = assertHostBranch(input.branch);
    const githubToken = input.remote.github ? input.token : undefined;
    const scratch = await this.#scratch();
    try {
      const repo = join(scratch.path, "push.git");
      const bundle = join(scratch.path, "branch.bundle");
      await writeFile(bundle, input.bundle);
      const run = (args: readonly string[], cwd = repo) =>
        this.#git(cwd, args, {
          scratch: scratch.path,
          timeoutMs: PUSH_TIMEOUT_MS,
          ...(input.signal ? { signal: input.signal } : {}),
          ...(githubToken ? { token: githubToken } : {}),
        });
      await run(["init", "--bare", "--quiet", repo], scratch.path);
      if (input.basis)
        await run([
          "fetch",
          "--quiet",
          "--depth",
          "1",
          "--",
          input.remote.url,
          input.basis,
        ]);
      await run([
        "fetch",
        "--quiet",
        "--",
        bundle,
        `refs/heads/${branch}:refs/heads/${branch}`,
      ]);
      const output = await run([
        "push",
        "--porcelain",
        "--no-verify",
        "--",
        input.remote.url,
        `refs/heads/${branch}:refs/heads/${branch}`,
      ]);
      return output.trim();
    } finally {
      await scratch.dispose();
    }
  }

  /** Checks whether `hostPath` is inside a git working tree. */
  async isGitRepository(hostPath: string): Promise<boolean> {
    const resolved = resolve(hostPath);
    try {
      const info = await stat(resolved);
      if (!info.isDirectory()) return false;
    } catch {
      return false;
    }
    const scratch = await this.#scratch();
    try {
      const output = await this.#git(
        resolved,
        ["rev-parse", "--is-inside-work-tree"],
        {
          localOnly: true,
          safeDirectories: [resolved],
          scratch: scratch.path,
          timeoutMs: AUTHOR_TIMEOUT_MS,
        },
      );
      return output.trim() === "true";
    } catch {
      return false;
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * Reads the owner's configured `user.name` and `user.email` read-only with
   * safe environment flags (no hooks, no prompts, no network).
   */
  async readHostGitAuthor(
    hostPath?: string,
  ): Promise<HostGitAuthorV1 | undefined> {
    const scratch = await this.#scratch();
    try {
      let cwd = scratch.path;
      const safeDirectories: string[] = [];
      if (hostPath) {
        const candidate = resolve(hostPath);
        try {
          const info = await stat(candidate);
          if (info.isDirectory()) {
            cwd = candidate;
            safeDirectories.push(candidate);
          }
        } catch {
          // Fall back to global config when hostPath is absent.
        }
      }
      const env = readOnlyConfigEnvironment(scratch.path, safeDirectories);
      const readKey = async (key: string): Promise<string> => {
        try {
          return (
            await this.#git(cwd, ["config", "--get", key], {
              env,
              scratch: scratch.path,
              timeoutMs: AUTHOR_TIMEOUT_MS,
            })
          ).trim();
        } catch {
          return "";
        }
      };
      const [name, email] = await Promise.all([
        readKey("user.name"),
        readKey("user.email"),
      ]);
      if (!name || !email || /[\0\r\n]/u.test(name) || /[\0\r\n]/u.test(email))
        return undefined;
      return { name, email };
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * Turns a granted folder into a local Git repository with one starting
   * commit, so Orchestrate can branch from it. Nothing is pushed and no
   * remote is added. A missing .gitignore gets safe defaults first, so
   * secrets (.env files, keys) and dependency folders stay out of history.
   */
  async initLocalRepository(
    hostPath: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly commit: string }> {
    const resolved = resolve(hostPath);
    if (await this.isGitRepository(resolved)) {
      throw new HostGitError("The folder is already a Git repository.");
    }
    const ignorePath = join(resolved, ".gitignore");
    try {
      await stat(ignorePath);
    } catch {
      await writeFile(ignorePath, DEFAULT_GITIGNORE, {
        encoding: "utf8",
        flag: "wx",
      });
    }
    const author = (await this.readHostGitAuthor(resolved)) ?? {
      email: "teyrin@localhost",
      name: "Teyrin",
    };
    const run = async (args: readonly string[]) => {
      const result = await this.runLocalGit(resolved, args, {
        fallbackAuthor: author,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: 120_000,
      });
      if (result.exitCode !== 0) {
        throw new HostGitError(
          `git ${args[0]} failed: ${result.output.trim().slice(0, 300)}`,
        );
      }
      return result.output;
    };
    await run(["init", "--quiet", "--initial-branch=main"]);
    await run(["add", "--all"]);
    await run([
      "commit",
      "--quiet",
      "--allow-empty",
      "--no-verify",
      "-m",
      "Starting point (set up by Teyrin)",
    ]);
    return { commit: (await run(["rev-parse", "HEAD"])).trim() };
  }

  /**
   * Creates a dedicated branch and worktree inside a granted host git
   * repository via `git worktree add -b <branchName> -- <worktreePath> HEAD`.
   */
  async createHostWorktree(
    repoPath: string,
    worktreePath: string,
    branchName: string,
  ): Promise<HostGitWorktreeV1> {
    const validBranch = assertHostBranch(branchName);
    const resolvedRepo = resolve(repoPath);
    const resolvedWorktree = resolve(worktreePath);
    if (!(await this.isGitRepository(resolvedRepo)))
      throw new HostGitError(`"${resolvedRepo}" is not a git repository.`);
    if (
      normalizeForCompare(resolvedRepo) ===
      normalizeForCompare(resolvedWorktree)
    )
      throw new HostGitError(
        "Worktree path must be distinct from the repository root.",
      );
    await mkdir(dirname(resolvedWorktree), { recursive: true });
    const scratch = await this.#scratch(undefined, true);
    try {
      const safeDirectories = [resolvedRepo, resolvedWorktree];
      if (isTeyrinWorktreePath(resolvedWorktree)) {
        await this.#ensureWorktreeExcluded(
          resolvedRepo,
          scratch.path,
          safeDirectories,
        );
      }
      await this.#git(
        resolvedRepo,
        ["worktree", "add", "-b", validBranch, "--", resolvedWorktree, "HEAD"],
        {
          localOnly: true,
          safeDirectories,
          scratch: scratch.path,
          timeoutMs: LOCAL_TIMEOUT_MS,
        },
      );
      const baseCommit = (
        await this.#git(resolvedWorktree, ["rev-parse", "HEAD"], {
          localOnly: true,
          safeDirectories,
          scratch: scratch.path,
          timeoutMs: AUTHOR_TIMEOUT_MS,
        })
      ).trim();
      if (!/^[a-f0-9]{40}$/u.test(baseCommit))
        throw new HostGitError(
          "Could not determine the base commit of the new worktree.",
        );
      return {
        branch: validBranch,
        baseCommit,
        worktreePath: resolvedWorktree,
      };
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * Removes a Teyrin-created worktree safely via `git worktree remove --force`.
   * Refuses to remove the main worktree or any non-Teyrin path.
   */
  async removeHostWorktree(
    repoPath: string,
    worktreePath: string,
  ): Promise<void> {
    const resolvedRepo = resolve(repoPath);
    const resolvedWorktree = resolve(worktreePath);
    if (
      canonicalForCompare(resolvedRepo) ===
        canonicalForCompare(resolvedWorktree) ||
      !isTeyrinWorktreePath(resolvedWorktree)
    )
      throw new HostGitError(
        "Refusing to remove a path that is not a Teyrin-managed worktree.",
      );
    const scratch = await this.#scratch();
    const safeDirectories = [resolvedRepo, resolvedWorktree];
    try {
      const listOutput = await this.#git(
        resolvedRepo,
        ["worktree", "list", "--porcelain"],
        {
          localOnly: true,
          safeDirectories,
          scratch: scratch.path,
          timeoutMs: AUTHOR_TIMEOUT_MS,
        },
      );
      const listed = parseWorktreeList(listOutput);
      const primary = listed[0];
      // git lists real paths (macOS /private/var, Windows long names) while
      // callers may hold a symlinked or 8.3 short path to the same folder.
      const target = canonicalForCompare(resolvedWorktree);
      if (primary && canonicalForCompare(primary) === target)
        throw new HostGitError("Refusing to remove the primary repository.");
      const isRegistered = listed
        .slice(1)
        .some((entry) => canonicalForCompare(entry) === target);
      if (!isRegistered)
        throw new HostGitError(
          `"${resolvedWorktree}" is not a registered worktree of this repository.`,
        );
      await this.#git(
        resolvedRepo,
        ["worktree", "remove", "--force", "--", resolvedWorktree],
        {
          localOnly: true,
          safeDirectories,
          scratch: scratch.path,
          timeoutMs: LOCAL_TIMEOUT_MS,
        },
      );
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * Applies a unified diff patch to a granted host git repository or worktree
   * via `git apply --whitespace=nowarn --recount`. Handles Windows CRLF ↔ LF
   * mismatches gracefully and supports `--check` dry-run.
   */
  async applyPatchToHost(
    hostPath: string,
    patch: Buffer,
    options: {
      readonly checkOnly?: boolean;
      readonly reverse?: boolean;
      readonly safeDirectories?: readonly string[];
    } = {},
  ): Promise<string> {
    const resolved = resolve(hostPath);
    if (!(await this.isGitRepository(resolved)))
      throw new HostGitError(`"${resolved}" is not a git repository.`);
    const scratch = await this.#scratch(undefined, true);
    const safeDirectories = options.safeDirectories ?? [resolved];
    const baseArgs = [
      "-c",
      "core.autocrlf=false",
      "apply",
      ...(options.reverse ? ["-R"] : []),
      ...(options.checkOnly ? ["--check"] : []),
      "--whitespace=nowarn",
      "--recount",
      "--verbose",
    ];
    const runApply = (args: readonly string[], input: Buffer) =>
      this.#git(resolved, args, {
        input,
        localOnly: true,
        safeDirectories,
        scratch: scratch.path,
        timeoutMs: LOCAL_TIMEOUT_MS,
      });
    try {
      try {
        const output = await runApply([...baseArgs, "-"], patch);
        return (
          output.trim() ||
          (options.checkOnly ? "Clean apply." : "Patch applied.")
        );
      } catch (firstError) {
        // Fallback for CRLF <-> LF mismatches between Linux WSL and Windows host repos.
        const rawText = patch.toString("utf8");
        const hasBinary = rawText.includes("\nGIT binary patch\n");
        const candidates: { args: readonly string[]; input: Buffer }[] = [];
        const crlfAdapted = convertPatchBodyToCrlf(rawText);
        if (crlfAdapted !== rawText) {
          candidates.push({
            args: [...baseArgs, "-"],
            input: Buffer.from(crlfAdapted, "utf8"),
          });
        }
        if (!hasBinary && rawText.includes("\r\n")) {
          const lfAdapted = rawText.replace(/\r\n/gu, "\n");
          if (lfAdapted !== rawText) {
            candidates.push({
              args: [...baseArgs, "-"],
              input: Buffer.from(lfAdapted, "utf8"),
            });
          }
        }
        candidates.push({
          args: [...baseArgs, "--ignore-space-change", "-"],
          input: patch,
        });
        for (const candidate of candidates) {
          try {
            const output = await runApply(candidate.args, candidate.input);
            return (
              output.trim() ||
              (options.checkOnly ? "Clean apply." : "Patch applied.")
            );
          } catch {
            // Try next line-ending fallback.
          }
        }
        throw firstError;
      }
    } finally {
      await scratch.dispose();
    }
  }

  async #ensureWorktreeExcluded(
    resolvedRepo: string,
    scratch: string,
    safeDirectories: readonly string[],
  ): Promise<void> {
    try {
      const commonDirRaw = (
        await this.#git(resolvedRepo, ["rev-parse", "--git-common-dir"], {
          localOnly: true,
          safeDirectories,
          scratch,
          timeoutMs: AUTHOR_TIMEOUT_MS,
        })
      ).trim();
      if (!commonDirRaw) return;
      const commonDir = isAbsolute(commonDirRaw)
        ? resolve(commonDirRaw)
        : resolve(resolvedRepo, commonDirRaw);
      const infoDir = join(commonDir, "info");
      const excludePath = join(infoDir, "exclude");
      await mkdir(infoDir, { recursive: true });
      let existing = "";
      try {
        existing = await readFile(excludePath, "utf8");
      } catch {
        // Exclude file does not exist yet.
      }
      const hasEntry = existing
        .split(/\r?\n/u)
        .some((line) => line.trim() === ".teyrin-worktrees/");
      if (!hasEntry) {
        const prefix =
          existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
        await writeFile(
          excludePath,
          `${existing}${prefix}.teyrin-worktrees/\n`,
          "utf8",
        );
      }
    } catch {
      // Best-effort hygiene; never block worktree creation.
    }
  }

  #safeGlobalCoreCache:
    | {
        readonly at: number;
        readonly key: string;
        readonly value: {
          readonly autocrlf?: string;
          readonly eol?: string;
          readonly excludesFile?: string;
        };
      }
    | undefined;

  async #readSafeGlobalCoreSettings(scratch: string): Promise<{
    readonly autocrlf?: string;
    readonly eol?: string;
    readonly excludesFile?: string;
  }> {
    const cacheKey = [
      process.env.GIT_CONFIG_GLOBAL ?? "",
      process.env.GIT_CONFIG_SYSTEM ?? "",
      process.env.GIT_CONFIG_NOSYSTEM ?? "",
      process.env.XDG_CONFIG_HOME ?? "",
      process.env.HOME ?? "",
      process.env.USERPROFILE ?? "",
    ].join("\0");
    const now = Date.now();
    if (
      this.#safeGlobalCoreCache &&
      this.#safeGlobalCoreCache.key === cacheKey &&
      now - this.#safeGlobalCoreCache.at < 30_000
    ) {
      return this.#safeGlobalCoreCache.value;
    }
    const env = readOnlyConfigEnvironment(scratch);
    const readKey = async (
      args: readonly string[],
    ): Promise<string | undefined> => {
      try {
        const res = await this.#gitRaw(scratch, args, {
          env,
          maxOutputBytes: 4_096,
          timeoutMs: AUTHOR_TIMEOUT_MS,
        });
        if (res.exitCode !== 0) return undefined;
        const val = res.output.trim();
        return val.length > 0 ? val : undefined;
      } catch {
        return undefined;
      }
    };
    const [rawAutocrlf, rawEol, rawExcludes] = await Promise.all([
      readKey(["config", "--get", "core.autocrlf"]),
      readKey(["config", "--get", "core.eol"]),
      readKey(["config", "--path", "--get", "core.excludesFile"]),
    ]);
    const autocrlfNorm = rawAutocrlf?.toLowerCase();
    const autocrlf =
      autocrlfNorm === "true" ||
      autocrlfNorm === "false" ||
      autocrlfNorm === "input"
        ? autocrlfNorm
        : undefined;
    const eolNorm = rawEol?.toLowerCase();
    const eol =
      eolNorm === "lf" || eolNorm === "crlf" || eolNorm === "native"
        ? eolNorm
        : undefined;

    const candidateExcludes: string[] = [];
    if (rawExcludes && !/[\r\n\0]/u.test(rawExcludes)) {
      candidateExcludes.push(rawExcludes);
    } else {
      if (process.env.XDG_CONFIG_HOME) {
        candidateExcludes.push(
          join(process.env.XDG_CONFIG_HOME, "git", "ignore"),
        );
      }
      const home = process.env.HOME ?? process.env.USERPROFILE;
      if (home) {
        candidateExcludes.push(join(home, ".config", "git", "ignore"));
      }
    }
    let excludesFile: string | undefined;
    for (const candidate of candidateExcludes) {
      if (/[\r\n\0]/u.test(candidate)) continue;
      try {
        const info = await stat(candidate);
        if (info.isFile()) {
          excludesFile = candidate.replace(/\\/gu, "/");
          break;
        }
      } catch {
        // Ignore missing default ignore files.
      }
    }
    const resolved = {
      ...(autocrlf ? { autocrlf } : {}),
      ...(eol ? { eol } : {}),
      ...(excludesFile ? { excludesFile } : {}),
    };
    this.#safeGlobalCoreCache = { at: now, key: cacheKey, value: resolved };
    return resolved;
  }

  async #scratch(
    fallbackAuthor?: HostGitAuthorV1,
    includeSafeCore = false,
  ): Promise<{
    readonly dispose: () => Promise<void>;
    readonly path: string;
  }> {
    const path = await mkdtemp(join(tmpdir(), "teyrin-git-"));
    await mkdir(join(path, "hooks"));
    const safeCore = includeSafeCore
      ? await this.#readSafeGlobalCoreSettings(path)
      : {};
    const sections: string[] = [];
    if (fallbackAuthor) {
      sections.push(
        `[user]\n\tname = ${fallbackAuthor.name.replace(/[\r\n\0]/gu, " ")}\n\temail = ${fallbackAuthor.email.replace(/[\r\n\0\s]/gu, "")}\n`,
      );
    }
    const coreLines: string[] = [];
    if (safeCore.autocrlf) coreLines.push(`\tautocrlf = ${safeCore.autocrlf}`);
    if (safeCore.eol) coreLines.push(`\teol = ${safeCore.eol}`);
    if (safeCore.excludesFile) {
      coreLines.push(`\texcludesFile = ${safeCore.excludesFile}`);
    }
    if (coreLines.length > 0) {
      sections.push(`[core]\n${coreLines.join("\n")}\n`);
    }
    await writeFile(join(path, "gitconfig"), sections.join(""));
    return { dispose: () => rm(path, { force: true, recursive: true }), path };
  }

  #gitRaw(
    cwd: string,
    args: readonly string[],
    options: {
      readonly env: NodeJS.ProcessEnv;
      readonly input?: Buffer;
      readonly maxOutputBytes?: number;
      readonly signal?: AbortSignal;
      readonly timeoutMs: number;
      readonly token?: string;
    },
  ): Promise<HostGitRunResultV1> {
    const maxOutput = options.maxOutputBytes ?? 16_000;
    return new Promise((resolvePromise, reject) => {
      const child = spawn(this.gitPath, [...this.gitArgsPrefix, ...args], {
        cwd,
        env: options.env,
        stdio:
          options.input !== undefined
            ? (["pipe", "pipe", "pipe"] as const)
            : (["ignore", "pipe", "pipe"] as const),
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      const collect = (chunk: Buffer) => {
        if (totalBytes >= maxOutput) {
          truncated = true;
          return;
        }
        const remaining = maxOutput - totalBytes;
        if (chunk.byteLength > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes = maxOutput;
          truncated = true;
        } else {
          chunks.push(chunk);
          totalBytes += chunk.byteLength;
        }
      };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      const kill = () => child.kill();
      const timer = setTimeout(kill, options.timeoutMs);
      options.signal?.addEventListener("abort", kill, { once: true });
      child.on("error", (error) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", kill);
        const rawError = error as NodeJS.ErrnoException;
        const missingMessage =
          process.platform === "darwin"
            ? "Git is needed for this; install Xcode Command Line Tools or Git and try again."
            : "Git for Windows is needed for this; install it and try again.";
        reject(
          new HostGitError(
            rawError.code === "ENOENT"
              ? missingMessage
              : "Git could not be started.",
          ),
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", kill);
        const raw = Buffer.concat(chunks).toString("utf8");
        const clean = scrub(raw, options.token);
        resolvePromise({
          exitCode: code ?? 1,
          output: clean,
          truncated,
        });
      });
      if (options.input !== undefined && child.stdin) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(options.input);
      }
    });
  }

  async #git(
    cwd: string,
    args: readonly string[],
    options: {
      readonly allowFileProtocol?: boolean;
      readonly env?: NodeJS.ProcessEnv;
      readonly input?: Buffer;
      readonly localOnly?: boolean;
      readonly maxOutputBytes?: number;
      readonly safeDirectories?: readonly string[];
      readonly scratch: string;
      readonly signal?: AbortSignal;
      readonly timeoutMs: number;
      readonly token?: string;
    },
  ): Promise<string> {
    const env =
      options.env ??
      (options.localOnly
        ? localGitEnvironment(
            options.scratch,
            options.safeDirectories ?? [cwd],
            { allowFileProtocol: options.allowFileProtocol === true },
          )
        : gitEnvironment(options.scratch, options.token));
    const result = await this.#gitRaw(cwd, args, {
      env,
      ...(options.input !== undefined ? { input: options.input } : {}),
      ...(options.maxOutputBytes !== undefined
        ? { maxOutputBytes: options.maxOutputBytes }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs,
      ...(options.token ? { token: options.token } : {}),
    });
    if (result.exitCode === 0) return result.output;
    throw new HostGitError(
      `git ${args[0]} failed: ${result.output.trim().slice(-600) || `exit ${result.exitCode}`}`,
    );
  }
}

const REPO_EXECUTION_HARDENING: readonly [string, string][] = [
  ["core.fsmonitor", "false"],
  ["core.sshCommand", "false"],
  ["core.attributesFile", "/dev/null"],
  ["diff.external", ""],
  ["filter.lfs.smudge", ""],
  ["filter.lfs.clean", ""],
  ["filter.lfs.process", ""],
];

function hostGitPathValue(
  rawPath: string | undefined = process.env.PATH,
): string {
  return process.platform === "darwin"
    ? mergeMacOsPathEntries(rawPath, MACOS_STANDARD_BIN_DIRS)
    : (rawPath ?? "");
}

/**
 * Only what git needs: no user or system config, no prompts, https only,
 * hooks pointed at an empty folder, and the credential (if any) offered to
 * github.com alone.
 */
export function gitEnvironment(
  scratch: string,
  token?: string,
): NodeJS.ProcessEnv {
  const config: [string, string][] = [
    ["core.hooksPath", join(scratch, "hooks")],
    ...REPO_EXECUTION_HARDENING,
    ["protocol.allow", "never"],
    ["protocol.https.allow", "always"],
    ["credential.helper", ""],
    ["http.followRedirects", "false"],
    ["fetch.fsckObjects", "true"],
  ];
  if (token)
    config.push([
      "credential.https://github.com.helper",
      `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$TEYRIN_GIT_TOKEN"; }; f`,
    ]);
  const env: NodeJS.ProcessEnv = {
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: String(config.length),
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    HOME: scratch,
    PATH: hostGitPathValue(),
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }
      : {}),
    TEMP: scratch,
    TMP: scratch,
    ...(token ? { TEYRIN_GIT_TOKEN: token } : {}),
  };
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/**
 * Local-only isolated environment: no hooks, no fsmonitor/filters/external diff,
 * no network protocols, no prompts, and safe.directory scoped strictly to the
 * granted repository path(s).
 */
export function localGitEnvironment(
  scratch: string,
  safeDirectories: readonly string[] = [],
  options: { readonly allowFileProtocol?: boolean } = {},
): NodeJS.ProcessEnv {
  const config: [string, string][] = [
    ["core.hooksPath", join(scratch, "hooks")],
    ...REPO_EXECUTION_HARDENING,
    ["protocol.allow", "never"],
    ...(options.allowFileProtocol
      ? ([["protocol.file.allow", "always"]] as [string, string][])
      : []),
    ["credential.helper", ""],
    ...uniqueSafeDirectories(safeDirectories).map((dir): [string, string] => [
      "safe.directory",
      dir,
    ]),
  ];
  const env: NodeJS.ProcessEnv = {
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: String(config.length),
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    HOME: scratch,
    PATH: hostGitPathValue(),
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }
      : {}),
    TEMP: scratch,
    TMP: scratch,
  };
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/**
 * Read-only environment that preserves the owner's HOME/USERPROFILE so git can
 * read their configured `user.name`/`user.email`, while disabling hooks,
 * repo commands, prompts and network transports.
 */
function readOnlyConfigEnvironment(
  scratch: string,
  safeDirectories: readonly string[] = [],
): NodeJS.ProcessEnv {
  const config: [string, string][] = [
    ["core.hooksPath", join(scratch, "hooks")],
    ...REPO_EXECUTION_HARDENING,
    ["protocol.allow", "never"],
    ...uniqueSafeDirectories(safeDirectories).map((dir): [string, string] => [
      "safe.directory",
      dir,
    ]),
  ];
  const env: NodeJS.ProcessEnv = {
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: String(config.length),
    GIT_TERMINAL_PROMPT: "0",
    PATH: hostGitPathValue(),
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }
      : {}),
    TEMP: scratch,
    TMP: scratch,
    ...(process.env.GIT_CONFIG_GLOBAL
      ? { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL }
      : {}),
    ...(process.env.GIT_CONFIG_SYSTEM
      ? { GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM }
      : {}),
    ...(process.env.GIT_CONFIG_NOSYSTEM
      ? { GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
      : {}),
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.USERPROFILE
      ? { USERPROFILE: process.env.USERPROFILE }
      : {}),
    ...(process.env.XDG_CONFIG_HOME
      ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
      : {}),
  };
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

function uniqueSafeDirectories(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of paths) {
    if (!raw || raw === "*" || /[\0\r\n]/u.test(raw)) continue;
    const normalized = resolve(raw).replace(/\\/gu, "/").replace(/\/+$/u, "");
    if (!normalized) continue;
    const key = normalizeGitPathForCompare(normalized);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(normalized);
    }
  }
  return result;
}

function isTeyrinWorktreePath(worktreePath: string): boolean {
  const normalized = worktreePath.replace(/\\/gu, "/");
  if (
    /(?:^|\/)(?:\.teyrin-worktrees|teyrin-worktrees)(?:\/|$)/iu.test(normalized)
  )
    return true;
  const leaf = basename(worktreePath);
  return /^teyrin-/iu.test(leaf) || /^ws_[a-f0-9]{12}$/iu.test(leaf);
}

function parseWorktreeList(output: string): string[] {
  const entries: string[] = [];
  for (const line of output.split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      entries.push(resolve(line.slice("worktree ".length).trim()));
    }
  }
  return entries;
}

export function normalizeGitPathForCompare(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const source = platform === process.platform ? resolve(path) : path;
    const normalized = win32.normalize(source).replace(/\\/gu, "/");
    const root = win32.parse(source).root.replace(/\\/gu, "/");
    return (
      normalized === root ? normalized : normalized.replace(/\/+$/u, "")
    ).toLowerCase();
  }
  const full = platform === process.platform ? resolve(path) : path;
  const resolved = full === "/" ? full : full.replace(/\/+$/u, "");
  if (platform === "darwin") return resolved.normalize("NFC").toLowerCase();
  return resolved;
}

function normalizeForCompare(path: string): string {
  return normalizeGitPathForCompare(path);
}

/** Compares paths by the folder they name, following symlinks and short names. */
export function canonicalForCompare(path: string): string {
  let real = resolve(path);
  try {
    real = realpathSync.native(real);
  } catch {
    // A path that no longer exists compares as written.
  }
  return normalizeForCompare(real);
}

function parseLsRemoteOutput(output: string): HostGitLsRemoteV1 {
  const heads: Record<string, string> = {};
  let defaultBranch: string | undefined;
  let headSha: string | undefined;

  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const symrefMatch = /^ref:\s+refs\/heads\/(.+)\tHEAD$/u.exec(line);
    if (symrefMatch) {
      defaultBranch = symrefMatch[1]!.trim();
      continue;
    }
    const headMatch = /^([a-f0-9]{40})\tHEAD$/u.exec(line);
    if (headMatch) {
      headSha = headMatch[1]!;
      continue;
    }
    const branchMatch = /^([a-f0-9]{40})\trefs\/heads\/(.+)$/u.exec(line);
    if (branchMatch) {
      const name = branchMatch[2]!.trim();
      if (name) heads[name] = branchMatch[1]!;
    }
  }

  if (!defaultBranch && headSha) {
    if (heads["main"] === headSha) defaultBranch = "main";
    else if (heads["master"] === headSha) defaultBranch = "master";
    else {
      const matching = Object.entries(heads).find(([, sha]) => sha === headSha);
      if (matching) defaultBranch = matching[0];
    }
  }
  if (!defaultBranch) {
    if (heads["main"]) defaultBranch = "main";
    else if (heads["master"]) defaultBranch = "master";
  }

  return {
    ...(defaultBranch ? { defaultBranch } : {}),
    heads,
  };
}

function scrub(text: string, token?: string): string {
  const withoutToken = token ? text.split(token).join("[redacted]") : text;
  return withoutToken.replace(
    /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{8,}\b/gu,
    "[redacted]",
  );
}
