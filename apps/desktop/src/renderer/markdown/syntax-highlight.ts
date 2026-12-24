import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("python", python);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("json", json);
hljs.registerLanguage("css", css);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("go", go);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("powershell", powershell);

export type SyntaxTokenType =
  | "plain"
  | "keyword"
  | "string"
  | "number"
  | "comment"
  | "fn"
  | "type"
  | "operator"
  | "tag"
  | "attr"
  | "punctuation"
  | "diff-add"
  | "diff-del"
  | "diff-hunk";

export interface SyntaxToken {
  readonly type: SyntaxTokenType;
  readonly value: string;
}

type CanonicalLanguage =
  | "ts"
  | "python"
  | "json"
  | "shell"
  | "sql"
  | "html"
  | "css"
  | "rust"
  | "go"
  | "yaml"
  | "kotlin"
  | "swift"
  | "markdown"
  | "diff"
  | "plain";

type RegisteredHljsLanguage =
  | "typescript"
  | "javascript"
  | "python"
  | "bash"
  | "json"
  | "css"
  | "xml"
  | "sql"
  | "yaml"
  | "kotlin"
  | "swift"
  | "rust"
  | "go"
  | "diff"
  | "markdown"
  | "powershell";

const LANG_ALIASES: Readonly<Record<string, CanonicalLanguage>> = {
  ts: "ts",
  tsx: "ts",
  typescript: "ts",
  mts: "ts",
  cts: "ts",
  js: "ts",
  jsx: "ts",
  javascript: "ts",
  mjs: "ts",
  cjs: "ts",
  py: "python",
  python: "python",
  json: "json",
  jsonc: "json",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  shell: "shell",
  ps1: "shell",
  powershell: "shell",
  pwsh: "shell",
  sql: "sql",
  sqlite: "sql",
  postgres: "sql",
  postgresql: "sql",
  mysql: "sql",
  html: "html",
  htm: "html",
  xml: "html",
  svg: "html",
  css: "css",
  scss: "css",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  yml: "yaml",
  yaml: "yaml",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  swift: "swift",
  md: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
};

const HLJS_LANG_ALIASES: Readonly<Record<string, RegisteredHljsLanguage>> = {
  ts: "typescript",
  tsx: "typescript",
  typescript: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  python: "python",
  json: "json",
  jsonc: "json",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  ps1: "powershell",
  powershell: "powershell",
  pwsh: "powershell",
  sql: "sql",
  sqlite: "sql",
  postgres: "sql",
  postgresql: "sql",
  mysql: "sql",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  css: "css",
  scss: "css",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  yml: "yaml",
  yaml: "yaml",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  swift: "swift",
  md: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
};

export function normalizeLanguage(language?: string): CanonicalLanguage {
  return language
    ? (LANG_ALIASES[language.trim().toLowerCase()] ?? "plain")
    : "plain";
}

function resolveHljsLanguage(language?: string): RegisteredHljsLanguage | null {
  if (!language) return null;
  return HLJS_LANG_ALIASES[language.trim().toLowerCase()] ?? null;
}

function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(?:amp|lt|gt|quot|#x27|#39|#x2F);/gu, (entity) => {
    switch (entity) {
      case "&amp;":
        return "&";
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      case "&quot;":
        return '"';
      case "&#x27;":
      case "&#39;":
        return "'";
      case "&#x2F;":
        return "/";
      default:
        return entity;
    }
  });
}

function mapHljsClassToTokenType(
  classAttr: string,
  isDiff: boolean,
): SyntaxTokenType {
  const parts = classAttr.trim().split(/\s+/u);
  const primary = parts[0] ?? "";
  const secondary = parts[1] ?? "";

  if (isDiff) {
    if (primary === "hljs-addition") return "diff-add";
    if (primary === "hljs-deletion") return "diff-del";
    if (primary === "hljs-meta") return "diff-hunk";
    if (primary === "hljs-comment") return "comment";
    return "plain";
  }

  switch (primary) {
    case "hljs-comment":
    case "hljs-quote":
    case "hljs-doctag":
      return "comment";
    case "hljs-string":
    case "hljs-regexp":
    case "hljs-template-tag":
      return "string";
    case "hljs-number":
      return "number";
    case "hljs-keyword":
    case "hljs-literal":
    case "hljs-built_in":
    case "hljs-selector-tag":
    case "hljs-section":
    case "hljs-meta":
      return "keyword";
    case "hljs-title":
      if (secondary === "function_") return "fn";
      if (secondary === "class_") return "type";
      return "fn";
    case "hljs-type":
    case "hljs-symbol":
      return "type";
    case "hljs-tag":
    case "hljs-name":
      return "tag";
    case "hljs-attr":
    case "hljs-attribute":
    case "hljs-property":
    case "hljs-selector-class":
    case "hljs-selector-id":
    case "hljs-selector-attr":
    case "hljs-selector-pseudo":
    case "hljs-variable":
      return "attr";
    case "hljs-operator":
      return "operator";
    case "hljs-punctuation":
    case "hljs-subst":
      return "punctuation";
    case "hljs-addition":
      return "diff-add";
    case "hljs-deletion":
      return "diff-del";
    default:
      return "plain";
  }
}

function pushToken(
  out: SyntaxToken[],
  type: SyntaxTokenType,
  value: string,
): void {
  if (!value) return;
  const prev = out[out.length - 1];
  if (prev && prev.type === type) {
    out[out.length - 1] = { type, value: prev.value + value };
  } else {
    out.push({ type, value });
  }
}

function parseHljsHtmlToTokens(
  html: string,
  isDiff: boolean,
): readonly SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const stack: SyntaxTokenType[] = [];
  const tagRe = /<span class="([^"]+)">|<\/span>/gu;
  let lastIndex = 0;

  for (const match of html.matchAll(tagRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      const text = decodeHtmlEntities(html.slice(lastIndex, idx));
      const currentType = stack[stack.length - 1] ?? "plain";
      if (
        isDiff &&
        currentType === "plain" &&
        text === "\n" &&
        out.length > 0 &&
        (out[out.length - 1]!.type === "diff-hunk" ||
          out[out.length - 1]!.type === "diff-add" ||
          out[out.length - 1]!.type === "diff-del")
      ) {
        const last = out[out.length - 1]!;
        out[out.length - 1] = { type: last.type, value: last.value + "\n" };
      } else {
        pushToken(out, currentType, text);
      }
    }

    if (match[0] === "</span>") {
      stack.pop();
    } else {
      const mapped = mapHljsClassToTokenType(match[1] ?? "", isDiff);
      const inherited = stack[stack.length - 1] ?? "plain";
      stack.push(mapped === "plain" ? inherited : mapped);
    }
    lastIndex = idx + match[0].length;
  }

  if (lastIndex < html.length) {
    const tail = decodeHtmlEntities(html.slice(lastIndex));
    const currentType = stack[stack.length - 1] ?? "plain";
    pushToken(out, currentType, tail);
  }

  return out;
}

export function tokenizeCode(
  code: string,
  language?: string,
): readonly SyntaxToken[] {
  if (!code) return [];
  const hljsLang = resolveHljsLanguage(language);
  if (!hljsLang) {
    return [{ type: "plain", value: code }];
  }
  try {
    const highlighted = hljs.highlight(code, {
      language: hljsLang,
      ignoreIllegals: true,
    });
    return parseHljsHtmlToTokens(highlighted.value, hljsLang === "diff");
  } catch {
    return [{ type: "plain", value: code }];
  }
}
