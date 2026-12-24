import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTO_ROLE_IDS_V1,
  ROUTE_DECISION_V1_VERSION,
  opaqueRouteId,
  rankWholeSetCandidatesV1,
  selectDeterministicRoleRouteV1,
} from "../src/main/auto-role-router.js";
import { AutoShadowLogV1 } from "../src/main/auto-shadow-router.js";
import {
  createDiscoveredModelRecordV1,
  transitionQualificationStageV1,
} from "../src/main/model-qualification.js";
import type { AvailableModelV1 } from "../src/main/model-routes.js";
import {
  classifyNaturalLanguageTaskV1,
  type AutoRoleIdV1,
  type TaskClassificationResultV1,
} from "../src/main/task-classifier.js";

const POOL: readonly AvailableModelV1[] = [
  {
    completionPerMillionTokens: 0.4,
    contextTokens: 128_000,
    isLocal: false,
    isSubscription: false,
    label: "DeepSeek Flash",
    model: "deepseek-flash",
    promptPerMillionTokens: 0.14,
    providerId: "deepseek",
    tier: "strong",
  },
  {
    completionPerMillionTokens: 1.1,
    contextTokens: 128_000,
    isLocal: false,
    isSubscription: false,
    label: "DeepSeek Chat",
    model: "deepseek-chat",
    promptPerMillionTokens: 0.27,
    providerId: "deepseek",
    tier: "strong",
  },
  {
    completionPerMillionTokens: 15.0,
    contextTokens: 200_000,
    isLocal: false,
    isSubscription: false,
    label: "Claude Sonnet",
    model: "claude-sonnet-4",
    promptPerMillionTokens: 3.0,
    providerId: "anthropic",
    tier: "strong",
  },
  {
    completionPerMillionTokens: 75.0,
    contextTokens: 200_000,
    isLocal: false,
    isSubscription: false,
    label: "Claude Opus",
    model: "claude-opus-4",
    promptPerMillionTokens: 15.0,
    providerId: "anthropic",
    tier: "flagship",
  },
  {
    completionPerMillionTokens: 0,
    contextTokens: 32_000,
    isLocal: true,
    isSubscription: false,
    label: "Qwen3 8B",
    model: "qwen3:8b",
    promptPerMillionTokens: 0,
    providerId: "ollama",
    tier: "fast",
  },
];

test("defines all 12 roles and picks DeepSeek Flash provisionally for Balanced coding", () => {
  assert.equal(AUTO_ROLE_IDS_V1.length, 12);
  const classification = classifyNaturalLanguageTaskV1({
    hasProjectFolder: true,
    prompt: "Refactor the parser across multiple files",
  });
  const first = selectDeterministicRoleRouteV1({
    approach: "auto",
    availableModels: POOL,
    classification,
    preset: "balanced",
  });
  const second = selectDeterministicRoleRouteV1({
    approach: "auto",
    availableModels: POOL,
    classification,
    preset: "balanced",
  });
  assert.equal(first.selected?.model, "deepseek-flash");
  assert.equal(second.selected?.model, "deepseek-flash");
  assert.equal(first.reason, second.reason);
});

test("Economy picks economical models and Maximum promotes flagship models", () => {
  const planning = classifyNaturalLanguageTaskV1({
    hasProjectFolder: true,
    prompt: "Design an architecture plan for a distributed queue",
  });
  const econ = selectDeterministicRoleRouteV1({
    approach: "auto",
    availableModels: POOL,
    classification: planning,
    preset: "economy",
  });
  const max = selectDeterministicRoleRouteV1({
    approach: "auto",
    availableModels: POOL,
    classification: planning,
    preset: "maximum",
  });
  assert.equal(econ.selected?.model, "deepseek-flash");
  assert.equal(max.selected?.model, "claude-opus-4");
});

