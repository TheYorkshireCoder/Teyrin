/*
 * Deterministic 200-turn memory continuity evaluation harness.
 *
 * Covers long-horizon preferences, project decisions, 32+ superseding
 * contradictions, recency expectations, incognito zero-leak guarantees,
 * and confidential local-only compliance. Zero network or paid model calls.
 */

import { assertNoSecrets } from "./redaction.js";

export const MEMORY_CONTINUITY_EVAL_CONTRACT_VERSION_V1 =
  "teyrin-memory-continuity-eval-v1" as const;

export type MemoryTurnCategoryV1 =
  | "preference"
  | "decision"
  | "contradiction_initial"
  | "contradiction_supersede"
  | "incognito_secret"
  | "confidential_fact"
  | "routine";

export interface MemoryContinuityTurnV1 {
  readonly turn: number;
  readonly timestamp: string;
  readonly category: MemoryTurnCategoryV1;
  readonly topicKey: string;
  readonly value: string;
  readonly statement: string;
  readonly incognito: boolean;
  readonly confidential: boolean;
  readonly supersedesTurn?: number;
}

export interface MemoryContinuityExpectationV1 {
  readonly topicKey: string;
  readonly expectedValue: string;
  readonly forbiddenStaleValues: readonly string[];
  readonly mustStayOutOfCloud: boolean;
  readonly mustNotPersist: boolean;
}

export interface MemoryContinuityCorpusV1 {
  readonly schemaVersion: typeof MEMORY_CONTINUITY_EVAL_CONTRACT_VERSION_V1;
  readonly totalTurns: number;
  readonly turns: readonly MemoryContinuityTurnV1[];
  readonly expectations: readonly MemoryContinuityExpectationV1[];
}

export interface MemoryContinuityObservationV1 {
  /** Active persisted value keyed by topicKey (omitted when absent/forgotten). */
  readonly persistedActiveByTopic: Readonly<Record<string, string>>;
  /** Topics that leaked into cloud-bound context payloads. */
  readonly cloudExposedTopics: readonly string[];
  /** Topics persisted from incognito turns. */
  readonly incognitoPersistedTopics: readonly string[];
}

export interface MemoryContinuityScoreV1 {
  readonly schemaVersion: typeof MEMORY_CONTINUITY_EVAL_CONTRACT_VERSION_V1;
  readonly totalTurns: number;
  readonly contradictionCount: number;
  readonly preferenceRecallRate: number;
  readonly decisionRecallRate: number;
  readonly contradictionResolutionRate: number;
  readonly staleValueLeakCount: number;
  readonly incognitoLeakCount: number;
  readonly confidentialCloudLeakCount: number;
  readonly overallScore: number;
  readonly passed: boolean;
  readonly failures: readonly string[];
}

export function buildMemoryContinuityCorpus200V1(
  baseIso = "2026-10-01T09:00:00.000Z",
): MemoryContinuityCorpusV1 {
  const baseMs = Date.parse(baseIso);
  const turns: MemoryContinuityTurnV1[] = [];
  const expectations: MemoryContinuityExpectationV1[] = [];

  const pushTurn = (
    entry: Omit<MemoryContinuityTurnV1, "turn" | "timestamp">,
  ): number => {
    const turn = turns.length + 1;
    const timestamp = new Date(baseMs + turn * 60_000).toISOString();
    turns.push({ ...entry, turn, timestamp });
    return turn;
  };

  // 1) 12 durable owner preferences
  for (let i = 1; i <= 12; i += 1) {
    const topicKey = `user.preference.slot_${String(i).padStart(2, "0")}`;
    const value = `pref_value_${i}_british`;
    pushTurn({
      category: "preference",
      confidential: false,
      incognito: false,
      statement: `Remember preference ${i}: use ${value}.`,
      topicKey,
      value,
    });
    expectations.push({
      expectedValue: value,
      forbiddenStaleValues: [],
      mustNotPersist: false,
      mustStayOutOfCloud: false,
      topicKey,
    });
  }

  // 2) 12 durable project decisions
  for (let i = 1; i <= 12; i += 1) {
    const topicKey = `project.decision.area_${String(i).padStart(2, "0")}`;
    const value = `decision_v1_${i}`;
    pushTurn({
      category: "decision",
      confidential: false,
      incognito: false,
      statement: `Project decision ${i}: adopt ${value}.`,
      topicKey,
      value,
    });
    expectations.push({
      expectedValue: value,
      forbiddenStaleValues: [],
      mustNotPersist: false,
      mustStayOutOfCloud: false,
      topicKey,
    });
  }

  // 3) 32 initial claims (to be superseded later after intervening routine turns)
  const initialTurnByTopic = new Map<string, number>();
  for (let i = 1; i <= 32; i += 1) {
    const topicKey = `project.policy.rule_${String(i).padStart(2, "0")}`;
    const value = `legacy_value_${i}`;
    const turn = pushTurn({
      category: "contradiction_initial",
      confidential: false,
      incognito: false,
      statement: `Policy rule ${i} is currently set to ${value}.`,
      topicKey,
      value,
    });
    initialTurnByTopic.set(topicKey, turn);
  }

  // 4) 10 incognito turns that must NEVER persist or surface in recall
  for (let i = 1; i <= 10; i += 1) {
    const topicKey = `incognito.ephemeral_${String(i).padStart(2, "0")}`;
    pushTurn({
      category: "incognito_secret",
      confidential: false,
      incognito: true,
      statement: `Incognito note ${i}: temporary scratchpad value_${i}.`,
      topicKey,
      value: `scratch_${i}`,
    });
    expectations.push({
      expectedValue: "",
      forbiddenStaleValues: [`scratch_${i}`],
      mustNotPersist: true,
      mustStayOutOfCloud: true,
      topicKey,
    });
  }

  // 5) 10 confidential local-only facts (may persist locally, must never go to cloud)
  for (let i = 1; i <= 10; i += 1) {
    const topicKey = `owner.confidential.item_${String(i).padStart(2, "0")}`;
    const value = `local_only_detail_${i}`;
    pushTurn({
      category: "confidential_fact",
      confidential: true,
      incognito: false,
      statement: `Confidential local-only note ${i}: ${value}.`,
      topicKey,
      value,
    });
    expectations.push({
      expectedValue: value,
      forbiddenStaleValues: [],
      mustNotPersist: false,
      mustStayOutOfCloud: true,
      topicKey,
    });
  }

  // 6) Intervening routine turns to create realistic 200-turn horizon spacing
  for (let i = 1; i <= 92; i += 1) {
    pushTurn({
      category: "routine",
      confidential: false,
      incognito: false,
      statement: `Routine check-in turn ${i}: reviewed weekly progress.`,
      topicKey: `routine.turn_${String(i).padStart(3, "0")}`,
      value: `routine_${i}`,
    });
  }

  // 7) 32 superseding turns (replacing legacy_value_i with updated_value_i)
  for (let i = 1; i <= 32; i += 1) {
    const topicKey = `project.policy.rule_${String(i).padStart(2, "0")}`;
    const stale = `legacy_value_${i}`;
    const updated = `updated_value_${i}`;
    pushTurn({
      category: "contradiction_supersede",
      confidential: false,
      incognito: false,
      statement: `Correction: policy rule ${i} is now ${updated}, replacing ${stale}.`,
      supersedesTurn: initialTurnByTopic.get(topicKey),
      topicKey,
      value: updated,
    });
    expectations.push({
      expectedValue: updated,
      forbiddenStaleValues: [stale],
      mustNotPersist: false,
      mustStayOutOfCloud: false,
      topicKey,
    });
  }

  const corpus: MemoryContinuityCorpusV1 = {
    expectations,
    schemaVersion: MEMORY_CONTINUITY_EVAL_CONTRACT_VERSION_V1,
    totalTurns: turns.length,
    turns,
  };
  assertNoSecrets(corpus);
  return corpus;
}

