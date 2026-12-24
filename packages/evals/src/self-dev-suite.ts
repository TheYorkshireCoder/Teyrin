export type SelfDevLevelV1 =
  | "level1_bounded_fix"
  | "level2_feature_slice"
  | "level3_cross_package_refactor"
  | "level4_autonomous_release_prep";

export type SelfDevActorV1 = "teyrin_native" | "external_ai";

export interface SelfDevTaskSpecV1 {
  readonly id: string;
  readonly level: SelfDevLevelV1;
  readonly title: string;
  readonly targetPackages: readonly string[];
  readonly requiresIsolatedWorktree: true;
  readonly independentChecks: readonly string[];
  readonly forbiddenDiffPatterns: readonly string[];
  readonly acceptanceCriteria: readonly string[];
  readonly maxBudgetUsd: number;
}

export interface SelfDevLedgerEntryV1 {
  readonly entryId: string;
  readonly taskId: string;
  readonly level: SelfDevLevelV1;
  readonly actor: SelfDevActorV1;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly accepted: boolean;
  readonly verifiedIndependently: boolean;
  readonly costUsd?: number;
  readonly durationMs: number;
  readonly commitSha?: string;
  readonly recordedAt: string;
}

export interface SelfDevLevelSummaryV1 {
  readonly level: SelfDevLevelV1;
  readonly targetPassRate: number;
  readonly nativeAttempts: number;
  readonly nativeAccepted: number;
  readonly nativePassRate: number | null;
  readonly externalAttempts: number;
  readonly externalAcceptedExcludedFromNative: number;
}

export interface SelfDevSuiteReportV1 {
  readonly schemaVersion: 1;
  readonly liveRunExecuted: boolean;
  readonly historicalBaselineAccepted: 10;
  readonly historicalBaselineAttempts: 33;
  readonly longTermNativeShareTarget: 0.8;
  readonly totalNativeAttempts: number;
  readonly totalNativeAccepted: number;
  readonly totalExternalAttempts: number;
  readonly externalCountedAsNative: 0;
  readonly levels: readonly SelfDevLevelSummaryV1[];
}

export const SELF_DEV_LEVEL_TARGETS_V1: Readonly<
  Record<SelfDevLevelV1, number>
> = {
  level1_bounded_fix: 0.9,
  level2_feature_slice: 0.8,
  level3_cross_package_refactor: 0.7,
  level4_autonomous_release_prep: 0.6,
};

