import {
  AUTO_PROMOTION_POLICY_VERSION,
  DEFAULT_PAIRED_MIN_RELIABILITY_PCT,
  evaluatePairedAutoPromotionV1,
} from "./auto-promotion-policy.js";
import { isLocalCliProviderId } from "./local-cli-providers.js";
import type { AutonomousEvalCandidateSummaryV1 } from "./autonomous-model-eval.js";
import {
  createDiscoveredModelRecordV1,
  type ModelQualificationRecordV1,
  transitionQualificationStageV1,
} from "./model-qualification.js";
import {
  CURRENT_AUTO_EVIDENCE_REGIME,
  type AvailableModelV1,
} from "./model-routes.js";
import {
  DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS,
  type ModelScorecardV1,
} from "./model-scorecard.js";

export function recordScreeningResults(
  records: readonly ModelQualificationRecordV1[],
  summaries: readonly AutonomousEvalCandidateSummaryV1[],
  evalCandidatesMeta: readonly AvailableModelV1[],
  nowIso: string,
) {
  const existing = [...records];

  for (const cand of summaries) {
    if (
      cand.evaluatedProbes <= 0 ||
      (cand.actualModelId && cand.actualModelId !== cand.model)
    )
      continue;
    const idx = existing.findIndex(
      (rec) => rec.providerId === cand.providerId && rec.modelId === cand.model,
    );
    let record =
      idx >= 0 &&
      (existing[idx]!.modelRevision === cand.modelRevision ||
        ["retired", "deprecated"].includes(existing[idx]!.stage))
        ? existing[idx]!
        : createDiscoveredModelRecordV1({
            at: nowIso,
            modelId: cand.model,
            ...(cand.modelRevision
              ? { modelRevision: cand.modelRevision }
              : {}),
            providerId: cand.providerId,
          });
    const candMeta = evalCandidatesMeta.find(
      (m) => m.providerId === cand.providerId && m.model === cand.model,
    );
    if (!candMeta) {
      continue;
    }
    if (record.stage === "discovered") {
      const capRes = transitionQualificationStageV1(record, {
        at: nowIso,
        capabilities: {
          contextWindowTokens: candMeta.contextTokens ?? 8_192,
          permitsDataClassification: candMeta.permitsDataClass === true,
          probeTimestamp: nowIso,
          supportsStructuredOutput:
            candMeta.supportsStructuredOutput === true ||
            cand.structuredOutputPassed === true,
          supportsTools: candMeta.supportsTools === true,
          supportsVision: candMeta.supportsImageInput === true,
        },
        reason: "Probed during autonomous model evaluation cycle.",
        to: "capability_checked",
      });
      if (!capRes.ok) {
        continue;
      }
      record = capRes.record;
    } else if (
      record.stage === "capability_checked" &&
      candMeta.permitsDataClass === true &&
      !record.capabilities?.permitsDataClassification
    ) {
      record = {
        ...record,
        capabilities: {
          contextWindowTokens:
            candMeta.contextTokens ??
            record.capabilities?.contextWindowTokens ??
            8_192,
          permitsDataClassification: true,
          probeTimestamp: nowIso,
          supportsStructuredOutput:
            candMeta.supportsStructuredOutput === true ||
            cand.structuredOutputPassed === true ||
            record.capabilities?.supportsStructuredOutput === true,
          supportsTools:
            candMeta.supportsTools ??
            record.capabilities?.supportsTools ??
            false,
          supportsVision:
            candMeta.supportsImageInput ??
            record.capabilities?.supportsVision ??
            false,
        },
        updatedAt: nowIso,
      };
    } else if (
      cand.structuredOutputPassed === true &&
      record.capabilities &&
      !record.capabilities.supportsStructuredOutput
    ) {
      record = {
        ...record,
        capabilities: {
          ...record.capabilities,
          probeTimestamp: nowIso,
          supportsStructuredOutput: true,
        },
        updatedAt: nowIso,
      };
    }
    if (record.stage === "capability_checked") {
      const eligRes = transitionQualificationStageV1(record, {
        at: nowIso,
        reason: "Passed basic context and classification eligibility.",
        to: "eligible",
      });
      if (eligRes.ok) {
        record = eligRes.record;
      }
    }
    if (record.stage === "eligible") {
      const expRes = transitionQualificationStageV1(record, {
        at: nowIso,
        reason: "Entered experimental evaluation via autonomous screening.",
        to: "experimental",
      });
      if (expRes.ok) {
        record = expRes.record;
      }
    }
    if (record.stage === "experimental" && cand.passedProbes > 0) {
      const reliabilityPct = Math.round(
        (cand.passedProbes / cand.evaluatedProbes) * 100,
      );
      const benchRes = transitionQualificationStageV1(record, {
        at: nowIso,
        evidence: {
          comparablePairedCases: cand.evaluatedProbes,
          evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
          independentlyVerified: false,
          reliabilityPct,
          scopeViolations: 0,
        },
        reason: `Completed ${cand.evaluatedProbes} screening probe(s) (${cand.passedProbes} passed).`,
        to: "benchmarked",
      });
      if (benchRes.ok) {
        record = benchRes.record;
      }
    }
    if (idx >= 0) existing[idx] = record;
    else existing.push(record);
  }
  return existing;
}

