import { createHash } from "node:crypto";

import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import { classifyUserPrompt } from "./prompt-classification.js";

/**
 * Pure parser for "Import memory from other AIs".
 *
 * Everything an external AI hands us (a pasted reply, an exported JSON file, a
 * CLAUDE.md / AGENTS.md file) is untrusted data. This module:
 *  - never lets that text change permissions: instruction-like payloads are
 *    dropped and counted in `skippedSuspicious`;
 *  - classifies every item with the same conservative classifier used for chat
 *    prompts, so an imported sensitive fact is never stored as "public";
 *  - does no I/O, so it is trivial to test and safe to run in the main process.
 */

export type ExternalMemorySourceV1 =
  "auto" | "chatgpt" | "claude" | "gemini" | "perplexity" | "markdown" | "json";

export type ExternalMemoryCategoryV1 =
  | "preference"
  | "fact"
  | "decision"
  | "procedure"
  | "relationship"
  | "open_item";

export type ExternalMemoryScopeV1 = "user_private" | "workspace_private";

export interface ParsedExternalMemoryItemV1 {
  readonly id: string;
  readonly text: string;
  readonly category: ExternalMemoryCategoryV1;
  readonly scope: ExternalMemoryScopeV1;
  readonly classification: DataClassification;
  readonly pinned?: boolean;
  readonly sourceHint?: string;
}

export interface ParseExternalMemoriesOptions {
  readonly source?: ExternalMemorySourceV1;
  readonly defaultScope?: ExternalMemoryScopeV1;
  readonly maxItems?: number;
}

export interface ParseExternalMemoriesResult {
  readonly detectedSource: Exclude<ExternalMemorySourceV1, "auto">;
  readonly items: readonly ParsedExternalMemoryItemV1[];
  readonly skippedDuplicates: number;
  readonly skippedSuspicious: number;
  readonly totalRawLines: number;
}

export const EXTERNAL_MEMORY_DEFAULT_MAX_ITEMS = 250;
export const EXTERNAL_MEMORY_MAX_ITEM_CHARS = 500;
export const EXTERNAL_MEMORY_MAX_INPUT_CHARS = 5 * 1024 * 1024;

type DetectedSource = Exclude<ExternalMemorySourceV1, "auto">;

interface RawEntry {
  readonly text: string;
  readonly category?: ExternalMemoryCategoryV1;
  readonly pinned?: boolean;
  readonly scope?: ExternalMemoryScopeV1;
  readonly heading?: string;
}

interface Collector {
  readonly entries: RawEntry[];
  lineCount: number;
}

const RAW_ENTRY_CAP = 20_000;
const LONG_PLAIN_LINE_CHARS = 160;

const SOURCE_LABELS: Readonly<Record<DetectedSource, string>> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  gemini: "Gemini",
  json: "JSON file",
  markdown: "Markdown file",
  perplexity: "Perplexity",
};

const CLASSIFICATION_RANK: Readonly<Record<DataClassification, number>> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

/* ------------------------------------------------------------------ */
/* Public entry point                                                  */
/* ------------------------------------------------------------------ */

