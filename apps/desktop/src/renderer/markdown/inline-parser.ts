import { Marked } from "marked";
import type { Token, TokenizerAndRendererExtension, Tokens } from "marked";

export type InlineNode =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "strong"; readonly children: readonly InlineNode[] }
  | { readonly kind: "em"; readonly children: readonly InlineNode[] }
  | { readonly kind: "del"; readonly children: readonly InlineNode[] }
  | { readonly kind: "code"; readonly value: string }
  | { readonly kind: "math"; readonly expression: string }
  | {
      readonly kind: "link";
      readonly href: string;
      readonly children: readonly InlineNode[];
    }
  | { readonly kind: "citation"; readonly citeId: string }
  | { readonly kind: "break" };

export interface MathBlockToken {
  readonly type: "mathBlock";
  readonly raw: string;
  readonly expression: string;
  readonly closed: boolean;
}

export interface MathInlineToken {
  readonly type: "mathInline";
  readonly raw: string;
  readonly expression: string;
}

export interface CitationInlineToken {
  readonly type: "citation";
  readonly raw: string;
  readonly citeId: string;
}

const SAFE_URL_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

export function sanitizeLinkUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//")) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  if (trimmed.startsWith("#")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    return SAFE_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

function findClosingInlineDollar(input: string, start: number): number {
  if (start >= input.length || /\s/u.test(input[start]!)) return -1;
  for (let i = start; i < input.length; i += 1) {
    if (input[i] === "\\") {
      i += 1;
      continue;
    }
    if (input[i] === "\n") return -1;
    if (input[i] === "$") {
      if (/\s/u.test(input[i - 1]!)) return -1;
      const after = input[i + 1];
      if (after !== undefined && /\d/u.test(after)) return -1;
      return i;
    }
  }
  return -1;
}

