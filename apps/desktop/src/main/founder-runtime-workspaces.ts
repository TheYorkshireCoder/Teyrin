import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type DiagnosticsResultV1,
  runPostEditDiagnostics,
} from "./code-diagnostics.js";
import type { ParsedDiffFileV1 } from "./code-diff.js";
import {
  type BackgroundProcessInfoV1,
  CodeTerminalManager,
  type TerminalEventV1,
  type TerminalStatusEventV1,
} from "./code-terminal.js";
import {
  type ToolchainProvisionResultV1,
  type ToolchainReportV1,
  inspectToolchains,
  provisionToolchains,
} from "./code-toolchains.js";
import {
  type CodeBranchesV1,
  type CodeCommitLogEntryV1,
  type CodeExecutionTargetV1,
  type CodeGitAuthorInputV1,
  type CodeProgressEventV1,
  type CodeRemoteStatusV1,
  type CodeWorkspaceV1,
  CodeWorkspaces,
  type ExportPreviewV1,
  type ExportResultV1,
  parseCodeWorkspaces,
} from "./code-workspaces.js";
import { HostGit } from "./host-git.js";
import {
  type RuntimeProviderDefinition,
  localCliModelLabelFor,
} from "./local-cli-providers.js";
import { CURRENT_AUTO_EVIDENCE_REGIME } from "./model-routes.js";
import type {
  ModelScorecardEventInputV1,
  ModelScorecardSummaryRowV1,
  ModelScorecardVerifiedTaskOutcomeInputV1,
} from "./model-scorecard.js";
import { codeId, resolveProjectContext } from "./founder-runtime-helpers.js";
import { rtCatalogueStore } from "./founder-runtime-providers.js";
import { startStepTimer } from "./step-timing.js";
import {
  CODE_REMOTE_STATUS_TTL_MS,
  type FounderRuntimeContext,
} from "./founder-runtime-types.js";

export function disposeCodeTerminals(ctx: FounderRuntimeContext): void {
  ctx.state.codeTerminalUnsubscribe?.();
  ctx.state.codeTerminalUnsubscribe = undefined;
  ctx.state.codeTerminalStatusUnsubscribe?.();
  ctx.state.codeTerminalStatusUnsubscribe = undefined;
  ctx.state.codeTerminal?.disposeAll();
}

export function rtHostGitClient(ctx: FounderRuntimeContext): HostGit {
  ctx.state.hostGit ??= new HostGit();
  return ctx.state.hostGit;
}

/** The coding agent's isolated workspaces. */
export function rtCodeWorkspaces(ctx: FounderRuntimeContext): CodeWorkspaces {
  ctx.state.code ??= new CodeWorkspaces(
    ctx.state.createCodeSandbox({
      workspaceRoot: join(ctx.state.userDataDirectory, "code-workspaces"),
    }),
    {
      load: () =>
        parseCodeWorkspaces(ctx.state.founderState.loadCodeWorkspaces()),
      save: (workspaces) =>
        ctx.state.founderState.saveCodeWorkspaces(
          workspaces.map((workspace) => ({ ...workspace })),
        ),
    },
    rtHostGitClient(ctx),
    undefined,
    {
      snapshotRootDir: join(ctx.state.userDataDirectory, "code-snapshots"),
    },
  );
  return ctx.state.code;
}

export function rtCodeTerminalManager(
  ctx: FounderRuntimeContext,
): CodeTerminalManager {
  if (!ctx.state.codeTerminal) {
    ctx.state.codeTerminal = new CodeTerminalManager(
      rtCodeWorkspaces(ctx).sandbox,
    );
    ctx.state.codeTerminalUnsubscribe = ctx.state.codeTerminal.subscribe(
      (event) => {
        for (const listener of ctx.state.codeTerminalListeners) listener(event);
      },
    );
    ctx.state.codeTerminalStatusUnsubscribe = ctx.state.codeTerminal.onStatus(
      (statusEvent) => {
        const forwarded: TerminalEventV1 = {
          at: statusEvent.at,
          chunk: "",
          ...(statusEvent.exitCode !== undefined
            ? { exitCode: statusEvent.exitCode }
            : {}),
          kind: statusEvent.kind,
          ...(statusEvent.label ? { label: statusEvent.label } : {}),
          ...(statusEvent.processId
            ? { processId: statusEvent.processId }
            : {}),
          source: statusEvent.kind === "shell_exited" ? "shell" : "process",
          ...(statusEvent.status ? { status: statusEvent.status } : {}),
          stream: "stdout",
          workspaceId: statusEvent.workspaceId,
        };
        for (const listener of ctx.state.codeTerminalListeners) {
          listener(forwarded);
        }
      },
    );
  }
  return ctx.state.codeTerminal;
}