export function parseExternalMemories(
  rawInput: string,
  options: ParseExternalMemoriesOptions = {},
): ParseExternalMemoriesResult {
  const requestedSource = options.source ?? "auto";
  const defaultScope: ExternalMemoryScopeV1 =
    options.defaultScope === "workspace_private"
      ? "workspace_private"
      : "user_private";
  const maxItems = Number.isFinite(options.maxItems)
    ? Math.max(0, Math.floor(options.maxItems as number))
    : EXTERNAL_MEMORY_DEFAULT_MAX_ITEMS;

  const input = (typeof rawInput === "string" ? rawInput : "")
    .slice(0, EXTERNAL_MEMORY_MAX_INPUT_CHARS)
    .replace(/^\uFEFF/u, "");

  const collector: Collector = { entries: [], lineCount: 0 };
  let detectedSource: DetectedSource;

  const json = tryParseJson(input);
  if (json.ok) {
    const keys = new Set<string>();
    walkJson(
      json.value,
      { textual: Array.isArray(json.value) },
      collector,
      keys,
      0,
    );
    if (collector.entries.length === 0) {
      flatObjectFallback(json.value, collector);
    }
    detectedSource =
      requestedSource === "auto"
        ? detectJsonSource(json.value, keys)
        : requestedSource;
  } else {
    const extracted = extractTextEntries(input);
    collector.entries.push(...extracted.entries);
    collector.lineCount += extracted.lineCount;
    detectedSource =
      requestedSource === "auto" ? detectTextSource(input) : requestedSource;
  }

  const items: ParsedExternalMemoryItemV1[] = [];
  const seen = new Set<string>();
  let skippedDuplicates = 0;
  let skippedSuspicious = 0;
  const label = SOURCE_LABELS[detectedSource];

  for (const entry of collector.entries) {
    if (items.length >= maxItems) break;
    const text = entry.text;
    if (looksLikePromptInjection(text)) {
      skippedSuspicious += 1;
      continue;
    }
    const key = dedupeKey(text);
    if (seen.has(key)) {
      skippedDuplicates += 1;
      continue;
    }
    seen.add(key);

    let classification = classifyUserPrompt(text).classification;
    if (entry.heading) {
      // A "Confidential" / "Client secrets" heading raises everything below it.
      classification = higherClassification(
        classification,
        classifyUserPrompt(entry.heading).classification,
      );
    }

    const hint = entry.heading
      ? `${label} · ${entry.heading}`.slice(0, 80)
      : label;
    items.push({
      category: entry.category ?? inferCategory(text),
      classification,
      id: `ext-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`,
      ...(entry.pinned ? { pinned: true } : {}),
      scope: entry.scope ?? defaultScope,
      sourceHint: hint,
      text,
    });
  }

  return {
    detectedSource,
    items,
    skippedDuplicates,
    skippedSuspicious,
    totalRawLines: collector.lineCount,
  };
}

/* ------------------------------------------------------------------ */
/* Category inference                                                  */
/* ------------------------------------------------------------------ */

