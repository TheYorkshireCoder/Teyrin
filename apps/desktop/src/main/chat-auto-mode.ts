import { evaluateOrchestrationActivationV1 } from "./orchestrator/activation-policy.js";

export type ChatModeKind = "ask" | "build" | "orchestrate" | "plan";

export const PLAN_REQUEST =
  /^(?:(?:please|first|just|only)\s+)*(?:plan\b|make (?:me )?a plan\b|(?:draft|write|outline|propose|create|prepare|build|give me)\s+(?:an?\s+)?(?:[\w-]+\s+){0,3}plan\b)|\b(?:plan first|plan only|just plan\b|show me (?:a|the|your) plan before|wait for (?:my )?approval before (?:editing|changing|implementing))\b/iu;
const PLAN_GATE_REQUEST =
  /\b(?:plan first|plan only|just plan\b|show me (?:a|the|your) plan before|wait for (?:my )?approval before)\b/iu;
const PLAN_AND_IMPLEMENT =
  /\bplan(?:ning)?\b[^.!?\n]{0,160}\b(?:and\s+(?:then\s+)?|then\s+)(?:implement(?:ing)?|apply(?:ing)?|(?:start|commence)(?:\s+making)?\s+(?:the\s+)?(?:changes|implementation))\b/iu;
const SOFTWARE_WORK_CUE =
  /(?:\b(?:apis?|apps?|architecture|auth(?:entication)?|backend|branch|bugs?|build|ci|code(?:base)?|coding|commit|components?|database|deploy(?:ment)?|endpoints?|features?|files?|frontend|functions?|git(?:hub)?|implement(?:ation|ing)?|integration|librar(?:y|ies)|migrat(?:e|ion)|modules?|packages?|pipeline|plugin|pull request|readme|refactor(?:ing)?|release|repo(?:sitory)?|rewrite|schema|script|sdk|servers?|services?|software|sql|test suite|unit tests?|typescript|javascript|python|ui|website|worktree)\b|[\w-]+\/[\w./-]+\.\w+|\b[\w-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|css|html|sql|json|ya?ml)\b)/iu;
const EVERYDAY_PLAN_SUBJECT =
  /\b(?:trips?|holidays?|vacation|weekend|day out|days? in|itinerary|visit|honeymoon|city break|road trip|camping|walks?|hike|meals?|menu|dinner|lunch|bbq|barbecue|recipes?|shopping|party|birthday|wedding|christening|anniversary|christmas|easter|workouts?|exercise|training|running|diet|fitness|garden|allotment|budget|savings?|revision|study|homework|lessons?|house move|moving house|decorating|bedtime|routine|chores)\b/iu;

/**
 * Only software work gets the "approve this plan before building" treatment.
 * A trip, a week of meals or a birthday is an ordinary answer.
 */
export function isCodingPlanRequest(
  prompt: string,
  hasProjectFolder: boolean,
): boolean {
  if (!PLAN_REQUEST.test(prompt)) return false;
  if (PLAN_GATE_REQUEST.test(prompt)) return true;
  if (PLAN_AND_IMPLEMENT.test(prompt)) return false;
  if (SOFTWARE_WORK_CUE.test(prompt)) return true;
  return hasProjectFolder && !EVERYDAY_PLAN_SUBJECT.test(prompt);
}

