import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CHAT_RUN_V1_CONTRACT_VERSION,
  assertChatRunRecordV1,
} from "./chat-run-v1.js";
import {
  AUTO_ROUTE_CHOICES_V1,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  LEGACY_AUTO_ROUTE_CHOICES_V1,
  ROUTE_CHOICE_V1_CONTRACT_VERSION,
  assertDesktopChatRequestV2,
  decodeModelRouteChoiceV1,
  formatDefaultAutoLabel,
} from "./desktop-chat-v2.js";

const now = "2026-09-12T10:00:00.000Z";
function preparedRun() {
  return {
    attempts: [
      {
        artifactLocators: [],
        attemptId: "attempt_1",
        checkpointSequence: 0,
        createdAt: now,
        leaseStatus: "not_started" as const,
        partialText: "",
        partialTextTruncated: false,
        requestId: "request_1",
        sourceLocators: [],
        status: "prepared" as const,
        streamId: "stream_1",
        taskId: "task_1",
        updatedAt: now,
      },
    ],
    contractVersion: CHAT_RUN_V1_CONTRACT_VERSION,
    conversationId: "conversation_1",
    createdAt: now,
    recordHash: "a".repeat(64),
    request: {
      inputClassification: "internal" as const,
      modelRoute: "auto",
      promptDigest: "b".repeat(64),
    },
    revision: 1,
    runId: "run_1",
    scope: {
      tenantId: "tenant_1",
      userId: "user_1",
      workspaceId: "workspace_1",
    },
    status: "active" as const,
    updatedAt: now,
    userEventDigest: "c".repeat(64),
    userEventId: "event_1",
  };
}
test("accepts an initial prepared run", () =>
  assert.doesNotThrow(() => assertChatRunRecordV1(preparedRun())));
test("requires a settled attempt before retry", () => {
  const run = preparedRun();
  assert.throws(() =>
    assertChatRunRecordV1({
      ...run,
      attempts: [
        {
          ...run.attempts[0],
          completedAt: now,
          leaseStatus: "active",
          safeErrorCode: "cancelled",
          status: "cancelled",
        },
      ],
      status: "retryable",
    }),
  );
});
test("rejects identity reuse", () => {
  const run = preparedRun();
  const terminal = {
    ...run.attempts[0],
    completedAt: now,
    leaseStatus: "settled" as const,
    status: "failed" as const,
  };
  assert.throws(() =>
    assertChatRunRecordV1({
      ...run,
      attempts: [terminal, { ...run.attempts[0], status: "running" }],
      previousRecordHash: run.recordHash,
      recordHash: "d".repeat(64),
      revision: 2,
    }),
  );
});
test("bounds partial output and requires checkpoint digests", () => {
  const run = preparedRun();
  assert.throws(() =>
    assertChatRunRecordV1({
      ...run,
      attempts: [
        {
          ...run.attempts[0],
          checkpointSequence: 1,
          leaseStatus: "active",
          status: "running",
        },
      ],
    }),
  );
  assert.throws(() =>
    assertChatRunRecordV1({
      ...run,
      attempts: [{ ...run.attempts[0], partialText: "x".repeat(65_537) }],
    }),
  );
});

test("accepts the bounded safe request snapshot used by retry", () => {
  const run = preparedRun();
  assert.doesNotThrow(() =>
    assertChatRunRecordV1({
      ...run,
      request: {
        ...run.request,
        intent: "research",
        modelId: "vendor/model-v1",
        researchProviderId: "tavily",
      },
    }),
  );
});

test("rejects artifact task drift and more than four attempts", () => {
  const run = preparedRun();
  assert.throws(() =>
    assertChatRunRecordV1({
      ...run,
      attempts: [
        {
          ...run.attempts[0],
          artifactLocators: [
            {
              artifactId: "artifact_1",
              contentHash: "d".repeat(64),
              taskId: "task_other",
              versionId: "version_1",
            },
          ],
        },
      ],
    }),
  );
  assert.throws(() =>
    assertChatRunRecordV1({
      ...run,
      attempts: Array.from({ length: 5 }, (_, index) => ({
        ...run.attempts[0],
        attemptId: `attempt_${index}`,
        requestId: `request_${index}`,
        streamId: `stream_${index}`,
        taskId: `task_${index}`,
      })),
    }),
  );
});

test("publishes a closed bounded run schema", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL("../schemas/chat-run-v1.schema.json", import.meta.url),
      "utf8",
    ),
  ) as {
    readonly additionalProperties?: boolean;
    readonly properties?: {
      readonly attempts?: { readonly maxItems?: number };
    };
    readonly $defs?: Record<
      string,
      { readonly additionalProperties?: boolean }
    >;
  };
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties?.attempts?.maxItems, 4);
  for (const name of [
    "artifactLocator",
    "attempt",
    "request",
    "scope",
    "sourceLocator",
  ]) {
    assert.equal(schema.$defs?.[name]?.additionalProperties, false, name);
  }
});

