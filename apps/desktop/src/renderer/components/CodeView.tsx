import { useCallback, useEffect, useRef, useState } from "react";

import "../styles/pages.css";
import "../styles/workspace-views-polish.css";

import { Icon } from "../components";
import { errorMessage } from "../types/app";
import { CodeDiffViewer } from "./CodeDiffViewer";
import { CodeGitPanel } from "./CodeGitPanel";
import {
  CodeDiagnosticsCard,
  CodeExportPreviewCard,
  CodeToolchainsCard,
} from "./CodePanels";
import { CodeTerminalPane } from "./CodeTerminalPane";
import { CodeWorkspaceBar, type CodeTabId } from "./CodeWorkspaceBar";
import type { ChatMode } from "./Composer";
import { shortPath } from "./projects/project-helpers";

export interface CodeViewProps {
  readonly initialTab?: CodeTabId;
  readonly onAskAboutWorkspace?: (
    prompt: string,
    workspaceName?: string,
    mode?: ChatMode,
    workspaceId?: string,
  ) => void;
  readonly onBack?: () => void;
  readonly onOpenConnections?: () => void;
  /** The project this folder belongs to, named on the way back. */
  readonly projectName?: string | undefined;
}

function folderLocation(workspace: CodeWorkspaceView): string {
  if (workspace.source.kind === "clone") {
    return `A copy of ${workspace.source.url}`;
  }
  if (workspace.source.kind === "worktree") {
    return `A separate copy on ${workspace.source.branch}`;
  }
  return workspace.source.hostPath
    ? shortPath(workspace.source.hostPath)
    : workspace.source.label;
}

