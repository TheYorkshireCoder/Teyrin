import { createHash } from "node:crypto";

import {
  PUBLIC_EVIDENCE_RECEIPT_V1_CONTRACT_VERSION,
  assertPublicEvidenceReceiptEventV1,
  assertPublicEvidenceReceiptSourceV1,
  type CanonicalScopeV2,
  type ChatLoopConversationAnchorV1,
  type ChatLoopEventV1,
  type ChatRunSourceLocatorV1,
  type ConversationProjectionMessage,
  type DataClassification,
  type PublicEvidenceReceiptEventTypeV1,
  type PublicEvidenceReceiptEventV1,
  type PublicEvidenceReceiptPayloadV1,
  type PublicEvidenceReceiptSourceV1,
  type PublicEvidenceReceiptStateV1,
} from "@teyrin/contracts";
import {
  type LocalStateStore,
  type LocalStateTransaction,
  stableJson,
} from "@teyrin/local-state";

const EVENT_TABLE = "public_evidence_receipt_events_v1";
const INDEX_TABLE = "public_evidence_receipt_index_v1";
const CLASSIFICATION_ORDER: Record<DataClassification, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

export interface RecordPublicEvidenceReceiptInputV1 {
  readonly assistantMessage: ConversationProjectionMessage;
  readonly conversationId: string;
  readonly finalClassification: DataClassification;
  readonly occurredAt: string;
  readonly parentChatAttemptId: string;
  readonly parentChatRunId: string;
  readonly parentInputClassification: DataClassification;
  readonly scope: CanonicalScopeV2;
  readonly sources: readonly PublicEvidenceReceiptSourceV1[];
  readonly taskId: string;
  readonly userMessage: ConversationProjectionMessage;
}

export interface VerifyPublicEvidenceReceiptInputV1 {
  readonly activeMessages: readonly ConversationProjectionMessage[];
  readonly conversationId: string;
  readonly parentAttemptId: string;
  readonly parentAttemptStatus: string;
  readonly parentInputClassification: DataClassification;
  readonly parentRunId: string;
  readonly parentRunStatus: string;
  readonly parentSourceLocators: readonly ChatRunSourceLocatorV1[];
  readonly scope: CanonicalScopeV2;
  readonly taskId: string;
  readonly userEventDigest: string;
  readonly userEventId: string;
}

export interface VerifiedPublicChatLoopSourceV1 {
  readonly classification: DataClassification;
  readonly locator: ChatRunSourceLocatorV1;
}

/** Immutable supporting proof for direct, main-owned public research results. */
export class PublicEvidenceReceiptStoreV1 {
  public constructor(private readonly localState: LocalStateStore) {}

  public recordInTransaction(
    transaction: LocalStateTransaction,
    input: RecordPublicEvidenceReceiptInputV1,
  ): readonly PublicEvidenceReceiptEventV1[] {
    input.sources.forEach(assertPublicEvidenceReceiptSourceV1);
    if (input.userMessage.message.role !== "user") {
      throw new TypeError("Public evidence receipt requires a user anchor.");
    }
    if (input.assistantMessage.message.role !== "assistant") {
      throw new TypeError(
        "Public evidence receipt requires an assistant anchor.",
      );
    }
    if (
      input.userMessage.eventId === input.assistantMessage.eventId ||
      input.userMessage.sequence >= input.assistantMessage.sequence
    ) {
      throw new TypeError("Public evidence receipt anchors are out of order.");
    }
    if (
      CLASSIFICATION_ORDER[input.finalClassification] <
      Math.max(
        CLASSIFICATION_ORDER[input.parentInputClassification],
        CLASSIFICATION_ORDER[input.assistantMessage.message.sensitivity],
      )
    ) {
      throw new TypeError("Public evidence receipt classification downgraded.");
    }
    const receiptRunId = receiptRunIdFor(input);
    const existing = transaction
      .list<PublicEvidenceReceiptEventV1>(
        EVENT_TABLE,
        input.scope,
        receiptRunId,
      )
      .map((row) => row.payload);
    if (existing.length > 0) {
      assertPublicEvidenceReceiptChainV1(existing);
      const expected = buildReceiptEvents(input, receiptRunId);
      if (
        stableJson(existing.map(withoutReceiptEventHash)) !==
        stableJson(expected.map(withoutReceiptEventHash))
      ) {
        throw new TypeError(
          "Public evidence receipt conflicts with the completed parent attempt.",
        );
      }
      return existing;
    }

    const events = buildReceiptEvents(input, receiptRunId);
    for (const event of events) {
      transaction.write({
        idempotencyKey: `${receiptRunId}.${event.type}`,
        payload: event,
        resourceId: receiptRunId,
        scope: input.scope,
        sequence: event.sequence,
        table: EVENT_TABLE,
      });
    }
    const index =
      transaction.latestHistory<readonly string[]>(
        INDEX_TABLE,
        input.scope,
        input.conversationId,
      )?.payload ?? [];
    if (!index.includes(receiptRunId)) {
      transaction.appendHistory({
        payload: [...index, receiptRunId],
        resourceId: input.conversationId,
        scope: input.scope,
        table: INDEX_TABLE,
      });
    }
    return events;
  }