test("accepts bare auto and all 5 legacy prefixed routes across chat run and desktop chat contracts", () => {
  assert.equal(LEGACY_AUTO_ROUTE_CHOICES_V1.length, 5);
  assert.deepEqual(AUTO_ROUTE_CHOICES_V1, [
    "auto",
    "auto:economy",
    "auto:balanced",
    "auto:maximum",
    "auto:local",
    "auto:custom",
  ]);
  for (const route of AUTO_ROUTE_CHOICES_V1) {
    const run = preparedRun();
    assert.doesNotThrow(
      () =>
        assertChatRunRecordV1({
          ...run,
          request: { ...run.request, modelRoute: route },
        }),
      route,
    );
    assert.doesNotThrow(
      () =>
        assertDesktopChatRequestV2({
          contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
          conversationId: "conversation_1",
          modelRoute: route,
          prompt: "Check route contract",
        }),
      route,
    );
  }
});

test("strict versioned route decoder labels bare auto, separates model IDs, and fails closed on unknown values", () => {
  assert.equal(formatDefaultAutoLabel("balanced"), "Use default · Balanced");
  assert.equal(
    formatDefaultAutoLabel("maximum_quality"),
    "Use default · Maximum",
  );
  assert.equal(
    formatDefaultAutoLabel("cheapest_verified"),
    "Use default · Economy",
  );
  assert.equal(
    formatDefaultAutoLabel("local_only"),
    "Use default · Local only",
  );
  assert.equal(formatDefaultAutoLabel("custom"), "Use default · Custom");

  const bareBalanced = decodeModelRouteChoiceV1("auto", {
    effectivePreset: "balanced",
  });
  assert.equal(bareBalanced.contractVersion, ROUTE_CHOICE_V1_CONTRACT_VERSION);
  assert.equal(bareBalanced.kind, "auto_default");
  assert.equal(bareBalanced.displayLabel, "Use default · Balanced");

  const bareMaximum = decodeModelRouteChoiceV1("auto", {
    effectivePreset: "maximum_quality",
  });
  assert.equal(bareMaximum.displayLabel, "Use default · Maximum");

  assert.equal(decodeModelRouteChoiceV1("auto:economy").kind, "auto_preset");
  assert.deepEqual(decodeModelRouteChoiceV1("auto:local"), {
    contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
    displayLabel: "Local only",
    kind: "auto_local",
    localOnly: true,
    raw: "auto:local",
    usesDefaultPreset: false,
  });
  assert.deepEqual(decodeModelRouteChoiceV1("auto:custom"), {
    approach: "custom",
    contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
    displayLabel: "Custom",
    kind: "auto_custom",
    raw: "auto:custom",
    usesDefaultPreset: false,
  });

  // Explicit provider IDs allowed only when allowlisted, with modelId kept separate
  const explicit = decodeModelRouteChoiceV1("openai", {
    allowlist: new Set(["openai", "ollama"]),
    modelId: "gpt-5.2",
  });
  assert.equal(explicit.kind, "provider");
  if (explicit.kind === "provider") {
    assert.equal(explicit.providerId, "openai");
    assert.equal(explicit.modelId, "gpt-5.2");
  }

  for (const invalid of [
    "",
    " auto ",
    "AUTO",
    "auto:",
    "auto:turbo",
    "auto:BALANCED",
    "auto:balanced:extra",
    "openai/gpt-5.2",
    "anthropic:claude-3",
    "rogue-provider",
  ]) {
    assert.throws(
      () =>
        decodeModelRouteChoiceV1(invalid, {
          allowlist: new Set(["openai", "ollama"]),
        }),
      TypeError,
      `expected ${JSON.stringify(invalid)} to fail closed`,
    );
  }

  // Chat run and desktop chat contracts reject unknown auto:* values
  for (const invalid of [
    "auto:turbo",
    "auto:",
    "auto:BALANCED",
    "openai/gpt-5",
  ]) {
    const run = preparedRun();
    assert.throws(() =>
      assertChatRunRecordV1({
        ...run,
        request: { ...run.request, modelRoute: invalid },
      }),
    );
    assert.throws(() =>
      assertDesktopChatRequestV2({
        contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
        conversationId: "conversation_1",
        modelRoute: invalid,
        prompt: "Check route rejection",
      }),
    );
  }
});
