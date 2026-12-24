import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep } from "node:path";

import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import { readHostFile } from "../code-host-workspace.js";
import type { ToolWriteRequestV1 } from "../connector-tools.js";
import type { HostGit, HostGitAuthorV1 } from "../host-git.js";
import { buildHostCommandEnv } from "../host-command-runner.js";
import {
  DEFAULT_ORCHESTRATOR_AUTHOR,
  loadTaskRuntime,
  MAX_REVIEW_DIFF_CHARS,
  MAX_REVIEW_NEW_FILE_LINES,
  WORKTREE_WALK_EXCLUDES,
  type ComputeGitChangedFilesInputV1,
  type ComputeGitChangedFilesResultV1,
  type ExecutePolicyGatedMergeInputV1,
  type ExecutePolicyGatedMergeResultV1,
  type PrepareGitWorktreeInputV1,
  type WorktreeContextSnapshotOptionsV1,
  type WorktreeContextSnapshotV1,
  type WorktreeContextSnippetV1,
} from "./types.js";

/**
 * Resolves a git repository's current branch name via hardened `HostGit`.
 */
export async function resolveGitCurrentBranch(
  hostGit: HostGit,
  repoPath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const result = await hostGit.runLocalGit(
    repoPath,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    { ...(signal ? { signal } : {}) },
  );
  if (result.exitCode !== 0) return undefined;
  const branch = result.output.trim();
  if (!branch || branch === "HEAD") return undefined;
  return branch;
}

/**
 * Resolves a git repository's 40-character HEAD (or named branch) commit SHA
 * via hardened `HostGit`.
 */
export async function resolveGitHeadSha(
  hostGit: HostGit,
  repoPath: string,
  branch?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const ref = branch ? `refs/heads/${branch}` : "HEAD";
  const result = await hostGit.runLocalGit(repoPath, ["rev-parse", ref], {
    ...(signal ? { signal } : {}),
  });
  if (result.exitCode !== 0) return undefined;
  const sha = result.output.trim();
  return /^[a-f0-9]{40}$/u.test(sha) ? sha : undefined;
}

function sanitizeWorkPackageBranchToken(workPackageId: string): string {
  const cleaned = workPackageId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[._-]+|[._-]+$/gu, "")
    .slice(0, 48);
  return cleaned || "pkg";
}

const worktreeCreationLocks = new Map<string, Promise<void>>();

async function withRepoWorktreeLock<T>(
  repoPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = resolve(repoPath);
  const previous = worktreeCreationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const chained = previous.then(() => current);
  worktreeCreationLocks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (worktreeCreationLocks.get(key) === chained) {
      worktreeCreationLocks.delete(key);
    }
  }
}

async function ensureWorktreeDependencyExcludes(
  hostGit: HostGit,
  worktreePath: string,
  signal?: AbortSignal,
): Promise<void> {
  const gitOptions = {
    safeDirectories: [worktreePath],
    ...(signal ? { signal } : {}),
  };
  const check = await hostGit.runLocalGit(
    worktreePath,
    ["check-ignore", "-q", "--", "node_modules"],
    gitOptions,
  );
  if (check.exitCode !== 1) return;
  const excludePathRes = await hostGit.runLocalGit(
    worktreePath,
    ["rev-parse", "--git-path", "info/exclude"],
    gitOptions,
  );
  if (excludePathRes.exitCode !== 0 || !excludePathRes.output.trim()) return;
  const excludePath = resolve(worktreePath, excludePathRes.output.trim());
  const existing = await readFile(excludePath, "utf8").catch(() => "");
  const existingLines = new Set(
    existing
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const patterns = [
    "node_modules/",
    "packages/*/node_modules/",
    "apps/*/node_modules/",
  ].filter(
    (pattern) =>
      !existingLines.has(pattern) &&
      !existingLines.has(pattern.replace(/\/$/u, "")),
  );
  if (patterns.length === 0) return;
  await mkdir(dirname(excludePath), { recursive: true });
  const prefix =
    existing.length > 0 && !existing.endsWith("\n")
      ? `${existing}\n`
      : existing;
  await writeFile(excludePath, `${prefix}${patterns.join("\n")}\n`, "utf8");
}

async function runOfflineInstallCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const childEnv = buildHostCommandEnv(process.env);
  if (process.platform === "darwin") {
    const curPath = childEnv["PATH"] ?? "";
    const parts = curPath.split(":").filter(Boolean);
    for (const extra of ["/opt/homebrew/bin", "/usr/local/bin"]) {
      if (!parts.includes(extra)) parts.push(extra);
    }
    childEnv["PATH"] = parts.join(":");
  }
  return new Promise<boolean>((resolvePromise) => {
    const child = spawn(cmd, [...args], {
      cwd,
      env: childEnv,
      stdio: "ignore",
      windowsHide: true,
    });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(ok);
    };
    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Best-effort cleanup.
      }
    };
    const onAbort = () => {
      killChild();
      finish(false);
    };
    const timer = setTimeout(() => {
      killChild();
      finish(false);
    }, 60_000);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0));
  });
}

/**
 * Best-effort offline hydration when direct `node_modules` cloning was skipped
 * (e.g. uncommitted `pnpm-lock.yaml` drift in the owner's checkout). Never
 * touches the network and never runs lifecycle install scripts.
 */
