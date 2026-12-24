import {
  assertChatRunSourceLocatorV1,
  type ChatRunSourceLocatorV1,
} from "./chat-run-v1.js";
import {
  assertChatLoopConversationAnchorV1,
  type ChatLoopConversationAnchorV1,
} from "./chat-loop-v1.js";
import type { DataClassification } from "./memory.js";
import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

/** Separate from the closed chat-loop V1 event set so rollback readers ignore it. */
export const PUBLIC_EVIDENCE_RECEIPT_V1_CONTRACT_VERSION =
  "2026-09-13" as const;

export type PublicEvidenceReceiptEventTypeV1 =
  "evidence.recorded" | "run.completed" | "run.prepared";

export type PublicEvidenceReceiptStateV1 =
  "completed" | "evidence_recorded" | "preparing";

export interface PublicEvidenceReceiptSourceV1 {
  readonly citationClass: "fetch" | "search";
  readonly locator: ChatRunSourceLocatorV1;
  readonly permissionStatus: "active";
  readonly title: string;
}

export type PublicEvidenceReceiptPayloadV1 =
  | {
      readonly kind: "run.prepared";
      readonly userAnchor: ChatLoopConversationAnchorV1;
    }
  | {
      readonly evidenceManifestHash: string;
      readonly kind: "evidence.recorded";
      readonly resultClassification: "public";
      readonly sources: readonly PublicEvidenceReceiptSourceV1[];
    }
  | {
      readonly assistantAnchor: ChatLoopConversationAnchorV1;
      readonly completionHash: string;
      readonly finalClassification: DataClassification;
      readonly kind: "run.completed";
    };

export interface PublicEvidenceReceiptEventV1 {
  readonly contractVersion: typeof PUBLIC_EVIDENCE_RECEIPT_V1_CONTRACT_VERSION;
  readonly conversationId: string;
  readonly eventHash: string;
  readonly id: string;
  readonly occurredAt: string;
  readonly parentChatAttemptId: string;
  readonly parentChatRunId: string;
  readonly payload: PublicEvidenceReceiptPayloadV1;
  readonly previousHash?: string;
  readonly receiptRunId: string;
  readonly scope: CanonicalScopeV2;
  readonly sequence: number;
  readonly state: PublicEvidenceReceiptStateV1;
  readonly taskId: string;
  readonly type: PublicEvidenceReceiptEventTypeV1;
}

const EVENT_TYPES: readonly PublicEvidenceReceiptEventTypeV1[] = [
  "evidence.recorded",
  "run.completed",
  "run.prepared",
];
const STATES: readonly PublicEvidenceReceiptStateV1[] = [
  "completed",
  "evidence_recorded",
  "preparing",
];

export function assertPublicEvidenceReceiptEventV1(
  value: unknown,
): asserts value is PublicEvidenceReceiptEventV1 {
  if (!isRecord(value)) {
    throw new TypeError("Public evidence receipt event is required.");
  }
  assertExactKeys(
    value,
    [
      "contractVersion",
      "conversationId",
      "eventHash",
      "id",
      "occurredAt",
      "parentChatAttemptId",
      "parentChatRunId",
      "payload",
      "previousHash",
      "receiptRunId",
      "scope",
      "sequence",
      "state",
      "taskId",
      "type",
    ],
    "Public evidence receipt event",
  );
  if (value.contractVersion !== PUBLIC_EVIDENCE_RECEIPT_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported public evidence receipt contract.");
  }
  for (const key of [
    "conversationId",
    "id",
    "parentChatAttemptId",
    "parentChatRunId",
    "receiptRunId",
    "taskId",
  ] as const) {
    assertIdentifier(value[key], `Public evidence receipt ${key}`);
  }
  assertCanonicalScopeV2(value.scope, "Public evidence receipt scope");
  assertTimestamp(value.occurredAt, "Public evidence receipt occurredAt");
  assertPositiveInteger(value.sequence, "Public evidence receipt sequence");
  assertSha256(value.eventHash, "Public evidence receipt eventHash");
  if (value.previousHash !== undefined) {
    assertSha256(value.previousHash, "Public evidence receipt previousHash");
  } else if (value.sequence !== 1) {
    throw new TypeError("Only the first receipt event may omit previousHash.");
  }
  if (!EVENT_TYPES.includes(value.type as PublicEvidenceReceiptEventTypeV1)) {
    throw new TypeError("Public evidence receipt type is unsupported.");
  }
  if (!STATES.includes(value.state as PublicEvidenceReceiptStateV1)) {
    throw new TypeError("Public evidence receipt state is unsupported.");
  }
  assertPublicEvidenceReceiptPayloadV1(
    value.payload,
    value.type as PublicEvidenceReceiptEventTypeV1,
  );
}