export function codingCandidateEligible(model: AvailableModelV1): boolean {
  return (
    !isLocalCliProviderId(model.providerId) &&
    model.supportsTools === true &&
    model.permitsDataClass === true &&
    (model.isLocal === true ||
      model.isSubscription === true ||
      [model.promptPerMillionTokens, model.completionPerMillionTokens].every(
        (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
      ))
  );
}

// Recover from a restart between the scorecard write and the routing policy
// write. Never treat a screening probe as a paired completion.
export function reconcileCodingQualifications(
  state: ModelScorecardV1,
  candidates: readonly AvailableModelV1[],
  records: readonly ModelQualificationRecordV1[],
  now: Date,
): readonly ModelQualificationRecordV1[] {
  const regime = CURRENT_AUTO_EVIDENCE_REGIME;
  const champion = Object.values(state.champions ?? {}).find(
    (c) =>
      c.taskKind === "coding" &&
      c.engineId === "native" &&
      c.evidenceRegime === regime,
  );
  const at = now.toISOString();
  const trial =
    champion &&
    state.pairedTrials?.find(
      (t) =>
        t.engineId === "native" &&
        t.taskKind === "coding" &&
        t.evidenceRegime === regime &&
        t.lastDecision === "promote" &&
        t.challengerModelId === champion.modelId &&
        t.challengerProviderId === champion.providerId &&
        t.challengerModelRevision === champion.modelRevision &&
        t.incumbentModelId === champion.priorChampion?.modelId &&
        t.incumbentProviderId === champion.priorChampion?.providerId &&
        Date.parse(t.updatedAt) <= now.getTime() &&
        Date.parse(t.updatedAt) >= Date.parse(champion.promotedAt),
    );
  const fresh = trial?.cases.filter((c) => {
    const age = now.getTime() - Date.parse(c.batchId);
    return (
      /^[0-9a-f]{64}$/u.test(c.caseId) &&
      /^\d{4}-\d{2}-\d{2}$/u.test(c.batchId) &&
      age >= 0 &&
      age < DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS
    );
  });
  const result = fresh && evaluatePairedAutoPromotionV1(fresh);
  const next = records.map((record) => {
    const valid =
      trial &&
      champion &&
      result?.decision === "promote" &&
      champion.baselineVerifiedPasses > 0 &&
      champion.baselineReliabilityPct >= DEFAULT_PAIRED_MIN_RELIABILITY_PCT &&
      champion.baselineScopeViolations === 0 &&
      record.providerId === champion.providerId &&
      record.modelId === champion.modelId &&
      record.modelRevision === champion.modelRevision &&
      record.capabilities?.supportsTools &&
      record.evidence?.evidenceRegime === regime &&
      record.evidence.scopeViolations === 0 &&
      !state.buckets.some(
        (b) =>
          b.providerId === record.providerId &&
          b.modelId === record.modelId &&
          b.taskKind === "coding" &&
          b.evidenceRegime === regime &&
          (b.scopeViolations ?? 0) > 0,
      );
    if (
      record.stage === "production" &&
      record.evidence?.codingTrialAt &&
      !valid
    ) {
      const reason =
        "Paired coding evidence expired, failed promotion policy v2, or champion changed.";
      const rolled = transitionQualificationStageV1(record, {
        to: "qualified",
        reason,
        at,
      });
      return transitionQualificationStageV1(rolled.record, {
        to: "benchmarked",
        reason,
        at,
      }).record;
    }
    if (
      valid &&
      record.stage === "production" &&
      record.evidence &&
      (record.evidence.promotionPolicyVersion ?? 1) <
        AUTO_PROMOTION_POLICY_VERSION
    ) {
      return {
        ...record,
        evidence: {
          ...record.evidence,
          promotionPolicyVersion: AUTO_PROMOTION_POLICY_VERSION,
        },
        updatedAt: at,
      };
    }
    if (
      !valid ||
      !trial ||
      !result ||
      record.stage !== "benchmarked" ||
      !candidates.some(
        (m) =>
          m.providerId === record.providerId &&
          m.model === record.modelId &&
          codingCandidateEligible(m),
      )
    )
      return record;
    const metrics = result.challengerMetrics;
    const qualified = transitionQualificationStageV1(record, {
      at,
      reason: result.reason,
      to: "qualified",
      evidence: {
        comparablePairedCases: result.matchedCaseCount,
        independentlyVerified: true,
        codingTrialAt: trial.updatedAt,
        evidenceRegime: regime,
        promotionPolicyVersion: result.policyVersion,
        scopeViolations: 0,
        reliabilityPct: metrics.verifiedPassRatePct,
        ...(metrics.spendPerVerifiedSuccessUsd !== null
          ? { costPerVerifiedCompletionUsd: metrics.spendPerVerifiedSuccessUsd }
          : {}),
      },
    });
    if (!qualified.ok) return record;
    const production = transitionQualificationStageV1(qualified.record, {
      at,
      reason: result.reason,
      to: "production",
      priorProduction: {
        providerId: trial.incumbentProviderId,
        modelId: trial.incumbentModelId,
        ...(trial.incumbentModelRevision
          ? { modelRevision: trial.incumbentModelRevision }
          : {}),
      },
    });
    return production.ok ? production.record : record;
  });
  return next.some((r, i) => r !== records[i]) ? next : records;
}
