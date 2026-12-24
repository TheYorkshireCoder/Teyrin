/**
 * Natural-language task classifier (Phase 1.1).
 *
 * Strictly separates *understanding what the user is asking for* from *picking
 * which model runs it*. Only inspects trusted user prompt text plus explicit
 * session/attachment/workspace flags — never untrusted retrieved web, file,
 * email, or repository content (AGENTS.md Rule 2).
 */
import type { TaskKindV1 } from "./model-routes.js";
import type { TaskRouteDomainV1, TaskRouteModeV1 } from "./task-router.js";

export const TASK_CATEGORIES_V1 = [
  "casual_conversation",
  "simple_question",
  "web_search",
  "research",
  "document_generation",
  "spreadsheet_creation",
  "presentation_creation",
  "repository_investigation",
  "read_only_code_question",
  "planning",
  "small_code_change",
  "complex_engineering",
  "debugging",
  "testing",
  "multi_agent_orchestration",
  "build_and_deployment",
  "long_running_objective",
] as const;

export type TaskCategoryV1 = (typeof TASK_CATEGORIES_V1)[number];

export const TASK_CATEGORY_LABELS_V1: Readonly<Record<TaskCategoryV1, string>> =
  {
    build_and_deployment: "Build and deployment",
    casual_conversation: "Casual conversation",
    complex_engineering: "Complex engineering",
    debugging: "Debugging",
    document_generation: "Document creation",
    long_running_objective: "Long-running objective",
    multi_agent_orchestration: "Multi-agent orchestration",
    planning: "Planning",
    presentation_creation: "Presentation creation",
    read_only_code_question: "Code question (read-only)",
    repository_investigation: "Repository investigation",
    research: "Research",
    simple_question: "Simple question",
    small_code_change: "Small code change",
    spreadsheet_creation: "Spreadsheet creation",
    testing: "Testing and verification",
    web_search: "Web search",
  };

export type AutoRoleIdV1 =
  | "architect"
  | "complex_coding_worker"
  | "document_specialist"
  | "fast_assistant"
  | "general_assistant"
  | "independent_reviewer"
  | "local_offline_assistant"
  | "recovery_specialist"
  | "researcher"
  | "routine_coding_worker"
  | "task_classifier"
  | "verification_specialist";

export interface TaskClassificationInputV1 {
  readonly attachmentCount?: number;
  readonly attachmentExtensions?: readonly string[];
  readonly codingSessionActive?: boolean;
  readonly explicitMode?: "auto" | TaskRouteModeV1;
  readonly hasImages?: boolean;
  readonly hasProjectFolder?: boolean;
  readonly isLongContext?: boolean;
  readonly localOnly?: boolean;
  readonly prompt: string;
  readonly readOnlyReviewTurn?: boolean;
  readonly scheduledReadOnly?: boolean;
}

export interface TaskClassificationResultV1 {
  readonly category: TaskCategoryV1;
  readonly confidence: number;
  readonly legacyDomain: TaskRouteDomainV1;
  readonly legacyTaskKind: TaskKindV1;
  readonly readOnly: boolean;
  readonly reasons: readonly string[];
  readonly recommendedRole: AutoRoleIdV1;
  readonly requiresLongContext: boolean;
  readonly requiresStructuredOutput: boolean;
  readonly requiresTools: boolean;
  readonly requiresVision: boolean;
}