  public eventsForConversation(
    scope: CanonicalScopeV2,
    conversationId: string,
  ): readonly (readonly PublicEvidenceReceiptEventV1[])[] {
    const ids =
      this.localState.latestHistory<readonly string[]>(
        INDEX_TABLE,
        scope,
        conversationId,
      )?.payload ?? [];
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) {
      throw new TypeError("Public evidence receipt index is invalid.");
    }
    return ids.map((receiptRunId) => {
      if (typeof receiptRunId !== "string") {
        throw new TypeError("Public evidence receipt index entry is invalid.");
      }
      const events = this.localState
        .list<PublicEvidenceReceiptEventV1>(EVENT_TABLE, scope, receiptRunId)
        .map((row) => row.payload);
      assertPublicEvidenceReceiptChainV1(events);
      return events;
    });
  }

  public verifiedSourcesForParent(
    input: VerifyPublicEvidenceReceiptInputV1,
  ): readonly PublicEvidenceReceiptSourceV1[] {
    if (
      input.parentRunStatus !== "completed" ||
      input.parentAttemptStatus !== "completed"
    ) {
      return [];
    }
    const expectedPublicLocators = input.parentSourceLocators.filter(
      (locator) => locator.kind === "public_web",
    );
    if (expectedPublicLocators.length === 0) return [];

    const expectedReceiptRunId = receiptRunIdFor({
      conversationId: input.conversationId,
      parentChatAttemptId: input.parentAttemptId,
      parentChatRunId: input.parentRunId,
      scope: input.scope,
      taskId: input.taskId,
    });

    const index =
      this.localState.latestHistory<readonly string[]>(
        INDEX_TABLE,
        input.scope,
        input.conversationId,
      )?.payload ?? [];
    if (!Array.isArray(index) || !index.includes(expectedReceiptRunId)) {
      return [];
    }

    const events = this.localState
      .list<PublicEvidenceReceiptEventV1>(
        EVENT_TABLE,
        input.scope,
        expectedReceiptRunId,
      )
      .map((row) => row.payload);

    if (events.length === 0) return [];
    assertPublicEvidenceReceiptChainV1(events);

    const prepared = events[0]!;
    const evidence = events[1]!;
    const completed = events[2]!;
    if (
      prepared.parentChatRunId !== input.parentRunId ||
      prepared.parentChatAttemptId !== input.parentAttemptId ||
      prepared.taskId !== input.taskId ||
      prepared.payload.kind !== "run.prepared" ||
      evidence.payload.kind !== "evidence.recorded" ||
      completed.payload.kind !== "run.completed"
    ) {
      return [];
    }
    const preparedPayload = prepared.payload;
    const evidencePayload = evidence.payload;
    const completedPayload = completed.payload;
    const user = input.activeMessages.find(
      (entry) => entry.eventId === preparedPayload.userAnchor.eventId,
    );
    const assistant = input.activeMessages.find(
      (entry) => entry.eventId === completedPayload.assistantAnchor.eventId,
    );
    if (
      !user ||
      user.message.role !== "user" ||
      user.eventId !== input.userEventId ||
      user.eventHash !== input.userEventDigest ||
      !isActiveAnchor(preparedPayload.userAnchor, user) ||
      !assistant ||
      assistant.message.role !== "assistant" ||
      !isActiveAnchor(completedPayload.assistantAnchor, assistant) ||
      completedPayload.completionHash !==
        sha256(stableJson(assistant.message)) ||
      CLASSIFICATION_ORDER[completedPayload.finalClassification] <
        Math.max(
          CLASSIFICATION_ORDER[input.parentInputClassification],
          CLASSIFICATION_ORDER[assistant.message.sensitivity],
          CLASSIFICATION_ORDER[evidencePayload.resultClassification],
        )
    ) {
      return [];
    }
    const receiptLocators = evidencePayload.sources.map(
      (source) => source.locator,
    );
    if (
      stableJson(receiptLocators) !== stableJson(expectedPublicLocators) ||
      stableJson(assistant.message.sourcePointers) !==
        stableJson(
          input.parentSourceLocators.map((locator) => ({
            checksum: locator.checksum,
            locator: locator.displayLocator,
            sourceId: locator.sourceId,
            versionId: locator.versionId,
          })),
        )
    ) {
      return [];
    }
    return evidencePayload.sources;
  }
}

