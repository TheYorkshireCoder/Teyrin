import type { Token, Tokens } from "marked";

import {
  convertMarkedInlineTokens,
  markedInstance,
  parseInline,
  sanitizeLinkUrl,
  stripIncompleteTrailingCitation,
} from "./inline-parser.js";
import type { InlineNode, MathBlockToken } from "./inline-parser.js";

export { parseInline, sanitizeLinkUrl };
export type { InlineNode };

export type TableAlignment = "left" | "center" | "right" | null;

export interface ListItemNode {
  readonly checked?: boolean;
  readonly children: readonly InlineNode[];
  readonly subBlocks: readonly MarkdownBlock[];
}

export type MarkdownBlock =
  | {
      readonly kind: "heading";
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly children: readonly InlineNode[];
      readonly raw: string;
    }
  | {
      readonly kind: "paragraph";
      readonly children: readonly InlineNode[];
      readonly raw: string;
    }
  | {
      readonly kind: "code";
      readonly language: string;
      readonly code: string;
      readonly closed: boolean;
      readonly raw: string;
    }
  | {
      readonly kind: "mermaid";
      readonly code: string;
      readonly closed: boolean;
      readonly raw: string;
    }
  | {
      readonly kind: "math";
      readonly expression: string;
      readonly closed: boolean;
      readonly raw: string;
    }
  | {
      readonly kind: "table";
      readonly headers: readonly (readonly InlineNode[])[];
      readonly alignments: readonly TableAlignment[];
      readonly rows: readonly (readonly (readonly InlineNode[])[])[];
      readonly raw: string;
    }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly ListItemNode[];
      readonly raw: string;
    }
  | {
      readonly kind: "blockquote";
      readonly blocks: readonly MarkdownBlock[];
      readonly raw: string;
    }
  | { readonly kind: "thematic_break"; readonly raw: string };

function isCodeBlockClosed(token: Tokens.Code): boolean {
  if (token.codeBlockStyle === "indented") return true;
  const trimmedEnd = token.raw.replace(/\n+$/u, "");
  const lines = trimmedEnd.split("\n");
  if (lines.length < 2) return false;
  const openMatch = /^ {0,3}(`{3,}|~{3,})/u.exec(lines[0] ?? "");
  if (!openMatch) return true;
  const fenceChar = openMatch[1]![0]!;
  const fenceLen = openMatch[1]!.length;
  const lastLine = lines[lines.length - 1] ?? "";
  const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`, "u");
  return closeRe.test(lastLine);
}

function convertListItem(item: Tokens.ListItem): ListItemNode {
  const checked = item.task ? Boolean(item.checked) : undefined;
  const itemTokens = item.tokens ?? [];
  let children: readonly InlineNode[] = [];
  const remainingBlockTokens: Token[] = [];
  let consumedLeadInline = false;

  for (const tok of itemTokens) {
    if (tok.type === "checkbox") {
      continue;
    }
    if (
      !consumedLeadInline &&
      (tok.type === "text" || tok.type === "paragraph")
    ) {
      const lead = tok as Tokens.Text | Tokens.Paragraph;
      // A spaced-out list keeps its tick box inside the paragraph as well; the
      // box is drawn once, from the item itself.
      const leadTokens = lead.tokens?.filter(
        (part) => part.type !== "checkbox",
      );
      children =
        leadTokens && leadTokens.length > 0
          ? convertMarkedInlineTokens(leadTokens)
          : parseInline(lead.text);
      consumedLeadInline = true;
      continue;
    }
    remainingBlockTokens.push(tok);
  }

  return {
    ...(checked !== undefined ? { checked } : {}),
    children,
    subBlocks: convertMarkedBlockTokens(remainingBlockTokens),
  };
}

