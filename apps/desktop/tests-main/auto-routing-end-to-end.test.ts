import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";

import { AutoShadowLogV1 } from "../src/main/auto-shadow-router.js";
import {
  reconcileCodingQualifications,
  recordScreeningResults,
} from "../src/main/coding-qualification.js";
import {
  assertFounderChatInput,
  decodeFounderRouteChoiceV1,
  decodeRetryRouteChoiceV1,
  decodeScheduledRouteChoiceV1,
  formatDefaultAutoLabel,
} from "../src/main/founder-runtime-helpers.js";
import {
  LOCAL_ONLY_CLOUD_BLOCKED_MESSAGE,
  LOCAL_ONLY_ROUTE_UNAVAILABLE,
  completeInBackground,
  preflightChat,
  rtAvailableModels,
  rtContextBudget,
  rtHasBoundedCapability,
  rtOrderedAutoCandidates,
  rtResolveProvider,
  rtPeekToolProfileRouteHint,
  rtRouteExists,
  runBoundedVerificationProbe,
} from "../src/main/founder-runtime-routing.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import type { RuntimeProviderDefinition } from "../src/main/local-cli-providers.js";
import {
  createDiscoveredModelRecordV1,
  transitionQualificationStageV1,
} from "../src/main/model-qualification.js";
import { CURRENT_AUTO_EVIDENCE_REGIME } from "../src/main/model-routes.js";
import {
  ModelScorecardStoreV1,
  createEmptyModelScorecard,
} from "../src/main/model-scorecard.js";
import { BUILT_IN_FOUNDER_PROVIDERS } from "../src/main/provider-profiles.js";
import { classifyNaturalLanguageTaskV1 } from "../src/main/task-classifier.js";

function makeProvider(
  id: RuntimeProviderDefinition["id"],
  displayName: string,
  models: readonly string[],
  options: {
    readonly accepted: readonly (
      "confidential" | "internal" | "public" | "restricted"
    )[];
    readonly allowed: readonly (
      "confidential" | "internal" | "public" | "restricted"
    )[];
    readonly endpoint?: string;
    readonly local?: boolean;
  },
): RuntimeProviderDefinition {
  const base =
    BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === id) ??
    BUILT_IN_FOUNDER_PROVIDERS[0]!;
  return {
    ...base,
    configurationDigest: `digest-${id}`,
    displayName,
    id,
    manualOnly: false,
    policy: {
      ...base.policy,
      dataPolicy: {
        ...base.policy.dataPolicy,
        allowedClassifications: [...options.allowed],
      },
      endpointProfile: {
        ...base.policy.endpointProfile,
        dataHandling: {
          ...base.policy.endpointProfile.dataHandling,
          acceptedClassifications: [...options.accepted],
          local: options.local === true,
        },
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
        permittedModels: [...models],
      },
    },
    requiresCredential: options.local !== true,
  };
}

function makeCtx(
  founderState: FounderStateRepository,
  scorecard: ModelScorecardStoreV1,
  nowMs: () => number,
  extra?: {
    readonly discoveryModels?: readonly {
      readonly id: string;
      readonly serverId: "ollama";
      readonly supportsThinking?: boolean;
      readonly supportsTools?: boolean;
      readonly supportsVision?: boolean;
    }[];
  },
): FounderRuntimeContext {
  return {
    runtime: {
      getAutoRoutingMode: () => "auto",
    } as unknown as FounderRuntimeContext["runtime"],
    state: {
      catalogueStore: {
        isModelsDevFresh: async () => false,
        view: async () => undefined,
      },
      founderState,
      ...(extra?.discoveryModels
        ? {
            localModelsDiscoveryCache: {
              at: nowMs(),
              value: {
                diskModels: [],
                models: extra.discoveryModels.map((m) => ({
                  id: m.id,
                  label: m.id,
                  running: true,
                  serverDisplayName: "Ollama",
                  serverId: m.serverId,
                  source: "server" as const,
                  ...(m.supportsThinking !== undefined
                    ? { supportsThinking: m.supportsThinking }
                    : {}),
                  ...(m.supportsTools !== undefined
                    ? { supportsTools: m.supportsTools }
                    : {}),
                  ...(m.supportsVision !== undefined
                    ? { supportsVision: m.supportsVision }
                    : {}),
                  tier: "fast" as const,
                })),
                scannedAt: new Date(nowMs()).toISOString(),
                servers: [],
              },
            },
          }
        : {}),
      modelScorecard: scorecard,
      nativeCliSessionPool: { listActiveSessions: () => [] },
      nativeCliSessionsEnabled: false,
      nativeSessionProtocolFor: () => undefined,
      now: nowMs,
      ollamaModelSizes: new Map(),
      probeOllamaModelCapabilities: async () => ({
        capabilities: [],
        hasToolsTemplate: false,
        supportsNativeTools: false,
      }),
      routeCooldowns: new Map(),
      shadowRouteLog: new AutoShadowLogV1(),
      usageLog: { recentEntries: () => [], summary: () => ({}) },
    } as unknown as FounderRuntimeContext["state"],
  };
}

