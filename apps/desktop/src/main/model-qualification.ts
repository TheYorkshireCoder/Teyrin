/**
 * Controlled model qualification lifecycle (Phase 1.7).
 *
 * Newly discovered models progress strictly through governed stages before
 * entering production Auto role routing. Advertised capabilities and external
 * leaderboards never promote a model automatically.
 */

export const MODEL_QUALIFICATION_STAGES_V1 = [
  "discovered",
  "capability_checked",
  "eligible",
  "experimental",
  "benchmarked",
  "qualified",
  "production",
  "deprecated",
  "retired",
] as const;

export type ModelQualificationStageV1 =
  (typeof MODEL_QUALIFICATION_STAGES_V1)[number];

const ALLOWED_STAGE_TRANSITIONS: Readonly<
  Record<ModelQualificationStageV1, readonly ModelQualificationStageV1[]>
> = {
  benchmarked: ["qualified", "experimental", "deprecated", "retired"],
  capability_checked: ["eligible", "deprecated", "retired"],
  deprecated: ["eligible", "retired"],
  discovered: ["capability_checked", "deprecated", "retired"],
  eligible: ["experimental", "deprecated", "retired"],
  experimental: ["benchmarked", "eligible", "deprecated", "retired"],
  production: ["qualified", "deprecated", "retired"],
  qualified: ["production", "benchmarked", "deprecated", "retired"],
  retired: [],
};

export interface VerifiedModelCapabilitiesV1 {
  readonly contextWindowTokens: number;
  readonly permitsDataClassification: boolean;
  readonly probeTimestamp: string;
  readonly supportsStructuredOutput: boolean;
  readonly supportsTools: boolean;
  readonly supportsVision: boolean;
}

export interface ModelQualificationEvidenceV1 {
  /** Native coding only. A rollback must not replay the same approval. */
  readonly codingTrialAt?: string;
  readonly comparablePairedCases: number;
  readonly costPerVerifiedCompletionUsd?: number;
  readonly evidenceRegime: string;
  readonly independentlyVerified: boolean;
  readonly promotionPolicyVersion?: number;
  readonly reliabilityPct: number;
  readonly scopeViolations: number;
}

export interface ModelQualificationRecordV1 {
  readonly capabilities?: VerifiedModelCapabilitiesV1;
  readonly evidence?: ModelQualificationEvidenceV1;
  readonly history: readonly {
    readonly at: string;
    readonly from?: ModelQualificationStageV1;
    readonly reason: string;
    readonly to: ModelQualificationStageV1;
  }[];
  readonly modelId: string;
  readonly priorProduction?: {
    readonly modelId: string;
    readonly modelRevision?: string;
    readonly providerId: string;
  };
  readonly modelRevision?: string;
  readonly providerId: string;
  readonly stage: ModelQualificationStageV1;
  readonly updatedAt: string;
}

export const MIN_QUALIFICATION_PAIRED_CASES = 10;
export const MIN_QUALIFICATION_RELIABILITY_PCT = 80;

export function qualificationKey(
  providerId: string,
  modelId: string,
  modelRevision?: string,
): string {
  return `${providerId}\u0000${modelId}\u0000${modelRevision ?? ""}`;
}

export function canTransitionQualificationStageV1(
  from: ModelQualificationStageV1,
  to: ModelQualificationStageV1,
): boolean {
  return ALLOWED_STAGE_TRANSITIONS[from].includes(to);
}

export function createDiscoveredModelRecordV1(input: {
  readonly at?: string;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly providerId: string;
  readonly reason?: string;
}): ModelQualificationRecordV1 {
  const at = input.at ?? new Date().toISOString();
  return {
    history: [
      {
        at,
        reason: input.reason ?? "Model discovered from provider catalogue.",
        to: "discovered",
      },
    ],
    modelId: input.modelId,
    ...(input.modelRevision ? { modelRevision: input.modelRevision } : {}),
    providerId: input.providerId,
    stage: "discovered",
    updatedAt: at,
  };
}

export interface TransitionQualificationResultV1 {
  readonly ok: boolean;
  readonly reason: string;
  readonly record: ModelQualificationRecordV1;
}