function convertMarkedBlockTokens(tokens: readonly Token[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case "space":
      case "def":
        break;
      case "heading": {
        const heading = token as Tokens.Heading;
        const level = Math.min(6, Math.max(1, heading.depth)) as
          1 | 2 | 3 | 4 | 5 | 6;
        blocks.push({
          kind: "heading",
          level,
          children: convertMarkedInlineTokens(heading.tokens),
          raw: heading.raw,
        });
        break;
      }
      case "paragraph": {
        const para = token as Tokens.Paragraph;
        blocks.push({
          kind: "paragraph",
          children: convertMarkedInlineTokens(para.tokens),
          raw: para.raw,
        });
        break;
      }
      case "text": {
        const textTok = token as Tokens.Text;
        const children =
          textTok.tokens && textTok.tokens.length > 0
            ? convertMarkedInlineTokens(textTok.tokens)
            : [{ kind: "text" as const, value: textTok.text }];
        blocks.push({
          kind: "paragraph",
          children,
          raw: textTok.raw,
        });
        break;
      }
      case "code": {
        const codeTok = token as Tokens.Code;
        const language =
          (codeTok.lang ?? "").trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
        const closed = isCodeBlockClosed(codeTok);
        if (language === "mermaid") {
          blocks.push({
            kind: "mermaid",
            code: codeTok.text,
            closed,
            raw: codeTok.raw,
          });
        } else {
          blocks.push({
            kind: "code",
            language,
            code: codeTok.text,
            closed,
            raw: codeTok.raw,
          });
        }
        break;
      }
      case "mathBlock": {
        const mathTok = token as unknown as MathBlockToken;
        blocks.push({
          kind: "math",
          expression: mathTok.expression,
          closed: mathTok.closed,
          raw: mathTok.raw,
        });
        break;
      }
      case "hr": {
        blocks.push({ kind: "thematic_break", raw: token.raw });
        break;
      }
      case "blockquote": {
        const bq = token as Tokens.Blockquote;
        blocks.push({
          kind: "blockquote",
          blocks: convertMarkedBlockTokens(bq.tokens),
          raw: bq.raw,
        });
        break;
      }
      case "list": {
        const list = token as Tokens.List;
        const startNum =
          typeof list.start === "number" && Number.isFinite(list.start)
            ? list.start
            : 1;
        blocks.push({
          kind: "list",
          ordered: Boolean(list.ordered),
          start: startNum,
          items: list.items.map(convertListItem),
          raw: list.raw,
        });
        break;
      }
      case "table": {
        const table = token as Tokens.Table;
        const alignments: TableAlignment[] = table.align.map((a) =>
          a === "left" || a === "center" || a === "right" ? a : null,
        );
        const headers = table.header.map((cell) =>
          convertMarkedInlineTokens(cell.tokens),
        );
        const rows = table.rows.map((row) =>
          row.map((cell) => convertMarkedInlineTokens(cell.tokens)),
        );
        blocks.push({
          kind: "table",
          headers,
          alignments,
          rows,
          raw: table.raw,
        });
        break;
      }
      case "html": {
        // Security (AGENTS.md Rule 2): render raw HTML blocks as escaped literal text, never HTML.
        const rawText = token.raw.trim();
        if (rawText) {
          blocks.push({
            kind: "paragraph",
            children: [{ kind: "text", value: rawText }],
            raw: token.raw,
          });
        }
        break;
      }
      default: {
        const rawText =
          "raw" in token && typeof token.raw === "string"
            ? token.raw.trim()
            : "";
        if (rawText) {
          blocks.push({
            kind: "paragraph",
            children: [{ kind: "text", value: rawText }],
            raw: token.raw,
          });
        }
        break;
      }
    }
  }

  return blocks;
}

export function parseMarkdown(
  input: string,
  options?: { readonly streaming?: boolean },
): readonly MarkdownBlock[] {
  const cleaned = options?.streaming
    ? stripIncompleteTrailingCitation(input)
    : input;
  const normalized = cleaned.replace(/\r\n?/gu, "\n");
  if (!normalized.trim()) return [];
  const tokens = markedInstance.lexer(normalized);
  return convertMarkedBlockTokens(tokens);
}

