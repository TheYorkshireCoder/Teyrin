import type { DataClassification, ModelRequest } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import { outboundSensitivityBlock } from "./web-research-session.js";

/*
 * Claude and ChatGPT accounts can search the web themselves, and do it better
 * than a search Teyrin runs for them. The catch is that Teyrin cannot check
 * those queries before they are sent, as it does for its own `web.search`. So
 * the account's search is used only when there is nothing private to leak.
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
  /** Project chats may carry private project instructions or decisions. */
  readonly hasProjectContext?: boolean;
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
    !turn.hasProjectContext &&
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

/** Whether everything the person has written in this request is safe to search. */
export function requestTextAllowsNativeWebSearch(
  request: Pick<ModelRequest, "messages" | "requirements">,
): boolean {
  if (
    !NATIVE_SEARCH_CLASSIFICATIONS.has(
      request.requirements.effectiveDataClassification,
    )
  ) {
    return false;
  }
  return request.messages.every(
    (message) =>
      message.role !== "user" ||
      message.content.every(
        (block) =>
          block.type !== "text" ||
          outboundSensitivityBlock(block.text) === undefined,
      ),
  );
}