test("manual selection stays strictly locked unless manualFallbackAllowed is true", () => {
  const classification = classifyNaturalLanguageTaskV1({
    hasProjectFolder: true,
    prompt: "Debug this startup crash",
  });
  const lockedUnavailable = selectDeterministicRoleRouteV1({
    approach: "manual",
    availableModels: POOL,
    classification,
    cooldownKeys: new Set(["anthropic::claude-opus-4"]),
    manualFallbackAllowed: false,
    manualSelection: { model: "claude-opus-4", providerId: "anthropic" },
    preset: "balanced",
  });
  assert.equal(lockedUnavailable.locked, true);
  assert.equal(lockedUnavailable.selected, undefined);
  assert.equal(lockedUnavailable.candidateOrder.length, 0);

  const fallbackAllowed = selectDeterministicRoleRouteV1({
    approach: "manual",
    availableModels: POOL,
    classification,
    cooldownKeys: new Set(["anthropic::claude-opus-4"]),
    manualFallbackAllowed: true,
    manualSelection: { model: "claude-opus-4", providerId: "anthropic" },
    preset: "balanced",
  });
  assert.equal(fallbackAllowed.locked, false);
  assert.equal(fallbackAllowed.usedFallback, true);
  assert.ok(fallbackAllowed.selected);
  assert.notEqual(fallbackAllowed.selected.model, "claude-opus-4");
});

test("custom team honours explicit per-role overrides and fallback chain", () => {
  const classification = classifyNaturalLanguageTaskV1({
    hasProjectFolder: true,
    prompt: "Fix a small typo in README button label",
  });
  const custom = selectDeterministicRoleRouteV1({
    approach: "custom",
    availableModels: POOL,
    classification,
    customRoles: {
      routine_coding_worker: {
        model: "claude-sonnet-4",
        providerId: "anthropic",
      },
    },
    preset: "balanced",
  });
  assert.equal(custom.selected?.model, "claude-sonnet-4");
  assert.equal(custom.usedFallback, false);
});

test("production qualification promotes a challenger cleanly while unpromoted models cannot override role defaults", () => {
  const classification = classifyNaturalLanguageTaskV1({
    hasProjectFolder: true,
    prompt: "Fix a small typo in the header component",
  });
  let challenger = createDiscoveredModelRecordV1({
    modelId: "deepseek-chat",
    providerId: "deepseek",
  });
  challenger = transitionQualificationStageV1(challenger, {
    capabilities: {
      contextWindowTokens: 128_000,
      permitsDataClassification: true,
      probeTimestamp: "2026-12-19T00:00:00.000Z",
      supportsStructuredOutput: true,
      supportsTools: true,
      supportsVision: false,
    },
    reason: "Probed capabilities.",
    to: "capability_checked",
  }).record;
  challenger = transitionQualificationStageV1(challenger, {
    reason: "Policy eligible.",
    to: "eligible",
  }).record;
  challenger = transitionQualificationStageV1(challenger, {
    reason: "Trial started.",
    to: "experimental",
  }).record;
  challenger = transitionQualificationStageV1(challenger, {
    reason: "Benchmark completed.",
    to: "benchmarked",
  }).record;
  // Before reaching `production`, challenger MUST NOT override DeepSeek Flash.
  const before = selectDeterministicRoleRouteV1({
    activeEvidenceRegime: "native-384k-cache-v1",
    approach: "auto",
    availableModels: POOL,
    classification,
    preset: "balanced",
    qualificationRecords: [challenger],
  });
  assert.equal(before.selected?.model, "deepseek-flash");

  challenger = transitionQualificationStageV1(challenger, {
    evidence: {
      comparablePairedCases: 12,
      costPerVerifiedCompletionUsd: 0.09,
      evidenceRegime: "native-384k-cache-v1",
      independentlyVerified: true,
      reliabilityPct: 92,
      scopeViolations: 0,
    },
    reason: "Paired evidence cleared.",
    to: "qualified",
  }).record;
  challenger = transitionQualificationStageV1(challenger, {
    reason: "Promoted to production.",
    to: "production",
  }).record;
  const after = selectDeterministicRoleRouteV1({
    activeEvidenceRegime: "native-384k-cache-v1",
    approach: "auto",
    availableModels: POOL,
    classification,
    preset: "balanced",
    qualificationRecords: [challenger],
  });
  assert.equal(after.selected?.model, "deepseek-chat");
});