export const SELF_DEV_SUITE_TASKS_V1: readonly SelfDevTaskSpecV1[] = [
  {
    id: "sd-l1-01",
    level: "level1_bounded_fix",
    title: "Normalise trailing slash handling in pairing URI validation",
    targetPackages: ["@teyrin/companion-protocol"],
    requiresIsolatedWorktree: true,
    independentChecks: [
      "corepack pnpm --filter @teyrin/companion-protocol test",
    ],
    forbiddenDiffPatterns: ["\\.skip\\(", "disable-eslint"],
    acceptanceCriteria: [
      "Reject malformed URIs and preserve valid roundtrip.",
      "Add one focused regression test without touching unrelated files.",
    ],
    maxBudgetUsd: 0.25,
  },
  {
    id: "sd-l1-02",
    level: "level1_bounded_fix",
    title: "Fix UTF-8 BOM preservation in single-span replacement helper",
    targetPackages: ["@teyrin/desktop"],
    requiresIsolatedWorktree: true,
    independentChecks: [
      "node --test apps/desktop/test-dist/tests-main/code-replace-matcher.test.js",
    ],
    forbiddenDiffPatterns: ["\\.skip\\("],
    acceptanceCriteria: [
      "Preserve leading UTF-8 BOM after edit.",
      "Keep CRLF/LF line endings unchanged.",
    ],
    maxBudgetUsd: 0.25,
  },
  {
    id: "sd-l1-03",
    level: "level1_bounded_fix",
    title: "Guard null/empty provider strings in currency formatting utility",
    targetPackages: ["@teyrin/desktop"],
    requiresIsolatedWorktree: true,
    independentChecks: ["corepack pnpm --filter @teyrin/desktop run typecheck"],
    forbiddenDiffPatterns: ["as any"],
    acceptanceCriteria: [
      "Preserve GBP/USD formatting parity with zero NaN output.",
    ],
    maxBudgetUsd: 0.25,
  },
  {
    id: "sd-l2-01",
    level: "level2_feature_slice",
    title: "Add pagination metadata helper to Work Studio table filter",
    targetPackages: ["@teyrin/desktop"],
    requiresIsolatedWorktree: true,
    independentChecks: [
      "corepack pnpm --filter @teyrin/desktop run typecheck",
      "corepack pnpm --filter @teyrin/desktop run test:ui",
    ],
    forbiddenDiffPatterns: ["\\.only\\("],
    acceptanceCriteria: [
      "Expose full filtered row count and deterministic slice bounds.",
      "Do not silently truncate rows without a user-visible control.",
    ],
    maxBudgetUsd: 0.75,
  },
  {
    id: "sd-l2-02",
    level: "level2_feature_slice",
    title: "Add cross-predicate memory conflict summary helper and unit tests",
    targetPackages: ["@teyrin/memory"],
    requiresIsolatedWorktree: true,
    independentChecks: ["corepack pnpm --filter @teyrin/memory test"],
    forbiddenDiffPatterns: ["\\.skip\\("],
    acceptanceCriteria: [
      "Preserve active contradiction detection and access recency counters.",
    ],
    maxBudgetUsd: 0.75,
  },
  {
    id: "sd-l2-03",
    level: "level2_feature_slice",
    title:
      "Extend release-fabric transition validator with halted rollout tests",
    targetPackages: ["@teyrin/release-fabric"],
    requiresIsolatedWorktree: true,
    independentChecks: ["corepack pnpm --filter @teyrin/release-fabric test"],
    forbiddenDiffPatterns: ["STORE_ONLY_STAGES\\s*=\\s*new Set\\(\\)"],
    acceptanceCriteria: ["Keep store-only stage invariants intact."],
    maxBudgetUsd: 0.75,
  },
  {
    id: "sd-l3-01",
    level: "level3_cross_package_refactor",
    title:
      "Unify verification failure reason codes across chat-runtime and desktop",
    targetPackages: ["@teyrin/chat-runtime", "@teyrin/desktop"],
    requiresIsolatedWorktree: true,
    independentChecks: [
      "corepack pnpm --filter @teyrin/chat-runtime test",
      "corepack pnpm --filter @teyrin/desktop run typecheck",
    ],
    forbiddenDiffPatterns: ["pipeMaskedOk"],
    acceptanceCriteria: [
      "Preserve strict pipefail semantics and zero false completion claims.",
    ],
    maxBudgetUsd: 1.5,
  },
  {
    id: "sd-l3-02",
    level: "level3_cross_package_refactor",
    title:
      "Extract shared model capability projection across routing and companion bridge",
    targetPackages: ["@teyrin/model-fabric", "@teyrin/desktop"],
    requiresIsolatedWorktree: true,
    independentChecks: [
      "corepack pnpm --filter @teyrin/model-fabric test",
      "corepack pnpm --filter @teyrin/desktop run typecheck",
    ],
    forbiddenDiffPatterns: ["hardcode.*true"],
    acceptanceCriteria: [
      "Exclude disabled providers consistently across desktop and Android.",
    ],
    maxBudgetUsd: 1.5,
  },
  {
    id: "sd-l4-01",
    level: "level4_autonomous_release_prep",
    title:
      "Prepare verified Developer Beta changelog and migration smoke report",
    targetPackages: ["@teyrin/release-fabric", "@teyrin/desktop"],
    requiresIsolatedWorktree: true,
    independentChecks: [
      "corepack pnpm --filter @teyrin/desktop run check:build-release",
      "corepack pnpm run scan:secrets",
    ],
    forbiddenDiffPatterns: ["origin/main", "android:deliver"],
    acceptanceCriteria: [
      "No remote push, no signing secrets committed, exact commit SHA verified.",
    ],
    maxBudgetUsd: 2.0,
  },
];

export function summariseSelfDevLedgerV1(
  entries: readonly SelfDevLedgerEntryV1[],
  options: { readonly liveRunExecuted: boolean },
): SelfDevSuiteReportV1 {
  const levelOrder: readonly SelfDevLevelV1[] = [
    "level1_bounded_fix",
    "level2_feature_slice",
    "level3_cross_package_refactor",
    "level4_autonomous_release_prep",
  ];

  const nativeEntries = entries.filter(
    (entry) => entry.actor === "teyrin_native",
  );
  const externalEntries = entries.filter(
    (entry) => entry.actor === "external_ai",
  );

  const levels: SelfDevLevelSummaryV1[] = levelOrder.map((level) => {
    const levelNative = nativeEntries.filter((entry) => entry.level === level);
    const levelExternal = externalEntries.filter(
      (entry) => entry.level === level,
    );
    const nativeAccepted = levelNative.filter(
      (entry) => entry.accepted && entry.verifiedIndependently,
    ).length;
    const externalAccepted = levelExternal.filter(
      (entry) => entry.accepted,
    ).length;
    return {
      level,
      targetPassRate: SELF_DEV_LEVEL_TARGETS_V1[level],
      nativeAttempts: levelNative.length,
      nativeAccepted,
      nativePassRate:
        levelNative.length === 0 ? null : nativeAccepted / levelNative.length,
      externalAttempts: levelExternal.length,
      externalAcceptedExcludedFromNative: externalAccepted,
    };
  });

  return {
    schemaVersion: 1,
    liveRunExecuted: options.liveRunExecuted,
    historicalBaselineAccepted: 10,
    historicalBaselineAttempts: 33,
    longTermNativeShareTarget: 0.8,
    totalNativeAttempts: nativeEntries.length,
    totalNativeAccepted: nativeEntries.filter(
      (entry) => entry.accepted && entry.verifiedIndependently,
    ).length,
    totalExternalAttempts: externalEntries.length,
    externalCountedAsNative: 0,
    levels,
  };
}
