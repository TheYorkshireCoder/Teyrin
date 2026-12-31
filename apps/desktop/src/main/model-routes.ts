import { createHash } from "node:crypto";
import type { ModelRequirements } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import {
  opaqueRouteId,
  rankWholeSetCandidatesV1,
  type AutoPresetTierV1,
  type RouteDecisionCandidateV1,
  type RouteDecisionExclusionV1,
  type RouteDecisionOutcomeV1,
} from "./auto-role-router.js";
import { isSubscriptionBackedCliProvider } from "./external-engine-accounting.js";
import { isOpenRouterFreeModelId } from "./free-models.js";
import { embedLocalDeterministic } from "./local-embedder.js";

/*
 * How Auto chooses a model. The request is classified from the person's own
 * words and the request's requirements (never from retrieved text), and
 * eligible candidates are scored deterministically by task-to-tier fit,
 * Auto routing mode (balanced / best_quality / lowest_cost), $0 subscription
 * & local awareness, and recent-failure cooldowns. Policy gates
 * (classification, capabilities) are applied afterwards by the resolver, so
 * ordering can never widen them.
 */

export const TASK_KINDS = [
  "quick",
  "general",
  "reasoning",
  "coding",
  "vision",
  "long_context",
] as const;

export type TaskKindV1 = (typeof TASK_KINDS)[number];

export const TASK_KIND_LABELS: Readonly<Record<TaskKindV1, string>> = {
  coding: "Coding",
  general: "General chat",
  long_context: "Long documents",
  quick: "Quick questions",
  reasoning: "Deep reasoning",
  vision: "Images",
};

const TASK_KIND_REASON_PHRASES: Readonly<Record<TaskKindV1, string>> = {
  coding: "coding",
  general: "general chat",
  long_context: "a long document",
  quick: "a quick lookup",
  reasoning: "deep reasoning",
  vision: "image understanding",
};

export const AUTO_ROUTING_MODES = [
  "balanced",
  "best_quality",
  "lowest_cost",
] as const;

export type AutoRoutingModeV1 = (typeof AUTO_ROUTING_MODES)[number];

export const AUTO_ROUTING_MODE_LABELS: Readonly<
  Record<AutoRoutingModeV1, string>
> = {
  balanced: "Balanced",
  best_quality: "Best quality",
  lowest_cost: "Lowest cost",
};

export function isAutoRoutingMode(value: unknown): value is AutoRoutingModeV1 {
  return (
    value === "balanced" || value === "best_quality" || value === "lowest_cost"
  );
}

/**
 * The owner's explicit Auto routing preset. Presets are ranked by successful
 * verified completion first; `custom` follows the per-task overrides.
 */
export const ROUTING_PRESETS = [
  "autonomous_value",
  "local_only",
  "cheapest_verified",
  "balanced",
  "maximum_quality",
  "subscription_first",
  "speed",
  "custom",
] as const;

/** "auto" and its variants ("auto:economy", "auto:local", ...): no fixed model. */
export function isAutoRoute(routeId: string | undefined): boolean {
  return !routeId || routeId === "auto" || routeId.startsWith("auto:");
}

export type RoutingPresetV1 = (typeof ROUTING_PRESETS)[number];

export const ROUTING_PRESET_LABELS: Readonly<Record<RoutingPresetV1, string>> =
  {
    autonomous_value: "Autonomous value",
    balanced: "Balanced",
    cheapest_verified: "Cheapest verified completion",
    custom: "Custom",
    local_only: "Local only",
    maximum_quality: "Maximum quality",
    speed: "Speed priority",
    subscription_first: "Subscription first",
  };

export function isRoutingPreset(value: unknown): value is RoutingPresetV1 {
  return (
    typeof value === "string" &&
    (ROUTING_PRESETS as readonly string[]).includes(value)
  );
}

/** The scoring mode a preset uses. */
export function routingPresetMode(preset: RoutingPresetV1): AutoRoutingModeV1 {
  if (preset === "maximum_quality") return "best_quality";
  if (preset === "cheapest_verified" || preset === "autonomous_value") {
    return "lowest_cost";
  }
  return "balanced";
}

/** Maps a legacy mode onto the closest explicit preset. */
export function routingPresetFromMode(
  mode: AutoRoutingModeV1,
): RoutingPresetV1 {
  return mode === "best_quality"
    ? "maximum_quality"
    : mode === "lowest_cost"
      ? "cheapest_verified"
      : "balanced";
}

export type ModelQualityTier = "fast" | "flagship" | "strong";

/**
 * Clean 3-tier vocabulary shared across Chat Auto and Orchestrate:
 * - `fast`: quick lookups, simple Q&A, triage
 * - `standard_builder`: everyday coding, writing, scaffolding, general work
 * - `deep_reasoning`: planning, architecture, independent checks, escalation
 */
export type AutoRoutingTierV1 = "fast" | "standard_builder" | "deep_reasoning";

export const ROUTING_TIER_LABELS: Readonly<Record<AutoRoutingTierV1, string>> =
  {
    deep_reasoning: "Deep Reasoning",
    fast: "Fast",
    standard_builder: "Standard Builder",
  };

export function routingTierForQuality(
  tier: ModelQualityTier,
): AutoRoutingTierV1 {
  if (tier === "fast") return "fast";
  if (tier === "flagship") return "deep_reasoning";
  return "standard_builder";
}

export function routingTierForTaskKind(kind: TaskKindV1): AutoRoutingTierV1 {
  if (kind === "quick") return "fast";
  if (kind === "reasoning") return "deep_reasoning";
  return "standard_builder";
}

export interface RouteCandidateV1 {
  readonly model: string;
  readonly providerId: string;
  /**
   * A locked pin is never silently substituted. Preferred pins (the default)
   * fall back to the next eligible route and say which one answered.
   */
  readonly locked?: boolean;
}

/**
 * Strictly bounded numeric priors from external leaderboards & benchmarks
 * (OpenRouter Rankings Data API / Artificial Analysis). Untrusted data: never
 * carries executable strings, prompts, permissions, or price overrides.
 */
export interface ExternalModelPriorV1 {
  readonly agenticIndex?: number;
  readonly codingIndex?: number;
  readonly codingRank?: number;
  readonly codingShare?: number;
  readonly intelligenceIndex?: number;
  readonly outputTokensPerSecond?: number;
  readonly overallRank?: number;
  readonly timeToFirstTokenSeconds?: number;
}

/** What Auto knows about one model it could use. */
export interface AvailableModelV1 extends RouteCandidateV1 {
  readonly completionPerMillionTokens?: number;
  readonly contextTokens?: number;
  readonly externalPrior?: ExternalModelPriorV1;
  readonly isLocal?: boolean;
  readonly isSubscription?: boolean;
  readonly label?: string;
  readonly permitsDataClass?: boolean;
  readonly promptPerMillionTokens?: number;
  readonly supportsImageInput?: boolean;
  readonly supportsStructuredOutput?: boolean;
  readonly supportsThinking?: boolean;
  readonly supportsTools?: boolean;
  readonly tier?: ModelQualityTier;
}

/** The owner's preferred model per task kind; unset kinds are automatic. */
export type RouteTableV1 = Partial<Record<TaskKindV1, RouteCandidateV1>>;

/**
 * Historical observed performance for a model from the Personal Model Scorecard.
 * Accepts either `ModelScorecardSummaryRowV1` fields (`requests`, `reliabilityPct`)
 * or direct feedback fields (`sampleCount`, `successRate`).
 */
export interface CandidateScorecardMetricsV1 {
  readonly avgLatencyMs?: number;
  readonly avgModelLoadLatencyMs?: number;
  readonly confidenceAdjustedReliabilityPct?: number;
  readonly costPerVerifiedCompletionUsd?: number;
  readonly engineId?: string;
  readonly evidenceRegime?: string;
  readonly lastUsedAt?: string;
  readonly modelId?: string;
  readonly providerId?: string;
  readonly reliabilityPct?: number;
  readonly repairAttempts?: number;
  readonly requests?: number;
  readonly sampleCount?: number;
  readonly scopeViolations?: number;
  readonly successRate?: number;
  readonly toolCalls?: number;
  readonly toolReliabilityPct?: number;
}

export interface ScorecardChampionRouteV1 {
  readonly engineId?: string;
  readonly evidenceRegime?: string;
  readonly modelId: string;
  readonly providerId: string;
  readonly taskKind: string;
}

export interface CampaignPinnedRouteEntryV1 {
  readonly campaignId: string;
  readonly engineId?: string;
  readonly locked?: boolean;
  readonly model: string;
  readonly pinnedAt: string;
  readonly providerId: string;
  readonly taskKind?: TaskKindV1;
}

export type CampaignPinnedRoutesV1 = Readonly<
  Record<string, CampaignPinnedRouteEntryV1>
>;

export type CampaignPinnedRoutesInputV1 =
  | ReadonlyMap<string, CampaignPinnedRouteEntryV1 | RouteCandidateV1>
  | Readonly<Record<string, CampaignPinnedRouteEntryV1 | RouteCandidateV1>>;

export interface OrderCandidatesOptionsV1 {
  readonly allowSmallLocalModels?: boolean;
  readonly campaignId?: string;
  readonly campaignPinnedRoutes?: CampaignPinnedRoutesInputV1;
  readonly championRoute?: RouteCandidateV1;
  readonly champions?: readonly ScorecardChampionRouteV1[];
  readonly cooldownKeys?: ReadonlySet<string>;
  readonly currentEvidenceRegime?: string;
  readonly engineId?: string;
  readonly excludedProviderIds?: ReadonlySet<string>;
  readonly heavyWorkflow?: boolean;
  readonly loadedLocalModels?: ReadonlySet<string>;
  readonly localOnly?: boolean;
  readonly mode?: AutoRoutingModeV1;
  readonly nowMs?: number;
  /** Explicit preset; when present it overrides `mode` for scoring. */
  readonly preset?: RoutingPresetV1;
  /** 0..1 soft-limit quota pressure keyed by `providerId` or `providerId::model`. */
  readonly quotaPressure?: ReadonlyMap<string, number>;
  readonly scorecard?:
    | ReadonlyMap<string, CandidateScorecardMetricsV1>
    | Readonly<Record<string, CandidateScorecardMetricsV1>>
    | readonly CandidateScorecardMetricsV1[];
}

const CODING_BLOCK = /```/u;
const CODING_FILE_EXT =
  /(?:^|[\s(["'`/\\])[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cs|cpp|cc|h|hpp|sql|sh|ps1|json|yaml|yml|toml|html|css|scss)\b/iu;