export function assertPublicEvidenceReceiptChainV1(
  events: readonly PublicEvidenceReceiptEventV1[],
): void {
  if (events.length !== 3) {
    throw new TypeError(
      "Public evidence receipt must contain exactly three events.",
    );
  }
  const expected = [
    ["run.prepared", "preparing"],
    ["evidence.recorded", "evidence_recorded"],
    ["run.completed", "completed"],
  ] as const;
  for (const [index, event] of events.entries()) {
    assertPublicEvidenceReceiptEventV1(event);
    if (
      event.sequence !== index + 1 ||
      event.type !== expected[index]![0] ||
      event.state !== expected[index]![1] ||
      event.payload.kind !== event.type
    ) {
      throw new TypeError("Public evidence receipt sequence is invalid.");
    }
    const first = events[0]!;
    if (
      event.scope.tenantId !== first.scope.tenantId ||
      event.scope.userId !== first.scope.userId ||
      event.scope.workspaceId !== first.scope.workspaceId ||
      event.conversationId !== first.conversationId ||
      event.parentChatRunId !== first.parentChatRunId ||
      event.parentChatAttemptId !== first.parentChatAttemptId ||
      event.receiptRunId !== first.receiptRunId ||
      event.taskId !== first.taskId ||
      (index > 0 && event.previousHash !== events[index - 1]!.eventHash) ||
      event.eventHash !== sha256(stableJson(withoutReceiptEventHash(event)))
    ) {
      throw new TypeError("Public evidence receipt chain is invalid.");
    }
  }
  const prepared = events[0]!;
  const evidence = events[1]!.payload;
  const completed = events[2]!.payload;
  if (
    prepared.previousHash !== undefined ||
    prepared.payload.kind !== "run.prepared" ||
    prepared.payload.userAnchor.conversationId !== prepared.conversationId ||
    completed.kind !== "run.completed" ||
    completed.assistantAnchor.conversationId !== prepared.conversationId
  ) {
    throw new TypeError("Public evidence receipt anchors are invalid.");
  }
  if (
    prepared.receiptRunId !==
    receiptRunIdFor({
      conversationId: prepared.conversationId,
      parentChatAttemptId: prepared.parentChatAttemptId,
      parentChatRunId: prepared.parentChatRunId,
      scope: prepared.scope,
      taskId: prepared.taskId,
    })
  ) {
    throw new TypeError("Public evidence receipt identity is invalid.");
  }
  if (
    evidence.kind !== "evidence.recorded" ||
    evidence.evidenceManifestHash !== evidenceManifestHash(evidence.sources)
  ) {
    throw new TypeError("Public evidence receipt manifest is invalid.");
  }
  if (
    CLASSIFICATION_ORDER[completed.finalClassification] <
    CLASSIFICATION_ORDER[evidence.resultClassification]
  ) {
    throw new TypeError("Public evidence receipt completion is invalid.");
  }
}