const mathBlockExtension: TokenizerAndRendererExtension = {
  name: "mathBlock",
  level: "block",
  start(src: string): number {
    const idxDollar = src.search(/^ {0,3}\$\$/mu);
    const idxBracket = src.search(/^ {0,3}\\\[/mu);
    if (idxDollar < 0) return idxBracket;
    if (idxBracket < 0) return idxDollar;
    return Math.min(idxDollar, idxBracket);
  },
  tokenizer(src: string): MathBlockToken | undefined {
    const openMatch = /^ {0,3}(\$\$|\\\[)/u.exec(src);
    if (!openMatch) return undefined;

    const openTok = openMatch[1]!;
    const closeTok = openTok === "\\[" ? "\\]" : "$$";
    const afterOpenStart = openMatch[0].length;
    const firstNewline = src.indexOf("\n", afterOpenStart);
    const firstLineRest =
      firstNewline < 0
        ? src.slice(afterOpenStart)
        : src.slice(afterOpenStart, firstNewline);

    const sameLineClose = firstLineRest.indexOf(closeTok);
    if (sameLineClose >= 0) {
      const endOfLine = firstNewline < 0 ? src.length : firstNewline + 1;
      const trailing = firstLineRest.slice(sameLineClose + closeTok.length);
      if (trailing.trim().length === 0) {
        return {
          type: "mathBlock",
          raw: src.slice(0, endOfLine),
          expression: firstLineRest.slice(0, sameLineClose).trim(),
          closed: true,
        };
      }
    }

    if (firstNewline < 0) {
      return {
        type: "mathBlock",
        raw: src,
        expression: firstLineRest.trim(),
        closed: false,
      };
    }

    const closeIdx = src.indexOf(closeTok, firstNewline + 1);
    if (closeIdx >= 0) {
      const afterClose = closeIdx + closeTok.length;
      const nextNewline = src.indexOf("\n", afterClose);
      const rawEnd = nextNewline < 0 ? src.length : nextNewline + 1;
      return {
        type: "mathBlock",
        raw: src.slice(0, rawEnd),
        expression: src.slice(afterOpenStart, closeIdx).trim(),
        closed: true,
      };
    }

    return {
      type: "mathBlock",
      raw: src,
      expression: src.slice(afterOpenStart).trim(),
      closed: false,
    };
  },
  renderer(): string {
    return "";
  },
};

const citationInlineExtension: TokenizerAndRendererExtension = {
  name: "citation",
  level: "inline",
  start(src: string): number {
    return src.indexOf("[[cite:");
  },
  tokenizer(src: string): CitationInlineToken | undefined {
    const match = /^\[\[cite:([^\]]+)\]\]/u.exec(src);
    if (!match) return undefined;
    const citeId = match[1]!.trim();
    if (!citeId) return undefined;
    return {
      type: "citation",
      raw: match[0],
      citeId,
    };
  },
  renderer(): string {
    return "";
  },
};

const mathInlineExtension: TokenizerAndRendererExtension = {
  name: "mathInline",
  level: "inline",
  start(src: string): number {
    const idxDollar = src.indexOf("$");
    const idxParen = src.indexOf("\\(");
    if (idxDollar < 0) return idxParen;
    if (idxParen < 0) return idxDollar;
    return Math.min(idxDollar, idxParen);
  },
  tokenizer(src: string): MathInlineToken | undefined {
    if (src.startsWith("\\(")) {
      const end = src.indexOf("\\)", 2);
      if (end > 2) {
        return {
          type: "mathInline",
          raw: src.slice(0, end + 2),
          expression: src.slice(2, end).trim(),
        };
      }
      return undefined;
    }

    if (src.startsWith("$") && src[1] !== "$") {
      const end = findClosingInlineDollar(src, 1);
      if (end > 1) {
        return {
          type: "mathInline",
          raw: src.slice(0, end + 1),
          expression: src.slice(1, end).trim(),
        };
      }
    }

    return undefined;
  },
  renderer(): string {
    return "";
  },
};

export const markedInstance = new Marked({
  gfm: true,
  breaks: false,
});

markedInstance.use({
  extensions: [
    mathBlockExtension,
    citationInlineExtension,
    mathInlineExtension,
  ],
});

function pushTextNode(out: InlineNode[], value: string): void {
  if (!value) return;
  const prev = out[out.length - 1];
  if (prev && prev.kind === "text") {
    out[out.length - 1] = { kind: "text", value: prev.value + value };
  } else {
    out.push({ kind: "text", value });
  }
}

function appendInlineNodes(
  out: InlineNode[],
  nodes: readonly InlineNode[],
): void {
  for (const node of nodes) {
    if (node.kind === "text") {
      pushTextNode(out, node.value);
    } else {
      out.push(node);
    }
  }
}

export function convertMarkedInlineTokens(
  tokens: readonly Token[] | undefined,
): readonly InlineNode[] {
  if (!tokens || tokens.length === 0) return [];
  const out: InlineNode[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const textTok = token as Tokens.Text;
        if (textTok.tokens && textTok.tokens.length > 0) {
          appendInlineNodes(out, convertMarkedInlineTokens(textTok.tokens));
        } else {
          pushTextNode(out, textTok.text);
        }
        break;
      }
      case "escape": {
        const escTok = token as Tokens.Escape;
        pushTextNode(out, escTok.text);
        break;
      }
      case "html": {
        // Security (AGENTS.md Rule 2): never interpret untrusted raw HTML; only
        // bare `<br>` / `<br/>` / `<br />` (no attributes) maps to a safe break.
        if (/^<br\s*\/?>$/iu.test(token.raw.trim())) {
          out.push({ kind: "break" });
        } else {
          pushTextNode(out, token.raw);
        }
        break;
      }
      case "strong": {
        const strongTok = token as Tokens.Strong;
        out.push({
          kind: "strong",
          children: convertMarkedInlineTokens(strongTok.tokens),
        });
        break;
      }
      case "em": {
        const emTok = token as Tokens.Em;
        out.push({
          kind: "em",
          children: convertMarkedInlineTokens(emTok.tokens),
        });
        break;
      }
      case "del": {
        const delTok = token as Tokens.Del;
        out.push({
          kind: "del",
          children: convertMarkedInlineTokens(delTok.tokens),
        });
        break;
      }
      case "codespan": {
        const codeTok = token as Tokens.Codespan;
        out.push({ kind: "code", value: codeTok.text });
        break;
      }
      case "br": {
        out.push({ kind: "break" });
        break;
      }
      case "link": {
        const linkTok = token as Tokens.Link;
        const safeHref = sanitizeLinkUrl(linkTok.href);
        const children = convertMarkedInlineTokens(linkTok.tokens);
        if (safeHref) {
          out.push({
            kind: "link",
            href: safeHref,
            children:
              children.length > 0
                ? children
                : [{ kind: "text", value: linkTok.text || safeHref }],
          });
        } else {
          appendInlineNodes(
            out,
            children.length > 0
              ? children
              : [{ kind: "text", value: linkTok.text }],
          );
        }
        break;
      }
      case "image": {
        // Never auto-fetch remote images from untrusted markdown content.
        const imgTok = token as Tokens.Image;
        pushTextNode(out, imgTok.text || imgTok.raw);
        break;
      }
      case "mathInline": {
        const mathTok = token as unknown as MathInlineToken;
        out.push({ kind: "math", expression: mathTok.expression });
        break;
      }
      case "citation": {
        const citeTok = token as unknown as CitationInlineToken;
        out.push({ kind: "citation", citeId: citeTok.citeId });
        break;
      }
      default: {
        if ("raw" in token && typeof token.raw === "string") {
          pushTextNode(out, token.raw);
        }
        break;
      }
    }
  }

  return out;
}

