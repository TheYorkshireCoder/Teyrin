/**
 * Authoritative Hybrid Task Router (Stage 0 -> Stage 1 -> Stage 2).
 *
 * Pure Node/TypeScript module (zero Electron imports) that resolves Auto mode
 * into a concrete execution mode, collaboration topology, domain, and pinned
 * read-only security ceiling without ever leaking private/restricted data or
 * throwing on classifier timeouts/failures.
 */
import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import {
  EDIT_REQUEST,
  EXPLICIT_REVIEW_FOLLOWUP_ACTION,
  MULTI_STEP_EDIT,
  NO_EDIT_REQUEST,
  OFFICE_REQUEST,
  ORCHESTRATE_REQUEST,
  RESEARCH_MULTI_ANGLE_REQUEST,
  isCodingPlanRequest,
  isMultiArtifactOfficeRequest,
  resolveUnifiedAutoIntentV1,
  stripAutoModeLeadIn,
  type UnifiedAutoIntentDecisionV1,
} from "./chat-auto-mode.js";
import { conversationWantsComputerControl } from "./computer-intent.js";
import { classifyTask, isWebsiteReviewRequest } from "./model-routes.js";
import {
  analyzeConversationTurnIntent,
  requestsBrowserInspection,
  type ToolProfileRecentMessageV1,
} from "./tool-profiles.js";

export const TASK_ROUTE_V1_VERSION = "task-route-v1" as const;

export type TaskRouteTopologyV1 =
  "direct" | "specialist" | "planned_sequential" | "parallel_team";

export type TaskRouteDomainV1 =
  "general" | "coding" | "research" | "documents" | "browser" | "automation";

export type TaskRouteStageV1 =
  "user_override" | "deterministic" | "local_context" | "background_classifier";

export type TaskRouteModeV1 = "ask" | "plan" | "build" | "orchestrate";
export type TaskRoutePrivacyModeV1 = "standard" | "incognito" | "vault";
export type TaskRouteWalletHintV1 = "local" | "subscription" | "api";

export interface TaskRouteDecisionV1 {
  readonly version: typeof TASK_ROUTE_V1_VERSION;
  readonly resolvedMode: TaskRouteModeV1;
  readonly topology: TaskRouteTopologyV1;
  readonly domain: TaskRouteDomainV1;
  readonly stage: TaskRouteStageV1;
  readonly confidence: number;
  readonly readOnlyCeiling: boolean;
  readonly decomposabilityScore: number;
  readonly reason: string;
  readonly needsClarification?: boolean;
  readonly intentDecision?: UnifiedAutoIntentDecisionV1;
  readonly walletHint?: TaskRouteWalletHintV1;
}

export interface TaskRouteInputV1 {
  readonly prompt: string;
  readonly requestedMode?: "auto" | TaskRouteModeV1;
  readonly dataClassification?: DataClassification;
  readonly privacyMode?: TaskRoutePrivacyModeV1;
  readonly readOnlyReviewTurn?: boolean;
  readonly scheduledReadOnly?: boolean;
  readonly recentMessages?: readonly ToolProfileRecentMessageV1[];
  readonly previousTurnSummary?: string;
  readonly codingSessionActive?: boolean;
  readonly attachmentCount?: number;
  readonly attachmentExtensions?: readonly string[];
  readonly hasProjectFolder?: boolean;
  readonly isGitRepo?: boolean;
  readonly parallelExecutionAllowed?: boolean;
  readonly allowNonGitOrchestration?: boolean;
  readonly walletHint?: TaskRouteWalletHintV1;
}

/**
 * Minimised trusted metadata passed to Stage 2 background classifier.
 * Never includes raw attachment contents or untrusted tool stdout.
 */
export interface TaskRouteClassifierInputV1 {
  readonly promptSummary: string;
  readonly domainHint: TaskRouteDomainV1;
  readonly stage1Mode: TaskRouteModeV1;
  readonly stage1Topology: TaskRouteTopologyV1;
  readonly decomposabilityScore: number;
  readonly readOnlyCeiling: boolean;
  readonly hasProjectFolder: boolean;
  readonly isGitRepo: boolean;
  readonly codingSessionActive: boolean;
  readonly attachmentCount: number;
  readonly attachmentExtensions: readonly string[];
  readonly recentTurnCount: number;
}

export interface TaskRouteClassifierOutputV1 {
  readonly resolvedMode: TaskRouteModeV1;
  readonly topology: TaskRouteTopologyV1;
  readonly domain: TaskRouteDomainV1;
  readonly confidence?: number;
  readonly decomposabilityScore?: number;
  readonly reason?: string;
}

export interface TaskRouteDepsV1 {
  readonly confidentialCloudAllowed?: boolean;
  readonly classifyInBackground?: (
    metadata: TaskRouteClassifierInputV1,
    signal?: AbortSignal,
  ) => Promise<TaskRouteClassifierOutputV1 | string | undefined>;
  readonly classifierTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly walletHint?: TaskRouteWalletHintV1;
}

const DEFAULT_CLASSIFIER_TIMEOUT_MS = 2_500;
const MAX_CLASSIFIER_PROMPT_CHARS = 1_500;

const VALID_MODES: ReadonlySet<TaskRouteModeV1> = new Set([
  "ask",
  "plan",
  "build",
  "orchestrate",
]);
const VALID_TOPOLOGIES: ReadonlySet<TaskRouteTopologyV1> = new Set([
  "direct",
  "specialist",
  "planned_sequential",
  "parallel_team",
]);
const VALID_DOMAINS: ReadonlySet<TaskRouteDomainV1> = new Set([
  "general",
  "coding",
  "research",
  "documents",
  "browser",
  "automation",
]);

