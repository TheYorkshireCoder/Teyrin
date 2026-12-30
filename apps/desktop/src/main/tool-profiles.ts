/**
 * Focused adaptive tool profiles for desktop chat and coding sessions (Stage H2).
 *
 * Pure Node/TypeScript module (zero Electron imports) that maps chat mode,
 * session context, model locality/tier, and prompt intent onto a compact
 * task-focused tool profile, then trims offered tool schemas without inventing
 * unavailable tools or weakening `ask`/`plan` read-only guarantees.
 */
import { conversationWantsComputerControl } from "./computer-intent.js";
import { classifyTask, isWebsiteReviewRequest } from "./model-routes.js";

export type ToolProfileIdV1 =
  "inspect" | "implement" | "ui_debug" | "ship" | "full";

export type ToolProfileChatModeV1 = "ask" | "plan" | "build" | "orchestrate";

export type ToolProfileModelTierV1 = "fast" | "flagship" | "strong";

export interface ToolProfileDefinitionV1 {
  readonly id: ToolProfileIdV1;
  readonly description: string;
  /** Exact tool names in priority order (highest priority first). */
  readonly preferredTools: readonly string[];
  /** Prefix patterns (e.g. `browser.`, `git.`) included in priority order. */
  readonly preferredPrefixes?: readonly string[];
  /** Conditional prefixes included only when present and relevant or within cap. */
  readonly conditionalPrefixes?: readonly string[];
  /** Maximum number of tool schemas for focused filtering (Infinity for full). */
  readonly defaultMaxTools: number;
  /** Whether write/mutating tools are strictly disallowed by this profile. */
  readonly readOnly: boolean;
}

export interface ToolProfileRecentMessageV1 {
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
}

export type FollowUpTurnIntentV1 = "coding" | "connector" | "document" | "file";

export interface SelectAdaptiveToolProfileInputV1 {
  readonly chatMode: ToolProfileChatModeV1;
  readonly codingSessionActive: boolean;
  readonly prompt: string;
  readonly isLocalModel?: boolean;
  readonly modelTier?: ToolProfileModelTierV1;
  readonly hasAttachedFiles?: boolean;
  readonly hasActiveConnectedServices?: boolean;
  readonly recentMessages?: readonly ToolProfileRecentMessageV1[];
  readonly previousTurnSummary?: string;
}

export interface AdaptiveToolProfileDecisionV1 {
  readonly profileId: ToolProfileIdV1;
  readonly chatMode: ToolProfileChatModeV1;
  readonly readOnly: boolean;
  readonly isLocalModel: boolean;
  readonly reason: string;
  readonly maxTools?: number;
  readonly preferFiles?: boolean;
  readonly preferDocuments?: boolean;
  readonly preferConnectors?: boolean;
  readonly requiresFullCapabilityTier?: boolean;
  readonly detectedFollowUpIntent?: FollowUpTurnIntentV1;
}

export interface FilterToolsForProfileOptionsV1 {
  readonly prompt?: string;
  readonly maxLocalTools?: number;
  readonly recentMessages?: readonly ToolProfileRecentMessageV1[];
  readonly previousTurnSummary?: string;
}

export interface ConversationTurnIntentV1 {
  readonly hasCodingIntent: boolean;
  readonly hasConnectorIntent: boolean;
  readonly hasDocumentIntent: boolean;
  readonly hasFileWriteIntent: boolean;
  readonly hasFollowUpReference: boolean;
  readonly detectedFollowUpIntent?: FollowUpTurnIntentV1;
  readonly requiresFullCapabilityTier: boolean;
  readonly connectorPrefixes: readonly string[];
}

const DEFAULT_FOCUSED_MAX_TOOLS = 18;
const DEFAULT_LOCAL_CODING_MAX_TOOLS = 14;
const DEFAULT_LOCAL_GENERAL_MAX_TOOLS = 16;

const FILE_ESSENTIAL_TOOLS: readonly string[] = [
  "files.list",
  "files.read",
  "files.search",
  "files.view",
  // Offered only when there is a PDF and the talk is of measuring.
  "files.measure",
];

const DOCUMENT_ESSENTIAL_TOOLS: readonly string[] = [
  "documents.create",
  // Offered only in a conversation about a programme of work, or prices.
  "documents.programme",
  "documents.priced",
  "documents.compare_quotes",
  "documents.edit",
  // Offered only while the chat has a folder it may write in.
  "documents.save",
  "documents.read",
  "files.read",
  "files.list",
  "files.search",
  "files.view",
  "files.measure",
];

const CONNECTOR_FALLBACK_PREFIXES: readonly string[] = [
  "gmail.",
  "mail.",
  "outlook.",
  "calendar.",
  "notion.",
  "drive.",
  "sharepoint.",
];

const LOCAL_FULL_CORE_TOOLS: readonly string[] = [
  "files.list",
  "files.search",
  "files.read",
  "files.view",
  "files.measure",
  "workspace.search",
  "memory_search",
  "memory_save",
  "documents.read",
  "documents.programme",
  "documents.priced",
  "documents.compare_quotes",
  "documents.create",
  "documents.edit",
  "documents.save",
  "web.search",
  "web.fetch",
  "weather.forecast",
  "mail.list_accounts",
  "mail.search",
  "mail.read",
  "calendar.list_accounts",
  "calendar.list_all_events",
  "project.list_linked",
  "project.read_linked",
  "code.workspaces",
  "code.read",
  "code.lookup",
  "code.semantic_search",
  "code.definition",
  "agent.spawn_parallel",
];

/**
 * Exact repo tool names verified against `code-tools.ts`, `chat-tools.ts`,
 * `browser-tools.ts`, `web-research-session.ts`, `subagent-tools.ts`,
 * `project-linked-tools.ts`, and `deploy-tools.ts`.
 */
export const TOOL_PROFILE_DEFINITIONS_V1: Readonly<
  Record<ToolProfileIdV1, ToolProfileDefinitionV1>