export function formatCitationChip(citeId: string): string {
  const trimmed = citeId.trim();
  const numbered = /^(?:cite[-_]?)?(\d{1,3})$/iu.exec(trimmed);
  if (numbered) return `[${numbered[1]}]`;
  if (
    /^(?:web|source|doc|file|mail|msg|item|ref)[._-][a-f0-9]{6,}$/iu.test(
      trimmed,
    ) ||
    /^[a-z]+\.[a-f0-9]{12,}$/iu.test(trimmed) ||
    /^[a-f0-9]{8,}$/iu.test(trimmed) ||
    trimmed.length > 14
  ) {
    return "[source]";
  }
  return trimmed || "[source]";
}

export interface CitationPresentationLookup {
  readonly citationLabels?: Readonly<Record<string, string>>;
  readonly citationLocators?: Readonly<Record<string, string>>;
  readonly citationTitles?: Readonly<Record<string, string>>;
}

export interface CitationGroupSource {
  readonly citeId: string;
  readonly label: string;
  readonly locator?: string;
  readonly title?: string;
}

export type GroupedInlineNode =
  | Exclude<InlineNode, { readonly kind: "citation" }>
  | {
      readonly kind: "citation_group";
      readonly accessibleLabel: string;
      readonly displayText: string;
      readonly extraCount: number;
      readonly primaryLabel: string;
      readonly sources: readonly CitationGroupSource[];
      readonly unverified?: boolean;
    };

const ADJACENT_CITATION_SEPARATOR_RE = /^[\s,;/]*$/u;
const TRAILING_PUNCTUATION_AFTER_CITE_RE = /^[ \t]*([.?!]+|…|[,;:])(?=\s|$)/u;
const MAX_PILL_LABEL_LENGTH = 24;

function isOpaqueCitationId(value: string): boolean {
  return (
    /^(?:web|source|doc|file|mail|msg|item|ref)[._-][a-f0-9]{6,}$/iu.test(
      value,
    ) ||
    /^[a-z]+\.[a-f0-9]{12,}$/iu.test(value) ||
    /^[a-f0-9]{8,}$/iu.test(value)
  );
}

function cleanSingleLineText(raw: string): string {
  return Array.from(raw, (ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp <= 0x1f || cp === 0x7f ? " " : ch;
  })
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
}

function truncatePillLabel(raw: string, max = MAX_PILL_LABEL_LENGTH): string {
  const clean = cleanSingleLineText(raw);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Extracts a short, clean domain without a leading `www.` prefix from an
 * HTTP(S) locator URL (e.g. `https://www.alnwickcastle.com/dogs` -> `alnwickcastle.com`).
 */
export function formatCitationDomain(locator?: string): string | null {
  if (!locator) return null;
  const trimmed = locator.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "https:" && protocol !== "http:") return null;
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^www\d*\./u, "")
      .replace(/\.+$/u, "");
    return host || null;
  } catch {
    return null;
  }
}