export function assertPublicEvidenceReceiptSourceV1(
  value: unknown,
): asserts value is PublicEvidenceReceiptSourceV1 {
  if (!isRecord(value)) {
    throw new TypeError("Public evidence receipt source is required.");
  }
  assertExactKeys(
    value,
    ["citationClass", "locator", "permissionStatus", "title"],
    "Public evidence receipt source",
  );
  if (value.citationClass !== "search" && value.citationClass !== "fetch") {
    throw new TypeError("Public evidence receipt citation class is invalid.");
  }
  if (value.permissionStatus !== "active") {
    throw new TypeError("Public evidence receipt source must be active.");
  }
  assertChatRunSourceLocatorV1(value.locator);
  if ((value.locator as ChatRunSourceLocatorV1).kind !== "public_web") {
    throw new TypeError("Public evidence receipt source must be public web.");
  }
  assertPublicHttpsLocator(
    (value.locator as ChatRunSourceLocatorV1).displayLocator,
  );
  if (
    typeof value.title !== "string" ||
    !value.title.trim() ||
    value.title.length > 300 ||
    Array.from(value.title).some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 31 || codePoint === 127;
    })
  ) {
    throw new TypeError("Public evidence receipt title is invalid.");
  }
}

function assertPublicHttpsLocator(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("Public evidence receipt locator is invalid.");
  }
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/u, "");
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  const octets = ipv4?.slice(1).map(Number);
  const privateIpv4 = Boolean(
    octets &&
    (octets.some((octet) => octet > 255) ||
      octets[0] === 10 ||
      octets[0] === 127 ||
      octets[0] === 0 ||
      octets[0]! >= 224 ||
      (octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127) ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
      (octets[0] === 192 && octets[1] === 0) ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 192 && octets[1] === 88 && octets[2] === 99) ||
      (octets[0] === 198 && octets[1]! >= 18 && octets[1]! <= 19) ||
      (octets[0] === 198 && octets[1] === 51 && octets[2] === 100) ||
      (octets[0] === 203 && octets[1] === 0 && octets[2] === 113)),
  );
  const ipv6Literal = host.includes(":");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    ipv6Literal ||
    privateIpv4
  ) {
    throw new TypeError("Public evidence receipt locator is not public HTTPS.");
  }
}

function assertPublicEvidenceReceiptPayloadV1(
  value: unknown,
  type: PublicEvidenceReceiptEventTypeV1,
): asserts value is PublicEvidenceReceiptPayloadV1 {
  if (!isRecord(value) || value.kind !== type) {
    throw new TypeError("Public evidence receipt payload is invalid.");
  }
  switch (type) {
    case "run.prepared":
      assertExactKeys(value, ["kind", "userAnchor"], type);
      assertChatLoopConversationAnchorV1(value.userAnchor);
      return;
    case "evidence.recorded": {
      assertExactKeys(
        value,
        ["evidenceManifestHash", "kind", "resultClassification", "sources"],
        type,
      );
      assertSha256(
        value.evidenceManifestHash,
        "Public evidence receipt manifest hash",
      );
      if (value.resultClassification !== "public") {
        throw new TypeError(
          "Public evidence receipt classification is invalid.",
        );
      }
      if (
        !Array.isArray(value.sources) ||
        value.sources.length === 0 ||
        value.sources.length > 64
      ) {
        throw new TypeError("Public evidence receipt sources are invalid.");
      }
      value.sources.forEach(assertPublicEvidenceReceiptSourceV1);
      const keys = value.sources.map((source) => {
        const typed = source as PublicEvidenceReceiptSourceV1;
        return [
          typed.locator.sourceId,
          typed.locator.versionId,
          typed.locator.checksum,
          typed.locator.displayLocator,
        ].join("\u0000");
      });
      if (new Set(keys).size !== keys.length) {
        throw new TypeError("Public evidence receipt sources must be unique.");
      }
      return;
    }
    case "run.completed":
      assertExactKeys(
        value,
        ["assistantAnchor", "completionHash", "finalClassification", "kind"],
        type,
      );
      assertChatLoopConversationAnchorV1(value.assistantAnchor);
      assertSha256(value.completionHash, "Public evidence completion hash");
      if (
        value.finalClassification !== "public" &&
        value.finalClassification !== "internal" &&
        value.finalClassification !== "confidential" &&
        value.finalClassification !== "restricted"
      ) {
        throw new TypeError("Public evidence final classification is invalid.");
      }
  }
}
