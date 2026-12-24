import { useSyncExternalStore } from "react";

/** How long to spend on an answer. Kept on this computer between sessions. */
export type ChatPace = "normal" | "quick" | "thorough";

const STORAGE_KEY = "teyrin.chat.pace";
const listeners = new Set<() => void>();

export function currentChatPace(): ChatPace {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === "quick" || stored === "thorough" ? stored : "normal";
  } catch {
    return "normal";
  }
}

export function setChatPace(pace: ChatPace): void {
  try {
    if (pace === "normal") window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, pace);
  } catch {
    // Without storage the choice stays at normal.
  }
  for (const listener of listeners) listener();
}

export function useChatPace(): ChatPace {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, currentChatPace);
}
