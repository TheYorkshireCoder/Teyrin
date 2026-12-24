import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import { isOrchestrationPrerequisiteBlocked } from "../services/chat-bridge";
import {
  chatStore,
  type ActiveConversationStream,
  type RichChatMessage,
  type SplitPaneDrawerState,
} from "../store/chat-store";
import type { NavDestination } from "../types/app";

interface UseAgentsSidebarSyncInput {
  readonly activeConversationId: string | null;
  readonly activeStream: ActiveConversationStream | undefined;
  readonly autoCollapsedForDrawerRef: MutableRefObject<boolean>;
  readonly destination: NavDestination;
  readonly drawerKind: SplitPaneDrawerState["kind"];
  readonly isCompactViewport: boolean;
  readonly messages: readonly RichChatMessage[];
  readonly setSidebarCollapsed: Dispatch<SetStateAction<boolean>>;
  readonly sidebarCollapsedRef: MutableRefObject<boolean>;
}

/**
 * Coordinates the Agents inspector panel visibility and compact-viewport
 * sidebar auto-collapse while any side drawer or Agents panel is open.
 */
export function useAgentsSidebarSync(input: UseAgentsSidebarSyncInput) {
  const {
    activeConversationId,
    activeStream,
    autoCollapsedForDrawerRef,
    destination,
    drawerKind,
    isCompactViewport,
    messages,
    setSidebarCollapsed,
    sidebarCollapsedRef,
  } = input;

  const [agentsSidebarOpen, setAgentsSidebarOpen] = useState(false);
  const manuallyClosedAgentsRunRef = useRef<Set<string>>(new Set());
  const autoOpenedAgentsRunRef = useRef<Set<string>>(new Set());
  const prevConversationForAgentsRef = useRef<string | null>(
    activeConversationId,
  );

  const activeAgentRunKey = useMemo(() => {
    if (destination !== "chats" || !activeConversationId) return null;
    if (activeStream) {
      const hasOrch =
        Boolean(activeStream.orchestration) &&
        !isOrchestrationPrerequisiteBlocked(activeStream.orchestration);
      const hasSubagent = activeStream.toolSteps.some((step) =>
        step.name.toLowerCase().startsWith("subagent"),
      );
      if (hasOrch || hasSubagent) {
        return `${activeConversationId}:${activeStream.runId}`;
      }
    }
    const streamingMsg = [...messages]
      .reverse()
      .find((msg) => msg.streaming === true);
    if (streamingMsg) {
      const hasOrch =
        Boolean(streamingMsg.orchestration) &&
        !isOrchestrationPrerequisiteBlocked(streamingMsg.orchestration);
      const hasSubagent =
        streamingMsg.toolSteps?.some((step) =>
          step.name.toLowerCase().startsWith("subagent"),
        ) ?? false;
      if (hasOrch || hasSubagent) {
        return `${activeConversationId}:${
          streamingMsg.runId ??
          streamingMsg.orchestration?.workPackageId ??
          streamingMsg.id
        }`;
      }
    }
    return null;
  }, [activeConversationId, activeStream, destination, messages]);

  useEffect(() => {
    if (prevConversationForAgentsRef.current === activeConversationId) return;
    prevConversationForAgentsRef.current = activeConversationId;
    setAgentsSidebarOpen(false);
  }, [activeConversationId]);

  useEffect(() => {
    if (drawerKind !== "none") {
      setAgentsSidebarOpen(false);
    }
  }, [drawerKind]);

  useEffect(() => {
    if (!activeAgentRunKey) return;
    if (manuallyClosedAgentsRunRef.current.has(activeAgentRunKey)) return;
    if (autoOpenedAgentsRunRef.current.has(activeAgentRunKey)) return;
    autoOpenedAgentsRunRef.current.add(activeAgentRunKey);
    if (chatStore.getState().drawer.kind !== "none") {
      chatStore.closeDrawer();
    }
    setAgentsSidebarOpen(true);
  }, [activeAgentRunKey]);

  const handleToggleAgentsSidebar = useCallback(() => {
    setAgentsSidebarOpen((prev) => {
      const next = !prev;
      if (next) {
        chatStore.closeDrawer();
      } else if (activeAgentRunKey) {
        manuallyClosedAgentsRunRef.current.add(activeAgentRunKey);
      }
      return next;
    });
  }, [activeAgentRunKey]);

  const handleCloseAgentsSidebar = useCallback(() => {
    if (activeAgentRunKey) {
      manuallyClosedAgentsRunRef.current.add(activeAgentRunKey);
    }
    setAgentsSidebarOpen(false);
  }, [activeAgentRunKey]);

  // At compact widths (e.g. 944x615), auto-collapse the global sidebar while a
  // side panel (Sources / Decisions / Code / Artifact / Agents) is open.
  useEffect(() => {
    const needsAutoCollapse =
      isCompactViewport &&
      destination === "chats" &&
      (drawerKind !== "none" || agentsSidebarOpen);
    if (needsAutoCollapse) {
      if (!sidebarCollapsedRef.current) {
        autoCollapsedForDrawerRef.current = true;
        setSidebarCollapsed(true);
      }
    } else if (autoCollapsedForDrawerRef.current) {
      autoCollapsedForDrawerRef.current = false;
      setSidebarCollapsed(false);
    }
  }, [
    agentsSidebarOpen,
    autoCollapsedForDrawerRef,
    destination,
    drawerKind,
    isCompactViewport,
    setSidebarCollapsed,
    sidebarCollapsedRef,
  ]);

  return {
    agentsSidebarOpen,
    handleCloseAgentsSidebar,
    handleToggleAgentsSidebar,
    setAgentsSidebarOpen,
  };
}