export function rtCodeChanged(
  ctx: FounderRuntimeContext,
  workspaceId: string,
): void {
  for (const listener of ctx.state.codeListeners) listener(workspaceId);
}

export function rtEmitCodeProgress(
  ctx: FounderRuntimeContext,
  event: CodeProgressEventV1,
): void {
  for (const listener of ctx.state.codeProgressListeners) {
    try {
      listener(event);
    } catch {
      // Ignore progress listener errors.
    }
  }
}

/** Tells the Code screen when the agent changed a workspace. */
export function onCodeChanged(
  ctx: FounderRuntimeContext,
  listener: (workspaceId: string) => void,
): () => void {
  ctx.state.codeListeners.add(listener);
  return () => ctx.state.codeListeners.delete(listener);
}

/** Streams live progress while opening a folder, creating a worktree, or cloning. */
export function onCodeProgress(
  ctx: FounderRuntimeContext,
  listener: (event: CodeProgressEventV1) => void,
): () => void {
  ctx.state.codeProgressListeners.add(listener);
  return () => ctx.state.codeProgressListeners.delete(listener);
}

/** Streams live PTY shell, command, and background-process output and exit statuses to the Code screen. */
export function onCodeTerminalOutput(
  ctx: FounderRuntimeContext,
  listener: (event: TerminalEventV1 | TerminalStatusEventV1) => void,
): () => void {
  ctx.state.codeTerminalListeners.add(listener);
  return () => ctx.state.codeTerminalListeners.delete(listener);
}

export async function rtResolveStoredOrHostGitAuthor(
  ctx: FounderRuntimeContext,
  hostPath?: string,
): Promise<CodeGitAuthorInputV1 | undefined> {
  const saved = ctx.state.founderState.loadGitAuthor();
  if (saved) return saved;
  return rtHostGitClient(ctx)
    .readHostGitAuthor(hostPath)
    .catch(() => undefined);
}

export async function rtApplyStoredOrHostGitAuthor(
  ctx: FounderRuntimeContext,
  workspaceId: string,
  hostPath?: string,
): Promise<void> {
  const author = await rtResolveStoredOrHostGitAuthor(ctx, hostPath);
  if (!author) return;
  await rtCodeWorkspaces(ctx)
    .setAuthor(workspaceId, author.name, author.email)
    .catch(() => undefined);
}

export function codeState(
  ctx: FounderRuntimeContext,
  projectId?: string | null,
): {
  readonly activeWorkspaceId?: string;
  readonly workspaces: readonly (CodeWorkspaceV1 & {
    readonly missing?: true;
  })[];
} {
  const targetCtx = resolveProjectContext(ctx, projectId);
  const workspaces = rtCodeWorkspaces(targetCtx)
    .list()
    .filter((workspace) => workspace.projectId === targetCtx.state.projectId)
    .map((workspace) =>
      workspace.mode === "direct" &&
      workspace.source.kind === "folder" &&
      workspace.source.hostPath &&
      !existsSync(workspace.source.hostPath)
        ? { ...workspace, missing: true as const }
        : workspace,
    );
  const active = workspaces.find(
    (workspace) => workspace.id === targetCtx.state.activeCodeWorkspace,
  );
  return {
    ...(active ? { activeWorkspaceId: active.id } : {}),
    workspaces,
  };
}

/** Registers main-only GitHub token access for read-only background freshness checks. */
export function setCodeGitHubTokenProvider(
  ctx: FounderRuntimeContext,
  provider:
    | (<T>(
        operation: (token: string) => Promise<T>,
        signal?: AbortSignal,
      ) => Promise<T>)
    | undefined,
): void {
  ctx.state.codeGitHubTokenProvider = provider;
}

/**
 * Cached, non-blocking read-only remote freshness check (2-minute TTL).
 * Safe to call on workspace selection/open; never throws on offline remotes.
 */