> = {
  inspect: {
    defaultMaxTools: 16,
    description:
      "Read-only codebase exploration, diagnostics, git history, file search, memory lookup, and web research.",
    id: "inspect",
    preferredTools: [
      "code.read",
      "code.lookup",
      "code.glob",
      "code.grep",
      "code.semantic_search",
      "code.search",
      "code.symbols",
      "code.definition",
      "code.references",
      "code.diagnostics",
      "code.workspaces",
      "git.status",
      "git.diff",
      "git.log",
      "git.remote_status",
      "files.list",
      "files.read",
      "files.search",
      "workspace.search",
      "memory_search",
      "web.search",
      "web.fetch",
      "agent.spawn_parallel",
      "project.list_linked",
      "project.read_linked",
      "documents.read",
      "code.process_list",
      "code.process_output",
    ],
    readOnly: true,
  },
  implement: {
    defaultMaxTools: DEFAULT_FOCUSED_MAX_TOOLS,
    description:
      "Focused coding loop: read/search, targeted edits, diagnostics, test/command execution, and essential git status/diff.",
    id: "implement",
    preferredTools: [
      "code.read",
      "code.lookup",
      "code.edit",
      "code.replace",
      "code.glob",
      "code.grep",
      "code.semantic_search",
      "code.test",
      "code.diagnostics",
      "code.run",
      "code.symbols",
      "code.definition",
      "code.references",
      "code.delete",
      "code.move",
      "git.status",
      "git.diff",
      // The coding instructions ask for a commit in the worktree; without
      // this the model tries `git commit` in the sandbox copy, which has no
      // .git, and spends rounds working out why.
      "git.commit",
      "code.workspaces",
      "code.search",
      "files.read",
      "files.search",
      "memory_search",
      "agent.spawn_parallel",
      "files.list",
      "code.process_start",
      "code.process_output",
      "code.process_stop",
    ],
    readOnly: false,
  },
  ui_debug: {
    conditionalPrefixes: ["computer."],
    defaultMaxTools: DEFAULT_FOCUSED_MAX_TOOLS,
    description:
      "UI, CSS, DOM, and live browser/desktop inspection & debugging alongside targeted code edits and dev-server logs.",
    id: "ui_debug",
    preferredPrefixes: ["browser."],
    preferredTools: [
      "browser.open",
      "browser.read_page",
      "browser.screenshot",
      "browser.click",
      "browser.type",
      "browser.submit",
      "browser.fill_form",
      "browser.press_key",
      "browser.move",
      "browser.tabs",
      "browser.upload",
      "browser.download",
      "browser.close",
      "code.read",
      "code.lookup",
      "code.edit",
      "code.replace",
      "code.glob",
      "code.grep",
      "code.diagnostics",
      "code.test",
      "code.run",
      "code.process_start",
      "code.process_output",
      "code.process_stop",
      "git.diff",
      "files.read",
    ],
    readOnly: false,
  },
  ship: {
    defaultMaxTools: DEFAULT_FOCUSED_MAX_TOOLS,
    description:
      "Git branch/commit/push, GitHub PR/checks/release workflows, verification tests, and deploy tools when offered.",
    id: "ship",
    conditionalPrefixes: ["cloudflare.", "deploy."],
    preferredPrefixes: ["git.", "github."],
    preferredTools: [
      "git.status",
      "git.diff",
      "git.log",
      "git.branch",
      "git.checkout",
      "git.commit",
      "git.push",
      "git.pull",
      "git.fetch",
      "git.remote_status",
      "git.merge",
      "github.create_pull_request",
      "github.get_pr_checks",
      "github.merge_pull_request",
      "github.list_workflow_runs",
      "code.test",
      "code.diagnostics",
      "code.run",
      "code.read",
      "code.lookup",
      "github.create_release",
      "github.trigger_workflow",
      "github.list_prs",
      "code.workspaces",
    ],
    readOnly: false,
  },
  full: {
    defaultMaxTools: Number.POSITIVE_INFINITY,
    description:
      "Full offered toolset for general chat, connected services, office/document authoring, mail, and calendar workflows.",
    id: "full",
    preferredTools: LOCAL_FULL_CORE_TOOLS,
    readOnly: false,
  },
};

/**
 * Known mutating tools across the desktop runtime, including `memory_save`,
 * `memory_forget`, and `decision_record` which `founder-runtime.ts` excludes
 * in `ask`/`plan` modes even when tagged `effectClass: "read"`.
 */
const MUTATING_TOOL_NAMES = new Set<string>([
  "browser.click",
  "browser.download",
  "browser.fill_form",
  "browser.press_key",
  "browser.submit",
  "browser.type",
  "browser.upload",
  "calendar.create_event",
  "cloudflare.deploy_pages",
  "cloudflare.deploy_worker",
  "code.apply_patch",
  "code.clone",
  "code.delete",
  "code.edit",
  "code.export_artifacts",
  "code.export_to_host",
  "code.move",
  "code.network_process",
  "code.network_run",
  "code.process_start",
  "code.process_stop",
  "code.replace",
  "code.run",
  "code.test",
  "code.write",
  "computer.click",
  "computer.drag",
  "computer.key",
  "computer.open_app",
  "computer.scroll",
  "computer.steps",
  "computer.type",
  "decision_record",
  "deploy.netlify",
  "deploy.vercel",
  "documents.create",
  "documents.edit",
  "documents.priced",
  "documents.compare_quotes",
  "documents.programme",
  "documents.save",
  "git.branch",
  "git.checkout",
  "git.commit",
  "git.fetch",
  "git.merge",
  "git.pull",
  "git.push",
  "github.comment",
  "github.create_issue",
  "github.create_pull_request",
  "github.create_release",
  "github.merge_pull_request",
  "github.trigger_workflow",
  "gmail.create_draft",
  "gmail.send",
  "mail.send",
  "memory_forget",
  "memory_save",
  "notion.create_page",
  "outlook.create_draft",
  "outlook.create_event",
  "outlook.send_mail",
]);

const MUTATING_ACTION_PREFIX_RE =
  /^(?:write|edit|replace|delete|remove|create|update|send|post|push|commit|merge|deploy|submit|click|type|save|forget|record|apply_patch|stop|start|checkout|branch|clone|move|export_to_host|export_artifacts|trigger_workflow)(?:$|_)/i;

const MUTATING_ACTION_SUFFIX_RE =
  /_(?:write|edit|replace|delete|remove|create|update|send|post|push|commit|merge|deploy|submit|save|forget|record)$/i;

const READ_ACTION_PREFIX_RE =
  /^(?:get|list|read|search|find|fetch|show|check|inspect|view)_/i;

const STRONG_UI_DEBUG_RE =
  /\b(css|scss|sass|tailwind|dom|playwright|puppeteer|screenshot|localhost:\d+|127\.0\.0\.1:\d+|devtools|hydration|browser\.(?:open|read_page|screenshot|click|type|submit))\b/i;

const CODING_UI_DEBUG_RE =
  /\b(ui|ux|layout|responsive|flexbox|grid|viewport|modal|dialog|tooltip|sidebar|navbar|styling|overflow|z-index|align(?:ment)?|rendering|browser)\b/i;

const BROWSER_REQUEST_RE =
  /\b(?:browser control(?: tool)?|browser\.(?:open|read_page|screenshot)|(?:use|open|inspect|view|check|screenshot|capture)\b[^.!?\n]{0,100}\b(?:the |a |my |your |web )?browser\b|(?:use|open|go to|visit|look|check|read|find|search|fill|book|sign in|log in)\b[^.!?\n]{0,100}\b(?:in|using|with)\s+(?:my\s+|your\s+|the\s+|google\s+)*(?:browser|chrome)\b|use\s+(?:my\s+|google\s+)*chrome\b|(?:take|capture|grab|get)\b[^.!?\n]{0,60}\bscreenshots?\b)\b/iu;
const WEB_ADDRESS_RE =
  /\bhttps?:\/\/\S+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b(?::\d+)?(?:\/\S*)?/giu;
/** Steps on a page that reading its address cannot do. */
const PAGE_ACTION_RE =
  /\b(?:fill\s+(?:in|out)|click|sign\s+in|log\s+in|scroll|tick|submit\s+the\s+form)\b/iu;