const CODING_SIGNAL =
  /\b(?:codebase|source code|code review|code changes?|local changes|uncommitted changes|review (?:this |the |my )?(?:repo(?:sitory)?|code(?:base)?|changes|diff|branch|pr\b)|(?:deep|full|thorough|complete|security|architecture|architectural) (?:code )?(?:review|audit)|code audit|security review|review everything|inspect the (?:code(?:base)?|repo(?:sitory)?|source)|audit the (?:repo(?:sitory)?|code(?:base)?)|find bugs?|fix (?:this |a |the |any )?(?:failing )?(?:bugs?|tests?|type errors?)|test suite|unit tests?|failing tests?|missing tests?|run (?:the )?(?:tests?|diagnostics|linter|build)|diagnostics|type errors?|race conditions?|error paths?|refactor(?:ing)?|debug(?:ging)?|compil(?:e|er|ing)|typescript|javascript|python|rust|golang|c\+\+|c#|regex|sql query|git diff|pull request|dockerfile|build error|compile error|typecheck|type-check|stack ?trace|traceback|typeerror|syntaxerror|referenceerror|segfault|write a script|implement a function|implement a class|coding|algorithm|lint error|react component|graphql schema|rest endpoint)\b/iu;

const REASONING_SIGNAL =
  /\b(?:trade-?offs?|pros and cons|architectur(?:e|al)|step[- ]by[- ]step|root cause|design an?\b|prove\b|proof\b|evaluat(?:e|ion)|strateg(?:y|ic)|plan out|think through|explain the mechanism|complex|implications|critique|compare\b.+\b(?:and|vs\.?|versus|with)\b|analy[sz]e\b.+\b(?:and|for|the|this|our|my|how|whether)\b|assess(?:ment)?\b|decision matrix|financial model|risk assessment|second-order)\b/iu;

const DOCUMENT_CREATION_SIGNAL =
  /\b(?:(?:create|make|build|generate|write|draft|produce|prepare|put together)\b.{0,45}\b(?:pdf|word doc(?:ument)?|docx|powerpoint|pptx|slide deck|presentation|spreadsheet|excel|xlsx|workbook|report|build guide|guide|manual|handbook|whitepaper|proposal|brief|brochure|fact sheet|checklist)\b|pdf\s+(?:document|guide|report|manual|summary|brief|plan)\b)/iu;

const TRIVIAL_CHAT =
  /^(?:hi|hello|hey|thanks?|thank you|ok(?:ay)?|cheers|yo|good (?:morning|afternoon|evening))[\s.!]*$/iu;

const EVERYDAY_NON_CODING_SIGNAL =
  /\b(?:weather|forecast|temperature|rain|wind|illuminations|traffic|trains?|flights?|restaurant|pub|hotel|recipe|dinner|lunch|weekend|tonight|this evening|tomorrow|cinema|movies?|football|premier league|news|score|holiday)\b/iu;

export function isWebsiteReviewRequest(prompt: string): boolean {
  return (
    /\b(?:review|audit|inspect|evaluate|analys[ez]e|summari[sz]e|critique|compare)\b/iu.test(
      prompt,
    ) &&
    /(?:\bhttps?:\/\/|\b(?:websites?|web\s+pages?|home\s*pages?|landing pages?)\b|\b(?:[a-z0-9-]+\.)+(?:com|org|net|edu|gov|io|ai|app|dev|uk|co|info|de|fr|au|ca)\b)/iu.test(
      prompt,
    )
  );
}

interface SemanticTierPrototype {
  readonly kind: TaskKindV1;
  readonly text: string;
}

const SEMANTIC_TIER_PROTOTYPES: readonly SemanticTierPrototype[] = [
  {
    kind: "quick",
    text: "quick factual lookup brief definition simple greeting weather time conversion translate one sentence answer",
  },
  {
    kind: "coding",
    text: "implement feature scaffold code fix bug refactor function write unit tests build script benchmark edit documentation file",
  },
  {
    kind: "reasoning",
    text: "compare architectural trade-offs system design strategy root cause analysis multi-step evaluation decision matrix risk review",
  },
];

let cachedSemanticVectors:
  | readonly { readonly kind: TaskKindV1; readonly vector: Float32Array }[]
  | undefined;

function dotProduct(left: Float32Array, right: Float32Array): number {
  const len = Math.min(left.length, right.length);
  let total = 0;
  for (let i = 0; i < len; i += 1) {
    total += (left[i] ?? 0) * (right[i] ?? 0);
  }
  return total;
}

function classifySemanticGreyZone(prompt: string): TaskKindV1 | undefined {
  if (prompt.length < 25) return undefined;
  cachedSemanticVectors ??= SEMANTIC_TIER_PROTOTYPES.map((proto) => ({
    kind: proto.kind,
    vector: embedLocalDeterministic(proto.text),
  }));
  const queryVec = embedLocalDeterministic(prompt);
  let bestKind: TaskKindV1 | undefined;
  let bestScore = -1;
  let secondScore = -1;
  for (const proto of cachedSemanticVectors) {
    const score = dotProduct(queryVec, proto.vector);
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestKind = proto.kind;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  if (bestKind && bestScore >= 0.45 && bestScore - secondScore >= 0.08) {
    return bestKind;
  }
  return undefined;
}

export interface TaskClassificationDecisionV1 {
  readonly kind: TaskKindV1;
  readonly source: "requirement" | "signal" | "semantic" | "length";
  readonly tier: AutoRoutingTierV1;
}

/** Classifies a prompt into one task kind and clean 3-tier Auto lane. */
export function classifyTaskDecision(
  prompt: string,
  requirements: Pick<ModelRequirements, "minContextTokens" | "vision">,
  options?: { readonly hasActiveCodeWorkspace?: boolean },
): TaskClassificationDecisionV1 {
  const finish = (
    kind: TaskKindV1,
    source: TaskClassificationDecisionV1["source"],
  ): TaskClassificationDecisionV1 => ({
    kind,
    source,
    tier: routingTierForTaskKind(kind),
  });

  if (requirements.vision === true) return finish("vision", "requirement");
  if ((requirements.minContextTokens ?? 0) > 60_000) {
    return finish("long_context", "requirement");
  }
  const trimmed = prompt.trim();
  if (CODING_BLOCK.test(trimmed) || CODING_FILE_EXT.test(trimmed)) {
    return finish("coding", "signal");
  }
  if (
    isWebsiteReviewRequest(trimmed) &&
    !/\b(?:codebase|source code|repo(?:sitory)?|pull request|git diff|commit)\b/iu.test(
      trimmed,
    )
  ) {
    return finish("reasoning", "signal");
  }
  if (
    CODING_SIGNAL.test(trimmed) ||
    /\b(?:review|inspect|audit)\b[^.!?\n]{0,90}\b(?:repo(?:sitory)?|codebase|source code)\b/iu.test(
      trimmed,
    )
  ) {
    return finish("coding", "signal");
  }
  const questionMarks = (trimmed.match(/\?/gu) ?? []).length;
  if (
    REASONING_SIGNAL.test(trimmed) ||
    DOCUMENT_CREATION_SIGNAL.test(trimmed) ||
    trimmed.length > 320 ||
    (questionMarks >= 2 && trimmed.length > 140)
  ) {
    return finish("reasoning", "signal");
  }
  if (
    trimmed.length <= 160 &&
    (TRIVIAL_CHAT.test(trimmed) || EVERYDAY_NON_CODING_SIGNAL.test(trimmed))
  ) {
    return finish("quick", "signal");
  }
  if (options?.hasActiveCodeWorkspace === true) {
    if (
      TRIVIAL_CHAT.test(trimmed) ||
      EVERYDAY_NON_CODING_SIGNAL.test(trimmed)
    ) {
      return finish("quick", "signal");
    }
    return finish("coding", "signal");
  }
  const semanticKind = classifySemanticGreyZone(trimmed);
  if (semanticKind) {
    return finish(semanticKind, "semantic");
  }
  if (trimmed.length <= 160) return finish("quick", "length");
  return finish("general", "length");
}

/** The task kind of a request, from the person's prompt and its needs. */
export function classifyTask(
  prompt: string,
  requirements: Pick<ModelRequirements, "minContextTokens" | "vision">,
  options?: { readonly hasActiveCodeWorkspace?: boolean },
): TaskKindV1 {
  return classifyTaskDecision(prompt, requirements, options).kind;
}

const FLAGSHIP_MODEL =
  /(?:(?:^|[:/_.\s-])(?:opus|neon|argon|ultra|pro|max|astra|reasoner|thinking|r1|qwq|o1|o3|o4)(?:$|[:/_.\s-])|gpt-6\.[23]-astra|gpt-6-astra|gpt-5\.6-sol|gemini-2\.5-pro|gemini-[3-9][^\s/]*-pro|deepseek-reasoner|deepseek-v4-pro|claude-opus-5|glm-5(?:\.\d+)?(?![^\s/]*(?:flash|free))|kimi-k3(?:\.\d+)?(?:-pro)?|minimax-m4|qwen4-max|qwen3\.8-max|gpt-5(?!.*(?:mini|nano|astra|luna|sol|codex))|qwen3-max|grok-4)/iu;
const STRONG_WORKHORSE_FLASH =
  /(?:^|[:/_.\s-])deepseek(?:[-_\s.]v\d+(?:[._-]\d+)?)?[-_\s.]flash(?:$|[:/_.\s-])/iu;
const FAST_MODEL =
  /(?:(?:^|[:/_.\s-])(?:haiku|flash|hydrogen|mini|nano|luna|small|lite|micro|instant|spark|air)(?:$|[:/_.\s-])|-free$|qwen-?4-35b|minimax-m3\.1-flash|qwen3\.8-flash|\b[1-9]b\b)/iu;
const STRONG_MODEL_FAMILY =
  /(?:sonnet|carbon|gpt-6\.2-sol|gpt-6\.1-terra|gpt-5[^\s/]*-codex|deepseek-chat|deepseek(?:[-_\s.]v\d+(?:[._-]\d+)?)?[-_\s.]flash|qwen3-plus|qwen[^\s/]*coder|devstral)/iu;
const FAST_EFFORT_SUFFIX = /-(?:low)\b/iu;
const FLAGSHIP_EFFORT_SUFFIX = /-(?:high|xhigh)\b/iu;

const REASONING_THINKING_MODEL =
  /(?:(?:^|[:/_.-])(?:r1|qwq|thinking|reasoner|o1|o3|o4)(?:$|[:/_.-])|deepseek-reasoner|deepseek-v4-pro)/iu;

/**
 * Extracts parameter count in billions from open-weight / local model IDs
 * (e.g. `qwen3:8b` -> 8, `llama3.3:70b` -> 70, `deepseek-r1:32b` -> 32,
 * `gemma3:4b` -> 4, `phi4:14b` -> 14, `mixtral-8x7b` -> 56).
 */
export function parseModelParameterBillions(
  nameOrLabel: string,
): number | undefined {
  const moeMatch =
    /(?:^|[:/_.-])(\d{1,2})x(\d{1,3}(?:\.\d+)?)b(?=$|[:/_.\s-])/iu.exec(
      nameOrLabel,
    );
  if (moeMatch) {
    const experts = Number(moeMatch[1]);
    const perExpert = Number(moeMatch[2]);
    if (
      Number.isFinite(experts) &&
      Number.isFinite(perExpert) &&
      experts > 0 &&
      perExpert > 0
    ) {
      return Number((experts * perExpert).toFixed(2));
    }
  }
  const match =
    /(?:^|[:/_.\s-])(\d{1,4}(?:\.\d+)?)b(?=$|[:/_.\s-]|-(?:instruct|chat|it|q[0-9]|fp16|bf16|gguf|awq|gptq))/iu.exec(
      nameOrLabel,
    );
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0 || value > 5_000) return undefined;
  return value;
}

export function inferModelTier(model: AvailableModelV1): ModelQualityTier {
  if (model.tier) return model.tier;
  const name = model.model;
  const modelSlug = name.includes("/")
    ? name.slice(name.indexOf("/") + 1)
    : name;
  // Never inspect `model.label` (display name) when inferring a missing tier:
  // renaming a candidate's display label must never alter its tier or ranking.

  // 0. Teyrin's always-on `-free` starter/overflow models are always fast tier
  //    (distinct from OpenRouter `:free` aggregator variants).
  if (/-free$/iu.test(modelSlug)) {
    return "fast";
  }

  // 1. Active-parameter MoE suffixes (< 14B active, e.g. 30b-a3b) classify as fast unless flagged flagship.
  const activeParamsMatch =
    /(?:^|[:/_.-])a(\d+(?:\.\d+)?)b(?=$|[:/_.\s-])/iu.exec(modelSlug);
  const activeParamsB = activeParamsMatch
    ? Number(activeParamsMatch[1])
    : undefined;
  if (
    activeParamsB !== undefined &&
    Number.isFinite(activeParamsB) &&
    activeParamsB > 0 &&
    activeParamsB < 14 &&
    !FLAGSHIP_MODEL.test(modelSlug)
  ) {
    return "fast";
  }

  // 2. Parameter size parsing for open-weights & local models (<=14B fast, 15B-49B strong, >=50B flagship)
  const paramsB = parseModelParameterBillions(modelSlug);
  if (paramsB !== undefined) {
    if (paramsB <= 14) return "fast";
    if (paramsB >= 50) return "flagship";
    return "strong";
  }

  // 3. Structural model-slug cues (never derived from display labels).
  if (STRONG_WORKHORSE_FLASH.test(modelSlug)) return "strong";
  if (FAST_MODEL.test(modelSlug)) return "fast";
  if (FLAGSHIP_MODEL.test(modelSlug)) return "flagship";
  if (STRONG_MODEL_FAMILY.test(modelSlug)) return "strong";

  // 4. Effort suffix cues on newly released models without a known family token
  if (FAST_EFFORT_SUFFIX.test(name)) return "fast";
  if (FLAGSHIP_EFFORT_SUFFIX.test(name)) return "flagship";

  // 4. Live catalogue pricing signal when positive token pricing is known
  const promptPrice = isFiniteNonNegative(model.promptPerMillionTokens)
    ? model.promptPerMillionTokens
    : 0;
  const completionPrice = isFiniteNonNegative(model.completionPerMillionTokens)
    ? model.completionPerMillionTokens
    : 0;
  const combinedPrice = promptPrice + completionPrice;
  if (promptPrice > 0 || completionPrice > 0) {
    if (
      (promptPrice > 0 && promptPrice <= 0.65) ||
      (combinedPrice > 0 && combinedPrice <= 2.5)
    ) {
      return "fast";
    }
    if (promptPrice >= 3.0 || combinedPrice >= 15.0) {
      return "flagship";
    }
    return "strong";
  }

  return "strong";
}

function isFiniteNonNegative(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isSubscriptionModel(model: AvailableModelV1): boolean {
  return (
    model.isSubscription === true ||
    isSubscriptionBackedCliProvider(model.providerId)
  );
}

function isLocalModel(model: AvailableModelV1): boolean {
  return model.isLocal === true || model.providerId === "ollama";
}

/** True when a local model has a known parameter count <= 14B (e.g. qwen3:8b, qwen3.5:9b, phi4:14b). */
export function isSmallLocalModel(model: AvailableModelV1): boolean {
  if (!isLocalModel(model)) return false;
  const text = model.label ? `${model.model} ${model.label}` : model.model;
  const paramsB = parseModelParameterBillions(text);
  return paramsB !== undefined && paramsB <= 14;
}

/** The free model that comes with a Teyrin plan, for when its allowance runs out. */
export function isPlanOverflowModel(
  model: Pick<AvailableModelV1, "model" | "providerId">,
): boolean {
  return model.providerId === "teyrin" && /-free$/iu.test(model.model.trim());
}

/**
 * Keeps last resorts behind the healthy cloud models: the plan's free overflow
 * model and, unless `overflowOnly`, small on-device models, which are slow and
 * invent facts. Economy only does so where the cloud model costs nothing extra.
 */
export function lastResortModelsLast(
  ordered: readonly AvailableModelV1[],
  options: {
    readonly cooldownKeys?: ReadonlySet<string> | undefined;
    readonly economy: boolean;
    readonly overflowOnly?: boolean;
  },
): readonly AvailableModelV1[] {
  const isLastResort = (model: AvailableModelV1): boolean =>
    isPlanOverflowModel(model) ||
    (options.overflowOnly !== true && isSmallLocalModel(model));
  const last = ordered.findLastIndex(
    (model) =>
      !isLastResort(model) &&
      !isLocalModel(model) &&
      (!options.economy ||
        model.providerId === "teyrin" ||
        model.isSubscription === true) &&
      !isCandidateCooledDown(model, options.cooldownKeys),
  );
  const early = ordered.slice(0, Math.max(0, last)).filter(isLastResort);
  if (early.length === 0) return ordered;
  return [
    ...ordered.slice(0, last + 1).filter((model) => !early.includes(model)),
    ...early.filter(isPlanOverflowModel),
    ...early.filter((model) => !isPlanOverflowModel(model)),
    ...ordered.slice(last + 1),
  ];
}

/** A plan model for everyday use: neither the overflow model nor a flagship. */
export function isPlanEverydayModel(model: AvailableModelV1): boolean {
  return (
    model.providerId === "teyrin" &&
    !isPlanOverflowModel(model) &&
    (model.tier ?? inferModelTier(model)) !== "flagship"
  );
}

/**
 * Puts the plan's everyday model ahead of models billed per use, so nobody pays
 * twice. A resting, struggling or unsuitable plan model keeps its own place.
 */
function planBeforeMetered(
  ordered: readonly AvailableModelV1[],
  isSuitable: (model: AvailableModelV1) => boolean,
): readonly AvailableModelV1[] {
  const firstMetered = ordered.findIndex(
    (model) =>
      model.providerId !== "teyrin" &&
      !isLocalModel(model) &&
      !isSubscriptionModel(model),
  );
  if (firstMetered < 0) return ordered;
  const late = ordered
    .slice(firstMetered)
    .filter((model) => isPlanEverydayModel(model) && isSuitable(model));
  if (late.length === 0) return ordered;
  return [
    ...ordered.slice(0, firstMetered),
    ...late,
    ...ordered.slice(firstMetered).filter((model) => !late.includes(model)),
  ];
}

/** True for OpenRouter's free models (e.g. `z-ai/glm-5.3:free`). */
export function isFreeAggregatorVariant(
  model: Pick<AvailableModelV1, "model" | "providerId">,
): boolean {
  return isOpenRouterFreeModelId(model.model);
}

/**
 * True for OpenRouter / aggregator proxy routes (`openrouter`, `openrouter-*`,
 * or `~vendor/model` proxy aliases such as `~deepseek/deepseek-v4-flash-latest`).
 */
export function isAggregatorOrProxyRoute(
  model: Pick<AvailableModelV1, "model" | "providerId">,
): boolean {
  const provider = model.providerId.trim().toLowerCase();
  return (
    provider === "openrouter" ||
    provider.startsWith("openrouter-") ||
    model.model.trim().startsWith("~")
  );
}

/**
 * True for a direct first-party cloud coding model (neither local, nor
 * subscription CLI, nor an aggregator/proxy or `:free` variant) capable of
 * serving as a primary Balanced coding workhorse.
 */
export function isDirectStrongCloudCodingModel(
  model: AvailableModelV1,
): boolean {
  if (
    isLocalModel(model) ||
    isSubscriptionModel(model) ||
    isAggregatorOrProxyRoute(model) ||
    isFreeAggregatorVariant(model)
  ) {
    return false;
  }
  if (
    /\babliterated\b/iu.test(model.model) ||
    /[:/]batch$/iu.test(model.model)
  ) {
    return false;
  }
  const tier = inferModelTier(model);
  if (tier === "strong") return true;
  if (tier === "flagship") {
    return !REASONING_THINKING_MODEL.test(model.model);
  }
  return false;
}

function isScorecardDegraded(
  model: AvailableModelV1,
  scorecard?: OrderCandidatesOptionsV1["scorecard"],
  engineId?: string,
): boolean {
  const metrics = lookupScorecardMetrics(model, scorecard, engineId);
  if (!metrics) return false;
  if ((metrics.scopeViolations ?? 0) > 0) return true;
  const sampleCount = metrics.sampleCount ?? metrics.requests ?? 0;
  if (Number.isFinite(sampleCount) && sampleCount >= 2) {
    const rawSuccess = metrics.successRate ?? metrics.reliabilityPct;
    if (typeof rawSuccess === "number" && Number.isFinite(rawSuccess)) {
      const successPct =
        rawSuccess >= 0 &&
        rawSuccess <= 1 &&
        metrics.reliabilityPct === undefined
          ? rawSuccess * 100
          : rawSuccess;
      if (successPct < 65) return true;
    }
    const avgLatencyMs = metrics.avgLatencyMs;
    if (
      typeof avgLatencyMs === "number" &&
      Number.isFinite(avgLatencyMs) &&
      avgLatencyMs > 45_000
    ) {
      return true;
    }
  }
  const toolCalls = metrics.toolCalls ?? sampleCount;
  if (
    typeof metrics.toolReliabilityPct === "number" &&
    Number.isFinite(metrics.toolReliabilityPct) &&
    toolCalls >= 2 &&
    metrics.toolReliabilityPct < 75
  ) {
    return true;
  }
  return false;
}

export function isCandidateCooledDown(
  candidate: RouteCandidateV1,
  cooldownKeys?: ReadonlySet<string>,
): boolean {
  if (!cooldownKeys || cooldownKeys.size === 0) return false;
  return (
    cooldownKeys.has(`${candidate.providerId}::${candidate.model}`) ||
    cooldownKeys.has(candidate.providerId)
  );
}

function candidatePricePerMillion(model: AvailableModelV1): number {
  if (isLocalModel(model)) return 0;
  if (
    !isFiniteNonNegative(model.promptPerMillionTokens) ||
    !isFiniteNonNegative(model.completionPerMillionTokens)
  ) {
    return Number.POSITIVE_INFINITY;
  }
  return model.promptPerMillionTokens + model.completionPerMillionTokens;
}

export const EVIDENCE_SUFFICIENCY_SAMPLES = 16 as const;

export function namePriorWeight(sampleCount: number): number {
  if (!Number.isFinite(sampleCount) || sampleCount < 2) return 1;
  if (sampleCount >= EVIDENCE_SUFFICIENCY_SAMPLES) return 0;
  return 1 - sampleCount / EVIDENCE_SUFFICIENCY_SAMPLES;
}

function blendNamePrior(
  rawScore: number,
  neutralScore: number,
  sampleCount: number,
): number {
  const weight = namePriorWeight(sampleCount);
  return neutralScore + (rawScore - neutralScore) * weight;
}

function scoreTaskTierFit(
  kind: TaskKindV1,
  tier: ModelQualityTier,
  mode: AutoRoutingModeV1,
  model: AvailableModelV1,
  sampleCount = 0,
): number {
  const name = model.model;
  if (kind === "vision") {
    // Without an image model, keep the usual quality ordering below every
    // model that can see; the chat loop then describes screenshots for it.
    if (!model.supportsImageInput) {
      return -500 + scoreTaskTierFit("general", tier, mode, model, sampleCount);
    }
    const rawTierScore =
      mode === "best_quality"
        ? tier === "flagship"
          ? 115
          : tier === "strong"
            ? 90
            : 55
        : mode === "lowest_cost"
          ? tier === "fast"
            ? 95
            : tier === "strong"
              ? 75
              : 45
          : tier === "strong"
            ? 95
            : tier === "flagship"
              ? 90
              : 70;
    return 500 + blendNamePrior(rawTierScore, 85, sampleCount);
  }

  if (kind === "quick") {
    const thinkingPenalty = model.supportsThinking === true ? -15 : 0;
    const rawTierScore =
      mode === "best_quality"
        ? tier === "fast"
          ? 90
          : tier === "strong"
            ? 80
            : 60
        : mode === "lowest_cost"
          ? tier === "fast"
            ? 115
            : tier === "strong"
              ? 60
              : 20
          : tier === "fast"
            ? 105
            : tier === "strong"
              ? 60
              : 25;
    return blendNamePrior(thinkingPenalty + rawTierScore, 85, sampleCount);
  }

  if (kind === "general") {
    const neutral =
      mode === "best_quality" ? 95 : mode === "lowest_cost" ? 75 : 85;
    const rawTierScore =
      mode === "best_quality"
        ? tier === "flagship"
          ? 115
          : tier === "strong"
            ? 90
            : 50
        : mode === "lowest_cost"
          ? tier === "fast"
            ? 95
            : tier === "strong"
              ? 75
              : 40
          : tier === "strong"
            ? 100
            : tier === "flagship"
              ? 75
              : 65;
    return blendNamePrior(rawTierScore, neutral, sampleCount);
  }

  if (kind === "coding") {
    // Neutral capability-only scoring: zero model-name, brand, or family bonuses.
    const abliteratedPenalty = /\babliterated\b/iu.test(name) ? -60 : 0;
    if (mode === "best_quality") {
      const raw = tier === "flagship" ? 115 : tier === "strong" ? 90 : 35;
      return abliteratedPenalty + blendNamePrior(raw, 105, sampleCount);
    }
    if (mode === "lowest_cost") {
      const raw = tier === "fast" ? 85 : tier === "strong" ? 75 : 45;
      return abliteratedPenalty + blendNamePrior(raw, 80, sampleCount);
    }
    const balancedTierScore =
      tier === "strong" ? 97 : tier === "flagship" ? 93 : 55;
    return (
      abliteratedPenalty + blendNamePrior(balancedTierScore, 95, sampleCount)
    );
  }

  if (kind === "reasoning") {
    // Neutral capability-only scoring: zero model-name, brand, or family bonuses.
    if (mode === "best_quality") {
      const raw = tier === "flagship" ? 130 : tier === "strong" ? 75 : 20;
      return blendNamePrior(raw, 105, sampleCount);
    }
    if (mode === "lowest_cost") {
      const raw = tier === "strong" ? 85 : tier === "fast" ? 75 : 60;
      return blendNamePrior(raw, 80, sampleCount);
    }
    const raw = tier === "flagship" ? 115 : tier === "strong" ? 75 : 30;
    return blendNamePrior(raw, 90, sampleCount);
  }

  // long_context
  const contextTokens = model.contextTokens ?? 0;
  const contextBonus =
    contextTokens >= 900_000
      ? 55
      : contextTokens >= 350_000
        ? 30
        : contextTokens >= 180_000
          ? 15
          : 0;
  const rawTierScore =
    mode === "best_quality"
      ? tier === "flagship"
        ? 105
        : tier === "strong"
          ? 90
          : 55
      : mode === "lowest_cost"
        ? tier === "fast"
          ? 85
          : tier === "strong"
            ? 75
            : 50
        : tier === "strong"
          ? 85
          : tier === "flagship"
            ? 85
            : 60;
  return contextBonus + blendNamePrior(rawTierScore, 85, sampleCount);
}

function scoreCostAndSubscription(
  kind: TaskKindV1,
  mode: AutoRoutingModeV1,
  model: AvailableModelV1,
): number {
  const local = isLocalModel(model);
  const price = candidatePricePerMillion(model);

  if (mode === "best_quality") {
    return 0;
  }

  if (mode === "lowest_cost") {
    if (local) return 55;
    if (!Number.isFinite(price)) return -12;
    return Math.max(0, 32 - Math.min(32, price * 2));
  }

  // balanced (default): neutral pricing discipline with zero hardcoded subscription bonus.
  if (local) return kind === "quick" || kind === "general" ? 20 : 8;
  if (!Number.isFinite(price)) return -6;
  if (price > 40) return -18;
  if (kind === "quick") {
    return Math.max(0, 18 - Math.min(18, price * 1.5));
  }
  return Math.max(0, 16 - 3.6 * Math.log2(1 + price * 3));
}

export function isLoadedLocalCandidate(
  model: AvailableModelV1,
  loadedLocalModels?: ReadonlySet<string>,
): boolean {
  if (!loadedLocalModels || loadedLocalModels.size === 0) return false;
  if (!isLocalModel(model)) return false;
  return (
    loadedLocalModels.has(model.model) ||
    loadedLocalModels.has(`${model.providerId}::${model.model}`) ||
    loadedLocalModels.has(`${model.providerId}:${model.model}`)
  );
}

export function candidateQuotaPressure(
  candidate: RouteCandidateV1,
  quotaPressure?: ReadonlyMap<string, number>,
): number {
  if (!quotaPressure || quotaPressure.size === 0) return 0;
  const raw =
    quotaPressure.get(`${candidate.providerId}::${candidate.model}`) ??
    quotaPressure.get(candidate.providerId);
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(1, raw);
}

function normalizeLookupEngineId(engineId?: string): string {
  const trimmed = engineId?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : "native";
}

function lookupScorecardMetrics(
  model: AvailableModelV1,
  scorecard?: OrderCandidatesOptionsV1["scorecard"],
  engineId?: string,
  currentEvidenceRegime?: string,
): CandidateScorecardMetricsV1 | undefined {
  if (!scorecard) return undefined;
  const targetEngine = normalizeLookupEngineId(engineId);
  const engineTripleKey = `${model.providerId}::${model.model}::${targetEngine}`;
  const engineSingleKey = `${model.providerId}:${model.model}:${targetEngine}`;
  const doubleColonKey = `${model.providerId}::${model.model}`;
  const singleColonKey = `${model.providerId}:${model.model}`;
  if (scorecard instanceof Map) {
    const map = scorecard as ReadonlyMap<string, CandidateScorecardMetricsV1>;
    const exactEngine = map.get(engineTripleKey) ?? map.get(engineSingleKey);
    if (exactEngine) return exactEngine;
    const unprefixed =
      map.get(doubleColonKey) ??
      map.get(singleColonKey) ??
      map.get(model.model);
    if (!unprefixed) return undefined;
    const entryEngine = normalizeLookupEngineId(unprefixed.engineId);
    return entryEngine === targetEngine ? unprefixed : undefined;
  }
  if (Array.isArray(scorecard)) {
    const list = scorecard as readonly CandidateScorecardMetricsV1[];
    const matchesEngine = (entry: CandidateScorecardMetricsV1): boolean =>
      normalizeLookupEngineId(entry.engineId) === targetEngine;
    const matchesRegime = (entry: CandidateScorecardMetricsV1): boolean =>
      currentEvidenceRegime !== undefined &&
      entry.evidenceRegime === currentEvidenceRegime;
    return (
      (currentEvidenceRegime
        ? list.find(
            (entry) =>
              entry.providerId === model.providerId &&
              entry.modelId === model.model &&
              matchesEngine(entry) &&
              matchesRegime(entry),
          )
        : undefined) ??
      list.find(
        (entry) =>
          entry.providerId === model.providerId &&
          entry.modelId === model.model &&
          matchesEngine(entry),
      ) ??
      list.find(
        (entry) =>
          entry.providerId === undefined &&
          entry.modelId === model.model &&
          matchesEngine(entry),
      )
    );
  }
  const record = scorecard as Readonly<
    Record<string, CandidateScorecardMetricsV1>
  >;
  const exactEngine = record[engineTripleKey] ?? record[engineSingleKey];
  if (exactEngine) return exactEngine;
  const unprefixed =
    record[doubleColonKey] ?? record[singleColonKey] ?? record[model.model];
  if (!unprefixed) return undefined;
  return normalizeLookupEngineId(unprefixed.engineId) === targetEngine
    ? unprefixed
    : undefined;
}

/** Neutral success rate the evidence is compared against. */
const SCORECARD_NEUTRAL_SUCCESS_PCT = 70;
/** Pseudo-observations that damp small samples (matches the scorecard). */
const SCORECARD_FEEDBACK_PRIOR_SAMPLES = 4;
/** Current harness/routing evidence regime for Auto scorecard weighting. */
export const CURRENT_AUTO_EVIDENCE_REGIME = "native-384k-cache-v1" as const;
/** Weight retained for scorecard history recorded under an older or legacy unstamped harness regime. */
const OUTDATED_REGIME_EVIDENCE_WEIGHT = 0.2;
const SCORECARD_STALE_DECAY_START_MS = 7 * 24 * 60 * 60 * 1_000;
const SCORECARD_STALE_DECAY_END_MS = 30 * 24 * 60 * 60 * 1_000;
/** Bounded bonus for reusing an eligible local model already resident in RAM/VRAM. */
const LOADED_LOCAL_MODEL_REUSE_BONUS = 16;

function computeScorecardEvidenceWeight(
  metrics: CandidateScorecardMetricsV1,
  currentEvidenceRegime?: string,
  nowMs?: number,
): { readonly isOutdatedRegime: boolean; readonly weight: number } {
  const isOutdatedRegime = Boolean(
    currentEvidenceRegime && metrics.evidenceRegime !== currentEvidenceRegime,
  );
  let weight = isOutdatedRegime ? OUTDATED_REGIME_EVIDENCE_WEIGHT : 1;
  if (metrics.lastUsedAt && nowMs !== undefined && Number.isFinite(nowMs)) {
    const lastMs = Date.parse(metrics.lastUsedAt);
    if (Number.isFinite(lastMs)) {
      const ageMs = Math.max(0, nowMs - lastMs);
      if (ageMs >= SCORECARD_STALE_DECAY_END_MS) {
        weight *= 0.1;
      } else if (ageMs > SCORECARD_STALE_DECAY_START_MS) {
        const frac =
          (ageMs - SCORECARD_STALE_DECAY_START_MS) /
          (SCORECARD_STALE_DECAY_END_MS - SCORECARD_STALE_DECAY_START_MS);
        weight *= 1 - frac * 0.9;
      }
    }
  }
  return { isOutdatedRegime, weight };
}

function scoreScorecardFeedback(
  kind: TaskKindV1,
  preset: RoutingPresetV1,
  model: AvailableModelV1,
  scorecard?: OrderCandidatesOptionsV1["scorecard"],
  engineId?: string,
  loadedLocalModels?: ReadonlySet<string>,
  regimeOptions?: {
    readonly currentEvidenceRegime?: string;
    readonly nowMs?: number;
  },
): number {
  const metrics = lookupScorecardMetrics(
    model,
    scorecard,
    engineId,
    regimeOptions?.currentEvidenceRegime,
  );
  if (!metrics) return 0;

  let adjustment = 0;

  // Scope violations are a safety/containment breach: apply a strong penalty
  // immediately even on a single observation (never decayed across regimes/age).
  const scopeViolations = metrics.scopeViolations ?? 0;
  if (Number.isFinite(scopeViolations) && scopeViolations > 0) {
    adjustment -= Math.min(60, scopeViolations * 25);
  }

  const sampleCount = metrics.sampleCount ?? metrics.requests ?? 0;
  if (!Number.isFinite(sampleCount) || sampleCount < 2) return adjustment;

  const { isOutdatedRegime, weight: evidenceWeight } =
    computeScorecardEvidenceWeight(
      metrics,
      regimeOptions?.currentEvidenceRegime,
      regimeOptions?.nowMs,
    );

  // Confidence rises from ~0.33 at two observations to ~0.83 at twenty, so
  // two lucky completions can nudge a model but never establish superiority.
  const confidence =
    Math.min(
      1,
      sampleCount / (sampleCount + SCORECARD_FEEDBACK_PRIOR_SAMPLES),
    ) * evidenceWeight;
  const avgLatencyMs = metrics.avgLatencyMs;

  let verifiedSuccessPct: number | undefined;
  const rawSuccess = metrics.successRate ?? metrics.reliabilityPct;
  if (typeof rawSuccess === "number" && Number.isFinite(rawSuccess)) {
    const successPct =
      rawSuccess >= 0 && rawSuccess <= 1 && metrics.reliabilityPct === undefined
        ? rawSuccess * 100
        : rawSuccess;
    verifiedSuccessPct = successPct;
    const rawDelta = successPct - SCORECARD_NEUTRAL_SUCCESS_PCT;
    // Allow sufficient verified reliability evidence to override cold-start
    // name priors while penalising below-threshold routes strongly so inferior
    // models cannot win merely on lower cost.
    const observed =
      rawDelta >= 0
        ? Math.min(28, rawDelta * 0.9)
        : Math.max(-55, rawDelta * 2.0);
    adjustment += observed * confidence;
  }

  if (
    kind === "quick" &&
    typeof avgLatencyMs === "number" &&
    Number.isFinite(avgLatencyMs) &&
    avgLatencyMs > 0
  ) {
    if (avgLatencyMs < 6_000) {
      adjustment += 14 * confidence;
    } else if (avgLatencyMs > 20_000) {
      adjustment -= 28 * confidence;
    }
  }

  if (
    preset === "balanced" &&
    kind !== "quick" &&
    typeof avgLatencyMs === "number" &&
    Number.isFinite(avgLatencyMs) &&
    avgLatencyMs > 0
  ) {
    if (avgLatencyMs > 90_000) {
      adjustment -= 35 * confidence;
    } else if (avgLatencyMs > 45_000) {
      adjustment -= 20 * confidence;
    } else {
      adjustment +=
        Math.max(-15, Math.min(14, 10 * Math.log2(10_000 / avgLatencyMs))) *
        confidence;
    }
  }

  const observedCost = metrics.costPerVerifiedCompletionUsd;
  if (
    preset === "balanced" &&
    observedCost !== undefined &&
    Number.isFinite(observedCost) &&
    observedCost > 0
  ) {
    const rawCostDelta = Math.max(
      -30,
      Math.min(18, -11 * Math.log2(observedCost / 0.14)),
    );
    const boundedCostDelta =
      !isOutdatedRegime &&
      verifiedSuccessPct !== undefined &&
      verifiedSuccessPct < 75
        ? Math.min(0, rawCostDelta)
        : rawCostDelta;
    adjustment += boundedCostDelta * confidence;
  }

  // Frequent repair loops lower effective quality and cost efficiency.
  const repairAttempts = metrics.repairAttempts ?? 0;
  if (Number.isFinite(repairAttempts) && repairAttempts > 0) {
    const repairsPerSample = repairAttempts / Math.max(1, sampleCount);
    adjustment -= Math.min(18, repairsPerSample * 10) * confidence;
  }

  // Tool-call reliability matters for coding/agentic reliability.
  const toolReliabilityPct = metrics.toolReliabilityPct;
  const toolCalls = metrics.toolCalls ?? sampleCount;
  if (
    typeof toolReliabilityPct === "number" &&
    Number.isFinite(toolReliabilityPct) &&
    toolCalls >= 2
  ) {
    const toolConfidence = Math.min(
      1,
      toolCalls / (toolCalls + SCORECARD_FEEDBACK_PRIOR_SAMPLES),
    );
    if (toolReliabilityPct >= 85) {
      adjustment += (toolReliabilityPct - 85) * 0.45 * toolConfidence;
    } else if (toolReliabilityPct < 75) {
      adjustment -=
        Math.min(24, (80 - toolReliabilityPct) * 0.5) * toolConfidence;
    }
  }

  // Cold local model load latency penalises unloaded slow-to-load models,
  // while already-loaded local models pay zero reload latency.
  const avgModelLoadLatencyMs = metrics.avgModelLoadLatencyMs;
  if (
    typeof avgModelLoadLatencyMs === "number" &&
    Number.isFinite(avgModelLoadLatencyMs) &&
    avgModelLoadLatencyMs > 8_000 &&
    !isLoadedLocalCandidate(model, loadedLocalModels)
  ) {
    const cap = preset === "speed" || kind === "quick" ? 20 : 12;
    const penalty = ((avgModelLoadLatencyMs - 6_000) / 1_000) * 1.2;
    adjustment -= Math.min(cap, penalty) * confidence;
  }

  return adjustment;
}

/**
 * Filters candidates for the active routing preset:
 * - `local_only` keeps only on-device models;
 * - `:batch` endpoints are omitted when interactive models exist;
 * - when `excludeSmallLocalModels` is set (cloud-enabled coding / heavy work
 *   with at least one non-hard-benched cloud provider), `<= 14B` local models
 *   are filtered out unless explicitly pinned by the owner or campaign.
 */
export function filterCandidatesForPreset(
  preset: RoutingPresetV1,
  models: readonly AvailableModelV1[],
  options?: {
    readonly excludeSmallLocalModels?: boolean;
    readonly localOnly?: boolean;
    readonly pinnedCandidates?: readonly (RouteCandidateV1 | undefined)[];
  },
): readonly AvailableModelV1[] {
  const restrictLocal = preset === "local_only" || options?.localOnly === true;
  const base = restrictLocal
    ? models.filter((model) => isLocalModel(model))
    : [...models];
  const nonBatch = base.filter((model) => !/[:/]batch$/iu.test(model.model));
  const interactive = nonBatch.length > 0 ? nonBatch : base;
  if (restrictLocal || options?.excludeSmallLocalModels !== true) {
    return interactive;
  }
  const isPinned = (model: AvailableModelV1): boolean =>
    options.pinnedCandidates?.some(
      (pin) =>
        pin !== undefined &&
        pin.providerId === model.providerId &&
        pin.model === model.model,
    ) === true;
  return interactive.filter(
    (model) => !isSmallLocalModel(model) || isPinned(model),
  );
}

function scorePresetPreference(
  preset: RoutingPresetV1,
  model: AvailableModelV1,
): number {
  const tier = inferModelTier(model);
  if (preset === "subscription_first") {
    if (isSubscriptionModel(model)) return 70;
    return isLocalModel(model) ? 25 : -12;
  }
  if (preset === "local_only") {
    return isLocalModel(model) ? 40 : 0;
  }
  if (preset === "speed") {
    return tier === "fast" ? 70 : tier === "strong" ? 5 : -25;
  }
  return 0;
}

function scoreLatencyPreference(
  preset: RoutingPresetV1,
  kind: TaskKindV1,
  model: AvailableModelV1,
  scorecard?: OrderCandidatesOptionsV1["scorecard"],
  engineId?: string,
): number {
  if (preset !== "speed") return 0;
  const metrics = lookupScorecardMetrics(model, scorecard, engineId);
  const latency = metrics?.avgLatencyMs;
  const samples = metrics?.sampleCount ?? metrics?.requests ?? 0;
  if (
    typeof latency !== "number" ||
    !Number.isFinite(latency) ||
    latency <= 0 ||
    samples < 2
  ) {
    return 0;
  }
  const confidence = Math.min(
    1,
    samples / (samples + SCORECARD_FEEDBACK_PRIOR_SAMPLES),
  );
  // Quick lookups already get their own latency signal; speed priority adds
  // one for every other task kind.
  if (kind === "quick") return 0;
  if (latency <= 4_000) return 18 * confidence;
  if (latency >= 20_000) return -32 * confidence;
  return 0;
}

/**
 * Autonomous value: rank by independently verified completion per dollar,
 * not by list token price. Models with no evidence still rank on capability
 * and price, but an unknown price is never treated as the best value.
 */
function scoreAutonomousValue(
  model: AvailableModelV1,
  scorecard?: OrderCandidatesOptionsV1["scorecard"],
  engineId?: string,
): number {
  const priceKnown =
    Number.isFinite(candidatePricePerMillion(model)) ||
    isLocalModel(model) ||
    isSubscriptionModel(model);
  let adjustment = priceKnown ? 0 : -12;
  const metrics = lookupScorecardMetrics(model, scorecard, engineId);
  if (!metrics) return adjustment;
  const samples = metrics.sampleCount ?? metrics.requests ?? 0;
  if (samples <= 0) return adjustment;
  const confidence = Math.min(
    1,
    samples / (samples + SCORECARD_FEEDBACK_PRIOR_SAMPLES),
  );
  const reliability =
    metrics.reliabilityPct !== undefined
      ? metrics.reliabilityPct
      : metrics.successRate !== undefined
        ? metrics.successRate * 100
        : undefined;
  if (reliability !== undefined) {
    // Reward evidence above the 70% prior; penalise below-threshold routes
    // steeply so inferior cheap models cannot win purely on token price.
    const reliabilityDelta =
      reliability >= 70
        ? Math.min(40, (reliability - 70) * 0.9)
        : Math.max(-60, (reliability - 70) * 2.0);
    adjustment += reliabilityDelta * confidence;
  }
  const observed = metrics.costPerVerifiedCompletionUsd;
  if (observed !== undefined && Number.isFinite(observed) && observed > 0) {
    // $0.05 per verified success is the neutral point. Inferior (<75%) routes
    // receive zero positive cost bonus so lower pricing never displaces quality.
    const rawCostDelta = Math.max(
      -30,
      Math.min(30, -14 * Math.log2(observed / 0.05)),
    );
    const boundedCostDelta =
      reliability !== undefined && reliability < 75
        ? Math.min(0, rawCostDelta)
        : rawCostDelta;
    adjustment += boundedCostDelta * confidence;
  }
  return adjustment;
}

function scoreQuotaPressurePenalty(
  model: AvailableModelV1,
  quotaPressure?: ReadonlyMap<string, number>,
): number {
  const pressure = candidateQuotaPressure(model, quotaPressure);
  if (pressure <= 0) return 0;
  if (pressure >= 0.95) return -180;
  return -Math.round(pressure * 120);
}

/** Bounded stability bonus for the current promoted champion for `(taskKind, engineId)`. */
const CHAMPION_STABILITY_BONUS = 12;

function resolveChampionCandidate(
  kind: TaskKindV1,
  options?: {
    readonly championRoute?: RouteCandidateV1;
    readonly champions?: readonly ScorecardChampionRouteV1[];
    readonly currentEvidenceRegime?: string;
    readonly engineId?: string;
  },
): RouteCandidateV1 | undefined {
  if (options?.championRoute) return options.championRoute;
  if (!options?.champions || options.champions.length === 0) return undefined;
  const targetEngine = normalizeLookupEngineId(options.engineId);
  const currentRegime = options.currentEvidenceRegime;
  const match = options.champions.find(
    (entry) =>
      entry.taskKind === kind &&
      normalizeLookupEngineId(entry.engineId) === targetEngine &&
      (!currentRegime || entry.evidenceRegime === currentRegime),
  );
  return match
    ? { model: match.modelId, providerId: match.providerId }
    : undefined;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function normalizeBenchmarkIndex(
  value: number | undefined,
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  // Artificial Analysis indices live in ~[0, 100]; useful frontier band ~[30, 95].
  return clampUnit((value - 30) / 65);
}

function normalizeRankSignal(rank: number | undefined): number | undefined {
  if (typeof rank !== "number" || !Number.isFinite(rank) || rank < 1) {
    return undefined;
  }
  const boundedRank = Math.min(50, Math.max(1, rank));
  return clampUnit(1 - Math.log2(boundedRank) / Math.log2(51));
}

function computePriorCapabilitySignal(
  kind: TaskKindV1,
  prior: ExternalModelPriorV1,
): number | undefined {
  const weighted: { readonly signal: number; readonly weight: number }[] = [];
  const codingIdx = normalizeBenchmarkIndex(prior.codingIndex);
  const agenticIdx = normalizeBenchmarkIndex(prior.agenticIndex);
  const intelIdx = normalizeBenchmarkIndex(prior.intelligenceIndex);
  const codingRankSig = normalizeRankSignal(prior.codingRank);
  const overallRankSig = normalizeRankSignal(prior.overallRank);

  if (kind === "coding") {
    if (codingIdx !== undefined)
      weighted.push({ signal: codingIdx, weight: 0.45 });
    if (agenticIdx !== undefined) {
      weighted.push({ signal: agenticIdx, weight: 0.2 });
    }
    if (intelIdx !== undefined)
      weighted.push({ signal: intelIdx, weight: 0.15 });
    if (codingRankSig !== undefined) {
      weighted.push({ signal: codingRankSig, weight: 0.35 });
    } else if (overallRankSig !== undefined) {
      weighted.push({ signal: overallRankSig, weight: 0.15 });
    }
  } else if (kind === "reasoning" || kind === "long_context") {
    if (intelIdx !== undefined)
      weighted.push({ signal: intelIdx, weight: 0.55 });
    if (codingIdx !== undefined)
      weighted.push({ signal: codingIdx, weight: 0.15 });
    if (overallRankSig !== undefined) {
      weighted.push({ signal: overallRankSig, weight: 0.25 });
    } else if (codingRankSig !== undefined) {
      weighted.push({ signal: codingRankSig, weight: 0.2 });
    }
  } else {
    if (intelIdx !== undefined)
      weighted.push({ signal: intelIdx, weight: 0.45 });
    if (overallRankSig !== undefined) {
      weighted.push({ signal: overallRankSig, weight: 0.45 });
    } else if (codingRankSig !== undefined) {
      weighted.push({ signal: codingRankSig, weight: 0.2 });
    }
  }

  if (weighted.length === 0) return undefined;
  const totalWeight = weighted.reduce((sum, item) => sum + item.weight, 0);
  return clampUnit(
    weighted.reduce((sum, item) => sum + item.signal * item.weight, 0) /
      totalWeight,
  );
}

/**
 * Bayesian-damped score adjustment from external coding/intelligence priors.
 * At 0 local runs (`sampleCount = 0`), `priorWeight = 1.0`. As Teyrin records
 * real verified outcomes in the Personal Model Scorecard, `priorWeight` decays
 * smoothly (`1 - samples / (samples + 4)` -> 0.5 at 4 runs, 0.2 at 16) so
 * local real-world accuracy always supersedes external averages.
 */
function scoreExternalPrior(
  kind: TaskKindV1,
  mode: AutoRoutingModeV1,
  preset: RoutingPresetV1,
  model: AvailableModelV1,
  cooldownKeys?: ReadonlySet<string>,
  scorecard?: OrderCandidatesOptionsV1["scorecard"],
  engineId?: string,
): number {
  const prior = model.externalPrior;
  if (!prior || preset === "local_only") return 0;
  if (isCandidateCooledDown(model, cooldownKeys)) return 0;
  if (
    /-abliterated\b/iu.test(model.model) ||
    /[:/]batch$/iu.test(model.model)
  ) {
    return 0;
  }
  const metrics = lookupScorecardMetrics(model, scorecard, engineId);
  if ((metrics?.scopeViolations ?? 0) > 0) return 0;

  const sampleCount = metrics?.sampleCount ?? metrics?.requests ?? 0;
  const localConfidence =
    Number.isFinite(sampleCount) && sampleCount > 0
      ? Math.min(
          1,
          sampleCount / (sampleCount + SCORECARD_FEEDBACK_PRIOR_SAMPLES),
        )
      : 0;
  const priorWeight = Math.max(0, 1 - localConfidence);
  if (priorWeight <= 0) return 0;

  let adjustment = 0;
  const capability = computePriorCapabilitySignal(kind, prior);
  const price = candidatePricePerMillion(model);
  const effectivePrice =
    isLocalModel(model) || isSubscriptionModel(model)
      ? 0
      : Number.isFinite(price)
        ? Math.max(0, price)
        : undefined;

  if (capability !== undefined) {
    if (mode === "best_quality") {
      adjustment += capability * 22;
    } else if (mode === "lowest_cost") {
      // Unknown price must never receive value-ratio credit (matches F01/unknown-price guard).
      if (effectivePrice !== undefined) {
        const valueScore =
          (capability * 14) / Math.max(1, Math.log2(2 + effectivePrice));
        adjustment += Math.min(14, valueScore);
      }
    } else {
      // Balanced: favour strong capability paired with sensible cost, without
      // hardcoding model names. An unknown price earns nothing here (F01).
      const capScale =
        effectivePrice === undefined
          ? 0
          : effectivePrice <= 20
            ? 18
            : effectivePrice <= 40
              ? 12
              : 6;
      adjustment += capability * capScale;
    }
  }

  if (
    (preset === "speed" || kind === "quick") &&
    typeof prior.outputTokensPerSecond === "number" &&
    Number.isFinite(prior.outputTokensPerSecond) &&
    prior.outputTokensPerSecond > 0
  ) {
    if (prior.outputTokensPerSecond >= 80) {
      adjustment += Math.min(8, ((prior.outputTokensPerSecond - 60) / 80) * 6);
    } else if (prior.outputTokensPerSecond < 20) {
      adjustment -= 5;
    }
  }

  return adjustment * priorWeight;
}

function scoreCandidate(
  kind: TaskKindV1,
  mode: AutoRoutingModeV1,
  preset: RoutingPresetV1,
  model: AvailableModelV1,
  cooldownKeys?: ReadonlySet<string>,
  scorecard?: OrderCandidatesOptionsV1["scorecard"],
  options?: {
    readonly allowSmallLocalModels?: boolean;
    readonly champion?: RouteCandidateV1;
    readonly currentEvidenceRegime?: string;
    readonly directCloudProviderIds?: ReadonlySet<string>;
    readonly engineId?: string;
    readonly hasHealthyCloudCandidate?: boolean;
    readonly hasHealthyDirectStrongCloudCoder?: boolean;
    readonly hasHealthyPaidCloudCandidate?: boolean;
    readonly hasNonHardBenchedCloudCandidate?: boolean;
    readonly loadedLocalModels?: ReadonlySet<string>;
    readonly localOnly?: boolean;
    readonly nowMs?: number;
    readonly quotaPressure?: ReadonlyMap<string, number>;
  },
): number {
  const tier = inferModelTier(model);
  const engineId = options?.engineId;
  const loadedLocalModels = options?.loadedLocalModels;
  const quotaPressure = options?.quotaPressure;
  const metrics = lookupScorecardMetrics(
    model,
    scorecard,
    engineId,
    options?.currentEvidenceRegime,
  );
  const sampleCount = metrics?.sampleCount ?? metrics?.requests ?? 0;
  const observed = metrics?.costPerVerifiedCompletionUsd;
  const price = candidatePricePerMillion(model);
  let costAdjustment = 0;
  if (
    preset === "cheapest_verified" &&
    observed !== undefined &&
    Number.isFinite(observed) &&
    observed > 0 &&
    Number.isFinite(price) &&
    price > 0
  ) {
    const samples = metrics?.sampleCount ?? 0;
    // Compare the observed cost of a verified result with the price of a
    // reference 8k input / 8k output request. Reliability is scored separately;
    // unreliable (<75%) routes receive zero positive cost credit.
    const relativeCost = observed / (price * 0.008);
    const confidence = samples / (samples + SCORECARD_FEEDBACK_PRIOR_SAMPLES);
    const rawCostAdjustment =
      Math.max(-50, Math.min(25, -18 * Math.log2(relativeCost))) * confidence;
    const rawSuccess = metrics?.reliabilityPct ?? metrics?.successRate;
    const verifiedPct =
      typeof rawSuccess === "number" && Number.isFinite(rawSuccess)
        ? rawSuccess >= 0 &&
          rawSuccess <= 1 &&
          metrics?.reliabilityPct === undefined
          ? rawSuccess * 100
          : rawSuccess
        : undefined;
    costAdjustment =
      verifiedPct !== undefined && verifiedPct < 75
        ? Math.min(0, rawCostAdjustment)
        : rawCostAdjustment;
  }
  let score =
    costAdjustment +
    scoreTaskTierFit(kind, tier, mode, model, sampleCount) +
    scoreCostAndSubscription(kind, mode, model) +
    scoreScorecardFeedback(
      kind,
      preset,
      model,
      scorecard,
      engineId,
      loadedLocalModels,
      {
        ...(options?.currentEvidenceRegime
          ? { currentEvidenceRegime: options.currentEvidenceRegime }
          : {}),
        ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      },
    ) +
    scoreExternalPrior(
      kind,
      mode,
      preset,
      model,
      cooldownKeys,
      scorecard,
      engineId,
    ) +
    scorePresetPreference(preset, model) +
    scoreLatencyPreference(preset, kind, model, scorecard, engineId) +
    (preset === "autonomous_value"
      ? scoreAutonomousValue(model, scorecard, engineId)
      : 0) +
    scoreQuotaPressurePenalty(model, quotaPressure);

  // Bounded preference for reusing an already-loaded eligible local model so
  // 16 GB Apple Silicon machines avoid swap thrash; never overrides locks,
  // F01 classification, or capability requirements (e.g. vision).
  const capabilityFits = kind !== "vision" || model.supportsImageInput === true;
  if (
    capabilityFits &&
    !isCandidateCooledDown(model, cooldownKeys) &&
    isLoadedLocalCandidate(model, loadedLocalModels)
  ) {
    score += LOADED_LOCAL_MODEL_REUSE_BONUS;
  }

  if (
    options?.champion &&
    options.champion.providerId === model.providerId &&
    options.champion.model === model.model &&
    !isCandidateCooledDown(model, cooldownKeys)
  ) {
    score += CHAMPION_STABILITY_BONUS;
  }

  // In cloud-enabled coding/reasoning/long-context presets, keep small local
  // models (<= 14B, e.g. qwen3:8b, qwen3.5:9b) firmly below healthy and
  // briefly transient-cooled cloud models so failover jumps straight to the
  // next cloud sibling (while still keeping local models ready in local_only,
  // lowest_cost, restricted/localOnly, or when all cloud providers are benched).
  if (
    (kind === "coding" || kind === "reasoning" || kind === "long_context") &&
    preset !== "local_only" &&
    mode !== "lowest_cost" &&
    options?.localOnly !== true &&
    options?.allowSmallLocalModels !== true &&
    isSmallLocalModel(model) &&
    (options?.hasHealthyCloudCandidate === true ||
      options?.hasNonHardBenchedCloudCandidate === true)
  ) {
    score -= 1_200;
  }

  // Neutral routing: zero hardcoded proxy demotions, aggregator penalties, or
  // model-name sibling penalties. Candidates compete strictly on capabilities,
  // policy, pricing, health, and measured evidence.

  // When a CLI exposes curated named tier models alongside its generic
  // `*-cli-default` sentinel, let Auto pick the specific tier model cleanly.
  if (model.model.endsWith("-cli-default")) {
    score -= 25;
  }

  if (isCandidateCooledDown(model, cooldownKeys)) {
    score -= 1_000;
  }

  return score;
}

/**
 * Candidates for a task in the order Auto tries them, without the routes
 * that already failed in this request.
 */
export function orderCandidates(
  kind: TaskKindV1,
  available: readonly AvailableModelV1[],
  table: RouteTableV1,
  excluded: readonly RouteCandidateV1[] = [],
  options?: OrderCandidatesOptionsV1,
): readonly AvailableModelV1[] {
  const preset =
    options?.preset ?? routingPresetFromMode(options?.mode ?? "balanced");
  const mode = routingPresetMode(preset);
  const cooldownKeys = options?.cooldownKeys;
  const excludedProviderIds = options?.excludedProviderIds;
  const scorecard = options?.scorecard;
  const champion = resolveChampionCandidate(kind, options);
  const scoringExtras = {
    ...(champion ? { champion } : {}),
    ...(options?.engineId !== undefined ? { engineId: options.engineId } : {}),
    ...(options?.loadedLocalModels !== undefined
      ? { loadedLocalModels: options.loadedLocalModels }
      : {}),
    ...(options?.quotaPressure !== undefined
      ? { quotaPressure: options.quotaPressure }
      : {}),
  };
  const eligible = available.filter(
    (model) =>
      !excludedProviderIds?.has(model.providerId) &&
      !excluded.some(
        (failed) =>
          failed.providerId === model.providerId &&
          failed.model === model.model,
      ),
  );
  const campaignPin = resolveCampaignPinnedRoute(
    options?.campaignPinnedRoutes,
    options?.campaignId,
    {
      ...(options?.engineId !== undefined
        ? { engineId: options.engineId }
        : {}),
      taskKind: kind,
    },
  );
  const preferred = table[kind];
  const directCloudProviderIds = new Set<string>();
  let hasHealthyCloudCandidate = false;
  let hasHealthyDirectStrongCloudCoder = false;
  let hasHealthyPaidCloudCandidate = false;
  for (const model of eligible) {
    if (!isLocalModel(model) && !isCandidateCooledDown(model, cooldownKeys)) {
      hasHealthyCloudCandidate = true;
      const degraded = isScorecardDegraded(model, scorecard, options?.engineId);
      if (!isFreeAggregatorVariant(model) && !degraded) {
        hasHealthyPaidCloudCandidate = true;
      }
      if (
        !isSubscriptionModel(model) &&
        !isAggregatorOrProxyRoute(model) &&
        !isFreeAggregatorVariant(model)
      ) {
        const providerKey = model.providerId.toLowerCase();
        directCloudProviderIds.add(providerKey);
        if (!degraded && isDirectStrongCloudCodingModel(model)) {
          hasHealthyDirectStrongCloudCoder = true;
        }
      }
    }
  }
  const hasNonHardBenchedCloudCandidate =
    options?.localOnly !== true &&
    preset !== "local_only" &&
    available.some(
      (model) =>
        !isLocalModel(model) &&
        !excludedProviderIds?.has(model.providerId) &&
        !cooldownKeys?.has(model.providerId),
    );
  const excludeSmallLocalModels =
    (kind === "coding" || options?.heavyWorkflow === true) &&
    preset !== "local_only" &&
    mode !== "lowest_cost" &&
    options?.localOnly !== true &&
    options?.allowSmallLocalModels !== true &&
    hasNonHardBenchedCloudCandidate;
  const scoringExtrasWithDirect = {
    ...scoringExtras,
    ...(options?.allowSmallLocalModels !== undefined
      ? { allowSmallLocalModels: options.allowSmallLocalModels }
      : {}),
    ...(options?.currentEvidenceRegime
      ? { currentEvidenceRegime: options.currentEvidenceRegime }
      : {}),
    directCloudProviderIds,
    hasHealthyCloudCandidate,
    hasHealthyDirectStrongCloudCoder,
    hasHealthyPaidCloudCandidate,
    hasNonHardBenchedCloudCandidate,
    ...(options?.localOnly !== undefined
      ? { localOnly: options.localOnly }
      : {}),
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  };
  const filtered = filterCandidatesForPreset(preset, eligible, {
    excludeSmallLocalModels,
    ...(options?.localOnly === true ? { localOnly: true } : {}),
    pinnedCandidates: [campaignPin, preferred],
  });

  // Deterministic whole-set ranking rule when eligible healthy candidates all
  // have verified reliability evidence (eliminates non-transitive pairwise
  // comparators and input-order sensitivity).
  const usesWholeSetTier: AutoPresetTierV1 | undefined =
    preset === "subscription_first" ||
    preset === "speed" ||
    preset === "local_only"
      ? undefined
      : mode === "best_quality"
        ? "maximum"
        : mode === "lowest_cost"
          ? "economy"
          : "balanced";

  const extractVerifiedReliability = (
    metrics: CandidateScorecardMetricsV1 | undefined,
  ): number | undefined => {
    if (!metrics) return undefined;
    if ((metrics.scopeViolations ?? 0) > 0) return undefined;
    if (
      options?.currentEvidenceRegime &&
      metrics.evidenceRegime !== options.currentEvidenceRegime
    ) {
      return undefined;
    }
    if (
      metrics.lastUsedAt &&
      options?.nowMs !== undefined &&
      Number.isFinite(options.nowMs)
    ) {
      const lastMs = Date.parse(metrics.lastUsedAt);
      if (
        Number.isFinite(lastMs) &&
        Math.max(0, options.nowMs - lastMs) >= SCORECARD_STALE_DECAY_END_MS
      ) {
        return undefined;
      }
    }
    const samples = metrics.sampleCount ?? metrics.requests;
    if (samples !== undefined && (!Number.isFinite(samples) || samples < 2)) {
      return undefined;
    }
    const rawRel =
      metrics.confidenceAdjustedReliabilityPct ??
      metrics.reliabilityPct ??
      metrics.successRate;
    if (typeof rawRel !== "number" || !Number.isFinite(rawRel))
      return undefined;
    return rawRel >= 0 &&
      rawRel <= 1 &&
      metrics.confidenceAdjustedReliabilityPct === undefined &&
      metrics.reliabilityPct === undefined
      ? rawRel * 100
      : rawRel;
  };

  let ordered: readonly AvailableModelV1[];
  const healthyFiltered = filtered.filter(
    (model) => !isCandidateCooledDown(model, cooldownKeys),
  );
  const measuredEntries = usesWholeSetTier
    ? healthyFiltered.map((model) => {
        const metrics = lookupScorecardMetrics(
          model,
          scorecard,
          options?.engineId,
          options?.currentEvidenceRegime,
        );
        const reliabilityPct = extractVerifiedReliability(metrics);
        const verifiedCostUsd =
          typeof metrics?.costPerVerifiedCompletionUsd === "number" &&
          Number.isFinite(metrics.costPerVerifiedCompletionUsd)
            ? metrics.costPerVerifiedCompletionUsd
            : candidatePricePerMillion(model);
        const avgLatencyMs =
          typeof metrics?.avgLatencyMs === "number" &&
          Number.isFinite(metrics.avgLatencyMs)
            ? metrics.avgLatencyMs
            : undefined;
        return {
          avgLatencyMs,
          model: model.model,
          providerId: model.providerId,
          raw: model,
          reliabilityPct,
          verifiedCostUsd,
        };
      })
    : [];
  const allHealthyMeasured =
    usesWholeSetTier !== undefined &&
    measuredEntries.length > 0 &&
    measuredEntries.every((entry) => entry.reliabilityPct !== undefined);

  if (allHealthyMeasured && usesWholeSetTier) {
    const cooledDown = filtered
      .filter((model) => isCandidateCooledDown(model, cooldownKeys))
      .sort((a, b) => opaqueRouteId(a).localeCompare(opaqueRouteId(b)));
    ordered = [
      ...rankWholeSetCandidatesV1(
        measuredEntries,
        usesWholeSetTier,
      ).ordered.map((entry) => entry.raw),
      ...cooledDown,
    ];
  } else {
    ordered = filtered
      .map((model) => ({
        model,
        opaqueId: opaqueRouteId(model),
        price: candidatePricePerMillion(model),
        score: scoreCandidate(
          kind,
          mode,
          preset,
          model,
          cooldownKeys,
          scorecard,
          scoringExtrasWithDirect,
        ),
      }))
      .sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        if (kind === "quick" || mode === "lowest_cost") {
          const byPrice = left.price - right.price;
          if (Number.isFinite(byPrice) && byPrice !== 0) return byPrice;
        }
        return left.opaqueId.localeCompare(right.opaqueId);
      })
      .map(({ model }) => model);
  }
  ordered = lastResortModelsLast(ordered, {
    cooldownKeys,
    economy: mode === "lowest_cost",
    overflowOnly: true,
  });
  if (mode === "lowest_cost" || kind === "quick") {
    ordered = planBeforeMetered(
      ordered,
      (model) =>
        (kind !== "vision" || model.supportsImageInput === true) &&
        !isCandidateCooledDown(model, cooldownKeys) &&
        !isScorecardDegraded(model, scorecard, options?.engineId) &&
        candidateQuotaPressure(model, options?.quotaPressure) === 0,
    );
  }

  if (campaignPin) {
    const chosenCampaign = ordered.find(
      (model) =>
        model.providerId === campaignPin.providerId &&
        model.model === campaignPin.model &&
        !isCandidateCooledDown(model, cooldownKeys),
    );
    if (campaignPin.locked === true) {
      return chosenCampaign ? [chosenCampaign] : [];
    }
    if (chosenCampaign) {
      return [
        chosenCampaign,
        ...ordered.filter((model) => model !== chosenCampaign),
      ];
    }
  }

  const chosen = preferred
    ? ordered.find(
        (model) =>
          model.providerId === preferred.providerId &&
          model.model === preferred.model &&
          !isCandidateCooledDown(model, cooldownKeys),
      )
    : undefined;
  // A locked pin never accepts a substitute. Returning only the pinned model
  // (or nothing) lets the caller report the lock instead of silently switching.
  if (preferred?.locked === true) return chosen ? [chosen] : [];
  return chosen
    ? [chosen, ...ordered.filter((model) => model !== chosen)]
    : ordered;
}

/** Learn on a small share of normal Ask turns using an eligible on-device model. */
export function selectLocalExplorationCandidate(
  requestId: string,
  ordered: readonly AvailableModelV1[],
  scorecard: OrderCandidatesOptionsV1["scorecard"],
  cooldownKeys: ReadonlySet<string>,
): AvailableModelV1 | undefined {
  const [incumbent, ...alternatives] = ordered;
  if (
    !incumbent ||
    alternatives.length === 0 ||
    !isLocalModel(incumbent) ||
    isCandidateCooledDown(incumbent, cooldownKeys)
  )
    return undefined;
  const evidence = lookupScorecardMetrics(incumbent, scorecard);
  if ((evidence?.sampleCount ?? 0) < 8 || (evidence?.reliabilityPct ?? 0) < 70)
    return undefined;
  const sample = createHash("sha256")
    .update(requestId)
    .digest()
    .readUInt32BE(0);
  if (sample % 20 !== 0) return undefined;
  const tier = inferModelTier(incumbent);
  return alternatives.find(
    (model) =>
      isLocalModel(model) &&
      inferModelTier(model) === tier &&
      !isCandidateCooledDown(model, cooldownKeys) &&
      (lookupScorecardMetrics(model, scorecard)?.sampleCount ?? 0) < 2,
  );
}

export function formatAutoRouteReason(input: {
  readonly avoidedQuotaPressure?: boolean;
  readonly engineId?: string;
  readonly isLocal?: boolean;
  readonly isSubscription?: boolean;
  readonly mode: AutoRoutingModeV1;
  readonly evidenceReliabilityPct?: number;
  readonly evidenceSamples?: number;
  readonly exploring?: boolean;
  readonly modelLabel: string;
  readonly lockedByOwner?: boolean;
  readonly pinnedByOwner?: boolean;
  readonly pinnedForCampaign?: boolean;
  /** Set when the owner's preferred model could not be used. */
  readonly preferredFallbackLabel?: string;
  readonly preset?: RoutingPresetV1;
  readonly previousFailedLabel?: string;
  readonly reusedLoadedLocalModel?: boolean;
  readonly skippedCooledDown?: boolean;
  readonly taskKind: TaskKindV1;
}): string {
  if (input.previousFailedLabel) {
    return `${input.previousFailedLabel} was unavailable, so Teyrin switched to ${input.modelLabel}.`;
  }
  if (input.preferredFallbackLabel) {
    return `Your preferred ${input.preferredFallbackLabel} was unavailable, so Teyrin used ${input.modelLabel} for ${TASK_KIND_REASON_PHRASES[input.taskKind]} instead.`;
  }
  if (input.exploring) {
    return `Auto tried ${input.modelLabel} on-device to learn how it handles ${TASK_KIND_REASON_PHRASES[input.taskKind]}.`;
  }
  const modeLabel = input.preset
    ? ROUTING_PRESET_LABELS[input.preset]
    : AUTO_ROUTING_MODE_LABELS[input.mode];
  const taskPhrase = TASK_KIND_REASON_PHRASES[input.taskKind];
  const origin = input.isSubscription
    ? " ($0 subscription)"
    : input.isLocal
      ? " (local model)"
      : "";
  const normalizedEngine = input.engineId?.trim().toLowerCase();
  const engineNote =
    normalizedEngine && normalizedEngine !== "native"
      ? ` via ${normalizedEngine}`
      : "";
  const base = input.lockedByOwner
    ? `Auto used your locked ${input.modelLabel} for ${taskPhrase}${origin}${engineNote}`
    : input.pinnedForCampaign
      ? `Auto (${modeLabel}) stayed pinned to ${input.modelLabel} for this campaign (${taskPhrase})${origin}${engineNote}`
      : input.pinnedByOwner
        ? `Auto (${modeLabel}) used your preferred ${input.modelLabel} for ${taskPhrase}${origin}${engineNote}`
        : `Auto (${modeLabel}) picked ${input.modelLabel} for ${taskPhrase}${origin}${engineNote}`;
  const notes: string[] = [];
  if (
    input.evidenceSamples !== undefined &&
    input.evidenceSamples >= 2 &&
    input.evidenceReliabilityPct !== undefined
  ) {
    notes.push(
      `${input.evidenceSamples} same-task outcomes at ${input.evidenceReliabilityPct}% success`,
    );
  }
  if (input.reusedLoadedLocalModel) {
    notes.push("reused already-loaded local model");
  }
  if (input.avoidedQuotaPressure) {
    notes.push("avoided quota-pressured provider");
  }
  if (input.skippedCooledDown) {
    notes.push("skipped recently failed route");
  }
  return notes.length > 0 ? `${base}; ${notes.join("; ")}` : base;
}

export type AutoRouteOverrideKindV1 =
  | "campaign_pin"
  | "conversation_stickiness"
  | "cooldown_fallback"
  | "data_classification_policy"
  | "lane_routing"
  | "local_exploration"
  | "local_only_policy"
  | "owner_pin";

export interface AutoRouteOverrideV1 {
  readonly from?: RouteCandidateV1;
  readonly kind: AutoRouteOverrideKindV1;
  readonly reason: string;
  readonly to: RouteCandidateV1;
}

export interface AutoRouteDecisionEvidenceV1 {
  readonly avgLatencyMs?: number;
  readonly costPerVerifiedCompletionUsd?: number;
  readonly isChampion: boolean;
  readonly priorWeight: number;
  readonly reliabilityPct?: number;
  readonly sampleCount: number;
  readonly toolReliabilityPct?: number;
}

export interface AutoRouteDecisionV1 {
  readonly eligibleCandidates?: readonly RouteDecisionCandidateV1[];
  readonly engineId: string;
  readonly evidence?: AutoRouteDecisionEvidenceV1;
  readonly exclusions?: readonly RouteDecisionExclusionV1[];
  readonly fallbackReason?: string;
  readonly mode: AutoRoutingModeV1;
  readonly outcome?: RouteDecisionOutcomeV1;
  readonly overrides: readonly AutoRouteOverrideV1[];
  readonly preset: RoutingPresetV1;
  readonly reason: string;
  readonly selected?: RouteCandidateV1;
  readonly taskKind: TaskKindV1;
}

/**
 * Builds a structured, inspectable decision record explaining the winning route,
 * eligible candidates, exclusions with exact reason, fallback reason, verified
 * scorecard evidence, outcome fields, and any pin, lane, or fallback overrides.
 */
export function buildAutoRouteDecision(params: {
  readonly candidates: readonly AvailableModelV1[];
  readonly champion?: RouteCandidateV1;
  readonly engineId?: string;
  readonly exclusions?: readonly RouteDecisionExclusionV1[];
  readonly fallbackReason?: string;
  readonly locked?: boolean;
  readonly mode: AutoRoutingModeV1;
  readonly outcome?: RouteDecisionOutcomeV1;
  readonly overrides?: readonly AutoRouteOverrideV1[];
  readonly pinned?: RouteCandidateV1;
  readonly preset: RoutingPresetV1;
  readonly scorecard?: OrderCandidatesOptionsV1["scorecard"];
  readonly taskKind: TaskKindV1;
}): AutoRouteDecisionV1 {
  const engineId = normalizeLookupEngineId(params.engineId);
  const top = params.candidates[0];
  const overrides = params.overrides ?? [];
  const selected: RouteCandidateV1 | undefined = top
    ? { model: top.model, providerId: top.providerId }
    : undefined;
  const eligibleCandidates: RouteDecisionCandidateV1[] = params.candidates.map(
    (candidate) => {
      const m = lookupScorecardMetrics(candidate, params.scorecard, engineId);
      const rawR = m?.reliabilityPct ?? m?.successRate;
      const reliabilityPct =
        typeof rawR === "number" && Number.isFinite(rawR)
          ? rawR >= 0 && rawR <= 1 && m?.reliabilityPct === undefined
            ? rawR * 100
            : rawR
          : undefined;
      return {
        ...(m?.avgLatencyMs !== undefined && Number.isFinite(m.avgLatencyMs)
          ? { avgLatencyMs: m.avgLatencyMs }
          : {}),
        evidenceTier: (m?.sampleCount ?? m?.requests ?? 0) >= 2 ? 2 : 1,
        model: candidate.model,
        providerId: candidate.providerId,
        ...(reliabilityPct !== undefined ? { reliabilityPct } : {}),
        routeId: opaqueRouteId(candidate),
        ...(m?.costPerVerifiedCompletionUsd !== undefined &&
        Number.isFinite(m.costPerVerifiedCompletionUsd)
          ? { verifiedCostUsd: m.costPerVerifiedCompletionUsd }
          : {}),
      };
    },
  );
  const fallbackOverride = overrides.find(
    (entry) => entry.kind === "cooldown_fallback",
  );
  const fallbackReason = params.fallbackReason ?? fallbackOverride?.reason;

  let evidence: AutoRouteDecisionEvidenceV1 | undefined;
  if (top) {
    const metrics = lookupScorecardMetrics(top, params.scorecard, engineId);
    const sampleCount = metrics?.sampleCount ?? metrics?.requests ?? 0;
    const rawRel = metrics?.reliabilityPct ?? metrics?.successRate;
    const reliabilityPct =
      rawRel !== undefined && Number.isFinite(rawRel)
        ? rawRel >= 0 && rawRel <= 1 && metrics?.reliabilityPct === undefined
          ? Math.round(rawRel * 100)
          : Math.round(rawRel)
        : undefined;
    const isChampion = Boolean(
      params.champion &&
      params.champion.providerId === top.providerId &&
      params.champion.model === top.model,
    );
    evidence = {
      ...(metrics?.avgLatencyMs !== undefined &&
      Number.isFinite(metrics.avgLatencyMs)
        ? { avgLatencyMs: metrics.avgLatencyMs }
        : {}),
      ...(metrics?.costPerVerifiedCompletionUsd !== undefined &&
      Number.isFinite(metrics.costPerVerifiedCompletionUsd)
        ? {
            costPerVerifiedCompletionUsd: metrics.costPerVerifiedCompletionUsd,
          }
        : {}),
      isChampion,
      priorWeight: namePriorWeight(sampleCount),
      ...(reliabilityPct !== undefined ? { reliabilityPct } : {}),
      sampleCount,
      ...(metrics?.toolReliabilityPct !== undefined &&
      Number.isFinite(metrics.toolReliabilityPct)
        ? { toolReliabilityPct: Math.round(metrics.toolReliabilityPct) }
        : {}),
    };
  }

  let reason: string;
  if (!selected) {
    reason = params.locked
      ? `Locked model unavailable for ${TASK_KIND_REASON_PHRASES[params.taskKind]}.`
      : `No eligible model available for ${TASK_KIND_REASON_PHRASES[params.taskKind]}.`;
  } else if (
    params.locked &&
    params.pinned &&
    params.pinned.providerId === selected.providerId &&
    params.pinned.model === selected.model
  ) {
    reason = `Locked by owner pin for ${TASK_KIND_REASON_PHRASES[params.taskKind]}.`;
  } else if (evidence && evidence.sampleCount >= 2) {
    const parts: string[] = [`${evidence.sampleCount} samples`];
    if (evidence.reliabilityPct !== undefined) {
      parts.push(`${evidence.reliabilityPct}% reliability`);
    }
    if (evidence.avgLatencyMs !== undefined && evidence.avgLatencyMs > 0) {
      parts.push(`${(evidence.avgLatencyMs / 1000).toFixed(1)}s avg`);
    }
    if (evidence.costPerVerifiedCompletionUsd !== undefined) {
      parts.push(
        `$${evidence.costPerVerifiedCompletionUsd.toFixed(2)}/verified`,
      );
    }
    reason = `Selected by verified evidence for ${TASK_KIND_REASON_PHRASES[params.taskKind]} (${parts.join(", ")}).`;
  } else {
    reason = `Selected by cold-start estimate for ${TASK_KIND_REASON_PHRASES[params.taskKind]} (awaiting verified evidence).`;
  }

  return {
    eligibleCandidates,
    engineId,
    ...(evidence ? { evidence } : {}),
    exclusions: params.exclusions ?? [],
    ...(fallbackReason ? { fallbackReason } : {}),
    mode: params.mode,
    outcome: params.outcome ?? { status: "pending" },
    overrides,
    preset: params.preset,
    reason,
    ...(selected ? { selected } : {}),
    taskKind: params.taskKind,
  };
}

/** A stored route table, keeping only well-formed entries. */
export function parseRouteTable(value: unknown): RouteTableV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const table: Partial<Record<TaskKindV1, RouteCandidateV1>> = {};
  for (const kind of TASK_KINDS) {
    const entry = (value as Record<string, unknown>)[kind];
    if (!entry || typeof entry !== "object") continue;
    const { locked, model, providerId } = entry as Record<string, unknown>;
    if (
      typeof model === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/u.test(model) &&
      typeof providerId === "string" &&
      /^[a-z][a-z0-9_-]{0,39}$/u.test(providerId)
    )
      table[kind] = {
        model,
        providerId,
        ...(locked === true ? { locked } : {}),
      };
  }
  return table;
}