const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".cs",
  ".cpp",
  ".c",
  ".h",
  ".swift",
  ".kt",
  ".sql",
  ".sh",
  ".css",
  ".scss",
  ".html",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
]);

const OFFICE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".docx",
  ".doc",
  ".xlsx",
  ".xls",
  ".csv",
  ".pptx",
  ".ppt",
  ".pdf",
  ".rtf",
]);

const BROWSER_UI_AUTOMATION_RE =
  /\b(?:playwright|puppeteer|selenium|browser\.(?:open|read_page|click|type|submit)|fill\s+(?:in|out)\s+(?:the\s+)?form|click\s+(?:the|on)|log\s*in\s+to\s+(?:the\s+)?(?:site|portal|website|app)|navigate\s+to\s+https?:\/\/|localhost:\d+|127\.0\.0\.1:\d+|use\s+the\s+browser)\b/iu;
const AUTOMATION_SCHEDULE_RE =
  /\b(?:every\s+(?:day|morning|evening|night|week|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hour|\d+\s*(?:minutes?|hours?|days?))|cron\b|schedule\s+(?:a|an|this)?\s*(?:task|job|automation|reminder|briefing)|recurring\s+(?:task|job|check|report)|background\s+(?:monitor|watch|job)|proactive\s+heartbeat)\b/iu;
const RESEARCH_INTENT_RE =
  /\b(?:deep\s+(?:dive|research)|multi[- ]source|multi[- ]angle|comparative\s+(?:analysis|research|study)|literature\s+review|market\s+(?:research|analysis|landscape)|competitor\s+(?:analysis|research)|fact[- ]check|web\s+search|research\b[^.!?\n]{0,80}\b(?:and|across|compare|sources?|citations?|report)|compare\b[^.!?\n]{0,80}\b(?:vs\.?|versus|across|and)\b)\b/iu;
const DOCUMENT_DOMAIN_RE =
  /\b(?:memo|proposal|whitepaper|handbook|report|document|manuscript|essay|article|letter|brief|fact\s+sheet)\b/iu;