test("shadow log records divergence without claiming better shadow performance", () => {
  const shadow = new AutoShadowLogV1();
  const entry = shadow.record({
    actualModel: "deepseek-flash",
    actualProviderId: "deepseek",
    actualReason: "Balanced coding role default.",
    role: "complex_coding_worker",
    runId: "run_1",
    shadowModel: "deepseek-chat",
    shadowProviderId: "deepseek",
    shadowReason: "Adaptive shadow engine ranked deepseek-chat first.",
    taskCategory: "complex_engineering",
  });
  assert.equal(entry.diverged, true);
  assert.equal(entry.shadowPerformanceClaimed, false);

  shadow.updateOutcome("run_1", {
    executionOutcome: "succeeded",
    knownCostUsd: 0.14,
    latencyMs: 32_000,
  });
  const summary = shadow.summary();
  assert.equal(summary.totalObserved, 1);
  assert.equal(summary.divergenceCount, 1);
  assert.equal(summary.entries[0]?.knownCostUsd, 0.14);
});

test("AUTO_COMPETITIVE_PROBES §2: governed production precedence beats unqualified/qualified/benchmarked/stale-regime hints and is rename-invariant", () => {
  const regime = "native-384k-cache-v1";
  const makeProd = (
    providerId: string,
    modelId: string,
    options: {
      readonly cost?: number;
      readonly evidenceRegime?: string;
      readonly reliabilityPct?: number;
      readonly stage?: "benchmarked" | "production" | "qualified";
    } = {},
  ) => {
    let rec = createDiscoveredModelRecordV1({ modelId, providerId });
    rec = transitionQualificationStageV1(rec, {
      capabilities: {
        contextWindowTokens: 128_000,
        permitsDataClassification: true,
        probeTimestamp: "2026-12-20T00:00:00.000Z",
        supportsStructuredOutput: true,
        supportsTools: true,
        supportsVision: false,
      },
      reason: "Probed.",
      to: "capability_checked",
    }).record;
    rec = transitionQualificationStageV1(rec, {
      reason: "Eligible.",
      to: "eligible",
    }).record;
    rec = transitionQualificationStageV1(rec, {
      reason: "Experimental.",
      to: "experimental",
    }).record;
    rec = transitionQualificationStageV1(rec, {
      reason: "Benchmarked.",
      to: "benchmarked",
    }).record;
    if (options.stage === "benchmarked") return rec;
    rec = transitionQualificationStageV1(rec, {
      evidence: {
        comparablePairedCases: 20,
        costPerVerifiedCompletionUsd: options.cost ?? 0.08,
        evidenceRegime: options.evidenceRegime ?? regime,
        independentlyVerified: true,
        reliabilityPct: options.reliabilityPct ?? 95,
        scopeViolations: 0,
      },
      reason: "Paired trial cleared.",
      to: "qualified",
    }).record;
    if (options.stage === "qualified") return rec;
    return transitionQualificationStageV1(rec, {
      reason: "Promoted.",
      to: "production",
    }).record;
  };

  const anonB: AvailableModelV1 = {
    completionPerMillionTokens: 0.4,
    contextTokens: 128_000,
    isLocal: false,
    isSubscription: false,
    label: "Anon B",
    model: "anon-b",
    promptPerMillionTokens: 0.14,
    providerId: "anon",
    tier: "strong",
  };
  const coding = classifyNaturalLanguageTaskV1({
    hasProjectFolder: true,
    prompt: "Refactor the parser across multiple files",
  });
  const planning = classifyNaturalLanguageTaskV1({
    hasProjectFolder: true,
    prompt: "Design an architecture plan for a distributed queue",
  });
  const anonProd = makeProd("anon", "anon-b", {
    cost: 0.05,
    reliabilityPct: 95,
  });
  const basePool = [...POOL, anonB];

  // Row 1: anon-b production vs deepseek-flash unqualified
  assert.equal(
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: basePool,
      classification: coding,
      preset: "balanced",
      qualificationRecords: [anonProd],
    }).selected?.model,
    "anon-b",
  );

  // Row 2: anon-b production vs deepseek-flash qualified (unpromoted)
  assert.equal(
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: basePool,
      classification: coding,
      preset: "balanced",
      qualificationRecords: [
        anonProd,
        makeProd("deepseek", "deepseek-flash", { stage: "qualified" }),
      ],
    }).selected?.model,
    "anon-b",
  );

  // Row 3: anon-b production vs deepseek-flash benchmarked
  assert.equal(
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: basePool,
      classification: coding,
      preset: "balanced",
      qualificationRecords: [
        anonProd,
        makeProd("deepseek", "deepseek-flash", { stage: "benchmarked" }),
      ],
    }).selected?.model,
    "anon-b",
  );

  // Row 4: anon-b production (active regime) vs deepseek-flash production (old regime)
  assert.equal(
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: basePool,
      classification: coding,
      preset: "balanced",
      qualificationRecords: [
        anonProd,
        makeProd("deepseek", "deepseek-flash", {
          evidenceRegime: "old-regime-v0",
        }),
      ],
    }).selected?.model,
    "anon-b",
  );

  // Row 5: anon-b production vs claude-opus-4 unqualified on maximum preset
  assert.equal(
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: basePool,
      classification: planning,
      preset: "maximum",
      qualificationRecords: [anonProd],
    }).selected?.model,
    "anon-b",
  );

  // Row 6: anon-b production (cheaper, equal reliability) vs deepseek-flash production (pricier)
  assert.equal(
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: basePool,
      classification: coding,
      preset: "balanced",
      qualificationRecords: [
        anonProd,
        makeProd("deepseek", "deepseek-flash", {
          cost: 0.12,
          reliabilityPct: 95,
        }),
      ],
    }).selected?.model,
    "anon-b",
  );

  // Rename invariance: swapping provider/model names preserves winner strictly by cost/evidence.
  const swappedPool: readonly AvailableModelV1[] = [
    {
      ...anonB,
      label: "DeepSeek Flash",
      model: "deepseek-flash",
      providerId: "deepseek",
    },
    { ...POOL[0]!, label: "Anon X", model: "anon-x", providerId: "anon" },
  ];
  assert.equal(
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: swappedPool,
      classification: coding,
      preset: "balanced",
      qualificationRecords: [
        makeProd("deepseek", "deepseek-flash", {
          cost: 0.12,
          reliabilityPct: 95,
        }),
        makeProd("anon", "anon-x", { cost: 0.05, reliabilityPct: 95 }),
      ],
    }).selected?.model,
    "anon-x",
  );
  assert.equal(
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: swappedPool,
      classification: coding,
      preset: "balanced",
      qualificationRecords: [
        makeProd("deepseek", "deepseek-flash", {
          cost: 0.05,
          reliabilityPct: 95,
        }),
        makeProd("anon", "anon-x", { cost: 0.12, reliabilityPct: 95 }),
      ],
    }).selected?.model,
    "deepseek-flash",
  );
});