function formatFallbackLocatorLabel(locator?: string): string | null {
  if (!locator) return null;
  const trimmed = locator.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) return null;
  const withoutHashOrQuery = trimmed.split(/[?#]/u)[0] ?? "";
  const segment = withoutHashOrQuery.split("/").filter(Boolean).at(-1);
  if (!segment || isOpaqueCitationId(segment)) return null;
  return truncatePillLabel(segment);
}

function normalizeBracketedSourceLabel(label: string): string {
  const clean = cleanSingleLineText(label);
  const numbered = /^\[(\d{1,3})\]$/u.exec(clean);
  if (numbered) return `Source ${numbered[1]}`;
  if (clean.toLowerCase() === "[source]") return "Source";
  return truncatePillLabel(clean);
}

/**
 * Resolves the concise display label for a single cited source inside a pill:
 * prefers a clean web domain (`alnwickcastle.com`), then a short source title,
 * then a readable file name, and finally a calm fallback (`Source 1` / `Source`).
 */
export function formatCitationPillSourceLabel(
  citeId: string,
  lookup?: CitationPresentationLookup,
): string {
  const locator = lookup?.citationLocators?.[citeId];
  const locatorDomain = formatCitationDomain(locator);
  if (locatorDomain) return locatorDomain;

  const title = lookup?.citationTitles?.[citeId];
  if (title) {
    const titleDomain = formatCitationDomain(title);
    if (titleDomain) return titleDomain;
    const cleanTitle = cleanSingleLineText(title);
    if (cleanTitle && !isOpaqueCitationId(cleanTitle)) {
      return truncatePillLabel(cleanTitle);
    }
  }

  const fileLabel = formatFallbackLocatorLabel(locator);
  if (fileLabel) return fileLabel;

  const mappedLabel = lookup?.citationLabels?.[citeId];
  if (mappedLabel) {
    const labelDomain = formatCitationDomain(mappedLabel);
    if (labelDomain) return labelDomain;
    return normalizeBracketedSourceLabel(mappedLabel);
  }

  return normalizeBracketedSourceLabel(formatCitationChip(citeId));
}

function citationDedupeKey(
  citeId: string,
  lookup?: CitationPresentationLookup,
): string {
  const locator = lookup?.citationLocators?.[citeId]?.trim();
  if (locator) {
    try {
      const parsed = new URL(locator);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return `url:${parsed.href}`;
      }
    } catch {
      // Non-URL locator (e.g. workspace-file:// or relative path)
    }
    return `loc:${locator}`;
  }
  const mappedLabel = lookup?.citationLabels?.[citeId]?.trim();
  if (mappedLabel && mappedLabel !== "[source]") {
    return `label:${mappedLabel}`;
  }
  return `id:${citeId}`;
}

function formatSingleSourceDescription(source: CitationGroupSource): string {
  const title = source.title ? cleanSingleLineText(source.title) : "";
  const domain = formatCitationDomain(source.locator);
  if (title && domain && title.toLowerCase() !== domain.toLowerCase()) {
    return `${title} (${domain})`;
  }
  if (title) return title;
  if (domain) return domain;
  return source.label;
}

function formatCitationGroupAccessibleLabel(
  sources: readonly CitationGroupSource[],
): string {
  if (sources.length === 0) return "View source";
  if (sources.length === 1) {
    return `View source: ${formatSingleSourceDescription(sources[0]!)}`;
  }
  return `View ${sources.length} sources: ${sources.map(formatSingleSourceDescription).join("; ")}`;
}

function appendTextToGroupedNodes(
  out: GroupedInlineNode[],
  value: string,
): void {
  if (!value) return;
  const prev = out[out.length - 1];
  if (prev && prev.kind === "text") {
    out[out.length - 1] = { kind: "text", value: prev.value + value };
  } else {
    out.push({ kind: "text", value });
  }
}

/**
 * Collapses adjacent `[[cite:...]]` markers into ONE subtle grouped source pill
 * (deduplicating repeated citations of the same source) and places the pill
 * cleanly after sentence-ending / clause punctuation with no stray spaces.
 */
