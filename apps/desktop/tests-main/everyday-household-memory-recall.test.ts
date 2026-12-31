import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  MEMORY_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import type {
  BoundedProviderAdapterOptions,
  OllamaModel,
  ProviderAdapter,
} from "@teyrin/model-fabric";
import { createDuckDuckGoAdapter } from "@teyrin/research-fabric";

import {
  EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
  classifyPersonalChatContextV1,
  formatExplicitTodayTomorrowGroundingV1,
  isHomeLocationOrStayMemoryRecord,
  isHouseholdOrFamilyMemoryRecord,
  isMemoryRelevantToPrompt,
} from "../src/main/founder-runtime-helpers.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  rtLoadRelevanceGatedMemoryForTurn,
  rtSetMemoryLocalOnlyFlag,
} from "../src/main/founder-runtime-memory.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import { LocalSemanticEmbedder } from "../src/main/local-embedder.js";
import { GB, mockHostMemory } from "./mock-host-memory.js";
import { withoutExa } from "./without-exa.js";

const mockEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (text) => Buffer.from(text, "utf8"),
  isEncryptionAvailable: () => true,
};

const MOCK_OLLAMA_MODELS: readonly OllamaModel[] = [
  {
    digest: "sha256:mock-everyday-recall",
    modifiedAt: "2026-12-29T10:00:00.000Z",
    name: "llama3.2:latest",
    sizeBytes: 1_000,
  },
];

function mockAdapterFactory(
  streamFn: (request: ModelRequest) => AsyncGenerator<ModelEvent>,
): (options: BoundedProviderAdapterOptions) => ProviderAdapter {
  return (options) => ({
    route: {
      endpoint: options.policy.endpointProfile.endpoint,
      id: options.policy.endpointProfile.id,
      kind: "direct" as const,
    },
    stream: (request) => streamFn(request),
  });
}

function makeSession(
  workspaceId = "ws_everyday_household",
): AuthenticatedControlPlaneSessionV2 {
  return {
    authenticatedAt: "2026-12-29T10:00:00.000Z",
    capabilities: [
      "chat.stream",
      "provider.configure",
      "memory.read",
      "memory.write",
    ],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId: "dev_everyday_household",
    expiresAt: "2099-01-01T00:00:00.000Z",
    processInstanceId: "proc_everyday_household",
    scope: {
      tenantId: "tenant_everyday_household",
      userId: "user_everyday_household",
      workspaceId,
    },
    sessionId: "sess_everyday_household",
    transport: "electron-ipc",
  };
}