const PARTIAL_TRAILING_CITATION_RE = /\[\[(?:cite|source):[^\]]*$/u;
const PARTIAL_CITATION_PREFIXES = ["[[cite:", "[[source:"] as const;

const PLACEHOLDER_SOURCE_TAG_RE =
  /^(?:id|source_?id|<[^>]*>|tag|example|placeholder)$/iu;

const FENCED_CODE_BLOCK_RE =
  /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[~`]*[ \t]*$|$)/gmu;
const INLINE_CODE_SPAN_RE = /(`+)(?:[^`]|(?!\1)`)+?\1/gu;

const DROPPED_TAG_SENTINEL = "\uFDD0";

function cleanupDroppedTagSentinels(text: string): string {
  if (!text.includes(DROPPED_TAG_SENTINEL)) return text;
  return text
    .replace(/[ \t]*(?:\uFDD0[ \t]*)+(?=[.,!?;:)\]])/gu, "")
    .replace(/(^|\n)[ \t]*(?:\uFDD0[ \t]*)+/gu, "$1")
    .replace(/([ \t])(?:\uFDD0[ \t]*)+/gu, " ")
    .replace(/(?:\uFDD0[ \t]*)+([ \t])/gu, " ")
    .replace(/\uFDD0+/gu, "");
}

function sanitizeProseSourceTags(
  prose: string,
  options?: {
    readonly enforceValidCiteIds?: boolean;
    readonly validSourceIds?: ReadonlySet<string>;
  },
): string {
  if (
    !prose.includes("[[source:") &&
    !prose.includes("[[cite:") &&
    !prose.includes("[source:")
  ) {
    return prose;
  }
  const validIds = options?.validSourceIds;
  const enforceCite = options?.enforceValidCiteIds === true;
  const cleanedInput = prose.replaceAll(DROPPED_TAG_SENTINEL, "");

  let out = cleanedInput.replace(
    /\[\[(source|cite):([^\]]+)\]\]/giu,
    (full, rawKind: string, rawTag: string) => {
      const kind = rawKind.toLowerCase();
      const tag = rawTag.trim();
      const isPlaceholder = !tag || PLACEHOLDER_SOURCE_TAG_RE.test(tag);

      if (!isPlaceholder) {
        if (kind === "source") {
          if (validIds?.has(tag)) {
            return `[[cite:${tag}]]`;
          }
        } else if (!enforceCite || validIds?.has(tag)) {
          return full;
        }
      }
      return DROPPED_TAG_SENTINEL;
    },
  );

  out = out.replace(
    /(?<!\[)\[source:(?:id|source_?id|<[^>]+>)\](?!\])/giu,
    DROPPED_TAG_SENTINEL,
  );

  return cleanupDroppedTagSentinels(out);
}