const STRONG_CODE_CONTEXT_RE =
  /\b(?:codebase|repo(?:sitory)?|packages\/|apps\/|src\/|typescript|javascript|python|rust|golang|electron|vitest|playwright|typecheck|eslint|unit\s+tests?|stack\s+trace|git\s+(?:diff|commit|branch|merge|worktree)|pull\s+request)\b|```|\b(?!(?:node|next|vue|nuxt|react|three|chart|express|nest)\.js\b)[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|swift|json)\b/iu;
const TRIVIAL_OR_EVERYDAY_RE =
  /^(?:hi|hello|hey|thanks?|thank you|ok(?:ay)?|cheers|yo|good (?:morning|afternoon|evening))[\s.!]*$|\b(?:weather|forecast|temperature|rain|trains?|flights?|restaurant|recipe|dinner|lunch|weekend|holiday)\b/iu;
const SINGLE_FILE_FIX_RE =
  /\b(?:this|that|one|single)\s+file\b|\bline\s+\d+\b|\b(?:typo|rename\s+this\s+(?:variable|function)|quick\s+fix|small\s+fix)\b/iu;
const LINEAR_NARRATIVE_RE =
  /\b(?:rewrite|polish|proofread|shorten|tighten|reword|change\s+the\s+tone|fix\s+grammar)\b/iu;
const MULTI_MODULE_CODING_RE =
  /\b(?:across\s+(?:all\s+|the\s+|multiple\s+)?(?:modules|services|packages|apps|layers)|end[- ]to[- ]end|full[- ]stack|frontend\s+and\s+backend|backend\s+and\s+frontend|api\s+and\s+(?:ui|tests|client)|(?:database|schema|data)\s+migration|durable\s+(?:queue|job|storage)|race\s+condition|deadlock|refactor\s+the\s+(?:entire|whole)\s+(?:codebase|architecture|system))\b/iu;
const AMBIGUOUS_COMPLEXITY_RE =
  /\b(?:and\s+(?:then\s+)?also|plus\b|multiple\b|several\b|comprehensive|something\s+solid|sort\s+out|investigate\s+why|figure\s+out|make\s+sure\s+everything)\b/iu;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, Number(value.toFixed(3))));
}

function normalizeExtensions(
  extensions?: readonly string[],
): readonly string[] {
  if (!Array.isArray(extensions)) return [];
  const normalized: string[] = [];
  for (const ext of extensions) {
    if (typeof ext !== "string") continue;
    const trimmed = ext.trim().toLowerCase();
    if (!trimmed) continue;
    normalized.push(trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
    if (normalized.length >= 16) break;
  }
  return normalized;
}

function hasAnyExtension(
  extensions: readonly string[],
  target: ReadonlySet<string>,
): boolean {
  return extensions.some((ext) => target.has(ext));
}

function countDistinctCodePaths(prompt: string): number {
  const matches = prompt.match(
    /\b(?:apps|packages|src)\/[\w./-]+|[\w.-]+\.(?:ts|tsx|js|jsx|py|rs|go)\b/giu,
  );
  return matches ? new Set(matches.map((m) => m.toLowerCase())).size : 0;
}

function countResearchAngles(prompt: string): number {
  const questionMarks = (prompt.match(/\?/gu) ?? []).length;
  const listItems = (prompt.match(/(?:^|\n)\s*(?:[-*]|\d+\.)\s+/gu) ?? [])
    .length;
  const commas = (prompt.match(/,/gu) ?? []).length;
  return questionMarks + listItems + (commas >= 2 ? 2 : 0);
}

const XML_CODE_CONFIG_RE =
  /\bxml\s+(?:config(?:uration)?|manifest|pom|build|project|csproj|plist|layout|androidmanifest|settings|schema)\b|\b(?:pom|web|config|settings|androidmanifest)\.xml\b|\.(?:csproj|vcxproj|plist|xsd)\b/iu;
const XML_WORK_DELIVERABLE_RE =
  /\b(?:export|create|generate|produce|build|draft|prepare|make)\b[^.!?\n]{0,45}\bxml\b|\bxml\s+(?:invoice|summary|report|brief|feed|statement|ledger|export|deliverable|order|receipt|catalog(?:ue)?|document)\b/iu;

function inferDomain(params: {
  readonly prompt: string;
  readonly recentMessages?: readonly ToolProfileRecentMessageV1[];
  readonly codingSessionActive: boolean;
  readonly extensions: readonly string[];
  readonly hasProjectFolder: boolean;
}): TaskRouteDomainV1 {
  const {
    prompt,
    recentMessages,
    codingSessionActive,
    extensions,
    hasProjectFolder,
  } = params;
  const turnIntent = analyzeConversationTurnIntent({
    codingSessionActive,
    prompt,
    ...(recentMessages ? { recentMessages } : {}),
  });
  const taskKind = classifyTask(
    prompt,
    { minContextTokens: 0, vision: false },
    { hasActiveCodeWorkspace: hasProjectFolder || codingSessionActive },
  );
  const isXmlCodeConfig = XML_CODE_CONFIG_RE.test(prompt);
  const isXmlWorkDeliverable =
    XML_WORK_DELIVERABLE_RE.test(prompt) && !isXmlCodeConfig;
  const strongCode =
    STRONG_CODE_CONTEXT_RE.test(prompt) ||
    hasAnyExtension(extensions, CODE_EXTENSIONS) ||
    isXmlCodeConfig;
  const everydayOrTrivial =
    TRIVIAL_OR_EVERYDAY_RE.test(prompt.trim()) && !strongCode;

  const hasOfficeArtifactSignal =
    isMultiArtifactOfficeRequest(prompt) ||
    OFFICE_REQUEST.test(prompt) ||
    isXmlWorkDeliverable ||
    hasAnyExtension(extensions, OFFICE_EXTENSIONS);
  const hasCodeAttachment = hasAnyExtension(extensions, CODE_EXTENSIONS);
  const hasRepoCommandOrFileCue =
    /\.(?:md|ts|tsx|js|jsx|json|html|css|py|sh|yml|yaml|toml|mjs)\b|\b(?:pnpm|npm|vitest|playwright|typecheck|eslint|worktree|patch|diffs?)\b/iu.test(
      prompt,
    );
  const hasDedicatedDocumentNoun =
    /\b(?:memo|proposal|whitepaper|handbook|report|manuscript|essay|article|letter|fact\s+sheet)\b/iu.test(
      prompt,
    );
  const normalizedPromptText = stripAutoModeLeadIn(prompt);
  const hasActionEditVerb =
    EDIT_REQUEST.test(normalizedPromptText) ||
    EXPLICIT_REVIEW_FOLLOWUP_ACTION.test(normalizedPromptText) ||
    ORCHESTRATE_REQUEST.test(normalizedPromptText);
  const hasExplicitCodingEditSignal =
    turnIntent.hasCodingIntent ||
    strongCode ||
    (hasProjectFolder &&
      !hasOfficeArtifactSignal &&
      (hasActionEditVerb || hasRepoCommandOrFileCue) &&
      (!hasDedicatedDocumentNoun || strongCode || hasActionEditVerb));

  if (
    (requestsBrowserInspection(prompt) ||
      conversationWantsComputerControl(prompt, recentMessages) ||
      BROWSER_UI_AUTOMATION_RE.test(prompt)) &&
    !(hasProjectFolder && hasExplicitCodingEditSignal) &&
    !(codingSessionActive && hasActionEditVerb && !hasOfficeArtifactSignal)
  ) {
    return "browser";
  }

  if (AUTOMATION_SCHEDULE_RE.test(prompt)) {
    return "automation";
  }

  const hasExplicitDocumentCreation =
    hasOfficeArtifactSignal ||
    isXmlWorkDeliverable ||
    /\b(?:create|write|draft|generate|make|build|prepare|produce)\b[^.!?\n]{0,45}\b(?:memo|proposal|whitepaper|handbook|report|document|manuscript|essay|article|letter|brief|fact\s+sheet|word\s+doc|docx|pdf|spreadsheet|presentation|deck)\b/iu.test(
      prompt,
    );
  if (!hasProjectFolder && !hasCodeAttachment) {
    if (hasExplicitDocumentCreation) {
      return "documents";
    }
    if (
      (RESEARCH_MULTI_ANGLE_REQUEST.test(prompt) ||
        RESEARCH_INTENT_RE.test(prompt) ||
        isWebsiteReviewRequest(prompt)) &&
      !EDIT_REQUEST.test(normalizedPromptText)
    ) {
      return "research";
    }
  }

  if (
    (turnIntent.hasDocumentIntent ||
      turnIntent.hasFileWriteIntent ||
      hasOfficeArtifactSignal ||
      DOCUMENT_DOMAIN_RE.test(prompt)) &&
    !hasExplicitCodingEditSignal
  ) {
    return "documents";
  }

  if (
    (RESEARCH_MULTI_ANGLE_REQUEST.test(prompt) ||
      RESEARCH_INTENT_RE.test(prompt) ||
      isWebsiteReviewRequest(prompt)) &&
    !turnIntent.hasCodingIntent &&
    !strongCode &&
    !hasExplicitCodingEditSignal
  ) {
    return "research";
  }

  if (
    !everydayOrTrivial &&
    (turnIntent.hasCodingIntent ||
      strongCode ||
      taskKind === "coding" ||
      hasExplicitCodingEditSignal ||
      (codingSessionActive && !turnIntent.hasConnectorIntent))
  ) {
    return "coding";
  }

  return "general";
}

function computeDecomposabilityScore(params: {
  readonly prompt: string;
  readonly domain: TaskRouteDomainV1;
  readonly attachmentCount: number;
  readonly normalizedPrompt: string;
}): number {
  const { prompt, domain, attachmentCount, normalizedPrompt } = params;

  // Google/MIT empirical law: sequential/coupled domains must never fan out.
  if (domain === "browser") {
    return 0.18;
  }
  if (domain === "automation") {
    return 0.22;
  }

  let score = 0.15;

  if (domain === "coding") {
    const distinctPaths = countDistinctCodePaths(prompt);
    const hasMultiModule =
      ORCHESTRATE_REQUEST.test(normalizedPrompt) ||
      MULTI_STEP_EDIT.test(prompt) ||
      MULTI_MODULE_CODING_RE.test(prompt) ||
      distinctPaths >= 3;

    if (SINGLE_FILE_FIX_RE.test(prompt) && !hasMultiModule) {
      return 0.22;
    }
    if (hasMultiModule) {
      score = 0.84;
    } else if (
      (EDIT_REQUEST.test(normalizedPrompt) ||
        EXPLICIT_REVIEW_FOLLOWUP_ACTION.test(normalizedPrompt)) &&
      AMBIGUOUS_COMPLEXITY_RE.test(prompt)
    ) {
      score = 0.56;
    } else if (
      EDIT_REQUEST.test(normalizedPrompt) ||
      EXPLICIT_REVIEW_FOLLOWUP_ACTION.test(normalizedPrompt) ||
      distinctPaths >= 1
    ) {
      score = 0.3;
    } else if (prompt.length > 220 && AMBIGUOUS_COMPLEXITY_RE.test(prompt)) {
      score = 0.52;
    }
    return clamp01(score);
  }

  if (domain === "research") {
    const angles = countResearchAngles(prompt);
    if (
      RESEARCH_MULTI_ANGLE_REQUEST.test(prompt) ||
      (RESEARCH_INTENT_RE.test(prompt) && (angles >= 3 || prompt.length >= 160))
    ) {
      score = 0.85;
    } else if (RESEARCH_INTENT_RE.test(prompt) || angles >= 2) {
      score = 0.58;
    } else {
      score = 0.24;
    }
    if (attachmentCount >= 3) score = Math.max(score, 0.72);
    return clamp01(score);
  }

  if (domain === "documents") {
    if (isMultiArtifactOfficeRequest(prompt)) {
      score = 0.86;
    } else if (LINEAR_NARRATIVE_RE.test(prompt)) {
      return 0.2;
    } else if (AMBIGUOUS_COMPLEXITY_RE.test(prompt) || attachmentCount >= 3) {
      score = 0.58;
    } else {
      score = 0.28;
    }
    return clamp01(score);
  }

  // general domain
  if (LINEAR_NARRATIVE_RE.test(prompt)) {
    return 0.16;
  }
  if (prompt.length > 200 && AMBIGUOUS_COMPLEXITY_RE.test(prompt)) {
    return 0.52;
  }
  return 0.12;
}

function defaultTopologyForMode(mode: TaskRouteModeV1): TaskRouteTopologyV1 {
  switch (mode) {
    case "ask":
      return "direct";
    case "plan":
      return "planned_sequential";
    case "build":
      return "specialist";
    case "orchestrate":
      return "parallel_team";
  }
}

function parseClassifierOutput(
  raw: unknown,
): TaskRouteClassifierOutputV1 | undefined {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      obj = JSON.parse(trimmed) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return undefined;
  }
  const record = obj as Record<string, unknown>;
  if (
    typeof record.resolvedMode !== "string" ||
    !VALID_MODES.has(record.resolvedMode as TaskRouteModeV1)
  ) {
    return undefined;
  }
  if (
    typeof record.topology !== "string" ||
    !VALID_TOPOLOGIES.has(record.topology as TaskRouteTopologyV1)
  ) {
    return undefined;
  }
  if (
    typeof record.domain !== "string" ||
    !VALID_DOMAINS.has(record.domain as TaskRouteDomainV1)
  ) {
    return undefined;
  }
  if (
    record.confidence !== undefined &&
    (typeof record.confidence !== "number" ||
      !Number.isFinite(record.confidence) ||
      record.confidence < 0 ||
      record.confidence > 1)
  ) {
    return undefined;
  }
  if (
    record.decomposabilityScore !== undefined &&
    (typeof record.decomposabilityScore !== "number" ||
      !Number.isFinite(record.decomposabilityScore) ||
      record.decomposabilityScore < 0 ||
      record.decomposabilityScore > 1)
  ) {
    return undefined;
  }
  if (record.reason !== undefined && typeof record.reason !== "string") {
    return undefined;
  }
  return {
    ...(record.confidence !== undefined
      ? { confidence: record.confidence }
      : {}),
    ...(record.decomposabilityScore !== undefined
      ? { decomposabilityScore: record.decomposabilityScore }
      : {}),
    domain: record.domain as TaskRouteDomainV1,
    ...(typeof record.reason === "string" && record.reason.trim().length > 0
      ? { reason: record.reason.trim() }
      : {}),
    resolvedMode: record.resolvedMode as TaskRouteModeV1,
    topology: record.topology as TaskRouteTopologyV1,
  };
}

function enforceDecisionInvariants(params: {
  readonly candidate: {
    readonly resolvedMode: TaskRouteModeV1;
    readonly topology: TaskRouteTopologyV1;
    readonly domain: TaskRouteDomainV1;
    readonly confidence: number;
    readonly decomposabilityScore: number;
    readonly reason: string;
  };
  readonly readOnlyCeiling: boolean;
  readonly isPrivate: boolean;
  readonly hasProjectFolder: boolean;
  readonly isGitRepo: boolean;
  readonly parallelExecutionAllowed: boolean;
  readonly allowNonGitOrchestration: boolean;
  readonly stage: TaskRouteStageV1;
  readonly walletHint?: TaskRouteWalletHintV1;
}): TaskRouteDecisionV1 {
  const { domain, confidence, decomposabilityScore } = params.candidate;
  let { resolvedMode, topology, reason } = params.candidate;

  // Never fan out sequential/coupled domains into parallel_team (Google/MIT law).
  if (domain === "browser" || domain === "automation") {
    if (topology === "parallel_team") {
      topology = "specialist";
    }
    if (resolvedMode === "orchestrate") {
      resolvedMode = "ask";
    }
  }

  // S01: never allow orchestrate in incognito or private vault.
  if (params.isPrivate && resolvedMode === "orchestrate") {
    resolvedMode = "ask";
    topology = "direct";
    reason =
      "Incognito and private vault conversations cannot use multi-agent orchestration; switched to direct private chat (S01).";
  }

  // Read-only ceiling is monotonic: Stage 1 / Stage 2 can never promote to build/edit.
  if (params.readOnlyCeiling) {
    if (resolvedMode === "build") {
      resolvedMode = "ask";
      topology = topology === "parallel_team" ? "planned_sequential" : "direct";
    }
    if (resolvedMode === "orchestrate") {
      resolvedMode = "ask";
      topology = "direct";
    }
  }

  // Coding build/orchestrate require an attached project folder (and Git repo for coding orchestrate).
  if (!params.hasProjectFolder && resolvedMode === "build") {
    resolvedMode = "ask";
    topology = "direct";
  }
  if (
    domain === "coding" &&
    resolvedMode === "orchestrate" &&
    (!params.hasProjectFolder || !params.isGitRepo)
  ) {
    resolvedMode =
      params.hasProjectFolder && !params.readOnlyCeiling ? "build" : "ask";
    topology = params.hasProjectFolder ? "planned_sequential" : "direct";
  }

  // Non-Git orchestration toggle for research/documents.
  if (
    domain !== "coding" &&
    resolvedMode === "orchestrate" &&
    !params.allowNonGitOrchestration
  ) {
    resolvedMode = "ask";
    topology = "planned_sequential";
  }

  // Parallel execution toggle.
  if (!params.parallelExecutionAllowed) {
    if (topology === "parallel_team") {
      topology = "planned_sequential";
    }
    if (resolvedMode === "orchestrate") {
      resolvedMode =
        domain === "coding" &&
        params.hasProjectFolder &&
        !params.readOnlyCeiling
          ? "build"
          : "ask";
    }
  }

  return {
    confidence: clamp01(confidence),
    decomposabilityScore: clamp01(decomposabilityScore),
    domain,
    readOnlyCeiling: params.readOnlyCeiling,
    reason,
    resolvedMode,
    stage: params.stage,
    topology,
    version: TASK_ROUTE_V1_VERSION,
    ...(params.walletHint ? { walletHint: params.walletHint } : {}),
  };
}

/**
 * Resolves the authoritative task route using the 3-stage hybrid cascade:
 * - Stage 0: Deterministic security, privacy, and read-only policy gate (<2ms)
 * - Stage 1: Context-aware structural & multi-turn scorer (0 LLM calls)
 * - Stage 2: Privacy-gated lightweight background AI classifier (<=2500ms)
 *
 * Guaranteed never to throw; falls back cleanly on any error or timeout.
 */
export async function resolveTaskRouteV1(
  input: TaskRouteInputV1,
  deps?: TaskRouteDepsV1,
): Promise<TaskRouteDecisionV1> {
  try {
    const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
    const normalizedPrompt = stripAutoModeLeadIn(prompt);
    const privacyMode: TaskRoutePrivacyModeV1 =
      input?.privacyMode ?? "standard";
    const isPrivate = privacyMode === "incognito" || privacyMode === "vault";
    const dataClassification: DataClassification =
      input?.dataClassification ?? "internal";
    const hasProjectFolder = input?.hasProjectFolder === true;
    const isGitRepo = input?.isGitRepo === true;
    const parallelExecutionAllowed = input?.parallelExecutionAllowed !== false;
    const allowNonGitOrchestration = input?.allowNonGitOrchestration !== false;
    const extensions = normalizeExtensions(input?.attachmentExtensions);
    const attachmentCount =
      typeof input?.attachmentCount === "number" &&
      Number.isFinite(input.attachmentCount) &&
      input.attachmentCount >= 0
        ? Math.floor(input.attachmentCount)
        : extensions.length;
    const codingSessionActive = input?.codingSessionActive === true;
    const walletHint =
      input?.walletHint ??
      deps?.walletHint ??
      (isPrivate || dataClassification === "restricted" ? "local" : undefined);

    const domain = inferDomain({
      codingSessionActive,
      extensions,
      hasProjectFolder,
      prompt,
      recentMessages: input?.recentMessages,
    });

    const decomposabilityScore = computeDecomposabilityScore({
      attachmentCount,
      domain,
      normalizedPrompt,
      prompt,
    });

    // =========================================================================
    // Stage 0 — Unified Deterministic Intent, Security & Policy Gate
    // =========================================================================
    const unifiedIntent = resolveUnifiedAutoIntentV1({
      allowNonGitOrchestration,
      codingSessionActive,
      ...(input?.requestedMode !== undefined
        ? { explicitMode: input.requestedMode }
        : {}),
      hasProjectFolder,
      isGitRepo,
      isPrivate,
      parallelExecutionAllowed,
      prompt,
      readOnlyReviewTurn: input?.readOnlyReviewTurn === true,
      scheduledReadOnly: input?.scheduledReadOnly === true,
    });

    const baseReadOnlyCeiling =
      unifiedIntent.readOnlyCeiling ||
      input?.readOnlyReviewTurn === true ||
      input?.scheduledReadOnly === true ||
      isCodingPlanRequest(normalizedPrompt, hasProjectFolder) ||
      NO_EDIT_REQUEST.test(normalizedPrompt);

    const requestedMode = input?.requestedMode;
    if (requestedMode !== undefined && requestedMode !== "auto") {
      if (requestedMode === "orchestrate" && isPrivate) {
        return {
          confidence: 1,
          decomposabilityScore,
          domain,
          intentDecision: unifiedIntent,
          needsClarification: false,
          readOnlyCeiling: true,
          reason: unifiedIntent.reason,
          resolvedMode: "ask",
          stage: "deterministic",
          topology: "direct",
          version: TASK_ROUTE_V1_VERSION,
          ...(walletHint ? { walletHint } : {}),
        };
      }
      return {
        confidence: 1,
        decomposabilityScore,
        domain,
        intentDecision: unifiedIntent,
        needsClarification: false,
        readOnlyCeiling: unifiedIntent.readOnlyCeiling,
        reason: unifiedIntent.reason,
        resolvedMode: unifiedIntent.resolvedMode,
        stage: "user_override",
        topology: defaultTopologyForMode(unifiedIntent.resolvedMode),
        version: TASK_ROUTE_V1_VERSION,
        ...(walletHint ? { walletHint } : {}),
      };
    }

    if (unifiedIntent.intent === "plan") {
      return {
        confidence: 0.96,
        decomposabilityScore,
        domain,
        intentDecision: unifiedIntent,
        needsClarification: false,
        readOnlyCeiling: true,
        reason: unifiedIntent.reason,
        resolvedMode: "plan",
        stage: "deterministic",
        topology: "planned_sequential",
        version: TASK_ROUTE_V1_VERSION,
        ...(walletHint ? { walletHint } : {}),
      };
    }

    if (unifiedIntent.intent === "ambiguous_clarification") {
      return {
        confidence: 0.95,
        decomposabilityScore: 0.1,
        domain,
        intentDecision: unifiedIntent,
        needsClarification: true,
        readOnlyCeiling: true,
        reason: unifiedIntent.reason,
        resolvedMode: "ask",
        stage: "deterministic",
        topology: "direct",
        version: TASK_ROUTE_V1_VERSION,
        ...(walletHint ? { walletHint } : {}),
      };
    }

    const readOnlyCeiling = baseReadOnlyCeiling;

    // =========================================================================
    // Stage 1 — Context-Aware Structural & Multi-Turn Scorer (0 LLM calls)
    // =========================================================================
    const turnIntent = analyzeConversationTurnIntent({
      codingSessionActive,
      ...(input?.previousTurnSummary !== undefined
        ? { previousTurnSummary: input.previousTurnSummary }
        : {}),
      prompt,
      ...(input?.recentMessages !== undefined
        ? { recentMessages: input.recentMessages }
        : {}),
    });

    let stage1Candidate: {
      resolvedMode: TaskRouteModeV1;
      topology: TaskRouteTopologyV1;
      domain: TaskRouteDomainV1;
      confidence: number;
      decomposabilityScore: number;
      reason: string;
    };

    if (readOnlyCeiling) {
      stage1Candidate = {
        confidence: 0.92,
        decomposabilityScore,
        domain,
        reason:
          domain === "research"
            ? "Read-only lookup keeps execution in a single non-mutating specialist session."
            : "Read-only review or inspection request keeps execution strictly non-mutating.",
        resolvedMode: "ask",
        topology: decomposabilityScore >= 0.45 ? "specialist" : "direct",
      };
    } else if (domain === "browser" || domain === "automation") {
      stage1Candidate = {
        confidence: 0.86,
        decomposabilityScore,
        domain,
        reason:
          domain === "browser"
            ? "Browser and computer interactions are stateful and sequential, routed to a single specialist."
            : "Scheduled automation request routed to a single specialist.",
        resolvedMode: "ask",
        topology: "specialist",
      };
    } else if (domain === "coding") {
      if (!hasProjectFolder) {
        stage1Candidate = {
          confidence: 0.88,
          decomposabilityScore,
          domain,
          reason:
            "No linked project folder is attached, so coding questions stay in direct chat.",
          resolvedMode: "ask",
          topology: "direct",
        };
      } else if (isPrivate) {
        stage1Candidate = {
          confidence: 0.9,
          decomposabilityScore,
          domain,
          reason:
            "Private incognito/vault session keeps coding assistance inside direct private chat (S01).",
          resolvedMode: "ask",
          topology: "direct",
        };
      } else if (
        decomposabilityScore >= 0.8 ||
        ORCHESTRATE_REQUEST.test(normalizedPrompt)
      ) {
        if (isGitRepo && parallelExecutionAllowed) {
          stage1Candidate = {
            confidence: 0.88,
            decomposabilityScore,
            domain,
            reason:
              "Multi-module coding task inside a Git project folder can safely run parallel worktree agents.",
            resolvedMode: "orchestrate",
            topology: "parallel_team",
          };
        } else {
          stage1Candidate = {
            confidence: 0.84,
            decomposabilityScore,
            domain,
            reason: isGitRepo
              ? "Parallel execution is disabled; routing multi-step coding work sequentially."
              : "Linked folder is not a Git repository; routing multi-step coding work sequentially.",
            resolvedMode: "build",
            topology: "planned_sequential",
          };
        }
      } else if (decomposabilityScore >= 0.45) {
        stage1Candidate = {
          confidence: 0.62,
          decomposabilityScore,
          domain,
          reason:
            "Coding task has moderate structural ambiguity between single-agent build and team orchestration.",
          resolvedMode: "build",
          topology: "specialist",
        };
      } else {
        stage1Candidate = {
          confidence: 0.88,
          decomposabilityScore,
          domain,
          reason:
            turnIntent.detectedFollowUpIntent === "coding"
              ? "Follow-up coding request in linked folder routed to specialist builder."
              : "Focused coding task routed to a single specialist builder.",
          resolvedMode: "build",
          topology: "specialist",
        };
      }
    } else if (domain === "research") {
      if (decomposabilityScore >= 0.72) {
        if (
          allowNonGitOrchestration &&
          parallelExecutionAllowed &&
          !isPrivate
        ) {
          stage1Candidate = {
            confidence: 0.86,
            decomposabilityScore,
            domain,
            reason:
              "Multi-angle comparative or deep research benefits from parallel tool-backed research specialists.",
            resolvedMode: "orchestrate",
            topology: "parallel_team",
          };
        } else {
          stage1Candidate = {
            confidence: isPrivate ? 0.9 : 0.84,
            decomposabilityScore,
            domain,
            reason: isPrivate
              ? "Private incognito/vault session keeps research work in direct private chat (S01)."
              : "Multi-angle research routed sequentially because parallel/non-Git orchestration is disabled.",
            resolvedMode: "ask",
            topology: isPrivate ? "direct" : "planned_sequential",
          };
        }
      } else if (decomposabilityScore >= 0.45) {
        stage1Candidate = {
          confidence: 0.62,
          decomposabilityScore,
          domain,
          reason:
            "Single or focused web research query runs cleanly in a single tool-capable Ask session.",
          resolvedMode: "ask",
          topology: isPrivate ? "direct" : "specialist",
        };
      } else {
        stage1Candidate = {
          confidence: isPrivate ? 0.9 : 0.88,
          decomposabilityScore,
          domain,
          reason: isPrivate
            ? "Private incognito/vault session keeps research work in direct private chat (S01)."
            : "Single-question lookup stays fast in a single tool-capable Ask session.",
          resolvedMode: "ask",
          topology: isPrivate ? "direct" : "specialist",
        };
      }
    } else if (domain === "documents") {
      if (decomposabilityScore >= 0.72) {
        if (
          allowNonGitOrchestration &&
          parallelExecutionAllowed &&
          !isPrivate
        ) {
          stage1Candidate = {
            confidence: 0.86,
            decomposabilityScore,
            domain,
            reason:
              "Multi-artifact document pack benefits from parallel specialist workers.",
            resolvedMode: "orchestrate",
            topology: "parallel_team",
          };
        } else {
          stage1Candidate = {
            confidence: isPrivate ? 0.9 : 0.84,
            decomposabilityScore,
            domain,
            reason: isPrivate
              ? `Private incognito/vault session keeps ${domain} work in direct private chat (S01).`
              : `Multi-step ${domain} task routed sequentially because parallel/non-Git orchestration is disabled.`,
            resolvedMode: "ask",
            topology: isPrivate ? "direct" : "planned_sequential",
          };
        }
      } else if (decomposabilityScore >= 0.45) {
        stage1Candidate = {
          confidence: 0.6,
          decomposabilityScore,
          domain,
          reason: `Borderline ${domain} scope between single specialist and parallel team.`,
          resolvedMode: "ask",
          topology: "specialist",
        };
      } else {
        stage1Candidate = {
          confidence: 0.86,
          decomposabilityScore,
          domain,
          reason:
            "Single document or linear edit routed to a single specialist.",
          resolvedMode: "ask",
          topology: "specialist",
        };
      }
    } else if (decomposabilityScore >= 0.45) {
      stage1Candidate = {
        confidence: 0.6,
        decomposabilityScore,
        domain: "general",
        reason:
          "Multi-part general request has moderate structural uncertainty.",
        resolvedMode: "ask",
        topology: "direct",
      };
    } else {
      stage1Candidate = {
        confidence: 0.9,
        decomposabilityScore,
        domain: "general",
        reason: "Straightforward request answered directly in chat.",
        resolvedMode: "ask",
        topology: "direct",
      };
    }

    const stage1DecisionBase = enforceDecisionInvariants({
      allowNonGitOrchestration,
      candidate: stage1Candidate,
      hasProjectFolder,
      isGitRepo,
      isPrivate,
      parallelExecutionAllowed,
      readOnlyCeiling,
      stage: "local_context",
      walletHint,
    });
    // Guarantee preview (resolveUnifiedAutoIntentV1) and dispatch
    // (resolveTaskRouteV1) never disagree on resolvedMode when Stage 0/1
    // determined an explicit intent.
    const stage1AlignedMode: TaskRouteModeV1 =
      unifiedIntent.intent === "read_only_review"
        ? "ask"
        : unifiedIntent.intent === "coding_build" ||
            unifiedIntent.intent === "coding_orchestrate" ||
            unifiedIntent.intent === "multi_artifact_orchestrate" ||
            unifiedIntent.intent === "multi_angle_research_orchestrate"
          ? unifiedIntent.resolvedMode
          : stage1DecisionBase.resolvedMode;
    const stage1Decision: TaskRouteDecisionV1 = {
      ...stage1DecisionBase,
      intentDecision: unifiedIntent,
      needsClarification: unifiedIntent.needsClarification,
      resolvedMode: stage1AlignedMode,
      topology:
        stage1AlignedMode === stage1DecisionBase.resolvedMode
          ? stage1DecisionBase.topology
          : stage1AlignedMode === "build" &&
              stage1DecisionBase.topology === "parallel_team"
            ? "planned_sequential"
            : defaultTopologyForMode(stage1AlignedMode),
    };

    // =========================================================================
    // Stage 2 — Privacy-Gated Lightweight Background AI Classifier
    // =========================================================================
    const classifierEligible =
      stage1Decision.confidence >= 0.4 &&
      stage1Decision.confidence < 0.8 &&
      !isPrivate &&
      dataClassification !== "restricted" &&
      (dataClassification !== "confidential" ||
        deps?.confidentialCloudAllowed === true) &&
      !readOnlyCeiling &&
      typeof deps?.classifyInBackground === "function";

    if (!classifierEligible) {
      return stage1Decision;
    }

    const metadata: TaskRouteClassifierInputV1 = {
      attachmentCount,
      attachmentExtensions: extensions,
      codingSessionActive,
      decomposabilityScore: stage1Decision.decomposabilityScore,
      domainHint: stage1Decision.domain,
      hasProjectFolder,
      isGitRepo,
      promptSummary: prompt.slice(0, MAX_CLASSIFIER_PROMPT_CHARS),
      readOnlyCeiling,
      recentTurnCount: input?.recentMessages?.length ?? 0,
      stage1Mode: stage1Decision.resolvedMode,
      stage1Topology: stage1Decision.topology,
    };

    const timeoutMs =
      typeof deps.classifierTimeoutMs === "number" &&
      Number.isFinite(deps.classifierTimeoutMs) &&
      deps.classifierTimeoutMs > 0
        ? deps.classifierTimeoutMs
        : DEFAULT_CLASSIFIER_TIMEOUT_MS;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const classifierAbort = new AbortController();
    const onCallerAbort = () => classifierAbort.abort();
    deps.signal?.addEventListener("abort", onCallerAbort, { once: true });
    if (deps.signal?.aborted) {
      classifierAbort.abort();
      deps.signal?.removeEventListener("abort", onCallerAbort);
      return stage1Decision;
    }
    try {
      const rawOutput = await Promise.race([
        deps.classifyInBackground!(metadata, classifierAbort.signal),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            classifierAbort.abort();
            resolve(undefined);
          }, timeoutMs);
        }),
      ]);
      if (classifierAbort.signal.aborted) {
        return stage1Decision;
      }
      const parsed = parseClassifierOutput(rawOutput);
      if (!parsed) {
        return stage1Decision;
      }
      return enforceDecisionInvariants({
        allowNonGitOrchestration,
        candidate: {
          confidence: parsed.confidence ?? 0.82,
          decomposabilityScore:
            parsed.decomposabilityScore ?? stage1Decision.decomposabilityScore,
          domain: parsed.domain,
          reason:
            parsed.reason ??
            "Refined by lightweight background task classifier.",
          resolvedMode: parsed.resolvedMode,
          topology: parsed.topology,
        },
        hasProjectFolder,
        isGitRepo,
        isPrivate,
        parallelExecutionAllowed,
        readOnlyCeiling,
        stage: "background_classifier",
        walletHint,
      });
    } catch {
      return stage1Decision;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      deps.signal?.removeEventListener("abort", onCallerAbort);
    }
  } catch {
    return {
      confidence: 1,
      decomposabilityScore: 0,
      domain: "general",
      readOnlyCeiling: true,
      reason:
        "Safe fallback to direct read-only chat after an unexpected routing error.",
      resolvedMode: "ask",
      stage: "deterministic",
      topology: "direct",
      version: TASK_ROUTE_V1_VERSION,
    };
  }
}