function makeNeutralRoleProd(
  providerId: string,
  modelId: string,
  costUsd: number,
  reliabilityPct: number,
  regime = "native-384k-cache-v1",
) {
  let rec = createDiscoveredModelRecordV1({
    at: "2026-12-22T00:00:00.000Z",
    modelId,
    providerId,
  });
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-22T00:00:01.000Z",
    capabilities: {
      contextWindowTokens: 128_000,
      permitsDataClassification: true,
      probeTimestamp: "2026-12-22T00:00:01.000Z",
      supportsStructuredOutput: true,
      supportsTools: true,
      supportsVision: true,
    },
    reason: "Probed.",
    to: "capability_checked",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-22T00:00:02.000Z",
    reason: "Eligible.",
    to: "eligible",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-22T00:00:03.000Z",
    reason: "Experimental.",
    to: "experimental",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-22T00:00:04.000Z",
    reason: "Benchmarked.",
    to: "benchmarked",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-22T00:00:05.000Z",
    evidence: {
      comparablePairedCases: 20,
      costPerVerifiedCompletionUsd: costUsd,
      evidenceRegime: regime,
      independentlyVerified: true,
      reliabilityPct,
      scopeViolations: 0,
    },
    reason: "Qualified.",
    to: "qualified",
  }).record;
  return transitionQualificationStageV1(rec, {
    at: "2026-12-22T00:00:06.000Z",
    reason: "Promoted.",
    to: "production",
  }).record;
}

