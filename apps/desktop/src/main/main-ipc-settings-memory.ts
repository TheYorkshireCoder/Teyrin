import { app, dialog, safeStorage, shell } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import type {
  CollabInviteInputV1,
  CollabSharedItemsV1,
} from "./collab-host.js";
import { configureTailscaleServe } from "./companion-tailscale.js";
import { normaliseSafeExternalUrl } from "./context-menu.js";
import { createCardPhotoStoreV1, useCardPhotosV1 } from "./card-photos.js";
import { createMapTileStoreV1, parseMapTileRequestV1 } from "./map-tiles.js";
import {
  placesServiceAddressV1,
  usePlacesServiceV1,
} from "./places-service.js";
import type { ProactiveHeartbeatConfigPatchV1 } from "./proactive-heartbeat.js";
import { verifyDeliverableIndependentlyV1 } from "./independent-verifier.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  CREDENTIALLED_PROVIDER_IDS,
  canonicalizeGenericProviderConfiguration,
} from "./provider-profiles.js";
import type { SkillSaveInputV1 } from "./skills-studio.js";
import type { MainIpcContext } from "./main-context.js";
import {
  assertProjectMutation,
  assertWorkspaceMutation,
  isGenericProviderConfiguration,
  requireIdentifier,
  requireRecord,
  requireText,
} from "./main-ipc-validation.js";
import {
  MAC_PERMISSION_SETTINGS_URLS,
  askMacToListTeyrin,
  readComputerPermissions,
} from "./computer-permissions.js";

export function registerCollabIpc(ctx: MainIpcContext): void {
  const { requireCollabHost, secureHandle } = ctx;
  const collabString = (value: unknown, label: string): string => {
    if (typeof value !== "string" || value.length === 0 || value.length > 256) {
      throw new TypeError(`${label} is invalid.`);
    }
    return value;
  };
  const collabBoolean = (value: unknown, label: string): boolean => {
    if (typeof value !== "boolean") {
      throw new TypeError(`${label} must be a boolean.`);
    }
    return value;
  };
  secureHandle(
    "teyrin:collab:create-or-update-share",
    "workspace.configure",
    (input: unknown) => {
      const { projectId, projectName, shared } = requireRecord(input);
      return requireCollabHost().createOrUpdateShare({
        hostingMode: "pc_live",
        projectId: collabString(projectId, "projectId"),
        projectName: collabString(projectName, "projectName"),
        ...(shared === undefined
          ? {}
          : { shared: shared as CollabSharedItemsV1 }),
      });
    },
  );
  secureHandle("teyrin:collab:list-shares", "workspace.read", () =>
    requireCollabHost().listShares(),
  );
  secureHandle(
    "teyrin:collab:get-state",
    "workspace.read",
    (projectId: unknown) =>
      requireCollabHost().getState(collabString(projectId, "projectId")),
  );
  secureHandle(
    "teyrin:collab:create-invite",
    "workspace.configure",
    (input: unknown) =>
      requireCollabHost().createInvite(
        requireRecord(input) as unknown as CollabInviteInputV1,
      ),
  );
  secureHandle(
    "teyrin:collab:revoke-invite",
    "workspace.configure",
    (projectId: unknown, inviteId: unknown) =>
      requireCollabHost().revokeInvite(
        collabString(projectId, "projectId"),
        collabString(inviteId, "inviteId"),
      ),
  );
  secureHandle(
    "teyrin:collab:pause-live-host",
    "workspace.configure",
    (projectId: unknown, paused: unknown) =>
      requireCollabHost().pauseLiveHost(
        collabString(projectId, "projectId"),
        collabBoolean(paused, "paused"),
      ),
  );
  secureHandle(
    "teyrin:collab:list-items",
    "workspace.read",
    (projectId: unknown) =>
      requireCollabHost().listItems(collabString(projectId, "projectId")),
  );
  secureHandle(
    "teyrin:collab:post-message",
    "workspace.configure",
    (projectId: unknown, text: unknown) =>
      requireCollabHost().postOwnerMessage(
        collabString(projectId, "projectId"),
        requireText(text, "message"),
      ),
  );
  secureHandle(
    "teyrin:collab:mark-read",
    "workspace.configure",
    (projectId: unknown) =>
      requireCollabHost().markMessagesRead(
        collabString(projectId, "projectId"),
      ),
  );
  secureHandle(
    "teyrin:collab:end-share",
    "workspace.configure",
    (projectId: unknown) =>
      requireCollabHost().endShare(collabString(projectId, "projectId")),
  );
}

