import type {
  CanonicalMessage,
  JsonObject,
  JsonValue,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

/*
 * Contact, tax and bank details a model puts in a document must come from the
 * person or their files. An invented bank account on an invoice sends money to
 * a stranger, so this is checked here and not left to the model's word.
 */

/** Tools whose results only repeat what the model itself wrote. */
const OWN_WORK = new Set([
  "documents.create",
  "documents.edit",
  "documents.priced",
  "documents.compare_quotes",
  "documents.programme",
]);

const EMAIL = /[\p{L}\d._%+-]+@[\p{L}\d-]+(?:\.[\p{L}\d-]+)+/gu;
const IBAN = /\b[A-Z]{2}\d{2}(?:[ -]?[A-Z\d]){10,30}\b/gu;
const PHONE = /(?<![\d.,-])(?:\+|00|0)[\d][\d ().\-/]{5,}\d/gu;
const DATE =
  /^(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})$/u;

/** Digits of any script as 0 to 9. */
function plainDigits(text: string): string {
  return text.normalize("NFKC").replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0)!;
    if (code < 128) return digit;
    let value = 0;
    while (value < 9 && /\p{Nd}/u.test(String.fromCodePoint(code - value - 1)))
      value += 1;
    return String(value);
  });
}
const key = (text: string) =>
  plainDigits(text)
    .toLowerCase()
    .replace(/[^\p{L}\d]/gu, "");

function contactDetails(value: string): string[] {
  const text = plainDigits(value);
  return [
    ...(text.match(EMAIL) ?? []),
    ...(text.match(IBAN) ?? []),
    ...(text.match(PHONE) ?? []).filter((one) => !DATE.test(one.trim())),
  ];
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const texts = (value: JsonValue | undefined): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap((one) => texts(one as JsonValue))
      : isObject(value)
        ? Object.values(value).flatMap((one) => texts(one))
        : [];

/** What a priced document prints about who and how to pay. */
export function pricedDetails(plan: JsonObject): string[] {
  const parties = [plan["from"], plan["to"]].filter(isObject);
  return [
    ...texts(plan["payTo"]).flatMap((line) => [
      ...contactDetails(line),
      ...(plainDigits(line).match(/[A-Z\d][A-Z\d -]*\d{2}[A-Z\d -]*/gu) ?? [])
        .map((one) => one.trim())
        .filter((one) => one.replace(/\D/gu, "").length >= 4),
    ]),
    ...parties.flatMap((party) => [
      ...(typeof party["taxNumber"] === "string" && party["taxNumber"].trim()
        ? [party["taxNumber"]]
        : []),
      ...texts(party).flatMap(contactDetails),
    ]),
    ...[plan["details"], plan["notes"]].flatMap(texts).flatMap(contactDetails),
  ];
}

/** Answers put on a form. */
export function formDetails(operations: readonly JsonObject[]): string[] {
  return operations.flatMap((operation) =>
    operation["op"] === "fill_fields"
      ? texts(operation["fields"]).flatMap(contactDetails)
      : operation["op"] === "place_text"
        ? texts(operation["text"]).flatMap(contactDetails)
        : [],
  );
}

/**
 * The details that are in nothing the model was given: not the person's words,
 * their notes, a file or a tool's result. `pictures` is true when it also saw
 * a picture, whose words can't be checked here.
 */
export function inventedDetails(
  details: readonly string[],
  messages: readonly CanonicalMessage[],
  also = "",
): { readonly invented: readonly string[]; readonly pictures: boolean } {
  if (!details.length) return { invented: [], pictures: false };
  let pictures = false;
  const seen = [also];
  for (const message of messages) {
    if (message.role === "assistant") continue;
    for (const block of message.content)
      if (block.type === "text") seen.push(block.text);
      else if (block.type === "image") pictures = true;
      else if (
        block.type === "tool_result" &&
        block.status === "success" &&
        !OWN_WORK.has(block.name)
      ) {
        seen.push(block.content);
        if (block.images?.length) pictures = true;
      }
  }
  const words = key(seen.join("\n"));
  // A country code may have been added to a number given without one.
  const known = (detail: string) => {
    const wanted = key(detail);
    return (
      words.includes(wanted) ||
      (/^\s*(?:\+|00)/u.test(detail) &&
        wanted.length >= 10 &&
        words.includes(wanted.slice(-8)))
    );
  };
  return {
    invented: [...new Set(details.map((one) => one.trim()))].filter(
      (one) => !known(one),
    ),
    pictures,
  };
}