test("end-to-end Auto routing: anonymous production dispatch across restart, expiry, revision isolation, local-only manual lock, custom team, and confidentiality refusal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-auto-e2e-"));
  const recordedDispatches: { readonly model: string }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}") as { readonly model?: string };
      recordedDispatches.push({ model: parsed.model ?? "unknown" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ id: "rec-1", model: parsed.model ?? "unknown" }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`;

  try {
    const clock = Date.parse("2026-12-20T12:00:00.000Z");
    const dbPath = join(dir, "state.sqlite");
    const key = randomBytes(32);
    const scope = {
      tenantId: "tenant_auto_e2e",
      userId: "user_auto_e2e",
      workspaceId: "ws_auto_e2e",
    };
    const openRuntime = () => {
      const db = new LocalStateStore({
        databasePath: dbPath,
        keyProvider: { getProfileKey: () => ({ key, keyId: "auto-e2e-key" }) },
        profileId: "auto-e2e-profile",
      });
      const founderState = new FounderStateRepository(db, scope);
      const scorecard = new ModelScorecardStoreV1(
        {
          load: () => founderState.loadModelScorecard(),
          save: (v) => {
            founderState.saveModelScorecard(v);
          },
        },
        () => new Date(clock),
      );
      return { db, founderState, scorecard };
    };

    const deepseek = makeProvider("deepseek", "DeepSeek", ["deepseek-flash"], {
      accepted: ["public", "internal", "confidential"],
      allowed: ["public", "internal", "confidential"],
      endpoint,
    });
    const anon = makeProvider("openrouter", "Anon Provider", ["anon-b"], {
      accepted: ["public", "internal", "confidential"],
      allowed: ["public", "internal", "confidential"],
      endpoint,
    });
    const ollama = makeProvider("ollama", "Ollama", ["qwen3:8b"], {
      accepted: ["public", "internal", "confidential", "restricted"],
      allowed: ["public", "internal", "confidential", "restricted"],
      endpoint,
      local: true,
    });
    const configured = [deepseek, anon, ollama];
    const dispatchTop = async (model: string | undefined) => {
      if (!model) return;
      await fetch(endpoint, {
        body: JSON.stringify({ model }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
    };

    // Session 1: verify rtAvailableModels populates explicit permissions + local discovery capabilities
    let session = openRuntime();
    const ctx1 = makeCtx(session.founderState, session.scorecard, () => clock, {
      discoveryModels: [
        {
          id: "qwen3:8b",
          serverId: "ollama",
          supportsThinking: true,
          supportsTools: true,
          supportsVision: false,
        },
      ],
    });
    const avail = await rtAvailableModels(ctx1, configured, {
      requiredClassification: "internal",
    });
    const qwenAvail = avail.find((m) => m.model === "qwen3:8b")!;
    assert.equal(qwenAvail.permitsDataClass, true);
    assert.equal(qwenAvail.supportsTools, true);
    assert.equal(qwenAvail.supportsThinking, true);
    assert.equal(qwenAvail.supportsStructuredOutput, undefined);
    const screened = recordScreeningResults(
      [],
      [
        {
          evaluatedProbes: 4,
          model: "qwen3:8b",
          passedProbes: 2,
          providerId: "ollama",
          reservedUsd: 0,
          spentUsd: 0,
          stoppedByBudget: false,
          unknownCostProbes: 0,
        },
      ],
      avail,
      new Date(clock).toISOString(),
    );
    assert.equal(screened[0]?.stage, "benchmarked");

    // Promote anon-b to production under rev-1 and persist across simulated restart
    let anonProd = createDiscoveredModelRecordV1({
      modelId: "anon-b",
      modelRevision: "rev-1",
      providerId: "openrouter",
    });
    anonProd = transitionQualificationStageV1(anonProd, {
      capabilities: {
        contextWindowTokens: 128_000,
        permitsDataClassification: true,
        probeTimestamp: new Date(clock).toISOString(),
        supportsStructuredOutput: true,
        supportsTools: true,
        supportsVision: false,
      },
      reason: "Probed.",
      to: "capability_checked",
    }).record;
    anonProd = transitionQualificationStageV1(anonProd, {
      reason: "Eligible.",
      to: "eligible",
    }).record;
    anonProd = transitionQualificationStageV1(anonProd, {
      reason: "Experimental.",
      to: "experimental",
    }).record;
    anonProd = transitionQualificationStageV1(anonProd, {
      reason: "Benchmarked.",
      to: "benchmarked",
    }).record;
    anonProd = transitionQualificationStageV1(anonProd, {
      evidence: {
        comparablePairedCases: 20,
        costPerVerifiedCompletionUsd: 0.04,
        evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
        independentlyVerified: true,
        promotionPolicyVersion: 3,
        reliabilityPct: 96,
        scopeViolations: 0,
      },
      reason: "Policy v2 paired win.",
      to: "qualified",
    }).record;
    anonProd = transitionQualificationStageV1(anonProd, {
      reason: "Promoted.",
      to: "production",
    }).record;

    session.founderState.saveRoutingPolicyV2({
      approach: "auto",
      preset: "balanced",
      qualificationRecords: [
        ...screened,
        anonProd,
      ] as unknown as readonly Record<string, unknown>[],
    });
    session.db.close();

    // Session 2 (restart): anonymous production challenger is selected & dispatched
    session = openRuntime();
    const ctx2 = makeCtx(session.founderState, session.scorecard, () => clock);
    const codingClass = classifyNaturalLanguageTaskV1({
      hasProjectFolder: true,
      prompt: "Refactor the parser across multiple files",
    });
    const prodOrdered = await rtOrderedAutoCandidates(
      ctx2,
      "coding",
      configured,
      [],
      new Set(),
      {
        dataClassifications: ["internal"],
        taskClassification: codingClass,
      },
    );
    assert.equal(prodOrdered.candidates[0]?.model, "anon-b");
    await dispatchTop(prodOrdered.candidates[0]?.model);
    assert.equal(recordedDispatches.at(-1)?.model, "anon-b");

    // Revision isolation: screening anon-b under rev-2 creates a fresh non-production record (Wait: keep rev-1 untouched vs replace with new revision)
    const rev2Records = recordScreeningResults(
      [anonProd],
      [
        {
          evaluatedProbes: 4,
          model: "anon-b",
          modelRevision: "rev-2",
          passedProbes: 1,
          providerId: "openrouter",
          reservedUsd: 0.01,
          spentUsd: 0.01,
          stoppedByBudget: false,
          unknownCostProbes: 0,
        },
      ],
      avail.map((m) =>
        m.model === "anon-b"
          ? {
              ...m,
              permitsDataClass: true,
              promptPerMillionTokens: 0.1,
              completionPerMillionTokens: 0.3,
              supportsTools: true,
            }
          : m,
      ),
      new Date(clock).toISOString(),
    );
    assert.equal(rev2Records[0]?.modelRevision, "rev-2");
    assert.equal(rev2Records[0]?.stage, "benchmarked");

    // Expiry: expired coding-trial production record demotes cleanly to benchmarked
    const expRecord = {
      ...anonProd,
      evidence: {
        ...anonProd.evidence!,
        codingTrialAt: new Date(clock - 40 * 86_400_000).toISOString(),
      },
    };
    const afterExpiry = reconcileCodingQualifications(
      createEmptyModelScorecard(),
      avail,
      [expRecord],
      new Date(clock),
    );
    assert.equal(afterExpiry[0]?.stage, "benchmarked");

    // Manual lock honoured across restart and under local_only (fails closed when locked to cloud)
    session.founderState.saveRoutingPolicyV2({
      approach: "manual",
      manualFallbackAllowed: false,
      manualSelection: { model: "qwen3:8b", providerId: "ollama" },
    });
    session.db.close();
    session = openRuntime();
    const ctx3 = makeCtx(session.founderState, session.scorecard, () => clock);
    const localManual = await rtOrderedAutoCandidates(
      ctx3,
      "coding",
      configured,
      [],
      new Set(),
      {
        dataClassifications: ["internal"],
        localOnly: true,
        taskClassification: codingClass,
      },
    );
    assert.equal(localManual.locked, true);
    assert.equal(localManual.candidates.length, 1);
    assert.equal(localManual.candidates[0]?.model, "qwen3:8b");

    session.founderState.saveRoutingPolicyV2({
      approach: "manual",
      manualFallbackAllowed: false,
      manualSelection: { model: "deepseek-flash", providerId: "deepseek" },
    });
    const blockedLocalManual = await rtOrderedAutoCandidates(
      ctx3,
      "coding",
      configured,
      [],
      new Set(),
      {
        dataClassifications: ["internal"],
        localOnly: true,
        taskClassification: codingClass,
      },
    );
    assert.equal(blockedLocalManual.locked, true);
    assert.equal(blockedLocalManual.candidates.length, 0);

    // Custom team role honoured
    session.founderState.saveRoutingPolicyV2({
      approach: "custom",
      customRoles: {
        complex_coding_worker: { model: "anon-b", providerId: "openrouter" },
      },
      manualSelection: null,
    });
    const customOrdered = await rtOrderedAutoCandidates(
      ctx3,
      "coding",
      configured,
      [],
      new Set(),
      {
        dataClassifications: ["internal"],
        taskClassification: codingClass,
      },
    );
    assert.equal(customOrdered.candidates[0]?.model, "anon-b");

    // Confidentiality violation with no eligible provider fails closed with ZERO dispatches
    const beforeDispatches = recordedDispatches.length;
    const cloudOnlyNoConf = [
      makeProvider("deepseek", "DeepSeek Public", ["deepseek-flash"], {
        accepted: ["public", "internal"],
        allowed: ["public", "internal"],
        endpoint,
      }),
    ];
    const confDenied = await rtOrderedAutoCandidates(
      ctx3,
      "coding",
      cloudOnlyNoConf,
      [],
      new Set(),
      {
        dataClassifications: ["confidential"],
        taskClassification: codingClass,
      },
    );
    await dispatchTop(confDenied.candidates[0]?.model);
    assert.equal(confDenied.candidates.length, 0);
    assert.equal(recordedDispatches.length, beforeDispatches);

    session.db.close();
  } finally {
    server.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("all 5 legacy prefixed routes and bare auto decode consistently across helpers, retries, and schedules on both defaults", () => {
  const routes = [
    "auto",
    "auto:economy",
    "auto:balanced",
    "auto:maximum",
    "auto:local",
    "auto:custom",
  ] as const;

  for (const effectivePreset of ["balanced", "maximum_quality"] as const) {
    const expectedDefaultLabel =
      effectivePreset === "balanced"
        ? "Use default · Balanced"
        : "Use default · Maximum";
    assert.equal(formatDefaultAutoLabel(effectivePreset), expectedDefaultLabel);

    for (const route of routes) {
      const chatInput = assertFounderChatInput({
        prompt: "Hello",
        routeId: route,
      });
      assert.equal(chatInput.routeId, route);

      const d1 = decodeFounderRouteChoiceV1(route, { effectivePreset });
      const d2 = decodeRetryRouteChoiceV1(route, { effectivePreset });
      const d3 = decodeScheduledRouteChoiceV1(route, { effectivePreset });
      assert.deepEqual(d1, d2);
      assert.deepEqual(d1, d3);
      if (route === "auto") {
        assert.equal(d1.kind, "auto_default");
        assert.equal(d1.displayLabel, expectedDefaultLabel);
      } else if (route === "auto:local") {
        assert.equal(d1.kind, "auto_local");
        assert.equal(d1.displayLabel, "Local only");
      } else if (route === "auto:custom") {
        assert.equal(d1.kind, "auto_custom");
        assert.equal(d1.displayLabel, "Custom");
      } else {
        assert.equal(d1.kind, "auto_preset");
      }
    }
  }

  for (const bad of [
    "",
    " auto ",
    "AUTO",
    "auto:",
    "auto:turbo",
    "auto:max",
    "auto:BALANCED",
    "openai/gpt-5.2",
    "rogue-provider",
  ]) {
    assert.throws(
      () => assertFounderChatInput({ prompt: "Hello", routeId: bad }),
      TypeError,
      `assertFounderChatInput should reject ${JSON.stringify(bad)}`,
    );
    assert.throws(() => decodeRetryRouteChoiceV1(bad), TypeError);
    assert.throws(() => decodeScheduledRouteChoiceV1(bad), TypeError);
  }
});

test("local_only is a hard scope across ordering, resolution, preflight, context budget, background, verification probe, and route hints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-local-only-hard-"));
  let cloudRequests = 0;
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    cloudRequests += 1;
    res.writeHead(500);
    res.end("should never be called");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const cloudEndpoint = `http://127.0.0.1:${port}/v1/chat/completions`;
  const localEndpoint = "http://127.0.0.1:11434/v1/chat/completions";
  const scope = {
    tenantId: "tenant_local_only",
    userId: "user_local_only",
    workspaceId: "ws_local_only",
  } as const;
  const db = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "local-only-key" }),
    },
    profileId: "local-only-profile",
  });
  const founderState = new FounderStateRepository(db, scope);
  const scorecard = new ModelScorecardStoreV1(
    {
      load: () => founderState.loadModelScorecard(),
      save: (v) => founderState.saveModelScorecard(v),
    },
    () => new Date("2026-12-22T07:00:00.000Z"),
  );

  try {
    const cloudProvider = makeProvider(
      "deepseek",
      "DeepSeek",
      ["deepseek-chat"],
      {
        accepted: ["public", "internal", "confidential"],
        allowed: ["public", "internal", "confidential"],
        endpoint: cloudEndpoint,
        local: false,
      },
    );
    const localProvider = makeProvider("ollama", "Ollama", ["qwen3:8b"], {
      accepted: ["public", "internal", "confidential", "restricted"],
      allowed: ["public", "internal", "confidential", "restricted"],
      endpoint: localEndpoint,
      local: true,
    });
    const cloudAttempts: string[] = [];
    const secureDir = join(dir, "secure");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(secureDir, { recursive: true });
    writeFileSync(
      join(secureDir, "deepseek-api-key.enc"),
      Buffer.from("sk-test-deepseek-key", "utf8"),
    );
    const buildCtx = (
      providers: readonly RuntimeProviderDefinition[],
    ): FounderRuntimeContext => {
      const nowMs = Date.parse("2026-12-22T07:00:00.000Z");
      const hasOllama = providers.some((p) => p.id === "ollama");
      return {
        runtime: {
          getAutoRoutingMode: () => founderState.loadAutoRoutingMode(),
          getConfidentialCloudProviders: () => ["deepseek"],
          getConfiguredProviders: async () => providers,
          listLocalClis: async () => [],
          listProviderProfiles: async () =>
            providers.map((p) => ({
              configured: true,
              disabled: false,
              id: p.id,
              local: p.policy.endpointProfile.dataHandling.local === true,
              modelEntries: p.policy.endpointProfile.permittedModels.map(
                (id) => ({
                  id,
                  label: id,
                }),
              ),
              models: p.policy.endpointProfile.permittedModels,
              provider: p.displayName,
              requiresCredential: p.requiresCredential,
            })),
        } as unknown as FounderRuntimeContext["runtime"],
        state: {
          activeCodeWorkspace: undefined,
          catalogueStore: {
            contextTokens: async () => undefined,
            isModelsDevFresh: async () => false,
            permittedModelIds: async () => [],
            view: async () => undefined,
          },
          contextEngine: {
            contextBudgetForWindow: (windowTokens?: number) =>
              Math.min(32_000, windowTokens ?? 8_192),
            estimateTokens: (text: string) =>
              Math.max(1, Math.ceil(text.length / 4)),
          },
          createBoundedProviderAdapter: ({
            policy,
          }: {
            readonly policy: RuntimeProviderDefinition["policy"];
          }) => {
            if (!policy.endpointProfile.dataHandling.local) {
              cloudAttempts.push(policy.endpointProfile.id);
            }
            return {
              async *stream() {
                yield {
                  content: [{ text: "local", type: "text" as const }],
                  finishReason: "stop" as const,
                  model: policy.endpointProfile.permittedModels[0] ?? "local",
                  type: "response.completed" as const,
                  usage: { completionTokens: 2, promptTokens: 2 },
                };
              },
            };
          },
          discoverOllamaModels: async () =>
            hasOllama ? [{ name: "qwen3:8b", size: 4_000_000_000 }] : [],
          encryption: {
            decryptString: (buf: Buffer) => buf.toString("utf8"),
            encryptString: (text: string) => Buffer.from(text, "utf8"),
            isEncryptionAvailable: () => true,
          },
          founderState,
          incognitoSessions: new Map(),
          localCliDetector: { detect: async () => [] },
          localResources: {
            getSnapshot: () => ({
              activeHeavyBuilds: [],
              freeMemoryMb: 16_000,
              pressureLevel: "nominal" as const,
              recommendedContextTokens: 16_384,
              totalMemoryMb: 32_768,
            }),
          },
          modelScorecard: scorecard,
          nativeCliSessionPool: { listActiveSessions: () => [] },
          nativeCliSessionsEnabled: false,
          nativeSessionProtocolFor: () => undefined,
          now: () => nowMs,
          ollamaModelSizes: new Map(),
          privateVault: undefined,
          probeOllamaModelCapabilities: async () => ({
            capabilities: [],
            hasToolsTemplate: false,
            supportsNativeTools: false,
          }),
          readCredential: async () => "test-key",
          resolveSafeLocalContextTokens: ({
            requestedContextTokens,
          }: {
            readonly requestedContextTokens: number;
          }) => requestedContextTokens,
          routeCooldowns: new Map(),
          secureDirectory: secureDir,
          session: { scope },
          shadowRouteLog: new AutoShadowLogV1(),
          usageLog: {
            recentEntries: () => [],
            recordRound: () => undefined,
            remainingRollingHeadroomUsd: () => 10,
            summary: () => ({}),
            tryReserveRollingSpend: () => ({
              ok: true,
              release: () => undefined,
            }),
          },
          workspaceFileRuntime: {
            images: () => [],
            manifest: async () => [],
          },
        } as unknown as FounderRuntimeContext["state"],
      };
    };

    const ctxCloudAndLocal = buildCtx([cloudProvider, localProvider]);
    const ctxCloudOnly = buildCtx([cloudProvider]);

    // Balanced preset: auto:local forces local-only; unknown routes fail closed
    founderState.saveRoutingPreset("balanced");
    assert.equal(
      await rtRouteExists(
        ctxCloudOnly,
        { prompt: "hi", routeId: "auto:local" },
        "internal",
        {},
      ),
      false,
    );
    assert.equal(
      await rtRouteExists(
        ctxCloudOnly,
        { prompt: "hi", routeId: "auto:turbo" as "auto" },
        "internal",
        {},
      ),
      false,
    );
    await assert.rejects(
      () =>
        rtContextBudget(
          ctxCloudOnly,
          { prompt: "hi", routeId: "auto:turbo" as "auto" },
          false,
        ),
      TypeError,
    );

    // Enable local_only AND lock a cloud model in V2 policy
    founderState.saveRoutingPolicyV2({
      approach: "manual",
      manualFallbackAllowed: false,
      manualSelection: { model: "deepseek-chat", providerId: "deepseek" },
      preset: "maximum",
    });
    founderState.saveRoutingPreset("local_only");

    // Explicit cloud override blocked with clear message
    await assert.rejects(
      () =>
        rtResolveProvider(
          ctxCloudAndLocal,
          "deepseek",
          {
            dataClassifications: ["internal"],
            effectiveDataClassification: "internal",
            minContextTokens: 1,
          },
          "deepseek-chat",
          [cloudProvider, localProvider],
        ),
      (err: unknown) =>
        err instanceof TypeError &&
        err.message === LOCAL_ONLY_CLOUD_BLOCKED_MESSAGE,
    );

    // Auto picks local only
    const resolvedAuto = await rtResolveProvider(
      ctxCloudAndLocal,
      "auto",
      {
        dataClassifications: ["internal"],
        effectiveDataClassification: "internal",
        minContextTokens: 1,
      },
      undefined,
      [cloudProvider, localProvider],
    );
    assert.equal(resolvedAuto.id, "ollama");

    // Auto fails closed when only cloud exists
    await assert.rejects(
      () =>
        rtResolveProvider(
          ctxCloudOnly,
          "auto",
          {
            dataClassifications: ["internal"],
            effectiveDataClassification: "internal",
            minContextTokens: 1,
          },
          undefined,
          [cloudProvider],
        ),
      (err: unknown) =>
        err instanceof TypeError &&
        err.message === LOCAL_ONLY_ROUTE_UNAVAILABLE,
    );

    // rtOrderedAutoCandidates returns zero cloud candidates even with autoPresetOverride:"maximum"
    const ordered = await rtOrderedAutoCandidates(
      ctxCloudAndLocal,
      "coding",
      [cloudProvider, localProvider],
      [],
      new Set(),
      {
        autoPresetOverride: "maximum",
        dataClassifications: ["internal"],
        taskClassification: classifyNaturalLanguageTaskV1({
          hasProjectFolder: true,
          prompt: "Refactor the parser",
        }),
      },
    );
    assert.ok(
      ordered.candidates.every((candidate) => candidate.isLocal === true),
    );

    // preflightChat rejects unknown routes rather than coercing to auto
    await assert.rejects(
      () =>
        preflightChat(ctxCloudOnly, { prompt: "hi", routeId: "auto:turbo" }),
      TypeError,
    );
    await assert.rejects(
      () =>
        preflightChat(ctxCloudOnly, {
          prompt: "hi",
          routeId: "rogue-provider",
        }),
      TypeError,
    );

    // preflightChat blocks explicit cloud override and keeps auto:maximum local under local_only
    const preflightCloudOverride = await preflightChat(ctxCloudOnly, {
      prompt: "hi",
      routeId: "deepseek",
    });
    assert.equal(preflightCloudOverride.routeDisplayName, undefined);
    assert.ok(
      preflightCloudOverride.warnings.includes(
        LOCAL_ONLY_CLOUD_BLOCKED_MESSAGE,
      ),
      `expected LOCAL_ONLY_CLOUD_BLOCKED_MESSAGE, got: ${JSON.stringify(preflightCloudOverride.warnings)}`,
    );

    const preflightMaxUnderLocalOnly = await preflightChat(ctxCloudOnly, {
      prompt: "hi",
      routeId: "auto:maximum",
    });
    assert.equal(preflightMaxUnderLocalOnly.routeDisplayName, undefined);
    assert.ok(
      preflightMaxUnderLocalOnly.warnings.includes(
        LOCAL_ONLY_ROUTE_UNAVAILABLE,
      ),
      `expected LOCAL_ONLY_ROUTE_UNAVAILABLE, got: ${JSON.stringify(preflightMaxUnderLocalOnly.warnings)}`,
    );

    // Tool profile route hints honour auto:local and local_only
    const hint = await rtPeekToolProfileRouteHint(
      ctxCloudAndLocal,
      { prompt: "hello", routeId: "auto:local" },
      "internal",
      false,
      false,
      false,
      false,
      false,
    );
    assert.equal(hint.isLocalModel, true);
    assert.equal(hint.isLowerTrustCloud, false);

    // completeInBackground and runBoundedVerificationProbe make ZERO cloud calls
    assert.equal(
      await completeInBackground(ctxCloudOnly, {
        classification: "internal",
        maxCompletionTokens: 64,
        purpose: "checkpoint",
        system: "sys",
        user: "usr",
      }),
      undefined,
    );
    await assert.rejects(
      () =>
        runBoundedVerificationProbe(ctxCloudOnly, {
          maxCompletionTokens: 64,
          model: "deepseek-chat",
          providerId: "deepseek",
          system: "sys",
          user: "usr",
        }),
      (err: unknown) =>
        err instanceof TypeError &&
        err.message === LOCAL_ONLY_CLOUD_BLOCKED_MESSAGE,
    );

    assert.equal(cloudRequests, 0);
    assert.deepEqual(cloudAttempts, []);
  } finally {
    server.close();
    db.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a local model that reads images can be sent one, and one that can't is refused", async () => {
  const ollama = makeProvider("ollama", "Ollama", ["qwen3.5:9b"], {
    accepted: ["public", "internal", "confidential", "restricted"],
    allowed: ["public", "internal", "confidential", "restricted"],
    local: true,
  });
  const eligible = async (capabilities: readonly string[]) => {
    const ctx = {
      state: {
        modelCatalogue: { isModelsDevFresh: async () => false },
        now: () => Date.parse("2026-12-25T12:00:00.000Z"),
        probeOllamaModelCapabilities: async () => ({
          capabilities,
          hasToolsTemplate: true,
          supportsNativeTools: true,
        }),
        usesCustomOllamaProbe: true,
      },
    } as unknown as FounderRuntimeContext;
    return await rtHasBoundedCapability(ctx, ollama, "qwen3.5:9b", {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      jsonSchema: true,
      minContextTokens: 5_000,
      toolCalling: true,
      vision: true,
    });
  };
  assert.equal(await eligible(["completion", "tools", "vision"]), true);
  assert.equal(await eligible(["completion", "tools"]), false);
});