export function groupInlineCitations(
  nodes: readonly InlineNode[],
  lookup?: CitationPresentationLookup,
): readonly GroupedInlineNode[] {
  const out: GroupedInlineNode[] = [];
  let i = 0;

  while (i < nodes.length) {
    const node = nodes[i]!;
    if (node.kind !== "citation") {
      if (node.kind === "text") {
        appendTextToGroupedNodes(out, node.value);
      } else {
        out.push(node);
      }
      i += 1;
      continue;
    }

    // Collect this citation and any immediately adjacent citations separated only
    // by whitespace, commas, semicolons, or slashes.
    const rawIds: string[] = [node.citeId];
    let cursor = i + 1;
    while (cursor < nodes.length) {
      const next = nodes[cursor]!;
      if (next.kind === "citation") {
        rawIds.push(next.citeId);
        cursor += 1;
        continue;
      }
      if (
        next.kind === "text" &&
        ADJACENT_CITATION_SEPARATOR_RE.test(next.value)
      ) {
        let lookahead = cursor + 1;
        while (lookahead < nodes.length) {
          const lookaheadNode = nodes[lookahead]!;
          if (
            lookaheadNode.kind === "text" &&
            ADJACENT_CITATION_SEPARATOR_RE.test(lookaheadNode.value)
          ) {
            lookahead += 1;
            continue;
          }
          break;
        }
        if (lookahead < nodes.length && nodes[lookahead]!.kind === "citation") {
          cursor = lookahead;
          continue;
        }
      }
      break;
    }

    // Deduplicate identical sources inside the adjacent cluster while preserving order.
    const seenKeys = new Set<string>();
    const sources: CitationGroupSource[] = [];
    for (const citeId of rawIds) {
      const key = citationDedupeKey(citeId, lookup);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const locator = lookup?.citationLocators?.[citeId];
      const title = lookup?.citationTitles?.[citeId];
      sources.push({
        citeId,
        label: formatCitationPillSourceLabel(citeId, lookup),
        ...(locator ? { locator } : {}),
        ...(title ? { title } : {}),
      });
    }

    // Tighten trailing spaces before the pill (and remove any stray space before `.` / `?` / `!`).
    const prev = out[out.length - 1];
    if (prev && prev.kind === "text") {
      let trimmed = prev.value.replace(/[ \t]+$/u, "");
      trimmed = trimmed.replace(/([^\s.])[ \t]+([.?!,:;])$/u, "$1$2");
      if (trimmed === "") {
        out.pop();
      } else {
        out[out.length - 1] = { kind: "text", value: trimmed };
      }
    }

    // If punctuation immediately follows the citation cluster (e.g. `[[cite:1]].`),
    // move that punctuation cleanly in front of the pill so it sits after the sentence.
    let remainderAfterPunct: string | null = null;
    if (out.length > 0 && cursor < nodes.length) {
      const afterNode = nodes[cursor]!;
      if (afterNode.kind === "text") {
        const punctMatch = TRAILING_PUNCTUATION_AFTER_CITE_RE.exec(
          afterNode.value,
        );
        if (punctMatch) {
          const punct = punctMatch[1]!;
          const lastOut = out[out.length - 1];
          const alreadyEndsWithSameDot =
            punct === "." &&
            lastOut?.kind === "text" &&
            lastOut.value.endsWith(".");
          if (!alreadyEndsWithSameDot) {
            appendTextToGroupedNodes(out, punct);
          }
          remainderAfterPunct = afterNode.value.slice(punctMatch[0].length);
          cursor += 1;
        }
      }
    }

    const hasUsableLocator = (src: CitationGroupSource): boolean => {
      const loc = src.locator?.trim() ?? "";
      if (!loc) return false;
      if (/^https?:\/\/\S+/iu.test(loc)) return true;
      if (/^(?:workspace-file|teyrin-service):\/\//iu.test(loc)) return true;
      return /[./]/u.test(loc) && !isOpaqueCitationId(loc);
    };
    const verifiedSources = sources.filter(hasUsableLocator);
    const isUnverified = verifiedSources.length === 0;
    const primaryLabel = isUnverified
      ? "Unverified"
      : (verifiedSources[0]?.label ?? sources[0]?.label ?? "Source");
    const extraCount = isUnverified
      ? 0
      : Math.max(0, verifiedSources.length - 1);
    const displayText = isUnverified
      ? "Unverified"
      : extraCount > 0
        ? `${primaryLabel} +${extraCount}`
        : primaryLabel;

    out.push({
      kind: "citation_group",
      accessibleLabel: isUnverified
        ? "Unverified source — link unavailable"
        : formatCitationGroupAccessibleLabel(verifiedSources),
      displayText,
      extraCount,
      primaryLabel,
      sources: isUnverified ? sources : verifiedSources,
      ...(isUnverified ? { unverified: true } : {}),
    });

    if (remainderAfterPunct) {
      appendTextToGroupedNodes(out, remainderAfterPunct);
    }

    i = cursor;
  }

  return out;
}

/**
 * Drops a citation that repeats the previous chip's label when only
 * whitespace separates them, so "claim [[cite:1]] [[cite:web.ab12]]" for the
 * same source shows one chip, not "[1] [1]".
 */
export function collapseRepeatedCitations(
  nodes: readonly InlineNode[],
  labelFor: (citeId: string) => string,
): readonly InlineNode[] {
  const out: InlineNode[] = [];
  let lastLabel: string | undefined;
  let lastId: string | undefined;
  let pendingWhitespace: InlineNode[] = [];
  for (const node of nodes) {
    if (node.kind === "citation") {
      const label = labelFor(node.citeId);
      // "[source]" is a generic label: only collapse it for the same id.
      const sameSource =
        node.citeId === lastId || (label === lastLabel && label !== "[source]");
      if (lastLabel !== undefined && sameSource) {
        pendingWhitespace = [];
        continue;
      }
      out.push(...pendingWhitespace, node);
      pendingWhitespace = [];
      lastLabel = label;
      lastId = node.citeId;
      continue;
    }
    if (
      lastLabel !== undefined &&
      node.kind === "text" &&
      node.value.trim() === ""
    ) {
      pendingWhitespace.push(node);
      continue;
    }
    out.push(...pendingWhitespace, node);
    pendingWhitespace = [];
    lastLabel = undefined;
    lastId = undefined;
  }
  out.push(...pendingWhitespace);
  return out;
}

export interface ExportableCitationInput {
  readonly claim?: string;
  readonly id?: string;
  readonly locator: string;
  readonly title: string;
}

function isExportableCitationLocator(locator: string): boolean {
  const trimmed = locator.trim();
  if (!trimmed) return false;
  if (/^https?:\/\/\S+/iu.test(trimmed)) return true;
  if (/^(?:workspace-file|teyrin-service):\/\//iu.test(trimmed)) return true;
  return /[./]/u.test(trimmed) && !isOpaqueCitationId(trimmed);
}

/**
 * Formats assistant Markdown for copy/export so verified `[[cite:...]]` markers
 * keep numbered references linked to a `Sources` list (title, URL, and optional
 * claim), while marker-only citations with missing URLs are clearly labelled
 * `[unverified]` instead of broken links.
 */
export function formatMarkdownWithCitationsForExport(
  markdown: string,
  citations?: readonly ExportableCitationInput[],
): string {
  const list = (citations ?? []).filter((cite) =>
    isExportableCitationLocator(cite.locator),
  );
  if (list.length === 0 && !/\[\[cite:[^\]]+\]\]/iu.test(markdown)) {
    return markdown;
  }
  const indexById = new Map<string, number>();
  list.forEach((cite, idx) => {
    const num = idx + 1;
    if (cite.id?.trim()) indexById.set(cite.id.trim(), num);
    indexById.set(`cite-${num}`, num);
    indexById.set(String(num), num);
  });
  const replaced = markdown.replace(
    /\[\[cite:([^\]]+)\]\]/giu,
    (_full, rawId: string) => {
      const num = indexById.get(rawId.trim());
      return num !== undefined ? `[${num}]` : "[unverified]";
    },
  );
  if (list.length === 0) return replaced;
  const sourcesLines = list.map((cite, idx) => {
    const base = `[${idx + 1}] ${cleanSingleLineText(cite.title || cite.locator)} — ${cite.locator.trim()}`;
    return cite.claim?.trim()
      ? `${base}\n    > ${cleanSingleLineText(cite.claim)}`
      : base;
  });
  return `${replaced.trimEnd()}\n\n### Sources\n${sourcesLines.join("\n")}`;
}