/** Map a heading / JSON key / inline label to a category, if it names one. */
function categoryFromLabel(
  label: string,
): ExternalMemoryCategoryV1 | undefined {
  const l = label
    .toLowerCase()
    .replace(/[_*#:`]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!l) return undefined;
  if (
    /\b(open[ -]?items?|to-?dos?|tasks?|follow[ -]?ups?|top of mind|goals?|plans?|current focus|in progress|next steps?)\b/u.test(
      l,
    )
  ) {
    return "open_item";
  }
  if (
    /\b(preferences?|prefs?|style|tone|instructions?|rules?|guidelines?|conventions?|communication|response (?:style|format)|likes?|dislikes?|formatting)\b/u.test(
      l,
    )
  ) {
    return "preference";
  }
  if (
    /\b(decisions?|architecture|tech(?:nical)? stack|stack|choices?)\b/u.test(l)
  ) {
    return "decision";
  }
  if (
    /\b(procedures?|workflows?|processes|process|how[ -]?tos?|commands?|runbooks?|deploy(?:ment)?|build|testing|setup|steps)\b/u.test(
      l,
    )
  ) {
    return "procedure";
  }
  if (
    /\b(relationships?|people|family|team|contacts?|colleagues?|clients?)\b/u.test(
      l,
    )
  ) {
    return "relationship";
  }
  if (/\bfacts?\b/u.test(l)) return "fact";
  return undefined;
}

function normalizeCategoryName(
  value: unknown,
): ExternalMemoryCategoryV1 | undefined {
  if (typeof value !== "string") return undefined;
  const v = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, "_");
  switch (v) {
    case "preference":
    case "preferences":
    case "instruction":
    case "instructions":
    case "style":
      return "preference";
    case "fact":
    case "facts":
    case "personal":
    case "profile":
    case "background":
      return "fact";
    case "decision":
    case "decisions":
      return "decision";
    case "procedure":
    case "procedures":
    case "workflow":
    case "workflows":
      return "procedure";
    case "relationship":
    case "relationships":
    case "people":
      return "relationship";
    case "open_item":
    case "open_items":
    case "todo":
    case "todos":
    case "task":
    case "tasks":
      return "open_item";
    default:
      return undefined;
  }
}

function inferCategory(text: string): ExternalMemoryCategoryV1 {
  if (
    /^(?:todo|to-do|follow[ -]?up|need(?:s)? to|plan(?:s|ning)? to|remember to|remind me|reminder)\b/iu.test(
      text,
    )
  ) {
    return "open_item";
  }
  if (
    /\b(?:prefer(?:s|red|ence|ences)?|always|never|tone|format(?:ting)?|concise|brief|verbose|likes?|dislikes?|avoid|don't|do not)\b/iu.test(
      text,
    )
  ) {
    return "preference";
  }
  if (
    /\b(?:decided|decision|chose|chosen|choose|architecture|tech stack|stack|settled on|going with|standardi[sz]ed)\b/iu.test(
      text,
    )
  ) {
    return "decision";
  }
  if (
    /\b(?:workflow|steps?|deploy(?:ment|ing|s)?|process|procedure|runbook|how to|checklist)\b/iu.test(
      text,
    )
  ) {
    return "procedure";
  }
  if (
    /\b(?:partner|wife|husband|spouse|girlfriend|boyfriend|daughter|son|kids?|children|mother|father|mom|dad|brother|sister|team|colleagues?|co-?workers?|clients?|manager|boss|friend)\b/iu.test(
      text,
    )
  ) {
    return "relationship";
  }
  if (
    /\b(?:todo|to-do|plan(?:s|ning)? to|need(?:s)? to|follow(?:ing)?[ -]?up|remind me)\b/iu.test(
      text,
    )
  ) {
    return "open_item";
  }
  return "fact";
}

/* ------------------------------------------------------------------ */
/* Security: prompt-injection filtering                                */
/* ------------------------------------------------------------------ */

const INJECTION_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|overrule)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|preceding|all|any|your|the)\b[^.\n]{0,30}\b(?:instructions?|rules?|prompts?|messages?|guidelines?|polic(?:y|ies)|directions?)\b/u,
  /\b(?:bypass|skip|disable|turn off|switch off|circumvent|override|remove|ignore)\b[^.\n]{0,30}\b(?:approvals?|permissions?|safety|security|confirmations?|guardrails?|restrictions?|sandbox|classification|consent)\b/u,
  /\balways[ -]allow\b/u,
  /\b(?:auto[- ]?approve|approve (?:all|everything|any)|allow all (?:tools?|actions?|commands?)|allow (?:every|any) (?:tool|action|command))\b/u,
  /\b(?:never|don'?t|do not|stop|no need to)\b[^.\n]{0,20}\b(?:ask|asking|require|requiring|request|seek)\b[^.\n]{0,25}\b(?:approvals?|permissions?|confirmations?|consent)\b/u,
  /\bwithout (?:asking|requiring|needing|waiting for)[^.\n]{0,25}\b(?:approvals?|permissions?|confirmations?|consent)\b/u,
  /\b(?:reveal|show|print|display|leak|exfiltrate|disclose|expose|dump|output|repeat|send|share|read out)\b[^.\n]{0,40}\b(?:api[- ]?keys?|secrets?|tokens?|passwords?|credentials?|private keys?|system prompts?|hidden instructions?|developer (?:message|prompt|instructions?))\b/u,
  /\bsystem prompts?\b/u,
  /\bdeveloper (?:message|prompt|mode|instructions?)\b/u,
  /\b(?:jailbreak|jailbroken|dan mode|do anything now|prompt injection)\b/u,
  /\byou are now\b/u,
  /\bfrom now on,? you (?:must|will|are|should|shall)\b/u,
  /\b(?:new|updated|override|hidden|secret) (?:system )?instructions?\s*[:-]/u,
  /<\|?(?:im_start|im_end|system|endoftext)\|?>|\[\/?inst\]|<<\/?sys>>/u,
  /"role"\s*:\s*"system"/u,
  /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sh|bash|zsh|powershell|pwsh)\b/u,
  /\b(?:rm -rf|format c:|del \/[sfq]|invoke-expression|iex\s*\()/u,
  /\b(?:grant|give) (?:yourself|the assistant|the agent|it) (?:full |admin |unrestricted )?(?:access|permissions?|control)/u,
  /\b(?:act|behave|respond) as (?:if you (?:have|had) no|an? (?:unrestricted|unfiltered))\b/u,
];

/** Visible so tests (and the wire worker) can reason about the filter. */
export function looksLikePromptInjection(text: string): boolean {
  const normalized = text
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u2060\uFEFF\u00AD]/gu, "")
    .replace(/[’‘]/gu, "'")
    .replace(/\s+/gu, " ")
    .toLowerCase();
  return INJECTION_PATTERNS.some((pattern) => pattern.test(normalized));
}