export function verifiedPublicChatLoopSourcesForParentV1(
  events: readonly ChatLoopEventV1[],
  input: VerifyPublicEvidenceReceiptInputV1,
): readonly VerifiedPublicChatLoopSourceV1[] {
  const prepared = events[0];
  const completed = events.at(-1);
  if (
    input.parentRunStatus !== "completed" ||
    input.parentAttemptStatus !== "completed" ||
    !prepared ||
    prepared.payload.kind !== "run.prepared" ||
    prepared.payload.parentChatRunId !== input.parentRunId ||
    prepared.payload.parentChatAttemptId !== input.parentAttemptId ||
    prepared.conversationId !== input.conversationId ||
    prepared.taskId !== input.taskId ||
    prepared.scope.tenantId !== input.scope.tenantId ||
    prepared.scope.userId !== input.scope.userId ||
    prepared.scope.workspaceId !== input.scope.workspaceId ||
    !completed ||
    completed.payload.kind !== "run.completed" ||
    completed.conversationId !== input.conversationId ||
    completed.taskId !== input.taskId
  ) {
    return [];
  }
  const preparedPayload = prepared.payload;
  const completedPayload = completed.payload;
  const user = input.activeMessages.find(
    (entry) => entry.eventId === preparedPayload.anchor.eventId,
  );
  const assistant = input.activeMessages.find(
    (entry) => entry.eventId === completedPayload.assistantAnchor.eventId,
  );
  const finalResponse = [...events]
    .reverse()
    .find((event) => event.payload.kind === "round.response_recorded");
  if (
    !user ||
    user.message.role !== "user" ||
    user.eventId !== input.userEventId ||
    user.eventHash !== input.userEventDigest ||
    preparedPayload.anchor.conversationId !== input.conversationId ||
    !isActiveAnchor(preparedPayload.anchor, user) ||
    !assistant ||
    assistant.message.role !== "assistant" ||
    completedPayload.assistantAnchor.conversationId !== input.conversationId ||
    !isActiveAnchor(completedPayload.assistantAnchor, assistant) ||
    !finalResponse ||
    finalResponse.payload.kind !== "round.response_recorded" ||
    completedPayload.completionHash !==
      sha256(stableJson(finalResponse.payload.completion)) ||
    assistant.message.content !==
      finalResponse.payload.completion.content
        .filter(
          (block): block is { readonly text: string; readonly type: "text" } =>
            block.type === "text",
        )
        .map((block) => block.text)
        .join("") ||
    stableJson(assistant.message.sourcePointers) !==
      stableJson(
        input.parentSourceLocators.map((locator) => ({
          checksum: locator.checksum,
          locator: locator.displayLocator,
          sourceId: locator.sourceId,
          versionId: locator.versionId,
        })),
      )
  ) {
    return [];
  }
  const evidence = events.flatMap((event) => {
    const payload = event.payload;
    return payload.kind === "tool.completed" || payload.kind === "tool.failed"
      ? (payload.sourceLocators ?? []).map((locator) => ({
          classification: payload.resultClassification,
          locator,
        }))
      : [];
  });
  const verified = input.parentSourceLocators
    .filter((locator) => locator.kind === "public_web")
    .flatMap((locator) => {
      const match = evidence.find(
        (candidate) =>
          candidate.locator.kind === "public_web" &&
          stableJson(candidate.locator) === stableJson(locator),
      );
      if (!match) return [];
      try {
        assertPublicEvidenceReceiptSourceV1({
          citationClass: "search",
          locator,
          permissionStatus: "active",
          title: "Verified public source",
        });
      } catch {
        return [];
      }
      return [match];
    });
  if (
    verified.length !==
      input.parentSourceLocators.filter(
        (locator) => locator.kind === "public_web",
      ).length ||
    CLASSIFICATION_ORDER[completedPayload.finalClassification] <
      Math.max(
        CLASSIFICATION_ORDER[input.parentInputClassification],
        CLASSIFICATION_ORDER[assistant.message.sensitivity],
        ...verified.map(
          (source) => CLASSIFICATION_ORDER[source.classification],
        ),
      )
  ) {
    return [];
  }
  return verified;
}

