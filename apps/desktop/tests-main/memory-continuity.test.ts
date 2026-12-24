import assert from "node:assert/strict";
import test from "node:test";

import { ConversationMemoryService } from "../src/main/conversation-memory.js";
import {
  rtPromoteCheckpointDecisions,
  rtSaveMemoryCandidates,
} from "../src/main/founder-runtime-memory.js";

test("ConversationMemoryService.proposeMemories allows confidential only on local models and blocks incognito", async () => {
  let calls = 0;
  const seenLocalOnly: Array<boolean | undefined> = [];
  const memory = new ConversationMemoryService({
    complete: async (input: { readonly localOnly?: boolean }) => {
      calls += 1;
      seenLocalOnly.push(input.localOnly);
      return {
        modelId: "qwen3:8b",
        providerId: "ollama",
        text: JSON.stringify({
          memories: [
            {
              category: "fact",
              text: "Owner works on confidential project Phoenix.",
            },
          ],
        }),
      };
    },
    deterministicFallback: false,
    scope: { tenantId: "t1", userId: "u1", workspaceId: "w1" },
    store: {} as never,
  } as never);

  // Blocked on cloud route for confidential
  const cloudBlocked = await memory.proposeMemories(
    "I am working on confidential project Phoenix.",
    "confidential",
    { allowConfidentialLocalOnly: false },
  );
  assert.equal(cloudBlocked.length, 0);
  assert.equal(calls, 0);

  // Blocked in incognito even on local route
  const incognitoBlocked = await memory.proposeMemories(
    "I am working on confidential project Phoenix.",
    "confidential",
    { allowConfidentialLocalOnly: true, incognito: true },
  );
  assert.equal(incognitoBlocked.length, 0);
  assert.equal(calls, 0);

  // Allowed on local model for non-incognito confidential turn, enforcing localOnly: true
  const localAllowed = await memory.proposeMemories(
    "I am working on confidential project Phoenix.",
    "confidential",
    { allowConfidentialLocalOnly: true },
  );
  assert.equal(localAllowed.length, 1);
  assert.equal(calls, 1);
  assert.deepEqual(seenLocalOnly, [true]);
});

test("F01: rtSaveMemoryCandidates and rtPromoteCheckpointDecisions preserve confidential sensitivity", () => {
  const remembered: Array<{
    readonly candidate: { readonly sensitivity?: string };
  }> = [];
  const fakeMemory = {
    indexableRecords: () => [],
    remember: (input: {
      readonly candidate: { readonly sensitivity?: string };
    }) => {
      remembered.push(input);
      return { decision: "accepted", reconciliationAction: "CREATE" };
    },
    exportState: () => ({ records: [] }),
  };
  const fakeCtx = {
    state: {
      founderState: {
        listProjectDecisions: () => [],
        loadMemory: () => fakeMemory,
        loadVectorCache: () => [],
        saveMemory: () => undefined,
        saveVectorCache: () => undefined,
        saveProjectDecision: () => undefined,
      },
      localEmbedder: {
        status: () => ({ dimensions: 0, modelId: "local" }),
      },
      now: () => Date.parse("2026-12-20T01:00:00.000Z"),
      projectId: "proj_conf",
      session: {
        scope: { tenantId: "t1", userId: "u1", workspaceId: "w1" },
      },
    },
  };

  rtSaveMemoryCandidates(
    fakeCtx as never,
    [{ category: "fact", text: "Confidential board target is £12m." }],
    "confidential",
  );
  rtPromoteCheckpointDecisions(
    fakeCtx as never,
    ["Keep project Phoenix strictly confidential until Q3."],
    "confidential",
  );
  assert.equal(remembered.length, 2);
  assert.equal(remembered[0]?.candidate.sensitivity, "confidential");
  assert.equal(remembered[1]?.candidate.sensitivity, "confidential");
});