/**
 * Smaller Point #7: Strips literal placeholder `[[source:ID]]` / `[[cite:ID]]`
 * and any `[[source:<tag>]]` (or unverified `[[cite:<tag>]]` when
 * `enforceValidCiteIds` is true) that does not match a real `sourceId` in
 * `validSourceIds`, while leaving fenced code blocks and inline code spans
 * completely untouched.
 */
export function sanitizeUnverifiedSourceTagsOutsideCodeV1(
  content: string,
  options?: {
    readonly enforceValidCiteIds?: boolean;
    readonly validSourceIds?: ReadonlySet<string>;
  },
): string {
  if (!content) return content;
  if (
    !content.includes("[[source:") &&
    !content.includes("[[cite:") &&
    !content.includes("[source:")
  ) {
    return content;
  }

  const sanitizeOutsideInlineCode = (segment: string): string => {
    let result = "";
    let lastIdx = 0;
    for (const match of segment.matchAll(INLINE_CODE_SPAN_RE)) {
      const idx = match.index ?? 0;
      if (idx > lastIdx) {
        result += sanitizeProseSourceTags(segment.slice(lastIdx, idx), options);
      }
      result += match[0];
      lastIdx = idx + match[0].length;
    }
    if (lastIdx < segment.length) {
      result += sanitizeProseSourceTags(segment.slice(lastIdx), options);
    }
    return result;
  };

  let output = "";
  let cursor = 0;
  for (const fenceMatch of content.matchAll(FENCED_CODE_BLOCK_RE)) {
    const idx = fenceMatch.index ?? 0;
    if (idx > cursor) {
      output += sanitizeOutsideInlineCode(content.slice(cursor, idx));
    }
    output += fenceMatch[0];
    cursor = idx + fenceMatch[0].length;
  }
  if (cursor < content.length) {
    output += sanitizeOutsideInlineCode(content.slice(cursor));
  }
  return output;
}

/**
 * Strips an incomplete trailing `[[cite:...` or `[[source:...` marker during
 * streaming so raw tag fragments never flicker in the rendered reply before
 * closing `]]` arrives.
 */
export function stripIncompleteTrailingCitation(input: string): string {
  if (!input) return input;
  const fullMatch = PARTIAL_TRAILING_CITATION_RE.exec(input);
  if (fullMatch) {
    return input.slice(0, fullMatch.index);
  }
  for (const prefix of PARTIAL_CITATION_PREFIXES) {
    const maxPrefix = Math.min(input.length, prefix.length - 1);
    for (let len = maxPrefix; len >= 2; len -= 1) {
      if (input.endsWith(prefix.slice(0, len))) {
        return input.slice(0, -len);
      }
    }
  }
  return input;
}

export function parseInline(
  input: string,
  options?: { readonly streaming?: boolean },
): readonly InlineNode[] {
  if (!input) return [];
  const raw = options?.streaming
    ? stripIncompleteTrailingCitation(input)
    : input;
  if (!raw) return [];
  const normalized = raw.replace(/\r\n?/gu, "\n");
  const tokens = markedInstance.Lexer.lexInline(
    normalized,
    markedInstance.defaults,
  );
  return convertMarkedInlineTokens(tokens);
}