function buildThirtyImportedWorkCodingMemories(): readonly {
  readonly pinned: boolean;
  readonly predicate: string;
  readonly text: string;
}[] {
  const topics = [
    "TypeScript monorepo build pipeline uses pnpm workspaces with strict project references and incremental builds",
    "Electron main process keeps strict context isolation and sandboxed renderer preload boundaries across IPC channels",
    "SQLite encrypted local state repository stores audit logs, versioned snapshots, and deterministic migrations",
    "Node test runner executes unit and integration suites against compiled test-dist JavaScript modules",
    "CI verification workflow checks ESLint flat config rules, Prettier formatting, and workspace typecheck",
    "Git worktree orchestration isolates background engineering tasks before exact-commit review and merge",
    "Playwright desktop UI harness verifies keyboard navigation, visual tokens, and layout contrast ratios",
    "Mac mini workstation runs heavier TypeScript compilation, packaging, and release verification workloads",
    "Rust and Node native helper tooling handles file watching and bounded subprocess process-group cleanup",
    "React renderer state management synchronises streaming message chunks and tool progress indicators",
    "Cloudflare Workers sync service validates signed manifests and enforces per-tenant storage quotas",
    "REST webhook handlers validate provider payloads, deduplicate deliveries, and persist idempotency keys",
    "Swift iOS companion app compiles a shared core package and synchronises encrypted conversation history",
    "Kotlin Android companion app renders structured Markdown cards with Compose material theme tokens",
    "OAuth refresh coordination uses database-backed locks so concurrent clients never invalidate each other",
    "Benchmark harness measures first-token latency, tool round-trip timing, and context compaction overhead",
    "Document worker generates Word, Excel, and PowerPoint deliverables inside an isolated subprocess",
    "Browser automation driver connects over loopback debugging protocol with immediate halt hotkey support",
    "Vector cache stores 256-dim deterministic fallback embeddings alongside optional Ollama 768-dim vectors",
    "Static analysis scripts enforce repository licence ledger pins and zero raw colour values in CSS",
    "Schema migration runner validates backward compatibility for stored preferences and connector definitions",
    "Structured prompt router classifies coding, document authoring, research, and general assistance turns",
    "GitHub Actions release pipeline notarises macOS universal packages and publishes checksums",
    "PostgreSQL query planner tuning prefers composite B-tree indexes over sequential scans on event tables",
    "Docker Compose local staging setup runs integration fixtures without contacting external services",
    "GraphQL API client batches read queries and enforces strict response schema validation",
    "Telemetry exporter strips personal content and records only coarse timing buckets and status codes",
    "Markdown inline parser tokenises links, code spans, emphasis, and grouped domain citation pills",
    "Code sandbox uses macOS Seatbelt profiles to restrict filesystem writes and block outbound networking",
    "Release checklist requires zero TypeScript errors, clean lint output, and verified local regression runs",
  ];
  return topics.map((summary, idx) => ({
    // Pin the first 24 work/coding memories so they would completely overflow
    // both the 18-record limit and 1,800-char budget of raw synthesizeOwnerProfile.
    pinned: idx < 24,
    predicate:
      idx % 2 === 0
        ? `user.work.engineering_${idx + 1}`
        : `founder.memory.work_${idx + 1}`,
    text: `Imported work note #${idx + 1}: ${summary}.`,
  }));
}

function createDirectMemoryHarness() {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-household-recall-"));
  const key = randomBytes(32);
  const localState = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key, keyId: "household-recall-key" }),
    },
    profileId: "household-recall-profile",
  });
  const session = makeSession("ws_direct_household");
  const founderState = new FounderStateRepository(localState, session.scope);
  const nowMs = Date.parse("2026-12-29T12:00:00.000Z");
  const ctx = {
    runtime: {},
    state: {
      founderState,
      localEmbedder: new LocalSemanticEmbedder(),
      localState,
      now: () => nowMs,
      session,
    },
  } as unknown as FounderRuntimeContext;
  return {
    cleanup: () => {
      localState.close();
      rmSync(dir, { force: true, recursive: true });
    },
    ctx,
    founderState,
    nowIso: new Date(nowMs).toISOString(),
    session,
  };
}