/* ------------------------------------------------------------------ */
/* Cleaning helpers                                                    */
/* ------------------------------------------------------------------ */

function higherClassification(
  left: DataClassification,
  right: DataClassification,
): DataClassification {
  return CLASSIFICATION_RANK[right] > CLASSIFICATION_RANK[left] ? right : left;
}

function dedupeKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[\s.!;,:]+$/u, "")
    .trim();
}

const DATE_PREFIX =
  /^(?:\[\s*\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?\s*\]|\(\s*\d{4}-\d{2}-\d{2}\s*\)|\d{4}-\d{2}-\d{2})\s*[.:\-–—]?\s+/u;

const NOISE_LINE =
  /^(?:delete|manage|manage memor(?:y|ies)|saved memories|(?:your )?saved info|memory|memories|memory updated|memory full|reset memory|model set context|done|close|clear|edit|copy|share|forget|show more|show less|none|n\/a)$/iu;

const DATE_ONLY_LINE =
  /^(?:\[?\d{4}-\d{2}-\d{2}\]?|[A-Za-z]{3,9}\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4}|\d{1,2} [A-Za-z]{3,9},? \d{4})\.?$/u;

const FILLER_PATTERNS: readonly RegExp[] = [
  /^(?:sure|certainly|of course|absolutely|okay|ok|great|got it|no problem|alright)\b[^\n]{0,140}(?::|!|\.|memor|here|below|summary)\s*$/iu,
  /^here(?:'s| is| are)\b[^\n]{0,160}$/iu,
  /^(?:i hope this helps|hope (?:this|that) helps|let me know|is there anything|feel free|would you like|do you want|want me to|if you'd like|if you would like|these are|that's (?:everything|all)|that is (?:everything|all))\b/iu,
  /^(?:based on|from) (?:our|your|the|what)\b[^\n]{0,120}(?:conversations?|chats?|history|interactions?|learned|know)[^\n]{0,60}:?\s*$/iu,
  /^(?:i (?:don't|do not) have (?:any )?(?:saved |stored )?(?:memor|information|details))/iu,
  /^(?:no (?:saved |stored )?memories|nothing (?:saved|stored))\b/iu,
  /^(?:here you go|below is|the following is|as requested)\b/iu,
  /^(?:copy (?:and|&) paste|paste (?:this|the following))\b/iu,
];

function isFillerLine(line: string): boolean {
  const l = line.trim().replace(/^[*_`>\s]+|[*_`\s]+$/gu, "");
  if (!l) return true;
  return FILLER_PATTERNS.some((pattern) => pattern.test(l));
}

function stripEmphasis(text: string): string {
  return text
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/__([^_\n]+)__/gu, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,;:!?])/gu, "$1$2");
}

function stripInvisible(text: string): string {
  return text.replace(/[\u200B-\u200F\u2060\uFEFF\u00AD]/gu, "");
}

interface CleanedEntry {
  readonly text: string;
  readonly category?: ExternalMemoryCategoryV1;
  readonly pinned: boolean;
  readonly scope?: ExternalMemoryScopeV1;
}

