import type { CheckpointSummary, DataClassification } from "@teyrin/contracts";
import type { RecallResult } from "@teyrin/context-engine";

/** Finds earlier turns, here or in past conversations, relevant to a query. */
export type ConversationRecallV1 = (
  query: string,
  options: {
    readonly conversationId: string;
    /** Turns the request already carries verbatim. */
    readonly excludeEventIds: ReadonlySet<string>;
  },
) => readonly RecallResult[];

/** Share of the context budget conversation history may take. */
export const HISTORY_BUDGET_SHARE = 0.6;

/** A recalled turn is quoted, not replayed: long answers are cut short. */
const RECALL_CHARACTERS = 1_500;
/** Recalled turns from separate past chats stay brief so they cannot dominate the active turn. */
const CROSS_CONVERSATION_RECALL_CHARACTERS = 600;

/** How a checkpoint reads in the prompt: the summary and what it must keep. */
export function checkpointContent(checkpoint: CheckpointSummary): string {
  const list = (label: string, values: readonly string[]) =>
    values.length
      ? [`${label}:`, ...values.map((value) => `- ${value}`)].join("\n")
      : undefined;
  return [
    "Summary of the earlier part of this conversation:",
    checkpoint.summary,
    list("Decisions and constraints", checkpoint.decisions),
    list("Names and figures", checkpoint.namedEntities),
    list("Open questions", checkpoint.unresolvedCommitments),
  ]
    .filter((part) => part !== undefined)
    .join("\n\n");
}

/** How a recalled turn reads in the prompt, with where it came from. */
export function recallContent(
  result: RecallResult,
  conversationId: string,
): string {
  const sameConversation = result.conversationId === conversationId;
  const date = result.occurredAt.slice(0, 10);
  const meta = result as RecallResult & {
    readonly conversationTitle?: string;
    readonly projectName?: string;
  };
  let origin: string;
  if (sameConversation) {
    origin = `From earlier in this conversation (${date}, ${result.role}):`;
  } else if (meta.projectName && meta.conversationTitle) {
    origin = `[Project: ${meta.projectName} · From your chat "${meta.conversationTitle}" on ${date}] (${result.role}):`;
  } else if (meta.conversationTitle) {
    origin = `[From your chat "${meta.conversationTitle}" on ${date}] (${result.role}):`;
  } else if (meta.projectName) {
    origin = `[Project: ${meta.projectName} · From a past chat on ${date}] (${result.role}):`;
  } else {
    origin = `From a past conversation (separate chat — background only) (${date}, ${result.role}):`;
  }
  const limit = sameConversation
    ? RECALL_CHARACTERS
    : CROSS_CONVERSATION_RECALL_CHARACTERS;
  return `${origin}\n${result.content.slice(0, limit)}`;
}

const RANK: Record<DataClassification, number> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

export function highestClassificationOf(
  values: readonly DataClassification[],
): DataClassification {
  return values.reduce<DataClassification>(
    (highest, value) => (RANK[value] > RANK[highest] ? value : highest),
    "public",
  );
}