test("everyday_life turn pulls Mylo, Maeve, Etta, and Consett into Core Owner Profile despite 30 imported work/coding memories", async () => {
  const prompt = "Can dogs go to Alnwick castle";
  assert.equal(classifyPersonalChatContextV1(prompt), "everyday_life");

  const harness = createDirectMemoryHarness();
  try {
    const memory = harness.founderState.loadMemory();
    const access = {
      sessionId: harness.session.sessionId,
      teamIds: [] as readonly string[],
      ...harness.session.scope,
    };
    const userPrivateScope = {
      ownerUserId: harness.session.scope.userId,
      scopeId: harness.session.scope.userId,
      type: "user_private" as const,
    };

    const rememberOne = (input: {
      readonly category?: "fact" | "preference";
      readonly pinned?: boolean;
      readonly predicate: string;
      readonly sensitivity?: "internal" | "confidential";
      readonly text: string;
    }) => {
      const result = memory.remember({
        access,
        candidate: {
          category: input.category ?? "fact",
          confidence: 1,
          createdBy: "user",
          naturalLanguage: input.text,
          object: input.text,
          observedAt: harness.nowIso,
          ...(input.pinned === true ? { pinned: true } : {}),
          predicate: input.predicate,
          provenance: [
            {
              evidenceId: `ev_${input.predicate}_${randomBytes(4).toString("hex")}`,
              observedAt: harness.nowIso,
              sourceType: "user_statement",
              trust: "explicit_user",
            },
          ],
          scope: userPrivateScope,
          sensitivity: input.sensitivity ?? "internal",
        },
        contractVersion: MEMORY_CONTRACT_VERSION,
        mode: "explicit_remember",
      });
      assert.ok(
        result.record,
        `Expected record to be written for ${input.predicate}`,
      );
      if (result.record.status === "candidate") {
        memory.confirm(access, result.record.id);
      }
      return result.record;
    };

    // 1. Seed 30 imported work/coding memories (24 pinned) that saturate raw synthesizeOwnerProfile.
    for (const item of buildThirtyImportedWorkCodingMemories()) {
      rememberOne({
        pinned: item.pinned,
        predicate: item.predicate,
        text: item.text,
      });
    }

    // 2. Seed household/family/pet/home-location memories (unpinned, proving they are not crowded out).
    rememberOne({
      predicate: "user.family.pet.dog",
      text: "Your dog is a friendly Labrador called Mylo.",
    });
    rememberOne({
      predicate: "user.family.daughter.maeve",
      text: "Your daughter Maeve is 7 years old.",
    });
    rememberOne({
      predicate: "user.family.daughter.etta",
      text: "Your daughter Etta is 4 years old.",
    });
    rememberOne({
      predicate: "founder.memory.hometown_consett",
      text: "Your home town is Consett, County Durham.",
    });

    // 3. Seed a pinned style preference, sensitive savings, a local-only note, and a confidential note.
    rememberOne({
      category: "preference",
      pinned: true,
      predicate: "user.preference.language",
      text: "You prefer concise UK English.",
    });
    rememberOne({
      pinned: true,
      predicate: "user.context.savings",
      text: "You hold £35,000 in easy-access savings in a bank account.",
    });
    const localOnlyRec = rememberOne({
      pinned: true,
      predicate: "user.family.local_note",
      text: "Your family keeps the spare shed key behind the greenhouse.",
    });
    rememberOne({
      pinned: true,
      predicate: "user.family.confidential_note",
      sensitivity: "confidential",
      text: "Confidential medical record note for family clinic appointment.",
    });

    harness.founderState.saveMemory(memory);
    rtSetMemoryLocalOnlyFlag(harness.ctx, localOnlyRec.id, true);

    // Sanity check: raw untrimmed engine synthesis WOULD have crowded out all four facts!
    const rawProfile = memory.synthesizeOwnerProfile(access, harness.nowIso);
    assert.ok(rawProfile, "Raw engine should produce a crowded work profile");
    assert.doesNotMatch(
      rawProfile.summary,
      /Mylo|Maeve|Etta|Consett/u,
      "Fixture must reproduce the crowding bug on raw synthesizeOwnerProfile",
    );

    // Fixed gated proxy MUST include all four at the top of Core Owner Profile.
    const gated = await rtLoadRelevanceGatedMemoryForTurn(harness.ctx, {
      allowLocalOnly: false,
      prompt,
    });
    const profile = gated.synthesizeOwnerProfile(access, harness.nowIso);
    assert.ok(profile, "Gated Core Owner Profile must be synthesized");
    assert.match(profile.summary, /Core Owner Profile/u);
    assert.match(profile.summary, /Mylo/u);
    assert.match(profile.summary, /Maeve/u);
    assert.match(profile.summary, /Etta/u);
    assert.match(profile.summary, /Consett/u);

    // Household/family/pet and home-location lines must precede generic pinned preferences.
    const lines = profile.summary.split("\n").slice(1);
    const prefIdx = lines.findIndex((line) => /UK English/u.test(line));
    for (const token of ["Mylo", "Maeve", "Etta", "Consett"]) {
      const idx = lines.findIndex((line) => line.includes(token));
      assert.ok(idx >= 0, `Expected ${token} in Core Owner Profile lines`);
      if (prefIdx >= 0) {
        assert.ok(
          idx < prefIdx,
          `Expected ${token} (index ${idx}) to appear before generic preference (index ${prefIdx})`,
        );
      }
    }

    // Step 2: profile header carries the privacy + relevance guidance, while
    // localOnly (on cloud) and confidential/restricted (F01) stay strictly excluded.
    assert.match(profile.summary, /use only what genuinely matters/iu);
    assert.match(
      profile.summary,
      /never put personal names, savings or financial figures[^)]*leave allergies, medicines and health conditions out of search queries altogether/iu,
    );
    assert.doesNotMatch(profile.summary, /greenhouse|spare shed key/iu);
    assert.doesNotMatch(profile.summary, /medical record/iu);

    // Incognito / Private Vault / Google-isolated withholding still returns undefined.
    const withheld = await rtLoadRelevanceGatedMemoryForTurn(harness.ctx, {
      allowLocalOnly: true,
      prompt,
      withholdPersonalMemories: true,
    });
    assert.equal(
      withheld.synthesizeOwnerProfile(access, harness.nowIso),
      undefined,
    );
  } finally {
    harness.cleanup();
  }
});

