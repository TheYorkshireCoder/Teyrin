import { contextBridge, ipcRenderer, webUtils } from "electron";

// Sandboxed Electron preloads can import Electron's built-ins but cannot load
// local CommonJS modules. Keep this fixed renderer-to-main allow-list here so
// an import failure cannot remove the entire bridge at runtime.
const MICROSOFT_IPC = {
  clearOAuthConfig: "teyrin:microsoft:clear-oauth-config",
  configure: "teyrin:microsoft:configure",
  connect: "teyrin:microsoft:connect",
  disconnect: "teyrin:microsoft:disconnect",
  discoverSharePointDrives:
    "teyrin:microsoft:evidence:discover-sharepoint-drives",
  enableSharePoint: "teyrin:microsoft:enable-sharepoint",
  getEvidence: "teyrin:microsoft:evidence:get-state",
  getState: "teyrin:microsoft:get-state",
  oauthStatus: "teyrin:microsoft:oauth-status",
  openEvidenceSource: "teyrin:microsoft:evidence:open-source",
  refreshEvidenceRoots: "teyrin:microsoft:evidence:refresh-roots",
  saveOAuthConfig: "teyrin:microsoft:save-oauth-config",
  searchEvidence: "teyrin:microsoft:evidence:search",
  searchSharePointSites: "teyrin:microsoft:evidence:search-sharepoint-sites",
  selectEvidenceRoot: "teyrin:microsoft:evidence:select-root",
  syncEvidence: "teyrin:microsoft:evidence:sync",
} as const;

interface ChatPublicIdentityV1 {
  readonly attemptId: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly runId: string;
  readonly streamId: string;
  readonly taskId: string;
}

interface ChatStreamControlV1 {
  readonly dispose: () => void;
  readonly identity: ChatPublicIdentityV1;
  readonly stop: () => Promise<boolean>;
}

function readChatStartResponse(value: unknown): {
  readonly cancelCapability: string;
  readonly identity: ChatPublicIdentityV1;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Chat stream could not be started.");
  }
  const record = value as Record<string, unknown>;
  const identity = {
    attemptId: record["attemptId"],
    conversationId: record["conversationId"],
    requestId: record["requestId"],
    runId: record["runId"],
    streamId: record["streamId"],
    taskId: record["taskId"],
  };
  if (
    !Object.values(identity).every(
      (part) =>
        typeof part === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part),
    ) ||
    typeof record["cancelCapability"] !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(record["cancelCapability"])
  ) {
    throw new Error("Chat stream identity is invalid.");
  }
  return {
    cancelCapability: record["cancelCapability"],
    identity: identity as ChatPublicIdentityV1,
  };
}

function matchesChatIdentity(
  payload: unknown,
  identity: ChatPublicIdentityV1,
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  return (
    record["attemptId"] === identity.attemptId &&
    record["conversationId"] === identity.conversationId &&
    record["requestId"] === identity.requestId &&
    record["runId"] === identity.runId &&
    record["streamId"] === identity.streamId &&
    record["taskId"] === identity.taskId
  );
}

async function startChatStream(
  channel: "teyrin:chat:retry" | "teyrin:chat:start",
  input: unknown,
  onEvent: (event: unknown) => void,
): Promise<ChatStreamControlV1> {
  let identity: ChatPublicIdentityV1 | undefined;
  let nextSequence = 1;
  let previousDigest = "0".repeat(64);
  const acceptedDigests = new Map<number, string>();
  const pending: unknown[] = [];
  const dispatch = (payload: unknown) => {
    if (!identity || !matchesChatIdentity(payload, identity)) return;
    const record = payload as Record<string, unknown>;
    const sequence = record["sequence"];
    const prior = record["previousDigest"];
    const digest = record["eventDigest"];
    if (
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      typeof prior !== "string" ||
      !/^[a-f0-9]{64}$/.test(prior) ||
      typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest)
    ) {
      onEvent({ ...identity, reloadRequired: true });
      return;
    }
    if (sequence < nextSequence) {
      if (acceptedDigests.get(sequence) !== digest) {
        onEvent({ ...identity, reloadRequired: true });
      }
      return;
    }
    if (sequence !== nextSequence || prior !== previousDigest) {
      onEvent({ ...identity, reloadRequired: true });
      return;
    }
    acceptedDigests.set(sequence, digest);
    nextSequence += 1;
    previousDigest = digest;
    for (const accepted of acceptedDigests.keys()) {
      if (accepted < nextSequence - 128) acceptedDigests.delete(accepted);
    }
    onEvent(payload);
  };
  const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
    if (!identity) {
      pending.push(payload);
      return;
    }
    dispatch(payload);
  };
  ipcRenderer.on("teyrin:chat:event", listener);
  try {
    const response = readChatStartResponse(
      await ipcRenderer.invoke(channel, input),
    );
    identity = response.identity;
    onEvent({ accepted: true, ...identity });
    for (const payload of pending) dispatch(payload);
    const cancellation = {
      ...identity,
      cancelCapability: response.cancelCapability,
    };
    return {
      dispose: () => ipcRenderer.removeListener("teyrin:chat:event", listener),
      identity,
      stop: async () => {
        const result = await ipcRenderer.invoke(
          "teyrin:chat:cancel",
          cancellation,
        );
        return (
          !!result &&
          typeof result === "object" &&
          (result as { cancelled?: unknown }).cancelled === true
        );
      },
    };
  } catch (error) {
    ipcRenderer.removeListener("teyrin:chat:event", listener);
    throw error;
  }
}

