/** A conservative token estimate: about four characters per token. */
export function estimateTokens(content: string): number {
  return Math.max(1, Math.ceil(content.length / 4) + 4);
}

/**
 * Deterministically truncate content to an approximate token budget.
 *
 * Returns "" when content is falsy, maxTokens is not finite, or maxTokens <= 0.
 * Returns content unchanged when it already fits. Otherwise slices to
 * maxChars = Math.floor(maxTokens) * 4 - 17, drops a trailing high surrogate,
 * trims trailing whitespace, and appends "…".
 */
export function truncateToTokenBudget(
  content: string,
  maxTokens: number,
): string {
  if (!content) return "";
  if (!Number.isFinite(maxTokens)) return "";
  if (maxTokens <= 0) return "";

  if (estimateTokens(content) <= maxTokens) return content;

  const maxChars = Math.floor(maxTokens) * 4 - 17;
  if (maxChars < 1) return "";

  let sliced = content.slice(0, maxChars);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (sliced.length > 0 && lastCode >= 0xd800 && lastCode <= 0xdbff) {
    sliced = sliced.slice(0, -1);
  }
  sliced = sliced.trimEnd();
  if (sliced.length === 0) return "";
  return `${sliced}…`;
}
