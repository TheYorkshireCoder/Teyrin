/*
 * Shows a stored number the way Excel would, from the cell's number format:
 * money, percentages, thousands, dates and times, and red negatives.
 */

export interface FormattedNumberV1 {
  /** Six hex digits, when the format itself asks for a colour. */
  readonly color?: string;
  readonly text: string;
}

const NAMED_COLOURS: Readonly<Record<string, string>> = {
  BLACK: "000000",
  BLUE: "0000FF",
  CYAN: "00FFFF",
  GREEN: "00B050",
  MAGENTA: "FF00FF",
  RED: "C81E1E",
  WHITE: "FFFFFF",
  YELLOW: "FFFF00",
};

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/** Formats every reader knows by number, without a definition in the file. */
export const BUILT_IN_NUMBER_FORMATS: Readonly<Record<number, string>> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: "£#,##0;-£#,##0",
  6: "£#,##0;[Red]-£#,##0",
  7: "£#,##0.00;-£#,##0.00",
  8: "£#,##0.00;[Red]-£#,##0.00",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  14: "dd/mm/yyyy",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "dd/mm/yyyy h:mm",
  37: "#,##0;(#,##0)",
  38: "#,##0;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;[Red](#,##0.00)",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mm:ss.0",
  49: "@",
};

function splitSections(format: string): string[] {
  const sections: string[] = [""];
  let quoted = false;
  let bracket = false;
  for (let at = 0; at < format.length; at += 1) {
    const ch = format[at]!;
    if (ch === "\\" && !quoted) {
      sections[sections.length - 1] += ch + (format[at + 1] ?? "");
      at += 1;
      continue;
    }
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "[") bracket = true;
    else if (!quoted && ch === "]") bracket = false;
    if (ch === ";" && !quoted && !bracket) sections.push("");
    else sections[sections.length - 1] += ch;
  }
  return sections;
}

type Part =
  | { readonly kind: "code"; readonly value: string }
  | { readonly kind: "text"; readonly value: string };

/** Separates fixed words and symbols from the codes that hold the number. */
function readParts(section: string): {
  readonly color?: string;
  readonly parts: readonly Part[];
} {
  const parts: Part[] = [];
  let color: string | undefined;
  for (let at = 0; at < section.length; at += 1) {
    const ch = section[at]!;
    if (ch === '"') {
      const end = section.indexOf('"', at + 1);
      const stop = end < 0 ? section.length : end;
      parts.push({ kind: "text", value: section.slice(at + 1, stop) });
      at = stop;
    } else if (ch === "\\") {
      parts.push({ kind: "text", value: section[at + 1] ?? "" });
      at += 1;
    } else if (ch === "_") {
      parts.push({ kind: "text", value: " " });
      at += 1;
    } else if (ch === "*") {
      at += 1;
    } else if (ch === "[") {
      const end = section.indexOf("]", at);
      const inner = section.slice(at + 1, end < 0 ? undefined : end);
      if (inner.startsWith("$"))
        parts.push({ kind: "text", value: inner.slice(1).split("-")[0]! });
      else if (/^(?:h+|m+|s+)$/iu.test(inner))
        parts.push({ kind: "code", value: `[${inner.toLowerCase()}]` });
      else color ??= NAMED_COLOURS[inner.toUpperCase()];
      at = end < 0 ? section.length : end;
    } else parts.push({ kind: "code", value: ch });
  }
  return { ...(color ? { color } : {}), parts };
}

function general(value: number): string {
  if (value === 0) return "0";
  const size = Math.abs(value);
  if (size >= 1e11 || size < 1e-9)
    return value
      .toExponential(5)
      .replace(/\.?0+e/u, "E")
      .replace("e", "E");
  return String(Number(value.toPrecision(11)));
}

function plainDecimals(value: number, places: number): string {
  // Avoids 1.005 rounding down because of how decimals are stored.
  const shifted = Math.round(Number(`${value}e${places}`));
  const fixed = Number.isFinite(shifted)
    ? Number(`${shifted}e-${places}`)
    : value;
  return fixed.toFixed(places);
}

