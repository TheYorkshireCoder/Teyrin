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
      children =
        lead.tokens && lead.tokens.length > 0
          ? convertMarkedInlineTokens(lead.tokens)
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
