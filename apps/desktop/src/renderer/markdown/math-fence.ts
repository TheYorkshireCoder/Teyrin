/*
 * Models often put display maths in a ```latex or ```math fence instead of
 * $$ … $$. Claude renders those as maths, so Teyrin does too. A fence that
 * holds a whole LaTeX document (preamble, \begin{document}) stays as code.
 */

const MATH_FENCE_LANGUAGES = new Set(["latex", "tex", "math", "katex"]);

const DOCUMENT_MARKERS =
  /\\(?:documentclass|usepackage|begin\{document\}|section|chapter|newcommand|input|include)\b/u;

const MAX_MATH_FENCE_CHARS = 4_000;

/** Returns the expression to render as display maths, or null to keep code. */
export function mathFenceExpression(
  language: string,
  code: string,
): string | null {
  if (!MATH_FENCE_LANGUAGES.has(language.trim().toLowerCase())) return null;
  let expression = code.trim();
  if (!expression || expression.length > MAX_MATH_FENCE_CHARS) return null;
  if (DOCUMENT_MARKERS.test(expression)) return null;
  const wrappers: readonly (readonly [string, string])[] = [
    ["$$", "$$"],
    ["\\[", "\\]"],
    ["$", "$"],
  ];
  for (const [open, close] of wrappers) {
    if (
      expression.length > open.length + close.length &&
      expression.startsWith(open) &&
      expression.endsWith(close)
    ) {
      expression = expression.slice(open.length, -close.length).trim();
      break;
    }
  }
  return expression || null;
}
