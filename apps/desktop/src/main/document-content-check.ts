/*
 * What a finished document says matters as much as whether the file opens.
 * Two guards apply to every document, whatever it is about: drawings made of
 * typed characters are refused, and the model is asked to check its own facts,
 * sums and sizes before handing the file over.
 */

const TYPED_BORDER =
  /^\s*(?:\|?\s*\+[-=_+ ]{4,}\+?|[┌├└╔╠╚][─═┬┼┴╦╬╩ ]{4,}.?)\s*\|?\s*$/u;

export const TYPED_DRAWING_REFUSED =
  "Replace the typed drawing with a diagram block. Use schematic for a floor plan, elevation or section, layers for an assembly, or flowchart for connections. Keep the surrounding content and label unknown dimensions.";

export const CONTENT_CHECK_CUE = [
  "Before handing over the file, compare the document with the supplied facts. Use documents.edit where supported to correct errors, or recreate a corrected PDF if needed:",
  "1. Sizes, times and quantities fit together, and fit every limit it states. Do the sums.",
  "2. Totals add up and stay within the budget, and the costs leave out nothing the job needs.",
  "3. Names, step numbers, options and figures agree from start to finish.",
  "4. It warns about anything that could injure someone, break a rule or lose money, including risks from old, second-hand or unknown items.",
  "5. Rules, prices and named sources were looked up and linked, or are marked as not checked.",
  "6. It includes everything asked for.",
  "Tell the person briefly about anything missing, assumed or not checked. Don't call it checked, corrected or complete if it isn't.",
].join("\n");

/** True when any text in the blocks, slides or edits is a typed drawing. */
export function hasTypedDrawing(value: unknown): boolean {
  const lines: string[] = [];
  const walk = (entry: unknown): void => {
    if (typeof entry === "string") {
      lines.push(...entry.split(/\r?\n/u));
    } else if (Array.isArray(entry)) {
      entry.forEach(walk);
    } else if (entry && typeof entry === "object") {
      Object.values(entry).forEach(walk);
    }
  };
  walk(value);
  return lines.filter((line) => TYPED_BORDER.test(line)).length >= 2;
}

export function refuseTypedDrawings(...values: readonly unknown[]): void {
  if (values.some(hasTypedDrawing)) throw new TypeError(TYPED_DRAWING_REFUSED);
}
