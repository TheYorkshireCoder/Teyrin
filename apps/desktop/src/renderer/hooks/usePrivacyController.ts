import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import { stopConversationStream } from "../services/chat-bridge";
import { chatStore } from "../store/chat-store";
import {
  errorMessage,
  hydrateConversationMessages,
  vaultConversationToSummary,
  type ChatPrivacyMode,
  type NavDestination,
} from "../types/app";

export const EMPTY_DRAFT_KEY = "__new__";
export const INCOGNITO_DRAFT_KEY = "__incognito_new__";
export const VAULT_DRAFT_KEY = "__vault_new__";

export function computeDraftKey(
  privacyMode: ChatPrivacyMode,
  conversationId: string | null,
): string {
  if (privacyMode === "incognito") {
    return conversationId ? `incognito:${conversationId}` : INCOGNITO_DRAFT_KEY;
  }
  if (privacyMode === "vault") {
    return conversationId ? `vault:${conversationId}` : VAULT_DRAFT_KEY;
  }
  return conversationId ?? EMPTY_DRAFT_KEY;
}

interface UsePrivacyControllerInput {
  readonly clearPendingAutoContinue: (conversationId: string) => void;
  readonly destination: NavDestination;
  readonly setDestination: Dispatch<SetStateAction<NavDestination>>;
  readonly setStatusMessage: Dispatch<SetStateAction<string | null>>;
}

/**
 * Owns Incognito and Private Vault chat mode transitions, auto-lock cleanup,
 * and strict separation from standard persisted drafts.
 */
export function usePrivacyController(input: UsePrivacyControllerInput) {
  const {
    clearPendingAutoContinue,
    destination,
    setDestination,
    setStatusMessage,
  } = input;

  const [vaultChatTitle, setVaultChatTitle] = useState<string | null>(null);
  const [privacyMode, setPrivacyMode] = useState<ChatPrivacyMode>("standard");
  const [incognitoLocalOnly, setIncognitoLocalOnly] = useState(false);
  const [previousRegularDraft, setPreviousRegularDraft] = useState("");
  const privacyModeRef: MutableRefObject<ChatPrivacyMode> =
    useRef<ChatPrivacyMode>("standard");

  const exitPrivateMode = useCallback(() => {
    const mode = privacyModeRef.current;
    if (mode === "standard") return;
    privacyModeRef.current = "standard";
    setPrivacyMode("standard");
    setPreviousRegularDraft("");
    const activeId = chatStore.getState().activeConversationId;
    chatStore.clearDraft(
      mode === "incognito" ? INCOGNITO_DRAFT_KEY : VAULT_DRAFT_KEY,
    );
    if (!activeId) return;
    clearPendingAutoContinue(activeId);
    void stopConversationStream(activeId);
    if (mode === "incognito") {
      void window.teyrin?.chat
        ?.clearIncognito?.(activeId)
        .catch(() => undefined);
    }
    chatStore.clearDraft(computeDraftKey(mode, activeId));
    chatStore.removeConversation(activeId);
  }, [clearPendingAutoContinue]);

  const startIncognitoChat = useCallback(() => {
    const currentState = chatStore.getState();
    const priorRegularKey =
      privacyModeRef.current === "standard"
        ? computeDraftKey("standard", currentState.activeConversationId)
        : EMPTY_DRAFT_KEY;
    const priorDraft = (
      currentState.draftsByConversationId[priorRegularKey] ?? ""
    ).trim();
    exitPrivateMode();
    privacyModeRef.current = "incognito";
    setPrivacyMode("incognito");
    setPreviousRegularDraft(priorDraft);
    chatStore.clearDraft(INCOGNITO_DRAFT_KEY);
    chatStore.setActiveConversation(null);
    chatStore.closeDrawer();
    setDestination("chats");
    setStatusMessage(null);
  }, [exitPrivateMode, setDestination, setStatusMessage]);

  const handleBringPreviousRegularDraft = useCallback(
    (draftKey: string) => {
      if (!previousRegularDraft) return;
      chatStore.setDraft(draftKey, previousRegularDraft);
      setPreviousRegularDraft("");
    },
    [previousRegularDraft],
  );

  const handleClearAndExitIncognito = useCallback(() => {
    exitPrivateMode();
    chatStore.setActiveConversation(null);
    setStatusMessage("Incognito chat cleared.");
  }, [exitPrivateMode, setStatusMessage]);

  const startNewVaultChat = useCallback(() => {
    exitPrivateMode();
    privacyModeRef.current = "vault";
    setPrivacyMode("vault");
    setVaultChatTitle(null);
    chatStore.setActiveConversation(null);
    chatStore.closeDrawer();
    setDestination("chats");
    setStatusMessage(null);
  }, [exitPrivateMode, setDestination, setStatusMessage]);

  const openVaultChat = useCallback(
    async (vaultConversationId: string) => {
      const bridge = window.teyrin?.privateVault;
      if (!bridge) return;
      try {
        const record = await bridge.getConversation(vaultConversationId);
        if (!record) {
          setStatusMessage("That private chat is no longer available.");
          return;
        }
        exitPrivateMode();
        privacyModeRef.current = "vault";
        setPrivacyMode("vault");
        setVaultChatTitle(record.title);
        chatStore.closeDrawer();
        chatStore.hydrateConversation(
          record.id,
          hydrateConversationMessages(vaultConversationToSummary(record)),
        );
        chatStore.setActiveConversation(record.id);
        setDestination("chats");
        setStatusMessage(null);
      } catch (error) {
        setStatusMessage(
          errorMessage(error, "Could not open that private chat."),
        );
      }
    },
    [exitPrivateMode, setDestination, setStatusMessage],
  );

  const lockVaultNow = useCallback(async () => {
    try {
      await window.teyrin?.privateVault?.lock();
    } catch {
      // The lock screen is still shown; the vault also locks on its own timer.
    }
    exitPrivateMode();
    chatStore.setActiveConversation(null);
    setDestination("private");
  }, [exitPrivateMode, setDestination]);

  useEffect(() => {
    const stop = window.teyrin?.privateVault?.onLockChanged?.((status) => {
      if (status.unlocked || privacyModeRef.current !== "vault") return;
      exitPrivateMode();
      chatStore.setActiveConversation(null);
      setDestination("private");
    });
    return () => stop?.();
  }, [exitPrivateMode, setDestination]);

  useEffect(() => {
    if (destination !== "chats") exitPrivateMode();
  }, [destination, exitPrivateMode]);

  return {
    exitPrivateMode,
    handleBringPreviousRegularDraft,
    handleClearAndExitIncognito,
    incognitoLocalOnly,
    lockVaultNow,
    openVaultChat,
    previousRegularDraft,
    privacyMode,
    privacyModeRef,
    setIncognitoLocalOnly,
    startIncognitoChat,
    startNewVaultChat,
    vaultChatTitle,
  };
}