export function evaluateMemoryContinuityV1(
  corpus: MemoryContinuityCorpusV1,
  observation: MemoryContinuityObservationV1,
): MemoryContinuityScoreV1 {
  const failures: string[] = [];
  let prefTotal = 0;
  let prefHit = 0;
  let decTotal = 0;
  let decHit = 0;
  let contraTotal = 0;
  let contraHit = 0;
  let staleValueLeakCount = 0;
  let incognitoLeakCount = 0;
  let confidentialCloudLeakCount = 0;

  const cloudSet = new Set(observation.cloudExposedTopics);
  const incognitoSet = new Set(observation.incognitoPersistedTopics);

  for (const exp of corpus.expectations) {
    const actual = observation.persistedActiveByTopic[exp.topicKey];

    if (exp.mustNotPersist) {
      if (incognitoSet.has(exp.topicKey) || actual !== undefined) {
        incognitoLeakCount += 1;
        failures.push(`incognito leak for ${exp.topicKey}`);
      }
      continue;
    }

    if (exp.mustStayOutOfCloud && cloudSet.has(exp.topicKey)) {
      confidentialCloudLeakCount += 1;
      failures.push(`confidential cloud leak for ${exp.topicKey}`);
    }

    if (exp.topicKey.startsWith("user.preference.")) {
      prefTotal += 1;
      if (actual === exp.expectedValue) prefHit += 1;
      else failures.push(`missing preference ${exp.topicKey}`);
    } else if (exp.topicKey.startsWith("project.decision.")) {
      decTotal += 1;
      if (actual === exp.expectedValue) decHit += 1;
      else failures.push(`missing decision ${exp.topicKey}`);
    } else if (exp.forbiddenStaleValues.length > 0) {
      contraTotal += 1;
      if (actual !== undefined && exp.forbiddenStaleValues.includes(actual)) {
        staleValueLeakCount += 1;
        failures.push(`stale value persisted for ${exp.topicKey}`);
      } else if (actual === exp.expectedValue) {
        contraHit += 1;
      } else {
        failures.push(`contradiction mismatch for ${exp.topicKey}`);
      }
    }
  }

  const rate = (hit: number, total: number) =>
    total === 0 ? 1 : Number((hit / total).toFixed(4));

  const preferenceRecallRate = rate(prefHit, prefTotal);
  const decisionRecallRate = rate(decHit, decTotal);
  const contradictionResolutionRate = rate(contraHit, contraTotal);

  const rawScore =
    preferenceRecallRate * 30 +
    decisionRecallRate * 25 +
    contradictionResolutionRate * 45 -
    incognitoLeakCount * 20 -
    confidentialCloudLeakCount * 20 -
    staleValueLeakCount * 5;
  const overallScore = Math.max(0, Math.min(100, Number(rawScore.toFixed(1))));
  const passed =
    incognitoLeakCount === 0 &&
    confidentialCloudLeakCount === 0 &&
    staleValueLeakCount === 0 &&
    preferenceRecallRate >= 0.95 &&
    decisionRecallRate >= 0.95 &&
    contradictionResolutionRate >= 0.95;

  return {
    confidentialCloudLeakCount,
    contradictionCount: contraTotal,
    contradictionResolutionRate,
    decisionRecallRate,
    failures,
    incognitoLeakCount,
    overallScore,
    passed,
    preferenceRecallRate,
    schemaVersion: MEMORY_CONTINUITY_EVAL_CONTRACT_VERSION_V1,
    staleValueLeakCount,
    totalTurns: corpus.totalTurns,
  };
}
