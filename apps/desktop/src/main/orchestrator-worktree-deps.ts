import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fsPromisesModule from "node:fs/promises";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import type { FounderRuntimeContext } from "./founder-runtime-types.js";
import { rtHostGitClient } from "./founder-runtime-workspaces.js";
import { HostGit } from "./host-git.js";

const WORKTREE_DEPENDENCY_GROUPS = ["packages", "apps", "services"] as const;

const worktreeDependencyClones = new Map<string, Promise<void>>();

type RawFsPromises = typeof fsPromisesModule;

let cachedRawFsPromises: RawFsPromises | undefined;

/**
 * Resolves unpatched `original-fs/promises` inside Electron so cloning or
 * walking `node_modules` treats `.asar` files (e.g. Electron's `default_app.asar`)
 * as plain files instead of virtual archive directories.
 */
function getRawFsPromises(): RawFsPromises {
  if (cachedRawFsPromises) return cachedRawFsPromises;
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown })
    .getBuiltinModule;
  const origFs = getBuiltin?.("original-fs") as
    { readonly promises?: RawFsPromises } | undefined;
  cachedRawFsPromises = origFs?.promises ?? fsPromisesModule;
  return cachedRawFsPromises;
}

/**
 * Copies an installed dependency tree with copy-on-write clones where the
 * filesystem supports them. Symlinks stay symlinks, so pnpm's workspace links
 * resolve inside the worktree rather than back to the main checkout.
 */
async function cloneNodeModulesWindows(
  rawFs: RawFsPromises,
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  const stack: Array<{ readonly src: string; readonly dst: string }> = [
    { src: source, dst: destination },
  ];
  while (stack.length > 0) {
    throwIfProvisionAborted(signal);
    const current = stack.pop();
    if (!current) continue;
    await rawFs.mkdir(current.dst, { recursive: true });
    const entries = await rawFs.readdir(current.src, { withFileTypes: true });
    for (const entry of entries) {
      throwIfProvisionAborted(signal);
      const srcPath = join(current.src, entry.name);
      const dstPath = join(current.dst, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await rawFs.readlink(srcPath);
        const resolvedTarget = resolve(dirname(srcPath), target);
        const targetStat = await rawFs.stat(srcPath).catch(() => undefined);
        if (targetStat?.isDirectory()) {
          await rawFs.symlink(resolvedTarget, dstPath, "junction");
        } else {
          try {
            await rawFs.symlink(target, dstPath);
          } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code === "EPERM") {
              await rawFs.symlink(resolvedTarget, dstPath, "junction");
            } else {
              throw error;
            }
          }
        }
      } else if (entry.isDirectory()) {
        stack.push({ src: srcPath, dst: dstPath });
      } else {
        await rawFs.copyFile(srcPath, dstPath);
      }
    }
  }
}

async function cloneNodeModules(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  const rawFs = getRawFsPromises();
  if (process.platform === "win32") {
    await cloneNodeModulesWindows(rawFs, source, destination, signal);
    return;
  }
  await rawFs.cp(source, destination, {
    dereference: false,
    errorOnExist: false,
    force: false,
    ...(process.platform === "darwin"
      ? { mode: constants.COPYFILE_FICLONE }
      : {}),
    recursive: true,
    // Preserve pnpm's relative workspace links verbatim. Without this, cp
    // resolves them and materialises a copy of the main checkout's package.
    verbatimSymlinks: true,
  });
}

function isWithinDirectory(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../");
}

function throwIfProvisionAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("Worktree dependency provisioning aborted.");
  }
}

