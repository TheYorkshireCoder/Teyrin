import type { TrustedChatToolV1 } from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};

/*
 * Details the owner saves once (a passport number, a home address) so Teyrin
 * can put them in a form without the model ever seeing them. The model knows
 * only the names. The value is swapped in here, in the main process, after
 * the owner has approved that field on that site, and is blanked out of
 * anything read back from the page.
 */

export interface PrivateDetailV1 {
  readonly label: string;
  readonly value: string;
}

/** What the Settings screen is shown: never the value itself. */
export interface PrivateDetailViewV1 {
  readonly hint: string;
  readonly label: string;
}

export const MAX_PRIVATE_DETAILS = 40;
const MAX_LABEL = 60;
const MAX_VALUE = 500;
const MIN_LETTERS = 4;

const lettersOf = (value: string): string =>
  value.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "");

/** "Passport number" → "passport_number", the name the model uses. */
export function privateDetailId(label: string): string {
  return label
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function looksLikePaymentCard(value: string): boolean {
  const digits = value.replace(/[\s-]/gu, "");
  if (!/^\d{13,19}$/u.test(digits)) return false;
  let sum = 0;
  [...digits].reverse().forEach((digit, index) => {
    const doubled = Number(digit) * (index % 2 === 1 ? 2 : 1);
    sum += doubled > 9 ? doubled - 9 : doubled;
  });
  return sum % 10 === 0;
}

/** Checks what the owner typed in Settings; the message is shown to them. */
export function parsePrivateDetail(input: unknown): PrivateDetailV1 {
  const entry = (input ?? {}) as { label?: unknown; value?: unknown };
  const label = typeof entry.label === "string" ? entry.label.trim() : "";
  const value = typeof entry.value === "string" ? entry.value.trim() : "";
  if (!label || label.length > MAX_LABEL || !privateDetailId(label))
    throw new TypeError("Give the detail a short name, such as Home address.");
  if (value.length > MAX_VALUE || lettersOf(value).length < MIN_LETTERS)
    throw new TypeError(
      `The detail itself needs at least ${MIN_LETTERS} letters or numbers, and at most ${MAX_VALUE} characters.`,
    );
  if (
    /\b(?:password|passcode|pin|cvv|cvc|security code)\b/iu.test(label) ||
    looksLikePaymentCard(value)
  )
    throw new TypeError(
      "Passwords and payment cards belong in your password manager, so they are not kept here.",
    );
  return { label, value };
}

export function privateDetailView(
  detail: PrivateDetailV1,
): PrivateDetailViewV1 {
  const letters = lettersOf(detail.value);
  // Two characters are enough to recognise it, and only of a longer one.
  return {
    hint: letters.length >= 8 ? `••••${letters.slice(-2)}` : "••••",
    label: detail.label,
  };
}

const PLACEHOLDER = /\{\{\s*private:([^{}]{1,80})\}\}/iu;

/** The saved detail a field asks for, or undefined for ordinary text. */
export function requestedDetail(
  text: string,
  details: readonly PrivateDetailV1[],
): PrivateDetailV1 | undefined {
  const asked = PLACEHOLDER.exec(text);
  if (!asked) return undefined;
  if (asked[0] !== text.trim())
    throw new TypeError(
      "A private detail must be the whole of a field's text, with nothing around it.",
    );
  const id = privateDetailId(asked[1]!);
  const found = details.find((detail) => privateDetailId(detail.label) === id);
  if (!found)
    throw new TypeError(
      `There is no saved private detail called ${id}. ${details.length > 0 ? `Saved: ${details.map((detail) => privateDetailId(detail.label)).join(", ")}.` : "The person can add one in Settings, Safety & Spending."}`,
    );
  return found;
}

/** Tells the model which details exist, by name only. */
export function privateDetailsNote(
  details: readonly PrivateDetailV1[],
): string {
  return details.length === 0
    ? ""
    : ` The person has saved private details that you cannot see: ${details
        .map((detail) => `{{private:${privateDetailId(detail.label)}}}`)
        .join(
          ", ",
        )}. To fill one in, give exactly that as a field's whole text; never ask them to type it in the chat.`;
}

/** Blanks every saved value out of text, however the page spaced it. */
export function hidePrivateDetails(
  text: string,
  details: readonly PrivateDetailV1[],
): string {
  let hidden = text;
  // Longest first, so one value inside another is not left half shown.
  for (const detail of [...details].sort(
    (left, right) => right.value.length - left.value.length,
  )) {
    const letters = [...lettersOf(detail.value)].map((letter) => {
      const escaped = letter.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
      const encoded = encodeURIComponent(letter);
      return encoded === letter ? escaped : `(?:${escaped}|${encoded})`;
    });
    // Between letters: spacing, punctuation, or either as a web address
    // writes it (%20). Bounded so a crafted page cannot make this slow.
    const between = "(?:%[0-9a-f]{2}|[^\\p{L}\\p{N}]){0,4}";
    hidden = hidden.replace(
      new RegExp(
        `(?<![\\p{L}\\p{N}])${letters.join(between)}(?![\\p{L}\\p{N}])`,
        "giu",
      ),
      `[private: ${detail.label}]`,
    );
  }
  return hidden;
}

/** The part of the browser this file needs. */
export interface GuardedBrowserV1 {
  getState(): { readonly active: boolean; readonly url?: string | undefined };
  readPage(
    signal: AbortSignal | undefined,
    options: { readonly keepRefs: boolean },
  ): Promise<{ readonly text: string }>;
}

/** Sites where a private detail has been filled in, per browser session. */
const filledSites = new WeakMap<object, Set<string>>();

export function rememberFilledSite(browser: object, origin: string): void {
  const sites = filledSites.get(browser) ?? new Set<string>();
  sites.add(origin);
  filledSites.set(browser, sites);
}

/** Whether a picture of the page could show the model a saved detail. */
async function mayShowDetail(
  browser: GuardedBrowserV1,
  details: readonly PrivateDetailV1[],
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const { url } = browser.getState();
  const origin = url && URL.canParse(url) ? new URL(url).origin : undefined;
  if (origin && filledSites.get(browser)?.has(origin)) return true;
  if (details.length === 0) return false;
  const text = await browser
    .readPage(signal, { keepRefs: true })
    .then((page) => page.text)
    .catch(() => undefined);
  return text === undefined || hidePrivateDetails(text, details) !== text;
}

const PICTURE_REFUSED =
  "A private detail may be showing on this page, so Teyrin does not take a picture of it for the AI. Use browser.read_page, which leaves the detail out.";

/**
 * Wraps the browser and screen tools so nothing they return shows a saved
 * detail: words are blanked out, and no picture is taken of a page that may
 * be showing one.
 */
export function guardPrivateDetails(
  tools: readonly TrustedChatToolV1[],
  browser: () => GuardedBrowserV1 | undefined,
  details: () => readonly PrivateDetailV1[],
): readonly TrustedChatToolV1[] {
  return tools.map((tool) => ({
    ...tool,
    async execute(args, signal, metadata) {
      const session = browser();
      const filledOnScreen =
        session !== undefined &&
        session.getState().active &&
        (filledSites.get(session)?.size ?? 0) > 0;
      const refused =
        tool.name === "browser.screenshot"
          ? session !== undefined &&
            (await mayShowDetail(session, details(), signal))
          : tool.name === "computer.screenshot" && filledOnScreen;
      if (refused) return { content: PICTURE_REFUSED, status: "error" };
      const result = await tool.execute(args, signal, metadata);
      const saved = details();
      if (saved.length === 0) return result;
      const { images, ...rest } = result;
      return {
        ...rest,
        content: hidePrivateDetails(result.content, saved),
        // Other tools send a picture back too, such as a look after a step.
        ...(images && !filledOnScreen ? { images } : {}),
      };
    },
  }));
}