export function registerSettingsAndMemoryIpc(ctx: MainIpcContext): void {
  const {
    applyPrimaryWindowTitleBarTheme,
    createCompanionPairingSession,
    enqueueProjectSwitch,
    enqueueWorkspaceSwitch,
    getCompanionServer,
    getCompanionStatusView,
    getFounderRuntime,
    getPrimaryWindow,
    getWorkspaceRuntime,
    openSecureKeyEntry,
    requireCompanionAuthStore,
    requireFounderRuntime,
    requireNativeConfirmation,
    requireProactiveHeartbeat,
    requireQuickCaptureManager,
    requireSkillsStudio,
    requireWorkspaceRuntime,
    secureHandle,
    secureHandleQuickCapture,
    syncCompanionLifecycle,
  } = ctx;

  secureHandle(
    "teyrin:shell:open-external",
    "workspace.read",
    async (url: unknown) => {
      if (typeof url !== "string") {
        throw new TypeError("External URL must be a valid HTTPS link.");
      }
      const safeUrl = normaliseSafeExternalUrl(url);
      if (!safeUrl) {
        throw new TypeError(
          "Only public HTTPS links without credentials or custom ports can be opened.",
        );
      }
      await shell.openExternal(safeUrl);
      return { opened: true } as const;
    },
  );
  usePlacesServiceV1(placesServiceAddressV1(process.env));
  const mapTiles = createMapTileStoreV1({
    directory: join(app.getPath("userData"), "map-tiles"),
  });
  const cardPhotos = createCardPhotoStoreV1({
    directory: join(app.getPath("userData"), "card-photos"),
    encryption: safeStorage,
  });
  useCardPhotosV1(cardPhotos);
  secureHandle("teyrin:cards:photo", "workspace.read", (url: unknown) =>
    cardPhotos.photo(url),
  );
  secureHandle("teyrin:map:tile", "workspace.read", (value: unknown) => {
    const request = parseMapTileRequestV1(value);
    return request ? mapTiles.picture(request) : null;
  });
  secureHandle("teyrin:map:shapes", "workspace.read", (value: unknown) => {
    const request = parseMapTileRequestV1(value);
    return request ? mapTiles.shapes(request) : null;
  });
  secureHandle("teyrin:workspace:get-catalogue", "workspace.read", () =>
    requireWorkspaceRuntime().safeCatalogue(),
  );
  secureHandle("teyrin:project:get-catalogue", "workspace.read", () =>
    requireWorkspaceRuntime().projectCatalogue(),
  );
  secureHandle(
    "teyrin:project:create",
    "workspace.configure",
    async (input: unknown) => {
      assertProjectMutation(input);
      const result = await enqueueProjectSwitch(() =>
        requireWorkspaceRuntime().createProject(input),
      );
      getCompanionServer()?.publishConversationsChanged();
      return result;
    },
  );
  secureHandle(
    "teyrin:project:create-from-folder",
    "workspace.configure",
    async (input: unknown) => {
      assertProjectMutation(input);
      const selection = await dialog.showOpenDialog({
        buttonLabel: "Make project",
        properties: ["openDirectory", "createDirectory"],
        title: "Choose a folder Teyrin can read and edit",
      });
      const folder = selection.canceled ? undefined : selection.filePaths[0];
      if (!folder) return undefined;
      const name = (basename(folder) || "New project").slice(0, 80);
      const result = await enqueueProjectSwitch(() =>
        requireWorkspaceRuntime().createProject({
          expectedRevision: input.expectedRevision,
          idempotencyKey: input.idempotencyKey,
          name,
        }),
      );
      await requireFounderRuntime().openCodeFolder(folder);
      getCompanionServer()?.publishConversationsChanged();
      return result;
    },
  );
  secureHandle(
    "teyrin:project:select",
    "workspace.configure",
    (input: unknown) => {
      assertProjectMutation(input);
      return enqueueProjectSwitch(() =>
        requireWorkspaceRuntime().selectProject(input),
      );
    },
  );
  secureHandle(
    "teyrin:project:select-root",
    "workspace.configure",
    (input: unknown) => {
      assertProjectMutation(input);
      return enqueueProjectSwitch(() =>
        requireWorkspaceRuntime().selectProjectRoot(input),
      );
    },
  );
  secureHandle(
    "teyrin:project:rename",
    "workspace.configure",
    (input: unknown) => {
      assertProjectMutation(input);
      const result = requireWorkspaceRuntime().renameProject(input);
      getCompanionServer()?.publishConversationsChanged();
      return result;
    },
  );
  secureHandle(
    "teyrin:project:move",
    "workspace.configure",
    (input: unknown) => {
      assertProjectMutation(input);
      const result = requireWorkspaceRuntime().moveProject(input);
      getCompanionServer()?.publishConversationsChanged();
      return result;
    },
  );
  secureHandle(
    "teyrin:project:archive",
    "workspace.configure",
    async (input: unknown) => {
      assertProjectMutation(input);
      await requireNativeConfirmation(
        "Archive project",
        "Archive this project? Its project-bound chats and files remain encrypted and can be restored.",
      );
      const result = requireWorkspaceRuntime().archiveProject(input);
      getCompanionServer()?.publishConversationsChanged();
      return result;
    },
  );
  secureHandle(
    "teyrin:project:restore",
    "workspace.configure",
    (input: unknown) => {
      assertProjectMutation(input);
      const result = requireWorkspaceRuntime().restoreProject(input);
      getCompanionServer()?.publishConversationsChanged();
      return result;
    },
  );
  secureHandle(
    "teyrin:workspace:create",
    "workspace.configure",
    (input: unknown) => {
      assertWorkspaceMutation(input);
      return requireWorkspaceRuntime().create(input);
    },
  );
  secureHandle(
    "teyrin:decisions:list",
    "memory.read",
    (projectId?: unknown) => {
      const resolvedProjectId =
        projectId === undefined || projectId === null
          ? undefined
          : requireIdentifier(projectId, "projectId");
      return requireFounderRuntime().listProjectDecisions(resolvedProjectId);
    },
  );
  secureHandle("teyrin:decisions:save", "memory.write", (input: unknown) => {
    const record = requireRecord(input);
    const allowed = new Set([
      "decision",
      "id",
      "projectId",
      "rationale",
      "sourceConversationId",
      "status",
      "title",
    ]);
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        throw new TypeError(`Project decision must not contain ${key}.`);
      }
    }
    const projectId =
      record["projectId"] !== undefined
        ? requireIdentifier(record["projectId"], "projectId")
        : (getWorkspaceRuntime()?.activeProjectId() ?? "workspace_root");
    return requireFounderRuntime().saveProjectDecision({
      decision: requireText(record["decision"], "decision"),
      ...(record["id"] !== undefined
        ? { id: requireIdentifier(record["id"], "decision id") }
        : {}),
      projectId,
      rationale:
        typeof record["rationale"] === "string" ? record["rationale"] : "",
      ...(record["sourceConversationId"] !== undefined
        ? {
            sourceConversationId: requireIdentifier(
              record["sourceConversationId"],
              "sourceConversationId",
            ),
          }
        : {}),
      ...(record["status"] === "active" || record["status"] === "superseded"
        ? { status: record["status"] }
        : {}),
      title: requireText(record["title"], "title"),
    });
  });
  secureHandle("teyrin:decisions:update", "memory.write", (input: unknown) => {
    const record = requireRecord(input);
    const allowed = new Set([
      "decision",
      "decisionId",
      "rationale",
      "status",
      "summary",
      "title",
    ]);
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        throw new TypeError(`Project decision update must not contain ${key}.`);
      }
    }
    const decisionId = requireIdentifier(record["decisionId"], "decisionId");
    const status =
      record["status"] === "active" || record["status"] === "superseded"
        ? record["status"]
        : undefined;
    if (record["status"] !== undefined && status === undefined) {
      throw new TypeError("Project decision status is invalid.");
    }
    return requireFounderRuntime().updateProjectDecision({
      decisionId,
      ...(record["title"] !== undefined
        ? { title: requireText(record["title"], "title") }
        : {}),
      ...(record["summary"] !== undefined
        ? { summary: requireText(record["summary"], "summary") }
        : {}),
      ...(record["decision"] !== undefined
        ? { decision: requireText(record["decision"], "decision") }
        : {}),
      ...(record["rationale"] !== undefined
        ? {
            rationale:
              typeof record["rationale"] === "string"
                ? record["rationale"]
                : "",
          }
        : {}),
      ...(status !== undefined ? { status } : {}),
    });
  });
  secureHandle("teyrin:decisions:delete", "memory.write", (input: unknown) => {
    const id =
      typeof input === "string"
        ? requireIdentifier(input, "decision id")
        : requireIdentifier(requireRecord(input)["id"], "decision id");
    return requireFounderRuntime().deleteProjectDecision(id);
  });
  secureHandle(
    "teyrin:workspace:select",
    "workspace.configure",
    (input: unknown) => {
      assertWorkspaceMutation(input);
      return enqueueWorkspaceSwitch(input);
    },
  );
  secureHandle(
    "teyrin:workspace:rename",
    "workspace.configure",
    (input: unknown) => {
      assertWorkspaceMutation(input);
      return requireWorkspaceRuntime().rename(input);
    },
  );
  secureHandle(
    "teyrin:workspace:archive",
    "workspace.configure",
    async (input: unknown) => {
      assertWorkspaceMutation(input);
      await requireNativeConfirmation(
        "Archive workspace",
        "Archive this workspace? Its scoped chats, sources and memory remain encrypted and can be restored.",
      );
      return requireWorkspaceRuntime().archive(input);
    },
  );
  secureHandle(
    "teyrin:workspace:restore",
    "workspace.configure",
    (input: unknown) => {
      assertWorkspaceMutation(input);
      return requireWorkspaceRuntime().restore(input);
    },
  );
  secureHandle("teyrin:memory:get-state", "memory.read", () =>
    requireFounderRuntime().getMemoryState(),
  );
  secureHandle("teyrin:memory:get-global-instructions", "memory.read", () =>
    requireFounderRuntime().getGlobalInstructions(),
  );
  secureHandle(
    "teyrin:memory:set-global-instructions",
    "memory.write",
    (instructions: unknown) =>
      requireFounderRuntime().setGlobalInstructions(instructions),
  );
  secureHandle(
    "teyrin:memory:set-automatic-preference",
    "memory.write",
    (preference: unknown) =>
      requireFounderRuntime().setAutomaticMemoryPreference(preference),
  );
  secureHandle(
    "teyrin:memory:remember",
    "memory.write",
    async (input: unknown) => requireFounderRuntime().remember(input),
  );
  secureHandle(
    "teyrin:memory:forget",
    "memory.write",
    async (recordId: unknown) => requireFounderRuntime().forget(recordId),
  );
  secureHandle(
    "teyrin:memory:edit",
    "memory.write",
    (inputOrRecordId: unknown, text?: unknown) =>
      requireFounderRuntime().editMemory(inputOrRecordId, text),
  );
  secureHandle("teyrin:memory:set-pinned", "memory.write", (input: unknown) =>
    requireFounderRuntime().setMemoryPinned(input),
  );
  secureHandle(
    "teyrin:memory:resolve-conflict",
    "memory.write",
    (input: unknown) => requireFounderRuntime().resolveMemoryConflict(input),
  );
  secureHandle(
    "teyrin:memory:set-cross-project-recall",
    "memory.write",
    (enabled: unknown) =>
      requireFounderRuntime().setCrossProjectRecall(enabled),
  );
  secureHandle("teyrin:memory:export-markdown", "memory.read", () =>
    requireFounderRuntime().exportMemoryMarkdown(),
  );
  secureHandle(
    "teyrin:memory:export-portable-bundle",
    "memory.read",
    async () => {
      const SECRET_EXPORT_RE =
        /(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{25,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})/gu;
      let redactedCount = 0;
      const redactText = (value: string): string =>
        value.replace(SECRET_EXPORT_RE, () => {
          redactedCount += 1;
          return "[REDACTED_SECRET]";
        });
      const runtime = requireFounderRuntime();
      const rawMemories = runtime.exportMemoryMarkdown();
      const memories = {
        count: rawMemories.count,
        markdown: redactText(rawMemories.markdown),
      };
      const allSkills = await requireSkillsStudio().list();
      const playbooks = allSkills
        .filter((s) => s.source === "custom" || s.customized === true)
        .map((s) => ({
          body: redactText(s.body),
          category: s.category,
          description: redactText(s.description),
          mode: s.mode,
          name: s.name,
          slashCommand: s.slashCommand,
          source: s.source,
          title: redactText(s.title),
        }));
      const followUps = runtime
        .getFollowUpLedgerService()
        .list()
        .map((entry) => ({
          ...entry,
          capturedPhrases: entry.capturedPhrases.map(redactText),
          contactName: redactText(entry.contactName),
          ...(entry.notes ? { notes: redactText(entry.notes) } : {}),
          ...(entry.organisation
            ? { organisation: redactText(entry.organisation) }
            : {}),
          topic: redactText(entry.topic),
        }));
      const standingOrders = (
        requireProactiveHeartbeat().getState().config.monitors.standingOrders ??
        []
      ).map((order) => ({
        ...order,
        instruction: redactText(order.instruction),
        title: redactText(order.title),
      }));
      return {
        exportedAt: new Date().toISOString(),
        followUps,
        memories,
        playbooks,
        privacyNotice:
          "Plaintext export containing your memories, playbooks, follow-ups, and standing rules. Review before sharing; any detected credential patterns were automatically redacted.",
        redactedCount,
        schemaVersion: "teyrin.portable-bundle.v1" as const,
        standingOrders,
      };
    },
  );
  secureHandle(
    "teyrin:memory:import-markdown",
    "memory.write",
    (input: unknown) => requireFounderRuntime().importMemoryMarkdown(input),
  );
  secureHandle(
    "teyrin:memory:preview-external-import",
    "memory.read",
    (input: unknown) =>
      requireFounderRuntime().previewExternalMemoryImport(input),
  );
  secureHandle(
    "teyrin:memory:commit-external-import",
    "memory.write",
    (input: unknown) =>
      requireFounderRuntime().commitExternalMemoryImport(input),
  );
  secureHandle(
    "teyrin:memory:confirm",
    "memory.write",
    async (recordId: unknown) =>
      requireFounderRuntime().confirmMemory(recordId),
  );
  secureHandle(
    "teyrin:memory:dismiss",
    "memory.write",
    async (recordId: unknown) =>
      requireFounderRuntime().dismissMemory(recordId),
  );
  secureHandle("teyrin:memory:why-used", "memory.read", (recordId: unknown) =>
    requireFounderRuntime().whyUsed(recordId),
  );
  secureHandle("teyrin:memory:undo", "memory.write", (input: unknown) => {
    const result = requireFounderRuntime().undoMemory(input);
    return result;
  });
  secureHandle(
    "teyrin:memory:respond-pending",
    "memory.write",
    (input: unknown) => requireFounderRuntime().respondPendingMemory(input),
  );
  secureHandle("teyrin:memory:list-pending", "memory.read", () =>
    requireFounderRuntime().listPendingSensitiveMemories(),
  );
  secureHandle(
    "teyrin:memory:respond-cross-project-prompt",
    "memory.write",
    (input: unknown) =>
      requireFounderRuntime().respondCrossProjectRecallPrompt(input),
  );
  secureHandle("teyrin:provider:get-state", "provider.configure", () =>
    requireFounderRuntime().getProviderState(),
  );
  secureHandle(
    "teyrin:computer-control:get-settings",
    "preferences.write",
    () => requireFounderRuntime().getComputerControlSettings(),
  );
  secureHandle("teyrin:computer-control:permissions", "preferences.write", () =>
    readComputerPermissions(),
  );
  secureHandle(
    "teyrin:computer-control:open-permission-settings",
    "preferences.write",
    async (permission: unknown) => {
      // Owner-clicked only. macOS lists this exact copy of Teyrin (its own
      // prompt), then the fixed System Settings pane opens; granting stays
      // with the owner.
      if (process.platform !== "darwin") return;
      if (permission !== "accessibility" && permission !== "screenRecording") {
        throw new TypeError("Permission is invalid.");
      }
      await askMacToListTeyrin(permission);
      await shell.openExternal(MAC_PERMISSION_SETTINGS_URLS[permission]);
    },
  );
  secureHandle(
    "teyrin:computer-control:set-settings",
    "preferences.write",
    (settings: unknown) =>
      requireFounderRuntime().setComputerControlSettings(settings),
  );
  secureHandle("teyrin:private-details:list", "preferences.write", () =>
    requireFounderRuntime().getPrivateDetails(),
  );
  secureHandle(
    "teyrin:private-details:save",
    "preferences.write",
    (detail: unknown) => requireFounderRuntime().savePrivateDetail(detail),
  );
  secureHandle(
    "teyrin:private-details:remove",
    "preferences.write",
    (label: unknown) => requireFounderRuntime().removePrivateDetail(label),
  );
  secureHandle("teyrin:appearance:get", "preferences.write", () =>
    requireFounderRuntime().getAppearanceState(),
  );
  secureHandle(
    "teyrin:appearance:set",
    "preferences.write",
    (preference: unknown) => {
      const updated =
        requireFounderRuntime().setAppearancePreference(preference);
      applyPrimaryWindowTitleBarTheme({ preference: updated.preference });
      return updated;
    },
  );
  secureHandle("teyrin:window:zoom", "preferences.write", (action: unknown) => {
    if (action !== "in" && action !== "out" && action !== "reset") {
      throw new TypeError(
        'Window zoom action must be "in", "out", or "reset".',
      );
    }
    const primaryWindow = getPrimaryWindow();
    if (
      !primaryWindow ||
      primaryWindow.isDestroyed() ||
      primaryWindow.webContents.isDestroyed()
    ) {
      return { zoomLevel: 0 };
    }
    const current = primaryWindow.webContents.getZoomLevel();
    const next =
      action === "reset"
        ? 0
        : Math.max(-4, Math.min(4, current + (action === "in" ? 0.5 : -0.5)));
    primaryWindow.webContents.setZoomLevel(next);
    return { zoomLevel: next };
  });
  secureHandle("teyrin:window:reload", "preferences.write", () => {
    const primaryWindow = getPrimaryWindow();
    if (
      primaryWindow &&
      !primaryWindow.isDestroyed() &&
      !primaryWindow.webContents.isDestroyed()
    ) {
      primaryWindow.webContents.reload();
    }
  });
  secureHandle("teyrin:chat-limits:get", "preferences.write", () =>
    requireFounderRuntime().getChatLimitsState(),
  );
  secureHandle(
    "teyrin:chat-limits:set",
    "preferences.write",
    (limits: unknown) =>
      requireFounderRuntime().setChatLimitsPreference(limits),
  );
  secureHandle("teyrin:routes:get", "preferences.write", () =>
    requireFounderRuntime().getRouteTableState(),
  );
  secureHandle("teyrin:routes:set", "preferences.write", (table: unknown) =>
    requireFounderRuntime().setRouteTable(table),
  );
  secureHandle("teyrin:orchestrate:routes:get", "preferences.write", () =>
    requireFounderRuntime().getOrchestrationRoutesState(),
  );
  secureHandle(
    "teyrin:orchestrate:routes:set",
    "preferences.write",
    (routes: unknown) =>
      requireFounderRuntime().setOrchestrationRoutes(requireRecord(routes)),
  );
  secureHandle(
    "teyrin:orchestrate:concurrency:set",
    "preferences.write",
    (input: unknown) =>
      requireFounderRuntime().setOrchestrationConcurrency(input),
  );
  secureHandle(
    "teyrin:orchestrate:unknown-price:set",
    "preferences.write",
    (enabled: unknown) =>
      requireFounderRuntime().setUnknownPricedOrchestration(enabled),
  );
  secureHandle(
    "teyrin:orchestrate:unknown-price-providers:set",
    "preferences.write",
    (providerIds: unknown) =>
      requireFounderRuntime().setUnknownPricedOrchestrationProviders(
        providerIds,
      ),
  );
  secureHandle("teyrin:usage:summary", "preferences.write", () =>
    requireFounderRuntime().usageSummary(),
  );
  secureHandle("teyrin:usage:monthly-alert:get", "preferences.write", () =>
    requireFounderRuntime().getMonthlySpendAlert(),
  );
  secureHandle(
    "teyrin:usage:monthly-alert:set",
    "preferences.write",
    (input: unknown) => requireFounderRuntime().setMonthlySpendAlert(input),
  );
  secureHandle("teyrin:usage:rolling-caps:get", "preferences.write", () =>
    requireFounderRuntime().getRollingSpendCaps(),
  );
  secureHandle(
    "teyrin:usage:rolling-caps:set",
    "preferences.write",
    (input: unknown) => requireFounderRuntime().setRollingSpendCaps(input),
  );
  secureHandle("teyrin:companion:get-status", "workspace.read", () =>
    getCompanionStatusView(),
  );
  secureHandle(
    "teyrin:companion:set-config",
    "preferences.write",
    async (input: unknown) => {
      const runtime = requireFounderRuntime();
      const current = runtime.getCompanionConfig();
      const record = requireRecord(input);
      const next = runtime.setCompanionConfig({
        enabled:
          typeof record["enabled"] === "boolean"
            ? record["enabled"]
            : current.enabled,
        keepAwake:
          typeof record["keepAwake"] === "boolean"
            ? record["keepAwake"]
            : current.keepAwake,
        linkEnabled:
          typeof record["linkEnabled"] === "boolean"
            ? record["linkEnabled"]
            : current.linkEnabled,
        port:
          typeof record["port"] === "number" &&
          Number.isSafeInteger(record["port"])
            ? record["port"]
            : current.port,
        runInTray:
          typeof record["runInTray"] === "boolean"
            ? record["runInTray"]
            : current.runInTray,
        startWithWindows:
          typeof record["startWithWindows"] === "boolean"
            ? record["startWithWindows"]
            : current.startWithWindows,
      });
      await syncCompanionLifecycle(next);
      return getCompanionStatusView();
    },
  );
  secureHandle(
    "teyrin:companion:create-pairing",
    "preferences.write",
    async (raw: unknown) => {
      if (raw === "link") {
        return createCompanionPairingSession({ asLink: true });
      }
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const record = raw as Record<string, unknown>;
        return createCompanionPairingSession({
          asLink: record["purpose"] === "link",
          includeCloudHandoff: record["includeCloudHandoff"] === true,
        });
      }
      return createCompanionPairingSession(false);
    },
  );
  secureHandle(
    "teyrin:companion:revoke-device",
    "preferences.write",
    async (deviceId: unknown) => {
      const id = requireIdentifier(deviceId, "deviceId");
      const store = await requireCompanionAuthStore();
      const revoked = await store.revokeDevice(id);
      if (revoked) {
        getCompanionServer()?.disconnectDevice(id);
      }
      return getCompanionStatusView();
    },
  );
  secureHandle(
    "teyrin:companion:configure-tailscale",
    "preferences.write",
    async () => {
      const config = requireFounderRuntime().getCompanionConfig();
      const result = await configureTailscaleServe(config.port);
      const status = await getCompanionStatusView();
      return { ...result, status };
    },
  );
  secureHandle("teyrin:tools:always-allowed", "preferences.write", () =>
    requireFounderRuntime().getAlwaysAllowedTools(),
  );
  secureHandle(
    "teyrin:tools:ask-again",
    "preferences.write",
    (toolName: unknown) =>
      requireFounderRuntime().revokeAlwaysAllowedTool(toolName),
  );
  secureHandle(
    "teyrin:tools:set-preset",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      return requireFounderRuntime().setAutonomyPreset(
        record["presetId"],
        record["enabled"],
      );
    },
  );
  secureHandle("teyrin:tools:reset-all", "preferences.write", () =>
    requireFounderRuntime().resetAllAlwaysAllowedTools(),
  );
  secureHandle("teyrin:tools:migration-notice", "preferences.write", () =>
    requireFounderRuntime().getToolApprovalMigrationNotice(),
  );
  secureHandle(
    "teyrin:tools:dismiss-migration-notice",
    "preferences.write",
    () => requireFounderRuntime().dismissToolApprovalMigrationNotice(),
  );
  secureHandle(
    "teyrin:safety:subscription-guardrail:get",
    "preferences.write",
    async () => {
      const runtime = requireFounderRuntime();
      return {
        ...runtime.getSubscriptionCliGuardrail(),
        automationsBlockedBy: await runtime.automationsBlockedBy(),
      };
    },
  );
  secureHandle(
    "teyrin:safety:subscription-guardrail:set",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      return requireFounderRuntime().setSubscriptionCliGuardrail(
        record["blockUnattended"],
      );
    },
  );
  secureHandle(
    "teyrin:safety:bypass-permissions:get",
    "preferences.write",
    () => requireFounderRuntime().getBypassPermissions(),
  );
  secureHandle(
    "teyrin:safety:bypass-permissions:set",
    "preferences.write",
    async (input: unknown) => {
      const record = requireRecord(input);
      const enabled = record["enabled"];
      if (typeof enabled !== "boolean") {
        throw new TypeError("Bypass permissions toggle must be a boolean.");
      }
      if (enabled) {
        await requireNativeConfirmation(
          "Enable Bypass Permissions mode",
          "Let Teyrin run coding commands, file edits, Git actions, browser, and routine tools automatically without asking each time? Your API keys stay protected, and purchases or deleting personal account data will still ask. You can turn this off anytime in one click.",
        );
      }
      const updated = requireFounderRuntime().setBypassPermissions(enabled);
      getCompanionServer()?.publishBypassPermissionsChanged(updated.enabled);
      return updated;
    },
  );
  secureHandle(
    "teyrin:project-settings:get",
    "workspace.read",
    (projectId: unknown) =>
      requireFounderRuntime().getProjectSettings(projectId),
  );
  secureHandle(
    "teyrin:project-settings:save",
    "workspace.configure",
    (input: unknown) => {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new TypeError("Project settings payload is invalid.");
      }
      const record = input as Record<string, unknown>;
      return requireFounderRuntime().saveProjectSettings(
        record["projectId"],
        record["patch"],
      );
    },
  );
  secureHandle(
    "teyrin:project-settings:pick-folder",
    "workspace.configure",
    async (projectId: unknown) => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory"],
        title: "Link local folder to project",
      });
      if (result.canceled || !result.filePaths[0]) return null;
      return requireFounderRuntime().addProjectLinkedFolder(
        projectId,
        result.filePaths[0],
      );
    },
  );
  secureHandle(
    "teyrin:project-settings:pick-file",
    "workspace.configure",
    async (projectId: unknown) => {
      const result = await dialog.showOpenDialog({
        properties: ["openFile"],
        title: "Link local file to project",
      });
      if (result.canceled || !result.filePaths[0]) return null;
      return requireFounderRuntime().addProjectLinkedFile(
        projectId,
        result.filePaths[0],
      );
    },
  );
  secureHandle(
    "teyrin:project-settings:remove-link",
    "workspace.configure",
    (input: unknown) => {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new TypeError("Remove project link payload is invalid.");
      }
      const record = input as Record<string, unknown>;
      return requireFounderRuntime().removeProjectLink(
        record["projectId"],
        record["kind"],
        record["linkId"],
      );
    },
  );
  // Backup passphrases are typed in the isolated key-entry window. A
  // successful inspect leaves a short-lived, single-use restore ticket bound
  // to that exact archive, so restoring does not ask for the passphrase again
  // and the renderer never holds it.
  const restoreTickets = new Map<
    string,
    {
      readonly archive:
        | { readonly kind: "bytes"; readonly digest: string }
        | { readonly kind: "path"; readonly path: string };
      readonly expiresAt: number;
      readonly passphrase: string;
    }
  >();
  const RESTORE_TICKET_TTL_MS = 10 * 60 * 1000;
  const pruneRestoreTickets = () => {
    const now = Date.now();
    for (const [ticket, entry] of restoreTickets) {
      if (entry.expiresAt <= now) restoreTickets.delete(ticket);
    }
  };
  const digestArchive = (rawBase64: string) =>
    createHash("sha256").update(rawBase64).digest("hex");
  const withArchiveFile = <T>(
    rawBase64: unknown,
    run: (targetPath: string) => T,
  ): T => {
    if (typeof rawBase64 !== "string" || rawBase64.length === 0) {
      throw new TypeError("Backup file is missing.");
    }
    const tempDir = mkdtempSync(join(tmpdir(), "teyrin-backup-"));
    try {
      const targetPath = join(tempDir, "archive.teyrin-backup");
      writeFileSync(targetPath, Buffer.from(rawBase64, "base64"));
      return run(targetPath);
    } finally {
      try {
        rmSync(tempDir, { force: true, recursive: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
  const assertBackupRecord = (input: unknown, allowed: readonly string[]) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("Backup request is invalid.");
    }
    const record = input as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!allowed.includes(key)) {
        throw new TypeError(
          key === "passphrase"
            ? "Enter backup passphrases in Teyrin's secure key window."
            : "Backup request has unexpected keys.",
        );
      }
    }
    return record;
  };
  secureHandle(
    "teyrin:vault-backup:export",
    "workspace.configure",
    (input: unknown) => {
      assertBackupRecord(input ?? {}, []);
      return openSecureKeyEntry(
        {
          confirmValue: true,
          confirmation:
            "Encrypt a backup of your Teyrin vault with the passphrase you entered? You choose where to save it next. Keep the passphrase safe: the backup cannot be restored without it.",
          fieldLabel: "Backup passphrase",
          heading: "Choose a backup passphrase",
          label: "Backup passphrase",
          secretKind: "password",
          target: "backup_passphrase",
        },
        async (rawPassphrase) => {
          const passphrase = rawPassphrase.trim();
          if (passphrase.length < 8) {
            throw new TypeError("Passphrase must be at least 8 characters.");
          }
          const saveResult = await dialog.showSaveDialog({
            defaultPath: `teyrin-backup-${new Date().toISOString().slice(0, 10)}.teyrin-backup`,
            filters: [{ extensions: ["teyrin-backup"], name: "Teyrin Backup" }],
            properties: ["createDirectory", "showOverwriteConfirmation"],
            title: "Export encrypted Teyrin backup",
          });
          if (saveResult.canceled || !saveResult.filePath) {
            return { cancelled: true };
          }
          const created = requireFounderRuntime().exportVaultBackup(
            saveResult.filePath,
            passphrase,
            app.getVersion(),
          );
          return {
            filePath: created.outputPath,
            sizeBytes: created.totalBytes,
            summary: `Encrypted backup saved (${created.fileCount} files).`,
          };
        },
      );
    },
  );
  secureHandle(
    "teyrin:vault-backup:inspect",
    "workspace.configure",
    async (input: unknown) => {
      const record = assertBackupRecord(input ?? {}, ["fileName", "rawBase64"]);
      const rawBase64 = record["rawBase64"];
      const hasBytes = typeof rawBase64 === "string" && rawBase64.length > 0;
      // Pick the archive first so the passphrase window names it.
      let chosenPath: string | undefined;
      if (!hasBytes) {
        const openResult = await dialog.showOpenDialog({
          filters: [{ extensions: ["teyrin-backup"], name: "Teyrin Backup" }],
          properties: ["openFile"],
          title: "Select encrypted Teyrin backup",
        });
        if (openResult.canceled || !openResult.filePaths[0]) {
          throw new Error("Backup selection cancelled.");
        }
        chosenPath = openResult.filePaths[0];
      }
      const fileName =
        typeof record["fileName"] === "string" &&
        record["fileName"].trim().length > 0 &&
        record["fileName"].length <= 255
          ? record["fileName"].trim()
          : (chosenPath ?? "Selected backup");
      return openSecureKeyEntry(
        {
          confirmation: `Unlock and inspect the backup ${fileName} with the passphrase you entered? Nothing is restored until you choose Restore.`,
          fieldLabel: "Backup passphrase",
          heading: "Unlock backup",
          label: "Backup passphrase",
          resource: { identifier: fileName, label: "Backup file" },
          secretKind: "password",
          target: "backup_passphrase",
        },
        async (rawPassphrase) => {
          const passphrase = rawPassphrase.trim();
          const inspected = await (
            chosenPath
              ? Promise.resolve().then(() =>
                  requireFounderRuntime().inspectVaultBackup(
                    chosenPath,
                    passphrase,
                  ),
                )
              : Promise.resolve().then(() =>
                  withArchiveFile(rawBase64, (targetPath) =>
                    requireFounderRuntime().inspectVaultBackup(
                      targetPath,
                      passphrase,
                    ),
                  ),
                )
          ).catch(() => {
            throw new Error(
              "Could not unlock this backup. Check the passphrase.",
            );
          });
          pruneRestoreTickets();
          const restoreTicket = randomUUID();
          restoreTickets.set(restoreTicket, {
            archive: hasBytes
              ? { digest: digestArchive(rawBase64), kind: "bytes" }
              : { kind: "path", path: chosenPath as string },
            expiresAt: Date.now() + RESTORE_TICKET_TTL_MS,
            passphrase,
          });
          return {
            createdAt: inspected.createdAt,
            restoreTicket,
            schemaVersion: inspected.appVersion,
            sizeBytes: inspected.totalBytes,
            summary: `Verified encrypted backup with ${inspected.fileCount} files (app ${inspected.appVersion}).`,
          };
        },
      );
    },
  );
  secureHandle(
    "teyrin:vault-backup:restore",
    "workspace.configure",
    async (input: unknown) => {
      const record = assertBackupRecord(input, [
        "fileName",
        "rawBase64",
        "restoreTicket",
      ]);
      pruneRestoreTickets();
      const ticket = record["restoreTicket"];
      const entry =
        typeof ticket === "string" ? restoreTickets.get(ticket) : undefined;
      if (!entry || typeof ticket !== "string") {
        throw new Error("Unlock the backup again before restoring.");
      }
      const rawBase64 = record["rawBase64"];
      if (entry.archive.kind === "bytes") {
        if (
          typeof rawBase64 !== "string" ||
          digestArchive(rawBase64) !== entry.archive.digest
        ) {
          throw new Error(
            "This is not the backup you unlocked. Unlock it again.",
          );
        }
      }
      restoreTickets.delete(ticket);
      const passphrase = entry.passphrase;
      const restored =
        entry.archive.kind === "path"
          ? requireFounderRuntime().restoreVaultBackup(
              entry.archive.path,
              passphrase,
            )
          : withArchiveFile(rawBase64, (targetPath) =>
              requireFounderRuntime().restoreVaultBackup(
                targetPath,
                passphrase,
              ),
            );
      return {
        summary: `Restored ${restored.restoredCount} files cleanly. Safety backup kept in ${restored.safetyBackupDir}.`,
      };
    },
  );
  secureHandle("teyrin:web-research:get", "preferences.write", () =>
    requireFounderRuntime().getWebResearchState(),
  );
  secureHandle(
    "teyrin:web-research:set",
    "preferences.write",
    (preference: unknown) =>
      requireFounderRuntime().setWebResearchPreference(preference),
  );
  secureHandle("teyrin:provider:configure-deepseek", "provider.configure", () =>
    openSecureKeyEntry({ label: "DeepSeek", target: "deepseek" }, (apiKey) =>
      requireFounderRuntime().configureDeepSeek(apiKey),
    ),
  );
  // One route in for every keyed provider, so adding a provider does not mean
  // adding a channel. The identifier is checked in main against the built-in
  // list, never taken on the renderer's word.
  secureHandle(
    "teyrin:provider:configure",
    "provider.configure",
    (input: unknown) => {
      const requested = requireRecord(input)["providerId"];
      const providerId = CREDENTIALLED_PROVIDER_IDS.find(
        (candidate) => candidate === requested,
      );
      if (!providerId) {
        throw new TypeError("That provider is not an approved route.");
      }
      const displayName =
        BUILT_IN_FOUNDER_PROVIDERS.find(
          (candidate) => candidate.id === providerId,
        )?.displayName ?? providerId;
      return openSecureKeyEntry(
        { label: displayName, target: providerId },
        (apiKey) =>
          requireFounderRuntime().configureProvider(providerId, apiKey),
      );
    },
  );
  secureHandle(
    "teyrin:provider:configure-openrouter",
    "provider.configure",
    () =>
      openSecureKeyEntry(
        { label: "OpenRouter", target: "openrouter" },
        (apiKey) => requireFounderRuntime().configureOpenRouter(apiKey),
      ),
  );
  secureHandle(
    "teyrin:provider:set-disabled",
    "provider.configure",
    (input: unknown) => {
      const record = requireRecord(input);
      return requireFounderRuntime().setProviderDisabled(
        record["providerId"],
        record["disabled"],
      );
    },
  );
  secureHandle(
    "teyrin:provider:configure-research-brave",
    "provider.configure",
    () =>
      openSecureKeyEntry(
        { label: "Brave Search", target: "brave" },
        async (apiKey) => {
          await requireFounderRuntime().configureResearchBrave(apiKey);
          return { configured: true };
        },
      ),
  );
  secureHandle(
    "teyrin:provider:configure-research-perplexity",
    "provider.configure",
    () =>
      openSecureKeyEntry(
        { label: "Perplexity research", target: "perplexity" },
        async (apiKey) => {
          await requireFounderRuntime().configureResearchPerplexity(apiKey);
          return { configured: true };
        },
      ),
  );
  secureHandle(
    "teyrin:provider:configure-research-tavily",
    "provider.configure",
    () =>
      openSecureKeyEntry(
        { label: "Tavily research", target: "tavily" },
        async (apiKey) => {
          await requireFounderRuntime().configureResearchTavily(apiKey);
          return { configured: true };
        },
      ),
  );
  secureHandle(
    "teyrin:provider:configure-research-firecrawl",
    "provider.configure",
    () =>
      openSecureKeyEntry(
        { label: "Firecrawl research", target: "firecrawl" },
        async (apiKey) => {
          await requireFounderRuntime().configureResearchFirecrawl(apiKey);
          return { configured: true };
        },
      ),
  );
  secureHandle(
    "teyrin:provider:configure-generic",
    "provider.configure",
    async (input: unknown) => {
      if (!isGenericProviderConfiguration(input)) {
        throw new TypeError("Generic provider configuration is invalid.");
      }
      const configuration = canonicalizeGenericProviderConfiguration(input);
      return openSecureKeyEntry(
        {
          configuration,
          label: "custom provider",
          target: "generic",
        },
        (apiKey) =>
          requireFounderRuntime().configureGenericProvider(
            configuration,
            apiKey,
          ),
      );
    },
  );

  registerCollabIpc(ctx);

  // Wave C: Visual Skills & Recipes Studio IPC
  secureHandle("teyrin:skills:list", "workspace.read", () => {
    const workspaceRoot = getFounderRuntime()?.getActiveCodeWorkspaceRoot();
    return requireSkillsStudio().list(
      workspaceRoot ? { workspaceRoot } : undefined,
    );
  });
  secureHandle("teyrin:skills:save", "preferences.write", (input: unknown) => {
    const record = requireRecord(input);
    return requireSkillsStudio().save(record as unknown as SkillSaveInputV1);
  });
  secureHandle("teyrin:skills:delete", "preferences.write", (slug: unknown) => {
    if (typeof slug !== "string" || !slug.trim()) {
      throw new TypeError("Skill slug is required.");
    }
    return requireSkillsStudio().delete(slug);
  });
  secureHandle(
    "teyrin:skills:reset-built-in",
    "preferences.write",
    (slug: unknown) => {
      if (typeof slug !== "string" || !slug.trim()) {
        throw new TypeError("Skill slug is required.");
      }
      return requireSkillsStudio().resetBuiltIn(slug);
    },
  );
  secureHandle(
    "teyrin:skills:render-prompt",
    "workspace.read",
    (input: unknown) => {
      const record = requireRecord(input);
      const slug = record["slug"];
      if (typeof slug !== "string" || !slug.trim()) {
        throw new TypeError("Skill slug is required.");
      }
      const rawValues = record["inputValues"];
      const values: Record<string, string> = {};
      if (
        rawValues &&
        typeof rawValues === "object" &&
        !Array.isArray(rawValues)
      ) {
        for (const [k, v] of Object.entries(
          rawValues as Record<string, unknown>,
        )) {
          if (typeof v === "string") values[k] = v;
        }
      }
      const workspaceRoot = getFounderRuntime()?.getActiveCodeWorkspaceRoot();
      return requireSkillsStudio().renderPrompt(
        slug,
        values,
        workspaceRoot ? { workspaceRoot } : undefined,
      );
    },
  );

  secureHandle(
    "teyrin:skills:list-proposals",
    "workspace.read",
    (status: unknown) => {
      const cleanStatus =
        status === "pending" || status === "approved" || status === "dismissed"
          ? status
          : undefined;
      return requireFounderRuntime()
        .getSkillLearningService()
        .listProposals(cleanStatus ? { status: cleanStatus } : undefined);
    },
  );
  secureHandle(
    "teyrin:skills:approve-proposal",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      const id = typeof record["id"] === "string" ? record["id"] : "";
      const editedContent =
        typeof record["editedContent"] === "string"
          ? record["editedContent"]
          : undefined;
      return requireFounderRuntime()
        .getSkillLearningService()
        .approveProposal(id, {
          actor: "desktop",
          ...(editedContent ? { editedContent } : {}),
        });
    },
  );
  secureHandle(
    "teyrin:skills:dismiss-proposal",
    "preferences.write",
    (id: unknown) => {
      if (typeof id !== "string" || !id.trim()) {
        throw new TypeError("Proposal id is required.");
      }
      return requireFounderRuntime()
        .getSkillLearningService()
        .dismissProposal(id, "desktop");
    },
  );
  secureHandle("teyrin:skills:telemetry", "workspace.read", () =>
    requireFounderRuntime().getSkillLearningService().listTelemetry(),
  );
  secureHandle("teyrin:followups:list", "workspace.read", (input: unknown) => {
    const record =
      input && typeof input === "object" && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    const status =
      record["status"] === "open" ||
      record["status"] === "replied" ||
      record["status"] === "snoozed" ||
      record["status"] === "closed"
        ? record["status"]
        : undefined;
    return requireFounderRuntime()
      .getFollowUpLedgerService()
      .list({
        ...(record["dueOnly"] === true ? { dueOnly: true } : {}),
        ...(typeof record["projectId"] === "string"
          ? { projectId: record["projectId"] }
          : {}),
        ...(status ? { status } : {}),
      });
  });
  secureHandle(
    "teyrin:followups:log",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      return requireFounderRuntime()
        .getFollowUpLedgerService()
        .log(
          record as unknown as Parameters<
            ReturnType<
              ReturnType<
                typeof requireFounderRuntime
              >["getFollowUpLedgerService"]
            >["log"]
          >[0],
        );
    },
  );
  secureHandle(
    "teyrin:followups:update",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      const id = typeof record["id"] === "string" ? record["id"] : "";
      return requireFounderRuntime()
        .getFollowUpLedgerService()
        .update(
          id,
          record as unknown as Parameters<
            ReturnType<
              ReturnType<
                typeof requireFounderRuntime
              >["getFollowUpLedgerService"]
            >["update"]
          >[1],
        );
    },
  );
  secureHandle("teyrin:followups:insights", "workspace.read", () =>
    requireFounderRuntime()
      .getFollowUpLedgerService()
      .getCustomerLanguageInsights(),
  );
  secureHandle(
    "teyrin:verify:review",
    "workspace.read",
    async (input: unknown) => {
      const record = requireRecord(input);
      const requirement = requireText(
        record["requirement"],
        "requirement",
      ).slice(0, 4_000);
      const deliverableText = requireText(
        record["deliverableText"],
        "deliverableText",
      ).slice(0, 40_000);
      const classification =
        record["classification"] === "public" ||
        record["classification"] === "internal" ||
        record["classification"] === "confidential" ||
        record["classification"] === "restricted"
          ? record["classification"]
          : "internal";
      const verdict = await verifyDeliverableIndependentlyV1({
        ...(typeof record["authorModel"] === "string"
          ? { authorModel: record["authorModel"] }
          : {}),
        ...(typeof record["authorProvider"] === "string"
          ? { authorProvider: record["authorProvider"] }
          : {}),
        classification,
        ...(typeof record["deliverableTitle"] === "string"
          ? { deliverableTitle: record["deliverableTitle"] }
          : {}),
        deliverableText,
        ...(typeof record["evidenceSummary"] === "string"
          ? { evidenceSummary: record["evidenceSummary"] }
          : {}),
        ...(typeof record["requireEvidence"] === "boolean"
          ? { requireEvidence: record["requireEvidence"] }
          : {}),
        requirement,
      });
      return {
        ...verdict,
        mode: verdict.reviewerModel
          ? ("independent_critic" as const)
          : ("deterministic_only" as const),
      };
    },
  );

  // Wave C: Global Quick-Capture Hotkey & Overlay IPC
  secureHandleQuickCapture(
    "teyrin:quick-capture:get-status",
    "workspace.read",
    () => requireQuickCaptureManager().getStatus(),
  );
  secureHandle(
    "teyrin:quick-capture:update-config",
    "preferences.write",
    (patch: unknown) => {
      const record = requireRecord(patch);
      return requireQuickCaptureManager().updateConfig({
        ...(typeof record["enabled"] === "boolean"
          ? { enabled: record["enabled"] }
          : {}),
        ...(typeof record["shortcut"] === "string"
          ? { shortcut: record["shortcut"] }
          : {}),
      });
    },
  );
  secureHandleQuickCapture(
    "teyrin:quick-capture:submit",
    "chat.stream",
    async (_event, payload) => {
      const record = requireRecord(payload);
      const mode = record["mode"] === "memory" ? "memory" : "ask";
      const text = typeof record["text"] === "string" ? record["text"] : "";
      await requireQuickCaptureManager().submit({ mode, text });
      return { submitted: true };
    },
  );
  secureHandleQuickCapture(
    "teyrin:quick-capture:hide",
    "workspace.read",
    () => {
      requireQuickCaptureManager().hide();
    },
  );
  secureHandleQuickCapture(
    "teyrin:quick-capture:resize",
    "workspace.read",
    (_event, height: unknown) => {
      if (typeof height !== "number" || !Number.isFinite(height)) {
        throw new TypeError("Quick-capture height must be a finite number.");
      }
      requireQuickCaptureManager().resize(height);
    },
  );

  // Wave C: Proactive Chief-of-Staff Heartbeat IPC
  secureHandle("teyrin:proactive:get-state", "workspace.read", () =>
    requireProactiveHeartbeat().getState(),
  );
  secureHandle(
    "teyrin:proactive:update-config",
    "preferences.write",
    (patch: unknown) => {
      const record = requireRecord(patch);
      return requireProactiveHeartbeat().updateConfig(
        record as unknown as ProactiveHeartbeatConfigPatchV1,
      );
    },
  );
  secureHandle(
    "teyrin:proactive:set-paused",
    "preferences.write",
    (paused: unknown) => {
      if (typeof paused !== "boolean") {
        throw new TypeError("paused must be a boolean.");
      }
      return requireProactiveHeartbeat().setPaused(paused);
    },
  );
  secureHandle(
    "teyrin:proactive:add-watched-url",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      const label = typeof record["label"] === "string" ? record["label"] : "";
      const url = typeof record["url"] === "string" ? record["url"] : "";
      return requireProactiveHeartbeat().addWatchedUrl({ label, url });
    },
  );
  secureHandle(
    "teyrin:proactive:remove-watched-url",
    "preferences.write",
    (id: unknown) => {
      if (typeof id !== "string" || !id.trim()) {
        throw new TypeError("Watched URL id is required.");
      }
      return requireProactiveHeartbeat().removeWatchedUrl(id);
    },
  );
  secureHandle(
    "teyrin:proactive:add-standing-order",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      const title = typeof record["title"] === "string" ? record["title"] : "";
      const instruction =
        typeof record["instruction"] === "string" ? record["instruction"] : "";
      const category =
        record["category"] === "revenue" ||
        record["category"] === "operations" ||
        record["category"] === "marketing" ||
        record["category"] === "follow_ups" ||
        record["category"] === "web_watch" ||
        record["category"] === "custom"
          ? record["category"]
          : undefined;
      return requireProactiveHeartbeat().addStandingOrder({
        ...(category ? { category } : {}),
        instruction,
        title,
      });
    },
  );
  secureHandle(
    "teyrin:proactive:update-standing-order",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      const id = typeof record["id"] === "string" ? record["id"] : "";
      if (!id.trim()) {
        throw new TypeError("Standing order id is required.");
      }
      const category =
        record["category"] === "revenue" ||
        record["category"] === "operations" ||
        record["category"] === "marketing" ||
        record["category"] === "follow_ups" ||
        record["category"] === "web_watch" ||
        record["category"] === "custom"
          ? record["category"]
          : undefined;
      return requireProactiveHeartbeat().updateStandingOrder(id, {
        ...(category ? { category } : {}),
        ...(typeof record["enabled"] === "boolean"
          ? { enabled: record["enabled"] }
          : {}),
        ...(typeof record["instruction"] === "string"
          ? { instruction: record["instruction"] }
          : {}),
        ...(typeof record["title"] === "string"
          ? { title: record["title"] }
          : {}),
      });
    },
  );
  secureHandle(
    "teyrin:proactive:remove-standing-order",
    "preferences.write",
    (id: unknown) => {
      if (typeof id !== "string" || !id.trim()) {
        throw new TypeError("Standing order id is required.");
      }
      return requireProactiveHeartbeat().removeStandingOrder(id);
    },
  );
  secureHandle(
    "teyrin:proactive:run-now",
    "workspace.read",
    (opts: unknown) => {
      const record =
        opts && typeof opts === "object" && !Array.isArray(opts)
          ? (opts as Record<string, unknown>)
          : {};
      return requireProactiveHeartbeat().runNow({
        ...(record["force"] === true ? { force: true } : {}),
        ...(record["ignoreQuietHours"] === true
          ? { ignoreQuietHours: true }
          : {}),
      });
    },
  );
  secureHandle(
    "teyrin:proactive:approve-item",
    "preferences.write",
    (id: unknown) => {
      if (typeof id !== "string" || !id.trim()) {
        throw new TypeError("Proactive inbox item id is required.");
      }
      return requireProactiveHeartbeat().approveItem(id, "desktop");
    },
  );
  secureHandle(
    "teyrin:proactive:dismiss-item",
    "preferences.write",
    (id: unknown) => {
      if (typeof id !== "string" || !id.trim()) {
        throw new TypeError("Proactive inbox item id is required.");
      }
      return requireProactiveHeartbeat().dismissItem(id, "desktop");
    },
  );
  secureHandle(
    "teyrin:proactive:snooze-item",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      const id = record["id"];
      const minutes = record["minutes"];
      if (typeof id !== "string" || !id.trim()) {
        throw new TypeError("Proactive inbox item id is required.");
      }
      if (typeof minutes !== "number") {
        throw new TypeError("Snooze minutes must be a number.");
      }
      return requireProactiveHeartbeat().snoozeItem(id, minutes, "desktop");
    },
  );
}
