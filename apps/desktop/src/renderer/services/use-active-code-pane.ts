import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { chatStore, type SplitPaneDrawerKind } from "../store/chat-store";
import { errorMessage, stripAnsi, type NavDestination } from "../types/app";

export interface ActiveCodePaneState {
  readonly activeWorkspace: CodeWorkspaceView | null;
  readonly branch: string | undefined;
  readonly remoteStatus: CodeRemoteStatusView | null;
  readonly remoteChecking: boolean;
  readonly parsedDiff: readonly ParsedDiffFileView[];
  readonly rawDiff: string;
  readonly terminalTail: string;
  readonly shellRunning: boolean;
  readonly setShellRunning: (workspaceId: string, running: boolean) => void;
  readonly changedFilesCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly busy: boolean;
  readonly actionMessage: string | null;
  readonly changeSequence: number;
  readonly hasRemote: boolean;
  readonly revertFile: (filePath: string) => Promise<void>;
  readonly revertHunk: (filePath: string, hunkIndex: number) => Promise<void>;
  readonly pullLatest: () => Promise<string | undefined>;
  readonly exportPreview: () => Promise<CodeExportPreviewView | null>;
  readonly exportApply: () => Promise<CodeExportResultView | null>;
  readonly commit: (
    message: string,
    branch?: string,
  ) => Promise<string | undefined>;
  readonly push: (branch?: string) => Promise<string | undefined>;
  readonly refreshRemoteStatus: (forceRefresh?: boolean) => Promise<void>;
  readonly clearActionMessage: () => void;
}

const MAX_TERMINAL_TAIL_CHARS = 16_000;

/**
 * Tracks the active code workspace's live diff, branch, GitHub freshness,
 * terminal tail, and landing controls so Chat and SplitPane work smoothly
 * alongside the conversation without bloating `main.tsx`.
 */