const VALID_ROUTE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/u;
const VALID_ROUTE_PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/u;
const VALID_CAMPAIGN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;

/**
 * Pins an active multi-step campaign to its starting route so mid-run
 * champion promotions or rollbacks cannot shift the model underneath it.
 * Existing pins are preserved unless `overwrite: true` is passed.
 */
export function pinCampaignRoute(
  routes: CampaignPinnedRoutesV1,
  campaignId: string,
  candidate: RouteCandidateV1,
  options?: {
    readonly engineId?: string;
    readonly overwrite?: boolean;
    readonly pinnedAt?: string;
    readonly taskKind?: TaskKindV1;
  },
): CampaignPinnedRoutesV1 {
  const normalizedCampaignId = campaignId.trim();
  if (!VALID_CAMPAIGN_ID_PATTERN.test(normalizedCampaignId)) {
    throw new TypeError("Campaign identifier is invalid.");
  }
  if (
    !VALID_ROUTE_PROVIDER_PATTERN.test(candidate.providerId) ||
    !VALID_ROUTE_MODEL_PATTERN.test(candidate.model)
  ) {
    throw new TypeError("Campaign pinned route candidate is invalid.");
  }
  if (routes[normalizedCampaignId] && options?.overwrite !== true) {
    return routes;
  }
  const pinnedAt = options?.pinnedAt ?? new Date().toISOString();
  return {
    ...routes,
    [normalizedCampaignId]: {
      campaignId: normalizedCampaignId,
      ...(options?.engineId !== undefined
        ? { engineId: normalizeLookupEngineId(options.engineId) }
        : {}),
      ...(candidate.locked === true ? { locked: true } : {}),
      model: candidate.model,
      pinnedAt,
      providerId: candidate.providerId,
      ...(options?.taskKind !== undefined
        ? { taskKind: options.taskKind }
        : {}),
    },
  };
}