function buildReceiptEvents(
  input: RecordPublicEvidenceReceiptInputV1,
  receiptRunId: string,
): readonly PublicEvidenceReceiptEventV1[] {
  const payloads: readonly {
    readonly payload: PublicEvidenceReceiptPayloadV1;
    readonly state: PublicEvidenceReceiptStateV1;
    readonly type: PublicEvidenceReceiptEventTypeV1;
  }[] = [
    {
      payload: {
        kind: "run.prepared",
        userAnchor: anchorForProjection(
          input.conversationId,
          input.userMessage,
        ),
      },
      state: "preparing",
      type: "run.prepared",
    },
    {
      payload: {
        evidenceManifestHash: evidenceManifestHash(input.sources),
        kind: "evidence.recorded",
        resultClassification: "public",
        sources: [...input.sources],
      },
      state: "evidence_recorded",
      type: "evidence.recorded",
    },
    {
      payload: {
        assistantAnchor: anchorForProjection(
          input.conversationId,
          input.assistantMessage,
        ),
        completionHash: sha256(stableJson(input.assistantMessage.message)),
        finalClassification: input.finalClassification,
        kind: "run.completed",
      },
      state: "completed",
      type: "run.completed",
    },
  ];
  const events: PublicEvidenceReceiptEventV1[] = [];
  for (const [index, item] of payloads.entries()) {
    const withoutHash = {
      contractVersion: PUBLIC_EVIDENCE_RECEIPT_V1_CONTRACT_VERSION,
      conversationId: input.conversationId,
      id: `public_evidence_event_${sha256(`${receiptRunId}:${index + 1}`).slice(
        0,
        32,
      )}`,
      occurredAt: input.occurredAt,
      parentChatAttemptId: input.parentChatAttemptId,
      parentChatRunId: input.parentChatRunId,
      payload: item.payload,
      ...(events.length > 0 ? { previousHash: events.at(-1)!.eventHash } : {}),
      receiptRunId,
      scope: { ...input.scope },
      sequence: index + 1,
      state: item.state,
      taskId: input.taskId,
      type: item.type,
    };
    events.push({
      ...withoutHash,
      eventHash: sha256(stableJson(withoutHash)),
    });
  }
  assertPublicEvidenceReceiptChainV1(events);
  return events;
}

function anchorForProjection(
  conversationId: string,
  entry: ConversationProjectionMessage,
): ChatLoopConversationAnchorV1 {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") {
    throw new TypeError("Public evidence receipt anchor role is invalid.");
  }
  return {
    conversationId,
    eventHash: entry.eventHash,
    eventId: entry.eventId,
    messageDigest: sha256(stableJson(entry.message)),
    sequence: entry.sequence,
  };
}

function isActiveAnchor(
  anchor: ChatLoopConversationAnchorV1,
  entry: ConversationProjectionMessage,
): boolean {
  return (
    anchor.eventHash === entry.eventHash &&
    anchor.eventId === entry.eventId &&
    anchor.sequence === entry.sequence &&
    anchor.messageDigest === sha256(stableJson(entry.message))
  );
}

function evidenceManifestHash(
  sources: readonly PublicEvidenceReceiptSourceV1[],
): string {
  return sha256(
    stableJson({
      resultClassification: "public",
      sources,
    }),
  );
}

function receiptRunIdFor(
  input: Pick<
    RecordPublicEvidenceReceiptInputV1,
    | "conversationId"
    | "parentChatAttemptId"
    | "parentChatRunId"
    | "scope"
    | "taskId"
  >,
): string {
  return `public_evidence_receipt_${sha256(
    stableJson({
      conversationId: input.conversationId,
      parentChatAttemptId: input.parentChatAttemptId,
      parentChatRunId: input.parentChatRunId,
      purpose: "direct_public_evidence_v1",
      scope: input.scope,
      taskId: input.taskId,
    }),
  ).slice(0, 32)}`;
}

function withoutReceiptEventHash(
  event: PublicEvidenceReceiptEventV1,
): Omit<PublicEvidenceReceiptEventV1, "eventHash"> {
  const withoutHash: Record<string, unknown> = { ...event };
  delete withoutHash["eventHash"];
  return withoutHash as Omit<PublicEvidenceReceiptEventV1, "eventHash">;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