export const REVIEW_REQUEST =
  /^(?:please\s+)?(?:review|inspect|audit|explain|analyse|analyze|summari[sz]e|show|compare|what(?:'?s)?|where(?:'?s)?|who(?:'?s)?|when(?:'?s)?|why|how(?:'?s)?|which|tell\s+me|are\s+you|is\s+(?:this|that|there|it)\b|can you explain)\b|\b(?:read[- ]only|review only|no edits(?!\s+(?:outside|except|beyond)\b)|without (?:making )?changes(?!\s+(?:outside|except|beyond)\b))\b/iu;
export const REVIEW_VERB_PHRASE =
  /^(?:please[ ,]+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:(?:do|perform|conduct|give me)\s+(?:(?:a|an|the)\s+)?(?:(?:full|complete|comprehensive|thorough|detailed|independent|code|security)\s+)*)?(?:review|audit|inspect|critique|proofread)\b/iu;
const GLOBAL_NO_EDIT_PHRASE =
  "(?:(?:do not|don['’]?t|never)\\s+(?:(?:make\\s+(?:any\\s+)?(?:file\\s+)?(?:edits?|changes?)|apply\\s+(?:any\\s+)?(?:edits?|changes?))\\b(?!\\s+(?:outside|beyond|except|other than)\\b|\\s+to\\s+(?!the\\s+(?:codebase|repo|repository|workspace|app)\\b)(?:the\\s+)?[`'\"]?[\\w@./*-]+)|(?:edit|change|modify|write\\s+to|touch)(?:\\s+or\\s+(?:edit|change|modify|write\\s+to|touch))?\\s+(?:anything\\b(?!\\s+(?:outside|beyond|except|other than)\\b)|any\\s+(?:source\\s+|project\\s+)?(?:files?|code|source|sources)\\b(?!\\s+(?:outside|beyond|except|other than|in|under|matching|named|from)\\b)|(?:the\\s+|this\\s+)?(?:files?|code|codebase|repo|repository|workspace)\\b(?!\\s+(?:outside|beyond|except|other than|in|under|for)\\b)|it\\b(?=\\s*(?:[.,;!?)]|$|and\\b|just\\b|only\\b))|yet\\b))|(?:do not|don['’]?t|never)\\s+(?:edit|change|modify|touch)(?=\\s*(?:[.!?,;)]|$|\\band\\s+(?:just|only)\\b)))";
export const REVIEW_WITHOUT_CHANGES = new RegExp(
  `\\b(?:review[- ]only|read[- ]only|(?:no\\s+|without\\s+(?:making\\s+)?(?:any\\s+)?)(?:file\\s+)?(?:edits?|changes?)\\b(?!\\s+(?:outside|beyond|except|to|other than)\\b)|${GLOBAL_NO_EDIT_PHRASE})`,
  "iu",
);
export const EXPLICIT_REVIEW_FOLLOWUP_ACTION =
  /(?:\band\s+(?:then\s+)?|\bthen\s+|[.!?\n]\s*(?:please\s+|now\s+)?)(?:fix|implement|apply|edit|rewrite|refactor|patch|update|change|create|generate|save|send|delete|install|uninstall|reinstall|rebuild|write|clean\s*up|remove|mount|render|resolve|complete|finish|proceed|continue|carry\s+on|address|verify|capture|test|run|re-?measure|sort(?:\s+out)?|wire|add)\b/iu;
export const ORCHESTRATE_REQUEST =
  /(?:^|[.!?,]\s+|\n\s*)(?:please\s+)?(?:orchestrate\b|use orchestrate(?: mode\b|(?=\s+to\b|\s*[.!?\n]|\s*$))|run (?:this|the task) in orchestrate mode\b)/iu;
export const EDIT_REQUEST =
  /(?:^|[.!?\n]\s*(?:please\s+|now\s+|so\s+|ok(?:ay)?,?\s+|yes,?\s+)?|(?:please\s+)?(?:can|could|would)\s+you\s+(?:please\s+)?|(?:please\s+)?go\s+ahead\s+and\s+)(?:run\s+(?:a\s+|the\s+)?build|run\s+(?:the\s+)?(?:tests?|checks?|typecheck|lint|playwright|spec|suite)|build|fix|implement|refactor|patch|edit|add|update|rename|remove|rewrite|migrate|wire|apply|resolve|complete|finish|proceed|continue|carry\s+on|clean\s*up|mount|capture|uninstall|reinstall|rebuild|sort\s+out|write\s+(?:a\s+|an\s+|the\s+)?(?:[\w-]+\s+){0,3}(?:script|file|test|module|component|function|class|handler|migration)\b)\b/iu;
export const OFFICE_REQUEST =
  /\b(?:spreadsheet|workbook|powerpoint|excel|slides?|deck|word document|docx|xlsx|pptx|pdf|email|calendar)\b/iu;
export const NO_EDIT_REQUEST = new RegExp(`\\b${GLOBAL_NO_EDIT_PHRASE}`, "iu");
export const MULTI_STEP_EDIT =
  /\b(?:(?:implement|build|deliver|execute)\s+(?:the\s+)?(?:full\s+|entire\s+)?roadmap|end[- ]to[- ]end|across (?:the )?(?:modules|services|packages)|(?:database|schema|data) migration|durable (?:queue|job|storage)|(?:fix|resolve) (?:the |a )?(?:race condition|deadlock))\b/iu;
export const RESEARCH_MULTI_ANGLE_REQUEST =
  /\b(?:(?:multi[- ]angle|multi[- ]source|deep[- ]dive|comprehensive)\s+(?:research|analysis|investigation|report|study)|compare\b[^.!?\n]{0,120}\b(?:across|multiple|sources?|dimensions?|criteria)\b|market\s+(?:research|landscape)\b[^.!?\n]{0,80}\b(?:across|competitors?|and)\b)\b/iu;
export const OFFICE_MULTI_ARTIFACT_REQUEST =
  /\b(?:(?:executive|board|deliverable)\s+pack|(?:spreadsheet|excel|xlsx|workbook)\b[^.!?\n]{0,120}\b(?:memo|word\s+doc(?:ument)?|docx|report|presentation|slides?|deck|pptx)|(?:memo|word\s+doc(?:ument)?|docx|report)\b[^.!?\n]{0,120}\b(?:spreadsheet|excel|xlsx|workbook|presentation|slides?|deck|pptx)|(?:presentation|slides?|deck|pptx)\b[^.!?\n]{0,120}\b(?:spreadsheet|excel|xlsx|workbook|memo|word\s+doc(?:ument)?|docx|report))\b/iu;

const SOURCE_FILE_OR_FORMAT_NOUN_RE =
  "(?:[\\w./-]+\\.(?:xlsx?|xlsm|csv|tsv|docx?|pdf|pptx?|xml|json|jsonl|ya?ml|toml|md|txt|html?)|(?:(?:excel|word|powerpoint|pdf|xml|csv|tsv|json|markdown)\\s+)?(?:workbook|spreadsheet|excel\\s+file|word\\s+doc(?:ument)?|powerpoint|presentation|slide\\s*deck|slides|deck|pdf(?:\\s+(?:file|document|report|brief))?|xml(?:\\s+(?:file|document|summary))?|csv(?:\\s+file)?|file|document|doc|table|sheet))";

const SOURCE_LEADIN_CLAUSE_RE = new RegExp(
  `^(?:please\\s+)?(?:(?:use|using|take|taking|read|reading|load|loading|open|opening|inspect|inspecting|start\\s+from|starting\\s+from|based\\s+on|given)\\s+(?:(?:the|this|that|my|our|an?|attached|uploaded|existing|source|provided|supplied)\\s+){0,3}(${SOURCE_FILE_OR_FORMAT_NOUN_RE})\\s*(?:(?:to|and)\\b|[,:])\\s*|(?:convert|turn|transform)\\s+(?:(?:the|this|that|my|our|an?|attached|uploaded|existing|source|provided|supplied)\\s+){0,3}(${SOURCE_FILE_OR_FORMAT_NOUN_RE})\\s+(?:into|to)\\s+)`,
  "iu",
);

const SOURCE_PREPOSITIONAL_CLAUSE_RE = new RegExp(
  `\\b(?:from|using|based\\s+on|out\\s+of|built\\s+from|derived\\s+from|extracted\\s+from)\\s+(?:(?:the|this|that|my|our|an?|attached|uploaded|existing|source|provided|supplied)\\s+){0,3}(${SOURCE_FILE_OR_FORMAT_NOUN_RE})\\b`,
  "giu",
);

const BOUND_NON_WORD_FORMAT_PHRASE_RE =
  /\b(?:(?:pdf|xml|xsd|json|jsonl|yaml|yml|toml|csv|tsv|html|markdown|md|svg|mmd|txt|spreadsheet|excel|xlsx|workbook|powerpoint|pptx|presentation|slide\s*deck|slides|deck)\s+(?:report|brief|memo|proposal|whitepaper|handbook|document|summary|file|output)|(?:report|brief|memo|proposal|whitepaper|handbook|document|summary)\s+(?:as|in|to)\s+(?:an?\s+)?(?:pdf|xml|xsd|json|jsonl|yaml|yml|toml|csv|tsv|html|markdown|md|svg|mmd|txt)(?:\s+(?:report|brief|memo|proposal|whitepaper|handbook|document|summary|file|output))?|[\w./-]+\.(?:pdf|xml|xsd|json|jsonl|ya?ml|toml|csv|tsv|html|md|svg|mmd|txt|xlsx|pptx))\b/giu;

function detectSourceFormatToken(phrase: string): string | undefined {
  if (
    /(?:\.xlsx?|\.xlsm|\b(?:spreadsheet|excel|xlsx|workbook)\b)/iu.test(phrase)
  ) {
    return "spreadsheet";
  }
  if (
    /(?:\.pptx?|\b(?:powerpoint|pptx|presentation|slide\s*deck|slides|\bdeck\b)\b)/iu.test(
      phrase,
    )
  ) {
    return "presentation";
  }
  if (/(?:\.pdf|\bpdf\b)/iu.test(phrase)) {
    return "pdf";
  }
  if (/(?:\.xml|\bxml\b)/iu.test(phrase)) {
    return "xml";
  }
  if (/(?:\.[ct]sv|\b(?:csv|tsv)\b)/iu.test(phrase)) {
    return "csv";
  }
  if (/(?:\.jsonl?|\bjsonl?\b)/iu.test(phrase)) {
    return "json";
  }
  if (
    /(?:\.docx?|\b(?:word\s+doc(?:ument)?|docx|document|doc)\b)/iu.test(phrase)
  ) {
    return "document";
  }
  return undefined;
}

export function stripSourceDocumentClauses(prompt: string): {
  readonly outputPrompt: string;
  readonly sourceFormats: readonly string[];
} {
  const sourceFormats: string[] = [];
  const pushFormat = (phrase: string): void => {
    const format = detectSourceFormatToken(phrase);
    if (format && !sourceFormats.includes(format)) {
      sourceFormats.push(format);
    }
  };

  let outputPrompt = prompt.trim();
  const leadInMatch = SOURCE_LEADIN_CLAUSE_RE.exec(outputPrompt);
  if (leadInMatch) {
    pushFormat(leadInMatch[1] ?? leadInMatch[2] ?? leadInMatch[0]);
    outputPrompt = outputPrompt.slice(leadInMatch[0].length).trim();
  }

  outputPrompt = outputPrompt.replace(
    SOURCE_PREPOSITIONAL_CLAUSE_RE,
    (full, captured: string) => {
      pushFormat(captured || full);
      return " ";
    },
  );

  outputPrompt = outputPrompt.replace(/\s+/gu, " ").trim();
  return { outputPrompt, sourceFormats };
}

export function stripBoundFormatDocumentPhrases(outputPrompt: string): string {
  return outputPrompt
    .replace(BOUND_NON_WORD_FORMAT_PHRASE_RE, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function isMultiArtifactOfficeRequest(prompt: string): boolean {
  const { outputPrompt } = stripSourceDocumentClauses(prompt);
  if (!outputPrompt) return false;
  if (/\b(?:executive|board|deliverable)\s+pack\b/iu.test(outputPrompt)) {
    return true;
  }
  const families = new Set<string>();
  if (/\b(?:spreadsheet|excel|xlsx|workbook)\b/iu.test(outputPrompt)) {
    families.add("spreadsheet");
  }
  if (
    /\b(?:powerpoint|pptx|presentation|slide\s*deck|slides|\bdeck\b)\b/iu.test(
      outputPrompt,
    )
  ) {
    families.add("presentation");
  }
  if (/\bpdf\b/iu.test(outputPrompt)) {
    families.add("pdf");
  }
  const unboundDocText = stripBoundFormatDocumentPhrases(outputPrompt);
  if (
    /\b(?:word\s+doc(?:ument)?|docx|memo|proposal|whitepaper|handbook|report|brief|document)\b/iu.test(
      unboundDocText,
    )
  ) {
    families.add("document");
  }
  return families.size >= 2;
}

const LEAD_IN_PREFIX_RE =
  /^(?:(?:so,?|ok(?:ay)?,?|well,?|hey,?|hi,?|please,?|(?:can|could|would) you(?: please)?|i (?:want|need) you to)\s+)+/iu;

export function stripAutoModeLeadIn(prompt: string): string {
  return prompt.trim().replace(LEAD_IN_PREFIX_RE, "");
}

const AMBIGUOUS_IMPROVEMENT_RE =
  /^(?:(?:make|get)\s+(?:this|it|that|things|everything|the\s+(?:code|app|page|file|project|ui|design|output|draft|doc(?:ument)?))\s+(?:better|nicer|cleaner|faster|stronger|sharper|clearer|simpler|prettier|smoother)|(?:improve|polish|tidy(?:\s+up)?|clean\s+up|sort\s+out|spruce\s+up|jazz\s+up|fix|update|refactor|enhance|optimise|optimize)\s+(?:this|it|that|things|everything|the\s+(?:code|app|page|file|project|ui|design|output|draft|doc(?:ument)?)))(?:\s+(?:please|a\s+bit|slightly|somewhat))?[\s.!?]*$/iu;

const CONCRETE_TARGET_CUE_RE =
  /(?:\.[a-z0-9]{1,8}\b|`[^`]+`|\b(?:line\s+\d+|function|class|method|component|endpoint|route|button|header|footer|test|bug|error|crash|typo|warning|migration|schema|packages\/|apps\/|src\/|https?:\/\/)\b)/iu;

/**
 * Detects vague, underspecified improvement prompts (e.g. "Make this better")
 * that must ask the owner for clarification before editing files.
 */
export function isAmbiguousImprovementPrompt(prompt: string): boolean {
  const text = stripAutoModeLeadIn(prompt).trim();
  if (!text) return false;
  if (CONCRETE_TARGET_CUE_RE.test(text)) return false;
  return AMBIGUOUS_IMPROVEMENT_RE.test(text);
}

const MULTI_CODE_PATH_RE =
  /\b(?:apps|packages|src)\/[\w./-]+|[\w.-]+\.(?:ts|tsx|js|jsx|py|rs|go)\b/giu;

function hasThreeOrMoreCodePaths(prompt: string): boolean {
  const matches = prompt.match(MULTI_CODE_PATH_RE);
  if (!matches) return false;
  return new Set(matches.map((m) => m.toLowerCase())).size >= 3;
}

export function isReadOnlyReviewPrompt(prompt: string): boolean {
  const text = stripAutoModeLeadIn(prompt);
  if (REVIEW_WITHOUT_CHANGES.test(text) || NO_EDIT_REQUEST.test(text)) {
    return true;
  }
  const hasReviewIntent =
    REVIEW_REQUEST.test(text) || REVIEW_VERB_PHRASE.test(prompt.trim());
  if (!hasReviewIntent) return false;
  return !EXPLICIT_REVIEW_FOLLOWUP_ACTION.test(text);
}

export function matchesReadOnlyAutoIntent(prompt: string): boolean {
  const normalized = stripAutoModeLeadIn(prompt);
  return (
    PLAN_REQUEST.test(normalized) ||
    isReadOnlyReviewPrompt(prompt) ||
    NO_EDIT_REQUEST.test(normalized)
  );
}

const FILE_MENTION_RE =
  /(?:^|[\s(`"'[])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|kt|kts|py|go|rs|java|swift|sql|yml|yaml|html))(?:$|[\s)`"',:;.\]])/giu;
const SINGLE_FILE_OVERLAP_RE =
  /\b(?:same file|single file|one file|in this file|this one file|sequentially|one after another|in order)\b/iu;
const INDEPENDENT_SUBTASK_RE =
  /\b(?:in parallel|independently|separate modules?|cross-layer|and also|plus\s+(?:add|update|fix|write))\b/iu;
const DIR_OR_MODULE_MENTION_RE =
  /(?:^|[\s(`"'[])((?:apps|packages|src)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)/giu;
const ACROSS_MODULES_CUE_RE =
  /\bacross\s+(?:the\s+|all\s+|multiple\s+)?(?:modules|services|packages|apps|layers)\b/iu;
const SHARED_SCHEMA_MIGRATION_RE =
  /\b(?:shared\s+(?:schema|database|data)\s+migration|prisma\s+migrate|alembic\s+upgrade|drizzle[- ]kit|lockstep\s+(?:schema|migration|contract))\b/iu;
const EXPLICIT_DEPENDENCY_RE =
  /\b(?:depends?\s+on|after\s+(?:the\s+)?(?:previous|first|schema|migration|api|backend)|before\s+(?:updating|migrating|running)|sequentially|one\s+after\s+another|once\s+[^,.!?]{1,40}\s+(?:is\s+)?done|prerequisite|in\s+sequence)\b/iu;
const HEAVY_WORK_CUE_RE =
  /\b(?:end[- ]to[- ]end|full\s+roadmap|architecture|playwright|e2e|integration\s+tests?|refactor|security\s+audit|performance|benchmark|migration|durable\s+queue|multi[- ]file)\b/iu;
const SMALL_WORK_CUE_RE =
  /\b(?:typo|one[- ]?line|single[- ]?line|comment\s+only|bump\s+version|quick\s+fix|small\s+fix|tiny\s+fix|minor\s+change)\b/iu;
const BULLET_OR_NUMBERED_ITEM_RE = /^\s*(?:[-*]|\d+[.)])\s+/gmu;

export interface PromptWorkShapeV1 {
  readonly estimatedFiles: number;
  readonly hasDependencies: boolean;
  readonly hasIndependentSubtasks: boolean;
  readonly hasOverlappingFiles: boolean;
  readonly hasSharedSchemaMigration: boolean;
  readonly predictedSubtaskDurationSec: readonly number[];
  readonly subtaskCount: number;
}

/** Derives deterministic file, dependency, migration, and bounded duration cues from prompt structure for orchestration gating. */
export function estimatePromptWorkShapeV1(prompt: string): PromptWorkShapeV1 {
  const fileSet = new Set<string>();
  for (const match of prompt.matchAll(FILE_MENTION_RE)) {
    const token = match[1]?.toLowerCase();
    if (token) fileSet.add(token);
  }
  for (const match of prompt.matchAll(DIR_OR_MODULE_MENTION_RE)) {
    const token = match[1]?.toLowerCase();
    if (token) fileSet.add(token);
  }
  const hasAcrossModulesCue = ACROSS_MODULES_CUE_RE.test(prompt);
  const bulletMatches = prompt.match(BULLET_OR_NUMBERED_ITEM_RE)?.length ?? 0;
  const commaParts = prompt
    .split(/(?:,\s+(?:and\s+)?|\s+and\s+|\s*;\s*|\n+)/iu)
    .map((part) => part.trim())
    .filter((part) => part.length >= 6);
  const layerMatches = [
    /\b(?:backend|api|server|endpoint|database|schema|migration)\b/iu.test(
      prompt,
    ),
    /\b(?:frontend|ui|renderer|screen|component|modal|settings)\b/iu.test(
      prompt,
    ),
    /\b(?:android|mobile|companion|kotlin)\b/iu.test(prompt),
    /\b(?:cli|script|tooling)\b/iu.test(prompt),
    /\b(?:docs?|documentation|readme|guide)\b/iu.test(prompt),
    /\b(?:tests?|specs?|e2e|playwright)\b/iu.test(prompt),
  ].filter(Boolean).length;
  const hasSingleFileCue = SINGLE_FILE_OVERLAP_RE.test(prompt);
  const hasSharedSchemaMigration = SHARED_SCHEMA_MIGRATION_RE.test(prompt);
  const hasDependencies =
    hasSharedSchemaMigration || EXPLICIT_DEPENDENCY_RE.test(prompt);
  const estimatedFiles = Math.max(
    fileSet.size,
    hasAcrossModulesCue && !hasSingleFileCue ? 2 : 0,
    hasSingleFileCue ? 1 : 0,
    layerMatches >= 2 ? layerMatches : 0,
    fileSet.size === 0 && bulletMatches >= 2 ? bulletMatches : 0,
    fileSet.size === 0 && commaParts.length >= 2 && !hasSingleFileCue
      ? Math.min(commaParts.length, 4)
      : 1,
  );
  const subtaskCount = Math.max(
    bulletMatches,
    layerMatches >= 2 ? layerMatches : 0,
    hasAcrossModulesCue && !hasSingleFileCue ? 2 : 0,
    estimatedFiles >= 2 ? Math.min(Math.max(2, commaParts.length), 6) : 1,
  );
  const hasOverlappingFiles =
    hasSingleFileCue || (estimatedFiles <= 1 && fileSet.size <= 1);
  const hasIndependentSubtasks =
    !hasOverlappingFiles &&
    !hasDependencies &&
    (INDEPENDENT_SUBTASK_RE.test(prompt) ||
      hasAcrossModulesCue ||
      layerMatches >= 2 ||
      (fileSet.size >= 2 && subtaskCount >= 2));

  // Bounded deterministic duration heuristic per subtask (10s..240s) so short
  // tasks pay Build speed instead of 45s orchestration setup/review/merge overhead.
  const isHeavy =
    HEAVY_WORK_CUE_RE.test(prompt) ||
    hasAcrossModulesCue ||
    fileSet.size >= 2 ||
    prompt.trim().length >= 220;
  const isSmall =
    SMALL_WORK_CUE_RE.test(prompt) || (!isHeavy && fileSet.size <= 1);
  const perSubtaskSec = isSmall
    ? 25
    : Math.min(240, Math.max(45, 55 + (isHeavy ? 35 : 0) + fileSet.size * 10));
  const predictedSubtaskDurationSec = Array.from(
    { length: Math.min(6, Math.max(1, subtaskCount)) },
    () => perSubtaskSec,
  );

  return {
    estimatedFiles,
    hasDependencies,
    hasIndependentSubtasks,
    hasOverlappingFiles,
    hasSharedSchemaMigration,
    predictedSubtaskDurationSec,
    subtaskCount,
  };
}

export type AutoIntentKindV1 =
  | "ambiguous_clarification"
  | "coding_build"
  | "coding_orchestrate"
  | "direct_chat"
  | "multi_angle_research_orchestrate"
  | "multi_artifact_orchestrate"
  | "plan"
  | "private_direct"
  | "read_only_review"
  | "user_override";

export interface UnifiedAutoIntentInputV1 {
  readonly allowNonGitOrchestration?: boolean;
  readonly codingSessionActive?: boolean;
  readonly explicitMode?: "ask" | "auto" | "build" | "orchestrate" | "plan";
  readonly hasProjectFolder: boolean;
  readonly isGitRepo?: boolean;
  readonly isPrivate?: boolean;
  readonly parallelExecutionAllowed?: boolean;
  readonly prompt: string;
  readonly readOnlyReviewTurn?: boolean;
  readonly scheduledReadOnly?: boolean;
}

export interface UnifiedAutoIntentDecisionV1 {
  readonly intent: AutoIntentKindV1;
  readonly needsClarification: boolean;
  readonly readOnlyCeiling: boolean;
  readonly reason: string;
  readonly resolvedMode: ChatModeKind;
  readonly shouldUseOrchestrate: boolean;
}

/**
 * Single deterministic source of truth shared between synchronous preview
 * (`resolveAutoChatMode`) and authoritative main-process dispatch
 * (`resolveTaskRouteV1`) so both always agree across prompts with or without
 * a Git project folder.
 */
export function resolveUnifiedAutoIntentV1(
  input: UnifiedAutoIntentInputV1,
): UnifiedAutoIntentDecisionV1 {
  const rawPrompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  const text = stripAutoModeLeadIn(rawPrompt);
  const hasProjectFolder = input.hasProjectFolder === true;
  const isGitRepo = input.isGitRepo ?? hasProjectFolder;
  const isPrivate = input.isPrivate === true;
  const parallelAllowed = input.parallelExecutionAllowed !== false;
  const allowNonGit = input.allowNonGitOrchestration !== false;
  const explicitMode = input.explicitMode;

  // Explicit non-auto mode override (except S01: private sessions never orchestrate).
  if (explicitMode && explicitMode !== "auto") {
    if (explicitMode === "orchestrate" && isPrivate) {
      return {
        intent: "private_direct",
        needsClarification: false,
        readOnlyCeiling: true,
        reason:
          "Incognito and private vault conversations cannot use multi-agent orchestration; switched to direct private chat (S01).",
        resolvedMode: "ask",
        shouldUseOrchestrate: false,
      };
    }
    const modeReadOnlyCeiling =
      explicitMode === "ask" ||
      explicitMode === "plan" ||
      input.readOnlyReviewTurn === true ||
      input.scheduledReadOnly === true;
    return {
      intent: "user_override",
      needsClarification: false,
      readOnlyCeiling: modeReadOnlyCeiling,
      reason: `Owner explicitly selected ${explicitMode} mode.`,
      resolvedMode: explicitMode,
      shouldUseOrchestrate: explicitMode === "orchestrate",
    };
  }

  // Explicit read-only turn flags pin read-only ceiling monotonically.
  if (input.readOnlyReviewTurn === true || input.scheduledReadOnly === true) {
    return {
      intent: "read_only_review",
      needsClarification: false,
      readOnlyCeiling: true,
      reason:
        "Read-only review or scheduled turn keeps execution strictly non-mutating.",
      resolvedMode: "ask",
      shouldUseOrchestrate: false,
    };
  }

  // Planning stays strictly distinct from writing/editing and stays read-only.
  if (isCodingPlanRequest(text, hasProjectFolder)) {
    return {
      intent: "plan",
      needsClarification: false,
      readOnlyCeiling: true,
      reason:
        "Matched a request to prepare a step-by-step plan before making changes.",
      resolvedMode: "plan",
      shouldUseOrchestrate: false,
    };
  }

  // Explicit "review only" / "read-only" / global "no edits" always beats action verbs.
  if (REVIEW_WITHOUT_CHANGES.test(text) || NO_EDIT_REQUEST.test(text)) {
    return {
      intent: "read_only_review",
      needsClarification: false,
      readOnlyCeiling: true,
      reason:
        "Explicit read-only or no-edit instruction overrides action verbs.",
      resolvedMode: "ask",
      shouldUseOrchestrate: false,
    };
  }

  // Multi-angle comparative research is allowed to fan out unless explicit no-edit/review-only was set above.
  const isMultiAngleResearch = RESEARCH_MULTI_ANGLE_REQUEST.test(text);
  if (isReadOnlyReviewPrompt(rawPrompt) && !isMultiAngleResearch) {
    return {
      intent: "read_only_review",
      needsClarification: false,
      readOnlyCeiling: true,
      reason:
        "Read-only review or inspection request keeps execution strictly non-mutating.",
      resolvedMode: "ask",
      shouldUseOrchestrate: false,
    };
  }

  // Ambiguous improvement requests ask before editing.
  if (isAmbiguousImprovementPrompt(rawPrompt)) {
    return {
      intent: "ambiguous_clarification",
      needsClarification: true,
      readOnlyCeiling: true,
      reason:
        "Request is ambiguous about what to change; ask for clarification before editing.",
      resolvedMode: "ask",
      shouldUseOrchestrate: false,
    };
  }

  // Private incognito/vault sessions never run multi-agent orchestration (S01).
  if (isPrivate) {
    return {
      intent: "private_direct",
      needsClarification: false,
      readOnlyCeiling: false,
      reason:
        "Private incognito/vault session stays inside direct private chat (S01).",
      resolvedMode: "ask",
      shouldUseOrchestrate: false,
    };
  }

  // Explicit Orchestrate request inside a linked project folder.
  if (hasProjectFolder && ORCHESTRATE_REQUEST.test(text)) {
    if (isGitRepo && parallelAllowed) {
      return {
        intent: "coding_orchestrate",
        needsClarification: false,
        readOnlyCeiling: false,
        reason:
          "Explicit Orchestrate request in a Git project folder runs parallel worktree agents.",
        resolvedMode: "orchestrate",
        shouldUseOrchestrate: true,
      };
    }
    return {
      intent: "coding_build",
      needsClarification: false,
      readOnlyCeiling: false,
      reason: isGitRepo
        ? "Parallel execution is disabled; routing Orchestrate request sequentially in Build mode."
        : "Linked folder is not a Git repository; routing Orchestrate request sequentially in Build mode.",
      resolvedMode: "build",
      shouldUseOrchestrate: false,
    };
  }

  // Coding edit requests in a linked project folder.
  // Explicit source paths or coding bug/test terms override document keywords
  // like "PDF" (e.g. "Fix the PDF export bug in src/export.ts and add tests").
  const hasCodingTargetSignal =
    /\b[\w./-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|rb|php|css|scss|sql|sh)\b/iu.test(
      text,
    ) ||
    /\b(?:bug|stack\s*trace|compil(?:e|er)|typecheck|refactor|(?:add|write|fix|run)\s+(?:a\s+|the\s+)?(?:unit\s+|integration\s+|regression\s+|e2e\s+)?tests?)\b/iu.test(
      text,
    );
  if (
    hasProjectFolder &&
    (EDIT_REQUEST.test(text) || EXPLICIT_REVIEW_FOLLOWUP_ACTION.test(text)) &&
    (!OFFICE_REQUEST.test(text) || hasCodingTargetSignal)
  ) {
    const hasMultiModule =
      MULTI_STEP_EDIT.test(text) || hasThreeOrMoreCodePaths(text);
    if (!parallelAllowed || !hasMultiModule) {
      return {
        intent: "coding_build",
        needsClarification: false,
        readOnlyCeiling: false,
        reason: "Focused coding task routed to a single specialist builder.",
        resolvedMode: "build",
        shouldUseOrchestrate: false,
      };
    }
    const shape = estimatePromptWorkShapeV1(text);
    const activation = evaluateOrchestrationActivationV1({
      estimatedFiles: shape.estimatedFiles,
      hasDependencies: shape.hasDependencies,
      hasIndependentSubtasks: shape.hasIndependentSubtasks,
      hasOverlappingFiles: shape.hasOverlappingFiles,
      hasSharedSchemaMigration: shape.hasSharedSchemaMigration,
      predictedSubtaskDurationSec: shape.predictedSubtaskDurationSec,
      prompt: text,
      subtaskCount: shape.subtaskCount,
    });
    if (activation.shouldActivateMultiAgent) {
      if (isGitRepo) {
        return {
          intent: "coding_orchestrate",
          needsClarification: false,
          readOnlyCeiling: false,
          reason:
            "Multi-module coding task inside a Git project folder can safely run parallel worktree agents.",
          resolvedMode: "orchestrate",
          shouldUseOrchestrate: true,
        };
      }
      return {
        intent: "coding_build",
        needsClarification: false,
        readOnlyCeiling: false,
        reason:
          "Linked folder is not a Git repository; routing multi-step coding work sequentially.",
        resolvedMode: "build",
        shouldUseOrchestrate: false,
      };
    }
    return {
      intent: "coding_build",
      needsClarification: false,
      readOnlyCeiling: false,
      reason: activation.reason,
      resolvedMode: "build",
      shouldUseOrchestrate: false,
    };
  }

  // Non-Git multi-artifact Office packs or multi-angle research.
  if (allowNonGit && parallelAllowed) {
    if (isMultiArtifactOfficeRequest(text)) {
      return {
        intent: "multi_artifact_orchestrate",
        needsClarification: false,
        readOnlyCeiling: false,
        reason:
          "Multi-artifact document pack benefits from parallel specialist workers.",
        resolvedMode: "orchestrate",
        shouldUseOrchestrate: true,
      };
    }
    if (isMultiAngleResearch) {
      return {
        intent: "multi_angle_research_orchestrate",
        needsClarification: false,
        readOnlyCeiling: false,
        reason:
          "Multi-angle comparative or deep research benefits from parallel tool-backed research specialists.",
        resolvedMode: "orchestrate",
        shouldUseOrchestrate: true,
      };
    }
  }

  return {
    intent: "direct_chat",
    needsClarification: false,
    readOnlyCeiling: false,
    reason: "Straightforward request answered directly in chat.",
    resolvedMode: "ask",
    shouldUseOrchestrate: false,
  };
}

export interface ResolveAutoChatModeOptions {
  readonly allowNonGitOrchestration?: boolean;
  readonly codingSessionActive?: boolean;
  readonly explicitMode?: "ask" | "auto" | "build" | "orchestrate" | "plan";
  readonly isGitRepo?: boolean;
  readonly isPrivate?: boolean;
  readonly parallelExecutionAllowed?: boolean;
  readonly readOnlyReviewTurn?: boolean;
  readonly scheduledReadOnly?: boolean;
}

/**
 * Synchronous deterministic auto-mode preview backed by
 * `resolveUnifiedAutoIntentV1`. Remains pure TypeScript with zero
 * Node/Electron imports so both renderer hints and companion fallback can call it.
 */
export function resolveAutoChatMode(
  prompt: string,
  hasProjectFolder: boolean,
  options?: ResolveAutoChatModeOptions,
): ChatModeKind {
  return resolveUnifiedAutoIntentV1({
    ...options,
    hasProjectFolder,
    prompt,
  }).resolvedMode;
}