export function unpinCampaignRoute(
  routes: CampaignPinnedRoutesV1,
  campaignId: string,
): CampaignPinnedRoutesV1 {
  const normalizedCampaignId = campaignId.trim();
  if (!normalizedCampaignId || !(normalizedCampaignId in routes)) {
    return routes;
  }
  const next: Record<string, CampaignPinnedRouteEntryV1> = { ...routes };
  delete next[normalizedCampaignId];
  return next;
}

export function resolveCampaignPinnedRoute(
  routes: CampaignPinnedRoutesInputV1 | undefined,
  campaignId: string | undefined,
  options?: {
    readonly engineId?: string;
    readonly taskKind?: TaskKindV1;
  },
): (RouteCandidateV1 & { readonly campaignId?: string }) | undefined {
  if (!routes || !campaignId) return undefined;
  const normalizedCampaignId = campaignId.trim();
  if (!normalizedCampaignId) return undefined;
  const entry =
    routes instanceof Map
      ? routes.get(normalizedCampaignId)
      : (
          routes as Readonly<
            Record<string, CampaignPinnedRouteEntryV1 | RouteCandidateV1>
          >
        )[normalizedCampaignId];
  if (!entry) return undefined;
  if ("taskKind" in entry && entry.taskKind && options?.taskKind) {
    if (entry.taskKind !== options.taskKind) return undefined;
  }
  if ("engineId" in entry && entry.engineId && options?.engineId) {
    if (
      normalizeLookupEngineId(entry.engineId) !==
      normalizeLookupEngineId(options.engineId)
    ) {
      return undefined;
    }
  }
  return {
    campaignId: normalizedCampaignId,
    ...(entry.locked === true ? { locked: true } : {}),
    model: entry.model,
    providerId: entry.providerId,
  };
}