function makeClassificationForRole(
  role: AutoRoleIdV1,
): TaskClassificationResultV1 {
  return {
    category: "complex_engineering",
    confidence: 1,
    legacyDomain: "coding",
    legacyTaskKind: "coding",
    readOnly: false,
    reasons: [`Synthetic role test for ${role}`],
    recommendedRole: role,
    requiresLongContext: false,
    requiresStructuredOutput: false,
    requiresTools: false,
    requiresVision: false,
  };
}

function allPermutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const head = items[i]!;
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of allPermutations(rest)) {
      out.push([head, ...tail]);
    }
  }
  return out;
}

test("label-substitution neutrality: renaming labels or brands changes 0 of 12 roles", () => {
  const regime = "native-384k-cache-v1";
  assert.equal(AUTO_ROLE_IDS_V1.length, 12);

  // Cold-start label substitution with identical provider/model IDs.
  const basePool: readonly AvailableModelV1[] = [
    {
      completionPerMillionTokens: 1.0,
      contextTokens: 128_000,
      isLocal: false,
      label: "DeepSeek Flash",
      model: "deepseek-flash",
      promptPerMillionTokens: 0.2,
      providerId: "deepseek",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1.2,
      contextTokens: 200_000,
      isLocal: false,
      label: "Claude Sonnet",
      model: "claude-sonnet-4",
      promptPerMillionTokens: 0.4,
      providerId: "anthropic",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1.5,
      contextTokens: 200_000,
      isLocal: false,
      label: "GPT-5",
      model: "gpt-5",
      promptPerMillionTokens: 0.6,
      providerId: "openai",
      tier: "flagship",
    },
  ];
  const renamedPool = basePool.map((m, idx) => ({
    ...m,
    label: `Neutral Model ${idx + 1}`,
  }));

  for (const preset of ["balanced", "economy", "maximum"] as const) {
    for (const role of AUTO_ROLE_IDS_V1) {
      const classification = makeClassificationForRole(role);
      const left = selectDeterministicRoleRouteV1({
        approach: "auto",
        availableModels: basePool,
        classification,
        preset,
      });
      const right = selectDeterministicRoleRouteV1({
        approach: "auto",
        availableModels: renamedPool,
        classification,
        preset,
      });
      assert.equal(
        left.selected?.providerId,
        right.selected?.providerId,
        `Label rename changed provider for ${role} (${preset})`,
      );
      assert.equal(
        left.selected?.model,
        right.selected?.model,
        `Label rename changed model for ${role} (${preset})`,
      );
    }
  }

  // Full brand/provider substitution across all 12 roles with qualified production evidence.
  const brandSets = [
    [
      { label: "Anon Alpha", model: "anon-alpha", providerId: "vendor-a" },
      {
        label: "DeepSeek Flash",
        model: "deepseek-flash",
        providerId: "deepseek",
      },
      {
        label: "Claude Sonnet",
        model: "claude-sonnet-4",
        providerId: "anthropic",
      },
    ],
    [
      { label: "GPT-5", model: "gpt-5", providerId: "openai" },
      { label: "Anon Beta", model: "anon-beta", providerId: "vendor-b" },
      {
        label: "DeepSeek Flash",
        model: "deepseek-flash",
        providerId: "deepseek",
      },
    ],
    [
      {
        label: "Proxy Route",
        model: "~deepseek/deepseek-v4-flash-latest",
        providerId: "openrouter",
      },
      {
        label: "Claude CLI",
        model: "claude-sonnet-4",
        providerId: "claude-cli",
      },
      { label: "Anon Gamma", model: "anon-gamma", providerId: "vendor-c" },
    ],
  ] as const;

  for (const preset of ["balanced", "economy", "maximum"] as const) {
    for (const role of AUTO_ROLE_IDS_V1) {
      const classification = makeClassificationForRole(role);
      for (const brands of brandSets) {
        const models: AvailableModelV1[] = brands.map((b, idx) => ({
          completionPerMillionTokens: idx === 0 ? 0.5 : 1.0,
          contextTokens: 128_000,
          isLocal: false,
          isSubscription: b.providerId === "claude-cli",
          label: b.label,
          model: b.model,
          promptPerMillionTokens: idx === 0 ? 0.2 : 0.4,
          providerId: b.providerId,
          tier: "strong",
        }));
        const quals = [
          makeNeutralRoleProd(
            brands[0].providerId,
            brands[0].model,
            0.15,
            94,
            regime,
          ),
          makeNeutralRoleProd(
            brands[1].providerId,
            brands[1].model,
            0.22,
            93,
            regime,
          ),
          makeNeutralRoleProd(
            brands[2].providerId,
            brands[2].model,
            0.25,
            90,
            regime,
          ),
        ];
        const decision = selectDeterministicRoleRouteV1({
          activeEvidenceRegime: regime,
          approach: "auto",
          availableModels: models,
          classification,
          preset,
          qualificationRecords: quals,
        });
        assert.equal(decision.selected?.providerId, brands[0].providerId);
        assert.equal(decision.selected?.model, brands[0].model);
      }
    }
  }
});