const READ_ONLY_LOCK_RE =
  /\b(?:read[- ]?only|do not (?:edit|modify|change|write)|don't (?:edit|modify|change|write)|without (?:editing|modifying|changing)|review only|just explain|only inspect)\b/iu;

const ORCHESTRATE_RE =
  /\b(?:orchestrate|multi[- ]?agent|parallel (?:agents?|workers?|sub[- ]?agents?)|run (?:in parallel|a team|multiple agents)|coordinate (?:workers|agents)|architect and workers)\b/iu;

const LONG_OBJECTIVE_RE =
  /\b(?:overnight|end[- ]to[- ]end programme|autonomous(?:ly)? (?:complete|execute|deliver|run)|long[- ]?running|comprehensive (?:remediation|programme|migration)|phases?\s+1\s*(?:-|to|through)\s*\d+)\b/iu;

const BUILD_DEPLOY_RE =
  /\b(?:build (?:the )?(?:mac|macos|windows|android|ios|desktop|app|apk|aab|dmg|nsis|release)|deploy|release (?:build|to|candidate|checklist)|testflight|google play|app store|notari[sz]e|package (?:the )?(?:app|desktop)|android:deliver|pack:(?:mac|win)|submit (?:to|for review))\b/iu;

const SPREADSHEET_RE =
  /\b(?:spreadsheet|excel|\.xlsx|\.csv|workbook|pivot table|formula(?:s)?|bill of quantities|cost comparison sheet|risk register (?:sheet|excel|xlsx)|budget sheet)\b/iu;

const PRESENTATION_RE =
  /\b(?:presentation|powerpoint|\.pptx|slide deck|slides|pitch deck|client deck|keynote)\b/iu;

const DOCUMENT_RE =
  /\b(?:word doc(?:ument)?|\.docx|pdf report|progress report|executive summary|write a report|generate a (?:document|report|pdf|memo|proposal|brief)|formal report|specification doc|technical doc(?:umentation)?|create a (?:document|report|memo|markdown doc))\b/iu;

const WEB_SEARCH_RE =
  /\b(?:web search|search (?:the web|online|google)|look up online|latest (?:news|price|version|release)|current (?:price|weather|date|status)|today's|who won|what is the latest)\b/iu;

const RESEARCH_RE =
  /\b(?:research|deep dive|compare (?:providers|options|competitors|alternatives|vendors)|literature review|market analysis|analyse sources|cite sources|investigate online|multi[- ]source|synthesis)\b/iu;

const PLANNING_RE =
  /\b(?:make a plan|create a plan|design (?:an? )?(?:architecture|plan|approach|roadmap|schema)|architecture plan|architectural trade-offs|trade-offs|implementation plan|roadmap|break down (?:this|the) (?:task|feature|project)|propose an approach|plan how to)\b/iu;

const DEBUGGING_RE =
  /\b(?:debug|root cause|stack ?trace|crash(?:ing|es|ed)?|exception|typeerror|syntaxerror|referenceerror|null pointer|broken|doesn't work|not working|why is .* failing|reproduce (?:the )?bug|investigate (?:this )?(?:error|bug|crash|failure))\b/iu;

const TESTING_RE =
  /\b(?:write (?:unit |integration |e2e |regression )?tests?|add tests?|run (?:the )?tests?|test suite|playwright|vitest|pytest|gradle test|cargo test|go test|verify (?:the )?(?:fix|build|changes)|check coverage|lint and typecheck)\b/iu;

const REPO_INVESTIGATION_RE =
  /\b(?:investigate (?:the |this )?(?:repo|repository|codebase)|trace (?:how|where)|find (?:where|all usages|references)|map (?:the )?(?:codebase|architecture)|audit (?:the |this )?(?:codebase|repo)|what files|inspect (?:the )?(?:codebase|implementation|repo))\b/iu;

const CODE_QUESTION_RE =
  /\b(?:explain (?:this |how )?(?:code|function|class|module|file|hook|pattern|algorithm)|what does (?:this )?(?:code|function|file|line) do|how does .* work in (?:this|the) (?:repo|codebase)|review (?:this )?(?:diff|pr|pull request|code))\b/iu;

const COMPLEX_ENGINEERING_RE =
  /\b(?:refactor|rewrite|migrate|across (?:multiple|all|the) (?:files|packages|modules)|database migration|schema migration|concurrency|state machine|security (?:audit|remediation|fix)|architecture change|implement (?:a |the )?(?:full|complete|new) (?:system|engine|subsystem|pipeline|framework|feature)|cross[- ]package|end[- ]to[- ]end implementation)\b/iu;

const SMALL_CODE_CHANGE_RE =
  /\b(?:fix (?:a |the )?(?:(?:small|minor|quick) )?(?:typo|bug|lint|spacing|colour|color|button|label|text|error)|rename|tweak|update (?:a |the )?(?:line|text|constant|default|flag|test|label)|add (?:a |the )?(?:field|option|helper|check|guard|prop)|edit (?:the )?file|change (?:the )?(?:value|string|timeout))\b/iu;

const CODE_CONTEXT_RE =
  /\b(?:typescript|javascript|python|rust|golang|kotlin|swift|java|react|electron|node\.?js|sql|css|html|api|endpoint|commit|branch|git|diff|function|class|interface|component|module|test|tests|unit tests?|parser|refactor|build|bug|src\/)\b|\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|kt|java|swift|sql)\b/iu;

const CASUAL_RE =
  /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|thanks|thank you|cheers|ok|okay|got it|nice|great|how are you|who are you|what can you do)(?:\s+(?:there|everyone|team|teyrin|again|all|mate))?[!?. ]*$/iu;

const STRUCTURED_OUTPUT_RE =
  /\b(?:json|yaml|xml|csv|schema|table|structured output|spreadsheet|risk register)\b/iu;

function hasOfficeExtension(
  extensions: readonly string[] | undefined,
  targets: readonly string[],
): boolean {
  if (!extensions || extensions.length === 0) return false;
  return extensions.some((ext) =>
    targets.includes(ext.trim().toLowerCase().replace(/^\./u, "")),
  );
}

/**
 * Deterministically classifies a natural-language user request into one of the
 * 17 Phase 1.1 task categories, together with its mapped role, read-only ceiling,
 * and capability needs.
 */
export function classifyNaturalLanguageTaskV1(
  input: TaskClassificationInputV1,
): TaskClassificationResultV1 {
  const prompt = input.prompt.trim();
  const lower = prompt.toLowerCase();
  const reasons: string[] = [];
  const hasAttachments = (input.attachmentCount ?? 0) > 0;
  const requiresVision = input.hasImages === true;
  const requiresLongContext =
    input.isLongContext === true ||
    prompt.length > 16_000 ||
    (input.attachmentCount ?? 0) >= 4;
  const requiresStructuredOutput =
    STRUCTURED_OUTPUT_RE.test(prompt) ||
    hasOfficeExtension(input.attachmentExtensions, ["xlsx", "csv", "xml"]);

  const explicitReadOnly =
    input.readOnlyReviewTurn === true ||
    input.scheduledReadOnly === true ||
    input.explicitMode === "ask" ||
    READ_ONLY_LOCK_RE.test(prompt);
  if (explicitReadOnly) {
    reasons.push("Preserved read-only constraint from request or mode.");
  }

  let category: TaskCategoryV1;
  let legacyTaskKind: TaskKindV1;
  let legacyDomain: TaskRouteDomainV1;
  let recommendedRole: AutoRoleIdV1;
  let confidence: number;
  let readOnly = explicitReadOnly;
  let requiresTools = false;

  const isCodeContext =
    input.codingSessionActive === true ||
    input.hasProjectFolder === true ||
    CODE_CONTEXT_RE.test(prompt);

  if (input.explicitMode === "orchestrate" || ORCHESTRATE_RE.test(prompt)) {
    category = "multi_agent_orchestration";
    legacyTaskKind = "coding";
    legacyDomain = "coding";
    recommendedRole = "architect";
    confidence = 0.94;
    requiresTools = !readOnly;
    reasons.push("Matched explicit multi-agent orchestration request.");
  } else if (LONG_OBJECTIVE_RE.test(prompt)) {
    category = "long_running_objective";
    legacyTaskKind = "reasoning";
    legacyDomain = isCodeContext ? "coding" : "automation";
    recommendedRole = "architect";
    confidence = 0.88;
    requiresTools = !readOnly;
    reasons.push("Matched long-running autonomous objective scope.");
  } else if (BUILD_DEPLOY_RE.test(prompt)) {
    category = "build_and_deployment";
    legacyTaskKind = "coding";
    legacyDomain = "automation";
    recommendedRole = "verification_specialist";
    confidence = 0.92;
    requiresTools = !readOnly;
    reasons.push("Matched build, packaging, or deployment intent.");
  } else if (
    SPREADSHEET_RE.test(prompt) ||
    (hasOfficeExtension(input.attachmentExtensions, ["xlsx", "csv"]) &&
      /\b(?:create|build|update|edit|add formula|compare|model|tab)\b/iu.test(
        prompt,
      ))
  ) {
    category = "spreadsheet_creation";
    legacyTaskKind = "general";
    legacyDomain = "documents";
    recommendedRole = "document_specialist";
    confidence = 0.93;
    requiresTools = !readOnly;
    reasons.push("Matched spreadsheet creation or editing intent.");
  } else if (
    PRESENTATION_RE.test(prompt) ||
    (hasOfficeExtension(input.attachmentExtensions, ["pptx"]) &&
      /\b(?:create|build|update|edit|deck|slide)\b/iu.test(prompt))
  ) {
    category = "presentation_creation";
    legacyTaskKind = "general";
    legacyDomain = "documents";
    recommendedRole = "document_specialist";
    confidence = 0.93;
    requiresTools = !readOnly;
    reasons.push("Matched presentation creation or editing intent.");
  } else if (
    DOCUMENT_RE.test(prompt) ||
    (hasOfficeExtension(input.attachmentExtensions, ["docx", "pdf"]) &&
      /\b(?:create|generate|draft|update|revise|write|export)\b/iu.test(prompt))
  ) {
    category = "document_generation";
    legacyTaskKind = "general";
    legacyDomain = "documents";
    recommendedRole = "document_specialist";
    confidence = 0.9;
    requiresTools = !readOnly;
    reasons.push("Matched document or report generation intent.");
  } else if (WEB_SEARCH_RE.test(prompt) && !RESEARCH_RE.test(prompt)) {
    category = "web_search";
    legacyTaskKind = "quick";
    legacyDomain = "research";
    recommendedRole = "researcher";
    confidence = 0.9;
    readOnly = true;
    requiresTools = true;
    reasons.push("Matched live web search lookup.");
  } else if (RESEARCH_RE.test(prompt)) {
    category = "research";
    legacyTaskKind = "reasoning";
    legacyDomain = "research";
    recommendedRole = "researcher";
    confidence = 0.87;
    readOnly = true;
    requiresTools = true;
    reasons.push("Matched multi-source research or comparison intent.");
  } else if (
    input.explicitMode === "plan" ||
    (PLANNING_RE.test(prompt) && !SMALL_CODE_CHANGE_RE.test(prompt))
  ) {
    category = "planning";
    legacyTaskKind = "reasoning";
    legacyDomain = isCodeContext ? "coding" : "general";
    recommendedRole = "architect";
    confidence = 0.9;
    readOnly = true;
    requiresTools = isCodeContext;
    reasons.push("Matched planning or architecture design request.");
  } else if (REPO_INVESTIGATION_RE.test(prompt)) {
    category = "repository_investigation";
    legacyTaskKind = "coding";
    legacyDomain = "coding";
    recommendedRole = "independent_reviewer";
    confidence = 0.9;
    readOnly = true;
    requiresTools = true;
    reasons.push("Matched read-only repository investigation.");
  } else if (
    CODE_QUESTION_RE.test(prompt) ||
    (explicitReadOnly && isCodeContext)
  ) {
    category = "read_only_code_question";
    legacyTaskKind = "coding";
    legacyDomain = "coding";
    recommendedRole = "routine_coding_worker";
    confidence = 0.88;
    readOnly = true;
    requiresTools =
      input.explicitMode !== "ask" && Boolean(input.hasProjectFolder);
    reasons.push("Matched read-only code explanation or review.");
  } else if (DEBUGGING_RE.test(prompt) && isCodeContext) {
    category = "debugging";
    legacyTaskKind = "coding";
    legacyDomain = "coding";
    recommendedRole = "recovery_specialist";
    confidence = 0.91;
    requiresTools = !readOnly;
    reasons.push("Matched debugging or root-cause investigation.");
  } else if (TESTING_RE.test(prompt) && isCodeContext) {
    category = "testing";
    legacyTaskKind = "coding";
    legacyDomain = "coding";
    recommendedRole = "verification_specialist";
    confidence = 0.9;
    requiresTools = !readOnly;
    reasons.push("Matched test authoring or verification request.");
  } else if (COMPLEX_ENGINEERING_RE.test(prompt) && isCodeContext) {
    category = "complex_engineering";
    legacyTaskKind = "coding";
    legacyDomain = "coding";
    recommendedRole = "complex_coding_worker";
    confidence = 0.89;
    requiresTools = !readOnly;
    reasons.push("Matched multi-file or complex engineering scope.");
  } else if (
    (SMALL_CODE_CHANGE_RE.test(prompt) && isCodeContext) ||
    input.explicitMode === "build"
  ) {
    category =
      prompt.length > 500 || COMPLEX_ENGINEERING_RE.test(prompt)
        ? "complex_engineering"
        : "small_code_change";
    legacyTaskKind = "coding";
    legacyDomain = "coding";
    recommendedRole =
      category === "complex_engineering"
        ? "complex_coding_worker"
        : "routine_coding_worker";
    confidence = 0.84;
    requiresTools = !readOnly;
    reasons.push(
      category === "complex_engineering"
        ? "Long or explicit build request mapped to complex engineering."
        : "Matched focused code change request.",
    );
  } else if (CASUAL_RE.test(prompt)) {
    category = "casual_conversation";
    legacyTaskKind = "quick";
    legacyDomain = "general";
    recommendedRole = "fast_assistant";
    confidence = 0.96;
    readOnly = true;
    reasons.push("Matched short greeting or casual acknowledgement.");
  } else if (
    prompt.length <= 160 &&
    !hasAttachments &&
    !lower.includes("```") &&
    !COMPLEX_ENGINEERING_RE.test(prompt)
  ) {
    category = "simple_question";
    legacyTaskKind = requiresVision ? "vision" : "quick";
    legacyDomain = "general";
    recommendedRole = "fast_assistant";
    confidence = 0.78;
    readOnly = true;
    reasons.push("Short standalone question without heavy tool context.");
  } else {
    category = isCodeContext ? "read_only_code_question" : "simple_question";
    legacyTaskKind = requiresVision
      ? "vision"
      : requiresLongContext
        ? "long_context"
        : isCodeContext
          ? "coding"
          : "general";
    legacyDomain = isCodeContext ? "coding" : "general";
    recommendedRole = isCodeContext
      ? "routine_coding_worker"
      : "general_assistant";
    confidence = 0.62;
    reasons.push(
      isCodeContext
        ? "Defaulted ambiguous code-context request safely to read-only."
        : "Defaulted general request to general assistant.",
    );
  }

  if (requiresVision && legacyTaskKind === "general") {
    legacyTaskKind = "vision";
    reasons.push("Image attachment requires vision-capable model.");
  } else if (requiresLongContext && legacyTaskKind === "general") {
    legacyTaskKind = "long_context";
    reasons.push("Large prompt or multiple attachments require long context.");
  }

  if (input.localOnly === true) {
    recommendedRole = "local_offline_assistant";
    reasons.push("Local-only constraint routes to local/offline assistant.");
  }

  return {
    category,
    confidence,
    legacyDomain,
    legacyTaskKind,
    readOnly,
    reasons,
    recommendedRole,
    requiresLongContext,
    requiresStructuredOutput,
    requiresTools,
    requiresVision,
  };
}