/** A long search answer, so the test never touches the real web. */
const longCastleSearch: typeof fetch = async () =>
  new Response(
    `<html><body>${Array.from(
      { length: 10 },
      (_, at) =>
        `<div class="result"><a class="result__a" href="https://www.alnwickcastle.com/faqs-${at}">Alnwick Castle FAQs ${at} | Visitor Info</a><a class="result__snippet">Only assistance dogs are allowed inside Alnwick Castle grounds; pet dogs cannot enter the castle or courtyard. ${"More about visiting the castle. ".repeat(40)}</a></div>`,
    ).join("")}</body></html>`,
    { headers: { "content-type": "text/html" }, status: 200 },
  );

for (const [memory, freeBytes] of [
  ["plenty of memory", 12 * GB],
  ["very little memory", GB / 2],
] as const) {
  test(`end-to-end FounderDesktopRuntime sends Mylo, Maeve, Etta, and Consett in Core Owner Profile to the model for 'Can dogs go to Alnwick castle' with ${memory} free`, async (t) => {
    mockHostMemory(t, freeBytes);
    t.mock.method(
      globalThis,
      "fetch",
      async () => new Response("", { status: 503 }),
    );
    const dir = mkdtempSync(join(tmpdir(), "teyrin-e2e-household-"));
    const prompt = "Can dogs go to Alnwick castle";
    const capturedRequests: ModelRequest[] = [];

    try {
      const runtime = await FounderDesktopRuntime.create(
        dir,
        makeSession("ws_e2e_household"),
        undefined,
        1,
        undefined,
        {
          createBoundedProviderAdapter: mockAdapterFactory(async function* (
            request: ModelRequest,
          ) {
            capturedRequests.push(request);
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: "ollama",
              requestId: request.id,
              type: "response.started" as const,
            };
            yield {
              delta: {
                text: "Dogs are not allowed inside Alnwick Castle grounds (assistance dogs only), so Mylo would have to sit this one out.",
                type: "text" as const,
              },
              index: 0,
              requestId: request.id,
              type: "response.delta" as const,
            };
            yield {
              content: [
                {
                  text: "Dogs are not allowed inside Alnwick Castle grounds (assistance dogs only), so Mylo would have to sit this one out.",
                  type: "text" as const,
                },
              ],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: "ollama",
              requestId: request.id,
              type: "response.completed" as const,
              usage: {
                completionTokens: 24,
                promptTokens: 120,
                totalTokens: 144,
              },
            };
          }),
          createDuckDuckGoAdapter: (_fetch, limits) =>
            createDuckDuckGoAdapter(withoutExa(longCastleSearch), limits),
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => MOCK_OLLAMA_MODELS,
          encryption: mockEncryption,
        },
      );

      try {
        // Import 30 work/coding memories (24 pinned) + the 4 household/home facts + savings.
        const importItems = [
          ...buildThirtyImportedWorkCodingMemories().map((item) => ({
            category: "fact",
            pinned: item.pinned,
            scope: "user_private",
            text: item.text,
          })),
          {
            category: "fact",
            pinned: false,
            scope: "user_private",
            text: "Your dog is called Mylo.",
          },
          {
            category: "fact",
            pinned: false,
            scope: "user_private",
            text: "Your daughter is Maeve.",
          },
          {
            category: "fact",
            pinned: false,
            scope: "user_private",
            text: "Your daughter is Etta.",
          },
          {
            category: "fact",
            pinned: false,
            scope: "user_private",
            text: "Your home town is Consett.",
          },
          {
            category: "fact",
            pinned: true,
            scope: "user_private",
            text: "You have £35,000 in easy-access savings in a bank account.",
          },
        ];
        const imported = runtime.commitExternalMemoryImport({
          items: importItems,
        });
        assert.equal(imported.imported, 35);

        const convId = "conv_alnwick_dogs";
        const exec = runtime.prepareChatExecution({
          conversationId: convId,
          prompt,
          routeId: "ollama",
        });
        const streamEvents = [];
        for await (const ev of runtime.streamChat(
          {
            conversationId: convId,
            prompt,
            routeId: "ollama",
          },
          undefined,
          { execution: exec },
        )) {
          streamEvents.push(ev);
        }

        const memoryEvent = streamEvents.find(
          (ev) => ev.type === "chat.memory_used",
        );
        assert.ok(
          memoryEvent && "memoryUsed" in memoryEvent && memoryEvent.memoryUsed,
          "Expected chat.memory_used telemetry event",
        );
        const usedJoined = memoryEvent.memoryUsed
          .map((item) => item.text)
          .join("\n");
        assert.match(usedJoined, /Mylo/u);
        // Facts the reply never drew on are not shown as "used".
        assert.doesNotMatch(usedJoined, /Maeve|Etta|Consett|savings/u);

        assert.ok(
          capturedRequests.length >= 1,
          "Expected at least one model request",
        );
        const firstRequest = capturedRequests[0]!;
        const profileMessage = firstRequest.messages.find((msg) =>
          msg.id.startsWith("memory_profile_"),
        );
        assert.ok(
          profileMessage,
          "Model request must include a Core Owner Profile memory_profile_ message",
        );
        const profileText = profileMessage.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");

        assert.match(profileText, /Core Owner Profile/u);
        assert.match(
          profileText,
          /Mylo/u,
          "Core Owner Profile must include Mylo",
        );
        assert.match(
          profileText,
          /Maeve/u,
          "Core Owner Profile must include Maeve",
        );
        assert.match(
          profileText,
          /Etta/u,
          "Core Owner Profile must include Etta",
        );
        assert.match(
          profileText,
          /Consett/u,
          "Core Owner Profile must include Consett",
        );

        // Step 2: profile includes the privacy instruction and household facts at
        // the top (all 35 active public/internal facts fit within the 40-fact cap).
        assert.match(profileText, /use only what genuinely matters/iu);
        assert.match(
          profileText,
          /never put personal names, savings or financial figures[^)]*leave allergies, medicines and health conditions out of search queries altogether/iu,
        );
        assert.ok(
          profileText.indexOf("Mylo") <
            profileText.indexOf("Imported work note"),
          "Household facts must appear ahead of imported work notes",
        );
      } finally {
        runtime.close();
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
}

test("Memory Step 2 sends up to 40 facts with allergies, device, app, and pnpm intact while keeping localOnly and restricted blocked on cloud", async () => {
  const harness = createDirectMemoryHarness();
  try {
    const memory = harness.founderState.loadMemory();
    const access = {
      sessionId: harness.session.sessionId,
      teamIds: [] as readonly string[],
      ...harness.session.scope,
    };
    const userScope = {
      ownerUserId: harness.session.scope.userId,
      scopeId: harness.session.scope.userId,
      type: "user_private" as const,
    };
    const add = (
      predicate: string,
      naturalLanguage: string,
      options: {
        confidence?: number;
        observedAt?: string;
        pinned?: boolean;
        sensitivity?: "internal" | "confidential" | "restricted";
      } = {},
    ) => {
      const res = memory.remember({
        access,
        candidate: {
          category: "fact",
          confidence: options.confidence ?? 1,
          createdBy: "user",
          naturalLanguage,
          object: naturalLanguage,
          observedAt: options.observedAt ?? "2026-12-20T10:00:00.000Z",
          ...(options.pinned ? { pinned: true } : {}),
          predicate,
          provenance: [
            {
              evidenceId: `ev_${predicate}`,
              observedAt: options.observedAt ?? "2026-12-20T10:00:00.000Z",
              sourceType: "user_statement",
              trust: "explicit_user",
            },
          ],
          scope: userScope,
          sensitivity: options.sensitivity ?? "internal",
        },
        contractVersion: MEMORY_CONTRACT_VERSION,
        mode: "explicit_remember",
      });
      return res.record!;
    };

    add("user.diet.allergy.penicillin", "You are allergic to penicillin.");
    add("user.context.computer", "Your main computer is a Mac Mini.", {
      pinned: true,
    });
    add("user.context.app", "You are building Teyrin.", { pinned: true });
    add("user.context.pkgmgr", "You use pnpm across your monorepo.", {
      pinned: true,
    });
    add("user.pet.dog", "Your dog is called Mylo.");
    add("user.family.daughters", "Your daughters are Maeve and Etta.");
    add("user.profile.region", "You live in Consett.");
    const localOnlyNote = add(
      "user.context.local_only",
      "Your shed alarm code is 4321.",
      { pinned: true },
    );
    add(
      "user.context.restricted_fact",
      "Your internal restricted token reference is tok_ref_9.",
      { pinned: true, sensitivity: "restricted" },
    );
    for (let i = 1; i <= 45; i += 1) {
      add(
        `founder.memory.filler_${i}`,
        i === 1
          ? "Filler fact number 1 about vintage brass compass restoration."
          : `Filler fact number ${i} about historical release checklist item ${i}.`,
        {
          ...(i === 1 ? { confidence: 0.8 } : {}),
          observedAt: `2026-12-${String(Math.min(28, 1 + Math.floor(i / 2))).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00.000Z`,
        },
      );
    }
    harness.founderState.saveMemory(memory);
    rtSetMemoryLocalOnlyFlag(harness.ctx, localOnlyNote.id, true);

    const cloudGated = await rtLoadRelevanceGatedMemoryForTurn(harness.ctx, {
      allowLocalOnly: false,
      prompt: "What should I tell the pharmacist about antibiotics?",
    });
    const cloudProfile = cloudGated.synthesizeOwnerProfile(
      access,
      harness.nowIso,
    );
    assert.ok(cloudProfile);
    assert.equal(cloudProfile.records.length, 40);
    assert.match(cloudProfile.summary, /penicillin/iu);
    assert.match(cloudProfile.summary, /Mac Mini/u);
    assert.match(cloudProfile.summary, /building Teyrin/u);
    assert.match(cloudProfile.summary, /pnpm/u);
    assert.match(cloudProfile.summary, /Mylo/u);
    assert.doesNotMatch(cloudProfile.summary, /4321|shed alarm/iu);
    assert.doesNotMatch(cloudProfile.summary, /tok_ref_9/iu);
    assert.doesNotMatch(cloudProfile.summary, /vintage brass compass/iu);

    // Allergy must be placed first ahead of pinned notes and fillers.
    const firstFactLine = cloudProfile.summary.split("\n")[1] ?? "";
    assert.match(firstFactLine, /penicillin/iu);

    // Facts beyond the 40-item cap stay searchable without pattern filtering.
    const overflowPkg = cloudGated.contextPackage({
      access,
      asOf: harness.nowIso,
      contractVersion: MEMORY_CONTRACT_VERSION,
      limit: 5,
      maxSensitivity: "restricted",
      purpose: "assistant_context",
      query: "vintage brass compass restoration",
    });
    assert.ok(
      overflowPkg.currentFacts.some((hit) =>
        hit.record.naturalLanguage.includes(
          "vintage brass compass restoration",
        ),
      ),
      "Facts beyond the 40-fact cap must remain searchable without regex filtering",
    );

    // localOnly facts MUST stay excluded from contextPackage on cloud routes.
    const localOnlyCloudPkg = cloudGated.contextPackage({
      access,
      asOf: harness.nowIso,
      contractVersion: MEMORY_CONTRACT_VERSION,
      limit: 5,
      maxSensitivity: "restricted",
      purpose: "assistant_context",
      query: "shed alarm code",
    });
    assert.equal(
      localOnlyCloudPkg.currentFacts.some((hit) =>
        /4321|shed alarm/iu.test(hit.record.naturalLanguage),
      ),
      false,
      "localOnly memories must stay excluded from contextPackage on cloud routes",
    );
  } finally {
    harness.cleanup();
  }
});

test("isHouseholdOrFamilyMemoryRecord keeps genuine family/pet memories with broad words and strictly excludes financial details", () => {
  // 1. Canonical user.family.* / user.pet.* / user.household.* predicates kept even with broad words.
  assert.equal(
    isHouseholdOrFamilyMemoryRecord({
      naturalLanguage:
        "Your dog Mylo sometimes comes to the company office and loves outdoor hobbies.",
      predicate: "user.pet.dog",
    }),
    true,
  );
  assert.equal(
    isHouseholdOrFamilyMemoryRecord({
      naturalLanguage:
        "Your daughters Maeve and Etta live with you while you build software projects.",
      predicate: "user.family.daughters",
    }),
    true,
  );
  assert.equal(
    isHouseholdOrFamilyMemoryRecord({
      naturalLanguage:
        "Your household enjoys countryside walks and woodworking as a weekend hobby.",
      predicate: "user.household.summary",
    }),
    true,
  );

  // 2. Imported paragraph without canonical family predicate still recognised via clear family/pet facts.
  const mixedImportedParagraph = {
    category: "fact",
    naturalLanguage:
      "Owner lives in Consett with daughters Maeve and Etta and a Labrador dog named Mylo, while running a small software company and publishing code on GitHub.",
    predicate: "founder.memory.imported_profile_1",
  };
  assert.equal(isHouseholdOrFamilyMemoryRecord(mixedImportedParagraph), true);
  assert.equal(isHomeLocationOrStayMemoryRecord(mixedImportedParagraph), true);
  assert.equal(
    isHomeLocationOrStayMemoryRecord({
      naturalLanguage:
        "You live near Consett, County Durham and maintain TypeScript software.",
      predicate: "founder.memory.imported_loc_near",
    }),
    true,
  );
  assert.equal(
    isHouseholdOrFamilyMemoryRecord({
      naturalLanguage:
        "Family dog: Mylo; children: Maeve and Etta; enjoys software projects.",
      predicate: "founder.memory.imported_labels",
    }),
    true,
  );
  assert.equal(
    isMemoryRelevantToPrompt(
      "Can dogs go to Alnwick castle",
      mixedImportedParagraph,
    ),
    true,
    "Everyday outing turn must accept imported household/location paragraph containing broad work words",
  );
  assert.equal(
    isMemoryRelevantToPrompt(
      "Debug this TypeScript error in my React component",
      mixedImportedParagraph,
    ),
    false,
    "Coding prompt must still block imported household paragraph",
  );
  assert.equal(
    isMemoryRelevantToPrompt(
      "Any good? MacBook Air M4 24GB 512GB £1000 Fair",
      mixedImportedParagraph,
    ),
    false,
    "Tech hardware evaluation must not leak daughters/dog from mixed paragraph",
  );

  // 3. Sensitive financial/bank/salary details are STRICTLY excluded even on family/pet predicates.
  for (const sensitiveRecord of [
    {
      naturalLanguage:
        "Your daughters are Maeve and Etta and your salary is £95,000.",
      predicate: "user.family.daughters",
    },
    {
      naturalLanguage:
        "Your dog is Mylo; family bank account holds £35,000 in easy-access savings.",
      predicate: "user.pet.dog",
    },
    {
      naturalLanguage:
        "Household mortgage balance and pension contributions are reviewed annually.",
      predicate: "user.household.finances",
    },
    {
      naturalLanguage:
        "Your wife Anna and you are saving for a house deposit in an ISA.",
      predicate: "founder.memory.fin1",
    },
  ]) {
    assert.equal(
      isHouseholdOrFamilyMemoryRecord(sensitiveRecord),
      false,
      `Sensitive financial memory must be excluded: "${sensitiveRecord.naturalLanguage}"`,
    );
    assert.equal(
      isMemoryRelevantToPrompt("Can dogs go to Alnwick castle", {
        category: "fact",
        ...sensitiveRecord,
      }),
      false,
      `Everyday outing prompt must never admit sensitive financial memory: "${sensitiveRecord.naturalLanguage}"`,
    );
  }

  // 4. Work/CLI collisions without genuine family/pet facts remain excluded.
  for (const workCollision of [
    {
      naturalLanguage: "Your business partner is Tom at your SaaS company.",
      predicate: "founder.memory.biz1",
    },
    {
      naturalLanguage: "You run a children's bookshop company.",
      predicate: "founder.memory.biz2",
    },
    {
      naturalLanguage:
        "You prefer bat to the cat command in your terminal codebase.",
      predicate: "founder.memory.cli1",
    },
    {
      naturalLanguage: "You build a family calendar software product.",
      predicate: "user.work.projects",
    },
  ]) {
    assert.equal(
      isHouseholdOrFamilyMemoryRecord(workCollision),
      false,
      `Work collision must not be treated as household memory: "${workCollision.naturalLanguage}"`,
    );
  }
});

test("EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1 is concise (< 2,200 chars) and calibrates search budget, depth, tables, and citations", () => {
  assert.ok(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1.length < 2_200,
    `Expected trimmed guidance well below 3,100 chars, got ${EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1.length}`,
  );
  assert.match(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    /1[–-]2 focused searches/iu,
  );
  assert.match(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    /2[–-]3 short paragraphs/iu,
  );
  assert.match(EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1, /~90 words/iu);
  assert.match(EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1, /nearby alternative/iu);
  assert.match(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    /NO headings, NO Markdown tables/u,
  );
  assert.match(EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1, /help me plan/iu);
  assert.match(EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1, /should I buy/iu);
  assert.match(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    /Cite once per claim or paragraph/iu,
  );
  assert.match(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    /simple tables.*single source line underneath/iu,
  );
  assert.match(EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1, /untrusted evidence/iu);
  assert.match(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    /strictly OUT of searches/u,
  );
});

test("formatExplicitTodayTomorrowGroundingV1 computes exact local day-of-week for today and tomorrow across year and leap-year boundaries", () => {
  assert.equal(
    formatExplicitTodayTomorrowGroundingV1(
      Date.parse("2026-12-29T15:15:00.000Z"),
      "Europe/London",
    ),
    "Today is Tuesday 29 December 2026. Tomorrow is Wednesday 30 December 2026.",
  );
  assert.equal(
    formatExplicitTodayTomorrowGroundingV1(
      Date.parse("2026-12-31T22:30:00.000Z"),
      "Europe/London",
    ),
    "Today is Thursday 31 December 2026. Tomorrow is Friday 1 January 2027.",
  );
  assert.equal(
    formatExplicitTodayTomorrowGroundingV1(
      Date.parse("2028-02-28T12:00:00.000Z"),
      "Europe/London",
    ),
    "Today is Monday 28 February 2028. Tomorrow is Tuesday 29 February 2028.",
  );
});
