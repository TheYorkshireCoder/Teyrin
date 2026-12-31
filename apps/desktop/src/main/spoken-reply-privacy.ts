import type { FounderConversationView } from "./founder-runtime-types.js";

/**
 * Whether the newest answer in a chat may be read aloud by the plan's natural
 * voice, which is made on a server. It may not when the answer came from a model
 * on this computer or drew on private data, and anything unclear counts as no.
 */
export function replyMayUseNaturalVoiceV1(
  view: Pick<FounderConversationView, "googleWorkspaceIsolated" | "id"> & {
    readonly runs: readonly Pick<
      FounderConversationView["runs"][number],
      "citations" | "route"
    >[];
  },
): boolean {
  if (view.googleWorkspaceIsolated === true) return false;
  if (view.id.startsWith("incog_") || view.id.startsWith("vault_")) {
    return false;
  }
  const latest = view.runs.at(-1);
  if (!latest?.route || latest.route.providerId === "ollama") return false;
  return !latest.citations.some(
    ({ classification }) =>
      classification === "confidential" || classification === "restricted",
  );
}

/** Common words that other languages rarely share. */
const ENGLISH_WORDS = new Set(
  "the and of you that it for with this are your have can was from what will would there not but which about when they how".split(
    " ",
  ),
);

/** The natural voices speak English only; other languages use the system voice. */
export function readsAsEnglishV1(text: string, localeTag: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  const latin = text.match(/\p{Script=Latin}/gu) ?? [];
  if (letters.length === 0) return localeTag.toLowerCase().startsWith("en");
  if (latin.length < letters.length * 0.9) return false;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < 8) return localeTag.toLowerCase().startsWith("en");
  const known = words.filter((word) => ENGLISH_WORDS.has(word)).length;
  return known / words.length >= 0.08;
}
