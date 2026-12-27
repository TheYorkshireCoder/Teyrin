import { useCallback, useEffect, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { isPastedTextFile } from "./pasted-text";

import { chatStore, type RichArtifactRef } from "../store/chat-store";
import {
  errorMessage,
  fileReadDescription,
  type ModelOption,
  parseModelOptionValue,
  type AppearancePreference,
  type ChatPrivacyMode,
  type ConversationSummary,
  type InputSensitivity,
  type PastedImageItem,
} from "../types/app";

export function resolveThemePreference(
  preference: AppearancePreference,
): "dark" | "light" {
  if (preference === "dark" || preference === "light") return preference;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function useThemeSync(preference: AppearancePreference): void {
  useEffect(() => {
    const apply = () => {
      document.documentElement.dataset.theme =
        resolveThemePreference(preference);
    };
    apply();
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", apply);
    return () => media?.removeEventListener?.("change", apply);
  }, [preference]);
}

export function useGlobalShortcuts(options: {
  readonly activeConversationId: string | null;
  readonly commandPaletteOpen: boolean;
  readonly isStreaming: boolean;
  readonly onNewChat: () => void;
  readonly onNewIncognitoChat?: () => void;
  readonly onStopStream: (conversationId: string) => void;
  readonly onToggleSidebar: () => void;
}): void {
  const {
    activeConversationId,
    commandPaletteOpen,
    isStreaming,
    onNewChat,
    onNewIncognitoChat,
    onStopStream,
    onToggleSidebar,
  } = options;
  useEffect(() => {
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === "k") {
        event.preventDefault();
        chatStore.toggleCommandPalette();
        return;
      }
      if (mod && event.shiftKey && event.key.toLowerCase() === "n") {
        event.preventDefault();
        onNewIncognitoChat?.();
        return;
      }
      if (mod && event.key.toLowerCase() === "n") {
        event.preventDefault();
        onNewChat();
        return;
      }
      if (mod && event.key.toLowerCase() === "b") {
        event.preventDefault();
        onToggleSidebar();
        return;
      }
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !commandPaletteOpen &&
        !document.querySelector('[data-testid="chat-find-bar"]') &&
        activeConversationId &&
        isStreaming
      ) {
        event.preventDefault();
        onStopStream(activeConversationId);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    activeConversationId,
    commandPaletteOpen,
    isStreaming,
    onNewChat,
    onNewIncognitoChat,
    onStopStream,
    onToggleSidebar,
  ]);
}

export function openSafeExternalUrl(url: string): void {
  if (!/^https?:\/\//iu.test(url)) return;
  if (window.teyrin?.openExternal) {
    void window.teyrin.openExternal(url).catch(() => undefined);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function buildBriefingFollowUpPrompt(
  scheduleName: string,
  log: ScheduleRunLogView,
): string {
  const summary = (log.outputSummary ?? "").trim();
  const capped =
    summary.length > 3_000 ? `${summary.slice(0, 2_999)}…` : summary;
  const quoted = capped
    .split(/\r?\n/u)
    .map((line) => `> ${line}`)
    .join("\n");
  return `Following up on my "${scheduleName}" briefing:\n\n${quoted}\n\n`;
}

export function useChatPreflight(options: {
  readonly activeConversationId: string | null;
  readonly composerValue: string;
  /** Checked again when an AI is connected or switched off. */
  readonly modelOptions: readonly ModelOption[];
  readonly selectedModelValue: string;
  readonly sensitivity: InputSensitivity;
  readonly filesCount: number;
  readonly chatAttachedFiles: readonly WorkspaceFileSummaryView[];
  readonly pastedImages: readonly PastedImageItem[];
  readonly excludedFileIds: readonly string[];
  readonly excludeMemory: boolean;
  readonly incognitoLocalOnly?: boolean;
  readonly privacyMode?: ChatPrivacyMode;
}): ChatPreflightResultView | null {
  const {
    incognitoLocalOnly,
    privacyMode = "standard",
    activeConversationId,
    composerValue,
    modelOptions,
    selectedModelValue,
    sensitivity,
    filesCount,
    chatAttachedFiles,
    pastedImages,
    excludedFileIds,
    excludeMemory,
  } = options;
  const [preflight, setPreflight] = useState<ChatPreflightResultView | null>(
    null,
  );

  useEffect(() => {
    const preflightApi = window.teyrin?.chat?.preflight;
    if (!preflightApi) return undefined;
    const { routeId, modelId } = parseModelOptionValue(selectedModelValue);
    const hasImages =
      pastedImages.length > 0 ||
      chatAttachedFiles.some(
        (f) =>
          f.mediaType.startsWith("image/") &&
          !excludedFileIds.includes(f.fileId),
      );
    const timer = window.setTimeout(() => {
      void preflightApi({
        ...(activeConversationId
          ? { conversationId: activeConversationId }
          : {}),
        ...(excludedFileIds.length > 0 ? { excludedFileIds } : {}),
        ...(excludeMemory ? { excludeMemory: true } : {}),
        ...(hasImages ? { hasImages: true } : {}),
        ...(privacyMode !== "standard" ? { privacyMode } : {}),
        ...(privacyMode === "incognito" && incognitoLocalOnly
          ? { incognitoLocalOnly: true }
          : {}),
        ...(pastedImages.length > 0
          ? { pastedImagesCount: pastedImages.length }
          : {}),
        ...(modelId ? { modelId } : {}),
        prompt: composerValue,
        routeId: routeId as Parameters<typeof preflightApi>[0]["routeId"],
        ...(sensitivity === "auto" ? {} : { sensitivity }),
      })
        .then(setPreflight)
        .catch(() => undefined);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [
    activeConversationId,
    composerValue,
    modelOptions,
    selectedModelValue,
    sensitivity,
    filesCount,
    pastedImages.length,
    chatAttachedFiles,
    excludedFileIds,
    excludeMemory,
    incognitoLocalOnly,
    privacyMode,
  ]);

  return useMemo<ChatPreflightResultView | null>(() => {
    if (!preflight) return null;
    if (
      pastedImages.length > 0 &&
      preflight.supportsVision === false &&
      !preflight.warnings.some((w) => /image|vision/iu.test(w))
    ) {
      return {
        ...preflight,
        warnings: [
          ...preflight.warnings,
          "The selected model does not support image inputs. Switch to a vision-capable model or Auto before sending.",
        ],
      };
    }
    return preflight;
  }, [preflight, pastedImages.length]);
}

export function useChatFileHandlers(options: {
  readonly activeConversationId: string | null;
  readonly refreshFiles: () => Promise<void>;
  readonly refreshConversations: () => Promise<void>;
  readonly setPastedImages: Dispatch<
    SetStateAction<readonly PastedImageItem[]>
  >;
  readonly setStatusMessage: (status: string | null) => void;
}) {
  const {
    activeConversationId,
    refreshFiles,
    refreshConversations,
    setPastedImages,
    setStatusMessage,
  } = options;

  const handleAttachFile = useCallback(async () => {
    const api = window.teyrin?.files;
    if (!api) return;
    try {
      const result = await api.import({
        ...(activeConversationId
          ? { conversationId: activeConversationId }
          : {}),
        destination: "chat_only",
      });
      if (result.status === "imported") {
        if (result.conversationId && !activeConversationId) {
          chatStore.setActiveConversation(result.conversationId);
        }
        await refreshFiles();
        await refreshConversations();
        setStatusMessage(
          `Attached ${result.file.displayName} (${fileReadDescription(result.file)}).`,
        );
      }
    } catch (error) {
      setStatusMessage(errorMessage(error, "File could not be attached."));
    }
  }, [
    activeConversationId,
    refreshFiles,
    refreshConversations,
    setStatusMessage,
  ]);

  const handleDropFiles = useCallback(
    async (dropped: readonly File[]) => {
      const api = window.teyrin?.files;
      if (!api || dropped.length === 0) return;
      let convId = activeConversationId ?? undefined;
      for (const file of dropped) {
        setStatusMessage(`Reading ${file.name}…`);
        try {
          const result =
            isPastedTextFile(file) && api.importPastedText
              ? await api.importPastedText({
                  ...(convId ? { conversationId: convId } : {}),
                  destination: "chat_only",
                  name: file.name,
                  text: await file.text(),
                })
              : await api.importDropped(file, {
                  ...(convId ? { conversationId: convId } : {}),
                  destination: "chat_only",
                });
          convId = result.conversationId ?? convId;
          if (convId && !activeConversationId) {
            chatStore.setActiveConversation(convId);
          }
          await refreshFiles();
          setStatusMessage(
            `Attached ${result.file.displayName} (${fileReadDescription(result.file)}).`,
          );
        } catch (error) {
          setStatusMessage(
            errorMessage(error, `${file.name} could not be attached.`),
          );
          return;
        }
      }
      await refreshConversations();
    },
    [
      activeConversationId,
      refreshFiles,
      refreshConversations,
      setStatusMessage,
    ],
  );

  const handlePasteImages = useCallback(
    (imageFiles: readonly File[]) => {
      for (const file of imageFiles) {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result !== "string") return;
          setPastedImages((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              name: file.name || "Pasted image",
              dataUrl: reader.result as string,
              file,
            },
          ]);
        };
        reader.readAsDataURL(file);
      }
    },
    [setPastedImages],
  );

  const handleRemoveFile = useCallback(
    async (fileId: string) => {
      try {
        await window.teyrin?.files?.delete(fileId);
        await refreshFiles();
      } catch (error) {
        setStatusMessage(errorMessage(error, "File could not be removed."));
      }
    },
    [refreshFiles, setStatusMessage],
  );

  const handleArtifactAction = useCallback(
    async (action: "open" | "save", artifact: RichArtifactRef) => {
      const api = window.teyrin?.artifact;
      if (!api) return;
      try {
        const res = await api[action]({
          artifactId: artifact.artifactId,
          versionId: artifact.versionId,
        });
        setStatusMessage(
          res.status === "cancelled"
            ? "Cancelled."
            : action === "open"
              ? `Opened ${artifact.title}.`
              : `Saved ${artifact.title}.`,
        );
      } catch (error) {
        setStatusMessage(errorMessage(error, "File action failed."));
      }
    },
    [setStatusMessage],
  );

  return {
    handleAttachFile,
    handleDropFiles,
    handlePasteImages,
    handleRemoveFile,
    handleArtifactAction,
  };
}

export function useConversationMutations(options: {
  readonly customTitles: Readonly<Record<string, string>>;
  readonly refreshConversations: () => Promise<void>;
  readonly setConversations: Dispatch<
    SetStateAction<readonly ConversationSummary[]>
  >;
  readonly setCustomTitles: Dispatch<SetStateAction<Record<string, string>>>;
  readonly setStatusMessage: (status: string | null) => void;
}) {
  const {
    customTitles,
    refreshConversations,
    setConversations,
    setCustomTitles,
    setStatusMessage,
  } = options;

  const handleRenameConversation = useCallback(
    async (conversationId: string, title: string) => {
      const prevTitle = customTitles[conversationId];
      setCustomTitles((prev) => ({ ...prev, [conversationId]: title }));
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, title } : c)),
      );
      if (!window.teyrin?.chat?.rename) return;
      try {
        await window.teyrin.chat.rename(conversationId, title);
        await refreshConversations();
      } catch (error) {
        setCustomTitles((prev) => {
          const next = { ...prev };
          if (prevTitle !== undefined) next[conversationId] = prevTitle;
          else delete next[conversationId];
          return next;
        });
        setStatusMessage(
          errorMessage(error, "Conversation could not be renamed."),
        );
      }
    },
    [
      customTitles,
      refreshConversations,
      setConversations,
      setCustomTitles,
      setStatusMessage,
    ],
  );

  const handleDeleteConversation = useCallback(
    async (conversationId: string) => {
      try {
        const next = await window.teyrin?.chat?.delete(conversationId);
        if (next) setConversations(next);
        else
          setConversations((prev) =>
            prev.filter((c) => c.id !== conversationId),
          );
        chatStore.removeConversation(conversationId);
      } catch (error) {
        setStatusMessage(
          errorMessage(error, "Conversation could not be deleted."),
        );
      }
    },
    [setConversations, setStatusMessage],
  );

  const handleDeleteConversations = useCallback(
    async (conversationIds: readonly string[]) => {
      if (conversationIds.length === 0) return;
      let latestList: readonly ConversationSummary[] | undefined;
      for (const id of conversationIds) {
        try {
          const next = await window.teyrin?.chat?.delete(id);
          if (next) latestList = next;
          chatStore.removeConversation(id);
        } catch (error) {
          setStatusMessage(
            errorMessage(error, "Some conversations could not be deleted."),
          );
        }
      }
      if (latestList) {
        setConversations(latestList);
      } else {
        const removed = new Set(conversationIds);
        setConversations((prev) => prev.filter((c) => !removed.has(c.id)));
      }
    },
    [setConversations, setStatusMessage],
  );

  const handleArchiveConversation = useCallback(
    async (conversationId: string, archived: boolean) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, archived, pinned: archived ? false : c.pinned }
            : c,
        ),
      );
      if (!window.teyrin?.chat?.setArchived) return;
      try {
        await window.teyrin.chat.setArchived(conversationId, archived);
        await refreshConversations();
      } catch (error) {
        await refreshConversations().catch(() => undefined);
        setStatusMessage(
          errorMessage(
            error,
            archived
              ? "Conversation could not be archived."
              : "Conversation could not be restored.",
          ),
        );
      }
    },
    [refreshConversations, setConversations, setStatusMessage],
  );

  const handleArchiveConversations = useCallback(
    async (conversationIds: readonly string[], archived: boolean) => {
      if (conversationIds.length === 0) return;
      const targetSet = new Set(conversationIds);
      setConversations((prev) =>
        prev.map((c) =>
          targetSet.has(c.id)
            ? { ...c, archived, pinned: archived ? false : c.pinned }
            : c,
        ),
      );
      if (!window.teyrin?.chat?.setArchived) return;
      let failed = false;
      for (const id of conversationIds) {
        try {
          await window.teyrin.chat.setArchived(id, archived);
        } catch {
          failed = true;
        }
      }
      await refreshConversations().catch(() => undefined);
      if (failed) {
        setStatusMessage(
          archived
            ? "Some conversations could not be archived."
            : "Some conversations could not be restored.",
        );
      }
    },
    [refreshConversations, setConversations, setStatusMessage],
  );

  return {
    handleRenameConversation,
    handleArchiveConversation,
    handleArchiveConversations,
    handleDeleteConversation,
    handleDeleteConversations,
  };
}

export async function recordModelComparisonPreference(event: {
  readonly replyA: {
    readonly costUsd?: number;
    readonly latencyMs?: number;
    readonly modelLabel?: string;
  };
  readonly replyB: {
    readonly costUsd?: number;
    readonly latencyMs?: number;
    readonly modelLabel?: string;
  };
  readonly winner: "a" | "b";
  readonly winnerModelValue: string;
}): Promise<void> {
  const parsed = parseModelOptionValue(event.winnerModelValue);
  const winningReply = event.winner === "a" ? event.replyA : event.replyB;
  await window.teyrin?.models
    ?.recordComparison?.({
      ...(winningReply.costUsd !== undefined
        ? { costUsd: winningReply.costUsd }
        : {}),
      ...(winningReply.latencyMs !== undefined
        ? { latencyMs: winningReply.latencyMs }
        : {}),
      ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
      ...(winningReply.modelLabel
        ? { modelLabel: winningReply.modelLabel }
        : {}),
      providerId: parsed.routeId,
      taskKind: "comparison",
      winnerModelValue: event.winnerModelValue,
    })
    .catch(() => undefined);
}
