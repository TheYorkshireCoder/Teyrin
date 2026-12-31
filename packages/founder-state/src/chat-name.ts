/**
 * Names a chat from its first message: the gist, without the courtesies or
 * the words it shares with other chats, so a list of similar requests can be
 * told apart at a glance.
 */

const MAX_NAME = 60;
const ENOUGH = 12;

const COURTESY_RE =
  /^(?:(?:hi|hello|hey)(?:\s+(?:teyrin|there))?[,.!]*\s+|please\s+|(?:can|could|would|will)\s+you\s+(?:please\s+|also\s+)?|i(?:'d|\u2019d| would)?\s+(?:like|want|need)\s+(?:you\s+)?to\s+|help\s+me\s+(?:to\s+)?|let(?:'|\u2019)?s\s+|go\s+ahead\s+and\s+)+/iu;

const words = (text: string) => text.split(" ");
const bare = (word: string | undefined) =>
  (word ?? "").toLowerCase().replace(/[^\p{L}\p{N}-]/gu, "");

/** The first thing the message says, as one plain line. */
function gist(message: string): string {
  const line =
    message
      .replace(/```[\s\S]*?(?:```|$)/gu, " ")
      .split(/\r?\n/u)
      .map((candidate) =>
        candidate
          .replace(/^\s*(?:#{1,6}|[-*>]|\d+[.)])\s+/u, "")
          .replace(/https?:\/\/(?:www\.)?([^\s/)]+)\S*/gu, "$1")
          .replace(/`+/gu, "")
          // Emphasis only: test_price.py and 7*6 keep their marks.
          .replace(
            /(?<![\p{L}\p{N}])[*_]{1,3}(?=\S)|(?<=\S)[*_]{1,3}(?![\p{L}\p{N}*_])/gu,
            "",
          )
          .replace(/\s+/gu, " ")
          .trim(),
      )
      .find(Boolean) ?? "";
  const asked = line.replace(COURTESY_RE, "");
  const said = asked || line;
  const sentence = /^(.{12,}?[.?!])\s/u.exec(said)?.[1] ?? said;
  return sentence.replace(/[.:;,]+$/u, "");
}

function shorten(text: string): string {
  if (text.length <= MAX_NAME) return text;
  const cut = text.slice(0, MAX_NAME - 1);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > MAX_NAME / 2 ? space : undefined).replace(/[\s,;:.-]+$/u, "")}…`;
}

export function chatName(
  message: string | undefined,
  others: readonly string[] = [],
): string {
  // "/meeting-actions Sam to ring…" is about Sam, not the command. A command
  // on its own is all there is to go on. A path such as /etc/hosts is not one.
  const command = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]+))?$/iu.exec(
    message?.trim() ?? "",
  );
  const text = command
    ? command[2] || command[1]?.replace(/-/gu, " ")
    : message;
  const whole = gist(text ?? "") || text?.replace(/\s+/gu, " ").trim();
  if (!whole) return "Untitled chat";
  const own = words(whole);
  // How many opening words another chat already starts with.
  let shared = 0;
  for (const other of others) {
    const theirs = words(other.replace(/…$/u, ""));
    let same = 0;
    while (same < own.length && bare(own[same]) === bare(theirs[same])) {
      same += 1;
    }
    // A name that matches to its end may be this very request, shortened.
    // What is left over would be a tail that means nothing by itself.
    if (same >= theirs.length) continue;
    shared = Math.max(shared, same);
  }
  const rest = own.slice(shared).join(" ");
  // Two or more shared words are a pattern; drop them if enough is left.
  const name = shared >= 2 && rest.length >= ENOUGH ? rest : whole;
  // "iPhone or Android" and "eBay fees" already have the capital they want.
  const styled = /^\p{Ll}\p{Lu}/u.test(name);
  return shorten(
    styled ? name : `${name.charAt(0).toUpperCase()}${name.slice(1)}`,
  );
}