export async function hydrateOfflinePnpmWorktree(input: {
  readonly hostGit: HostGit;
  readonly worktreePath: string;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  if (input.signal?.aborted) return false;
  await ensureWorktreeDependencyExcludes(
    input.hostGit,
    input.worktreePath,
    input.signal,
  ).catch(() => undefined);
  const offlineArgs = [
    "install",
    "--offline",
    "--frozen-lockfile",
    "--ignore-scripts",
  ] as const;
  if (
    await runOfflineInstallCommand(
      "pnpm",
      offlineArgs,
      input.worktreePath,
      input.signal,
    )
  ) {
    return true;
  }
  return runOfflineInstallCommand(
    "corepack",
    ["pnpm", ...offlineArgs],
    input.worktreePath,
    input.signal,
  );
}

/**
 * Creates an isolated `.teyrin-worktrees/orch-<id>` git worktree branch from
 * `baseBranch` and captures its exact `baseHeadSha`.
 */
export async function prepareGitWorktree(
  input: PrepareGitWorktreeInputV1,
): Promise<TaskRuntimeModule.WorktreePrepareResultV1> {
  const resolvedRepo = resolve(input.repoPath);
  if (!(await input.hostGit.isGitRepository(resolvedRepo))) {
    throw new Error(`"${resolvedRepo}" is not a git repository.`);
  }
  const currentBranch = await resolveGitCurrentBranch(
    input.hostGit,
    resolvedRepo,
    input.signal,
  );
  const baseBranch = input.baseBranch?.trim() || currentBranch || "main";
  const baseHeadSha =
    input.baseHeadSha ??
    (await resolveGitHeadSha(
      input.hostGit,
      resolvedRepo,
      baseBranch,
      input.signal,
    )) ??
    (await resolveGitHeadSha(
      input.hostGit,
      resolvedRepo,
      undefined,
      input.signal,
    ));
  if (!baseHeadSha) {
    throw new Error(
      `Could not resolve a commit SHA for base branch "${baseBranch}". Create an initial commit first.`,
    );
  }

  const token = sanitizeWorkPackageBranchToken(input.workPackageId);
  const worktreeBranch = `orch-${token}`;
  const worktreePath = join(resolvedRepo, ".teyrin-worktrees", worktreeBranch);
  const provisionWorktree = async (path: string): Promise<void> => {
    if (!input.provisionDependencies) return;
    try {
      await input.provisionDependencies(path, input.signal);
    } catch {
      // Optional provisioning: a failure leaves the worktree intact and the
      // verification baseline reports the missing setup to the owner.
    }
    if (
      existsSync(join(path, "pnpm-lock.yaml")) &&
      !existsSync(join(path, "node_modules")) &&
      existsSync(join(resolvedRepo, "node_modules"))
    ) {
      await hydrateOfflinePnpmWorktree({
        hostGit: input.hostGit,
        worktreePath: path,
        ...(input.signal ? { signal: input.signal } : {}),
      }).catch(() => undefined);
    }
  };

  if (currentBranch === baseBranch && !input.baseHeadSha) {
    const created = await withRepoWorktreeLock(resolvedRepo, () =>
      input.hostGit.createHostWorktree(
        resolvedRepo,
        worktreePath,
        worktreeBranch,
      ),
    );
    await provisionWorktree(created.worktreePath);
    return {
      baseBranch,
      baseHeadSha: created.baseCommit,
      worktreeBranch: created.branch,
      worktreePath: created.worktreePath,
    };
  }

  await withRepoWorktreeLock(resolvedRepo, async () => {
    const commonDirRes = await input.hostGit.runLocalGit(
      resolvedRepo,
      ["rev-parse", "--git-common-dir"],
      { ...(input.signal ? { signal: input.signal } : {}) },
    );
    if (commonDirRes.exitCode === 0 && commonDirRes.output.trim()) {
      const excludePath = join(
        resolve(resolvedRepo, commonDirRes.output.trim()),
        "info",
        "exclude",
      );
      const existingExclude = await readFile(excludePath, "utf8").catch(
        () => "",
      );
      if (!/^\.teyrin-worktrees\/?$/mu.test(existingExclude)) {
        await mkdir(dirname(excludePath), { recursive: true });
        const prefix =
          existingExclude.length > 0 && !existingExclude.endsWith("\n")
            ? `${existingExclude}\n`
            : existingExclude;
        await writeFile(excludePath, `${prefix}.teyrin-worktrees/\n`, "utf8");
      }
    }

    const created = await input.hostGit.runLocalGit(
      resolvedRepo,
      [
        "worktree",
        "add",
        "-b",
        worktreeBranch,
        "--",
        worktreePath,
        baseHeadSha,
      ],
      {
        safeDirectories: [resolvedRepo, worktreePath],
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    if (created.exitCode !== 0) {
      throw new Error(
        `Failed to create orchestration worktree "${worktreeBranch}": ${created.output.trim() || `git exited ${created.exitCode}`}`,
      );
    }
  });
  await provisionWorktree(resolve(worktreePath));
  return {
    baseBranch,
    baseHeadSha,
    worktreeBranch,
    worktreePath: resolve(worktreePath),
  };
}

/**
 * Reads ground-truth changed files inside an orchestration worktree via
 * `git status --porcelain=v1 -uall` and `git diff --name-only <baseHeadSha>`.
 */
export async function computeGitChangedFiles(
  input: ComputeGitChangedFilesInputV1,
): Promise<ComputeGitChangedFilesResultV1> {
  const resolvedWorktree = resolve(input.worktreePath);
  const safeDirectories = input.repoPath
    ? [resolve(input.repoPath), resolvedWorktree]
    : [resolvedWorktree];

  const [statusRes, diffNamesRes, diffStatRes] = await Promise.all([
    input.hostGit.runLocalGit(
      resolvedWorktree,
      input.requireComplete
        ? ["status", "--porcelain=v1", "-z", "--no-renames", "-uall"]
        : ["status", "--porcelain=v1", "-uall"],
      { safeDirectories, ...(input.signal ? { signal: input.signal } : {}) },
    ),
    input.baseHeadSha
      ? input.hostGit.runLocalGit(
          resolvedWorktree,
          input.requireComplete
            ? ["diff", "--name-only", "-z", "--no-renames", input.baseHeadSha]
            : ["diff", "--name-only", input.baseHeadSha],
          {
            safeDirectories,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        )
      : Promise.resolve({ exitCode: 0, output: "", truncated: false }),
    input.baseHeadSha
      ? input.hostGit.runLocalGit(
          resolvedWorktree,
          ["diff", "--stat", input.baseHeadSha],
          {
            safeDirectories,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        )
      : Promise.resolve({ exitCode: 0, output: "", truncated: false }),
  ]);

  if (
    input.requireComplete &&
    [statusRes, diffNamesRes].some(
      (result) => result.exitCode !== 0 || result.truncated,
    )
  ) {
    throw new Error("Could not inspect all changed files in the worktree.");
  }
  const files = new Set<string>();
  const addPath = (raw: string): void => {
    const unquoted = input.requireComplete ? raw : unquoteGitPath(raw.trim());
    const normalized = unquoted.replaceAll("\\", "/").replace(/^(\.\/)+/u, "");
    if (
      !normalized ||
      normalized === ".teyrin-worktrees" ||
      normalized.startsWith(".teyrin-worktrees/")
    ) {
      return;
    }
    files.add(posix.normalize(normalized));
  };

  if (input.requireComplete) {
    for (const entry of statusRes.output.split("\0")) {
      if (entry) addPath(entry.slice(3));
    }
    for (const entry of diffNamesRes.output.split("\0")) {
      if (entry) addPath(entry);
    }
  } else if (statusRes.exitCode === 0) {
    for (const rawLine of statusRes.output.split(/\r?\n/u)) {
      if (rawLine.length < 4) continue;
      const body = rawLine.slice(3).trim();
      if (!body) continue;
      const arrowIndex = body.indexOf(" -> ");
      if (arrowIndex >= 0) {
        addPath(body.slice(0, arrowIndex));
        addPath(body.slice(arrowIndex + 4));
      } else {
        addPath(body);
      }
    }
  }

  if (!input.requireComplete && diffNamesRes.exitCode === 0) {
    for (const line of diffNamesRes.output.split(/\r?\n/u)) {
      if (line.trim()) addPath(line);
    }
  }

  const changedFiles = [...files].sort((left, right) =>
    left.localeCompare(right),
  );
  const statText = diffStatRes.exitCode === 0 ? diffStatRes.output.trim() : "";
  const diffSummary =
    statText ||
    (changedFiles.length > 0
      ? `${changedFiles.length} changed file(s): ${changedFiles.slice(0, 8).join(", ")}`
      : "No changed files detected.");

  return { changedFiles, diffSummary };
}

function unquoteGitPath(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/gu, '"').replace(/\\\\/gu, "\\");
  }
  return value;
}

/**
 * Builds the `ToolWriteRequestV1` used for policy-gated merges through
 * `ApprovalBrokerV1` and `ToolWriteGate`.
 */
export function buildOrchestrationMergeWriteRequest(input: {
  readonly workPackage: TaskRuntimeModule.WorkPackageV1;
  readonly verification: TaskRuntimeModule.VerifierRunResultV1;
  readonly resolveCurrentHeadSha: () => Promise<string | undefined>;
  readonly toolCallId?: string;
  readonly expectedWorktreeHeadSha?: string;
}): ToolWriteRequestV1 {
  const { workPackage, verification } = input;
  const latestChangedFiles =
    [...workPackage.handoff.attempts]
      .reverse()
      .find((attempt) => (attempt.changedFiles?.length ?? 0) > 0)
      ?.changedFiles ?? [];

  return {
    destination: `Git merge · ${workPackage.context.worktreeBranch} -> ${workPackage.context.baseBranch}`,
    expectedHeadSha: workPackage.context.baseHeadSha,
    fields: [
      { label: "Work package", value: workPackage.identity.workPackageId },
      { label: "Goal", value: workPackage.intent.goal },
      { label: "Base branch", value: workPackage.context.baseBranch },
      { label: "Worktree branch", value: workPackage.context.worktreeBranch },
      { label: "Expected base HEAD", value: workPackage.context.baseHeadSha },
      ...(input.expectedWorktreeHeadSha
        ? [{ label: "Verified commit", value: input.expectedWorktreeHeadSha }]
        : []),
      {
        label: "Changed files",
        value:
          latestChangedFiles.length > 0
            ? latestChangedFiles.join(", ")
            : (workPackage.handoff.finalDiffSummary ?? "(verified diff)"),
      },
      ...(workPackage.intent.requiredFiles &&
      workPackage.intent.requiredFiles.length > 0
        ? [
            {
              label: "Required files",
              value: workPackage.intent.requiredFiles.join(", "),
            },
          ]
        : []),
      {
        label: "Independent verification",
        value: `PASSED (${verification.checks.length} check(s)): ${verification.summary}`,
      },
    ],
    kind: "git.merge",
    payload: {
      baseBranch: workPackage.context.baseBranch,
      baseHeadSha: workPackage.context.baseHeadSha,
      workPackageId: workPackage.identity.workPackageId,
      worktreeBranch: workPackage.context.worktreeBranch,
      worktreePath: workPackage.context.worktreePath,
      ...(input.expectedWorktreeHeadSha
        ? { worktreeHeadSha: input.expectedWorktreeHeadSha }
        : {}),
    },
    question: `Merge verified branch ${workPackage.context.worktreeBranch} into ${workPackage.context.baseBranch}?`,
    resolveCurrentHeadSha: input.resolveCurrentHeadSha,
    scope: {
      operation: "merge",
      ...(workPackage.context.projectId
        ? { projectId: workPackage.context.projectId }
        : {}),
      targetBranch: workPackage.context.baseBranch,
      workspaceId: workPackage.context.workspaceId,
      worktreePath: workPackage.context.worktreePath,
    },
    toolCallId:
      input.toolCallId ?? `orch_merge_${workPackage.identity.workPackageId}`,
    toolName: "git.merge",
  };
}

/**
 * Executes a policy-gated git merge from an isolated worktree branch back into
 * `baseBranch` strictly through `ToolWriteGate` with live `expectedHeadSha` /
 * `resolveCurrentHeadSha` revalidation.
 */
export async function executePolicyGatedMerge(
  input: ExecutePolicyGatedMergeInputV1,
): Promise<ExecutePolicyGatedMergeResultV1> {
  if (!input.verification.passed) {
    return {
      status: "failed",
      reason: "Refusing to merge without passing independent verification.",
    };
  }
  const { checkWorkerBoundaryCompliance, findMissingRequiredFiles } =
    await loadTaskRuntime();
  const resolvedRepo = resolve(input.repoPath);
  const resolvedWorktree = resolve(input.workPackage.context.worktreePath);
  const safeDirectories = [resolvedRepo, resolvedWorktree];
  const baseBranch = input.workPackage.context.baseBranch;
  const worktreeBranch = input.workPackage.context.worktreeBranch;
  const expectedHeadSha = input.workPackage.context.baseHeadSha;
  const author = input.author ?? DEFAULT_ORCHESTRATOR_AUTHOR;

  // Defense-in-depth: re-verify boundary compliance right before requesting merge.
  const actualChanges = await computeGitChangedFiles({
    hostGit: input.hostGit,
    worktreePath: resolvedWorktree,
    baseHeadSha: expectedHeadSha,
    repoPath: resolvedRepo,
    requireComplete: true,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const boundary = checkWorkerBoundaryCompliance(
    actualChanges.changedFiles,
    input.workPackage.authority,
  );
  if (!boundary.ok) {
    return {
      status: "failed",
      reason: `Refusing to merge due to worker boundary violation: ${boundary.violations.map((v) => `${v.filePath} (${v.reason})`).join(", ")}`,
    };
  }
  const requiredFiles = input.workPackage.intent.requiredFiles ?? [];
  if (requiredFiles.length > 0) {
    const missing = findMissingRequiredFiles(
      requiredFiles,
      actualChanges.changedFiles,
    );
    if (missing.length > 0) {
      return {
        status: "failed",
        reason: `Refusing to merge: the verified change did not touch required file(s): ${missing.join(", ")}.`,
      };
    }
  }

  const resolveCurrentHead = () =>
    resolveGitHeadSha(input.hostGit, resolvedRepo, baseBranch, input.signal);

  const request = buildOrchestrationMergeWriteRequest({
    workPackage: input.workPackage,
    verification: input.verification,
    resolveCurrentHeadSha: resolveCurrentHead,
    ...(input.expectedWorktreeHeadSha
      ? { expectedWorktreeHeadSha: input.expectedWorktreeHeadSha }
      : {}),
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
  });

  let mergeCommitSha: string | undefined;

  const outcome = await input.writeGate.run(
    request,
    async () => {
      // 1. Commit any uncommitted verified edits inside the isolated worktree.
      const status = await input.hostGit.runLocalGit(
        resolvedWorktree,
        ["status", "--porcelain=v1", "-uall"],
        { safeDirectories, ...(input.signal ? { signal: input.signal } : {}) },
      );
      if (status.exitCode !== 0) {
        throw new Error(
          `Could not inspect worktree status before merge: ${status.output.trim()}`,
        );
      }
      if (
        input.expectedWorktreeHeadSha &&
        (status.truncated ||
          status.output.trim() ||
          (await resolveGitHeadSha(
            input.hostGit,
            resolvedWorktree,
            undefined,
            input.signal,
          )) !== input.expectedWorktreeHeadSha)
      ) {
        throw new Error(
          "The worktree changed after final verification. Verify it again before merging.",
        );
      }
      if (status.output.trim().length > 0) {
        const addRes = await input.hostGit.runLocalGit(
          resolvedWorktree,
          ["add", "-A"],
          {
            fallbackAuthor: author,
            safeDirectories,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        );
        if (addRes.exitCode !== 0) {
          throw new Error(
            `Failed to stage worktree changes: ${addRes.output.trim()}`,
          );
        }
        const commitMsg = `orchestrate(${input.workPackage.identity.workPackageId}): ${input.workPackage.intent.goal.slice(0, 72)}`;
        const commitRes = await input.hostGit.runLocalGit(
          resolvedWorktree,
          ["commit", "-m", commitMsg],
          {
            fallbackAuthor: author,
            safeDirectories,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        );
        if (commitRes.exitCode !== 0) {
          throw new Error(
            `Failed to commit worktree changes: ${commitRes.output.trim()}`,
          );
        }
      }

      // 2. Final defense-in-depth HEAD check before mutating baseBranch.
      const liveHead = await resolveCurrentHead();
      if (!liveHead || liveHead !== expectedHeadSha) {
        throw new Error(
          `Base branch "${baseBranch}" moved from ${expectedHeadSha} to ${liveHead ?? "unknown"} before merge.`,
        );
      }

      // 3. Ensure main repo is on baseBranch.
      const currentMainBranch = await resolveGitCurrentBranch(
        input.hostGit,
        resolvedRepo,
        input.signal,
      );
      if (currentMainBranch !== baseBranch) {
        const checkoutRes = await input.hostGit.runLocalGit(
          resolvedRepo,
          ["checkout", baseBranch],
          {
            safeDirectories,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        );
        if (checkoutRes.exitCode !== 0) {
          throw new Error(
            `Could not switch repository to base branch "${baseBranch}": ${checkoutRes.output.trim()}`,
          );
        }
      }

      // 4. Perform --no-ff merge of the verified worktree branch into baseBranch.
      const mergeMessage = `Merge ${worktreeBranch} into ${baseBranch} (verified ${input.workPackage.identity.workPackageId})`;
      if (
        input.expectedWorktreeHeadSha &&
        (await resolveCurrentHead()) !== expectedHeadSha
      ) {
        throw new Error(
          "The base branch changed after verification. Recheck the combined changes before merging.",
        );
      }
      const mergeRes = await input.hostGit.runLocalGit(
        resolvedRepo,
        input.expectedWorktreeHeadSha
          ? ["merge", "--ff-only", input.expectedWorktreeHeadSha]
          : ["merge", "--no-ff", "-m", mergeMessage, worktreeBranch],
        {
          fallbackAuthor: author,
          safeDirectories,
          ...(input.signal ? { signal: input.signal } : {}),
        },
      );
      if (mergeRes.exitCode !== 0) {
        await input.hostGit
          .runLocalGit(resolvedRepo, ["merge", "--abort"], { safeDirectories })
          .catch(() => undefined);
        throw new Error(
          `Git merge failed cleanly and was aborted: ${mergeRes.output.trim() || `exit ${mergeRes.exitCode}`}`,
        );
      }

      const newSha = await resolveGitHeadSha(
        input.hostGit,
        resolvedRepo,
        baseBranch,
        input.signal,
      );
      if (!newSha) {
        throw new Error(
          "Merge succeeded but could not read resulting merge commit SHA.",
        );
      }
      mergeCommitSha = newSha;

      if (input.cleanupWorktree !== false) {
        await input.hostGit
          .removeHostWorktree(resolvedRepo, resolvedWorktree)
          .catch(() => undefined);
      }

      return {
        message: `Merged ${worktreeBranch} into ${baseBranch} at ${newSha}.`,
      };
    },
    input.signal,
  );

  if (outcome.status === "declined") {
    return {
      status: "declined",
      reason: "Owner declined merge approval; worktree branch preserved.",
    };
  }
  if (outcome.status === "not_repeated") {
    return {
      status: "failed",
      reason: outcome.reason,
    };
  }
  if (outcome.status === "failed") {
    return {
      status: "failed",
      reason: outcome.message,
    };
  }
  if (!mergeCommitSha) {
    return {
      status: "failed",
      reason: "Merge completed without a verified commit SHA.",
    };
  }
  return {
    status: "merged",
    mergeCommitSha,
    summary: outcome.message,
  };
}

function stripReadHostFileHeaderAndLineNumbers(formatted: string): string {
  const lines = formatted.split(/\r?\n/u);
  const bodyLines = lines.slice(1);
  return bodyLines.map((line) => line.replace(/^\s*\d+\s{2}/u, "")).join("\n");
}

function isUnreadableHostReadOutput(output: string, relPath: string): boolean {
  const trimmed = output.trim();
  return (
    !trimmed ||
    trimmed.startsWith(`No such file:`) ||
    trimmed.endsWith("is a binary file") ||
    trimmed === `${relPath} (0 lines)`
  );
}

/**
 * Safely walks a worktree or repository directory and collects a bounded
 * file tree, `package.json` scripts, and relevant/target file snippets via
 * `readHostFile` (excluding `.git`, `node_modules`, `dist`, `.teyrin-worktrees`,
 * symlinks/junctions, and binary files).
 */
export async function collectWorktreeContextSnapshot(
  worktreePath: string,
  options: WorktreeContextSnapshotOptionsV1 = {},
): Promise<WorktreeContextSnapshotV1> {
  const maxTreeFiles = Math.max(10, options.maxTreeFiles ?? 120);
  const maxDepth = Math.max(1, options.maxDepth ?? 6);
  const maxFileSnippets = Math.max(0, options.maxFileSnippets ?? 6);
  const maxSnippetChars = Math.max(
    256,
    options.maxSnippetCharsPerFile ?? 2_800,
  );
  const maxTotalChars = Math.max(1_000, options.maxTotalChars ?? 12_000);

  let realRoot: string;
  try {
    realRoot = await realpath(resolve(worktreePath));
  } catch {
    return {
      fileTree: [],
      fileTreeTruncated: false,
      snippets: [],
      promptText: "Repository tree: (unavailable)",
    };
  }

  const normalizedRoot = realRoot.replace(/[\\/]+$/u, "");
  const isInsideRealRoot = (candidateReal: string): boolean => {
    if (process.platform === "win32") {
      const a = normalizedRoot.toLowerCase();
      const b = candidateReal.replace(/[\\/]+$/u, "").toLowerCase();
      return b === a || b.startsWith(`${a}${sep}`);
    }
    return (
      candidateReal === normalizedRoot ||
      candidateReal.startsWith(`${normalizedRoot}${sep}`)
    );
  };

  const fileTree: string[] = [];
  let fileTreeTruncated = false;

  const queue: { readonly dir: string; readonly depth: number }[] = [
    { dir: realRoot, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (WORKTREE_WALK_EXCLUDES.has(entry.name)) continue;
      const fullEntryPath = join(current.dir, entry.name);
      let entryInfo;
      let entryReal: string;
      try {
        entryInfo = await lstat(fullEntryPath);
        if (entryInfo.isSymbolicLink()) continue;
        entryReal = await realpath(fullEntryPath);
      } catch {
        continue;
      }
      if (!isInsideRealRoot(entryReal)) continue;

      const rel = relative(realRoot, fullEntryPath).replaceAll("\\", "/");
      if (!rel || rel.startsWith("..")) continue;

      if (entryInfo.isDirectory()) {
        if (current.depth < maxDepth) {
          queue.push({ dir: fullEntryPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (!entryInfo.isFile()) continue;

      if (fileTree.length < maxTreeFiles) {
        fileTree.push(rel);
      } else {
        fileTreeTruncated = true;
      }
    }
    if (fileTreeTruncated && queue.length > 0) {
      break;
    }
  }

  fileTree.sort((left, right) => left.localeCompare(right));

  let packageScripts: Record<string, string> | undefined;
  if (
    options.includePackageJson !== false &&
    (fileTree.includes("package.json") || fileTree.length === 0)
  ) {
    try {
      const pkgFormatted = await readHostFile(realRoot, "package.json", 1, 200);
      if (!isUnreadableHostReadOutput(pkgFormatted, "package.json")) {
        const rawJson = stripReadHostFileHeaderAndLineNumbers(pkgFormatted);
        const parsed = JSON.parse(rawJson) as {
          scripts?: Record<string, unknown>;
        };
        if (parsed?.scripts && typeof parsed.scripts === "object") {
          const collected: Record<string, string> = {};
          for (const [key, val] of Object.entries(parsed.scripts)) {
            if (typeof val === "string" && val.trim().length > 0) {
              collected[key] = val.trim();
            }
          }
          if (Object.keys(collected).length > 0) {
            packageScripts = collected;
          }
        }
      }
    } catch {
      // Ignore malformed or missing package.json
    }
  }

  const candidateSnippetPaths: string[] = [];
  const seenSnippetPaths = new Set<string>();
  const addCandidate = (rawPath: string): void => {
    const clean = rawPath
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/u, "")
      .trim();
    if (!clean || seenSnippetPaths.has(clean)) return;
    seenSnippetPaths.add(clean);
    candidateSnippetPaths.push(clean);
  };

  for (const target of options.targetFiles ?? []) {
    addCandidate(target);
  }

  if (options.includeKeyFiles !== false) {
    const priorityCandidates = [
      "package.json",
      "tsconfig.json",
      "README.md",
      ...fileTree.filter(
        (file) =>
          !/^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/iu.test(
            file.split("/").pop() ?? "",
          ) && /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|json)$/iu.test(file),
      ),
    ];
    for (const candidate of priorityCandidates) {
      if (candidateSnippetPaths.length >= maxFileSnippets) break;
      if (fileTree.length === 0 || fileTree.includes(candidate)) {
        addCandidate(candidate);
      }
    }
  }

  const snippets: WorktreeContextSnippetV1[] = [];
  for (const relPath of candidateSnippetPaths.slice(0, maxFileSnippets)) {
    try {
      const formatted = await readHostFile(realRoot, relPath, 1, 200);
      if (isUnreadableHostReadOutput(formatted, relPath)) continue;
      const truncated = formatted.length > maxSnippetChars;
      const content = truncated
        ? `${formatted.slice(0, maxSnippetChars)}\n… [truncated]`
        : formatted.trimEnd();
      snippets.push({ path: relPath, content, truncated });
    } catch {
      // Skip paths rejected by host containment or unreadable files.
    }
  }

  const sections: string[] = [];
  const treeBlock =
    fileTree.length > 0
      ? [
          "Repository files:",
          ...fileTree.map((file) => `- ${file}`),
          ...(fileTreeTruncated ? ["... (file list truncated)"] : []),
        ].join("\n")
      : "Repository files: (none found)";
  sections.push(treeBlock);

  if (packageScripts) {
    const scriptLines = Object.entries(packageScripts)
      .slice(0, 20)
      .map(([name, cmd]) => `- ${name}: ${cmd}`);
    sections.push(`package.json scripts:\n${scriptLines.join("\n")}`);
  }

  let promptText = sections.join("\n\n");
  if (snippets.length > 0) {
    const snippetBlocks: string[] = [];
    for (const snippet of snippets) {
      const block = `--- ${snippet.path} ---\n${snippet.content}`;
      const nextLength =
        promptText.length +
        2 +
        snippetBlocks.join("\n\n").length +
        (snippetBlocks.length > 0 ? 2 : 0) +
        block.length;
      if (nextLength > maxTotalChars) {
        const remaining =
          maxTotalChars -
          promptText.length -
          snippetBlocks.join("\n\n").length -
          16;
        if (remaining > 200) {
          snippetBlocks.push(
            `${block.slice(0, remaining)}\n… [context budget reached]`,
          );
        }
        break;
      }
      snippetBlocks.push(block);
    }
    if (snippetBlocks.length > 0) {
      promptText = `${promptText}\n\nFile contents:\n${snippetBlocks.join("\n\n")}`;
    }
  }

  if (promptText.length > maxTotalChars) {
    promptText = `${promptText.slice(0, maxTotalChars - 24)}\n… [context trimmed]`;
  }

  return {
    fileTree,
    fileTreeTruncated,
    ...(packageScripts ? { packageScripts } : {}),
    snippets,
    promptText,
  };
}

/**
 * The change a worker made in its worktree, for the architect to read:
 * tracked changes as a unified diff against the base, then new files.
 */
export async function collectWorktreeReviewDiff(input: {
  readonly hostGit: HostGit;
  readonly worktreePath: string;
  readonly baseHeadSha: string;
  readonly repoPath?: string;
  readonly maxChars?: number;
  readonly signal?: AbortSignal;
}): Promise<{ readonly text: string; readonly truncated: boolean }> {
  const limit = input.maxChars ?? MAX_REVIEW_DIFF_CHARS;
  const worktree = resolve(input.worktreePath);
  const safeDirectories = input.repoPath
    ? [resolve(input.repoPath), worktree]
    : [worktree];
  const options = {
    maxOutputBytes: Math.max(256_000, limit * 4),
    safeDirectories,
    ...(input.signal ? { signal: input.signal } : {}),
  };
  const [diffRes, untrackedRes] = await Promise.all([
    input.hostGit.runLocalGit(
      worktree,
      ["diff", "--no-color", "--no-ext-diff", input.baseHeadSha],
      options,
    ),
    input.hostGit.runLocalGit(
      worktree,
      ["ls-files", "--others", "--exclude-standard"],
      options,
    ),
  ]);
  let text = diffRes.exitCode === 0 ? diffRes.output.trim() : "";
  let truncated =
    diffRes.exitCode !== 0 ||
    untrackedRes.exitCode !== 0 ||
    diffRes.truncated === true ||
    untrackedRes.truncated === true ||
    /^(?:Binary files .* differ|GIT binary patch)$/mu.test(text);
  const untracked =
    untrackedRes.exitCode === 0
      ? untrackedRes.output
          .split(/\r?\n/u)
          .map((line) => unquoteGitPath(line.trim()))
          .filter(
            (line) =>
              line.length > 0 &&
              line !== ".teyrin-worktrees" &&
              !line.startsWith(".teyrin-worktrees/"),
          )
      : [];
  for (const file of untracked) {
    if (text.length >= limit) {
      truncated = true;
      break;
    }
    try {
      const content = await readHostFile(
        worktree,
        file,
        1,
        MAX_REVIEW_NEW_FILE_LINES,
      );
      const lines = content.match(/^.+ \(\s*(\d+) lines\)/u);
      if (!lines || Number(lines[1]) > MAX_REVIEW_NEW_FILE_LINES)
        truncated = true;
      text += `${text ? "\n\n" : ""}--- new file: ${file} ---\n${content.trimEnd()}`;
    } catch {
      truncated = true;
      text += `${text ? "\n\n" : ""}--- new file: ${file} (unreadable) ---`;
    }
  }
  if (text.length > limit) {
    text = text.slice(0, limit);
    truncated = true;
  }
  return { text: text || "(no changes)", truncated };
}

export interface ReviewDiffChunkV1 {
  readonly chunkIndex: number;
  readonly files: readonly string[];
  readonly text: string;
  readonly totalChunks: number;
}

/**
 * Splits a large unified diff along `diff --git` file boundaries into bounded
 * chunks so architect reviews inspect every changed file cleanly instead of
 * rejecting or silently truncating diffs above 24 KB.
 */
export function splitDiffIntoReviewChunks(
  diffText: string,
  maxChunkChars = 20_000,
): readonly ReviewDiffChunkV1[] {
  const trimmed = diffText.trim();
  if (!trimmed) {
    return [{ chunkIndex: 1, files: [], text: "(no changes)", totalChunks: 1 }];
  }
  const safeLimit = Math.max(2_000, maxChunkChars);
  if (trimmed.length <= safeLimit) {
    const singleFiles = [
      ...trimmed.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gmu),
    ].map((m) => m[1]!);
    return [
      {
        chunkIndex: 1,
        files: singleFiles,
        text: trimmed,
        totalChunks: 1,
      },
    ];
  }
  const sections = trimmed.split(/(?=^diff --git )/gmu).filter(Boolean);
  const rawChunks: { files: string[]; text: string }[] = [];
  let currentText = "";
  let currentFiles: string[] = [];

  const flush = (): void => {
    if (!currentText) return;
    rawChunks.push({ files: currentFiles, text: currentText });
    currentText = "";
    currentFiles = [];
  };

  for (const section of sections) {
    const match = /^diff --git a\/\S+ b\/(\S+)/u.exec(section);
    const fileLabel = match?.[1] ?? "(unknown)";
    if (section.length > safeLimit) {
      flush();
      for (let offset = 0; offset < section.length; offset += safeLimit) {
        rawChunks.push({
          files: [fileLabel],
          text: section.slice(offset, offset + safeLimit),
        });
      }
      continue;
    }
    if (currentText && currentText.length + section.length > safeLimit) {
      flush();
    }
    currentText += section;
    currentFiles.push(fileLabel);
  }
  flush();

  const totalChunks = rawChunks.length;
  return rawChunks.map((chunk, idx) => ({
    chunkIndex: idx + 1,
    files: chunk.files,
    text: `Review Chunk ${idx + 1}/${totalChunks} (${chunk.files.join(", ")})\n${chunk.text}`,
    totalChunks,
  }));
}

/**
 * Commits verified edits for a single step cleanly inside the isolated
 * worktree without touching the base branch.
 */
export async function commitVerifiedStepInWorktree(input: {
  readonly hostGit: HostGit;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly goalRunId: string;
  readonly stepTitle: string;
  readonly stepIndex: number;
  readonly author?: HostGitAuthorV1;
  readonly recordPrepared?: (checkpoint: {
    readonly parentSha: string;
    readonly treeSha: string;
  }) => Promise<void>;
  readonly signal?: AbortSignal;
}): Promise<{ readonly commitSha?: string }> {
  const resolvedRepo = resolve(input.repoPath);
  const resolvedWorktree = resolve(input.worktreePath);
  const safeDirectories = [resolvedRepo, resolvedWorktree];
  const author = input.author ?? DEFAULT_ORCHESTRATOR_AUTHOR;

  const statusRes = await input.hostGit.runLocalGit(
    resolvedWorktree,
    ["status", "--porcelain=v1", "-uall"],
    { safeDirectories, ...(input.signal ? { signal: input.signal } : {}) },
  );
  if (statusRes.exitCode !== 0) {
    throw new Error(
      `Could not inspect worktree status after step verification: ${statusRes.output.trim()}`,
    );
  }
  if (statusRes.output.trim().length > 0) {
    const addRes = await input.hostGit.runLocalGit(
      resolvedWorktree,
      ["add", "-A"],
      {
        fallbackAuthor: author,
        safeDirectories,
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    if (addRes.exitCode !== 0) {
      throw new Error(
        `Could not stage verified step changes: ${addRes.output.trim()}`,
      );
    }
    if (input.recordPrepared) {
      const [parentSha, tree] = await Promise.all([
        resolveGitHeadSha(
          input.hostGit,
          resolvedWorktree,
          undefined,
          input.signal,
        ),
        input.hostGit.runLocalGit(resolvedWorktree, ["write-tree"], {
          safeDirectories,
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      ]);
      const treeSha = tree.output.trim();
      if (
        !parentSha ||
        tree.exitCode !== 0 ||
        !/^[0-9a-f]{40}$/u.test(treeSha)
      ) {
        throw new Error(
          "Could not record the staged checkpoint before committing.",
        );
      }
      await input.recordPrepared({ parentSha, treeSha });
    }
    const cleanTitle = input.stepTitle
      .replace(/[\r\n]+/gu, " ")
      .trim()
      .slice(0, 64);
    const commitMsg = `goal(${input.goalRunId}): step ${input.stepIndex + 1} - ${cleanTitle || "verified step"}`;
    const commitRes = await input.hostGit.runLocalGit(
      resolvedWorktree,
      ["commit", "-m", commitMsg],
      {
        fallbackAuthor: author,
        safeDirectories,
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    if (commitRes.exitCode !== 0) {
      throw new Error(
        `Could not commit verified step changes: ${commitRes.output.trim()}`,
      );
    }
  }
  const commitSha = await resolveGitHeadSha(
    input.hostGit,
    resolvedWorktree,
    undefined,
    input.signal,
  );
  return { ...(commitSha ? { commitSha } : {}) };
}