export function transitionQualificationStageV1(
  record: ModelQualificationRecordV1,
  input: {
    readonly at?: string;
    readonly capabilities?: VerifiedModelCapabilitiesV1;
    readonly evidence?: ModelQualificationEvidenceV1;
    readonly priorProduction?: ModelQualificationRecordV1["priorProduction"];
    readonly reason: string;
    readonly to: ModelQualificationStageV1;
  },
): TransitionQualificationResultV1 {
  const at = input.at ?? new Date().toISOString();
  if (!canTransitionQualificationStageV1(record.stage, input.to)) {
    return {
      ok: false,
      reason: `Cannot move qualification from ${record.stage} to ${input.to}.`,
      record,
    };
  }

  const nextCapabilities = input.capabilities ?? record.capabilities;
  const nextEvidence = input.evidence ?? record.evidence;

  if (input.to === "capability_checked" && !nextCapabilities) {
    return {
      ok: false,
      reason: "Capability checks require probed capability measurements.",
      record,
    };
  }

  if (input.to === "eligible") {
    if (!nextCapabilities || nextCapabilities.contextWindowTokens <= 0) {
      return {
        ok: false,
        reason:
          "Model cannot become eligible without verified positive context length.",
        record,
      };
    }
    if (!nextCapabilities.permitsDataClassification) {
      return {
        ok: false,
        reason:
          "Model cannot become eligible while data classification is disallowed.",
        record,
      };
    }
  }

  if (input.to === "qualified" || input.to === "production") {
    if (!nextEvidence) {
      return {
        ok: false,
        reason: `Promoting to ${input.to} requires comparable benchmark evidence.`,
        record,
      };
    }
    if (!nextEvidence.independentlyVerified) {
      return {
        ok: false,
        reason: `Promoting to ${input.to} requires independently verified completion.`,
        record,
      };
    }
    if (nextEvidence.scopeViolations > 0) {
      return {
        ok: false,
        reason: `Cannot promote model with ${nextEvidence.scopeViolations} scope violation(s).`,
        record,
      };
    }
    if (
      nextEvidence.comparablePairedCases < MIN_QUALIFICATION_PAIRED_CASES ||
      nextEvidence.reliabilityPct < MIN_QUALIFICATION_RELIABILITY_PCT
    ) {
      return {
        ok: false,
        reason: `Promoting to ${input.to} requires at least ${MIN_QUALIFICATION_PAIRED_CASES} comparable cases and ${MIN_QUALIFICATION_RELIABILITY_PCT}% verified reliability.`,
        record,
      };
    }
  }

  return {
    ok: true,
    reason: input.reason,
    record: {
      ...(nextCapabilities ? { capabilities: nextCapabilities } : {}),
      ...(nextEvidence ? { evidence: nextEvidence } : {}),
      history: [
        ...record.history.slice(-31),
        {
          at,
          from: record.stage,
          reason: input.reason,
          to: input.to,
        },
      ],
      modelId: record.modelId,
      ...(record.modelRevision ? { modelRevision: record.modelRevision } : {}),
      ...(input.priorProduction
        ? { priorProduction: input.priorProduction }
        : record.priorProduction
          ? { priorProduction: record.priorProduction }
          : {}),
      providerId: record.providerId,
      stage: input.to,
      updatedAt: at,
    },
  };
}

/**
 * Immediate rollback of a production model back to qualified/deprecated status,
 * returning the recorded prior production target when available.
 */
export function rollbackQualificationV1(
  record: ModelQualificationRecordV1,
  input: { readonly at?: string; readonly reason: string },
): {
  readonly restoredTarget?: ModelQualificationRecordV1["priorProduction"];
  readonly record: ModelQualificationRecordV1;
} {
  const at = input.at ?? new Date().toISOString();
  const nextStage: ModelQualificationStageV1 =
    record.stage === "production" ? "qualified" : "deprecated";
  return {
    ...(record.priorProduction
      ? { restoredTarget: record.priorProduction }
      : {}),
    record: {
      ...record,
      history: [
        ...record.history.slice(-31),
        {
          at,
          from: record.stage,
          reason: input.reason,
          to: nextStage,
        },
      ],
      stage: nextStage,
      updatedAt: at,
    },
  };
}

export function isProductionQualifiedV1(
  record: ModelQualificationRecordV1 | undefined,
  activeEvidenceRegime?: string,
): boolean {
  if (!record || record.stage !== "production") return false;
  if (
    activeEvidenceRegime &&
    record.evidence?.evidenceRegime !== activeEvidenceRegime
  ) {
    return false;
  }
  return true;
}