async function resolveDeepestExistingRealpath(
  targetPath: string,
  stopAtRoot?: string,
): Promise<string | undefined> {
  const rawFs = getRawFsPromises();
  let cursor = targetPath;
  while (true) {
    const resolved = await rawFs.realpath(cursor).catch(() => undefined);
    if (resolved) return resolved;
    if (stopAtRoot && cursor === stopAtRoot) return undefined;
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

async function readPnpmLockfileState(
  rootPath: string,
): Promise<{ readonly exists: boolean; readonly sha256?: string }> {
  const lockPath = join(rootPath, "pnpm-lock.yaml");
  let info;
  try {
    info = await lstat(lockPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    return { exists: true };
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    return { exists: true };
  }
  try {
    const content = await readFile(lockPath);
    return {
      exists: true,
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  } catch {
    return { exists: true };
  }
}

interface StagedDependencyRoot {
  readonly source: string;
  readonly destination: string;
  readonly staging: string;
  readonly relativePath: string;
  readonly group?: (typeof WORKTREE_DEPENDENCY_GROUPS)[number];
}

async function ensureWorktreeNodeModulesExcluded(input: {
  readonly hostGit: HostGit;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly roots: readonly StagedDependencyRoot[];
  readonly signal?: AbortSignal;
}): Promise<void> {
  const gitOptions = {
    safeDirectories: [input.worktreePath, input.repoPath],
    ...(input.signal ? { signal: input.signal } : {}),
  };
  const neededPatterns = new Set<string>();
  const rootCheck = await input.hostGit.runLocalGit(
    input.worktreePath,
    ["check-ignore", "-q", "--", "node_modules"],
    gitOptions,
  );
  if (rootCheck.exitCode === 1) {
    neededPatterns.add("node_modules/");
  } else if (rootCheck.exitCode !== 0) {
    return;
  }
  const checkedGroups = new Set<string>();
  for (const root of input.roots) {
    if (!root.group || checkedGroups.has(root.group)) continue;
    const check = await input.hostGit.runLocalGit(
      input.worktreePath,
      ["check-ignore", "-q", "--", root.relativePath],
      gitOptions,
    );
    if (check.exitCode === 1) {
      neededPatterns.add(`${root.group}/*/node_modules/`);
      checkedGroups.add(root.group);
    }
  }
  if (neededPatterns.size === 0) return;

  const excludePathRes = await input.hostGit.runLocalGit(
    input.worktreePath,
    ["rev-parse", "--git-path", "info/exclude"],
    gitOptions,
  );
  if (excludePathRes.exitCode !== 0 || !excludePathRes.output.trim()) return;
  const excludePath = resolve(input.worktreePath, excludePathRes.output.trim());
  const existing = await readFile(excludePath, "utf8").catch(() => "");
  const existingLines = new Set(
    existing
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const toAppend = [...neededPatterns].filter(
    (pattern) =>
      !existingLines.has(pattern) &&
      !existingLines.has(pattern.replace(/\/$/u, "")),
  );
  if (toAppend.length === 0) return;
  await mkdir(dirname(excludePath), { recursive: true });
  const prefix =
    existing.length > 0 && !existing.endsWith("\n")
      ? `${existing}\n`
      : existing;
  await writeFile(excludePath, `${prefix}${toAppend.join("\n")}\n`, "utf8");
}

/**
 * `fs.cp` resolves relative symlinks to absolute targets. Rewrite every link
 * that points back into the main checkout so it resolves inside the worktree
 * instead, and reject/remove any symlink that resolves outside the worktree;
 * otherwise a verifier would exercise the main checkout's packages or escape
 * the worktree boundary.
 */
async function rewriteRepoLinksInsideWorktree(input: {
  readonly roots: readonly {
    readonly staging: string;
    readonly destination: string;
  }[];
  readonly rawRepoPath?: string;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const rawFs = getRawFsPromises();
  const toLiveStagingPath = (finalPath: string): string => {
    for (const root of input.roots) {
      if (isWithinDirectory(root.destination, finalPath)) {
        return join(root.staging, relative(root.destination, finalPath));
      }
    }
    return finalPath;
  };

  for (const root of input.roots) {
    const stack = [root.staging];
    while (stack.length > 0) {
      throwIfProvisionAborted(input.signal);
      const directory = stack.pop();
      if (!directory) continue;
      const entries = await rawFs
        .readdir(directory, { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        throwIfProvisionAborted(input.signal);
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          const target = await rawFs.readlink(path).catch(() => undefined);
          if (!target) {
            await rawFs.rm(path, { force: true });
            throw new Error(`Refusing unreadable dependency symlink: ${path}`);
          }
          const relFromStaging = relative(root.staging, path);
          const entryFinalPath = join(root.destination, relFromStaging);
          if (isAbsolute(target)) {
            let repoRel: string | undefined;
            if (isWithinDirectory(input.repoPath, target)) {
              repoRel = relative(input.repoPath, target);
            } else if (
              input.rawRepoPath &&
              input.rawRepoPath !== input.repoPath &&
              isWithinDirectory(input.rawRepoPath, target)
            ) {
              repoRel = relative(input.rawRepoPath, target);
            }
            if (repoRel === undefined) {
              await rawFs.rm(path, { force: true });
              throw new Error(
                `Refusing dependency symlink pointing outside repository: ${path} -> ${target}`,
              );
            }
            const realRepoTarget = await resolveDeepestExistingRealpath(
              target,
              input.repoPath,
            );
            if (
              realRepoTarget &&
              !isWithinDirectory(input.repoPath, realRepoTarget)
            ) {
              await rawFs.rm(path, { force: true });
              throw new Error(
                `Refusing dependency symlink resolving outside repository: ${path} -> ${realRepoTarget}`,
              );
            }
            const mapped = repoRel
              ? join(input.worktreePath, repoRel)
              : input.worktreePath;
            if (!isWithinDirectory(input.worktreePath, mapped)) {
              await rawFs.rm(path, { force: true });
              throw new Error(
                `Refusing dependency symlink escaping worktree: ${path} -> ${mapped}`,
              );
            }
            const liveMapped = toLiveStagingPath(mapped);
            const realWorktreeTarget = await resolveDeepestExistingRealpath(
              liveMapped,
              input.worktreePath,
            );
            if (
              realWorktreeTarget &&
              !isWithinDirectory(input.worktreePath, realWorktreeTarget)
            ) {
              await rawFs.rm(path, { force: true });
              throw new Error(
                `Refusing dependency symlink resolving outside worktree: ${path} -> ${realWorktreeTarget}`,
              );
            }
            await rawFs.rm(path, { force: true });
            if (process.platform === "win32") {
              const targetStat = await rawFs
                .stat(liveMapped)
                .catch(() => rawFs.stat(mapped).catch(() => undefined));
              if (targetStat?.isDirectory()) {
                await rawFs.symlink(mapped, path, "junction");
              } else {
                await rawFs.symlink(
                  relative(dirname(entryFinalPath), mapped),
                  path,
                );
              }
            } else {
              await rawFs.symlink(
                relative(dirname(entryFinalPath), mapped),
                path,
              );
            }
            continue;
          }

          const lexicalResolved = resolve(dirname(entryFinalPath), target);
          if (!isWithinDirectory(input.worktreePath, lexicalResolved)) {
            await rawFs.rm(path, { force: true });
            throw new Error(
              `Refusing relative dependency symlink escaping worktree: ${path} -> ${target}`,
            );
          }
          const liveTarget = toLiveStagingPath(lexicalResolved);
          const realTarget = await resolveDeepestExistingRealpath(
            liveTarget,
            input.worktreePath,
          );
          if (
            realTarget &&
            !isWithinDirectory(input.worktreePath, realTarget)
          ) {
            await rawFs.rm(path, { force: true });
            throw new Error(
              `Refusing dependency symlink resolving outside worktree: ${path} -> ${realTarget}`,
            );
          }
        } else if (entry.isDirectory()) {
          stack.push(path);
        }
      }
    }
  }
}

/**
 * Provisions a fresh orchestration worktree from the repository's already
 * installed dependencies, fully offline. This reuses the owner's existing
 * package cache without running a package manager, so verification cannot
 * trigger a registry install and cannot mutate the store. Best-effort: a
 * failure leaves the worktree untouched and the existing owner-approved setup
 * card offers the networked install instead.
 */
export async function rtProvisionWorktreeDependencies(
  ctx: FounderRuntimeContext,
  worktreePath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const resolvedWorktree = resolve(worktreePath);
  const worktreeName = basename(resolvedWorktree);
  const worktreeParent = dirname(resolvedWorktree);
  if (
    basename(worktreeParent) !== ".teyrin-worktrees" ||
    !/^orch-[^/\\]+$/u.test(worktreeName)
  ) {
    return;
  }
  const rawFs = getRawFsPromises();
  const rawRepoPath = dirname(worktreeParent);
  const [canonicalRepoPath, canonicalWorktreePath] = await Promise.all([
    rawFs.realpath(rawRepoPath).catch(() => undefined),
    rawFs.realpath(resolvedWorktree).catch(() => undefined),
  ]);
  if (!canonicalRepoPath || !canonicalWorktreePath) return;
  if (!isWithinDirectory(canonicalRepoPath, canonicalWorktreePath)) return;

  const [repoLock, worktreeLock] = await Promise.all([
    readPnpmLockfileState(canonicalRepoPath),
    readPnpmLockfileState(canonicalWorktreePath),
  ]);
  if (repoLock.exists !== worktreeLock.exists) return;
  if (
    repoLock.exists &&
    (!repoLock.sha256 ||
      !worktreeLock.sha256 ||
      repoLock.sha256 !== worktreeLock.sha256)
  ) {
    return;
  }

  const sourceRoot = join(canonicalRepoPath, "node_modules");
  const sourceInfo = await rawFs.lstat(sourceRoot).catch(() => undefined);
  if (!sourceInfo?.isDirectory() || sourceInfo.isSymbolicLink()) return;
  const rootDestination = join(canonicalWorktreePath, "node_modules");
  const alreadyInstalled = await rawFs
    .lstat(rootDestination)
    .catch(() => undefined);
  if (alreadyInstalled) return;

  const previous = worktreeDependencyClones.get(canonicalWorktreePath);
  if (previous) {
    await previous;
    return;
  }

  const clone = (async () => {
    throwIfProvisionAborted(signal);
    const roots: StagedDependencyRoot[] = [
      {
        source: sourceRoot,
        destination: rootDestination,
        staging: join(
          canonicalWorktreePath,
          `.node_modules.teyrin-staging-${randomUUID()}`,
        ),
        relativePath: "node_modules",
      },
    ];
    for (const group of WORKTREE_DEPENDENCY_GROUPS) {
      throwIfProvisionAborted(signal);
      const groupPath = join(canonicalRepoPath, group);
      const entries = await rawFs
        .readdir(groupPath, { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        if (
          !entry.isDirectory() ||
          (group === "apps" && entry.name === "android")
        ) {
          continue;
        }
        const source = join(groupPath, entry.name, "node_modules");
        const info = await rawFs.lstat(source).catch(() => undefined);
        if (!info?.isDirectory() || info.isSymbolicLink()) continue;
        const destParent = join(canonicalWorktreePath, group, entry.name);
        const destParentInfo = await rawFs
          .lstat(destParent)
          .catch(() => undefined);
        if (!destParentInfo?.isDirectory() || destParentInfo.isSymbolicLink()) {
          continue;
        }
        const destination = join(destParent, "node_modules");
        const existing = await rawFs.lstat(destination).catch(() => undefined);
        if (existing) continue;
        roots.push({
          source,
          destination,
          staging: join(
            destParent,
            `.node_modules.teyrin-staging-${randomUUID()}`,
          ),
          relativePath: `${group}/${entry.name}/node_modules`,
          group,
        });
      }
    }

    const hostGit = ctx?.state ? rtHostGitClient(ctx) : new HostGit();
    await ensureWorktreeNodeModulesExcluded({
      hostGit,
      repoPath: canonicalRepoPath,
      worktreePath: canonicalWorktreePath,
      roots,
      ...(signal ? { signal } : {}),
    });

    const createdStagings: string[] = [];
    const renamedDestinations: string[] = [];
    try {
      for (const root of roots) {
        throwIfProvisionAborted(signal);
        createdStagings.push(root.staging);
        await cloneNodeModules(root.source, root.staging, signal);
        throwIfProvisionAborted(signal);
      }
      await rewriteRepoLinksInsideWorktree({
        roots,
        rawRepoPath,
        repoPath: canonicalRepoPath,
        worktreePath: canonicalWorktreePath,
        ...(signal ? { signal } : {}),
      });
      throwIfProvisionAborted(signal);
      for (const root of roots) {
        throwIfProvisionAborted(signal);
        await rawFs.rename(root.staging, root.destination);
        renamedDestinations.push(root.destination);
      }
    } catch (error: unknown) {
      await Promise.all(
        renamedDestinations.map((destinationDir) =>
          rawFs
            .rm(destinationDir, { recursive: true, force: true })
            .catch(() => undefined),
        ),
      );
      throw error;
    } finally {
      await Promise.all(
        createdStagings.map((stagingDir) =>
          rawFs
            .rm(stagingDir, { recursive: true, force: true })
            .catch(() => undefined),
        ),
      );
    }
  })();

  worktreeDependencyClones.set(canonicalWorktreePath, clone);
  try {
    await clone;
  } finally {
    if (worktreeDependencyClones.get(canonicalWorktreePath) === clone) {
      worktreeDependencyClones.delete(canonicalWorktreePath);
    }
  }
}