export function CodeView({
  initialTab = "changes",
  onAskAboutWorkspace,
  onBack,
  onOpenConnections,
  projectName,
}: CodeViewProps = {}) {
  const [state, setState] = useState<CodeStateView | null>(null);
  const [parsedDiff, setParsedDiff] = useState<readonly ParsedDiffFileView[]>(
    [],
  );
  const [activeTab, setActiveTab] = useState<CodeTabId>(initialTab);
  const [branches, setBranches] = useState<CodeBranchesView | null>(null);
  const [branchesLoaded, setBranchesLoaded] = useState(false);
  const [remoteStatus, setRemoteStatus] = useState<CodeRemoteStatusView | null>(
    null,
  );
  const [remoteChecking, setRemoteChecking] = useState(false);
  const [commits, setCommits] = useState<readonly CodeCommitLogEntryView[]>([]);
  const [gitAuthor, setGitAuthor] = useState<CodeGitAuthorView | null>(null);
  const [terminalBuffer, setTerminalBuffer] = useState("");
  const [shellRunning, setShellRunning] = useState(false);
  const [processes, setProcesses] = useState<
    readonly CodeBackgroundProcessView[]
  >([]);
  const [exportPreview, setExportPreview] =
    useState<CodeExportPreviewView | null>(null);
  const [showToolchains, setShowToolchains] = useState(false);
  const [toolchainsLoading, setToolchainsLoading] = useState(false);
  const [toolchainReport, setToolchainReport] =
    useState<CodeToolchainReportView | null>(null);
  const [diagnostics, setDiagnostics] =
    useState<CodeDiagnosticsResultView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progressDetail, setProgressDetail] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const activeRef = useRef<string | undefined>(undefined);
  const actingRef = useRef(false);
  const gitAuthorLoadedRef = useRef(false);
  const toolchainCacheRef = useRef<Map<string, CodeToolchainReportView>>(
    new Map(),
  );
  const code = window.teyrin?.code;

  const active = state?.workspaces.find(
    (entry) => entry.id === state.activeWorkspaceId,
  );
  activeRef.current = active?.id;

  const refreshRemoteStatus = useCallback(
    async (workspaceId: string | undefined, forceRefresh = false) => {
      if (!code?.remoteStatus || !workspaceId) {
        setRemoteStatus(null);
        setRemoteChecking(false);
        return;
      }
      setRemoteChecking(true);
      try {
        const nextStatus = await code.remoteStatus(workspaceId, forceRefresh);
        if (activeRef.current === workspaceId) {
          setRemoteStatus(nextStatus);
        }
      } catch {
        // Non-blocking: leave prior status or omit if unreachable.
      } finally {
        if (activeRef.current === workspaceId) {
          setRemoteChecking(false);
        }
      }
    },
    [code],
  );

  useEffect(() => {
    setRemoteStatus(null);
    if (!active?.id) return;
    void refreshRemoteStatus(active.id, false);
  }, [active?.id, refreshRemoteStatus]);

  const refreshWorkspaceData = useCallback(
    async (workspaceId: string | undefined) => {
      if (!code || !workspaceId) {
        setParsedDiff([]);
        setBranches(null);
        setBranchesLoaded(false);
        setCommits([]);
        setTerminalBuffer("");
        setShellRunning(false);
        setProcesses([]);
        return;
      }
      setBranches(null);
      setBranchesLoaded(false);
      // Resolve live Git branch immediately rather than waiting behind diff/log or flashing stale baseBranch.
      const branchesPromise =
        code.branches?.(workspaceId).catch(() => null) ?? Promise.resolve(null);
      void branchesPromise.then((branchInfo) => {
        if (activeRef.current !== workspaceId) return;
        setBranches(branchInfo);
        setBranchesLoaded(true);
      });
      const needAuthor = !gitAuthorLoadedRef.current && Boolean(code.gitAuthor);
      const [diffFiles, branchInfo, commitLog, termState, procList, author] =
        await Promise.all([
          code.parsedDiff?.(workspaceId).catch(() => []) ?? Promise.resolve([]),
          branchesPromise,
          code.log?.(workspaceId, 25).catch(() => []) ?? Promise.resolve([]),
          code.terminalBuffer?.(workspaceId).catch(() => ({
            buffer: "",
            running: false,
          })) ?? Promise.resolve({ buffer: "", running: false }),
          code.processesList?.(workspaceId).catch(() => []) ??
            Promise.resolve([]),
          needAuthor
            ? code.gitAuthor!().catch(() => null)
            : Promise.resolve(null),
        ]);
      if (author) {
        gitAuthorLoadedRef.current = true;
        setGitAuthor(author);
      }
      if (activeRef.current !== workspaceId) return;
      setParsedDiff(diffFiles);
      setBranches(branchInfo);
      setBranchesLoaded(true);
      setCommits(commitLog);
      setTerminalBuffer(termState.buffer);
      setShellRunning(termState.running);
      setProcesses(procList);
    },
    [code],
  );

  const refresh = useCallback(async () => {
    if (!code) return;
    const next = await code.state();
    setState(next);
    activeRef.current = next.activeWorkspaceId;
    if (next.activeWorkspaceId) {
      await refreshWorkspaceData(next.activeWorkspaceId);
    } else {
      await refreshWorkspaceData(undefined);
      if (!gitAuthorLoadedRef.current && code.gitAuthor) {
        const author = await code.gitAuthor().catch(() => null);
        if (author) {
          gitAuthorLoadedRef.current = true;
          setGitAuthor(author);
        }
      }
    }
  }, [code, refreshWorkspaceData]);

  useEffect(() => {
    if (!code) return undefined;
    void refresh().catch(() => setStatus("This folder could not be loaded."));
    const stopChanged = code.onChanged(({ workspaceId }) => {
      // Avoid duplicate full refreshes while a user-initiated action in `act()`
      // is already in flight and will refresh once on completion.
      if (actingRef.current) return;
      if (workspaceId !== activeRef.current) {
        void code
          .state()
          .then(setState)
          .catch(() => undefined);
        return;
      }
      void refresh().catch(() => undefined);
    });
    const stopProgress = code.onProgress?.((event) => {
      if (event.detail) {
        setProgressDetail(event.detail);
      }
    });
    const stopTerminal = code.onTerminalOutput?.((event) => {
      if (event.workspaceId !== activeRef.current) return;
      if (event.chunk) {
        setTerminalBuffer((prev) => `${prev}${event.chunk}`.slice(-128_000));
      }
      const isShellExit =
        event.kind === "shell_exited" ||
        event.event === "shell_exited" ||
        ((event.source === "shell" || event.source === "status") &&
          !event.processId &&
          (event.exited === true ||
            event.running === false ||
            event.status === "exited" ||
            event.status === "stopped"));
      if (isShellExit) {
        setShellRunning(false);
      } else if (
        (event.source === "shell" || event.source === "status") &&
        !event.processId &&
        (event.running === true || event.status === "running")
      ) {
        setShellRunning(true);
      }
      const isProcessExit =
        event.kind === "process_exited" ||
        event.event === "process_exited" ||
        (Boolean(event.processId) &&
          (event.source === "status" ||
            event.exited === true ||
            event.status === "exited" ||
            event.status === "stopped"));
      if (isProcessExit && event.processId) {
        setProcesses((prev) =>
          prev.map((proc) =>
            proc.id === event.processId
              ? {
                  ...proc,
                  status: event.status === "stopped" ? "stopped" : "exited",
                  ...(event.exitCode !== undefined
                    ? { exitCode: event.exitCode }
                    : {}),
                  endedAt: event.at,
                }
              : proc,
          ),
        );
        void code
          .processesList?.(event.workspaceId)
          .then((list) => {
            if (activeRef.current === event.workspaceId) setProcesses(list);
          })
          .catch(() => undefined);
      }
    });
    return () => {
      stopChanged();
      stopProgress?.();
      stopTerminal?.();
    };
  }, [code, refresh]);

  async function act(label: string, action: () => Promise<unknown>) {
    actingRef.current = true;
    setBusy(label);
    setProgressDetail(null);
    setStatus(null);
    try {
      const result = await action();
      await refresh();
      if (typeof result === "string" && result.trim()) {
        setStatus(result);
      }
    } catch (error) {
      const msg = errorMessage(error, "That action did not complete.");
      if (!/cancelled/iu.test(msg)) setStatus(msg);
    } finally {
      actingRef.current = false;
      setBusy(null);
      setProgressDetail(null);
    }
  }

  async function handleOpenExportPreview() {
    if (!code?.exportPreview || !active) return;
    setBusy("Checking the changes…");
    setStatus(null);
    try {
      const preview = await code.exportPreview(active.id);
      setExportPreview(preview);
    } catch (error) {
      setStatus(errorMessage(error, "The changes could not be checked."));
    } finally {
      setBusy(null);
    }
  }

  async function handleToggleToolchains() {
    const nextOpen = !showToolchains;
    setShowToolchains(nextOpen);
    if (!nextOpen || !code?.toolchains) return;
    const cacheKey = active?.id ?? "__system__";
    const cached = toolchainCacheRef.current.get(cacheKey);
    if (cached) {
      setToolchainReport(cached);
      return;
    }
    setToolchainsLoading(true);
    try {
      const report = await code.toolchains(active?.id);
      toolchainCacheRef.current.set(cacheKey, report);
      setToolchainReport(report);
    } catch (error) {
      setStatus(errorMessage(error, "The installed tools could not be read."));
    } finally {
      setToolchainsLoading(false);
    }
  }

  async function handleProvisionToolchains() {
    if (!code?.provisionToolchains) return;
    setBusy("Installing developer tools…");
    setStatus(null);
    try {
      const res = await code.provisionToolchains();
      toolchainCacheRef.current.clear();
      toolchainCacheRef.current.set(active?.id ?? "__system__", res.report);
      setToolchainReport(res.report);
      setStatus(
        res.ok
          ? res.installed.length > 0
            ? `Installed: ${res.installed.join(", ")}.`
            : "All core toolchains are already installed."
          : res.warnings[0] || "Toolchain installation reported errors.",
      );
    } catch (error) {
      setStatus(errorMessage(error, "Toolchain installation failed."));
    } finally {
      setBusy(null);
    }
  }

  async function handleRunDiagnostics() {
    if (!code?.diagnostics || !active) return;
    setBusy("Checking the code…");
    setStatus(null);
    try {
      const result = await code.diagnostics(active.id);
      setDiagnostics(result);
    } catch (error) {
      setStatus(errorMessage(error, "The check did not finish."));
    } finally {
      setBusy(null);
    }
  }

  if (!code) {
    return (
      <div className="page-scroll">
        <section aria-labelledby="route-heading" className="page-container">
          <header className="page-header">
            <div className="page-header__text">
              <h1 id="route-heading">Folder</h1>
              <p>Folders are available in the desktop app.</p>
            </div>
          </header>
        </section>
      </div>
    );
  }

  const activeMode =
    active?.mode ??
    (active?.source.kind === "worktree" ? "worktree" : "sandbox");
  const currentBranch =
    branches?.current ||
    remoteStatus?.currentBranch ||
    (branchesLoaded ? active?.baseBranch : undefined);
  const others = state?.workspaces ?? [];

  return (
    <div className="page-scroll">
      <section
        aria-labelledby="route-heading"
        className="page-container folder-page"
      >
        {onBack && (
          <button className="back-link" onClick={onBack} type="button">
            <Icon name="chevron" />
            <span>{projectName ?? "Projects"}</span>
          </button>
        )}
        <header className="page-header">
          <div className="page-header__text">
            <h1 id="route-heading">{active?.name ?? "Folders"}</h1>
            {active && <p>{folderLocation(active)}</p>}
          </div>
          {others.length > 1 && (
            <div className="page-header__actions">
              <label className="field field--inline">
                <span className="sr-only">Folder</span>
                <select
                  aria-label="Folder"
                  disabled={busy !== null}
                  onChange={(event) => {
                    const id = event.target.value;
                    setExportPreview(null);
                    setDiagnostics(null);
                    void act("Opening folder…", () => code.select(id));
                  }}
                  value={active?.id ?? ""}
                >
                  {!active && <option value="">Choose a folder</option>}
                  {others.map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>
                      {workspace.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
        </header>

        {(busy || progressDetail || status) && (
          <p className="status-banner" role="status">
            {busy ? (progressDetail ?? busy) : status}
          </p>
        )}

        {state && others.length === 0 && (
          <section aria-labelledby="code-empty-heading" className="page-empty">
            <span aria-hidden="true" className="page-empty__icon">
              <Icon name="folder" />
            </span>
            <h2 id="code-empty-heading">No folder yet</h2>
            <p>
              Add a folder and Teyrin can read and edit what is in it. Its
              changes, terminal and history then appear here.
            </p>
            <button
              className="primary-button"
              disabled={busy !== null}
              onClick={() =>
                void act("Opening folder…", () => code.openFolder())
              }
              type="button"
            >
              <Icon name="plus" />
              <span>Add folder</span>
            </button>
          </section>
        )}
        {active && (
          <div className="code-workspace-main">
            <CodeWorkspaceBar
              active={active}
              activeMode={activeMode}
              activeTab={activeTab}
              busy={busy !== null}
              canExportToHost={
                Boolean(code.exportPreview) &&
                active.source.kind !== "clone" &&
                activeMode !== "direct"
              }
              canInspectToolchains={Boolean(code.toolchains)}
              canPullLatest={Boolean(code.pull)}
              canRunDiagnostics={Boolean(code.diagnostics)}
              changedFilesCount={parsedDiff.length}
              currentBranch={currentBranch}
              onAskAboutWorkspace={
                onAskAboutWorkspace
                  ? (prompt, mode) =>
                      onAskAboutWorkspace(prompt, active.name, mode, active.id)
                  : undefined
              }
              onOpenConnections={onOpenConnections}
              onOpenExportPreview={() => void handleOpenExportPreview()}
              onPullLatest={() =>
                void act("Getting the latest…", async () => {
                  const res = await code.pull!(active.id);
                  void refreshRemoteStatus(active.id, true);
                  return res;
                })
              }
              onRefreshRemoteStatus={
                code.remoteStatus
                  ? () => void refreshRemoteStatus(active.id, true)
                  : undefined
              }
              onRunDiagnostics={() => void handleRunDiagnostics()}
              onSelectTab={setActiveTab}
              {...(code.setExecution && activeMode !== "sandbox"
                ? {
                    onSetExecution: (target: "sandbox" | "host") =>
                      void act(
                        target === "host"
                          ? "Switching to this computer…"
                          : "Switching to the sandbox…",
                        async () => {
                          await code.setExecution!(active.id, target);
                          return target === "host"
                            ? `Commands for ${active.name} now run on this computer, after your approval.`
                            : `Commands for ${active.name} now run in the sandbox.`;
                        },
                      ),
                  }
                : {})}
              onToggleToolchains={() => void handleToggleToolchains()}
              remoteChecking={remoteChecking}
              remoteStatus={remoteStatus}
              showToolchains={showToolchains}
            />

            {exportPreview && (
              <CodeExportPreviewCard
                busy={busy !== null}
                onCancel={() => setExportPreview(null)}
                onConfirm={() =>
                  void act("Copying the changes to your folder…", async () => {
                    const res = await code.exportApply!(active.id);
                    setExportPreview(null);
                    return res.summary;
                  })
                }
                preview={exportPreview}
              />
            )}

            {showToolchains &&
              (toolchainReport ? (
                <CodeToolchainsCard
                  busy={busy !== null}
                  {...(code.provisionToolchains
                    ? {
                        onProvision: () => void handleProvisionToolchains(),
                      }
                    : {})}
                  report={toolchainReport}
                />
              ) : toolchainsLoading ? (
                <p className="status-banner" role="status">
                  Looking at the installed tools…
                </p>
              ) : null)}

            {diagnostics && (
              <CodeDiagnosticsCard
                diagnostics={diagnostics}
                onDismiss={() => setDiagnostics(null)}
              />
            )}

            {activeTab === "changes" && (
              <CodeDiffViewer
                baseBranch={active.baseBranch}
                baseCommit={active.baseCommit}
                busy={busy !== null}
                files={parsedDiff}
                onRevertFile={(filePath) =>
                  void act(`Reverting ${filePath}…`, () =>
                    code.revertFile!(active.id, filePath),
                  )
                }
                onRevertHunk={(filePath, hunkIndex) =>
                  void act(`Reverting hunk in ${filePath}…`, () =>
                    code.revertHunk!(active.id, filePath, hunkIndex),
                  )
                }
                workspaceMode={activeMode}
              />
            )}

            {activeTab === "terminal" && (
              <CodeTerminalPane
                buffer={terminalBuffer}
                busy={busy !== null}
                onClearBuffer={() => {
                  void code.terminalClear?.(active.id);
                  setTerminalBuffer("");
                }}
                onRefreshProcesses={() =>
                  void code
                    .processesList?.(active.id)
                    .then(setProcesses)
                    .catch(() => undefined)
                }
                onStartShell={() =>
                  void act("Starting the terminal…", async () => {
                    const started = await code.terminalStart!(active.id);
                    setShellRunning(started.running);
                  })
                }
                onStopProcess={(processId) =>
                  void act("Stopping process…", () =>
                    code.processStop!(processId),
                  )
                }
                onStopShell={() =>
                  void act("Stopping the terminal…", async () => {
                    await code.terminalStop!(active.id);
                    setShellRunning(false);
                  })
                }
                onWriteShell={(data) => {
                  void code.terminalWrite?.(active.id, data).catch((err) => {
                    setStatus(
                      errorMessage(
                        err,
                        "That could not be typed into the terminal.",
                      ),
                    );
                  });
                }}
                processes={processes}
                shellRunning={shellRunning}
              />
            )}

            {activeTab === "git" && (
              <CodeGitPanel
                branches={branches}
                busy={busy !== null}
                commits={commits}
                gitAuthor={gitAuthor}
                onCheckout={(branch, create) =>
                  void act(`Switching to ${branch}…`, async () => {
                    const res = await code.checkout!(active.id, branch, create);
                    void refreshRemoteStatus(active.id, true);
                    return res;
                  })
                }
                onCommit={(message, branch) =>
                  void act("Committing changes…", async () => {
                    const res = await code.commit!(active.id, message, branch);
                    void refreshRemoteStatus(active.id, true);
                    return res;
                  })
                }
                onFetch={() =>
                  void act("Fetching from remote…", async () => {
                    const res = await code.fetch!(active.id);
                    void refreshRemoteStatus(active.id, true);
                    return `Fetched ${res.refs.length} ref(s) from ${res.remote}.`;
                  })
                }
                onPull={() =>
                  void act("Pulling from remote…", async () => {
                    const res = await code.pull!(active.id);
                    void refreshRemoteStatus(active.id, true);
                    return res;
                  })
                }
                onPush={(branch) =>
                  void act(`Pushing ${branch}…`, async () => {
                    const res = await code.push!(active.id, branch);
                    void refreshRemoteStatus(active.id, true);
                    return res;
                  })
                }
                onSaveGitAuthor={(name, email) =>
                  void act("Saving git author…", async () => {
                    const saved = await code.setGitAuthor!(name, email);
                    setGitAuthor(saved);
                    return `Saved git author ${saved.name} <${saved.email}>.`;
                  })
                }
                onUndoCheckpoint={(commit) =>
                  void act("Undoing to checkpoint…", () =>
                    code.undo(active.id, commit),
                  )
                }
                workspace={active}
              />
            )}
          </div>
        )}
      </section>
    </div>
  );
}