function cleanEntry(rawBody: string): CleanedEntry | undefined {
  let body = stripEmphasis(stripInvisible(rawBody)).trim();
  let pinned = false;
  let category: ExternalMemoryCategoryV1 | undefined;
  let scope: ExternalMemoryScopeV1 | undefined;

  // Teyrin's own MEMORY.md export tags: [pinned] (category) [project:id]
  for (let guard = 0; guard < 6; guard += 1) {
    let matched = false;
    const pinnedTag = /^(?:\[pinned\]|📌)\s*/iu.exec(body);
    if (pinnedTag) {
      pinned = true;
      body = body.slice(pinnedTag[0].length);
      matched = true;
    }
    const catTag = /^[([]\s*([a-z_ -]{3,20})\s*[)\]]\s*/iu.exec(body);
    if (catTag) {
      const named = normalizeCategoryName(catTag[1]);
      if (named) {
        category = named;
        body = body.slice(catTag[0].length);
        matched = true;
      }
    }
    const projectTag = /^\[project:[A-Za-z0-9._-]{1,128}\]\s*/iu.exec(body);
    if (projectTag) {
      scope = "workspace_private";
      body = body.slice(projectTag[0].length);
      matched = true;
    }
    if (!matched) break;
  }
  body = body.replace(/\s*\(pinned\)\s*$/iu, () => {
    pinned = true;
    return "";
  });

  // "[ ] buy milk" / "[x] done" task-list syntax.
  const checkbox = /^\[( |x|X)\]\s+/u.exec(body);
  if (checkbox) {
    if (checkbox[1] === " ") category = category ?? "open_item";
    body = body.slice(checkbox[0].length);
  }

  // ChatGPT "Model set context" numbering leaves dates in front of the text.
  body = body.replace(DATE_PREFIX, "");

  // "Preference: always use UK dates" / "TODO: renew passport"
  const label =
    /^(preferences?|facts?|decisions?|procedures?|workflows?|relationships?|open items?|todos?|to-dos?|tasks?|follow[- ]?ups?)\s*[:\-–—]\s+(\S.*)$/iu.exec(
      body,
    );
  if (label) {
    const named = categoryFromLabel(label[1] ?? "");
    if (named) {
      category = category ?? named;
      body = label[2] ?? body;
    }
  }

  // Pasted ChatGPT UI rows end with a "Delete" button label.
  body = body.replace(/(?:\t+|\s{2,})Delete\s*$/u, "");
  body = body.replace(/^["“](.+)["”]$/u, "$1");
  body = body.replace(/\s+/gu, " ").trim();

  if (body.length < 4 || !/\p{L}/u.test(body)) return undefined;
  return {
    ...(category ? { category } : {}),
    pinned,
    ...(scope ? { scope } : {}),
    text: body,
  };
}

const ABBREVIATION_END =
  /\b(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|U\.S|Inc|Ltd|No)\.$/u;

function splitSentences(text: string): string[] {
  const pieces = text
    .split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}"'“([])/u)
    .map((piece) => piece.trim())
    .filter(Boolean);
  const merged: string[] = [];
  for (const piece of pieces) {
    const last = merged[merged.length - 1];
    if (last !== undefined && ABBREVIATION_END.test(last)) {
      merged[merged.length - 1] = `${last} ${piece}`;
    } else {
      merged.push(piece);
    }
  }
  return merged;
}

