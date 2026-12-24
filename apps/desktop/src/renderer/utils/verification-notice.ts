/**
 * The runtime ends an unverified reply with a bracketed note, so the saved
 * text and the next model both know. On screen the note belongs in the status
 * line under the reply, not in the prose.
 */
const NOTICE_RE =
  /\n*\[(?:Needs verification|Verification incomplete|Incomplete):\s*([\s\S]*?)\]\s*$/u;

/** Words older saved replies used for changes a test check noticed. */
const LEGACY_KINDS: readonly (readonly [RegExp, string])[] = [
  [/\s*\(workspace revision \d+\)|\s+at workspace revision \d+/giu, ""],
  [/\bdeleted_assertion\b/gu, "a check was removed from a test"],
  [/\bfocused_test\b/gu, "a test was set to run on its own"],
  [/\bplaceholder_assertion\b/gu, "a test check always passes"],
  [/\bskipped_test\b/gu, "a test is now skipped"],
];

export function plainVerificationReason(reason: string): string {
  return LEGACY_KINDS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    reason,
  ).trim();
}

export function splitVerificationNotice(content: string): {
  readonly notice?: string;
  readonly text: string;
} {
  const match = NOTICE_RE.exec(content);
  if (!match) return { text: content };
  return {
    notice: plainVerificationReason(match[1] ?? ""),
    text: content.slice(0, match.index).trimEnd(),
  };
}
