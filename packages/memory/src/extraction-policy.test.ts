import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MEMORY_CONTRACT_VERSION,
  type MemoryAccessContext,
  type MemoryCandidateInput,
} from "@teyrin/contracts";

import {
  MEMORY_EXTRACTION_SYSTEM_PROMPT_V1,
  MemoryEngine,
  buildMemoryExtractionUserPromptV1,
  classifyMemorySavePolicyV1,
  compareMemoryTextsV1,
  findMemorySourceMessageV1,
  formatShortMemoryUsedLabelV1,
  parseMemoryExtractionResponseV1,
  resolveTemporalExpiryV1,
} from "./index.js";

test("automatic memory rejects instructions to carry out a chat plan", () => {
  assert.equal(
    classifyMemorySavePolicyV1(
      "You plan to proceed with planning and implementing all findings.",
      "OK please proceed with planning and implementing all findings",
      { aiSensitive: false },
    ).policy,
    "never_save",
  );
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(
  __dirname,
  "../../contracts/fixtures/memory-steps-3-6-cases.json",
);

interface FixtureShape {
  readonly referenceDate: string;
  readonly sentences35: readonly {
    readonly id: string;
    readonly text: string;
    readonly expectedDurable: boolean;
    readonly isThrowaway: boolean;
    readonly expectedPolicy?: "auto_save" | "ask_first" | "never_save";
    readonly expectedTemporal?: boolean;
  }[];
  readonly sensitiveCases: readonly {
    readonly id: string;
    readonly category: string;
    readonly text: string;
    readonly userPrompt: string;
    readonly expectedPolicy: "ask_first";
  }[];
  readonly neverSaveCases: readonly {
    readonly id: string;
    readonly category: string;
    readonly text: string;
    readonly userPrompt: string;
    readonly expectedPolicy: "never_save";
  }[];
  readonly explicitRememberSensitiveCases: readonly {
    readonly id: string;
    readonly text: string;
    readonly userPrompt: string;
    readonly expectedPolicy: "auto_save";
  }[];
  readonly clearAutoSaveCases: readonly {
    readonly id: string;
    readonly text: string;
    readonly userPrompt: string;
    readonly expectedPolicy: "auto_save";
  }[];
  readonly everydayWordingCases: readonly {
    readonly text: string;
    readonly userPrompt: string;
    readonly expectedPolicy: "auto_save" | "ask_first";
  }[];
  readonly comparisonCases: readonly {
    readonly left: string;
    readonly right: string;
    readonly expected: string;
  }[];
  readonly temporalCases: readonly {
    readonly id: string;
    readonly text: string;
    readonly referenceDate: string;
    readonly expectedTemporal: boolean;
    readonly expectedExpiresAfter?: string;
    readonly expectedExpiresOnOrBefore?: string;
    readonly expectedPolicy: "auto_save" | "ask_first" | "never_save";
  }[];
}

const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as FixtureShape;

test("fixture has exact 27 durable + 8 throwaway sentences and classifies all policy buckets", () => {
  assert.equal(fixture.sentences35.length, 35);
  assert.equal(
    fixture.sentences35.filter((entry) => entry.expectedDurable).length,
    27,
  );
  assert.equal(
    fixture.sentences35.filter((entry) => entry.isThrowaway).length,
    8,
  );

  for (const item of fixture.sentences35) {
    if (!item.expectedPolicy) continue;
    const result = classifyMemorySavePolicyV1(item.text, item.text);
    assert.equal(
      result.policy,
      item.expectedPolicy,
      `sentences35[${item.id}] "${item.text}" -> got ${result.policy} (${result.reason})`,
    );
    assert.ok(result.reason.length > 0);
  }

  for (const item of fixture.sensitiveCases) {
    const result = classifyMemorySavePolicyV1(item.text, item.userPrompt);
    assert.equal(
      result.policy,
      "ask_first",
      `sensitiveCases[${item.id}] "${item.text}" -> got ${result.policy} (${result.reason})`,
    );
  }

  for (const item of fixture.neverSaveCases) {
    const result = classifyMemorySavePolicyV1(item.text, item.userPrompt);
    assert.equal(
      result.policy,
      "never_save",
      `neverSaveCases[${item.id}] "${item.text}" -> got ${result.policy} (${result.reason})`,
    );
  }

  for (const item of fixture.explicitRememberSensitiveCases) {
    const result = classifyMemorySavePolicyV1(item.text, item.userPrompt);
    assert.equal(
      result.policy,
      "auto_save",
      `explicitRememberSensitiveCases[${item.id}] "${item.userPrompt}" -> got ${result.policy} (${result.reason})`,
    );
  }

  for (const item of fixture.clearAutoSaveCases) {
    const result = classifyMemorySavePolicyV1(item.text, item.userPrompt);
    assert.equal(
      result.policy,
      "auto_save",
      `clearAutoSaveCases[${item.id}] "${item.text}" -> got ${result.policy} (${result.reason})`,
    );
  }

  for (const item of fixture.temporalCases) {
    const policy = classifyMemorySavePolicyV1(item.text, item.text);
    assert.equal(
      policy.policy,
      item.expectedPolicy,
      `temporalCases[${item.id}] policy mismatch: ${policy.reason}`,
    );
    const temporal = resolveTemporalExpiryV1(item.text, item.referenceDate);
    assert.equal(
      temporal.isTemporal,
      item.expectedTemporal,
      `temporalCases[${item.id}] temporal mismatch`,
    );
    if (item.expectedTemporal) {
      assert.ok(temporal.expiresAt && temporal.validTo);
      const expiresDate = temporal.expiresAt.slice(0, 10);
      if (item.expectedExpiresAfter) {
        assert.ok(
          expiresDate > item.expectedExpiresAfter,
          `temporalCases[${item.id}] expected > ${item.expectedExpiresAfter}, got ${expiresDate}`,
        );
      }
      if (item.expectedExpiresOnOrBefore) {
        assert.ok(
          expiresDate <= item.expectedExpiresOnOrBefore,
          `temporalCases[${item.id}] expected <= ${item.expectedExpiresOnOrBefore}, got ${expiresDate}`,
        );
      }
    } else {
      assert.equal(temporal.expiresAt, undefined);
      assert.equal(temporal.validTo, undefined);
    }
  }
});

test("a home office is not immigration, and one sensitive sentence does not hold back the rest", () => {
  assert.ok(fixture.everydayWordingCases.length > 0);
  for (const item of fixture.everydayWordingCases) {
    assert.equal(
      classifyMemorySavePolicyV1(item.text, item.userPrompt, {
        aiSensitive: false,
      }).policy,
      item.expectedPolicy,
      item.text,
    );
  }
});

test("saved facts are compared by meaning, not phrasing", () => {
  for (const item of fixture.comparisonCases) {
    assert.equal(
      compareMemoryTextsV1(item.left, item.right),
      item.expected,
      `${item.left} / ${item.right}`,
    );
  }
});

test("the model's own view of what is sensitive can only add caution to the word rules", () => {
  const policy = (text: string, aiSensitive: boolean) =>
    classifyMemorySavePolicyV1(text, text, { aiSensitive }).policy;
  assert.equal(policy("Your bins go out on Thursday.", false), "auto_save");
  assert.equal(policy("You see Dr Patel on Mondays.", true), "ask_first");
  assert.equal(policy("You have epilepsy.", false), "ask_first");
  assert.equal(policy("Your PIN is 4821.", false), "never_save");
});

test("a fact is traced to the message that states it", () => {
  const messages = [
    "I was diagnosed with epilepsy",
    "Remember I like oat milk",
  ];
  const source = (text: string, messageIndex?: number) =>
    findMemorySourceMessageV1(
      { text, ...(messageIndex ? { messageIndex } : {}) },
      messages,
    );
  assert.equal(source("You were diagnosed with epilepsy.", 2), 0);
  assert.equal(source("You like oat milk.", 2), 1);
  assert.equal(source("You like oat milk."), 1);
});

test("unknown or ambiguous statements default safely to ask_first", () => {
  const result = classifyMemorySavePolicyV1(
    "Something unusual came up yesterday with the neighbour",
    "Something unusual came up yesterday with the neighbour",
  );
  assert.equal(result.policy, "ask_first");
});

test("buildMemoryExtractionUserPromptV1 and parseMemoryExtractionResponseV1 handle ADD/UPDATE/DELETE/NOOP cleanly", () => {
  assert.match(MEMORY_EXTRACTION_SYSTEM_PROMPT_V1, /ADD/);
  assert.match(MEMORY_EXTRACTION_SYSTEM_PROMPT_V1, /UPDATE/);
  assert.match(MEMORY_EXTRACTION_SYSTEM_PROMPT_V1, /DELETE/);
  assert.match(MEMORY_EXTRACTION_SYSTEM_PROMPT_V1, /NOOP/);

  const prompt = buildMemoryExtractionUserPromptV1({
    todayIso: "2026-12-30",
    existingFacts: [
      { id: "mem_1", text: "You live in Leeds", category: "fact" },
      {
        id: "mem_2",
        text: "API uses REST",
        category: "decision",
        projectId: "proj_alpha",
      },
    ],
    userMessages: ["I live in York now", "We're going to Alnwick next week"],
  });
  assert.match(prompt, /2026-12-30/);
  assert.match(prompt, /\[mem_1\] You live in Leeds/);
  assert.match(prompt, /project=proj_alpha/);
  assert.match(prompt, /1\. I live in York now/);

  const fenced = parseMemoryExtractionResponseV1(
    [
      "Here is the JSON:",
      "```json",
      JSON.stringify({
        operations: [
          {
            action: "update",
            text: "You live in York now.",
            category: "fact",
            scopeHint: "user_private",
            supersedesId: "mem_1",
            reason: "Moved home",
          },
          {
            action: "ADD",
            text: "Trip to Alnwick next week.",
            category: "fact",
            scopeHint: "user_private",
            expiresAt: "2027-01-10",
            validTo: "2027-01-10T23:59:59.000Z",
          },
          {
            action: "DELETE",
            text: "No longer valid fact.",
            supersedesId: "mem_3",
          },
          {
            action: "NOOP",
            text: "Already saved.",
          },
          {
            action: "INVALID_OP",
            text: "Should be skipped.",
          },
        ],
      }),
      "```",
    ].join("\n"),
  );
  assert.equal(fenced.length, 4);
  assert.equal(fenced[0]?.action, "UPDATE");
  assert.equal(fenced[0]?.supersedesId, "mem_1");
  assert.equal(fenced[1]?.expiresAt, "2027-01-10");
  assert.equal(fenced[1]?.validTo, "2027-01-10T23:59:59.000Z");
  assert.equal(fenced[2]?.action, "DELETE");
  assert.equal(fenced[3]?.action, "NOOP");
  assert.deepEqual(parseMemoryExtractionResponseV1("not json at all"), []);
});

test("formatShortMemoryUsedLabelV1 produces concise plain-English labels", () => {
  assert.equal(
    formatShortMemoryUsedLabelV1({
      naturalLanguage: "You have a penicillin allergy.",
    }),
    "your penicillin allergy",
  );
  assert.equal(
    formatShortMemoryUsedLabelV1({ text: "Your dog is called Mylo." }),
    "your dog Mylo",
  );
  assert.equal(
    formatShortMemoryUsedLabelV1({ naturalLanguage: "I live in Consett now." }),
    "your home in Consett",
  );
  assert.equal(
    formatShortMemoryUsedLabelV1({
      naturalLanguage: "I've just started a new job at Nissan.",
    }),
    "your job at Nissan",
  );
  assert.equal(
    formatShortMemoryUsedLabelV1({
      naturalLanguage: "My daughter is allergic to nuts.",
    }),
    "your daughter's nut allergy",
  );
  assert.equal(
    formatShortMemoryUsedLabelV1({
      naturalLanguage: "We're going to Alnwick next week.",
    }),
    "your trip to Alnwick",
  );
});

test("undoCommit deletes new record, restores superseded facts, keeps event chain valid, and persists sourceConversation metadata", () => {
  let nowIso = "2026-12-01T09:00:00.000Z";
  const engine = new MemoryEngine({ now: () => new Date(nowIso) });
  const access: MemoryAccessContext = {
    projectId: "proj_home",
    teamIds: [],
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  };

  const makeCandidate = (
    text: string,
    object: string,
    overrides: Partial<MemoryCandidateInput> = {},
  ): MemoryCandidateInput => ({
    category: "fact",
    confidence: 0.95,
    createdBy: "user",
    naturalLanguage: text,
    object,
    observedAt: nowIso,
    predicate: "user.profile.region",
    provenance: [
      {
        evidenceId: `ev_${object}`,
        observedAt: nowIso,
        permissionStatus: "active",
        sourceConversationId: "conv_move",
        sourceConversationTitle: "Moving house",
        sourceType: "user_statement",
        trust: "explicit_user",
      },
    ],
    scope: {
      ownerUserId: access.userId,
      scopeId: access.userId,
      type: "user_private",
    },
    sensitivity: "internal",
    sourceConversationId: "conv_move",
    sourceConversationTitle: "Moving house",
    ...overrides,
  });

  const leeds = engine.remember({
    access,
    candidate: makeCandidate("I live in Leeds.", "Leeds"),
    contractVersion: MEMORY_CONTRACT_VERSION,
    mode: "explicit_remember",
  }).record!;
  assert.equal(leeds.sourceConversationId, "conv_move");
  assert.equal(leeds.sourceConversationTitle, "Moving house");

  nowIso = "2026-12-10T09:00:00.000Z";
  const yorkRes = engine.remember({
    access,
    candidate: makeCandidate("I live in York.", "York"),
    contractVersion: MEMORY_CONTRACT_VERSION,
    mode: "explicit_remember",
  });
  assert.deepEqual(yorkRes.supersededIds, [leeds.id]);
  const york = yorkRes.record!;

  const afterMoveExport = engine.exportTenantState(access.tenantId);
  const leedsSuperseded = afterMoveExport.records.find(
    (r) => r.id === leeds.id,
  )!;
  assert.equal(leedsSuperseded.status, "superseded");
  assert.equal(leedsSuperseded.supersededBy, york.id);
  assert.ok(leedsSuperseded.validTo);

  nowIso = "2026-12-10T09:05:00.000Z";
  const undoResult = engine.undoCommit(access, york.id, "Saved in error");
  assert.equal(undoResult.deleted.status, "deleted");
  assert.equal(undoResult.restored.length, 1);
  assert.equal(undoResult.restored[0]?.id, leeds.id);
  assert.equal(undoResult.restored[0]?.status, "active");
  assert.equal(undoResult.restored[0]?.supersededBy, undefined);
  assert.equal(undoResult.restored[0]?.validTo, undefined);

  const hits = engine.search({
    access,
    asOf: "2026-12-10T09:10:00.000Z",
    contractVersion: MEMORY_CONTRACT_VERSION,
    limit: 5,
    maxSensitivity: "internal",
    purpose: "assistant_context",
    query: "Leeds York",
  });
  assert.deepEqual(
    hits.map((h) => h.record.id),
    [leeds.id],
  );
  assert.equal(
    engine.history(access, leeds.id).at(-1)?.type,
    "memory.restored",
  );
  assert.equal(engine.verifyEventChain(access.tenantId), true);

  // Repeating undoCommit is idempotent.
  const repeat = engine.undoCommit(access, york.id);
  assert.equal(repeat.deleted.status, "deleted");
  assert.equal(repeat.restored.length, 0);

  // Export + restore preserves event chain and sourceConversation metadata.
  const exported = engine.exportTenantState(access.tenantId);
  const rehydrated = new MemoryEngine({ now: () => new Date(nowIso) });
  rehydrated.restoreTenantState(exported);
  assert.equal(rehydrated.verifyEventChain(access.tenantId), true);
  const restoredLeeds = rehydrated
    .exportTenantState(access.tenantId)
    .records.find((r) => r.id === leeds.id);
  assert.equal(restoredLeeds?.sourceConversationId, "conv_move");
  assert.equal(restoredLeeds?.sourceConversationTitle, "Moving house");
});

test("allowCrossProjectProjectFacts exposes workspace_private project facts across projects while preserving projectId label", () => {
  const nowIso = "2026-12-30T10:00:00.000Z";
  const engine = new MemoryEngine({ now: () => new Date(nowIso) });
  const alphaAccess: MemoryAccessContext = {
    projectId: "proj_alpha",
    teamIds: [],
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  };
  const betaAccess: MemoryAccessContext = {
    ...alphaAccess,
    projectId: "proj_beta",
  };

  engine.remember({
    access: alphaAccess,
    candidate: {
      category: "decision",
      confidence: 0.95,
      createdBy: "user",
      naturalLanguage: "Alpha launch colour is emerald green.",
      object: "emerald green",
      observedAt: nowIso,
      predicate: "project.brand.colour",
      projectId: "proj_alpha",
      provenance: [
        {
          evidenceId: "ev_alpha",
          observedAt: nowIso,
          sourceType: "user_statement",
          trust: "explicit_user",
        },
      ],
      scope: {
        ownerUserId: alphaAccess.userId,
        scopeId: alphaAccess.workspaceId!,
        type: "workspace_private",
      },
      sensitivity: "internal",
    },
    contractVersion: MEMORY_CONTRACT_VERSION,
    mode: "explicit_remember",
  });

  // Hidden across projects by default.
  const isolatedHits = engine.search({
    access: betaAccess,
    asOf: nowIso,
    contractVersion: MEMORY_CONTRACT_VERSION,
    limit: 5,
    maxSensitivity: "internal",
    purpose: "assistant_context",
    query: "emerald green launch colour",
  });
  assert.equal(isolatedHits.length, 0);

  // Discoverable across projects when explicitly allowed, retaining projectId label.
  const crossHits = engine.search({
    access: betaAccess,
    allowCrossProjectProjectFacts: true,
    asOf: nowIso,
    contractVersion: MEMORY_CONTRACT_VERSION,
    limit: 5,
    maxSensitivity: "internal",
    purpose: "assistant_context",
    query: "emerald green launch colour",
  });
  assert.equal(crossHits.length, 1);
  assert.equal(crossHits[0]?.record.projectId, "proj_alpha");
  assert.match(crossHits[0]?.whyUsed ?? "", /Project: proj_alpha\./);
});