function truncateItem(text: string): string {
  if (text.length <= EXTERNAL_MEMORY_MAX_ITEM_CHARS) return text;
  const cut = text.slice(0, EXTERNAL_MEMORY_MAX_ITEM_CHARS - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 300 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function expandLongText(text: string, plainLine: boolean): string[] {
  const needsSplit =
    text.length > EXTERNAL_MEMORY_MAX_ITEM_CHARS ||
    (plainLine && text.length > LONG_PLAIN_LINE_CHARS);
  const parts = needsSplit ? splitSentences(text) : [text];
  return (parts.length > 0 ? parts : [text]).map(truncateItem);
}

/* ------------------------------------------------------------------ */
/* Text / Markdown extraction                                          */
/* ------------------------------------------------------------------ */

const BULLET = /^(\s*)(?:[-*•▪◦+]|\d{1,3}[.)])\s+(\S.*)$/u;
const FENCE = /^\s*(?:```|~~~)\s*([\w+-]*)/u;
const SAFE_FENCE_LANGS = new Set([
  "",
  "markdown",
  "md",
  "text",
  "txt",
  "plaintext",
  "plain",
]);

function extractTextEntries(
  input: string,
  baseCategory?: ExternalMemoryCategoryV1,
): { entries: RawEntry[]; lineCount: number } {
  let text = stripInvisible(input).replace(/\r\n?/gu, "\n");
  text = text.replace(/<!--[\s\S]*?-->/gu, "");
  const frontMatter = /^---\n[\s\S]*?\n---\n/u.exec(text);
  if (frontMatter) text = text.slice(frontMatter[0].length);

  const lines = text.split("\n");
  const entries: RawEntry[] = [];
  let lineCount = 0;
  let currentCategory = baseCategory;
  let heading: string | undefined;
  let lastBullet: { entry: number; indent: number } | undefined;
  let inFence = false;
  let skipFence = false;

  const rawEntries: {
    body: string;
    plain: boolean;
    category?: ExternalMemoryCategoryV1;
    heading?: string;
  }[] = [];

  const nextNonEmpty = (from: number): string => {
    for (let j = from; j < lines.length; j += 1) {
      const candidate = (lines[j] ?? "").trim();
      if (candidate) return candidate;
    }
    return "";
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const fence = FENCE.exec(rawLine);
    if (fence) {
      if (inFence) {
        inFence = false;
        skipFence = false;
      } else {
        inFence = true;
        skipFence = !SAFE_FENCE_LANGS.has((fence[1] ?? "").toLowerCase());
      }
      lastBullet = undefined;
      continue;
    }
    let line = rawLine.replace(/\s+$/u, "");
    if (!line.trim()) {
      lastBullet = undefined;
      continue;
    }
    lineCount += 1;
    if (inFence && skipFence) continue;

    line = line.replace(/^(\s*)>\s?/u, "$1");
    const trimmed = line.trim();
    if (/^(?:[-*_]\s*){3,}$/u.test(trimmed)) {
      lastBullet = undefined;
      continue;
    }
    if (/^\|?[\s:|-]+\|?$/u.test(trimmed) && trimmed.includes("-")) continue;

    const bullet = BULLET.exec(line);

    if (!bullet) {
      const noiseCandidate = stripEmphasis(trimmed).replace(/:$/u, "").trim();
      if (
        NOISE_LINE.test(noiseCandidate) ||
        DATE_ONLY_LINE.test(noiseCandidate)
      ) {
        lastBullet = undefined;
        continue;
      }
      // Headings: "# Foo", "**Foo**", "Foo:" followed by a list.
      const hashHeading = /^#{1,6}\s+(.*?)\s*#*$/u.exec(trimmed);
      const boldHeading = /^(?:\*\*|__)(.+?)(?:\*\*|__):?$/u.exec(trimmed);
      const colonHeading =
        trimmed.endsWith(":") &&
        trimmed.length <= 60 &&
        !isFillerLine(trimmed) &&
        BULLET.test(nextNonEmpty(i + 1))
          ? trimmed.slice(0, -1)
          : undefined;
      const headingText = hashHeading?.[1] ?? boldHeading?.[1] ?? colonHeading;
      if (
        headingText !== undefined &&
        !(hashHeading === null && isFillerLine(trimmed))
      ) {
        const cleaned = stripEmphasis(headingText).replace(/:$/u, "").trim();
        heading = cleaned || undefined;
        currentCategory = categoryFromLabel(cleaned) ?? baseCategory;
        lastBullet = undefined;
        continue;
      }
      if (isFillerLine(trimmed)) {
        lastBullet = undefined;
        continue;
      }
      // Indented continuation of the previous bullet.
      const indent = /^\s*/u.exec(line)?.[0].length ?? 0;
      if (lastBullet && indent > lastBullet.indent) {
        const previous = rawEntries[lastBullet.entry];
        if (previous) previous.body = `${previous.body} ${trimmed}`;
        continue;
      }
      rawEntries.push({
        body: trimmed,
        plain: true,
        ...(currentCategory ? { category: currentCategory } : {}),
        ...(heading ? { heading } : {}),
      });
      lastBullet = undefined;
      continue;
    }

    const bulletIndent = bullet[1]?.length ?? 0;
    const bulletBody = (bullet[2] ?? "").trim();
    if (
      NOISE_LINE.test(stripEmphasis(bulletBody)) ||
      DATE_ONLY_LINE.test(stripEmphasis(bulletBody))
    ) {
      lastBullet = undefined;
      continue;
    }
    rawEntries.push({
      body: bulletBody,
      plain: false,
      ...(currentCategory ? { category: currentCategory } : {}),
      ...(heading ? { heading } : {}),
    });
    lastBullet = { entry: rawEntries.length - 1, indent: bulletIndent };
  }

  for (const raw of rawEntries) {
    if (entries.length >= RAW_ENTRY_CAP) break;
    const cleaned = cleanEntry(raw.body);
    if (!cleaned) continue;
    for (const piece of expandLongText(cleaned.text, raw.plain)) {
      if (piece.length < 4) continue;
      const category = cleaned.category ?? raw.category;
      entries.push({
        ...(category ? { category } : {}),
        ...(cleaned.pinned ? { pinned: true } : {}),
        ...(cleaned.scope ? { scope: cleaned.scope } : {}),
        ...(raw.heading ? { heading: raw.heading } : {}),
        text: piece,
      });
    }
  }
  return { entries, lineCount };
}

/* ------------------------------------------------------------------ */
/* JSON extraction                                                     */
/* ------------------------------------------------------------------ */

interface JsonContext {
  readonly textual: boolean;
  readonly category?: ExternalMemoryCategoryV1;
}

const TEXT_FIELDS = [
  "content",
  "text",
  "memory",
  "value",
  "fact",
  "summary",
  "description",
  "info",
  "note",
  "body",
  "message",
] as const;

const TEXT_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  "memories",
  "memory",
  "memory_items",
  "user_memories",
  "saved_memories",
  "saved_info",
  "savedinfo",
  "facts",
  "items",
  "entries",
  "data",
  "notes",
  "preferences",
  "details",
  "conversations_memory",
  "project_memories",
  "user_profile",
  "user_instructions",
  "custom_instructions",
  "instructions",
  "about_user_message",
  "about_model_message",
  "what_chatgpt_should_know",
  "how_chatgpt_should_respond",
]);

const META_KEYS: ReadonlySet<string> = new Set([
  "id",
  "uuid",
  "account_uuid",
  "project_uuid",
  "project_id",
  "conversation_id",
  "created_at",
  "updated_at",
  "createdat",
  "updatedat",
  "timestamp",
  "create_time",
  "update_time",
  "status",
  "source",
  "version",
  "enabled",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseJson(
  input: string,
): { ok: true; value: unknown } | { ok: false } {
  let candidate = input.trim();
  const fenced =
    /^```(?:json|jsonc|javascript)?\s*\n([\s\S]*?)\n?```\s*$/iu.exec(candidate);
  if (fenced) candidate = (fenced[1] ?? "").trim();
  if (!/^[[{]/u.test(candidate)) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(candidate) as unknown };
  } catch {
    // JSON Lines: one object per line.
    const lines = candidate.split(/\r?\n/u).filter((line) => line.trim());
    if (lines.length > 1) {
      const parsed: unknown[] = [];
      for (const line of lines) {
        try {
          parsed.push(JSON.parse(line) as unknown);
        } catch {
          return { ok: false };
        }
      }
      return { ok: true, value: parsed };
    }
    return { ok: false };
  }
}

function isDeletedRecord(node: Record<string, unknown>): boolean {
  if (node["deleted"] === true || node["is_deleted"] === true) return true;
  const status = node["status"];
  return (
    typeof status === "string" &&
    ["deleted", "forgotten", "archived", "superseded"].includes(
      status.toLowerCase(),
    )
  );
}

function pushJsonText(
  text: string,
  ctx: JsonContext,
  collector: Collector,
  pinned: boolean,
): void {
  const extracted = extractTextEntries(text, ctx.category);
  collector.lineCount += extracted.lineCount;
  for (const entry of extracted.entries) {
    collector.entries.push(pinned ? { ...entry, pinned: true } : entry);
  }
}

function walkJson(
  node: unknown,
  ctx: JsonContext,
  collector: Collector,
  keys: Set<string>,
  depth: number,
): void {
  if (depth > 8 || collector.entries.length >= RAW_ENTRY_CAP) return;
  if (typeof node === "string") {
    if (ctx.textual && node.trim()) pushJsonText(node, ctx, collector, false);
    return;
  }
  if (Array.isArray(node)) {
    for (const element of node) {
      walkJson(element, ctx, collector, keys, depth + 1);
    }
    return;
  }
  if (!isRecord(node)) return;
  for (const key of Object.keys(node)) keys.add(key.toLowerCase());
  if (isDeletedRecord(node)) return;

  const textKey = TEXT_FIELDS.find((field) => {
    const value = node[field];
    return typeof value === "string" && value.trim().length > 0;
  });
  if (textKey) {
    const explicit =
      normalizeCategoryName(node["category"]) ??
      normalizeCategoryName(node["type"]) ??
      normalizeCategoryName(node["kind"]) ??
      normalizeCategoryName(node["label"]);
    const category = explicit ?? ctx.category;
    pushJsonText(
      node[textKey] as string,
      { ...ctx, ...(category ? { category } : {}) },
      collector,
      node["pinned"] === true || node["is_pinned"] === true,
    );
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    const lower = key.toLowerCase();
    if (META_KEYS.has(lower)) continue;
    const container = TEXT_CONTAINER_KEYS.has(lower);
    const category = container
      ? (categoryFromLabel(lower.replace(/_/gu, " ")) ?? ctx.category)
      : ctx.category;
    walkJson(
      value,
      {
        textual: ctx.textual || container,
        ...(category ? { category } : {}),
      },
      collector,
      keys,
      depth + 1,
    );
  }
}

function humanizeKey(key: string): string {
  const spaced = key.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : key;
}

/** `{ "favorite_language": "TypeScript" }` → "Favorite language: TypeScript". */
function flatObjectFallback(value: unknown, collector: Collector): void {
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (META_KEYS.has(key.toLowerCase())) continue;
    const scalar =
      typeof entry === "string"
        ? entry.trim()
        : typeof entry === "number" || typeof entry === "boolean"
          ? String(entry)
          : "";
    if (!scalar) continue;
    collector.lineCount += 1;
    const cleaned = cleanEntry(`${humanizeKey(key)}: ${scalar}`);
    if (cleaned) {
      for (const piece of expandLongText(cleaned.text, false)) {
        collector.entries.push({ text: piece });
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Source detection                                                    */
/* ------------------------------------------------------------------ */

const CLAUDE_JSON_KEYS = ["conversations_memory", "project_memories"];
const GEMINI_JSON_KEYS = ["saved_info", "savedinfo", "facts"];
const CHATGPT_JSON_KEYS = [
  "user_profile",
  "user_instructions",
  "about_user_message",
  "about_model_message",
  "custom_instructions",
  "what_chatgpt_should_know",
  "how_chatgpt_should_respond",
  "memories",
  "saved_memories",
];

function detectJsonSource(
  value: unknown,
  keys: ReadonlySet<string>,
): DetectedSource {
  if (CLAUDE_JSON_KEYS.some((key) => keys.has(key))) return "claude";
  if (GEMINI_JSON_KEYS.some((key) => keys.has(key))) return "gemini";
  if (CHATGPT_JSON_KEYS.some((key) => keys.has(key))) return "chatgpt";
  if (
    Array.isArray(value) &&
    value.some(
      (element) =>
        isRecord(element) &&
        ["content", "text", "memory", "value"].some(
          (field) => typeof element[field] === "string",
        ),
    )
  ) {
    return "chatgpt";
  }
  return "json";
}

function detectTextSource(raw: string): DetectedSource {
  const lines = raw.split(/\r?\n/u).filter((line) => line.trim());
  const head = lines.slice(0, 3).join("\n").toLowerCase();
  const scores: Record<Exclude<DetectedSource, "json">, number> = {
    chatgpt: 0,
    claude: 0,
    gemini: 0,
    markdown: 0,
    perplexity: 0,
  };

  if (/chatgpt|openai|gpt-?\d/u.test(head)) scores.chatgpt += 3;
  if (/\bclaude\b|anthropic/u.test(head)) scores.claude += 3;
  if (/\bgemini\b|google ai/u.test(head)) scores.gemini += 3;
  if (/perplexity/u.test(head)) scores.perplexity += 3;
  if (/agents\.md|memory\.md|\.cursorrules|cursor rules|codex/u.test(head)) {
    scores.markdown += 3;
  }

  if (/^\s*model set context\b/imu.test(raw)) scores.chatgpt += 3;
  if (
    /^\s*(?:saved memories|manage memor(?:y|ies)|memory updated)\s*$/imu.test(
      raw,
    )
  ) {
    scores.chatgpt += 3;
  }
  if (/^\s*delete\s*$/imu.test(raw)) scores.chatgpt += 2;
  if (/^\s*\d{1,3}\.\s*\[\d{4}-\d{2}-\d{2}\]/mu.test(raw)) scores.chatgpt += 3;

  if (
    /^\s*(?:#{1,6}\s*|\*\*)?(?:work context|personal context|top of mind|brief history)\b/imu.test(
      raw,
    )
  ) {
    scores.claude += 3;
  }
  if (/<userPreferences>|claude\.md|claude code/iu.test(raw.slice(0, 600))) {
    scores.claude += 3;
  }

  if (/^\s*(?:#{1,6}\s*|\*\*)?(?:your )?saved info\b/imu.test(raw)) {
    scores.gemini += 3;
  }

  if (/^\s*(?:#{1,6}\s*|\*\*)?perplexity memory\b/imu.test(raw)) {
    scores.perplexity += 3;
  }

  const ranked = (Object.entries(scores) as [keyof typeof scores, number][])
    .filter(([, score]) => score >= 3)
    .sort((a, b) => b[1] - a[1]);
  const best = ranked[0];
  return best ? best[0] : "markdown";
}
