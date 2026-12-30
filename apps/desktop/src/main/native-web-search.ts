import type { DataClassification, ModelRequest } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import { classifyUserPrompt } from "./prompt-classification.js";
import { outboundSensitivityBlock } from "./web-research-session.js";

/*
 * Claude and ChatGPT accounts can search the web themselves, and do it better
 * than a search Teyrin runs for them. The catch is that Teyrin cannot check
 * those queries before they are sent, as it does for its own `web.search`.
 *
 * Owner decision (30 December 2026): saved memories and Project chats stay
 * compatible with the account's own web search. Teyrin instructs the model
 * never to put personal names, health conditions linked to a person, savings
 * or financial figures, private details, or file contents in any search query,
 * never sends local-only memories to cloud providers, and keeps native search
 * strictly off for Incognito, Private Vault, Google-isolated, coding,
 * attached-file, non-public earlier-tool, research-mode, confidential/restricted,
 * and sensitive-message turns.
 */

/** Signed-in accounts whose own web search Teyrin can switch on. */
export function accountHasNativeWebSearch(
  providerId: string | undefined,
): boolean {
  return providerId === "claude-cli" || providerId === "codex-cli";
}

/** Tools that only ever bring public information into a chat. */
const PUBLIC_TOOLS: ReadonlySet<string> = new Set([
  "weather.forecast",
  "web.fetch",
  "web.search",
]);

export interface NativeWebSearchTurnV1 {
  readonly attachmentCount: number;
  readonly codingSessionActive: boolean;
  /** Tools used earlier in the chat; their answers are still in it. */
  readonly earlierToolNames: readonly string[];
  readonly googleWorkspaceIsolated: boolean;
  /**
   * @deprecated Kept for caller compatibility; owner decision (30 Dec 2026)
   * keeps native web search enabled in Project chats.
   */
  readonly hasProjectContext?: boolean;
  /**
   * @deprecated Kept for caller compatibility; owner decision (30 Dec 2026)
   * keeps native web search enabled when saved personal memories are active.
   */
  readonly hasSavedPersonalContext?: boolean;
  /** Incognito and Private Vault chats never search. */
  readonly isPrivate: boolean;
  /** "research" runs through Teyrin's own recorded evidence instead. */
  readonly intent?: string;
  /** The owner's setting lets this turn search without asking first. */
  readonly webAllowedWithoutAsking: boolean;
}

/** Whether this turn may use the account's own search at all. */
export function turnAllowsNativeWebSearch(
  turn: NativeWebSearchTurnV1,
): boolean {
  return (
    turn.webAllowedWithoutAsking &&
    turn.attachmentCount === 0 &&
    !turn.codingSessionActive &&
    !turn.googleWorkspaceIsolated &&
    !turn.isPrivate &&
    turn.earlierToolNames.every((name) => PUBLIC_TOOLS.has(name)) &&
    turn.intent !== "research"
  );
}

const NATIVE_SEARCH_CLASSIFICATIONS: ReadonlySet<DataClassification> = new Set([
  "public",
  "internal",
]);

function isInjectedMemoryMessage(
  message: ModelRequest["messages"][number],
): boolean {
  return (
    typeof message.id === "string" &&
    (message.id.startsWith("memory_profile_") ||
      message.id.startsWith("memory_"))
  );
}

/** Whether everything the person has written in this request is safe to search. */
export function requestTextAllowsNativeWebSearch(
  request: Pick<ModelRequest, "messages" | "requirements"> & {
    readonly systemPrompt?: string;
  },
): boolean {
  if (
    !NATIVE_SEARCH_CLASSIFICATIONS.has(
      request.requirements.effectiveDataClassification,
    )
  ) {
    return false;
  }
  return request.messages.every((message) => {
    if (isInjectedMemoryMessage(message)) {
      return message.content.every(
        (block) =>
          block.type !== "text" ||
          (outboundSensitivityBlock(block.text) !==
            "it contains a secret or token" &&
            classifyUserPrompt(block.text).classification !== "restricted"),
      );
    }
    return (
      message.role !== "user" ||
      message.content.every(
        (block) =>
          block.type !== "text" ||
          outboundSensitivityBlock(block.text) === undefined,
      )
    );
  });
}
