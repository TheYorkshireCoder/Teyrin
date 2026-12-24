import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { CanonicalScopeV2 } from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";

import { repairConversationClassifications } from "../src/main/conversation-classification-repair.js";

const scope: CanonicalScopeV2 = {
  tenantId: "tenant_r1",
  userId: "user_r1",
  workspaceId: "workspace_r1",
};

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-r1-repair-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "founder-alpha",
  });
  return {
    close() {
      store.close();
      rmSync(directory, { force: true, recursive: true });
    },
    repository: new FounderStateRepository(store, scope),
  };
}

test("repairs legacy underclassified and ambiguous document turns idempotently", () => {
  const { close, repository } = fixture();
  const conversationId = "conversation_legacy";
  const conversation = repository.loadConversation(conversationId);
  conversation.addMessage(scope, conversationId, {
    content: "Create a Word document for password: fixture-secret.",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  conversation.addMessage(scope, conversationId, {
    content: "Create a Word document for the onboarding plan.",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  repository.saveConversation(conversation, conversationId);

  const first = repairConversationClassifications({
    conversationId,
    founderState: repository,
    scope,
  });
  assert.equal(first.correctedEventIds.length, 2);
  assert.deepEqual(
    first.conversation
      .project(scope, conversationId)
      .map((entry) => entry.message.sensitivity),
    ["restricted", "restricted"],
  );
  assert.equal(
    repairConversationClassifications({
      conversationId,
      founderState: repository,
      scope,
    }).correctedEventIds.length,
    0,
  );
  close();
});

test("keeps a fixed attested internal document turn internal", () => {
  const { close, repository } = fixture();
  const conversationId = "conversation_fixed";
  const conversation = repository.loadConversation(conversationId);
  const event = conversation.addMessage(scope, conversationId, {
    content: "Create a Word document for the onboarding plan.",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  repository.saveConversationWithClassificationAttestations(
    conversation,
    conversationId,
    [event.id],
  );

  const result = repairConversationClassifications({
    conversationId,
    founderState: repository,
    scope,
  });
  assert.equal(result.correctedEventIds.length, 0);
  assert.equal(
    result.conversation.project(scope, conversationId)[0]?.message.sensitivity,
    "internal",
  );
  close();
});

test("repairs an unattested turn written after an earlier fixed save", () => {
  const { close, repository } = fixture();
  const conversationId = "conversation_downgrade";
  const fixed = repository.loadConversation(conversationId);
  const fixedEvent = fixed.addMessage(scope, conversationId, {
    content: "Create a Word document for the onboarding plan.",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  repository.saveConversationWithClassificationAttestations(
    fixed,
    conversationId,
    [fixedEvent.id],
  );
  const downgraded = repository.loadConversation(conversationId);
  downgraded.addMessage(scope, conversationId, {
    content: "Create a Word document for password: later-secret.",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  repository.saveConversation(downgraded, conversationId);

  const result = repairConversationClassifications({
    conversationId,
    founderState: repository,
    scope,
  });
  assert.deepEqual(
    result.conversation
      .project(scope, conversationId)
      .map((entry) => entry.message.sensitivity),
    ["internal", "restricted"],
  );
  close();
});