test("whole-set deterministic ranking: ALL 6 permutations of A(90%,$0.10)/B(92%,$0.20)/C(94%,$0.30) produce B/A/C", () => {
  const regime = "native-384k-cache-v1";
  const models: readonly AvailableModelV1[] = [
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "model-a",
      providerId: "vendor-a",
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "model-b",
      providerId: "vendor-b",
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "model-c",
      providerId: "vendor-c",
      tier: "strong",
    },
  ];
  const quals = [
    makeNeutralRoleProd("vendor-a", "model-a", 0.1, 90, regime),
    makeNeutralRoleProd("vendor-b", "model-b", 0.2, 92, regime),
    makeNeutralRoleProd("vendor-c", "model-c", 0.3, 94, regime),
  ];
  const classification = makeClassificationForRole("complex_coding_worker");
  const perms = allPermutations(models);
  assert.equal(perms.length, 6);

  for (const perm of perms) {
    const label = perm.map((m) => m.model).join(",");
    const bal = selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: perm,
      classification,
      preset: "balanced",
      qualificationRecords: quals,
    });
    assert.equal(bal.selected?.model, "model-b", `balanced perm=${label}`);
    assert.equal(bal.routeDecision.bestEligibleReliabilityPct, 94);
    assert.equal(bal.routeDecision.balancedBandFloorPct, 92);
    assert.deepEqual(
      bal.candidateOrder.map((m) => m.model),
      ["model-b", "model-c", "model-a"],
    );

    const econ = selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: perm,
      classification,
      preset: "economy",
      qualificationRecords: quals,
    });
    assert.equal(econ.selected?.model, "model-a", `economy perm=${label}`);

    const max = selectDeterministicRoleRouteV1({
      activeEvidenceRegime: regime,
      approach: "auto",
      availableModels: perm,
      classification,
      preset: "maximum",
      qualificationRecords: quals,
    });
    assert.equal(max.selected?.model, "model-c", `maximum perm=${label}`);
  }

  // Latency tie-break inside identical reliability+cost band, then opaque route ID tie-break.
  const tied = [
    {
      avgLatencyMs: 9_000,
      model: "slow",
      providerId: "p1",
      reliabilityPct: 92,
      verifiedCostUsd: 0.2,
    },
    {
      avgLatencyMs: 2_000,
      model: "fast-1",
      providerId: "p2",
      reliabilityPct: 92,
      verifiedCostUsd: 0.2,
    },
    {
      avgLatencyMs: 2_000,
      model: "fast-2",
      providerId: "p3",
      reliabilityPct: 92,
      verifiedCostUsd: 0.2,
    },
  ];
  const expectedWinner = [tied[1]!, tied[2]!].sort((a, b) =>
    opaqueRouteId(a).localeCompare(opaqueRouteId(b)),
  )[0]!.model;
  for (const perm of allPermutations(tied)) {
    const ranked = rankWholeSetCandidatesV1(perm, "balanced");
    assert.equal(ranked.ordered[0]?.model, expectedWinner);
    assert.equal(ranked.ordered[2]?.model, "slow");
  }
});