function numberText(value: number, parts: readonly Part[]): string {
  const code = parts
    .filter((part) => part.kind === "code")
    .map((part) => part.value)
    .join("");
  const slots = /[0#?][0#?,]*(?:\.[0#?]*)?|\.[0#?]+/u.exec(code)?.[0];
  if (!slots) return parts.map((part) => part.value).join("");
  const percent = (code.match(/%/gu) ?? []).length;
  const [whole = "", decimals = ""] = slots.split(".");
  const scale = /,+$/u.exec(whole)?.[0].length ?? 0;
  const least = (whole.match(/0/gu) ?? []).length;
  const must = decimals.replace(/[#?]+$/u, "").length;
  const scaled = (value * 100 ** percent) / 1000 ** scale;
  const [digits = "0", rest = ""] = plainDecimals(
    scaled,
    Math.min(12, decimals.length),
  ).split(".");
  let left = digits === "0" && least === 0 ? "" : digits.padStart(least, "0");
  if (whole.slice(0, whole.length - scale).includes(","))
    left = left.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  let right = rest;
  while (right.length > must && right.endsWith("0")) right = right.slice(0, -1);
  const shown = right ? `${left}.${right}` : left;

  let out = "";
  let placed = false;
  for (const part of parts) {
    if (part.kind === "text") out += part.value;
    else if (/[0#?.,]/u.test(part.value)) {
      if (!placed) out += shown;
      placed = true;
    } else out += part.value;
  }
  return out;
}

function pad(value: number, size: number): string {
  return String(value).padStart(size, "0");
}

function dateText(serial: number, parts: readonly Part[]): string {
  // Whole seconds, so 09:59:59.9999 shows as 10:00.
  const seconds = Math.round(serial * 86_400);
  const day = Math.floor(seconds / 86_400);
  const date = new Date(
    Date.UTC(1899, 11, day < 60 ? 31 : 30) + day * 86_400_000,
  );
  const inDay = ((seconds % 86_400) + 86_400) % 86_400;
  const hours = Math.floor(inDay / 3600);
  const minutes = Math.floor((inDay % 3600) / 60);

  const joined: Part[] = [];
  for (const part of parts) {
    const last = joined[joined.length - 1];
    if (
      part.kind === "code" &&
      last?.kind === "code" &&
      /^[dmyhs]$/iu.test(part.value) &&
      last.value[0]!.toLowerCase() === part.value.toLowerCase()
    )
      joined[joined.length - 1] = {
        kind: "code",
        value: last.value + part.value,
      };
    else joined.push(part);
  }
  const all = joined
    .map((part) => (part.kind === "code" ? part.value : ""))
    .join("");
  const half = /am\/pm|a\/p/iu.test(all);
  const shownHours = half ? hours % 12 || 12 : hours;
  const isMinutes = (at: number): boolean => {
    const near = (step: number): string => {
      for (let i = at + step; joined[i]; i += step) {
        const part = joined[i]!;
        if (part.kind === "code" && /^\[?[dmyhs]/iu.test(part.value))
          return part.value.replace("[", "")[0]!.toLowerCase();
      }
      return "";
    };
    return near(-1) === "h" || near(1) === "s";
  };

  let out = "";
  for (let at = 0; at < joined.length; at += 1) {
    const part = joined[at]!;
    if (part.kind === "text") {
      out += part.value;
      continue;
    }
    const code = part.value.toLowerCase();
    if (code === "[h]" || code === "[hh]") out += Math.floor(seconds / 3600);
    else if (code === "[m]" || code === "[mm]") out += Math.floor(seconds / 60);
    else if (code === "[s]" || code === "[ss]") out += seconds;
    else if (/^y+$/u.test(code))
      out +=
        code.length > 2
          ? date.getUTCFullYear()
          : pad(date.getUTCFullYear() % 100, 2);
    else if (/^d+$/u.test(code)) {
      const name = WEEKDAYS[date.getUTCDay()]!;
      out +=
        code.length >= 4
          ? name
          : code.length === 3
            ? name.slice(0, 3)
            : pad(date.getUTCDate(), code.length);
    } else if (/^h+$/u.test(code)) out += pad(shownHours, code.length);
    else if (/^s+$/u.test(code)) out += pad(inDay % 60, code.length);
    else if (/^m+$/u.test(code)) {
      const name = MONTHS[date.getUTCMonth()]!;
      out +=
        code.length <= 2 && isMinutes(at)
          ? pad(minutes, code.length)
          : code.length === 5
            ? name[0]!
            : code.length === 4
              ? name
              : code.length === 3
                ? name.slice(0, 3)
                : pad(date.getUTCMonth() + 1, code.length);
    } else if (code === "a") {
      out += hours < 12 ? "AM" : "PM";
      while (
        joined[at + 1]?.kind === "code" &&
        /^[mp/]$/iu.test(joined[at + 1]!.value)
      )
        at += 1;
    } else out += part.value;
  }
  return out;
}

export function isDateFormat(format: string): boolean {
  const { parts } = readParts(splitSections(format)[0] ?? "");
  const code = parts
    .filter((part) => part.kind === "code")
    .map((part) => part.value)
    .join("");
  return /[dyhs]|m/iu.test(code) && !/[0#?]/u.test(code.replace(/\.0+/gu, ""));
}

/** A number as Excel would show it in a cell with this format. */
export function formatCellNumber(
  value: number,
  format = "General",
): FormattedNumberV1 {
  if (!Number.isFinite(value)) return { text: "" };
  if (format === "" || format === "@" || /^general$/iu.test(format.trim()))
    return { text: general(value) };
  const sections = splitSections(format);
  const section =
    value < 0 && sections[1]
      ? sections[1]
      : value === 0 && sections[2]
        ? sections[2]
        : sections[0]!;
  const { color, parts } = readParts(section);
  if (
    /^general$/iu.test(
      parts
        .map((part) => part.value)
        .join("")
        .trim(),
    )
  )
    return { ...(color ? { color } : {}), text: general(value) };
  const text = isDateFormat(section)
    ? dateText(value, parts)
    : numberText(Math.abs(value), parts);
  // A format with its own section for negatives writes its own sign.
  const signed =
    value < 0 && !sections[1] && !isDateFormat(section) && /[1-9]/u.test(text)
      ? `-${text}`
      : text;
  return { ...(color ? { color } : {}), text: signed.trim() };
}
