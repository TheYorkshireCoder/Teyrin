/**
 * Whether a message asks for a Word, PowerPoint or Excel deliverable.
 *
 * Documents are now written by the model through documents.create; this
 * detection is kept only for the trusted classification repair of older
 * conversations (F01), so it answers exactly as the retired recipes did:
 * a creation verb or a direct "I want a ..." request, naming a deck, a
 * spreadsheet, or one of the Word deliverables.
 */
export function isDocumentWorkRequest(
  prompt: string,
  intent: "auto" | "chat" | "research" | "work" | undefined,
): boolean {
  if (intent === "research") return false;
  const text = prompt.trim();
  const creationVerb =
    /\b(?:create|draft|generate|make|prepare|produce|write|build)\b/i.test(
      text,
    );
  const directRequest =
    /\b(?:i|we)\s+(?:want|need|would like)\s+(?:a|an|some)?\s*(?:word document|word doc|\.docx|spreadsheet|excel workbook|\.xlsx|powerpoint|presentation|slide deck|\.pptx)\b/i.test(
      text,
    );
  if (!creationVerb && !directRequest) return false;
  if (/\b(?:powerpoint|presentation|slide deck|slides?|\.pptx)\b/i.test(text))
    return true;
  if (
    /\b(?:spreadsheet|excel(?: workbook)?|workbook|\.xlsx|cost plan|cost tracker|risk register|action register)\b/i.test(
      text,
    )
  )
    return true;
  return (
    /\b(?:cpp|construction phase plan)\b/i.test(text) ||
    /\bproject brief\b/i.test(text) ||
    /\b(?:appointment|involv(?:e|ement)|appoint|role template)\b/i.test(text) ||
    /\b(?:word document|word doc|\.docx)\b/i.test(text)
  );
}