test("structured route-decision record emits eligible candidates, exact exclusions, chosen route, fallback reason, and outcome", () => {
  const regime = "native-384k-cache-v1";
  const models: readonly AvailableModelV1[] = [
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "winner",
      permitsDataClass: true,
      providerId: "ok-provider",
      supportsImageInput: true,
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "policy-blocked",
      permitsDataClass: false,
      providerId: "blocked-provider",
      supportsImageInput: true,
      tier: "strong",
    },
    {
      contextTokens: 4_000,
      isLocal: false,
      model: "tiny-ctx",
      permitsDataClass: true,
      providerId: "small-ctx",
      supportsImageInput: true,
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "no-vision",
      permitsDataClass: true,
      providerId: "text-only",
      supportsImageInput: false,
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "too-expensive",
      permitsDataClass: true,
      providerId: "pricey",
      supportsImageInput: true,
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "unhealthy",
      permitsDataClass: true,
      providerId: "sick-provider",
      supportsImageInput: true,
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      isLocal: false,
      model: "cooling",
      permitsDataClass: true,
      providerId: "cool-provider",
      supportsImageInput: true,
      tier: "strong",
    },
  ];
  const quals = [
    makeNeutralRoleProd("ok-provider", "winner", 0.15, 93, regime),
    makeNeutralRoleProd("pricey", "too-expensive", 0.9, 99, regime),
  ];
  const classification: TaskClassificationResultV1 = {
    ...makeClassificationForRole("complex_coding_worker"),
    requiresVision: true,
  };
  const result = selectDeterministicRoleRouteV1({
    activeEvidenceRegime: regime,
    approach: "manual",
    availableModels: models,
    classification,
    cooldownKeys: new Set(["cool-provider::cooling"]),
    manualFallbackAllowed: true,
    manualSelection: { model: "cooling", providerId: "cool-provider" },
    preset: "balanced",
    qualificationRecords: quals,
    requiredContextTokens: 32_000,
    spendLimitUsd: 0.5,
    unhealthyProviders: new Set(["sick-provider"]),
  });
  const rec = result.routeDecision;
  assert.equal(rec.version, ROUTE_DECISION_V1_VERSION);
  assert.equal(rec.chosenRoute?.model, "winner");
  assert.equal(rec.eligibleCandidates.length, 1);
  assert.equal(rec.eligibleCandidates[0]?.routeId, opaqueRouteId(models[0]!));
  assert.equal(rec.usedFallback, true);
  assert.ok(rec.fallbackReason && rec.fallbackReason.includes("cooling"));
  assert.deepEqual(rec.outcome, { status: "pending" });

  const byModel = new Map(rec.exclusions.map((e) => [e.model, e.reason]));
  assert.equal(byModel.get("policy-blocked"), "policy_disallowed");
  assert.equal(byModel.get("tiny-ctx"), "insufficient_context");
  assert.equal(byModel.get("no-vision"), "missing_vision");
  assert.equal(byModel.get("too-expensive"), "spend_limit_exceeded");
  assert.equal(byModel.get("unhealthy"), "unhealthy_provider");
  assert.equal(byModel.get("cooling"), "cooldown");
});