export async function getCodeRemoteStatus(
  ctx: FounderRuntimeContext,
  id: unknown,
  options: {
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
    readonly token?: string;
  } = {},
): Promise<CodeRemoteStatusV1> {
  const wsId = codeId(id);
  const nowMs = ctx.state.now();
  if (options.refresh !== true) {
    const cached = ctx.state.codeRemoteStatusCache.get(wsId);
    if (cached && nowMs - cached.at < CODE_REMOTE_STATUS_TTL_MS) {
      return cached.status;
    }
    const inflight = ctx.state.codeRemoteStatusInflight.get(wsId);
    if (inflight) return inflight;
  }
  const run = (async (): Promise<CodeRemoteStatusV1> => {
    const workspaces = rtCodeWorkspaces(ctx);
    const remote = await workspaces.remote(wsId).catch(() => undefined);
    let status: CodeRemoteStatusV1;
    if (options.token) {
      status = await workspaces.remoteStatus(wsId, {
        ...(options.signal ? { signal: options.signal } : {}),
        token: options.token,
      });
    } else if (remote?.github && ctx.state.codeGitHubTokenProvider) {
      try {
        status = await ctx.state.codeGitHubTokenProvider(
          (token) =>
            workspaces.remoteStatus(wsId, {
              ...(options.signal ? { signal: options.signal } : {}),
              token,
            }),
          options.signal,
        );
      } catch {
        status = await workspaces.remoteStatus(wsId, {
          ...(options.signal ? { signal: options.signal } : {}),
        });
      }
    } else {
      status = await workspaces.remoteStatus(wsId, {
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
    ctx.state.codeRemoteStatusCache.set(wsId, { at: ctx.state.now(), status });
    return status;
  })();
  ctx.state.codeRemoteStatusInflight.set(wsId, run);
  try {
    return await run;
  } finally {
    if (ctx.state.codeRemoteStatusInflight.get(wsId) === run) {
      ctx.state.codeRemoteStatusInflight.delete(wsId);
    }
  }
}

export function rtWarmCodeRemoteStatus(
  ctx: FounderRuntimeContext,
  workspaceId: string,
): void {
  void ctx.runtime.getCodeRemoteStatus(workspaceId).catch(() => undefined);
}

export async function rtPeekOrWarmCodeRemoteStatus(
  ctx: FounderRuntimeContext,
  workspaceId: string,
  waitMs: number,
): Promise<CodeRemoteStatusV1 | undefined> {
  const cached = ctx.state.codeRemoteStatusCache.get(workspaceId);
  if (cached && ctx.state.now() - cached.at < CODE_REMOTE_STATUS_TTL_MS) {
    return cached.status;
  }
  const pending = ctx.runtime
    .getCodeRemoteStatus(workspaceId)
    .catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One folder has one name here, even when it is reached through a shortcut. */
export function realFolder(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** The owner picked this folder in a dialog main showed. */
export async function openCodeFolder(
  ctx: FounderRuntimeContext,
  hostPath: string,
): Promise<CodeWorkspaceV1> {
  const timing = startStepTimer("open_folder");
  try {
    return await openFolderOnce(ctx, hostPath);
  } finally {
    timing.finish();
  }
}

async function openFolderOnce(
  ctx: FounderRuntimeContext,
  hostPath: string,
): Promise<CodeWorkspaceV1> {
  const selectedPath = realFolder(hostPath);
  const existing = rtCodeWorkspaces(ctx)
    .list()
    .find(
      (workspace) =>
        workspace.projectId === ctx.state.projectId &&
        workspace.mode === "direct" &&
        workspace.source.kind === "folder" &&
        workspace.source.hostPath !== undefined &&
        realFolder(workspace.source.hostPath) === selectedPath,
    );
  if (existing) {
    selectCodeWorkspace(ctx, existing.id);
    return existing;
  }
  const workspace = await rtCodeWorkspaces(ctx).openFolder(hostPath, {
    ...(ctx.state.projectId ? { projectId: ctx.state.projectId } : {}),
    onProgress: (progress) =>
      rtEmitCodeProgress(ctx, { ...progress, operation: "open_folder" }),
    resolveAuthor: () => rtResolveStoredOrHostGitAuthor(ctx, hostPath),
  });
  rtEmitCodeProgress(ctx, {
    detail: "Loading workspace…",
    operation: "open_folder",
    phase: "loading",
  });
  selectCodeWorkspace(ctx, workspace.id);
  return workspace;
}

/** The owner picked a host git repo in a dialog main showed to create a dedicated worktree. */
export async function openCodeWorktree(
  ctx: FounderRuntimeContext,
  hostRepoPath: string,
  branch?: string,
  options?: { readonly execution?: CodeExecutionTargetV1 },
): Promise<CodeWorkspaceV1> {
  const workspace = await rtCodeWorkspaces(ctx).openWorktree(hostRepoPath, {
    ...(ctx.state.projectId ? { projectId: ctx.state.projectId } : {}),
    ...(branch ? { branch } : {}),
    ...(options?.execution ? { execution: options.execution } : {}),
    onProgress: (progress) =>
      rtEmitCodeProgress(ctx, { ...progress, operation: "open_worktree" }),
    resolveAuthor: () => rtResolveStoredOrHostGitAuthor(ctx, hostRepoPath),
  });
  rtEmitCodeProgress(ctx, {
    detail: "Loading workspace…",
    operation: "open_worktree",
    phase: "loading",
  });
  selectCodeWorkspace(ctx, workspace.id);
  return workspace;
}

/** The owner typed this URL on the Code screen; main may add a token. */
export async function cloneCodeRepository(
  ctx: FounderRuntimeContext,
  url: unknown,
  token?: string,
): Promise<CodeWorkspaceV1> {
  if (typeof url !== "string" || url.length > 300)
    throw new TypeError("Repository URL is invalid.");
  const workspace = await rtCodeWorkspaces(ctx).clone(url, {
    ...(ctx.state.projectId ? { projectId: ctx.state.projectId } : {}),
    onProgress: (progress) =>
      rtEmitCodeProgress(ctx, { ...progress, operation: "clone" }),
    resolveAuthor: () => rtResolveStoredOrHostGitAuthor(ctx),
    ...(token ? { token } : {}),
  });
  rtEmitCodeProgress(ctx, {
    detail: "Loading workspace…",
    operation: "clone",
    phase: "loading",
  });
  selectCodeWorkspace(ctx, workspace.id);
  return workspace;
}

/** The owner's switch between the sandbox and this computer for one folder. */
export function setCodeExecutionTarget(
  ctx: FounderRuntimeContext,
  id: unknown,
  target: unknown,
): CodeWorkspaceV1 {
  if (target !== "sandbox" && target !== "host")
    throw new TypeError("Execution target is invalid.");
  return rtCodeWorkspaces(ctx).setExecutionTarget(codeId(id), target);
}

export function selectCodeWorkspace(
  ctx: FounderRuntimeContext,
  id: unknown,
): void {
  const workspace =
    id === null ? undefined : rtCodeWorkspaces(ctx).get(codeId(id));
  if (workspace && workspace.projectId !== ctx.state.projectId) {
    throw new TypeError("This folder belongs to a different project.");
  }
  const previousId = ctx.state.activeCodeWorkspace;
  if (previousId === workspace?.id) return;
  ctx.state.founderState.saveSelectedCodeWorkspace(workspace?.id);
  ctx.state.activeCodeWorkspace = workspace?.id;
  if (ctx.state.activeCodeWorkspace) {
    rtWarmCodeRemoteStatus(ctx, ctx.state.activeCodeWorkspace);
  }
  const changedId = workspace?.id ?? previousId;
  if (changedId) rtCodeChanged(ctx, changedId);
}

export async function removeCodeWorkspace(
  ctx: FounderRuntimeContext,
  id: unknown,
): Promise<void> {
  const wsId = codeId(id);
  ctx.state.codeTerminal?.stopWorkspace(wsId);
  ctx.state.codeToolchainCache.delete(wsId);
  ctx.state.codeRemoteStatusCache.delete(wsId);
  ctx.state.codeRemoteStatusInflight.delete(wsId);
  await rtCodeWorkspaces(ctx).remove(wsId);
  if (ctx.state.activeCodeWorkspace === wsId) selectCodeWorkspace(ctx, null);
}

export async function codeDiff(
  ctx: FounderRuntimeContext,
  id: unknown,
): Promise<string> {
  return rtCodeWorkspaces(ctx).diff(codeId(id));
}

export async function codeParsedDiff(
  ctx: FounderRuntimeContext,
  id: unknown,
): Promise<readonly ParsedDiffFileV1[]> {
  return rtCodeWorkspaces(ctx).parsedDiff(codeId(id));
}

/** The folder on this computer behind a workspace, for showing its pages. */
export function codeFolderOnThisComputer(
  ctx: FounderRuntimeContext,
  id: unknown,
): string {
  const root = rtCodeWorkspaces(ctx).hostReadableRoot(codeId(id));
  if (!root) throw new TypeError("That folder is not on this computer.");
  return root;
}

export async function codeRevertFile(
  ctx: FounderRuntimeContext,
  id: unknown,
  filePath: unknown,
): Promise<string> {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.length > 500)
    throw new TypeError("File path is invalid.");
  const wsId = codeId(id);
  const result = await rtCodeWorkspaces(ctx).revertFile(wsId, filePath.trim(), {
    kind: "owner",
  });
  rtCodeChanged(ctx, wsId);
  return result;
}

export async function codeRevertHunk(
  ctx: FounderRuntimeContext,
  id: unknown,
  filePath: unknown,
  hunkIndex: unknown,
): Promise<string> {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.length > 500)
    throw new TypeError("File path is invalid.");
  if (
    typeof hunkIndex !== "number" ||
    !Number.isSafeInteger(hunkIndex) ||
    hunkIndex < 0
  )
    throw new TypeError("Hunk index is invalid.");
  const wsId = codeId(id);
  const result = await rtCodeWorkspaces(ctx).revertHunk(
    wsId,
    filePath.trim(),
    hunkIndex,
    { kind: "owner" },
  );
  rtCodeChanged(ctx, wsId);
  return result;
}

export async function codeExportPreview(
  ctx: FounderRuntimeContext,
  id: unknown,
): Promise<ExportPreviewV1> {
  return rtCodeWorkspaces(ctx).previewExportToHost(codeId(id));
}

export async function codeExportApply(
  ctx: FounderRuntimeContext,
  id: unknown,
): Promise<ExportResultV1> {
  const wsId = codeId(id);
  const result = await rtCodeWorkspaces(ctx).exportToHost(wsId);
  rtCodeChanged(ctx, wsId);
  return result;
}

export async function codeBranches(
  ctx: FounderRuntimeContext,
  id: unknown,
): Promise<CodeBranchesV1> {
  return rtCodeWorkspaces(ctx).branches(codeId(id));
}

export async function codeCheckout(
  ctx: FounderRuntimeContext,
  id: unknown,
  branch: unknown,
  create?: unknown,
): Promise<string> {
  if (typeof branch !== "string" || !branch.trim() || branch.length > 100)
    throw new TypeError("Branch name is invalid.");
  if (create !== undefined && typeof create !== "boolean")
    throw new TypeError("Create flag is invalid.");
  const wsId = codeId(id);
  const message = await rtCodeWorkspaces(ctx).checkout(
    wsId,
    branch.trim(),
    create === true ? { create: true } : {},
  );
  ctx.state.codeRemoteStatusCache.delete(wsId);
  rtCodeChanged(ctx, wsId);
  return message;
}

export async function codeLog(
  ctx: FounderRuntimeContext,
  id: unknown,
  limit?: unknown,
): Promise<readonly CodeCommitLogEntryV1[]> {
  const parsedLimit =
    limit === undefined
      ? 30
      : typeof limit === "number" &&
          Number.isSafeInteger(limit) &&
          limit >= 1 &&
          limit <= 200
        ? limit
        : undefined;
  if (parsedLimit === undefined)
    throw new TypeError("Commit log limit is invalid.");
  return rtCodeWorkspaces(ctx).log(codeId(id), { limit: parsedLimit });
}

export async function codeCommit(
  ctx: FounderRuntimeContext,
  id: unknown,
  message: unknown,
  branch?: unknown,
): Promise<string> {
  if (typeof message !== "string" || !message.trim() || message.length > 2_000)
    throw new TypeError("Commit message is invalid.");
  if (
    branch !== undefined &&
    (typeof branch !== "string" || branch.length > 100)
  )
    throw new TypeError("Branch name is invalid.");
  const wsId = codeId(id);
  await rtApplyStoredOrHostGitAuthor(ctx, wsId);
  const cleanBranch =
    typeof branch === "string" && branch.trim() ? branch.trim() : undefined;
  const summary = await rtCodeWorkspaces(ctx).commit(
    wsId,
    message.trim(),
    cleanBranch,
    { kind: "owner" },
  );
  ctx.state.codeRemoteStatusCache.delete(wsId);
  rtCodeChanged(ctx, wsId);
  return summary;
}

export async function codeRemote(
  ctx: FounderRuntimeContext,
  id: unknown,
): Promise<{ readonly github?: string; readonly url: string } | undefined> {
  return rtCodeWorkspaces(ctx).remote(codeId(id));
}

export async function codeFetch(
  ctx: FounderRuntimeContext,
  id: unknown,
  token?: string,
): Promise<{
  readonly remote: string;
  readonly refs: readonly { readonly ref: string; readonly commit: string }[];
}> {
  const wsId = codeId(id);
  const result = await rtCodeWorkspaces(ctx).fetch(
    wsId,
    token ? { token } : {},
  );
  ctx.state.codeRemoteStatusCache.delete(wsId);
  rtCodeChanged(ctx, wsId);
  return result;
}

export async function codePull(
  ctx: FounderRuntimeContext,
  id: unknown,
  token?: string,
): Promise<string> {
  const wsId = codeId(id);
  const result = await rtCodeWorkspaces(ctx).pull(wsId, {
    actor: { kind: "owner" },
    ...(token ? { token } : {}),
  });
  ctx.state.codeRemoteStatusCache.delete(wsId);
  rtCodeChanged(ctx, wsId);
  return result;
}

export async function codePush(
  ctx: FounderRuntimeContext,
  id: unknown,
  branch: unknown,
  token?: string,
): Promise<string> {
  if (typeof branch !== "string" || !branch.trim() || branch.length > 100)
    throw new TypeError("Branch name is invalid.");
  const wsId = codeId(id);
  const result = await rtCodeWorkspaces(ctx).push(
    wsId,
    branch.trim(),
    token ? { token } : {},
  );
  ctx.state.codeRemoteStatusCache.delete(wsId);
  rtCodeChanged(ctx, wsId);
  return result;
}

export async function codeGitAuthor(ctx: FounderRuntimeContext): Promise<{
  readonly email: string;
  readonly name: string;
  readonly source: "host" | "saved" | "unset";
}> {
  const saved = ctx.state.founderState.loadGitAuthor();
  if (saved) return { ...saved, source: "saved" };
  const host = await rtHostGitClient(ctx)
    .readHostGitAuthor()
    .catch(() => undefined);
  if (host) return { ...host, source: "host" };
  return { email: "", name: "", source: "unset" };
}

export async function setCodeGitAuthor(
  ctx: FounderRuntimeContext,
  name: unknown,
  email: unknown,
): Promise<{
  readonly email: string;
  readonly name: string;
  readonly source: "saved";
}> {
  if (typeof name !== "string" || typeof email !== "string")
    throw new TypeError("Git author name and email are required.");
  ctx.state.founderState.saveGitAuthor({ email, name });
  const saved = ctx.state.founderState.loadGitAuthor()!;
  const workspaces = rtCodeWorkspaces(ctx);
  for (const ws of workspaces.list()) {
    await workspaces
      .setAuthor(ws.id, saved.name, saved.email)
      .catch(() => undefined);
  }
  return { ...saved, source: "saved" };
}

export async function codeToolchains(
  ctx: FounderRuntimeContext,
  workspaceId?: unknown,
): Promise<ToolchainReportV1> {
  const wsId =
    workspaceId === undefined || workspaceId === null
      ? undefined
      : codeId(workspaceId);
  const cacheKey = wsId ?? "__system__";
  const cached = ctx.state.codeToolchainCache.get(cacheKey);
  if (cached) return cached;
  const report = await inspectToolchains(rtCodeWorkspaces(ctx).sandbox, wsId);
  ctx.state.codeToolchainCache.set(cacheKey, report);
  return report;
}

export async function provisionCodeToolchains(
  ctx: FounderRuntimeContext,
): Promise<ToolchainProvisionResultV1> {
  const result = await provisionToolchains(rtCodeWorkspaces(ctx).sandbox);
  ctx.state.codeToolchainCache.clear();
  ctx.state.codeToolchainCache.set("__system__", result.report);
  return result;
}

export async function codeDiagnostics(
  ctx: FounderRuntimeContext,
  id: unknown,
  paths?: unknown,
): Promise<DiagnosticsResultV1> {
  const wsId = codeId(id);
  let targetPaths: string[] = [];
  if (paths !== undefined) {
    if (
      !Array.isArray(paths) ||
      paths.length > 50 ||
      !paths.every(
        (item): item is string =>
          typeof item === "string" &&
          item.trim().length > 0 &&
          item.length <= 500,
      )
    ) {
      throw new TypeError("Diagnostic paths are invalid.");
    }
    targetPaths = paths.map((item) => item.trim());
  }
  if (targetPaths.length === 0) {
    const parsed = await rtCodeWorkspaces(ctx).parsedDiff(wsId);
    targetPaths = parsed
      .filter((entry) => entry.status !== "deleted")
      .map((entry) => entry.displayPath);
  }
  await rtCodeWorkspaces(ctx).ensureSandboxSynced(wsId);
  return runPostEditDiagnostics(
    rtCodeWorkspaces(ctx).sandbox,
    wsId,
    targetPaths,
  );
}

export async function codeTerminalStart(
  ctx: FounderRuntimeContext,
  id: unknown,
): Promise<{
  readonly reused: boolean;
  readonly running: boolean;
  readonly workspaceId: string;
}> {
  const wsId = codeId(id);
  rtCodeWorkspaces(ctx).get(wsId);
  await rtCodeWorkspaces(ctx).ensureSandboxSynced(wsId);
  return rtCodeTerminalManager(ctx).startShell(wsId);
}

export function codeTerminalWrite(
  ctx: FounderRuntimeContext,
  id: unknown,
  data: unknown,
): void {
  if (typeof data !== "string")
    throw new TypeError("Terminal input must be a string.");
  const wsId = codeId(id);
  rtCodeWorkspaces(ctx).get(wsId);
  rtCodeTerminalManager(ctx).writeShell(wsId, data);
}

export function codeTerminalStop(
  ctx: FounderRuntimeContext,
  id: unknown,
): boolean {
  const wsId = codeId(id);
  return ctx.state.codeTerminal?.stopShell(wsId) ?? false;
}

export function codeTerminalBuffer(
  ctx: FounderRuntimeContext,
  id: unknown,
): {
  readonly buffer: string;
  readonly running: boolean;
} {
  const wsId = codeId(id);
  const manager = ctx.state.codeTerminal;
  return {
    buffer: manager ? manager.getBuffer(wsId) : "",
    running: manager ? manager.isShellRunning(wsId) : false,
  };
}

export function codeTerminalClear(
  ctx: FounderRuntimeContext,
  id: unknown,
): void {
  const wsId = codeId(id);
  ctx.state.codeTerminal?.clearBuffer(wsId);
}

export function codeProcessesList(
  ctx: FounderRuntimeContext,
  id: unknown,
): readonly BackgroundProcessInfoV1[] {
  const wsId = codeId(id);
  return ctx.state.codeTerminal
    ? ctx.state.codeTerminal.listProcesses(wsId)
    : [];
}

export function codeProcessStop(
  ctx: FounderRuntimeContext,
  processId: unknown,
): BackgroundProcessInfoV1 {
  if (typeof processId !== "string" || !/^proc_[a-f0-9]{8}$/u.test(processId))
    throw new TypeError("Process identifier is invalid.");
  return rtCodeTerminalManager(ctx).stopProcess(processId);
}

export function getActiveCodeWorkspaceRoot(
  ctx: FounderRuntimeContext,
): string | undefined {
  return getCodeWorkspaceRoot(getActiveCodeWorkspace(ctx));
}

export function getActiveCodeWorkspace(
  ctx: FounderRuntimeContext,
  workspaceId?: string,
  projectId?: string | null,
): CodeWorkspaceV1 | undefined {
  const targetCtx = resolveProjectContext(ctx, projectId);
  const resolvedId = workspaceId ?? targetCtx.state.activeCodeWorkspace;
  if (!resolvedId) return undefined;
  return rtCodeWorkspaces(targetCtx)
    .list()
    .find(
      (workspace) =>
        workspace.id === resolvedId &&
        workspace.projectId === targetCtx.state.projectId,
    );
}

export function getCodeWorkspaceRoot(
  workspace: CodeWorkspaceV1 | undefined,
): string | undefined {
  if (!workspace) return undefined;
  if (workspace.source.kind === "worktree") {
    return workspace.source.worktreePath;
  }
  if (workspace.source.kind === "folder") {
    return workspace.source.hostPath;
  }
  return undefined;
}

export function getModelScorecard(
  ctx: FounderRuntimeContext,
): readonly ModelScorecardSummaryRowV1[] {
  return ctx.state.modelScorecard.summarize();
}

export function recordModelComparisonPreference(
  ctx: FounderRuntimeContext,
  input: unknown,
): readonly ModelScorecardSummaryRowV1[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Model comparison preference payload is invalid.");
  }
  const record = input as Record<string, unknown>;
  let providerId =
    typeof record["providerId"] === "string" ? record["providerId"].trim() : "";
  let modelId =
    typeof record["modelId"] === "string" ? record["modelId"].trim() : "";
  if (
    (!providerId || !modelId) &&
    typeof record["winnerModelValue"] === "string"
  ) {
    const raw = record["winnerModelValue"].trim();
    const sep = raw.indexOf("|");
    if (sep > 0) {
      providerId = providerId || raw.slice(0, sep).trim();
      modelId = modelId || raw.slice(sep + 1).trim();
    } else if (raw) {
      providerId = providerId || raw;
      modelId = modelId || raw;
    }
  }
  if (!providerId || !modelId) {
    throw new TypeError(
      "Model comparison preference requires a winning provider and model.",
    );
  }
  const modelLabel =
    typeof record["modelLabel"] === "string" && record["modelLabel"].trim()
      ? record["modelLabel"].trim().slice(0, 160)
      : rtFriendlyModelLabel(ctx, providerId, modelId);
  const latencyMs =
    typeof record["latencyMs"] === "number" &&
    Number.isFinite(record["latencyMs"]) &&
    record["latencyMs"] >= 0
      ? record["latencyMs"]
      : undefined;
  const costUsd =
    typeof record["costUsd"] === "number" &&
    Number.isFinite(record["costUsd"]) &&
    record["costUsd"] >= 0
      ? record["costUsd"]
      : undefined;
  const taskKind =
    typeof record["taskKind"] === "string" && record["taskKind"].trim()
      ? record["taskKind"].trim().slice(0, 64)
      : "comparison";
  rtRecordScorecardEvent(ctx, {
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    modelId,
    modelLabel,
    outcome: "success",
    providerId,
    taskKind,
  });
  return ctx.state.modelScorecard.summarize();
}

export function resetModelScorecard(ctx: FounderRuntimeContext): void {
  ctx.state.modelScorecard.reset();
}

export function rtFriendlyModelLabel(
  ctx: FounderRuntimeContext,
  providerId: string,
  modelId: string,
): string {
  return localCliModelLabelFor(providerId, modelId) ?? modelId;
}

export async function rtResolvedModelDisplayLabel(
  ctx: FounderRuntimeContext,
  definition: RuntimeProviderDefinition,
  modelId: string,
): Promise<string> {
  const cliLabel = localCliModelLabelFor(definition.id, modelId);
  if (cliLabel) return cliLabel;
  if (definition.id === "openrouter") {
    const catalogue = await rtCatalogueStore(ctx)
      .view()
      .catch(() => undefined);
    const listed = catalogue?.models.find((entry) => entry.modelId === modelId);
    if (listed?.displayName) return listed.displayName;
  }
  const fabric = await import("@teyrin/model-fabric");
  const reviewed =
    fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
      (entry) => entry.provider === definition.id && entry.model === modelId,
    ) ??
    fabric.REVIEWED_MODEL_CATALOGUE_V1.find((entry) => entry.model === modelId);
  return reviewed?.displayName ?? modelId;
}

export function rtRecordScorecardEvent(
  ctx: FounderRuntimeContext,
  input: ModelScorecardEventInputV1,
): void {
  try {
    ctx.state.modelScorecard.record({
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      ...input,
    });
  } catch {
    // Passive telemetry must never interrupt chat or coding runs.
  }
}

export function rtRecordVerifiedScorecardOutcome(
  ctx: FounderRuntimeContext,
  input: ModelScorecardVerifiedTaskOutcomeInputV1,
): void {
  try {
    ctx.state.modelScorecard.recordVerifiedTaskOutcome({
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      ...input,
    });
  } catch {
    // Passive telemetry must never interrupt chat or coding runs.
  }
}

export async function undoCode(
  ctx: FounderRuntimeContext,
  id: unknown,
  commit: unknown,
): Promise<CodeWorkspaceV1> {
  if (typeof commit !== "string") throw new TypeError("Checkpoint is invalid.");
  const workspace = await rtCodeWorkspaces(ctx).undoTo(codeId(id), commit);
  if (ctx.state.lastCodingRoute) {
    rtRecordScorecardEvent(ctx, {
      modelId: ctx.state.lastCodingRoute.modelId,
      ...(ctx.state.lastCodingRoute.modelLabel
        ? { modelLabel: ctx.state.lastCodingRoute.modelLabel }
        : {}),
      outcome: "undo",
      providerId: ctx.state.lastCodingRoute.providerId,
      taskKind: ctx.state.lastCodingRoute.taskKind,
    });
  }
  ctx.state.codeRemoteStatusCache.delete(workspace.id);
  rtCodeChanged(ctx, workspace.id);
  return workspace;
}