export function useActiveCodePane(
  projectId: string | undefined,
  workspaceId?: string | null,
  enabled = true,
): ActiveCodePaneState {
  const [activeWorkspace, setActiveWorkspace] =
    useState<CodeWorkspaceView | null>(null);
  const [branch, setBranch] = useState<string | undefined>(undefined);
  const [remoteStatus, setRemoteStatus] = useState<CodeRemoteStatusView | null>(
    null,
  );
  const [remoteChecking, setRemoteChecking] = useState(false);
  const [parsedDiff, setParsedDiff] = useState<readonly ParsedDiffFileView[]>(
    [],
  );
  const [rawDiff, setRawDiff] = useState("");
  const [terminalTail, setTerminalTail] = useState("");
  const [shellRunning, updateShellRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [changeSequence, setChangeSequence] = useState(0);
  const activeIdRef = useRef<string | undefined>(undefined);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;

  const loadRemoteStatus = useCallback(
    async (workspaceId: string | undefined, forceRefresh = false) => {
      const code = window.teyrin?.code;
      if (!code?.remoteStatus || !workspaceId) {
        setRemoteStatus(null);
        setRemoteChecking(false);
        return;
      }
      setRemoteChecking(true);
      try {
        const status = await code.remoteStatus(workspaceId, forceRefresh);
        if (activeIdRef.current === workspaceId) {
          setRemoteStatus(status);
        }
      } catch {
        // Non-blocking: ignore remote check failures on passive refresh.
      } finally {
        if (activeIdRef.current === workspaceId) {
          setRemoteChecking(false);
        }
      }
    },
    [],
  );

  const loadWorkspaceDetails = useCallback(
    async (workspaceId: string | undefined, fallbackBranch?: string) => {
      const code = window.teyrin?.code;
      if (!code || !workspaceId) {
        setParsedDiff([]);
        setRawDiff("");
        setTerminalTail("");
        updateShellRunning(false);
        setBranch(undefined);
        setRemoteStatus(null);
        return;
      }
      const [files, diffText, term, branchInfo] = await Promise.all([
        code.parsedDiff?.(workspaceId).catch(() => []) ?? Promise.resolve([]),
        code.diff?.(workspaceId).catch(() => "") ?? Promise.resolve(""),
        code.terminalBuffer?.(workspaceId).catch(() => ({
          buffer: "",
          running: false,
        })) ?? Promise.resolve({ buffer: "", running: false }),
        code.branches?.(workspaceId).catch(() => null) ?? Promise.resolve(null),
      ]);
      if (activeIdRef.current !== workspaceId) return;
      setParsedDiff(files);
      setRawDiff(diffText);
      setTerminalTail(stripAnsi(term.buffer).slice(-MAX_TERMINAL_TAIL_CHARS));
      updateShellRunning(term.running);
      setBranch(branchInfo?.current || fallbackBranch);
    },
    [],
  );

  const refresh = useCallback(
    async (checkRemote = false) => {
      const code = window.teyrin?.code;
      if (!code) return;
      const state = await code.state().catch(() => undefined);
      if (
        !state ||
        projectIdRef.current !== projectId ||
        workspaceIdRef.current !== workspaceId
      )
        return;
      const active =
        state.workspaces.find(
          (ws) =>
            ws.id ===
              (workspaceId === undefined
                ? state.activeWorkspaceId
                : workspaceId) && ws.projectId === projectId,
        ) ?? null;
      const changedWorkspace = activeIdRef.current !== active?.id;
      activeIdRef.current = active?.id;
      setActiveWorkspace(active);
      if (changedWorkspace) {
        setParsedDiff([]);
        setRawDiff("");
        setTerminalTail("");
        updateShellRunning(false);
        setBranch(undefined);
        setActionMessage(null);
        setRemoteStatus(null);
      }
      await loadWorkspaceDetails(active?.id, active?.baseBranch);
      if (active?.id && (checkRemote || changedWorkspace)) {
        void loadRemoteStatus(active.id, false);
      }
    },
    [loadRemoteStatus, loadWorkspaceDetails, projectId, workspaceId],
  );

  useEffect(() => {
    const code = window.teyrin?.code;
    if (!code || !enabled) return undefined;
    void refresh(true);
    const stopChanged = code.onChanged?.((event) => {
      if (!event?.workspaceId || event.workspaceId === activeIdRef.current) {
        setChangeSequence((prev) => prev + 1);
      }
      void refresh(false);
    });
    const stopTerminal = code.onTerminalOutput?.((event) => {
      if (event.workspaceId !== activeIdRef.current) return;
      if (event.kind === "shell_exited" || event.event === "shell_exited") {
        updateShellRunning(false);
      } else if (
        event.source === "shell" &&
        typeof event.running === "boolean"
      ) {
        updateShellRunning(event.running);
      }
      if (event.chunk) {
        setTerminalTail((prev) =>
          `${prev}${stripAnsi(event.chunk)}`.slice(-MAX_TERMINAL_TAIL_CHARS),
        );
      }
    });
    return () => {
      stopChanged?.();
      stopTerminal?.();
    };
  }, [enabled, refresh]);

  const revertFile = useCallback(
    async (filePath: string) => {
      const code = window.teyrin?.code;
      const wsId = activeIdRef.current;
      if (!code?.revertFile || !wsId) return;
      setBusy(true);
      setActionMessage(null);
      try {
        await code.revertFile(wsId, filePath);
        await loadWorkspaceDetails(wsId, activeWorkspace?.baseBranch);
      } catch (error) {
        setActionMessage(errorMessage(error, "Could not revert file."));
      } finally {
        setBusy(false);
      }
    },
    [activeWorkspace?.baseBranch, loadWorkspaceDetails],
  );

  const revertHunk = useCallback(
    async (filePath: string, hunkIndex: number) => {
      const code = window.teyrin?.code;
      const wsId = activeIdRef.current;
      if (!code?.revertHunk || !wsId) return;
      setBusy(true);
      setActionMessage(null);
      try {
        await code.revertHunk(wsId, filePath, hunkIndex);
        await loadWorkspaceDetails(wsId, activeWorkspace?.baseBranch);
      } catch (error) {
        setActionMessage(errorMessage(error, "Could not revert hunk."));
      } finally {
        setBusy(false);
      }
    },
    [activeWorkspace?.baseBranch, loadWorkspaceDetails],
  );

  const pullLatest = useCallback(async () => {
    const code = window.teyrin?.code;
    const wsId = activeIdRef.current;
    if (!code?.pull || !wsId) return undefined;
    setBusy(true);
    setActionMessage(null);
    try {
      const result = await code.pull(wsId);
      setActionMessage(result || "Pulled latest changes.");
      await loadWorkspaceDetails(wsId, activeWorkspace?.baseBranch);
      void loadRemoteStatus(wsId, true);
      return result;
    } catch (error) {
      setActionMessage(errorMessage(error, "Could not pull latest changes."));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [activeWorkspace?.baseBranch, loadRemoteStatus, loadWorkspaceDetails]);

  const exportPreview = useCallback(async () => {
    const code = window.teyrin?.code;
    const wsId = activeIdRef.current;
    if (!code?.exportPreview || !wsId) return null;
    setBusy(true);
    setActionMessage(null);
    try {
      return await code.exportPreview(wsId);
    } catch (error) {
      setActionMessage(
        errorMessage(error, "Could not prepare host export preview."),
      );
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const exportApply = useCallback(async () => {
    const code = window.teyrin?.code;
    const wsId = activeIdRef.current;
    if (!code?.exportApply || !wsId) return null;
    setBusy(true);
    setActionMessage(null);
    try {
      const result = await code.exportApply(wsId);
      setActionMessage(result.summary || "Copied to your folder.");
      await loadWorkspaceDetails(wsId, activeWorkspace?.baseBranch);
      return result;
    } catch (error) {
      setActionMessage(errorMessage(error, "Could not apply changes to host."));
      return null;
    } finally {
      setBusy(false);
    }
  }, [activeWorkspace?.baseBranch, loadWorkspaceDetails]);

  const commit = useCallback(
    async (message: string, targetBranch?: string) => {
      const code = window.teyrin?.code;
      const wsId = activeIdRef.current;
      const trimmed = message.trim();
      if (!code?.commit || !wsId || !trimmed) return undefined;
      setBusy(true);
      setActionMessage(null);
      try {
        const result = await code.commit(wsId, trimmed, targetBranch);
        setActionMessage(result || "Committed changes.");
        await loadWorkspaceDetails(wsId, activeWorkspace?.baseBranch);
        void loadRemoteStatus(wsId, true);
        return result;
      } catch (error) {
        setActionMessage(errorMessage(error, "Could not commit changes."));
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [activeWorkspace?.baseBranch, loadRemoteStatus, loadWorkspaceDetails],
  );

  const push = useCallback(
    async (targetBranch?: string) => {
      const code = window.teyrin?.code;
      const wsId = activeIdRef.current;
      const pushBranch = targetBranch || branch || activeWorkspace?.baseBranch;
      if (!code?.push || !wsId || !pushBranch) return undefined;
      setBusy(true);
      setActionMessage(null);
      try {
        const result = await code.push(wsId, pushBranch);
        setActionMessage(result || `Pushed ${pushBranch}.`);
        void loadRemoteStatus(wsId, true);
        return result;
      } catch (error) {
        setActionMessage(errorMessage(error, "Could not push changes."));
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [activeWorkspace?.baseBranch, branch, loadRemoteStatus],
  );

  const refreshRemoteStatus = useCallback(
    async (forceRefresh = true) => {
      await loadRemoteStatus(activeIdRef.current, forceRefresh);
    },
    [loadRemoteStatus],
  );

  const clearActionMessage = useCallback(() => setActionMessage(null), []);
  const setShellRunning = useCallback(
    (workspaceId: string, running: boolean) => {
      if (activeIdRef.current === workspaceId) updateShellRunning(running);
    },
    [],
  );

  const { additions, deletions } = useMemo(() => {
    let adds = 0;
    let dels = 0;
    for (const file of parsedDiff) {
      adds += file.additions;
      dels += file.deletions;
    }
    return { additions: adds, deletions: dels };
  }, [parsedDiff]);

  const hasRemote = useMemo(() => {
    if (remoteStatus) {
      return remoteStatus.status !== "no_remote";
    }
    return activeWorkspace?.source.kind === "clone";
  }, [activeWorkspace?.source.kind, remoteStatus]);

  return {
    activeWorkspace:
      activeWorkspace?.projectId === projectId &&
      (workspaceId === undefined || activeWorkspace?.id === workspaceId)
        ? activeWorkspace
        : null,
    branch:
      branch ?? remoteStatus?.currentBranch ?? activeWorkspace?.baseBranch,
    remoteStatus,
    remoteChecking,
    parsedDiff,
    rawDiff,
    terminalTail,
    shellRunning,
    setShellRunning,
    changedFilesCount: parsedDiff.length,
    additions,
    deletions,
    busy,
    actionMessage,
    changeSequence,
    hasRemote,
    revertFile,
    revertHunk,
    pullLatest,
    exportPreview,
    exportApply,
    commit,
    push,
    refreshRemoteStatus,
    clearActionMessage,
  };
}

/**
 * Automatically opens the Chat Code SplitPane when the active code workspace
 * emits `code.onChanged` during an active chat stream, while respecting a
 * manual close by the user during that turn.
 */
export function useAutoOpenCodeSplitPane(options: {
  readonly activeStreamRunId?: string;
  readonly activeWorkspaceName?: string;
  readonly changeSequence: number;
  readonly destination: NavDestination;
  readonly drawerKind: SplitPaneDrawerKind;
}): {
  readonly closeDrawer: () => void;
  readonly resetManualClose: () => void;
} {
  const {
    activeStreamRunId,
    activeWorkspaceName,
    changeSequence,
    destination,
    drawerKind,
  } = options;
  const manuallyClosedRunRef = useRef<string | null>(null);
  const lastSeenSeqRef = useRef(changeSequence);
  const latestRef = useRef({
    activeStreamRunId,
    activeWorkspaceName,
    destination,
    drawerKind,
  });
  latestRef.current = {
    activeStreamRunId,
    activeWorkspaceName,
    destination,
    drawerKind,
  };

  useEffect(() => {
    if (
      manuallyClosedRunRef.current &&
      manuallyClosedRunRef.current !== activeStreamRunId
    ) {
      manuallyClosedRunRef.current = null;
    }
  }, [activeStreamRunId]);

  useEffect(() => {
    if (changeSequence === 0 || changeSequence === lastSeenSeqRef.current) {
      return;
    }
    lastSeenSeqRef.current = changeSequence;
    const current = latestRef.current;
    if (!current.activeStreamRunId) return;
    if (current.destination !== "chats") return;
    if (!current.activeWorkspaceName) return;
    if (manuallyClosedRunRef.current === current.activeStreamRunId) return;
    if (chatStore.getState().drawer.kind !== "none") return;
    chatStore.openDrawer("code", {
      title: `Changes · ${current.activeWorkspaceName}`,
    });
  }, [changeSequence]);

  const closeDrawer = useCallback(() => {
    const current = latestRef.current;
    if (current.drawerKind === "code" && current.activeStreamRunId) {
      manuallyClosedRunRef.current = current.activeStreamRunId;
    }
    chatStore.closeDrawer();
  }, []);

  const resetManualClose = useCallback(() => {
    manuallyClosedRunRef.current = null;
  }, []);

  return { closeDrawer, resetManualClose };
}