export function parseCampaignPinnedRoutes(
  value: unknown,
): CampaignPinnedRoutesV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, CampaignPinnedRouteEntryV1> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!VALID_CAMPAIGN_ID_PATTERN.test(key)) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const model = rec["model"];
    const providerId = rec["providerId"];
    const pinnedAt = rec["pinnedAt"];
    if (
      typeof model !== "string" ||
      !VALID_ROUTE_MODEL_PATTERN.test(model) ||
      typeof providerId !== "string" ||
      !VALID_ROUTE_PROVIDER_PATTERN.test(providerId)
    ) {
      continue;
    }
    const taskKind =
      typeof rec["taskKind"] === "string" &&
      (TASK_KINDS as readonly string[]).includes(rec["taskKind"])
        ? (rec["taskKind"] as TaskKindV1)
        : undefined;
    const engineId =
      typeof rec["engineId"] === "string" && rec["engineId"].trim().length > 0
        ? normalizeLookupEngineId(rec["engineId"])
        : undefined;
    result[key] = {
      campaignId: key,
      ...(engineId ? { engineId } : {}),
      ...(rec["locked"] === true ? { locked: true } : {}),
      model,
      pinnedAt:
        typeof pinnedAt === "string" && Number.isFinite(Date.parse(pinnedAt))
          ? pinnedAt
          : new Date(0).toISOString(),
      providerId,
      ...(taskKind ? { taskKind } : {}),
    };
  }
  return result;
}