export function requestsBrowserInspection(prompt: string): boolean {
  if (BROWSER_REQUEST_RE.test(prompt)) return true;
  // An address is full of full stops, which would end the sentence too early.
  const plain = prompt.replace(WEB_ADDRESS_RE, " page ");
  return (
    BROWSER_REQUEST_RE.test(plain) ||
    (/\bhttps?:\/\//iu.test(prompt) && PAGE_ACTION_RE.test(plain))
  );
}

const SHORT_BROWSER_CONFIRMATION_RE =
  /^(?:ok|okay|yes|yeah|yep|sure|go ahead|proceed|do (?:it|that)|option \d+|ok proceed(?: with \d+)?|try again|capture (?:them|the screenshots?|it)|screenshot(?:s)?)\b/iu;

function matchesRecentFollowUp(
  prompt: string,
  recentMessages: readonly ToolProfileRecentMessageV1[] | undefined,
  pattern: RegExp,
): boolean {
  if (!Array.isArray(recentMessages) || recentMessages.length === 0) {
    return false;
  }
  const hasRecentMatch = recentMessages
    .slice(-4)
    .some((entry) => pattern.test(entry.content));
  return hasRecentMatch && SHORT_BROWSER_CONFIRMATION_RE.test(prompt.trim());
}

export function requestsScreenshotFollowUp(
  prompt: string,
  recentMessages?: readonly ToolProfileRecentMessageV1[],
): boolean {
  if (/\bscreenshots?\b/iu.test(prompt)) return true;
  return matchesRecentFollowUp(prompt, recentMessages, /\bscreenshots?\b/iu);
}

export function requestsBrowserFollowUp(
  prompt: string,
  recentMessages?: readonly ToolProfileRecentMessageV1[],
): boolean {
  if (requestsBrowserInspection(prompt)) return true;
  return matchesRecentFollowUp(
    prompt,
    recentMessages,
    /\b(?:browser\.(?:open|read_page|screenshot)|(?:use|open|inspect|in)\s+(?:the\s+|web\s+)?browser|capture\b[^.!?\n]{0,60}\bscreenshots?|take\b[^.!?\n]{0,60}\bscreenshots?)\b/iu,
  );
}

const PICTURE_RE =
  /\b(?:media\.generate_image|(?:draw|paint|sketch|illustrate)\s+(?:me\s+)?(?:an?|the|my|some)\b|(?:generate|create|make|design|produce|edit|change|retouch|restyle|improve|turn)\b[^.!?\n]{0,60}\b(?:images?|pictures?|photos?|illustrations?|artwork|logos?|posters?|icons?|drawings?|portraits?))\b/iu;

/** "Make the background dark green", "bigger", "now without the hat". */
const PICTURE_CHANGE_RE =
  /^(?:(?:and|now|also|please|can you|could you|ok|okay|yes|great|nice|lovely|perfect|love it|thanks)\b[\s,.!]*)*(?:make|change|add|remove|take|put|use|try|turn|give|swap|replace|redo|move|crop|another|one more|again|bigger|smaller|darker|lighter|brighter|more|less|without|with|same|different|instead)\b/iu;

/** Asks for a picture to be made or changed, now or in a short follow-up. */
export function requestsPicture(
  prompt: string,
  recentMessages?: readonly ToolProfileRecentMessageV1[],
): boolean {
  return (
    PICTURE_RE.test(prompt) ||
    matchesRecentFollowUp(prompt, recentMessages, PICTURE_RE) ||
    (prompt.length <= 240 &&
      PICTURE_CHANGE_RE.test(prompt.trim()) &&
      (recentMessages ?? [])
        .slice(-10)
        .some((entry) => PICTURE_RE.test(entry.content)))
  );
}

const STRONG_SHIP_RE =
  /\b(git\s+(?:commit|push|pull|merge|branch|checkout|tag)|pull\s+request|open\s+(?:a\s+)?pr\b|create\s+(?:a\s+)?pr\b|merge\s+(?:the\s+)?pr\b|pr\s+checks|github\s+release|create\s+release|trigger\s+workflow|cloudflare\s+(?:pages|worker)|deploy\s+(?:to\s+)?(?:vercel|netlify|cloudflare|production|prod)|vercel|netlify)\b/i;

const CODING_SHIP_RE =
  /\b(commit|push|pull\s+request|\bpr\b|release|deploy|ship|cherry-pick|rebase)\b|\bmerge\b(?!\s+(?:two\s+)?(?:arrays?|objects?|lists?|maps?|sets?|pdfs?|documents?|tables?|cells?))/i;

const DEPLOY_INTENT_RE = /\b(deploy|vercel|netlify|cloudflare|pages|worker)\b/i;

const IMPLEMENT_SIGNAL_RE =
  /\b(fix|edit|implement|refactor|rewrite|add|create|update|modify|change|remove|delete|rename|move|migrate|patch|test|tests|unit\s+test|debug|solve|build|compile|typecheck|lint|wire|integrate|scaffold)\b/i;

/**
 * The job ends in something made or saved, even if it starts with "read" or
 * "check": "Read notes.txt and put the actions in actions.md".
 */
const PRODUCE_SIGNAL_RE =
  /\b(?:save|write|put|export|store|output|record|append|insert|convert|turn|combine|merge|split|generate|make|produce|draft|prepare|fill|replace|correct|clean|tidy|sort|format|translate|copy|extract|install|apply|mark|finish|complete|carry\s+on|go\s+ahead)\b|\b(?:to|into|as|called|named)\s+[`"']?[\w./-]*\w\.[a-z][a-z0-9]{0,4}\b/i;

const INSPECT_SIGNAL_RE =
  /\b(read|review|explain|inspect|audit|analyze|analyse|understand|summarize|summarise|trace|find|search|where\s+is|how\s+does|what\s+does|walk\s+through|check|list|show|describe)\b/i;

const CODE_CONTEXT_RE =
  /\b(code|codebase|repo|repository|workspace|function|class|method|module|package|typescript|javascript|python|rust|go|react|electron|component|test|tests|stack\s+trace|diff|commit|branch|pr|src\/|apps\/|packages\/)\b|\.(?:ts|tsx|js|jsx|mjs|cjs|css|scss|html|json|py|rs|go)\b/i;

const NON_CODING_GENERAL_RE =
  /\b(email|emails|gmail|outlook|inbox|calendar|meeting|meetings|event|events|schedule|weather|forecast|notion|drive|sharepoint|powerpoint|pptx|presentation|slides|slide\s*deck|deck|excel|xlsx|spreadsheet|word\s+doc(?:ument)?|docx|pdf|invoice|letter|memo)\b/i;

const DOCUMENT_ARTIFACT_RE =
  /\b(powerpoint|pptx|slide\s*deck|\d+-?slide\s+(?:deck|presentation)|slides|presentation|\bdeck\b|word\s+doc(?:ument)?|docx|spreadsheet|excel|xlsx|workbook|\bpdf\b|memo|proposal|whitepaper|handbook|brochure|fact\s+sheet|report)\b/i;

/** The documents a construction project runs on. */
export const CONSTRUCTION_DOCUMENT_RE =
  /\b(?:rfis?|technical\s+quer(?:y|ies)|wbs|work\s+breakdown\s+structure|rams|method\s+statements?|risk\s+assessments?|toolbox\s+talks?|site\s+(?:diary|diaries|instructions?)|variation\s+(?:order|notice|request|instruction|account)s?|early\s+warning(?:\s+notice)?s?|compensation\s+events?|delay\s+notices?|extension\s+of\s+time|inspection\s+(?:and|&)\s+test\s+plans?|(?:rfi|drawing|submittal|risk|snag(?:ging)?|change|defects?|issues?)\s+(?:register|log|list|schedule)s?|procurement\s+schedules?|bills?\s+of\s+quantities|scope\s+of\s+works?|meeting\s+minutes|handover\s+(?:file|pack))\b/iu;

/** Documents other trades run on, by the names their people use. */
export const TRADE_DOCUMENT_RE =
  /\b(?:tenders?|bid\s+(?:response|document)s?|(?:supplier|tender|security|pre[\s-]?qualification)\s+questionnaires?|ndas?|contracts?|agreements?|polic(?:y|ies)|tracked\s+changes|(?:inspection|condition|survey|audit|non[\s-]?conformance|ncr|8d|capa|downtime|scrap|production)\s+reports?|schedules?\s+of\s+(?:condition|repairs?|dilapidations)|dilapidations|inventor(?:y|ies)|check[\s-]?(?:in|out)\s+reports?|sops?|standard\s+operating\s+procedures?|work\s+instructions?|(?:control|inspection|food\s+safety|haccp)\s+plans?|haccp|p?fmea|management\s+accounts|cash\s?flows?|budgets?|break[\s-]?even|reconciliations?|aged\s+(?:debtors?|creditors?|receivables?|payables?)|allergen\s+(?:matrix|chart|list|sheet)|(?:recipe|dish|menu)\s+costings?|cleaning\s+schedules?|temperature\s+logs?|rotas?|(?:staff|shift)\s+rosters?)\b/iu;

/** A programme of work, by the names planners use for one and its software. */
const PROGRAMME_RE =
  /\b(?:gantt|critical\s+path|(?:ms|microsoft)[\s-]*project|project\s+(?:xml|file\s+for\s+project)|power\s?project|asta|primavera|p6|xer|programme|wbs|work\s+breakdown\s+structure|(?:construction|build(?:ing)?|contract|master|baseline|tender|works|site|project|target)\s+(?:program|schedule|timeline)|program(?:me)?\s+of\s+works?)\b/iu;

/** The same in other languages, matched anywhere: many don't space words. */
const PROGRAMME_WORLD_RE =
  /(?:bauzeiten|terminplan|bauablauf|netzplan|cronograma|programa\s+de\s+obra|planning\s+(?:de\s+|des\s+|du\s+)?(?:travaux|chantier)|calendrier\s+(?:des\s+)?travaux|chemin\s+critique|cronoprogramma|programma\s+lavori|bouwplanning|harmonogram|framdriftsplan|tidsplan|tidplan|aikataulu|ütemterv|grafic\s+de\s+execuție|iş\s+program|tiến\s+độ|jadwal\s+(?:proyek|pelaksanaan)|jadual\s+(?:kerja|projek)|календарн\S*\s+план|график\s+(?:работ|строительств)|графік\s+робіт|χρονοδι[αά]γραμμα|جدول\s*زمني|الجدول\s+الزمني|برنامج\s+(?:العمل|المشروع|الأعمال)|לוח\s+זמנים|زمان‌?بندی|कार्य\s*योजना|निर्माण\s+कार्यक्रम|แผนงาน|进度|進度|甘特|工程表|工期|ガント|공정표|공정\s*계획|간트)/iu;

/** Documents made of prices and sums. */
const PRICES_RE =
  /\b(?:invoices?|invoicing|quote\s+(?:for|to|them|him|her|template)|(?:an?|the|my|our|this|that|new|sales|price|client|customer|formal|written|detailed)\s+quotes?|quotations?|estimates?|credit\s+notes?|purchase\s+orders?|pro[\s-]?forma|(?:applications?|requests?)\s+for\s+payment|payment\s+(?:applications?|claims?|certificates?)|progress\s+(?:claims?|billing)|interim\s+(?:applications?|valuations?|payments?)|final\s+account|(?:priced?|pricing|unpriced)\s+(?:schedules?|bills?|lists?|up|this|the)|(?:schedule|bill)s?\s+of\s+(?:quantit(?:y|ies)|rates|values)|boqs?|bqs?|cost\s+(?:plan|estimate|breakdown)s?|tender\s+(?:price|sum)s?|retention|valuations?|bill\s+(?:the|my|a|our)\s+(?:client|customer))\b/iu;
/** "A professional one-page quote... VAT at 20%", but not "a famous quote". */
const PRICED_QUOTE_RE =
  /\bquotes?\b(?=[\s\S]{0,400}?(?:[£$€]\s?\d|\b(?:vat|gst|sales\s+tax|subtotals?|unit\s+prices?|line\s+totals?)\b))/iu;
const PRICES_WORLD_RE =
  /(?:rechnung|angebot|kostenvoranschlag|leistungsverzeichnis|gutschrift|bestellung|abschlagsrechnung|(?<!manu)factur|presupuesto|cotizaci[oó]n|mediciones|certificaci[oó]n\s+de\s+obra|orden\s+de\s+compra|\bdevis\b|bon\s+de\s+commande|situation\s+de\s+travaux|métré|bordereau\s+(?:de|des)\s+prix|preventivo|fattura|computo\s+metrico|ordine\s+(?:di\s+)?acquisto|or[cç]amento|fatura|mapa\s+de\s+quantidades|planilha\s+(?:de\s+)?quantitativos|pedido\s+de\s+compra|offerte|factuur|meetstaat|hoeveelhedenstaat|faktur|faktúr|faktura|offert|tilbud|tarjous|lasku|przedmiar|kosztorys|rozpočet|cenová\s+nabídka|nabídk|számla|árajánlat|ofert[aăe]|deviz|teklif|keşif|metraj|hóa\s+đơn|báo\s+giá|dự\s+toán|penawaran|tagihan|sebut\s*harga|invois|ankara\s+ya\s+malipo|makadirio|счет|счёт|накладн|смет|коммерческ\S*\s+предложени|рахунок|кошторис|оферта|τιμολ[οό]γιο|προσφορ[αά]|προμ[εέ]τρηση|فاتورة|فواتير|عرض\s+(?:سعر|أسعار)|جدول\s+الكميات|مستخلص|أمر\s+شراء|חשבונית|הצעת\s+מחיר|כתב\s+כמויות|فاکتور|پیش‌?فاکتور|بل\s+آف|इनवॉइस|चालान|कोटेशन|बिल|দরপত্র|চালান|விலைப்பட்டியல்|ใบแจ้งหนี้|ใบเสนอราคา|发票|發票|报价|報價|工程量|采购单|請求書|见积|見積|発注書|納品書|数量表|견적|청구서|세금계산서|내역서|발주서)/iu;

/** Taking sizes or quantities off a drawing. */
const MEASURING_RE =
  /\b(?:measur\w*|take[\s-]?offs?|taking\s+off|quantit(?:y|ies)|boqs?|bqs?|floor\s+areas?|square\s+(?:met(?:re|er)s?|feet|footage)|sq\.?\s*(?:m|ft)|m2|m²|gross\s+internal|(?:the\s+)?(?:area|length|perimeter|size)s?\s+of|how\s+(?:long|wide|big|large|far|many|much)|estimat\w*|price\s+(?:this|the|up)|quote|scale)\b/iu;
const MEASURING_WORLD_RE =
  /(?:aufma(?:ß|ss)|fläche|massenermittlung|leistungsverzeichnis|medir|medici[oó]n|medição|superficie|superfície|surface|métré|mesur|misur|computo\s+metrico|oppervlakte|opmeten|powierzchni|przedmiar|plocha|výměr|terület|suprafaț|metraj|alan(?:ı|ını)\b|ölç|diện\s+tích|khối\s+lượng|luas|ukur|площад|измер|объ[её]м|площ|εμβαδ|μέτρ|προμέτρηση|مساحة|قياس|كميات|שטח|מדיד|کمیت|متراژ|क्षेत्रफल|माप|พื้นที่|วัด|面积|面積|测量|測量|工程量|寸法|数量|면적|물량|치수)/iu;

function recentlyOrNow(
  matches: (text: string) => boolean,
  prompt: string,
  recentMessages: readonly ToolProfileRecentMessageV1[] | undefined,
): boolean {
  return (
    matches(prompt) ||
    (recentMessages ?? []).slice(-6).some(({ content }) => matches(content))
  );
}

const aboutProgramme = (text: string) =>
  PROGRAMME_RE.test(text) || PROGRAMME_WORLD_RE.test(text);
const aboutPrices = (text: string) =>
  PRICES_RE.test(text) ||
  PRICED_QUOTE_RE.test(text) ||
  PRICES_WORLD_RE.test(text);

/** Whether the conversation is about building or changing a programme. */
export function concernsProgramme(
  prompt: string,
  recentMessages?: readonly ToolProfileRecentMessageV1[],
): boolean {
  return recentlyOrNow(aboutProgramme, prompt, recentMessages);
}

/** Whether it is about a quote, invoice, payment or bill of quantities. */
export function concernsPrices(
  prompt: string,
  recentMessages?: readonly ToolProfileRecentMessageV1[],
): boolean {
  return recentlyOrNow(aboutPrices, prompt, recentMessages);
}

/** Whether it is about sizes or quantities, for when a drawing is attached. */
export function concernsMeasuring(
  prompt: string,
  recentMessages?: readonly ToolProfileRecentMessageV1[],
): boolean {
  return recentlyOrNow(
    (text) => MEASURING_RE.test(text) || MEASURING_WORLD_RE.test(text),
    prompt,
    recentMessages,
  );
}

const DOCUMENT_CREATION_VERB_RE =
  /\b(create|make|build|generate|write|draft|produce|prepare|put\s+together|turn\s+(?:that|this|it|those|them|the\s+above)\s+into|convert\s+(?:that|this|it|those|them)\s+(?:to|into)|export|format\s+(?:that|this|it)\s+as|save\s+(?:that|this|it)\s+as|edit|update|revise)\b/i;

const FILE_WRITE_ACTION_RE =
  /\b(save|write|export|output|store|download)\s+(?:that|this|it|those|them|the\s+(?:above|result|summary|report|table|output|draft|notes))\s+(?:to|as|in(?:to)?)\s+(?:a\s+)?(?:file|document|doc|docx|pdf|pptx|xlsx|csv|json|markdown|md|txt)\b/i;

const CONNECTOR_ACTION_RE =
  /\b(email\s+(?:that|this|it|them|to\b)|send\s+(?:that|this|it|an?\s+email|a\s+message|the\s+(?:email|draft|summary|report|deck|doc))|forward\s+(?:that|this|it)|reply\s+to\s+(?:that|this|it|the\s+email)|draft\s+(?:an?\s+)?email|gmail|outlook|mail\.|calendar|schedule\s+(?:a\s+)?(?:meeting|call|event|that|this|it)|put\s+(?:that|this|it)\s+on\s+(?:my\s+)?calendar|notion|google\s+drive|onedrive|sharepoint|post\s+(?:that|this|it)\s+to\s+slack)\b/i;

const FOLLOW_UP_REFERENCE_RE =
  /\b(that|this|it|those|them|above|from\s+(?:that|this|above)|the\s+(?:previous|last|earlier|above)\s+(?:answer|reply|response|analysis|summary|draft|plan|code|file|bug|error|issue|test|deck|doc|document|email|list|table|output|numbers?))\b/i;

const CODING_FOLLOW_UP_ACTION_RE =
  /\b(fix|patch|edit|refactor|implement|update|apply|rewrite|debug|resolve|clean\s+up|add\s+tests?\s+for|write\s+tests?\s+for|run\s+tests?\s+(?:on|for))\s+(?:that|this|it|those|them|the\s+(?:bug|error|issue|failure|file|code|function|test|tests))\b/i;

const RECENT_CODE_CONTEXT_RE =
  /\b(code|codebase|repo|repository|workspace|function|class|method|module|typescript|javascript|python|rust|go|react|electron|component|unit\s+test|failing\s+test|stack\s+trace|type\s+error|bug|diff|commit|branch|src\/|apps\/|packages\/)\b|```|\.(?:ts|tsx|js|jsx|mjs|cjs|css|scss|html|json|py|rs|go)\b/i;

const RECENT_DOCUMENT_CONTEXT_RE =
  /\b(powerpoint|pptx|slide\s*deck|slides|presentation|word\s+doc|docx|spreadsheet|excel|xlsx|pdf|report|proposal|brief|summary|comparison|table|programme|gantt)\b/i;

const RECENT_CONNECTOR_CONTEXT_RE =
  /\b(email|gmail|outlook|inbox|calendar|meeting|event|notion|google\s+drive|onedrive|sharepoint)\b/i;

const DEPLOY_TOOL_NAMES = new Set<string>([
  "cloudflare.list_projects",
  "cloudflare.deploy_pages",
  "cloudflare.deploy_worker",
  "deploy.vercel",
  "deploy.netlify",
]);

function extractRecentContextText(
  recentMessages?: readonly ToolProfileRecentMessageV1[],
  previousTurnSummary?: string,
): string {
  const parts: string[] = [];
  if (previousTurnSummary?.trim()) {
    parts.push(previousTurnSummary.trim().slice(0, 1_200));
  }
  if (recentMessages && recentMessages.length > 0) {
    const tail = recentMessages.slice(-6);
    for (const message of tail) {
      const text = message.content.trim();
      if (text) {
        parts.push(text.slice(0, 800));
      }
    }
  }
  return parts.join("\n");
}

function detectConnectorPrefixes(text: string): readonly string[] {
  const prefixes = new Set<string>();
  if (
    /\b(email|e-mail|mail|inbox|send\s+(?:that|this|it)|forward\s+(?:that|this|it))\b/i.test(
      text,
    )
  ) {
    prefixes.add("gmail.");
    prefixes.add("mail.");
    prefixes.add("outlook.");
  }
  if (/\bgmail\b/i.test(text)) {
    prefixes.add("gmail.");
    prefixes.add("mail.");
  }
  if (/\boutlook\b/i.test(text)) {
    prefixes.add("outlook.");
    prefixes.add("mail.");
  }
  if (
    /\b(calendar|meeting|meetings|invite|schedule|event|events)\b/i.test(text)
  ) {
    prefixes.add("calendar.");
    prefixes.add("outlook.");
  }
  if (/\bnotion\b/i.test(text)) {
    prefixes.add("notion.");
  }
  if (/\b(google\s+drive|drive|onedrive|sharepoint)\b/i.test(text)) {
    prefixes.add("drive.");
    prefixes.add("sharepoint.");
    prefixes.add("google.");
    prefixes.add("microsoft.");
  }
  if (
    /\b(slack|jira|confluence|asana|hubspot|stripe|sentry|figma)\b/i.test(text)
  ) {
    const matches = text.matchAll(
      /\b(slack|jira|confluence|asana|hubspot|stripe|sentry|figma)\b/gi,
    );
    for (const match of matches) {
      const name = match[1]?.toLowerCase();
      if (name) {
        prefixes.add(`${name}.`);
        prefixes.add(`mcp.${name}.`);
      }
    }
  }
  return [...prefixes];
}

/**
 * Classifies current + follow-up document, file-writing, connector, and coding
 * intent using both the current prompt and recent conversation turns.
 */
export function analyzeConversationTurnIntent(input: {
  readonly prompt: string;
  readonly codingSessionActive?: boolean;
  readonly recentMessages?: readonly ToolProfileRecentMessageV1[];
  readonly previousTurnSummary?: string;
}): ConversationTurnIntentV1 {
  const prompt = input.prompt.trim();
  const recentContext = extractRecentContextText(
    input.recentMessages,
    input.previousTurnSummary,
  );
  const hasFollowUpReference =
    FOLLOW_UP_REFERENCE_RE.test(prompt) ||
    (recentContext.length > 0 &&
      prompt.length <= 140 &&
      /\b(it|that|this|them|those)\b/i.test(prompt));

  const hasExplicitDocumentCreation =
    (DOCUMENT_ARTIFACT_RE.test(prompt) ||
      aboutProgramme(prompt) ||
      aboutPrices(prompt) ||
      CONSTRUCTION_DOCUMENT_RE.test(prompt) ||
      TRADE_DOCUMENT_RE.test(prompt)) &&
    (DOCUMENT_CREATION_VERB_RE.test(prompt) ||
      /\b(\d+-?slide|slide\s*deck|powerpoint|pptx|word\s+doc|docx|spreadsheet|xlsx)\b/i.test(
        prompt,
      ));
  const hasFollowUpDocumentContinuation =
    !hasExplicitDocumentCreation &&
    hasFollowUpReference &&
    (RECENT_DOCUMENT_CONTEXT_RE.test(recentContext) ||
      CONSTRUCTION_DOCUMENT_RE.test(recentContext) ||
      TRADE_DOCUMENT_RE.test(recentContext)) &&
    /\b(add\s+a\s+slide|update|edit|revise|expand|shorten|export|save|regenerate|remake|turn\s+(?:that|this|it)\s+into)\b/i.test(
      prompt,
    );
  const hasDocumentIntent =
    hasExplicitDocumentCreation || hasFollowUpDocumentContinuation;

  const hasFileWriteIntent = FILE_WRITE_ACTION_RE.test(prompt);

  const hasExplicitConnectorIntent = CONNECTOR_ACTION_RE.test(prompt);
  const hasFollowUpConnectorIntent =
    !hasExplicitConnectorIntent &&
    hasFollowUpReference &&
    RECENT_CONNECTOR_CONTEXT_RE.test(recentContext) &&
    /\b(send|reply|forward|schedule|book|add|save|update|post|share)\b/i.test(
      prompt,
    );
  const hasConnectorIntent =
    hasExplicitConnectorIntent || hasFollowUpConnectorIntent;

  const hasDirectCodeContext = CODE_CONTEXT_RE.test(prompt);
  const hasFollowUpCodingIntent =
    CODING_FOLLOW_UP_ACTION_RE.test(prompt) &&
    (input.codingSessionActive === true ||
      hasDirectCodeContext ||
      RECENT_CODE_CONTEXT_RE.test(recentContext));
  const hasCodingIntent =
    hasFollowUpCodingIntent ||
    (hasDirectCodeContext && IMPLEMENT_SIGNAL_RE.test(prompt)) ||
    (input.codingSessionActive === true &&
      !hasDocumentIntent &&
      !hasConnectorIntent &&
      !hasFileWriteIntent &&
      IMPLEMENT_SIGNAL_RE.test(prompt));

  let detectedFollowUpIntent: FollowUpTurnIntentV1 | undefined;
  if (hasFollowUpReference || recentContext.length > 0) {
    if (
      hasDocumentIntent &&
      (hasFollowUpReference || hasFollowUpDocumentContinuation)
    ) {
      detectedFollowUpIntent = "document";
    } else if (hasFileWriteIntent) {
      detectedFollowUpIntent = "file";
    } else if (
      hasConnectorIntent &&
      (hasFollowUpReference || hasFollowUpConnectorIntent)
    ) {
      detectedFollowUpIntent = "connector";
    } else if (hasFollowUpCodingIntent) {
      detectedFollowUpIntent = "coding";
    }
  }

  const connectorPrefixes = detectConnectorPrefixes(
    hasConnectorIntent ? `${prompt}\n${recentContext}` : prompt,
  );

  const requiresFullCapabilityTier =
    hasDocumentIntent ||
    hasFileWriteIntent ||
    hasConnectorIntent ||
    hasCodingIntent;

  return {
    connectorPrefixes,
    ...(detectedFollowUpIntent ? { detectedFollowUpIntent } : {}),
    hasCodingIntent,
    hasConnectorIntent,
    hasDocumentIntent,
    hasFileWriteIntent,
    hasFollowUpReference,
    requiresFullCapabilityTier,
  };
}

/**
 * Exact allowlist of Teyrin's internal Office/artifact document generation and
 * revision tools. These write strictly to Teyrin's isolated artifact store and
 * never modify host repositories, run host shell commands, or send external
 * messages, so they are safe to allow in plain Chat (`ask`) mode.
 */
export const ARTIFACT_CREATION_SAFE_TOOL_NAMES_V1: ReadonlySet<string> =
  new Set<string>([
    "documents.create",
    "documents.edit",
    "documents.priced",
    "documents.compare_quotes",
    "documents.programme",
    "documents.read",
  ]);

/**
 * Actions on this computer that plain Chat (`ask`) mode may offer when the
 * owner asks for them: computer control, Teyrin's own browser and scheduling
 * a task. Every one of them waits for an approval card that shows exactly
 * what will happen (Rule 3); none edits a repository or runs a shell command.
 * Plan mode and the read-only inspect profile still leave them out.
 */
const CHAT_MODE_APPROVED_ACTION_PREFIXES: readonly string[] = [
  "computer.",
  "browser.",
];
const CHAT_MODE_APPROVED_ACTION_NAMES: ReadonlySet<string> = new Set([
  "automations.schedule",
]);

export function isChatModeApprovedActionTool(tool: {
  readonly name: string;
}): boolean {
  return (
    CHAT_MODE_APPROVED_ACTION_NAMES.has(tool.name) ||
    CHAT_MODE_APPROVED_ACTION_PREFIXES.some((prefix) =>
      tool.name.startsWith(prefix),
    )
  );
}

/**
 * Returns true ONLY for Teyrin's internal artifact/Office document generation
 * and revision tools (`documents.create`, `documents.edit`, `documents.read`).
 */
export function isArtifactCreationSafeTool(tool: {
  readonly name: string;
}): boolean {
  return ARTIFACT_CREATION_SAFE_TOOL_NAMES_V1.has(tool.name);
}

/**
 * Returns true if the tool is safe to expose in read-only (`ask` / `plan` /
 * `inspect`) contexts.
 */
export function isReadOnlySafeTool(tool: {
  readonly name: string;
  readonly effectClass?: unknown;
}): boolean {
  if (tool.effectClass === "write") {
    return false;
  }
  if (MUTATING_TOOL_NAMES.has(tool.name)) {
    return false;
  }
  if (tool.effectClass !== "read") {
    const lastDot = tool.name.lastIndexOf(".");
    const action = lastDot >= 0 ? tool.name.slice(lastDot + 1) : tool.name;
    if (MUTATING_ACTION_PREFIX_RE.test(action)) {
      return false;
    }
    if (
      !READ_ACTION_PREFIX_RE.test(action) &&
      MUTATING_ACTION_SUFFIX_RE.test(action)
    ) {
      return false;
    }
  }
  return true;
}

function buildDecision(
  profileId: ToolProfileIdV1,
  input: SelectAdaptiveToolProfileInputV1,
  reason: string,
  extras?: {
    readonly detectedFollowUpIntent?: FollowUpTurnIntentV1;
    readonly preferConnectors?: boolean;
    readonly preferDocuments?: boolean;
    readonly preferFiles?: boolean;
    readonly requiresFullCapabilityTier?: boolean;
  },
): AdaptiveToolProfileDecisionV1 {
  const isLocalModel = input.isLocalModel === true;
  const isReadOnlyMode = input.chatMode === "ask" || input.chatMode === "plan";
  const profileDef = TOOL_PROFILE_DEFINITIONS_V1[profileId];
  const readOnly = isReadOnlyMode || profileDef.readOnly;

  let maxTools: number | undefined;
  if (profileId === "full") {
    maxTools = isLocalModel ? DEFAULT_LOCAL_GENERAL_MAX_TOOLS : undefined;
  } else {
    maxTools = isLocalModel
      ? Math.min(profileDef.defaultMaxTools, DEFAULT_LOCAL_CODING_MAX_TOOLS)
      : profileDef.defaultMaxTools;
  }

  const preferFiles =
    input.hasAttachedFiles === true || extras?.preferFiles === true;

  return {
    chatMode: input.chatMode,
    ...(extras?.detectedFollowUpIntent
      ? { detectedFollowUpIntent: extras.detectedFollowUpIntent }
      : {}),
    isLocalModel,
    ...(maxTools !== undefined ? { maxTools } : {}),
    ...(extras?.preferConnectors ? { preferConnectors: true } : {}),
    ...(extras?.preferDocuments ? { preferDocuments: true } : {}),
    ...(preferFiles ? { preferFiles: true } : {}),
    profileId,
    readOnly,
    reason,
    ...(extras?.requiresFullCapabilityTier
      ? { requiresFullCapabilityTier: true }
      : {}),
  };
}

/**
 * Chooses the narrowest effective tool profile for the current mode, workspace
 * state, prompt intent (including recent conversation context for follow-ups),
 * and model locality.
 */
export function selectAdaptiveToolProfile(
  input: SelectAdaptiveToolProfileInputV1,
): AdaptiveToolProfileDecisionV1 {
  const prompt = input.prompt.trim();
  const isReadOnlyMode = input.chatMode === "ask" || input.chatMode === "plan";
  const hasCodeContext = CODE_CONTEXT_RE.test(prompt);
  const hasInspectSignal = INSPECT_SIGNAL_RE.test(prompt);
  const hasImplementSignal = IMPLEMENT_SIGNAL_RE.test(prompt);
  const onlyLooks =
    hasInspectSignal && !hasImplementSignal && !PRODUCE_SIGNAL_RE.test(prompt);
  const hasNonCodingSignal = NON_CODING_GENERAL_RE.test(prompt);
  const turnIntent = analyzeConversationTurnIntent({
    codingSessionActive: input.codingSessionActive,
    ...(input.previousTurnSummary !== undefined
      ? { previousTurnSummary: input.previousTurnSummary }
      : {}),
    prompt,
    ...(input.recentMessages !== undefined
      ? { recentMessages: input.recentMessages }
      : {}),
  });
  const intentExtras = {
    ...(turnIntent.detectedFollowUpIntent
      ? { detectedFollowUpIntent: turnIntent.detectedFollowUpIntent }
      : {}),
    ...(turnIntent.hasConnectorIntent ? { preferConnectors: true } : {}),
    ...(turnIntent.hasDocumentIntent || turnIntent.hasFileWriteIntent
      ? { preferDocuments: true, preferFiles: true }
      : {}),
    ...(turnIntent.requiresFullCapabilityTier
      ? { requiresFullCapabilityTier: true }
      : {}),
  };

  if (isReadOnlyMode) {
    if (
      input.chatMode === "ask" &&
      (turnIntent.hasDocumentIntent || turnIntent.hasFileWriteIntent) &&
      !hasCodeContext
    ) {
      return buildDecision(
        "full",
        input,
        turnIntent.detectedFollowUpIntent
          ? `Chat mode follow-up ${turnIntent.detectedFollowUpIntent} creation/export request keeps artifact document tools`
          : "Chat mode document creation/export request keeps artifact document tools",
        {
          ...intentExtras,
          preferDocuments: true,
          preferFiles: true,
          requiresFullCapabilityTier: true,
        },
      );
    }
    if (
      (turnIntent.hasDocumentIntent || turnIntent.hasConnectorIntent) &&
      !input.codingSessionActive &&
      !hasCodeContext
    ) {
      return buildDecision(
        "full",
        input,
        `${input.chatMode} mode on document/connector query uses read-only filtered full profile`,
        intentExtras,
      );
    }
    if (
      input.codingSessionActive ||
      hasCodeContext ||
      (hasInspectSignal && !hasNonCodingSignal)
    ) {
      return buildDecision(
        "inspect",
        input,
        `${input.chatMode} mode restricts session to read-only inspection tools`,
        intentExtras,
      );
    }
    return buildDecision(
      "full",
      input,
      `${input.chatMode} mode on non-coding query uses read-only filtered full profile`,
      intentExtras,
    );
  }

  // Document creation, file-writing, and connector actions (initial or follow-up)
  // MUST keep full document/connector tools available and never fall into a
  // coding-only or compact profile unless explicit code edits are also requested.
  if (
    (turnIntent.hasDocumentIntent || turnIntent.hasFileWriteIntent) &&
    !hasCodeContext
  ) {
    return buildDecision(
      "full",
      input,
      turnIntent.detectedFollowUpIntent
        ? `Follow-up ${turnIntent.detectedFollowUpIntent} creation/export request matched full profile with document tools`
        : "Document creation/export request matched full profile with document tools",
      {
        ...intentExtras,
        preferDocuments: true,
        preferFiles: true,
        requiresFullCapabilityTier: true,
      },
    );
  }

  if (turnIntent.hasConnectorIntent && !hasCodeContext) {
    return buildDecision(
      "full",
      input,
      turnIntent.detectedFollowUpIntent
        ? "Follow-up connector action request matched full profile with connector tools"
        : "Connector action request matched full profile with connector tools",
      {
        ...intentExtras,
        preferConnectors: true,
        requiresFullCapabilityTier: true,
      },
    );
  }

  const wantsUiDebug =
    STRONG_UI_DEBUG_RE.test(prompt) ||
    (input.codingSessionActive && CODING_UI_DEBUG_RE.test(prompt));
  if (wantsUiDebug) {
    return buildDecision(
      "ui_debug",
      input,
      "UI/CSS/DOM/browser debugging intent matched ui_debug profile",
      { ...intentExtras, requiresFullCapabilityTier: true },
    );
  }

  const wantsShip =
    STRONG_SHIP_RE.test(prompt) ||
    (input.codingSessionActive && CODING_SHIP_RE.test(prompt));
  if (wantsShip) {
    return buildDecision(
      "ship",
      input,
      "Git/PR/release/deploy intent matched ship profile",
      { ...intentExtras, requiresFullCapabilityTier: true },
    );
  }

  // Follow-up coding request ("fix that", "patch it", "add tests for that")
  // referencing recent code discussion routes directly to implement even when
  // no coding session flag was set yet.
  if (turnIntent.detectedFollowUpIntent === "coding") {
    return buildDecision(
      "implement",
      input,
      "Follow-up coding implementation intent from recent context matched implement profile",
      { ...intentExtras, requiresFullCapabilityTier: true },
    );
  }

  if (input.codingSessionActive) {
    if (hasNonCodingSignal && !hasCodeContext && !hasImplementSignal) {
      return buildDecision(
        "full",
        input,
        "Non-coding connector/office request inside coding workspace uses general profile",
        intentExtras,
      );
    }
    if (onlyLooks) {
      return buildDecision(
        "inspect",
        input,
        "Read/review/explain coding prompt matched inspect profile",
        intentExtras,
      );
    }
    return buildDecision(
      "implement",
      input,
      `Active coding session in ${input.chatMode} mode matched implement profile`,
      { ...intentExtras, requiresFullCapabilityTier: true },
    );
  }

  if (hasCodeContext && hasImplementSignal) {
    return buildDecision(
      "implement",
      input,
      "Coding implementation intent matched implement profile",
      { ...intentExtras, requiresFullCapabilityTier: true },
    );
  }

  if (hasCodeContext && onlyLooks) {
    return buildDecision(
      "inspect",
      input,
      "Code inspection intent matched inspect profile",
      intentExtras,
    );
  }

  const localSuffix =
    input.isLocalModel === true ? " (trimmed core subset for local model)" : "";
  return buildDecision(
    "full",
    input,
    `General chat/connector/office task matched full profile${localSuffix}`,
    intentExtras,
  );
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractPromptExplicitMentions(prompt: string | undefined): {
  readonly exactRegexes: Map<string, RegExp>;
  readonly explicitPrefixes: readonly string[];
  readonly wantsDeploy: boolean;
} {
  const trimmed = prompt?.trim() ?? "";
  if (!trimmed) {
    return {
      exactRegexes: new Map(),
      explicitPrefixes: [],
      wantsDeploy: false,
    };
  }

  const prefixSet = new Set<string>();
  const prefixMatches = trimmed.matchAll(
    /(?:^|[^a-z0-9_])([a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*\.)\*?/gi,
  );
  for (const match of prefixMatches) {
    const raw = match[1]?.toLowerCase();
    if (raw) {
      prefixSet.add(raw);
    }
  }

  const underscoreMatches = trimmed.matchAll(
    /(?:^|[^a-z0-9_])([a-z][a-z0-9]*_)\*/gi,
  );
  for (const match of underscoreMatches) {
    const raw = match[1]?.toLowerCase();
    if (raw) {
      prefixSet.add(raw);
    }
  }

  return {
    exactRegexes: new Map(),
    explicitPrefixes: [...prefixSet],
    wantsDeploy: DEPLOY_INTENT_RE.test(trimmed),
  };
}

function isExplicitlyMentionedInPrompt(
  toolName: string,
  prompt: string | undefined,
  mentions: ReturnType<typeof extractPromptExplicitMentions>,
): boolean {
  if (!prompt || prompt.trim().length === 0) {
    return false;
  }
  const lowerTool = toolName.toLowerCase();
  for (const prefix of mentions.explicitPrefixes) {
    if (lowerTool.startsWith(prefix)) {
      return true;
    }
  }
  let exactRe = mentions.exactRegexes.get(lowerTool);
  if (!exactRe) {
    exactRe = new RegExp(
      `(?:^|[^a-z0-9_.])${escapeRegex(toolName)}(?=$|[^a-z0-9_.])`,
      "i",
    );
    mentions.exactRegexes.set(lowerTool, exactRe);
  }
  return exactRe.test(prompt);
}

function resolveMaxToolsCap(
  decision: AdaptiveToolProfileDecisionV1,
  profile: ToolProfileDefinitionV1,
  options?: FilterToolsForProfileOptionsV1,
): number {
  const explicitLocalCap =
    options?.maxLocalTools !== undefined
      ? Math.max(1, Math.floor(options.maxLocalTools))
      : undefined;

  if (decision.profileId === "full") {
    if (explicitLocalCap !== undefined) {
      return explicitLocalCap;
    }
    if (decision.isLocalModel) {
      return decision.maxTools ?? DEFAULT_LOCAL_GENERAL_MAX_TOOLS;
    }
    return decision.maxTools ?? profile.defaultMaxTools;
  }

  const baseCap = decision.maxTools ?? profile.defaultMaxTools;
  if (explicitLocalCap !== undefined) {
    return Math.min(baseCap, explicitLocalCap);
  }
  return baseCap;
}

/**
 * Filters `tools` down to the selected profile's task-relevant schemas while:
 * 1. Strictly enforcing `ask`/`plan`/inspect read-only safety.
 * 2. Preserving any eligible tool explicitly mentioned by name or prefix in `options.prompt`.
 * 3. Capping focused profiles (and local-model general queries) to a compact schema set.
 */
export function filterToolsForProfile<T extends { readonly name: string }>(
  tools: readonly T[],
  decision: AdaptiveToolProfileDecisionV1,
  options?: FilterToolsForProfileOptionsV1,
): readonly T[] {
  const profile = TOOL_PROFILE_DEFINITIONS_V1[decision.profileId];
  const enforceReadOnly =
    decision.readOnly ||
    decision.chatMode === "ask" ||
    decision.chatMode === "plan" ||
    profile.readOnly;
  const allowArtifactCreationInAsk = decision.chatMode === "ask";

  const eligibleTools = enforceReadOnly
    ? tools.filter(
        (tool) =>
          isReadOnlySafeTool(tool) ||
          (allowArtifactCreationInAsk &&
            (isArtifactCreationSafeTool(tool) ||
              isChatModeApprovedActionTool(tool))),
      )
    : [...tools];

  // Keep a simple website review focused on the public sources it needs.
  // Explicit app control or mixed requests retain their normal tool profile.
  const prompt = options?.prompt ?? "";
  const mentions = extractPromptExplicitMentions(prompt);
  if (
    enforceReadOnly &&
    isWebsiteReviewRequest(prompt) &&
    classifyTask(prompt, {}) === "reasoning" &&
    !decision.preferDocuments &&
    !decision.preferConnectors &&
    !decision.preferFiles &&
    !/\b(?:then|browser|screenshot|click|scroll|skill|write|save|create|download|file|code|documents?|roadmap)\b/iu.test(
      prompt,
    ) &&
    !eligibleTools.some(
      ({ name }) =>
        !name.startsWith("web.") &&
        isExplicitlyMentionedInPrompt(name, prompt, mentions),
    )
  ) {
    const web = eligibleTools.filter(
      ({ name }) => name === "web.fetch" || name === "web.search",
    );
    if (web.length) return web;
  }

  const maxTools = resolveMaxToolsCap(decision, profile, options);
  if (decision.profileId === "full" && !Number.isFinite(maxTools)) {
    return eligibleTools;
  }

  const byName = new Map<string, T>();
  for (const tool of eligibleTools) {
    if (!byName.has(tool.name)) {
      byName.set(tool.name, tool);
    }
  }

  const selectedNames = new Set<string>();
  const addIfEligible = (name: string): void => {
    if (selectedNames.size >= maxTools) {
      return;
    }
    if (byName.has(name)) {
      selectedNames.add(name);
    }
  };

  const turnIntent =
    options?.prompt || options?.recentMessages || options?.previousTurnSummary
      ? analyzeConversationTurnIntent({
          ...(options?.previousTurnSummary !== undefined
            ? { previousTurnSummary: options.previousTurnSummary }
            : {}),
          prompt: options?.prompt ?? "",
          ...(options?.recentMessages !== undefined
            ? { recentMessages: options.recentMessages }
            : {}),
        })
      : undefined;

  // 1. Prompt-pinned tools. Tools named exactly come first, so naming
  // "browser.click" and "documents.create" cannot let the rest of browser.*
  // (pinned by prefix) crowd documents.create out under the cap.
  const noPrefixes = { ...mentions, explicitPrefixes: [] as const };
  for (const tool of eligibleTools) {
    if (isExplicitlyMentionedInPrompt(tool.name, options?.prompt, noPrefixes)) {
      addIfEligible(tool.name);
    }
  }
  for (const tool of eligibleTools) {
    if (isExplicitlyMentionedInPrompt(tool.name, options?.prompt, mentions)) {
      addIfEligible(tool.name);
    }
  }
  if (
    decision.chatMode !== "plan" &&
    requestsBrowserFollowUp(prompt, options?.recentMessages)
  ) {
    addIfEligible("browser.open");
    addIfEligible("browser.read_page");
    if (requestsScreenshotFollowUp(prompt, options?.recentMessages)) {
      addIfEligible("browser.screenshot");
    }
  }

  // 1b. Never strip document or connector tools when the turn or follow-up asks for them.
  if (
    decision.preferDocuments ||
    turnIntent?.hasDocumentIntent ||
    turnIntent?.hasFileWriteIntent
  ) {
    for (const docTool of DOCUMENT_ESSENTIAL_TOOLS) {
      addIfEligible(docTool);
    }
  }
  if (decision.preferConnectors || turnIntent?.hasConnectorIntent) {
    const connectorPrefixes =
      turnIntent && turnIntent.connectorPrefixes.length > 0
        ? turnIntent.connectorPrefixes
        : CONNECTOR_FALLBACK_PREFIXES;
    for (const prefix of connectorPrefixes) {
      for (const tool of eligibleTools) {
        if (tool.name.startsWith(prefix)) {
          addIfEligible(tool.name);
        }
      }
    }
  }

  // 1c. A request to use an app or the screen (or a short follow-up to one,
  // such as "try again") keeps the computer tools.
  if (
    options?.prompt &&
    conversationWantsComputerControl(options.prompt, options.recentMessages)
  ) {
    for (const tool of eligibleTools) {
      if (tool.name.startsWith("computer.")) {
        addIfEligible(tool.name);
      }
    }
  }

  // 1d. A request for a picture keeps the tool that makes and edits them.
  if (
    options?.prompt &&
    requestsPicture(options.prompt, options.recentMessages)
  ) {
    addIfEligible("media.generate_image");
  }

  // 2. If files are attached, ensure core file tools stay available.
  if (
    options?.prompt &&
    /\b(?:roadmap|github|repository|repo)\b/iu.test(options.prompt)
  ) {
    for (const tool of [
      "github.find_repositories",
      "github.read_file",
      "github.search_code",
    ]) {
      addIfEligible(tool);
    }
  }
  if (decision.preferFiles) {
    for (const fileTool of FILE_ESSENTIAL_TOOLS) {
      addIfEligible(fileTool);
    }
  }

  // 3. For ship + deploy intent, promote offered deploy tools before long tail git/github tools.
  if (decision.profileId === "ship" && mentions.wantsDeploy) {
    for (const tool of eligibleTools) {
      if (DEPLOY_TOOL_NAMES.has(tool.name)) {
        addIfEligible(tool.name);
      }
    }
  }

  // 4. Profile preferred exact tools in priority order.
  for (const preferred of profile.preferredTools) {
    addIfEligible(preferred);
  }

  // 5. Profile preferred prefixes (e.g. `browser.*`, `git.*`, `github.*`).
  if (profile.preferredPrefixes) {
    for (const prefix of profile.preferredPrefixes) {
      for (const tool of eligibleTools) {
        if (tool.name.startsWith(prefix)) {
          addIfEligible(tool.name);
        }
      }
    }
  }

  // 6. Conditional prefixes (e.g. deploy tools for `ship` only when present in input).
  if (profile.conditionalPrefixes) {
    for (const prefix of profile.conditionalPrefixes) {
      for (const tool of eligibleTools) {
        if (tool.name.startsWith(prefix)) {
          addIfEligible(tool.name);
        }
      }
    }
  }

  // 7. For capped `full` (local model), backfill from remaining eligible tools.
  if (decision.profileId === "full") {
    for (const tool of eligibleTools) {
      addIfEligible(tool.name);
    }
  }

  // Return in original `tools` order for prompt-cache stability.
  return eligibleTools.filter((tool) => selectedNames.has(tool.name));
}