contextBridge.exposeInMainWorld("teyrin", {
  cardPhoto: (url: string) => ipcRenderer.invoke("teyrin:cards:photo", url),
  mapShapes: (tile: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  }) => ipcRenderer.invoke("teyrin:map:shapes", tile),
  mapTile: (tile: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  }) => ipcRenderer.invoke("teyrin:map:tile", tile),
  openExternal: (url: string) =>
    ipcRenderer.invoke("teyrin:shell:open-external", url),
  artifact: {
    createProjectBrief: (input: {
      readonly nextSteps: string;
      readonly overview: string;
      readonly priorities: readonly string[];
      readonly title: string;
    }) => ipcRenderer.invoke("teyrin:artifact:create-project-brief", input),
    list: () => ipcRenderer.invoke("teyrin:artifact:list"),
    listProject: (projectId: string) =>
      ipcRenderer.invoke("teyrin:artifact:list-project", projectId),
    listPreviewPages: (artifactIdOrPath: string) =>
      ipcRenderer.invoke("teyrin:artifacts:preview-pages", artifactIdOrPath),
    open: (input: {
      readonly artifactId: string;
      readonly versionId: string;
    }) => ipcRenderer.invoke("teyrin:artifact:open", input),
    preview: (artifactId: string) =>
      ipcRenderer.invoke("teyrin:artifact:preview", artifactId),
    workbook: (artifactId: string) =>
      ipcRenderer.invoke("teyrin:artifact:workbook", artifactId),
    save: (input: {
      readonly artifactId: string;
      readonly versionId: string;
    }) => ipcRenderer.invoke("teyrin:artifact:save", input),
  },
  artifacts: {
    listPreviewPages: (artifactIdOrPath: string) =>
      ipcRenderer.invoke("teyrin:artifacts:preview-pages", artifactIdOrPath),
  },
  window: {
    reload: () => ipcRenderer.invoke("teyrin:window:reload"),
    setTitleBarTheme: (
      input:
        | "dark"
        | "light"
        | "system"
        | {
            readonly color?: string;
            readonly height?: number;
            readonly isDark?: boolean;
            readonly preference?: "dark" | "light" | "system";
            readonly symbolColor?: string;
            readonly theme?: "dark" | "light" | "system";
          },
    ) => ipcRenderer.invoke("teyrin:window:set-titlebar-theme", input),
    zoom: (action: "in" | "out" | "reset") =>
      ipcRenderer.invoke("teyrin:window:zoom", action),
  },
  files: {
    delete: (fileId: string) =>
      ipcRenderer.invoke("teyrin:file:delete", { fileId }),
    import: (input: {
      readonly conversationId?: string;
      readonly destination: "chat_only" | "workspace_knowledge";
    }) => ipcRenderer.invoke("teyrin:file:import", input),
    // Only a real dropped File has a path; the page never sees or sends one.
    importDropped: (
      file: File,
      input: {
        readonly conversationId?: string;
        readonly destination: "chat_only" | "workspace_knowledge";
      },
    ) => {
      const path = file instanceof File ? webUtils.getPathForFile(file) : "";
      if (!path) return Promise.reject(new TypeError("Drop a file from disk."));
      return ipcRenderer.invoke("teyrin:file:import-dropped", {
        ...input,
        path,
      });
    },
    importPastedText: (input: {
      readonly conversationId?: string;
      readonly destination?: "chat_only" | "workspace_knowledge";
      readonly name?: string;
      readonly text: string;
    }) => ipcRenderer.invoke("teyrin:files:import-pasted-text", input),
    importPastedImage: (input: {
      readonly conversationId?: string;
      readonly dataUrl: string;
      readonly destination?: "chat_only" | "workspace_knowledge";
      readonly mimeType: string;
      readonly name: string;
      readonly projectId?: string;
    }) => ipcRenderer.invoke("teyrin:files:import-pasted-image", input),
    list: () => ipcRenderer.invoke("teyrin:file:list"),
  },
  workStudio: {
    apply: (input: {
      readonly createEditedCopy?: boolean;
      readonly edits: readonly {
        readonly cellRef: string;
        readonly sheetName: string;
        readonly value: number | string | null;
      }[];
      readonly forceOverwriteExternalChange?: boolean;
      readonly note?: string;
      readonly projectId: string;
      readonly projectName?: string;
      readonly replaceOriginal?: boolean;
      readonly sourceFileId: string;
    }) => ipcRenderer.invoke("teyrin:work-studio:apply", input),
    load: (input: {
      readonly projectId: string;
      readonly projectName?: string;
      readonly sheetName?: string;
      readonly sourceFileId?: string;
    }) => ipcRenderer.invoke("teyrin:work-studio:load", input),
    redo: (input: {
      readonly projectId: string;
      readonly projectName?: string;
      readonly sourceFileId?: string;
    }) => ipcRenderer.invoke("teyrin:work-studio:redo", input),
    regenerate: (input: {
      readonly formats?: readonly ("docx" | "pdf" | "pptx" | "xlsx" | "xml")[];
      readonly projectId: string;
      readonly projectName?: string;
      readonly sourceFileId?: string;
    }) => ipcRenderer.invoke("teyrin:work-studio:regenerate", input),
    reload: (input: {
      readonly projectId: string;
      readonly projectName?: string;
      readonly sourceFileId: string;
    }) => ipcRenderer.invoke("teyrin:work-studio:reload", input),
    undo: (input: {
      readonly projectId: string;
      readonly projectName?: string;
      readonly sourceFileId?: string;
    }) => ipcRenderer.invoke("teyrin:work-studio:undo", input),
  },
  appearance: {
    get: () => ipcRenderer.invoke("teyrin:appearance:get"),
    set: (preference: "dark" | "light" | "system") =>
      ipcRenderer.invoke("teyrin:appearance:set", preference),
  },
  approvals: {
    standing: (
      input:
        | { readonly action: "list" }
        | {
            readonly action: "add";
            readonly toolName: string;
            readonly resource: string;
          }
        | { readonly action: "revoke"; readonly id: string },
    ) => ipcRenderer.invoke("teyrin:approvals:standing", input),
    addGrant: (input: {
      readonly effect?: "allow" | "deny";
      readonly reason?: string;
      readonly scope?: {
        readonly argumentPattern?: string;
        readonly expiresAt?: string;
        readonly maxUses?: number;
        readonly operation?: string;
        readonly permittedDomains?: readonly string[];
        readonly projectId?: string;
        readonly targetBranch?: string;
        readonly targetOrigin?: string;
        readonly workspaceId?: string;
        readonly worktreePath?: string;
      };
      readonly toolName: string;
    }) =>
      ipcRenderer.invoke("teyrin:approvals:grants", {
        action: "add",
        ...input,
      }),
    clearSessionRules: () =>
      ipcRenderer.invoke("teyrin:approvals:session-rules", {
        action: "clear",
      }),
    decide: (input: {
      readonly approvalId: string;
      readonly commandPattern?: string;
      readonly decision:
        | "allow_once"
        | "allow_pattern"
        | "allow_session"
        | "always_allow"
        | "deny"
        | "deny_session";
      readonly denyScope?: {
        readonly argumentPattern?: string;
        readonly expiresAt?: string;
        readonly maxUses?: number;
        readonly operation?: string;
        readonly permittedDomains?: readonly string[];
        readonly projectId?: string;
        readonly targetBranch?: string;
        readonly targetOrigin?: string;
        readonly workspaceId?: string;
        readonly worktreePath?: string;
      };
      readonly effect?: "allow" | "deny";
      readonly expiresAt?: string;
      readonly maxUses?: number;
      readonly nonce: string;
      readonly pattern?: string;
      readonly reason?: string;
      readonly scope?: {
        readonly argumentPattern?: string;
        readonly expiresAt?: string;
        readonly maxUses?: number;
        readonly operation?: string;
        readonly permittedDomains?: readonly string[];
        readonly projectId?: string;
        readonly targetBranch?: string;
        readonly targetOrigin?: string;
        readonly workspaceId?: string;
        readonly worktreePath?: string;
      };
    }) => ipcRenderer.invoke("teyrin:approvals:decide", input),
    list: () => ipcRenderer.invoke("teyrin:approvals:list"),
    listGrants: (options?: { readonly includeInactive?: boolean }) =>
      ipcRenderer.invoke("teyrin:approvals:grants", {
        action: "list",
        ...(options?.includeInactive ? { includeInactive: true } : {}),
      }),
    onChanged: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:approvals:changed", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:approvals:changed", handler);
    },
    revokeGrant: (grantId: string) =>
      ipcRenderer.invoke("teyrin:approvals:grants", {
        action: "revoke",
        grantId,
      }),
    sessionRules: () =>
      ipcRenderer.invoke("teyrin:approvals:session-rules", {
        action: "list",
      }),
  },
  orchestrate: {
    getGoalDiff: (goalRunId: string) =>
      ipcRenderer.invoke("teyrin:orchestrate:goal-diff", goalRunId),
    getMissionControlSnapshot: () =>
      ipcRenderer.invoke("teyrin:orchestrate:mission-control"),
    review: (input: {
      readonly workPackageId: string;
      readonly goalRunId?: string;
    }) => ipcRenderer.invoke("teyrin:orchestrate:review", input),
    getRoutes: () => ipcRenderer.invoke("teyrin:orchestrate:routes:get"),
    listGoalRuns: () => ipcRenderer.invoke("teyrin:orchestrate:goal-runs"),
    onGoalChanged: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:orchestrate:goal-changed", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:orchestrate:goal-changed", handler);
    },
    mergeVerifiedGoal: (goalRunId: string) =>
      ipcRenderer.invoke("teyrin:orchestrate:merge-goal", goalRunId),
    listReconciliations: () =>
      ipcRenderer.invoke("teyrin:orchestrate:reconciliations"),
    pauseGoalRun: (goalRunId: string) =>
      ipcRenderer.invoke("teyrin:orchestrate:pause-goal", goalRunId),
    pauseParallelStep: (input: {
      readonly goalRunId: string;
      readonly stepId: string;
      readonly reason?: string;
    }) => ipcRenderer.invoke("teyrin:orchestrate:pause-step", input),
    resumeParallelStep: (input: {
      readonly goalRunId: string;
      readonly stepId: string;
    }) => ipcRenderer.invoke("teyrin:orchestrate:resume-step", input),
    cancelParallelStep: (input: {
      readonly goalRunId: string;
      readonly stepId: string;
      readonly reason?: string;
    }) => ipcRenderer.invoke("teyrin:orchestrate:cancel-step", input),
    retryParallelStep: (input: {
      readonly goalRunId: string;
      readonly stepId: string;
    }) => ipcRenderer.invoke("teyrin:orchestrate:retry-step", input),
    resolveReconciliation: (input: {
      readonly actualSpendUsd?: number;
      readonly intentId: string;
      readonly note?: string;
      readonly resolution: "committed" | "failed";
    }) =>
      ipcRenderer.invoke("teyrin:orchestrate:resolve-reconciliation", input),
    resumeGoalRun: (goalRunId: string) =>
      ipcRenderer.invoke("teyrin:orchestrate:resume-goal", goalRunId),
    prepareGoalDependencies: (goalRunId: string) =>
      ipcRenderer.invoke("teyrin:orchestrate:prepare-dependencies", goalRunId),
    setRoutes: (routes: {
      readonly architect?: {
        readonly engineId?:
          | "antigravity-cli"
          | "claude-cli"
          | "codex-cli"
          | "gemini-cli"
          | "native"
          | "opencode";
        readonly model: string;
        readonly providerId: string;
        readonly reasoningEffort?:
          "default" | "high" | "low" | "medium" | "xhigh";
      } | null;
      readonly background?: {
        readonly engineId?:
          | "antigravity-cli"
          | "claude-cli"
          | "codex-cli"
          | "gemini-cli"
          | "native"
          | "opencode";
        readonly model: string;
        readonly providerId: string;
        readonly reasoningEffort?:
          "default" | "high" | "low" | "medium" | "xhigh";
      } | null;
      readonly cloudEscalation?: {
        readonly engineId?:
          | "antigravity-cli"
          | "claude-cli"
          | "codex-cli"
          | "gemini-cli"
          | "native"
          | "opencode";
        readonly model: string;
        readonly providerId: string;
        readonly reasoningEffort?:
          "default" | "high" | "low" | "medium" | "xhigh";
      } | null;
      readonly localWorker?: {
        readonly engineId?:
          | "antigravity-cli"
          | "claude-cli"
          | "codex-cli"
          | "gemini-cli"
          | "native"
          | "opencode";
        readonly model: string;
        readonly providerId: string;
        readonly reasoningEffort?:
          "default" | "high" | "low" | "medium" | "xhigh";
      } | null;
      readonly research?: {
        readonly engineId?:
          | "antigravity-cli"
          | "claude-cli"
          | "codex-cli"
          | "gemini-cli"
          | "native"
          | "opencode";
        readonly model: string;
        readonly providerId: string;
        readonly reasoningEffort?:
          "default" | "high" | "low" | "medium" | "xhigh";
      } | null;
      readonly repair?: {
        readonly engineId?:
          | "antigravity-cli"
          | "claude-cli"
          | "codex-cli"
          | "gemini-cli"
          | "native"
          | "opencode";
        readonly model: string;
        readonly providerId: string;
        readonly reasoningEffort?:
          "default" | "high" | "low" | "medium" | "xhigh";
      } | null;
      readonly specialist?: {
        readonly engineId?:
          | "antigravity-cli"
          | "claude-cli"
          | "codex-cli"
          | "gemini-cli"
          | "native"
          | "opencode";
        readonly model: string;
        readonly providerId: string;
        readonly reasoningEffort?:
          "default" | "high" | "low" | "medium" | "xhigh";
      } | null;
      readonly reviewer?: {
        readonly engineId?:
          | "antigravity-cli"
          | "claude-cli"
          | "codex-cli"
          | "gemini-cli"
          | "native"
          | "opencode";
        readonly model: string;
        readonly providerId: string;
        readonly reasoningEffort?:
          "default" | "high" | "low" | "medium" | "xhigh";
      } | null;
    }) => ipcRenderer.invoke("teyrin:orchestrate:routes:set", routes),
    setConcurrency: (value: "auto" | number) =>
      ipcRenderer.invoke("teyrin:orchestrate:concurrency:set", value),
    setUnknownPriceModels: (enabled: boolean) =>
      ipcRenderer.invoke("teyrin:orchestrate:unknown-price:set", enabled),
    setUnknownPriceProviders: (providerIds: readonly string[]) =>
      ipcRenderer.invoke(
        "teyrin:orchestrate:unknown-price-providers:set",
        providerIds,
      ),
    dismissGoalRun: (goalRunId: string) =>
      ipcRenderer.invoke("teyrin:orchestrate:dismiss-goal-run", goalRunId),
    stopGoalRun: (goalRunId: string) =>
      ipcRenderer.invoke("teyrin:orchestrate:stop-goal", goalRunId),
    steer: (input: { readonly workPackageId: string; readonly note: string }) =>
      ipcRenderer.invoke("teyrin:orchestrate:steer", input),
  },
  decisions: {
    delete: (id: string) => ipcRenderer.invoke("teyrin:decisions:delete", id),
    list: (projectId?: string) =>
      ipcRenderer.invoke("teyrin:decisions:list", projectId),
    save: (input: {
      readonly decision: string;
      readonly id?: string;
      readonly projectId?: string;
      readonly rationale: string;
      readonly sourceConversationId?: string;
      readonly status?: "active" | "superseded";
      readonly title: string;
    }) => ipcRenderer.invoke("teyrin:decisions:save", input),
    update: (input: {
      readonly decision?: string;
      readonly decisionId: string;
      readonly rationale?: string;
      readonly status?: "active" | "superseded";
      readonly summary?: string;
      readonly title?: string;
    }) => ipcRenderer.invoke("teyrin:decisions:update", input),
  },
  schedule: {
    create: (input: unknown) =>
      ipcRenderer.invoke("teyrin:schedule:create", input),
    delete: (input: unknown) =>
      ipcRenderer.invoke("teyrin:schedule:delete", input),
    list: () => ipcRenderer.invoke("teyrin:schedule:list"),
    pause: (input: unknown) =>
      ipcRenderer.invoke("teyrin:schedule:pause", input),
    update: (input: unknown) =>
      ipcRenderer.invoke("teyrin:schedule:update", input),
    resume: (input: unknown) =>
      ipcRenderer.invoke("teyrin:schedule:resume", input),
    runLogs: (scheduleId: string, limit?: number) =>
      ipcRenderer.invoke("teyrin:schedule:run-logs", {
        ...(limit !== undefined ? { limit } : {}),
        scheduleId,
      }),
    runNow: (input: unknown) =>
      ipcRenderer.invoke("teyrin:schedule:run-now", input),
    onOpen: (listener: (payload: { readonly scheduleId: string }) => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: { readonly scheduleId: string },
      ) => listener(value);
      ipcRenderer.on("teyrin:schedule:open", handler);
      return () => ipcRenderer.removeListener("teyrin:schedule:open", handler);
    },
  },
  chat: {
    stopCurrentRun: (input: { conversationId: string; runId: string }) =>
      ipcRenderer.invoke("teyrin:chat:stop-current-run", input),
    branch: (input: {
      readonly conversationId: string;
      readonly upToMessageId: string;
    }) => ipcRenderer.invoke("teyrin:chat:branch", input),
    clearIncognito: (conversationId: string) =>
      ipcRenderer.invoke("teyrin:chat:clear-incognito", conversationId),
    delete: (conversationId: string) =>
      ipcRenderer.invoke("teyrin:chat:delete", conversationId),
    getConversation: (conversationId: string) =>
      ipcRenderer.invoke("teyrin:chat:get-conversation", conversationId),
    listConversations: () =>
      ipcRenderer.invoke("teyrin:chat:list-conversations"),
    moveToPrivate: (conversationId: string) =>
      ipcRenderer.invoke("teyrin:chat:move-to-private", conversationId),
    moveToProject: (conversationId: string, projectId: string | null) =>
      ipcRenderer.invoke("teyrin:chat:move-to-project", {
        conversationId,
        projectId,
      }),
    onConversationsChanged: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:chat:conversations-changed", handler);
      return () =>
        ipcRenderer.removeListener(
          "teyrin:chat:conversations-changed",
          handler,
        );
    },
    preflight: (input: {
      readonly conversationId?: string;
      readonly excludeMemory?: boolean;
      readonly excludedFileIds?: readonly string[];
      readonly hasImages?: boolean;
      readonly incognitoLocalOnly?: boolean;
      readonly modelId?: string;
      readonly pastedImagesCount?: number;
      readonly privacyMode?: "incognito" | "standard" | "vault";
      readonly prompt?: string;
      readonly routeId?:
        | "alibaba"
        | "allmodels"
        | "anthropic"
        | "antigravity-cli"
        | "auto"
        | "claude-cli"
        | "codex-cli"
        | "deepseek"
        | "gemini-cli"
        | "generic"
        | "google"
        | "minimax"
        | "mistral"
        | "nvidia"
        | "ollama"
        | "openai"
        | "openrouter"
        | "teyrin";
      readonly sensitivity?: "confidential" | "internal" | "restricted";
    }) => ipcRenderer.invoke("teyrin:chat:preflight", input),
    rename: (conversationId: string, title: string) =>
      ipcRenderer.invoke("teyrin:chat:rename", { conversationId, title }),
    setArchived: (conversationId: string, archived: boolean) =>
      ipcRenderer.invoke("teyrin:chat:set-archived", {
        archived,
        conversationId,
      }),
    setPinned: (conversationId: string, pinned: boolean) =>
      ipcRenderer.invoke("teyrin:chat:set-pinned", {
        conversationId,
        pinned,
      }),
    retry: (runId: string, onEvent: (event: unknown) => void) =>
      startChatStream("teyrin:chat:retry", runId, onEvent),
    start: (
      input: {
        readonly author?: "collaborator" | "owner";
        readonly chatMode?: "ask" | "auto" | "build" | "orchestrate" | "plan";
        readonly codeWorkspaceId?: string | null;
        readonly conversationId?: string;
        readonly excludeMemory?: boolean;
        readonly turnsBack?: number;
        readonly excludedFileIds?: readonly string[];
        readonly incognitoLocalOnly?: boolean;
        readonly intent?: "auto" | "chat" | "research" | "work";
        readonly modelId?: string;
        readonly pace?: "quick" | "thorough";
        readonly privacyMode?: "incognito" | "standard" | "vault";
        readonly prompt: string;
        readonly researchProviderId?:
          | "auto"
          | "brave"
          | "duckduckgo"
          | "firecrawl"
          | "openrouter"
          | "perplexity"
          | "tavily";
        readonly routeId?:
          | "alibaba"
          | "allmodels"
          | "anthropic"
          | "antigravity-cli"
          | "auto"
          | "claude-cli"
          | "codex-cli"
          | "deepseek"
          | "gemini-cli"
          | "generic"
          | "google"
          | "minimax"
          | "mistral"
          | "nvidia"
          | "ollama"
          | "openai"
          | "openrouter"
          | "teyrin";
        readonly runUntilComplete?: boolean;
        readonly sensitivity?: "confidential" | "restricted";
      },
      onEvent: (event: unknown) => void,
    ) => startChatStream("teyrin:chat:start", input, onEvent),
    steer: (runId: string, note: string) =>
      ipcRenderer.invoke("teyrin:chat:steer", { note, runId }),
    takeUnusedSteering: (runId: string) =>
      ipcRenderer.invoke("teyrin:chat:take-unused-steering", { runId }),
  },
  connections: {
    list: () => ipcRenderer.invoke("teyrin:connections:list"),
  },
  routes: {
    get: () => ipcRenderer.invoke("teyrin:routes:get"),
    set: (
      table: Readonly<
        Record<string, { readonly model: string; readonly providerId: string }>
      >,
    ) => ipcRenderer.invoke("teyrin:routes:set", table),
  },
  usage: {
    getMonthlyAlert: () => ipcRenderer.invoke("teyrin:usage:monthly-alert:get"),
    getRollingCaps: () => ipcRenderer.invoke("teyrin:usage:rolling-caps:get"),
    setMonthlyAlert: (thresholdUsdCents: number | null) =>
      ipcRenderer.invoke("teyrin:usage:monthly-alert:set", thresholdUsdCents),
    setRollingCaps: (caps: {
      readonly dailyUsdCents: number | null;
      readonly weeklyUsdCents: number | null;
      readonly monthlyUsdCents: number | null;
    }) => ipcRenderer.invoke("teyrin:usage:rolling-caps:set", caps),
    summary: () => ipcRenderer.invoke("teyrin:usage:summary"),
  },
  code: {
    branches: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:branches", workspaceId),
    checkout: (workspaceId: string, branch: string, create?: boolean) =>
      ipcRenderer.invoke("teyrin:code:checkout", workspaceId, branch, create),
    clone: (url: string) => ipcRenderer.invoke("teyrin:code:clone", url),
    commit: (workspaceId: string, message: string, branch?: string) =>
      ipcRenderer.invoke("teyrin:code:commit", workspaceId, message, branch),
    diagnostics: (workspaceId: string, paths?: readonly string[]) =>
      ipcRenderer.invoke("teyrin:code:diagnostics", workspaceId, paths),
    diff: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:diff", workspaceId),
    exportApply: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:export-apply", workspaceId),
    exportPreview: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:export-preview", workspaceId),
    fetch: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:fetch", workspaceId),
    gitAuthor: () => ipcRenderer.invoke("teyrin:code:git-author"),
    log: (workspaceId: string, limit?: number) =>
      ipcRenderer.invoke("teyrin:code:log", workspaceId, limit),
    onChanged: (listener: (event: { workspaceId: string }) => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: { workspaceId: string },
      ) => listener(value);
      ipcRenderer.on("teyrin:code:changed", handler);
      return () => ipcRenderer.removeListener("teyrin:code:changed", handler);
    },
    onProgress: (
      listener: (event: {
        readonly bytesCopied?: number;
        readonly detail?: string;
        readonly operation?: "clone" | "open_folder" | "open_worktree";
        readonly phase: string;
      }) => void,
    ) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: {
          readonly bytesCopied?: number;
          readonly detail?: string;
          readonly operation?: "clone" | "open_folder" | "open_worktree";
          readonly phase: string;
        },
      ) => listener(value);
      ipcRenderer.on("teyrin:code:progress", handler);
      return () => ipcRenderer.removeListener("teyrin:code:progress", handler);
    },
    onTerminalOutput: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:code:terminal-output", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:code:terminal-output", handler);
    },
    openFolder: (projectId?: string | null, linkId?: string) =>
      ipcRenderer.invoke("teyrin:code:open-folder", projectId, linkId),
    setReadOnly: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:set-read-only", workspaceId),
    openWorktree: () => ipcRenderer.invoke("teyrin:code:open-worktree"),
    parsedDiff: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:parsed-diff", workspaceId),
    processStop: (processId: string) =>
      ipcRenderer.invoke("teyrin:code:process-stop", processId),
    processesList: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:processes-list", workspaceId),
    provisionToolchains: () =>
      ipcRenderer.invoke("teyrin:code:provision-toolchains"),
    pull: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:pull", workspaceId),
    push: (workspaceId: string, branch: string) =>
      ipcRenderer.invoke("teyrin:code:push", workspaceId, branch),
    remoteStatus: (workspaceId: string, refresh?: boolean) =>
      ipcRenderer.invoke("teyrin:code:remote-status", workspaceId, refresh),
    remove: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:remove", workspaceId),
    setExecution: (workspaceId: string, target: "sandbox" | "host") =>
      ipcRenderer.invoke("teyrin:code:set-execution", workspaceId, target),
    seePage: (workspaceId: string, page: string) =>
      ipcRenderer.invoke("teyrin:code:see-page", workspaceId, page),
    revertFile: (workspaceId: string, filePath: string) =>
      ipcRenderer.invoke("teyrin:code:revert-file", workspaceId, filePath),
    revertHunk: (workspaceId: string, filePath: string, hunkIndex: number) =>
      ipcRenderer.invoke(
        "teyrin:code:revert-hunk",
        workspaceId,
        filePath,
        hunkIndex,
      ),
    select: (workspaceId: string | null) =>
      ipcRenderer.invoke("teyrin:code:select", workspaceId),
    setGitAuthor: (name: string, email: string) =>
      ipcRenderer.invoke("teyrin:code:set-git-author", name, email),
    state: (projectId?: string | null) =>
      ipcRenderer.invoke("teyrin:code:state", projectId),
    terminalBuffer: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:terminal-buffer", workspaceId),
    terminalClear: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:terminal-clear", workspaceId),
    terminalStart: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:terminal-start", workspaceId),
    terminalStop: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:code:terminal-stop", workspaceId),
    terminalWrite: (workspaceId: string, data: string) =>
      ipcRenderer.invoke("teyrin:code:terminal-write", workspaceId, data),
    toolchains: (workspaceId?: string) =>
      ipcRenderer.invoke("teyrin:code:toolchains", workspaceId),
    undo: (workspaceId: string, commit: string) =>
      ipcRenderer.invoke("teyrin:code:undo", workspaceId, commit),
  },
  mcp: {
    add: (server: {
      readonly args?: readonly string[];
      readonly command?: string;
      readonly cwd?: string;
      readonly name: string;
      readonly transport: "http" | "stdio";
      readonly url?: string;
    }) => ipcRenderer.invoke("teyrin:mcp:add", server),
    addWithToken: (input: {
      readonly headerName?: string;
      readonly name: string;
      readonly url: string;
    }) => ipcRenderer.invoke("teyrin:mcp:add-with-token", input),
    // Values are typed in Teyrin's secure key window; only names pass here.
    addLocalWithSecrets: (input: {
      readonly args?: readonly string[];
      readonly command: string;
      readonly cwd?: string;
      readonly envNames: readonly string[];
      readonly name: string;
    }) => ipcRenderer.invoke("teyrin:mcp:add-local-with-secrets", input),
    browseRegistry: (
      input?:
        string | { readonly forceRefresh?: boolean; readonly query?: string },
    ) => ipcRenderer.invoke("teyrin:mcp:browse-registry", input),
    connectOAuth: (input: {
      readonly clientId?: string;
      readonly name: string;
      readonly url: string;
    }) => ipcRenderer.invoke("teyrin:mcp:connect-oauth", input),
    list: () => ipcRenderer.invoke("teyrin:mcp:list"),
    listAutoReadOnlyRuns: (serverId?: string) =>
      ipcRenderer.invoke("teyrin:mcp:auto-read-only-runs", serverId),
    listToolDetails: (serverId: string) =>
      ipcRenderer.invoke("teyrin:mcp:tool-details", serverId),
    remove: (id: string) => ipcRenderer.invoke("teyrin:mcp:remove", id),
    setAllowReadOnly: (id: string, allow: boolean) =>
      ipcRenderer.invoke("teyrin:mcp:set-allow-read-only", { allow, id }),
    setEnabled: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("teyrin:mcp:set-enabled", { enabled, id }),
    test: (id: string) => ipcRenderer.invoke("teyrin:mcp:test", id),
  },
  toolApprovals: {
    alwaysAllowed: () => ipcRenderer.invoke("teyrin:tools:always-allowed"),
    askAgain: (toolName: string) =>
      ipcRenderer.invoke("teyrin:tools:ask-again", toolName),
    dismissMigrationNotice: () =>
      ipcRenderer.invoke("teyrin:tools:dismiss-migration-notice"),
    migrationNotice: () => ipcRenderer.invoke("teyrin:tools:migration-notice"),
    resetAll: () => ipcRenderer.invoke("teyrin:tools:reset-all"),
    setPreset: (
      presetId: "all_builder" | "app_deploy" | "code_build" | "git_github",
      enabled: boolean,
    ) => ipcRenderer.invoke("teyrin:tools:set-preset", { enabled, presetId }),
    subscriptionGuardrail: {
      get: () => ipcRenderer.invoke("teyrin:safety:subscription-guardrail:get"),
      set: (blockUnattended: boolean) =>
        ipcRenderer.invoke("teyrin:safety:subscription-guardrail:set", {
          blockUnattended,
        }),
    },
    bypassPermissions: {
      get: () => ipcRenderer.invoke("teyrin:safety:bypass-permissions:get"),
      set: (enabled: boolean) =>
        ipcRenderer.invoke("teyrin:safety:bypass-permissions:set", {
          enabled,
        }),
      onChanged: (listener: (state: { readonly enabled: boolean }) => void) => {
        const wrapped = (
          _event: Electron.IpcRendererEvent,
          payload: { readonly enabled: boolean },
        ) => listener(payload);
        ipcRenderer.on("teyrin:safety:bypass-permissions-changed", wrapped);
        return () =>
          ipcRenderer.removeListener(
            "teyrin:safety:bypass-permissions-changed",
            wrapped,
          );
      },
    },
  },
  buildRelease: {
    approveRelease: (input: {
      readonly digest: string;
      readonly runId: string;
    }) => ipcRenderer.invoke("teyrin:build-release:release:approve", input),
    cancelBuild: (buildId: string) =>
      ipcRenderer.invoke("teyrin:build-release:build:cancel", buildId),
    cancelRelease: (runId: string) =>
      ipcRenderer.invoke("teyrin:build-release:release:cancel", runId),
    createProfile: (input: {
      readonly applicationPath?: string;
      readonly projectId: string;
      readonly projectName?: string;
      readonly workspaceId: string;
    }) => ipcRenderer.invoke("teyrin:build-release:profile:create", input),
    createRelease: (input: {
      readonly artifactId: string;
      readonly destinationId: string;
      readonly profileId: string;
      readonly track?: string;
      readonly version?: string;
    }) => ipcRenderer.invoke("teyrin:build-release:release:create", input),
    credentialStatus: () =>
      ipcRenderer.invoke("teyrin:build-release:credentials:status"),
    listScreenshots: (profileId: string) =>
      ipcRenderer.invoke("teyrin:build-release:screenshots:list", profileId),
    getRegulatoryAnswers: (projectId: string) =>
      ipcRenderer.invoke("teyrin:build-release:regulatory:get", projectId),
    saveRegulatoryAnswers: (input: unknown) =>
      ipcRenderer.invoke("teyrin:build-release:regulatory:save", input),
    fetchStoreMetadata: (runId: string) =>
      ipcRenderer.invoke("teyrin:build-release:metadata:fetch", runId),
    proposeMetadata: (artifactId: string, locale?: string) =>
      ipcRenderer.invoke(
        "teyrin:build-release:metadata:propose",
        artifactId,
        locale,
      ),
    releaseReadiness: (artifactId: string, screenshots?: readonly string[]) =>
      ipcRenderer.invoke(
        "teyrin:build-release:readiness",
        artifactId,
        screenshots,
      ),
    discover: (workspaceId: string) =>
      ipcRenderer.invoke("teyrin:build-release:discover", workspaceId),
    deleteArtifact: (artifactId: string) =>
      ipcRenderer.invoke("teyrin:build-release:artifacts:remove", artifactId),
    downloadArtifact: (artifactId: string) =>
      ipcRenderer.invoke("teyrin:build-release:artifacts:download", artifactId),
    listArtifacts: () =>
      ipcRenderer.invoke("teyrin:build-release:artifacts:list"),
    startOperation: (input: unknown) =>
      ipcRenderer.invoke("teyrin:build-release:operations:start", input),
    listOperations: (projectId?: string) =>
      ipcRenderer.invoke("teyrin:build-release:operations:list", projectId),
    getOperation: (operationId: string) =>
      ipcRenderer.invoke("teyrin:build-release:operations:get", operationId),
    cancelOperation: (operationId: string) =>
      ipcRenderer.invoke("teyrin:build-release:operations:cancel", operationId),
    onOperation: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on("teyrin:build-release:operation", handler);
      return () => {
        ipcRenderer.removeListener("teyrin:build-release:operation", handler);
      };
    },
    onProgress: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on("teyrin:build-release:progress", handler);
      return () => {
        ipcRenderer.removeListener("teyrin:build-release:progress", handler);
      };
    },
    plan: (input: unknown) =>
      ipcRenderer.invoke("teyrin:build-release:plan", input),
    pollRelease: (runId: string) =>
      ipcRenderer.invoke("teyrin:build-release:release:poll", runId),
    prepareRelease: (
      runId: string,
      purpose?: "halt_rollout" | "publish" | "upload",
      rolloutPercentage?: number,
    ) =>
      ipcRenderer.invoke(
        "teyrin:build-release:release:prepare",
        runId,
        purpose,
        rolloutPercentage,
      ),
    publishRelease: (input: {
      readonly digest: string;
      readonly runId: string;
      readonly userFraction?: number;
    }) => ipcRenderer.invoke("teyrin:build-release:release:publish", input),
    removeCredential: (provider: "app_store_connect" | "google_play") =>
      ipcRenderer.invoke("teyrin:build-release:credentials:remove", provider),
    removeProfile: (profileId: string) =>
      ipcRenderer.invoke("teyrin:build-release:profile:remove", profileId),
    retryRelease: (runId: string) =>
      ipcRenderer.invoke("teyrin:build-release:release:retry", runId),
    // Private keys are picked directly in main; only non-secret identifiers pass here.
    saveCredential: (
      input:
        | {
            readonly allowedProjectIds?: readonly string[];
            readonly clientEmail?: string;
            readonly provider: "google_play";
          }
        | {
            readonly allowedProjectIds?: readonly string[];
            readonly issuerId: string;
            readonly keyId: string;
            readonly provider: "app_store_connect";
          },
    ) => ipcRenderer.invoke("teyrin:build-release:credentials:save", input),
    saveProfile: (input: unknown) =>
      ipcRenderer.invoke("teyrin:build-release:profile:save", input),
    snapshot: (projectId?: string) =>
      ipcRenderer.invoke("teyrin:build-release:snapshot", projectId),
    startBuild: (input: unknown) =>
      ipcRenderer.invoke("teyrin:build-release:build:start", input),
  },
  deployTargets: {
    remove: (provider: "netlify" | "vercel") =>
      ipcRenderer.invoke("teyrin:deploy-targets:remove", provider),
    /** Opens the secure key window for the provider's deploy token. */
    save: (
      input:
        | { readonly provider: "netlify" }
        | { readonly provider: "vercel"; readonly teamId?: string },
    ) => ipcRenderer.invoke("teyrin:deploy-targets:save", input),
    status: () => ipcRenderer.invoke("teyrin:deploy-targets:status"),
  },
  personalMail: {
    add: (input: {
      readonly email: string;
      readonly imapHost?: string;
      readonly imapPort?: number;
      readonly label: string;
      readonly provider:
        "fastmail" | "gmail" | "icloud" | "imap" | "outlook_personal";
      readonly smtpHost?: string;
      readonly smtpPort?: number;
      readonly username?: string;
    }) => ipcRenderer.invoke("teyrin:personal-mail:add", input),
    list: () => ipcRenderer.invoke("teyrin:personal-mail:list"),
    remove: (accountId: string) =>
      ipcRenderer.invoke("teyrin:personal-mail:remove", accountId),
    test: (accountId: string) =>
      ipcRenderer.invoke("teyrin:personal-mail:test", accountId),
  },
  projectSettings: {
    get: (projectId: string) =>
      ipcRenderer.invoke("teyrin:project-settings:get", projectId),
    pickFile: (projectId: string) =>
      ipcRenderer.invoke("teyrin:project-settings:pick-file", projectId),
    pickFolder: (projectId: string) =>
      ipcRenderer.invoke("teyrin:project-settings:pick-folder", projectId),
    removeLink: (projectId: string, kind: "file" | "folder", linkId: string) =>
      ipcRenderer.invoke("teyrin:project-settings:remove-link", {
        kind,
        linkId,
        projectId,
      }),
    save: (
      projectId: string,
      patch: {
        readonly instructions?: string;
        readonly linkedMailAccountId?: string | null;
        readonly preferredModelId?: string | null;
        readonly preferredRouteId?: string | null;
      },
    ) =>
      ipcRenderer.invoke("teyrin:project-settings:save", { patch, projectId }),
  },
  personalCalendars: {
    add: (input: {
      readonly color?: string;
      readonly email?: string;
      readonly label: string;
      readonly provider: string;
      readonly url: string;
      readonly username?: string;
    }) => ipcRenderer.invoke("teyrin:personal-calendars:add", input),
    list: () => ipcRenderer.invoke("teyrin:personal-calendars:list"),
    remove: (accountId: string) =>
      ipcRenderer.invoke("teyrin:personal-calendars:remove", accountId),
  },
  browserPane: {
    act: (action: unknown) =>
      ipcRenderer.invoke("teyrin:browser-pane:act", action),
    getState: () => ipcRenderer.invoke("teyrin:browser-pane:state"),
    onChanged: (listener: (state: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:browser-pane:changed", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:browser-pane:changed", handler);
    },
    pickElement: () => ipcRenderer.invoke("teyrin:browser-pane:pick-element"),
    setBounds: (bounds: unknown) =>
      ipcRenderer.invoke("teyrin:browser-pane:bounds", bounds),
  },
  browserChrome: {
    copyCode: () => ipcRenderer.invoke("teyrin:browser-chrome:copy-code"),
    disconnect: () => ipcRenderer.invoke("teyrin:browser-chrome:disconnect"),
    getState: () => ipcRenderer.invoke("teyrin:browser-chrome:state"),
    onChanged: (listener: (state: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:browser-chrome:changed", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:browser-chrome:changed", handler);
    },
    showExtension: () =>
      ipcRenderer.invoke("teyrin:browser-chrome:show-extension"),
  },
  browserControl: {
    getSettings: () =>
      ipcRenderer.invoke("teyrin:browser-control:get-settings"),
    setSettings: (settings: unknown) =>
      ipcRenderer.invoke("teyrin:browser-control:set-settings", settings),
    getStatus: () => ipcRenderer.invoke("teyrin:browser-control:get-status"),
    onStatus: (listener: (status: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:browser-control:status", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:browser-control:status", handler);
    },
    stop: () => ipcRenderer.invoke("teyrin:browser-control:stop"),
    clearProfile: () =>
      ipcRenderer.invoke("teyrin:browser-control:clear-profile"),
  },
  chatHistory: {
    commit: (input: {
      readonly extractMemories: boolean;
      readonly fileName?: string;
      readonly rawJson: string;
    }) => ipcRenderer.invoke("teyrin:chat-history:commit", input),
    preview: (input: {
      readonly fileName?: string;
      readonly rawJson: string;
    }) => ipcRenderer.invoke("teyrin:chat-history:preview", input),
  },
  about: {
    get: () => ipcRenderer.invoke("teyrin:about:get"),
    openStartupSettings: () =>
      ipcRenderer.invoke("teyrin:about:open-startup-settings"),
    reportReply: (input: {
      readonly note: string;
      readonly reason: string;
      readonly reply?: string;
    }) => ipcRenderer.invoke("teyrin:about:report-reply", input),
    sendFeedback: () => ipcRenderer.invoke("teyrin:about:send-feedback"),
    showCrashes: () => ipcRenderer.invoke("teyrin:about:show-crashes"),
  },
  subscription: {
    // The licence stays in main; the renderer sees the plan and its dates.
    activate: (code: string) =>
      ipcRenderer.invoke("teyrin:subscription:activate", code),
    addComputer: (options?: { readonly mine?: boolean }) =>
      ipcRenderer.invoke("teyrin:subscription:add-computer", options ?? {}),
    billing: () => ipcRenderer.invoke("teyrin:subscription:billing"),
    passkeyAdd: () => ipcRenderer.invoke("teyrin:subscription:passkey-add"),
    passkeyCancel: () =>
      ipcRenderer.invoke("teyrin:subscription:passkey-cancel"),
    passkeyList: () => ipcRenderer.invoke("teyrin:subscription:passkey-list"),
    passkeyRemove: (id: string) =>
      ipcRenderer.invoke("teyrin:subscription:passkey-remove", id),
    passkeySignIn: () =>
      ipcRenderer.invoke("teyrin:subscription:passkey-sign-in"),
    plans: () => ipcRenderer.invoke("teyrin:subscription:plans"),
    refresh: () => ipcRenderer.invoke("teyrin:subscription:refresh"),
    removeComputer: () =>
      ipcRenderer.invoke("teyrin:subscription:remove-computer"),
    setFreeModels: (enabled: boolean) =>
      ipcRenderer.invoke("teyrin:subscription:set-free-models", enabled),
    status: () => ipcRenderer.invoke("teyrin:subscription:status"),
    subscribe: (input: {
      readonly interval?: "annual" | "monthly";
      readonly plan: "business" | "cloud_sync" | "pro" | "professional";
      readonly seats: number;
      readonly startFresh?: boolean;
    }) => ipcRenderer.invoke("teyrin:subscription:subscribe", input),
    topUp: () => ipcRenderer.invoke("teyrin:subscription:top-up"),
    setTopUpConsent: (input: {
      readonly capUsd: number;
      readonly ttlMs?: number;
    }) => ipcRenderer.invoke("teyrin:subscription:set-top-up-consent", input),
    clearTopUpConsent: () =>
      ipcRenderer.invoke("teyrin:subscription:clear-top-up-consent"),
    getTopUpConsent: () =>
      ipcRenderer.invoke("teyrin:subscription:get-top-up-consent"),
    usage: () => ipcRenderer.invoke("teyrin:subscription:usage"),
  },
  cloudSync: {
    acceptPlanExtras: (accepted: boolean) =>
      ipcRenderer.invoke("teyrin:cloud-sync:accept-plan-extras", accepted),
    acknowledgeRecoveryKey: () =>
      ipcRenderer.invoke("teyrin:cloud-sync:acknowledge-recovery-key"),
    connectExisting: (input?: { readonly migrateSharedConnectors?: boolean }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:connect-existing", input ?? {}),
    createBackup: (input?: { readonly label?: string }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:create-backup", input ?? {}),
    createDeviceTransferCode: () =>
      ipcRenderer.invoke("teyrin:cloud-sync:create-device-transfer-code"),
    deleteBackup: (input: { readonly snapshotId: string }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:delete-backup", input),
    deleteCloudBriefing: (input: { readonly id: string }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:delete-cloud-briefing", {
        id: input.id,
      }),
    deleteCloudData: () =>
      ipcRenderer.invoke("teyrin:cloud-sync:delete-cloud-data"),
    disable: () => ipcRenderer.invoke("teyrin:cloud-sync:disable"),
    listBackups: () => ipcRenderer.invoke("teyrin:cloud-sync:list-backups"),
    listCloudBriefingRuns: (input?: { readonly limit?: number }) =>
      ipcRenderer.invoke(
        "teyrin:cloud-sync:list-cloud-briefing-runs",
        input?.limit !== undefined ? { limit: input.limit } : {},
      ),
    listCloudBriefings: () =>
      ipcRenderer.invoke("teyrin:cloud-sync:list-cloud-briefings"),
    listCloudConnectors: () =>
      ipcRenderer.invoke("teyrin:cloud-sync:list-cloud-connectors"),
    listDevices: () => ipcRenderer.invoke("teyrin:cloud-sync:list-devices"),
    onUpdated: (
      listener: (payload: { readonly updatedAt: string }) => void,
    ): (() => void) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        payload: { readonly updatedAt: string },
      ) => listener(payload);
      ipcRenderer.on("teyrin:cloud-sync:updated", wrapped);
      return () => {
        ipcRenderer.removeListener("teyrin:cloud-sync:updated", wrapped);
      };
    },
    pausePreviousVaultBriefings: () =>
      ipcRenderer.invoke("teyrin:cloud-sync:pause-previous-briefings"),
    promoteConnector: (input: {
      readonly connectorId: string;
      readonly displayName?: string;
      readonly explicitOptIn: true;
      readonly mcpServerId?: string;
      readonly providerKind: string;
    }) => ipcRenderer.invoke("teyrin:cloud-sync:promote-connector", input),
    shareAllConnections: (enabled: boolean) =>
      ipcRenderer.invoke("teyrin:cloud-sync:share-all-connections", enabled),
    removeSyncedProviderKeys: () =>
      ipcRenderer.invoke("teyrin:cloud-sync:remove-synced-provider-keys"),
    restoreBackup: (input: { readonly snapshotId: string }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:restore-backup", input),
    revealKey: () => ipcRenderer.invoke("teyrin:cloud-sync:reveal-key"),
    revokeCloudConnector: (input: { readonly connectorId: string }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:revoke-cloud-connector", input),
    revokeDevice: (input: { readonly deviceId: string }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:revoke-device", input),
    runCloudBriefingNow: (input: { readonly id: string }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:run-cloud-briefing-now", {
        id: input.id,
      }),
    saveCloudBriefing: (input: {
      readonly dayOfWeek?: number | null;
      readonly enabled?: boolean;
      readonly hourUtc?: number;
      readonly id?: string;
      readonly includeConnectorIds?: readonly string[];
      readonly includeWeather?: boolean;
      readonly localHour?: number;
      readonly localMinute?: number;
      readonly minuteUtc?: number;
      readonly promptTemplate?: string | null;
      readonly scheduleKind: "daily" | "weekdays" | "weekly";
      readonly timezone?: string;
      readonly title: string;
      readonly weatherLocation?: string | null;
    }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:save-cloud-briefing", {
        ...(input.dayOfWeek !== undefined
          ? { dayOfWeek: input.dayOfWeek }
          : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.hourUtc !== undefined ? { hourUtc: input.hourUtc } : {}),
        ...(input.id !== undefined ? { id: input.id } : {}),
        ...(input.includeConnectorIds !== undefined
          ? { includeConnectorIds: [...input.includeConnectorIds] }
          : {}),
        ...(input.includeWeather !== undefined
          ? { includeWeather: input.includeWeather }
          : {}),
        ...(input.localHour !== undefined
          ? { localHour: input.localHour }
          : {}),
        ...(input.localMinute !== undefined
          ? { localMinute: input.localMinute }
          : {}),
        ...(input.minuteUtc !== undefined
          ? { minuteUtc: input.minuteUtc }
          : {}),
        ...(input.promptTemplate !== undefined
          ? { promptTemplate: input.promptTemplate }
          : {}),
        scheduleKind: input.scheduleKind,
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        title: input.title,
        ...(input.weatherLocation !== undefined
          ? { weatherLocation: input.weatherLocation }
          : {}),
      }),
    setPhoneWakeAlerts: (input: { readonly enabled: boolean }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:set-phone-wake-alerts", {
        enabled: input.enabled,
      }),
    setSyncDeletions: (input: { readonly enabled: boolean }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:set-sync-deletions", input),
    setSyncProviderKeys: (input: { readonly enabled: boolean }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:set-sync-provider-keys", input),
    setupNew: (input?: { readonly migrateSharedConnectors?: boolean }) =>
      ipcRenderer.invoke("teyrin:cloud-sync:setup-new", input ?? {}),
    checkSharedVaultBeforeSwitch: () =>
      ipcRenderer.invoke("teyrin:cloud-sync:check-shared-before-switch"),
    status: () => ipcRenderer.invoke("teyrin:cloud-sync:status"),
    syncNow: () => ipcRenderer.invoke("teyrin:cloud-sync:sync-now"),
  },
  appUpdate: {
    // Main finds, checks and installs the build; the renderer only asks.
    chooseFolder: () => ipcRenderer.invoke("teyrin:app-update:choose-folder"),
    install: () => ipcRenderer.invoke("teyrin:app-update:install"),
    ready: () => ipcRenderer.invoke("teyrin:app-update:ready"),
    status: () => ipcRenderer.invoke("teyrin:app-update:status"),
  },
  vaultBackup: {
    // Passphrases are typed in Teyrin's secure key window, never here.
    export: () => ipcRenderer.invoke("teyrin:vault-backup:export", {}),
    inspect: (input: {
      readonly fileName?: string;
      readonly rawBase64?: string;
    }) => ipcRenderer.invoke("teyrin:vault-backup:inspect", input),
    restore: (input: {
      readonly fileName?: string;
      readonly rawBase64?: string;
      readonly restoreTicket: string;
    }) => ipcRenderer.invoke("teyrin:vault-backup:restore", input),
  },
  chatLimits: {
    get: () => ipcRenderer.invoke("teyrin:chat-limits:get"),
    set: (limits: {
      readonly maxEstimatedCostUsdCents: number;
      readonly maxModelRounds?: number;
      readonly maxToolCalls: number;
      readonly maxToolCallsPerRound: number;
    }) => ipcRenderer.invoke("teyrin:chat-limits:set", limits),
  },
  webResearch: {
    get: () => ipcRenderer.invoke("teyrin:web-research:get"),
    set: (preference: "ask" | "automatic" | "off") =>
      ipcRenderer.invoke("teyrin:web-research:set", preference),
  },
  actions: {
    approve: (actionId: string) =>
      ipcRenderer.invoke("teyrin:actions:approve", actionId),
    cancel: (actionId: string) =>
      ipcRenderer.invoke("teyrin:actions:cancel", actionId),
    list: () => ipcRenderer.invoke("teyrin:actions:list"),
  },
  developer: {
    connectCloudflare: (input: { accountId: string }) =>
      ipcRenderer.invoke("teyrin:developer:connect-cloudflare", input),
    connectGitHub: () => ipcRenderer.invoke("teyrin:developer:connect-github"),
    connectGitHubWithBrowser: () =>
      ipcRenderer.invoke("teyrin:developer:connect-github-browser"),
    onDeviceCode: (
      listener: (code: { userCode: string; verificationUri: string }) => void,
    ) => {
      const handler = (
        _event: unknown,
        code: { userCode: string; verificationUri: string },
      ) => listener(code);
      ipcRenderer.on("teyrin:developer:device-code", handler);
      return () => {
        ipcRenderer.off("teyrin:developer:device-code", handler);
      };
    },
    onInstallRequired: (listener: (input: { url: string }) => void) => {
      const handler = (_event: unknown, input: { url: string }) =>
        listener(input);
      ipcRenderer.on("teyrin:developer:install-required", handler);
      return () => {
        ipcRenderer.off("teyrin:developer:install-required", handler);
      };
    },
    connectionHealth: () =>
      ipcRenderer.invoke("teyrin:developer:connection-health"),
    copyGitHubDiagnosis: () =>
      ipcRenderer.invoke("teyrin:developer:copy-github-diagnosis"),
    resetGitHubConnection: () =>
      ipcRenderer.invoke("teyrin:developer:reset-github-connection"),
    manageGitHubInstallation: () =>
      ipcRenderer.invoke("teyrin:developer:manage-github-installation"),
    signInMethods: () => ipcRenderer.invoke("teyrin:developer:sign-in-methods"),
    connectNotion: (input?: { displayName?: string; rootId?: string }) =>
      ipcRenderer.invoke("teyrin:developer:connect-notion", input),
    connectSentry: (input: { organisationSlug: string; projectSlug: string }) =>
      ipcRenderer.invoke("teyrin:developer:connect-sentry", input),
    connectSupabase: (input: { projectRef: string }) =>
      ipcRenderer.invoke("teyrin:developer:connect-supabase", input),
    disconnect: (connectionId: string) =>
      ipcRenderer.invoke("teyrin:developer:disconnect", { connectionId }),
    getState: () => ipcRenderer.invoke("teyrin:developer:get-state"),
    refreshState: () => ipcRenderer.invoke("teyrin:developer:refresh-state"),
    grantGitHubRepository: (input: {
      connectionId: string;
      providerRepositoryId: string;
      ref?: string;
    }) => ipcRenderer.invoke("teyrin:developer:grant-github-repository", input),
    sync: (input: { connectionId: string; grantId: string }) =>
      ipcRenderer.invoke("teyrin:developer:sync", input),
  },
  google: {
    /** With enterSecret, the secret is typed in the secure key window. */
    configureOAuth: (input: {
      readonly clientId: string;
      readonly enterSecret?: boolean;
    }) => ipcRenderer.invoke("teyrin:google:configure-oauth", input),
    connect: () => ipcRenderer.invoke("teyrin:google:connect"),
    disconnect: (connectionId: string) =>
      ipcRenderer.invoke("teyrin:google:disconnect", { connectionId }),
    discover: (connectionId: string) =>
      ipcRenderer.invoke("teyrin:google:discover", { connectionId }),
    getState: () => ipcRenderer.invoke("teyrin:google:get-state"),
    oauthStatus: () => ipcRenderer.invoke("teyrin:google:oauth-status"),
    refresh: () => ipcRenderer.invoke("teyrin:google:refresh"),
    grant: (input: { connectionId: string; resourceOptionId: string }) =>
      ipcRenderer.invoke("teyrin:google:grant", input),
    sync: (input: { connectionId: string; grantId: string }) =>
      ipcRenderer.invoke("teyrin:google:sync", input),
  },
  connectors: {
    catalogue: () => ipcRenderer.invoke("teyrin:connectors:catalogue"),
    directory: () => ipcRenderer.invoke("teyrin:connectors:directory"),
    getClaudeCliMcp: () =>
      ipcRenderer.invoke("teyrin:connectors:claude-cli-mcp"),
    onOpen: (
      listener: (payload: { readonly connectionId: string }) => void,
    ) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: { readonly connectionId: string },
      ) => listener(value);
      ipcRenderer.on("teyrin:connectors:open", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:connectors:open", handler);
    },
    setClaudeCliMcp: (enabled: boolean) =>
      ipcRenderer.invoke("teyrin:connectors:set-claude-cli-mcp", enabled),
  },
  companion: {
    configureTailscale: () =>
      ipcRenderer.invoke("teyrin:companion:configure-tailscale"),
    createPairing: (
      input?:
        | "link"
        | {
            readonly includeCloudHandoff?: boolean;
            readonly purpose?: "link" | "qr";
          },
    ) => ipcRenderer.invoke("teyrin:companion:create-pairing", input),
    getStatus: () => ipcRenderer.invoke("teyrin:companion:get-status"),
    onSync: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:companion:sync", handler);
      return () => ipcRenderer.removeListener("teyrin:companion:sync", handler);
    },
    revokeDevice: (deviceId: string) =>
      ipcRenderer.invoke("teyrin:companion:revoke-device", deviceId),
    setConfig: (config: {
      readonly enabled?: boolean;
      readonly keepAwake?: boolean;
      readonly linkEnabled?: boolean;
      readonly port?: number;
      readonly runInTray?: boolean;
      readonly startWithWindows?: boolean;
    }) => ipcRenderer.invoke("teyrin:companion:set-config", config),
  },
  models: {
    catalogue: () => ipcRenderer.invoke("teyrin:models:catalogue"),
    checkOpenRouterKeyStatus: () =>
      ipcRenderer.invoke("teyrin:provider:check-openrouter-key"),
    confidentialAccess: {
      get: () => ipcRenderer.invoke("teyrin:models:confidential-access:get"),
      set: (input: {
        readonly allowed: boolean;
        readonly providerId: string;
      }) => ipcRenderer.invoke("teyrin:models:confidential-access:set", input),
    },
    listLocalClis: (refresh?: boolean) =>
      ipcRenderer.invoke("teyrin:models:local-clis:detect", {
        refresh: refresh === true,
      }),
    discoverLocalModels: (refresh?: boolean) =>
      ipcRenderer.invoke("teyrin:models:local-models:discover", {
        refresh: refresh === true,
      }),
    recordComparison: (input: {
      readonly costUsd?: number;
      readonly latencyMs?: number;
      readonly modelId?: string;
      readonly modelLabel?: string;
      readonly providerId?: string;
      readonly taskKind?: string;
      readonly winnerModelValue?: string;
    }) =>
      ipcRenderer.invoke("teyrin:models:scorecard:record-comparison", input),
    resetScorecard: () => ipcRenderer.invoke("teyrin:models:reset-scorecard"),
    scorecard: () => ipcRenderer.invoke("teyrin:models:scorecard"),
    externalPriors: {
      get: () => ipcRenderer.invoke("teyrin:models:external-priors:get"),
      refresh: () =>
        ipcRenderer.invoke("teyrin:models:external-priors:refresh"),
      /** Opens the secure key window to add or replace the key. */
      enterArtificialAnalysisKey: () =>
        ipcRenderer.invoke("teyrin:models:external-priors:set-aa-key", {}),
      removeArtificialAnalysisKey: () =>
        ipcRenderer.invoke("teyrin:models:external-priors:set-aa-key", {
          apiKey: null,
        }),
      setEnabled: (input: { readonly enabled: boolean }) =>
        ipcRenderer.invoke("teyrin:models:external-priors:set-enabled", input),
    },
    setAutoRoutingMode: (mode: "balanced" | "best_quality" | "lowest_cost") =>
      ipcRenderer.invoke("teyrin:models:auto-routing-mode:set", { mode }),
    setRoutingPreset: (
      preset:
        | "autonomous_value"
        | "local_only"
        | "cheapest_verified"
        | "balanced"
        | "maximum_quality"
        | "subscription_first"
        | "speed"
        | "custom",
    ) => ipcRenderer.invoke("teyrin:models:routing-preset:set", { preset }),
    routingConfig: {
      get: () => ipcRenderer.invoke("teyrin:models:routing-config:get"),
      set: (input: Record<string, unknown>) =>
        ipcRenderer.invoke("teyrin:models:routing-config:set", input),
    },
    qualification: {
      list: () => ipcRenderer.invoke("teyrin:models:qualification:list"),
      rollback: (input: {
        readonly modelId: string;
        readonly providerId: string;
        readonly reason?: string;
      }) => ipcRenderer.invoke("teyrin:models:qualification:rollback", input),
    },
    setLocalCliDefaultModel: (input: {
      readonly model: string | null;
      readonly providerId:
        "antigravity-cli" | "claude-cli" | "codex-cli" | "gemini-cli";
    }) =>
      ipcRenderer.invoke("teyrin:models:local-clis:set-default-model", input),
    setProviderDefaultModel: (input: {
      readonly model: string;
      readonly providerId: string;
    }) => ipcRenderer.invoke("teyrin:models:set-provider-default", input),
    refresh: () => ipcRenderer.invoke("teyrin:models:refresh"),
    refreshProvider: (providerId?: string) =>
      ipcRenderer.invoke("teyrin:models:refresh-provider", providerId),
    search: (filters: {
      maximumPromptPerMillionTokens?: number;
      minimumContextTokens?: number;
      query?: string;
      requiresImageInput?: boolean;
      requiresReasoning?: boolean;
      requiresStructuredOutput?: boolean;
      requiresToolCalling?: boolean;
    }) => ipcRenderer.invoke("teyrin:models:search", filters),
    searchPage: (filters: {
      includeExcluded?: boolean;
      limit?: number;
      maximumPromptPerMillionTokens?: number;
      minimumContextTokens?: number;
      offset?: number;
      query?: string;
      requiresImageInput?: boolean;
      requiresReasoning?: boolean;
      requiresStructuredOutput?: boolean;
      requiresToolCalling?: boolean;
    }) => ipcRenderer.invoke("teyrin:models:catalogue-search-page", filters),
    select: (input: { defaultModelId?: string; modelIds: readonly string[] }) =>
      ipcRenderer.invoke("teyrin:models:select", input),
    setExcluded: (input: {
      defaultModelId?: string;
      excludedModelIds: readonly string[];
    }) => ipcRenderer.invoke("teyrin:models:set-openrouter-exclusions", input),
    setProviderExcluded: (input: {
      excludedModelIds: readonly string[];
      providerId: string;
    }) => ipcRenderer.invoke("teyrin:models:set-provider-exclusions", input),
    evalPolicy: {
      get: () => ipcRenderer.invoke("teyrin:models:eval-policy:get"),
      set: (input: {
        enabled?: boolean;
        maxCycleBudgetUsd?: number;
        maxWeeklyBudgetUsd?: number;
      }) => ipcRenderer.invoke("teyrin:models:eval-policy:set", input),
    },
    runAutonomousEval: (input?: {
      maxCandidatesPerRun?: number;
      triggeredBy?: "automatic" | "owner";
    }) => ipcRenderer.invoke("teyrin:models:run-autonomous-eval", input),
    optimizeRoles: () => ipcRenderer.invoke("teyrin:models:optimize-roles"),
    getWorkforcePolicy: () =>
      ipcRenderer.invoke("teyrin:models:workforce-policy:get"),
    setWorkforcePolicy: (patch: {
      readonly autoEscalate?: boolean;
      readonly autoStartSmallPlanUsd?: number;
      readonly currencyDisplay?: "GBP" | "USD";
      readonly maxTaskBudgetUsd?: number;
      readonly parallelExecution?: boolean;
    }) => ipcRenderer.invoke("teyrin:models:workforce-policy:set", patch),
  },
  preferences: {
    getRegional: () => ipcRenderer.invoke("teyrin:preferences:regional:get"),
    setRegional: (patch: {
      readonly currencyDisplay?: "AUD" | "AUTO" | "CAD" | "EUR" | "GBP" | "USD";
      readonly dateFormat?: "auto" | "dmy" | "iso" | "mdy";
      readonly regionCountry?: string;
      readonly unitSystem?: "auto" | "metric" | "uk" | "us";
    }) => ipcRenderer.invoke("teyrin:preferences:regional:set", patch),
  },
  onboarding: {
    getState: () => ipcRenderer.invoke("teyrin:onboarding:get-state"),
    refresh: () => ipcRenderer.invoke("teyrin:onboarding:refresh"),
    signIn: (providerId: string) =>
      ipcRenderer.invoke("teyrin:onboarding:sign-in", providerId),
    complete: (input: {
      approvedProviders?: readonly string[];
      confidentialCloudProviders?: readonly string[];
      dismiss?: boolean;
    }) => ipcRenderer.invoke("teyrin:onboarding:complete", input),
  },
  memory: {
    commitExternalImport: (input: {
      readonly items: readonly {
        readonly category:
          | "decision"
          | "fact"
          | "open_item"
          | "preference"
          | "procedure"
          | "relationship";
        readonly classification:
          "confidential" | "internal" | "public" | "restricted";
        readonly id: string;
        readonly pinned?: boolean;
        readonly scope: "user_private" | "workspace_private";
        readonly sourceHint?: string;
        readonly text: string;
      }[];
      readonly projectId?: string;
    }) => ipcRenderer.invoke("teyrin:memory:commit-external-import", input),
    confirm: (recordId: string) =>
      ipcRenderer.invoke("teyrin:memory:confirm", recordId),
    dismiss: (recordId: string) =>
      ipcRenderer.invoke("teyrin:memory:dismiss", recordId),
    edit: (
      inputOrRecordId:
        | string
        | {
            readonly localOnly?: boolean;
            readonly pinned?: boolean;
            readonly recordId: string;
            readonly scope?: "user_private" | "workspace_private";
            readonly text: string;
          },
      text?: string,
    ) => ipcRenderer.invoke("teyrin:memory:edit", inputOrRecordId, text),
    exportMarkdown: () => ipcRenderer.invoke("teyrin:memory:export-markdown"),
    exportPortableBundle: () =>
      ipcRenderer.invoke("teyrin:memory:export-portable-bundle"),
    forget: (recordId: string) =>
      ipcRenderer.invoke("teyrin:memory:forget", recordId),
    getGlobalInstructions: () =>
      ipcRenderer.invoke("teyrin:memory:get-global-instructions"),
    getState: () => ipcRenderer.invoke("teyrin:memory:get-state"),
    importMarkdown: (input: string | { readonly markdown: string }) =>
      ipcRenderer.invoke("teyrin:memory:import-markdown", input),
    listPending: () => ipcRenderer.invoke("teyrin:memory:list-pending"),
    onMemoryNotice: (listener: (notice: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:memory:notice", handler);
      return () => ipcRenderer.removeListener("teyrin:memory:notice", handler);
    },
    onNotice: (listener: (notice: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:memory:notice", handler);
      return () => ipcRenderer.removeListener("teyrin:memory:notice", handler);
    },
    previewExternalImport: (input: {
      readonly defaultScope?: "user_private" | "workspace_private";
      readonly rawText: string;
      readonly source?:
        | "auto"
        | "chatgpt"
        | "claude"
        | "gemini"
        | "json"
        | "markdown"
        | "perplexity";
    }) => ipcRenderer.invoke("teyrin:memory:preview-external-import", input),
    remember: (
      input:
        | string
        | {
            readonly category?:
              | "decision"
              | "fact"
              | "open_item"
              | "preference"
              | "procedure"
              | "relationship";
            readonly localOnly?: boolean;
            readonly pinned?: boolean;
            readonly projectId?: string;
            readonly scope?: "user_private" | "workspace_private";
            readonly text: string;
          },
    ) => ipcRenderer.invoke("teyrin:memory:remember", input),
    resolveConflict: (
      input:
        | {
            readonly keepRecordId: string;
            readonly supersedeRecordIds: readonly string[];
          }
        | {
            readonly keepAllRecordIds: readonly string[];
          },
    ) => ipcRenderer.invoke("teyrin:memory:resolve-conflict", input),
    respondCrossProjectPrompt: (input: { readonly enable: boolean }) =>
      ipcRenderer.invoke("teyrin:memory:respond-cross-project-prompt", input),
    respondPending: (input: {
      readonly decision: "accept" | "dismiss";
      readonly pendingId: string;
    }) => ipcRenderer.invoke("teyrin:memory:respond-pending", input),
    setAutomaticPreference: (preference: "off" | "on") =>
      ipcRenderer.invoke("teyrin:memory:set-automatic-preference", preference),
    setCrossProjectRecall: (enabled: boolean) =>
      ipcRenderer.invoke("teyrin:memory:set-cross-project-recall", enabled),
    setGlobalInstructions: (instructions: string) =>
      ipcRenderer.invoke("teyrin:memory:set-global-instructions", instructions),
    setLocalOnly: (
      memoryIdOrInput:
        | string
        | {
            readonly localOnly: boolean;
            readonly memoryId?: string;
            readonly recordId?: string;
          },
      localOnly?: boolean,
    ) =>
      ipcRenderer.invoke(
        "teyrin:memory:set-local-only",
        typeof memoryIdOrInput === "string"
          ? { localOnly, recordId: memoryIdOrInput }
          : memoryIdOrInput,
      ),
    setPinned: (input: {
      readonly pinned: boolean;
      readonly recordId: string;
    }) => ipcRenderer.invoke("teyrin:memory:set-pinned", input),
    undo: (input: {
      readonly conversationId?: string;
      readonly messageHash?: string;
      readonly recordId: string;
      readonly restore?: boolean;
    }) => ipcRenderer.invoke("teyrin:memory:undo", input),
    whyUsed: (recordId: string) =>
      ipcRenderer.invoke("teyrin:memory:why-used", recordId),
  },
  memoryListPending: () => ipcRenderer.invoke("teyrin:memory:list-pending"),
  memoryRespondCrossProjectPrompt: (input: { readonly enable: boolean }) =>
    ipcRenderer.invoke("teyrin:memory:respond-cross-project-prompt", input),
  memoryRespondPending: (input: {
    readonly decision: "accept" | "dismiss";
    readonly pendingId: string;
  }) => ipcRenderer.invoke("teyrin:memory:respond-pending", input),
  memoryUndo: (input: {
    readonly conversationId?: string;
    readonly messageHash?: string;
    readonly recordId: string;
    readonly restore?: boolean;
  }) => ipcRenderer.invoke("teyrin:memory:undo", input),
  onMemoryNotice: (listener: (notice: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
      listener(value);
    ipcRenderer.on("teyrin:memory:notice", handler);
    return () => ipcRenderer.removeListener("teyrin:memory:notice", handler);
  },
  provider: {
    configure: (input: { providerId: string }) =>
      ipcRenderer.invoke("teyrin:provider:configure", input),
    configureDeepSeek: () =>
      ipcRenderer.invoke("teyrin:provider:configure-deepseek"),
    configureGeneric: (input: { endpoint: string; model: string }) =>
      ipcRenderer.invoke("teyrin:provider:configure-generic", input),
    configureOpenRouter: () =>
      ipcRenderer.invoke("teyrin:provider:configure-openrouter"),
    configureResearchBrave: () =>
      ipcRenderer.invoke("teyrin:provider:configure-research-brave"),
    configureResearchPerplexity: () =>
      ipcRenderer.invoke("teyrin:provider:configure-research-perplexity"),
    configureResearchTavily: () =>
      ipcRenderer.invoke("teyrin:provider:configure-research-tavily"),
    configureResearchFirecrawl: () =>
      ipcRenderer.invoke("teyrin:provider:configure-research-firecrawl"),
    getState: () => ipcRenderer.invoke("teyrin:provider:get-state"),
    setDisabled: (input: { disabled: boolean; providerId: string }) =>
      ipcRenderer.invoke("teyrin:provider:set-disabled", input),
  },
  project: {
    archive: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      projectId: string;
    }) => ipcRenderer.invoke("teyrin:project:archive", input),
    create: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      name: string;
      parentProjectId?: string;
    }) => ipcRenderer.invoke("teyrin:project:create", input),
    createFromFolder: (input: {
      expectedRevision: number;
      idempotencyKey: string;
    }) => ipcRenderer.invoke("teyrin:project:create-from-folder", input),
    getCatalogue: () => ipcRenderer.invoke("teyrin:project:get-catalogue"),
    onChanged: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:project:changed", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:project:changed", handler);
    },
    move: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      parentProjectId?: string;
      projectId: string;
    }) => ipcRenderer.invoke("teyrin:project:move", input),
    rename: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      name: string;
      projectId: string;
    }) => ipcRenderer.invoke("teyrin:project:rename", input),
    restore: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      projectId: string;
    }) => ipcRenderer.invoke("teyrin:project:restore", input),
    select: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      projectId: string;
    }) => ipcRenderer.invoke("teyrin:project:select", input),
    selectRoot: (input: { expectedRevision: number; idempotencyKey: string }) =>
      ipcRenderer.invoke("teyrin:project:select-root", input),
  },
  workspace: {
    archive: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      workspaceId: string;
    }) => ipcRenderer.invoke("teyrin:workspace:archive", input),
    create: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      name: string;
    }) => ipcRenderer.invoke("teyrin:workspace:create", input),
    getCatalogue: () => ipcRenderer.invoke("teyrin:workspace:get-catalogue"),
    onChanged: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:workspace:changed", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:workspace:changed", handler);
    },
    rename: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      name: string;
      workspaceId: string;
    }) => ipcRenderer.invoke("teyrin:workspace:rename", input),
    restore: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      workspaceId: string;
    }) => ipcRenderer.invoke("teyrin:workspace:restore", input),
    select: (input: {
      expectedRevision: number;
      idempotencyKey: string;
      workspaceId: string;
    }) => ipcRenderer.invoke("teyrin:workspace:select", input),
  },
  microsoft: {
    clearOAuthConfig: () => ipcRenderer.invoke(MICROSOFT_IPC.clearOAuthConfig),
    configure: (input: { clientId: string; tenantId: string }) =>
      ipcRenderer.invoke(MICROSOFT_IPC.configure, input),
    connect: () => ipcRenderer.invoke(MICROSOFT_IPC.connect),
    disconnect: (connectionId: string) =>
      ipcRenderer.invoke(MICROSOFT_IPC.disconnect, connectionId),
    discoverSharePointDrives: (input: {
      connectionId: string;
      siteProviderObjectId: string;
    }) => ipcRenderer.invoke(MICROSOFT_IPC.discoverSharePointDrives, input),
    enableSharePoint: (connectionId: string) =>
      ipcRenderer.invoke(MICROSOFT_IPC.enableSharePoint, connectionId),
    getEvidence: (connectionId: string) =>
      ipcRenderer.invoke(MICROSOFT_IPC.getEvidence, connectionId),
    getState: () => ipcRenderer.invoke(MICROSOFT_IPC.getState),
    oauthStatus: () => ipcRenderer.invoke(MICROSOFT_IPC.oauthStatus),
    openEvidenceSource: (input: { connectionId: string; sourceId: string }) =>
      ipcRenderer.invoke(MICROSOFT_IPC.openEvidenceSource, input),
    refreshEvidenceRoots: (connectionId: string) =>
      ipcRenderer.invoke(MICROSOFT_IPC.refreshEvidenceRoots, connectionId),
    saveOAuthConfig: (input: {
      readonly clientId: string;
      readonly tenantId: string;
    }) => ipcRenderer.invoke(MICROSOFT_IPC.saveOAuthConfig, input),
    searchEvidence: (input: {
      connectionId: string;
      limit: number;
      query: string;
    }) => ipcRenderer.invoke(MICROSOFT_IPC.searchEvidence, input),
    searchSharePointSites: (input: { connectionId: string; query: string }) =>
      ipcRenderer.invoke(MICROSOFT_IPC.searchSharePointSites, input),
    selectEvidenceRoot: (input: {
      connectionId: string;
      providerObjectId: string;
      selected: boolean;
    }) => ipcRenderer.invoke(MICROSOFT_IPC.selectEvidenceRoot, input),
    syncEvidence: (connectionId: string) =>
      ipcRenderer.invoke(MICROSOFT_IPC.syncEvidence, connectionId),
  },
  skills: {
    approveProposal: (input: {
      readonly id: string;
      readonly editedContent?: string;
    }) => ipcRenderer.invoke("teyrin:skills:approve-proposal", input),
    delete: (slug: string) => ipcRenderer.invoke("teyrin:skills:delete", slug),
    dismissProposal: (id: string) =>
      ipcRenderer.invoke("teyrin:skills:dismiss-proposal", id),
    list: () => ipcRenderer.invoke("teyrin:skills:list"),
    listProposals: (status?: "approved" | "dismissed" | "pending") =>
      ipcRenderer.invoke("teyrin:skills:list-proposals", status),
    renderPrompt: (
      slug: string,
      inputValues?: Readonly<Record<string, string>>,
    ) =>
      ipcRenderer.invoke("teyrin:skills:render-prompt", {
        ...(inputValues ? { inputValues } : {}),
        slug,
      }),
    resetBuiltIn: (slug: string) =>
      ipcRenderer.invoke("teyrin:skills:reset-built-in", slug),
    save: (input: {
      readonly body: string;
      readonly category: string;
      readonly description: string;
      readonly inputs?: readonly {
        readonly defaultValue?: string;
        readonly key: string;
        readonly label: string;
        readonly placeholder?: string;
        readonly required?: boolean;
      }[];
      readonly mode?: "ask" | "build" | "plan";
      readonly name: string;
      readonly slashCommand?: string;
      readonly title: string;
    }) => ipcRenderer.invoke("teyrin:skills:save", input),
    telemetry: () => ipcRenderer.invoke("teyrin:skills:telemetry"),
  },
  followups: {
    insights: () => ipcRenderer.invoke("teyrin:followups:insights"),
    list: (input?: {
      readonly dueOnly?: boolean;
      readonly projectId?: string;
      readonly status?: "closed" | "open" | "replied" | "snoozed";
    }) => ipcRenderer.invoke("teyrin:followups:list", input),
    log: (input: {
      readonly capturedPhrases?: readonly string[];
      readonly channel?:
        "email" | "in_person" | "linkedin" | "message" | "other" | "phone";
      readonly contactName: string;
      readonly followUpInDays?: number;
      readonly maxFollowUps?: number;
      readonly notes?: string;
      readonly organisation?: string;
      readonly projectId?: string;
      readonly topic: string;
    }) => ipcRenderer.invoke("teyrin:followups:log", input),
    update: (input: {
      readonly addCapturedPhrases?: readonly string[];
      readonly id: string;
      readonly incrementFollowUpCount?: boolean;
      readonly notes?: string;
      readonly snoozeDays?: number;
      readonly status?: "closed" | "open" | "replied" | "snoozed";
    }) => ipcRenderer.invoke("teyrin:followups:update", input),
  },
  verify: {
    review: (input: {
      readonly authorModel?: string;
      readonly authorProvider?: string;
      readonly classification?:
        "confidential" | "internal" | "public" | "restricted";
      readonly deliverableText: string;
      readonly deliverableTitle?: string;
      readonly evidenceSummary?: string;
      readonly requireEvidence?: boolean;
      readonly requirement: string;
    }) => ipcRenderer.invoke("teyrin:verify:review", input),
  },
  quickCapture: {
    getStatus: () => ipcRenderer.invoke("teyrin:quick-capture:get-status"),
    hide: () => ipcRenderer.invoke("teyrin:quick-capture:hide"),
    onCaptured: (
      listener: (payload: {
        readonly mode: "ask" | "memory";
        readonly text: string;
      }) => void,
    ) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: { readonly mode: "ask" | "memory"; readonly text: string },
      ) => listener(value);
      ipcRenderer.on("teyrin:quick-capture:captured", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:quick-capture:captured", handler);
    },
    resize: (height: number) =>
      ipcRenderer.invoke("teyrin:quick-capture:resize", height),
    status: () => ipcRenderer.invoke("teyrin:quick-capture:status"),
    submit: (payload: {
      readonly mode: "ask" | "memory";
      readonly text: string;
    }) => ipcRenderer.invoke("teyrin:quick-capture:submit", payload),
    updateConfig: (patch: {
      readonly enabled?: boolean;
      readonly shortcut?: string;
    }) => ipcRenderer.invoke("teyrin:quick-capture:update-config", patch),
  },
  privateVault: {
    changePin: (currentPin: string, newPin: string) =>
      ipcRenderer.invoke("teyrin:private-vault:change-pin", currentPin, newPin),
    deleteConversation: (conversationId: string) =>
      ipcRenderer.invoke("teyrin:private-vault:delete", conversationId),
    getConversation: (conversationId: string) =>
      ipcRenderer.invoke(
        "teyrin:private-vault:get-conversation",
        conversationId,
      ),
    getStatus: () => ipcRenderer.invoke("teyrin:private-vault:status"),
    listConversations: () => ipcRenderer.invoke("teyrin:private-vault:list"),
    lock: () => ipcRenderer.invoke("teyrin:private-vault:lock"),
    onLockChanged: (listener: (status: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:private-vault:lock-changed", handler);
      return () =>
        ipcRenderer.removeListener(
          "teyrin:private-vault:lock-changed",
          handler,
        );
    },
    renameConversation: (conversationId: string, title: string) =>
      ipcRenderer.invoke("teyrin:private-vault:rename", conversationId, title),
    resetVault: (confirmText: string) =>
      ipcRenderer.invoke("teyrin:private-vault:reset", confirmText),
    setAutoLockMinutes: (minutes: number) =>
      ipcRenderer.invoke("teyrin:private-vault:set-auto-lock", minutes),
    setupPin: (pin: string, autoLockMinutes?: number) =>
      ipcRenderer.invoke(
        "teyrin:private-vault:setup-pin",
        pin,
        autoLockMinutes,
      ),
    unlock: (pin: string) =>
      ipcRenderer.invoke("teyrin:private-vault:unlock", pin),
  },
  voice: {
    getStatus: () => ipcRenderer.invoke("teyrin:voice:status"),
    synthesizeSpeech: (request: {
      readonly conversationId?: string;
      readonly localOnly?: boolean;
      readonly preferredEngine?: "auto" | "openai" | "system";
      readonly sensitivity?:
        "confidential" | "internal" | "public" | "restricted";
      readonly speechRate?: number;
      readonly text: string;
      readonly voice?: string;
    }) => {
      const { conversationId, ...speech } = request;
      return ipcRenderer.invoke(
        "teyrin:voice:synthesize",
        speech,
        conversationId,
      );
    },
    transcribeAudio: (request: {
      readonly audioBase64: string;
      readonly localOnly?: boolean;
      readonly mimeType?: string;
      readonly preferredEngine?:
        | "auto"
        | "gemini"
        | "local-linux"
        | "local-macos"
        | "local-windows"
        | "openai";
      readonly sensitivity?:
        "confidential" | "internal" | "public" | "restricted";
    }) => ipcRenderer.invoke("teyrin:voice:transcribe", request),
    updateConfig: (patch: {
      readonly autoSpeakReplies?: boolean;
      readonly handsFreeContinuous?: boolean;
      readonly silenceTimeoutMs?: number;
      readonly speechRate?: number;
      readonly sttEngine?:
        | "auto"
        | "gemini"
        | "local-linux"
        | "local-macos"
        | "local-windows"
        | "openai";
      readonly ttsEngine?: "auto" | "openai" | "system";
      readonly ttsVoice?: string;
    }) => ipcRenderer.invoke("teyrin:voice:update-config", patch),
  },
  proactive: {
    addStandingOrder: (input: {
      readonly category?:
        | "custom"
        | "follow_ups"
        | "marketing"
        | "operations"
        | "revenue"
        | "web_watch";
      readonly instruction: string;
      readonly title: string;
    }) => ipcRenderer.invoke("teyrin:proactive:add-standing-order", input),
    addWatchedUrl: (input: { readonly label: string; readonly url: string }) =>
      ipcRenderer.invoke("teyrin:proactive:add-watched-url", input),
    approveItem: (id: string) =>
      ipcRenderer.invoke("teyrin:proactive:approve-item", id),
    dismissItem: (id: string) =>
      ipcRenderer.invoke("teyrin:proactive:dismiss-item", id),
    getState: () => ipcRenderer.invoke("teyrin:proactive:get-state"),
    onChanged: (listener: (state: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:proactive:changed", handler);
      return () =>
        ipcRenderer.removeListener("teyrin:proactive:changed", handler);
    },
    removeStandingOrder: (id: string) =>
      ipcRenderer.invoke("teyrin:proactive:remove-standing-order", id),
    removeWatchedUrl: (id: string) =>
      ipcRenderer.invoke("teyrin:proactive:remove-watched-url", id),
    updateStandingOrder: (input: {
      readonly category?:
        | "custom"
        | "follow_ups"
        | "marketing"
        | "operations"
        | "revenue"
        | "web_watch";
      readonly enabled?: boolean;
      readonly id: string;
      readonly instruction?: string;
      readonly title?: string;
    }) => ipcRenderer.invoke("teyrin:proactive:update-standing-order", input),
    runNow: (options?: {
      readonly force?: boolean;
      readonly ignoreQuietHours?: boolean;
    }) => ipcRenderer.invoke("teyrin:proactive:run-now", options),
    setPaused: (paused: boolean) =>
      ipcRenderer.invoke("teyrin:proactive:set-paused", paused),
    snoozeItem: (id: string, minutes: number) =>
      ipcRenderer.invoke("teyrin:proactive:snooze-item", { id, minutes }),
    updateConfig: (patch: {
      readonly enabled?: boolean;
      readonly intervalMinutes?: number;
      readonly monitors?: {
        readonly calendar?: boolean;
        readonly email?: boolean;
        readonly github?: boolean;
      };
      readonly paused?: boolean;
      readonly quietHoursEnabled?: boolean;
      readonly quietHoursEnd?: string;
      readonly quietHoursStart?: string;
    }) => ipcRenderer.invoke("teyrin:proactive:update-config", patch),
  },
  collab: {
    createInvite: (input: {
      readonly expiresInHours: number;
      readonly projectId: string;
      readonly role: "editor" | "viewer";
    }) => ipcRenderer.invoke("teyrin:collab:create-invite", input),
    createOrUpdateShare: (input: {
      readonly projectId: string;
      readonly projectName: string;
      readonly shared: {
        readonly excluded: readonly string[];
        readonly included: readonly string[];
        readonly newItems: boolean;
      };
    }) => ipcRenderer.invoke("teyrin:collab:create-or-update-share", input),
    endShare: (projectId: string) =>
      ipcRenderer.invoke("teyrin:collab:end-share", projectId),
    getState: (projectId: string) =>
      ipcRenderer.invoke("teyrin:collab:get-state", projectId),
    listItems: (projectId: string) =>
      ipcRenderer.invoke("teyrin:collab:list-items", projectId),
    listShares: () => ipcRenderer.invoke("teyrin:collab:list-shares"),
    markRead: (projectId: string) =>
      ipcRenderer.invoke("teyrin:collab:mark-read", projectId),
    onChanged: (listener: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(value);
      ipcRenderer.on("teyrin:collab:changed", handler);
      return () => ipcRenderer.removeListener("teyrin:collab:changed", handler);
    },
    pauseLiveHost: (projectId: string, paused: boolean) =>
      ipcRenderer.invoke("teyrin:collab:pause-live-host", projectId, paused),
    postMessage: (projectId: string, text: string) =>
      ipcRenderer.invoke("teyrin:collab:post-message", projectId, text),
    revokeInvite: (projectId: string, inviteId: string) =>
      ipcRenderer.invoke("teyrin:collab:revoke-invite", projectId, inviteId),
  },
  cliSessions: {
    close: (input?: { readonly all?: boolean; readonly sessionKey?: string }) =>
      ipcRenderer.invoke("teyrin:cli-sessions:close", input),
    list: () => ipcRenderer.invoke("teyrin:cli-sessions:list"),
  },
  localResources: {
    prepareHeavyBuild: (input?: {
      readonly cooldownMs?: number;
      readonly force?: boolean;
      readonly forcePauseLima?: boolean;
      readonly kind?: "android_emulator" | "custom" | "gradle" | "xcode";
      readonly label?: string;
    }) =>
      ipcRenderer.invoke("teyrin:local-resources:prepare-heavy-build", input),
    setExternalStorageRoot: (externalRootPath: string | null) =>
      ipcRenderer.invoke("teyrin:local-resources:set-external-storage", {
        externalRootPath,
      }),
    status: () => ipcRenderer.invoke("teyrin:local-resources:status"),
  },
  privateDetails: {
    list: () => ipcRenderer.invoke("teyrin:private-details:list"),
    remove: (label: string) =>
      ipcRenderer.invoke("teyrin:private-details:remove", label),
    save: (detail: { readonly label: string; readonly value: string }) =>
      ipcRenderer.invoke("teyrin:private-details:save", detail),
  },
  computerControl: {
    getSettings: () =>
      ipcRenderer.invoke("teyrin:computer-control:get-settings"),
    setSettings: (settings: {
      readonly enabled: boolean;
      readonly autoApproveRoutine: boolean;
    }) => ipcRenderer.invoke("teyrin:computer-control:set-settings", settings),
    permissions: () =>
      ipcRenderer.invoke("teyrin:computer-control:permissions"),
    openPermissionSettings: (permission: "accessibility" | "screenRecording") =>
      ipcRenderer.invoke(
        "teyrin:computer-control:open-permission-settings",
        permission,
      ),
    state: () => ipcRenderer.invoke("teyrin:computer:state"),
    stop: () => ipcRenderer.invoke("teyrin:computer:stop"),
  },
  agents: {
    addMemory: (
      agentId: string,
      input: { readonly content: string; readonly projectId?: string },
    ) => ipcRenderer.invoke("teyrin:agents:memory:add", agentId, input),
    chiefOfStaffReview: (agentId?: string) =>
      ipcRenderer.invoke("teyrin:agents:chief-of-staff:review", agentId),
    getLatestBriefing: () =>
      ipcRenderer.invoke("teyrin:agents:chief-of-staff:latest"),
    approveProposal: (proposalId: string) =>
      ipcRenderer.invoke(
        "teyrin:agents:chief-of-staff:approve-proposal",
        proposalId,
      ),
    hideProposalResult: (proposalId: string) =>
      ipcRenderer.invoke(
        "teyrin:agents:chief-of-staff:hide-proposal-result",
        proposalId,
      ),
    dismissProposal: (proposalId: string) =>
      ipcRenderer.invoke(
        "teyrin:agents:chief-of-staff:dismiss-proposal",
        proposalId,
      ),
    create: (input: {
      readonly approvedTools?: readonly string[];
      readonly assignedProjectIds?: readonly string[];
      readonly budget?: {
        readonly maxCostUsdCentsPerDay?: number;
        readonly maxCostUsdCentsPerRun?: number;
        readonly maxRunsPerDay?: number;
      };
      readonly instructions?: string;
      readonly maxDelegationDepth?: number;
      readonly memoryScope?: "agent_private" | "project" | "user_private";
      readonly modelPreference?: {
        readonly modelId: string;
        readonly providerId: string;
      };
      readonly name: string;
      readonly nonGoals?: readonly string[];
      readonly permittedFolderIds?: readonly string[];
      readonly purpose?: string;
      readonly responsibilities?: readonly string[];
      readonly roleTemplate:
        | "business_analyst"
        | "chief_of_staff"
        | "custom"
        | "engineering_lead"
        | "marketing_manager"
        | "operations_admin"
        | "personal_assistant"
        | "qa_director"
        | "research_scientist"
        | "sales_outreach";
      readonly sharedProjectMemoryIds?: readonly string[];
      readonly triggers?: readonly {
        readonly cooldownMinutes: number;
        readonly enabled: boolean;
        readonly id: string;
        readonly kind:
          | "heartbeat_business"
          | "heartbeat_calendar"
          | "heartbeat_email"
          | "heartbeat_follow_ups"
          | "heartbeat_github"
          | "heartbeat_web"
          | "manual"
          | "schedule";
        readonly lastTriggeredAt?: string;
        readonly scheduleId?: string;
      }[];
    }) => ipcRenderer.invoke("teyrin:agents:create", input),
    delegate: (input: {
      readonly approvedByOwner: boolean;
      readonly objective: string;
      readonly parentAgentId: string;
      readonly targetAgentId: string;
    }) => ipcRenderer.invoke("teyrin:agents:delegate", input),
    delete: (agentId: string) =>
      ipcRenderer.invoke("teyrin:agents:delete", agentId),
    deleteMemory: (agentId: string, memoryId: string) =>
      ipcRenderer.invoke("teyrin:agents:memory:delete", agentId, memoryId),
    list: () => ipcRenderer.invoke("teyrin:agents:list"),
    listActivity: (agentId?: string) =>
      ipcRenderer.invoke("teyrin:agents:activity:list", agentId),
    listMemories: (agentId: string) =>
      ipcRenderer.invoke("teyrin:agents:memory:list", agentId),
    pause: (agentId: string) =>
      ipcRenderer.invoke("teyrin:agents:pause", agentId),
    pauseAll: () => ipcRenderer.invoke("teyrin:agents:pause-all"),
    resume: (agentId: string) =>
      ipcRenderer.invoke("teyrin:agents:resume", agentId),
    revokePermissions: (agentId: string) =>
      ipcRenderer.invoke("teyrin:agents:revoke-permissions", agentId),
    run: (agentId: string, objective: string) =>
      ipcRenderer.invoke("teyrin:agents:run", agentId, objective),
    templates: () => ipcRenderer.invoke("teyrin:agents:templates"),
    update: (
      agentId: string,
      patch: {
        readonly approvedTools?: readonly string[];
        readonly assignedProjectIds?: readonly string[];
        readonly budget?: {
          readonly maxCostUsdCentsPerDay?: number;
          readonly maxCostUsdCentsPerRun?: number;
          readonly maxRunsPerDay?: number;
        };
        readonly instructions?: string;
        readonly maxDelegationDepth?: number;
        readonly memoryScope?: "agent_private" | "project" | "user_private";
        readonly modelPreference?: {
          readonly modelId: string;
          readonly providerId: string;
        };
        readonly name?: string;
        readonly nonGoals?: readonly string[];
        readonly permittedFolderIds?: readonly string[];
        readonly purpose?: string;
        readonly responsibilities?: readonly string[];
        readonly roleTemplate?:
          | "business_analyst"
          | "chief_of_staff"
          | "custom"
          | "engineering_lead"
          | "marketing_manager"
          | "operations_admin"
          | "personal_assistant"
          | "qa_director"
          | "research_scientist"
          | "sales_outreach";
        readonly sharedProjectMemoryIds?: readonly string[];
        readonly status?: "active" | "paused";
        readonly triggers?: readonly {
          readonly cooldownMinutes: number;
          readonly enabled: boolean;
          readonly id: string;
          readonly kind:
            | "heartbeat_business"
            | "heartbeat_calendar"
            | "heartbeat_email"
            | "heartbeat_follow_ups"
            | "heartbeat_github"
            | "heartbeat_web"
            | "manual"
            | "schedule";
          readonly lastTriggeredAt?: string;
          readonly scheduleId?: string;
        }[];
      },
    ) => ipcRenderer.invoke("teyrin:agents:update", agentId, patch),
  },
});
