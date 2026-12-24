import katex from "katex";
import { memo, useMemo } from "react";

export interface MathRenderProps {
  readonly expression: string;
  readonly display?: boolean;
}

/**
 * Renders a LaTeX math expression via KaTeX into native MathML markup.
 *
 * Security: `trust: false` is always enforced so KaTeX rejects untrusted
 * commands (`\href`, `\url`, `\htmlClass`, `\htmlStyle`, `\includegraphics`).
 * Bundle budget: `output: "mathml"` uses Chromium's native MathML Core engine
 * in Electron without shipping ~1.05 MiB of KaTeX font files in `app.asar`.
 */
export function renderLatexMath(expression: string, display = false): string {
  if (!expression.trim()) return "";
  try {
    return katex.renderToString(expression, {
      displayMode: display,
      output: "mathml",
      throwOnError: false,
      trust: false,
      strict: "ignore",
      errorColor: "var(--teyrin-danger)",
    });
  } catch {
    return "";
  }
}

/**
 * Defence in depth for the raw-HTML inserts below. KaTeX already escapes its
 * output with `trust: false`, so markup from a web page, file or model reply is
 * inert. This pass keeps that guarantee independent of the KaTeX version:
 * anything that is not KaTeX's own MathML output (a `<script>`, an `<img>` with
 * a remote source, an `on*` handler, a `javascript:` URL) is dropped before it
 * reaches the document.
 *
 * The allowlist is derived from KaTeX's `output: "mathml"` renderer. If KaTeX
 * starts emitting a new element it is stripped rather than rendered, so add it
 * here deliberately.
 */
const SAFE_MATH_TAG =
  /^\/?(?:math|semantics|annotation|mrow|mi|mo|mn|ms|mtext|mspace|mfrac|msqrt|mroot|mstyle|merror|mpadded|mphantom|mfenced|menclose|munder|mover|munderover|mmultiscripts|mprescripts|none|msub|msup|msubsup|mtable|mtr|mlabeledtr|mtd|maction)$/;
const SAFE_MATH_ATTRIBUTE =
  /^(?:class|style|aria-hidden|aria-label|role|display|mathvariant|mathcolor|mathbackground|mathsize|displaystyle|scriptlevel|stretchy|fence|separator|largeop|movablelimits|accent|accentunder|linethickness|equalrows|equalcolumns|columnspacing|rowspacing|columnalign|rowalign|columnlines|rowlines|frame|framespacing|notation|encoding|symmetric|minsize|maxsize|width|height|depth|voffset|lspace|rspace|form|ref)$/i;
const DANGEROUS_ATTRIBUTE_VALUE =
  /(?:javascript|vbscript|data:text\/html|expression\s*\()/i;

export function sanitiseMathMarkup(markup: string): string {
  if (!markup) return "";
  if (typeof DOMParser === "undefined") return "";
  const parsed = new DOMParser().parseFromString(markup, "text/html");
  const remove: Element[] = [];
  for (const element of Array.from(parsed.body.querySelectorAll("*"))) {
    if (!SAFE_MATH_TAG.test(element.tagName.toLowerCase())) {
      remove.push(element);
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      if (
        !SAFE_MATH_ATTRIBUTE.test(attribute.name) ||
        DANGEROUS_ATTRIBUTE_VALUE.test(attribute.value)
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  }
  for (const element of remove) element.remove();
  return parsed.body.innerHTML;
}

export const MathRender = memo(function MathRender({
  expression,
  display = false,
}: MathRenderProps) {
  const renderedMarkup = useMemo(
    () => sanitiseMathMarkup(renderLatexMath(expression, display)),
    [display, expression],
  );

  if (!renderedMarkup) {
    if (display) {
      return (
        <div className="md-math-block" role="math" aria-label={expression}>
          <span className="md-math md-math--display">{expression}</span>
        </div>
      );
    }
    return (
      <span
        className="md-math md-math--inline"
        role="math"
        aria-label={expression}
      >
        {expression}
      </span>
    );
  }

  if (display) {
    return (
      <div className="md-math-block" role="math" aria-label={expression}>
        <span
          className="md-math md-math--display"
          dangerouslySetInnerHTML={{ __html: renderedMarkup }}
        />
      </div>
    );
  }

  return (
    <span
      className="md-math md-math--inline"
      role="math"
      aria-label={expression}
      dangerouslySetInnerHTML={{ __html: renderedMarkup }}
    />
  );
});
