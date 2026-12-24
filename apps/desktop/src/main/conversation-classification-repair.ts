import type { ContextScope, DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { FounderStateRepository } from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};

import { classifyUserPrompt } from "./prompt-classification.js";
import { isDocumentWorkRequest } from "./work-intent.js";

type ConversationEventStore = ReturnType<
  FounderStateRepository["loadConversation"]
>;

export interface ConversationClassificationRepairResult {
  readonly conversation: ConversationEventStore;
  readonly correctedEventIds: readonly string[];
}

/**
 * Reclassifies persisted user turns before they can enter a provider prompt.
 *
 * The pre-R1 document path discarded the trusted-main classification and
 * always wrote `internal`. Since that event did not retain the user's original
 * explicit sensitivity, an un-attested legacy document turn that the current
 * classifier still calls internal is conservatively quarantined as restricted.
 * Current fixed document writes receive an atomic event attestation instead.
 */
export function repairConversationClassifications(input: {
  readonly conversationId: string;
  readonly founderState: FounderStateRepository;
  readonly scope: ContextScope;
}): ConversationClassificationRepairResult {
  const conversation = input.founderState.loadConversation(
    input.conversationId,
  );
  const attested = new Set(
    input.founderState.loadConversationClassificationAttestations(
      input.conversationId,
    ),
  );
  const correctedEventIds: string[] = [];

  for (const entry of conversation.project(input.scope, input.conversationId)) {
    if (entry.message.role !== "user") continue;
    const requested =
      entry.message.sensitivity === "public"
        ? undefined
        : entry.message.sensitivity;
    let classification = classifyUserPrompt(
      entry.message.content,
      requested,
    ).classification;
    if (
      classification === "internal" &&
      !attested.has(entry.eventId) &&
      isDocumentWorkRequest(entry.message.content, undefined)
    ) {
      classification = "restricted";
    }
    if (!isHigherClassification(classification, entry.message.sensitivity)) {
      continue;
    }
    conversation.correctMessage(
      input.scope,
      input.conversationId,
      entry.eventId,
      { ...entry.message, sensitivity: classification },
      "R1 trusted-main classification repair",
    );
    correctedEventIds.push(entry.eventId);
  }

  if (correctedEventIds.length > 0) {
    input.founderState.saveConversation(conversation, input.conversationId);
  }
  return { conversation, correctedEventIds };
}

function isHigherClassification(
  candidate: DataClassification,
  current: DataClassification,
): boolean {
  const rank: Readonly<Record<DataClassification, number>> = {
    public: 0,
    internal: 1,
    confidential: 2,
    restricted: 3,
  };
  return rank[candidate] > rank[current];
}
