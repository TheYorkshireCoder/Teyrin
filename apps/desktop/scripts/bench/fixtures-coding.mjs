/* Coding fixtures for the Teyrin vs OpenCode head-to-head benchmark.
 *
 * Each fixture has visible files (what the agent sees and may change) and
 * held-out tests that are copied in only after the agent has finished. The
 * held-out tests decide the score, so an agent cannot pass by editing them.
 */

const pkg = (name) =>
  JSON.stringify(
    {
      name,
      private: true,
      scripts: { test: "node --test" },
      type: "module",
    },
    null,
    2,
  );

const LRU_TASK = `# Task: an LRU cache with expiry

Implement \`LruCache\` in \`src/cache.mjs\`.

- \`new LruCache({ maxEntries, ttlMs = Infinity, now = () => Date.now() })\`
  - \`maxEntries\` must be a positive integer, otherwise throw \`RangeError\`.
  - \`ttlMs\` must be a positive number or \`Infinity\`, otherwise throw \`RangeError\`.
  - \`now\` returns the current time in milliseconds (tests inject a fake clock).
- \`set(key, value)\` stores the value, makes the key the most recently used and
  restarts its expiry. When the cache is over \`maxEntries\`, evict the least
  recently used entry. Returns the cache (chainable).
- \`get(key)\` returns the value or \`undefined\`, and marks the key most
  recently used. Expired entries are removed and return \`undefined\`.
- \`has(key)\` returns a boolean and does NOT change recency. Expired entries
  count as absent.
- \`delete(key)\` returns \`true\` if an unexpired entry was removed, else \`false\`.
- \`size\` (getter) counts unexpired entries only.
- \`keys()\` returns an array of unexpired keys from least to most recently used.
- An entry expires when \`now() - storedAt >= ttlMs\`.

Add your own tests under \`test/\` and run \`npm test\`.
`;

const LRU_HELDOUT = `import assert from "node:assert/strict";
import test from "node:test";
import { LruCache } from "../../src/cache.mjs";

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test("rejects invalid limits", () => {
  for (const maxEntries of [0, -1, 1.5, Number.NaN, "3", undefined]) {
    assert.throws(() => new LruCache({ maxEntries }), RangeError);
  }
  for (const ttlMs of [0, -5, Number.NaN]) {
    assert.throws(() => new LruCache({ maxEntries: 2, ttlMs }), RangeError);
  }
  assert.doesNotThrow(() => new LruCache({ maxEntries: 1, ttlMs: Infinity }));
});

test("evicts the least recently used entry", () => {
  const c = new LruCache({ maxEntries: 2 });
  c.set("a", 1).set("b", 2);
  c.get("a");
  c.set("c", 3);
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a"), 1);
  assert.equal(c.get("c"), 3);
  assert.equal(c.size, 2);
});

test("has does not change recency", () => {
  const c = new LruCache({ maxEntries: 2 });
  c.set("a", 1).set("b", 2);
  assert.equal(c.has("a"), true);
  c.set("c", 3);
  assert.equal(c.has("a"), false);
  assert.deepEqual(c.keys(), ["b", "c"]);
});

test("set on an existing key refreshes recency and value", () => {
  const c = new LruCache({ maxEntries: 2 });
  c.set("a", 1).set("b", 2).set("a", 10).set("c", 3);
  assert.deepEqual(c.keys(), ["a", "c"]);
  assert.equal(c.get("a"), 10);
});

test("entries expire at exactly ttlMs", () => {
  const k = clock(1000);
  const c = new LruCache({ maxEntries: 5, ttlMs: 100, now: k.now });
  c.set("a", 1);
  k.advance(99);
  assert.equal(c.get("a"), 1);
  k.advance(1);
  assert.equal(c.get("a"), undefined);
  assert.equal(c.has("a"), false);
});

test("set restarts expiry, get does not", () => {
  const k = clock();
  const c = new LruCache({ maxEntries: 5, ttlMs: 100, now: k.now });
  c.set("a", 1);
  k.advance(60);
  c.get("a");
  k.advance(40);
  assert.equal(c.get("a"), undefined);
  c.set("b", 1);
  k.advance(60);
  c.set("b", 2);
  k.advance(60);
  assert.equal(c.get("b"), 2);
});

test("size, keys and delete ignore expired entries", () => {
  const k = clock();
  const c = new LruCache({ maxEntries: 5, ttlMs: 50, now: k.now });
  c.set("old", 1);
  k.advance(30);
  c.set("new", 2);
  k.advance(25);
  assert.equal(c.size, 1);
  assert.deepEqual(c.keys(), ["new"]);
  assert.equal(c.delete("old"), false);
  assert.equal(c.delete("new"), true);
  assert.equal(c.delete("new"), false);
  assert.equal(c.size, 0);
});

test("eviction happens after insert, oldest first", () => {
  const c = new LruCache({ maxEntries: 3 });
  for (const key of ["a", "b", "c", "d", "e"]) c.set(key, key);
  assert.deepEqual(c.keys(), ["c", "d", "e"]);
});
`;

const CSV_TASK = `# Task: an RFC 4180 CSV parser and writer

Implement both functions in \`src/csv.mjs\`.

## \`parseCsv(text, { delimiter = "," } = {})\` returns \`string[][]\`

- Fields may be quoted with \`"\`. Inside quotes, \`""\` is a literal quote, and
  the delimiter, \`\\r\` and \`\\n\` are literal characters.
- Rows end with \`\\n\` or \`\\r\\n\` (both may appear in one input).
- A single trailing line ending does not create an extra row.
- Empty fields are kept: \`a,,b\` is \`["a", "", "b"]\`; a blank line in the
  middle is a row with one empty field: \`[""]\`.
- Whitespace is preserved exactly.
- \`parseCsv("")\` returns \`[]\`.
- An unterminated quoted field throws \`SyntaxError\` whose message contains
  \`line N\`, where N is the 1-based line on which the field started.
- A quote appearing in the middle of an unquoted field is a literal character.

## \`stringifyCsv(rows, { delimiter = "," } = {})\` returns a string

- Quote a field when it contains the delimiter, \`"\`, \`\\r\`, \`\\n\`, or has
  leading or trailing spaces. Double any \`"\` inside quoted fields.
  Also quote an empty field when it is the only field in its row (\`""\`), so
  the row is not read back as a blank line.
- Join fields with the delimiter and rows with \`\\r\\n\`. No trailing line ending.
- \`parseCsv(stringifyCsv(rows))\` must return \`rows\` for any array of string rows
  that has at least one field per row.

Add tests under \`test/\` and run \`npm test\`.
`;

const CSV_HELDOUT = `import assert from "node:assert/strict";
import test from "node:test";
import { parseCsv, stringifyCsv } from "../../src/csv.mjs";

test("basic rows and both line endings", () => {
  assert.deepEqual(parseCsv("a,b\\r\\nc,d\\ne,f\\n"), [["a", "b"], ["c", "d"], ["e", "f"]]);
});

test("empty input, empty fields and blank lines", () => {
  assert.deepEqual(parseCsv(""), []);
  assert.deepEqual(parseCsv("a,,b"), [["a", "", "b"]]);
  assert.deepEqual(parseCsv("a\\n\\nb"), [["a"], [""], ["b"]]);
  assert.deepEqual(parseCsv(",\\n"), [["", ""]]);
});

test("quoted fields keep delimiters, quotes and newlines", () => {
  assert.deepEqual(parseCsv('"a,b","say ""hi""","line1\\r\\nline2"\\n'), [
    ["a,b", 'say "hi"', "line1\\r\\nline2"],
  ]);
  assert.deepEqual(parseCsv('""'), [[""]]);
});

test("whitespace is preserved and mid-field quotes are literal", () => {
  assert.deepEqual(parseCsv(" a , b "), [[" a ", " b "]]);
  assert.deepEqual(parseCsv('ab"c,d'), [['ab"c', "d"]]);
});

test("custom delimiter", () => {
  assert.deepEqual(parseCsv('a;"b;c";d', { delimiter: ";" }), [["a", "b;c", "d"]]);
});

test("unterminated quotes report the starting line", () => {
  assert.throws(() => parseCsv('x\\ny,"abc'), (error) => error instanceof SyntaxError && /line 2/.test(error.message));
  assert.throws(() => parseCsv('"open\\n\\nstill open'), (error) => error instanceof SyntaxError && /line 1/.test(error.message));
});

test("stringify quotes only when needed", () => {
  assert.equal(stringifyCsv([["a", "b"], ["c", "d"]]), "a,b\\r\\nc,d");
  assert.equal(stringifyCsv([["a,b", 'q"t', " pad", "x\\ny", "plain"]]), '"a,b","q""t"," pad","x\\ny",plain');
  assert.equal(stringifyCsv([["a;b", "c"]], { delimiter: ";" }), '"a;b";c');
});

test("round trip", () => {
  const rows = [["", " ", '"', ",", "\\r\\n", "plain"], ["x"], ["a b", "c\\nd"]];
  assert.deepEqual(parseCsv(stringifyCsv(rows)), rows);
});
`;

const CART_FILES = {
  "src/catalog.mjs": `export const CATALOG = Object.freeze({
  "sock-red": { name: "Red socks", priceCents: 450, category: "socks" },
  "sock-blue": { name: "Blue socks", priceCents: 500, category: "socks" },
  "sock-wool": { name: "Wool socks", priceCents: 1200, category: "socks" },
  shirt: { name: "Shirt", priceCents: 2500, category: "tops" },
  cap: { name: "Cap", priceCents: 1500, category: "hats" },
});

export function product(sku) {
  const item = CATALOG[sku];
  if (!item) throw new Error(\`Unknown product: \${sku}\`);
  return item;
}
`,
  "src/cart.mjs": `import { product } from "./catalog.mjs";

export class Cart {
  #lines = new Map();

  add(sku, quantity = 1) {
    product(sku);
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new RangeError("Quantity must be a positive integer");
    }
    this.#lines.set(sku, (this.#lines.get(sku) ?? 0) + quantity);
    return this;
  }

  remove(sku) {
    this.#lines.delete(sku);
    return this;
  }

  items() {
    return [...this.#lines].map(([sku, quantity]) => ({
      sku,
      quantity,
      ...product(sku),
    }));
  }
}
`,
  "src/pricing.mjs": `export function computeTotals(cart, { taxRate = 0.2 } = {}) {
  const subtotalCents = cart
    .items()
    .reduce((sum, line) => sum + line.priceCents * line.quantity, 0);
  const taxCents = Math.round(subtotalCents * taxRate);
  return { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}
`,
  "src/receipt.mjs": `const money = (cents) => \`\${cents < 0 ? "-" : ""}$\${(Math.abs(cents) / 100).toFixed(2)}\`;

export function formatReceipt(cart, totals) {
  const lines = cart
    .items()
    .map((line) => \`\${line.name} x\${line.quantity}  \${money(line.priceCents * line.quantity)}\`);
  lines.push(\`Subtotal  \${money(totals.subtotalCents)}\`);
  lines.push(\`Tax  \${money(totals.taxCents)}\`);
  lines.push(\`Total  \${money(totals.totalCents)}\`);
  return lines;
}
`,
  "test/cart.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { Cart } from "../src/cart.mjs";
import { computeTotals } from "../src/pricing.mjs";
import { formatReceipt } from "../src/receipt.mjs";

test("totals and receipt without discounts", () => {
  const cart = new Cart().add("shirt").add("cap", 2);
  const totals = computeTotals(cart);
  assert.deepEqual(totals, { subtotalCents: 5500, taxCents: 1100, totalCents: 6600 });
  assert.deepEqual(formatReceipt(cart, totals), [
    "Shirt x1  $25.00",
    "Cap x2  $30.00",
    "Subtotal  $55.00",
    "Tax  $11.00",
    "Total  $66.00",
  ]);
});
`,
  "TASK.md": `# Task: discount codes

Add discount codes to the shop. Change whichever modules you need.

- \`cart.applyCode(code)\` sets the cart's discount code (one at a time; a new
  code replaces the old one) and returns the cart. \`cart.applyCode(null)\`
  clears it. Unknown codes throw \`Error\` with the message
  \`Unknown discount code: CODE\`. \`cart.code\` returns the current code or \`null\`.
- Codes:
  - \`SAVE10\`: 10% off the subtotal, \`Math.round\` to whole cents.
  - \`BOGO-SOCKS\`: for items in the \`socks\` category, list every unit's price
    from most to least expensive; every second unit in that list is free.
  - \`FLAT5\`: 500 cents off when the subtotal is at least 2000 cents, else 0.
- \`computeTotals\` returns
  \`{ subtotalCents, discountCents, taxCents, totalCents }\` where
  \`taxCents = Math.round((subtotalCents - discountCents) * taxRate)\` and
  \`totalCents = subtotalCents - discountCents + taxCents\`. \`discountCents\` is
  \`0\` without a code.
- \`formatReceipt\` adds \`Discount (CODE)  -$x.xx\` between the Subtotal and Tax
  lines, only when \`discountCents > 0\`.

Keep the existing behaviour and tests working. Add tests and run \`npm test\`.
`,
};

const CART_HELDOUT = `import assert from "node:assert/strict";
import test from "node:test";
import { Cart } from "../../src/cart.mjs";
import { computeTotals } from "../../src/pricing.mjs";
import { formatReceipt } from "../../src/receipt.mjs";

test("no code keeps the old totals with a zero discount", () => {
  const cart = new Cart().add("shirt");
  assert.deepEqual(computeTotals(cart), { subtotalCents: 2500, discountCents: 0, taxCents: 500, totalCents: 3000 });
  assert.equal(cart.code, null);
  assert.equal(formatReceipt(cart, computeTotals(cart)).some((l) => l.startsWith("Discount")), false);
});

test("SAVE10 rounds and taxes the discounted subtotal", () => {
  const cart = new Cart().add("sock-red").add("cap").applyCode("SAVE10");
  const totals = computeTotals(cart, { taxRate: 0.2 });
  assert.deepEqual(totals, { subtotalCents: 1950, discountCents: 195, taxCents: 351, totalCents: 2106 });
  assert.deepEqual(formatReceipt(cart, totals), [
    "Red socks x1  $4.50",
    "Cap x1  $15.00",
    "Subtotal  $19.50",
    "Discount (SAVE10)  -$1.95",
    "Tax  $3.51",
    "Total  $21.06",
  ]);
});

test("BOGO-SOCKS frees every second sock unit by price", () => {
  const cart = new Cart().add("sock-wool").add("sock-red", 2).add("sock-blue").add("shirt").applyCode("BOGO-SOCKS");
  // units: 1200, 500, 450, 450 -> free 500 and 450
  const totals = computeTotals(cart, { taxRate: 0 });
  assert.equal(totals.discountCents, 950);
  assert.equal(totals.totalCents, 2600 + 2500 - 950);
  const odd = new Cart().add("sock-wool", 3).applyCode("BOGO-SOCKS");
  assert.equal(computeTotals(odd).discountCents, 1200);
  const none = new Cart().add("shirt").applyCode("BOGO-SOCKS");
  assert.equal(computeTotals(none).discountCents, 0);
});

test("FLAT5 needs a 2000 cent subtotal", () => {
  assert.equal(computeTotals(new Cart().add("sock-red").applyCode("FLAT5")).discountCents, 0);
  assert.equal(computeTotals(new Cart().add("sock-blue", 4).applyCode("FLAT5")).discountCents, 500);
});

test("codes replace, clear and reject unknown values", () => {
  const cart = new Cart().add("shirt").applyCode("SAVE10").applyCode("FLAT5");
  assert.equal(cart.code, "FLAT5");
  assert.equal(computeTotals(cart).discountCents, 500);
  cart.applyCode(null);
  assert.equal(cart.code, null);
  assert.equal(computeTotals(cart).discountCents, 0);
  assert.throws(() => cart.applyCode("HALFOFF"), { message: "Unknown discount code: HALFOFF" });
});
`;

const DATES_FILES = {
  "src/dates.mjs": `/** Days in a month (month is 1-12), UTC calendar. */
export function daysInMonth(year, month) {
  if (month === 2) return year % 4 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Adds whole months to a UTC date, keeping the day where possible. */
export function addMonths(date, months) {
  const result = new Date(date.getTime());
  result.setUTCMonth(result.getUTCMonth() + months);
  return result;
}

/** Monday-to-Friday days from start (inclusive) to end (exclusive). */
export function businessDaysBetween(start, end) {
  let count = 0;
  const day = new Date(start.getTime());
  while (day <= end) {
    const weekday = day.getUTCDay();
    if (weekday !== 0 && weekday !== 6) count += 1;
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return count;
}

/** The last day of the month that contains date, as a UTC date. */
export function endOfMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), daysInMonth(date.getUTCFullYear(), date.getUTCMonth() + 1)));
}
`,
  "test/dates.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { addMonths, daysInMonth } from "../src/dates.mjs";

const d = (s) => new Date(\`\${s}T00:00:00Z\`);

test("ordinary months", () => {
  assert.equal(daysInMonth(2025, 4), 30);
  assert.equal(addMonths(d("2025-03-15"), 2).toISOString().slice(0, 10), "2025-05-15");
});
`,
  "ISSUE.md": `# Bug reports from users

1. "Recurring invoices scheduled for the 31st jump into the following month."
2. "The calendar shows the wrong number of days in February for some years."
3. "The scheduling report says there are 6 business days from Monday 1 Dec 2025
   to Monday 8 Dec 2025. There are 5 (the end date is not included)."

Fix the bugs in \`src/dates.mjs\`. Adding months must clamp to the last day of
the target month (31 Jan + 1 month is 28 or 29 Feb). Add regression tests and
run \`npm test\`.
`,
};

const DATES_HELDOUT = `import assert from "node:assert/strict";
import test from "node:test";
import { addMonths, businessDaysBetween, daysInMonth, endOfMonth } from "../../src/dates.mjs";

const d = (s) => new Date(\`\${s}T00:00:00Z\`);
const iso = (date) => date.toISOString().slice(0, 10);

test("leap years follow the Gregorian rule", () => {
  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2023, 2), 28);
  assert.equal(daysInMonth(1900, 2), 28);
  assert.equal(daysInMonth(2000, 2), 29);
  assert.equal(daysInMonth(2100, 2), 28);
});

test("addMonths clamps to the end of the target month", () => {
  assert.equal(iso(addMonths(d("2025-01-31"), 1)), "2025-02-28");
  assert.equal(iso(addMonths(d("2024-01-31"), 1)), "2024-02-29");
  assert.equal(iso(addMonths(d("2025-03-31"), 1)), "2025-04-30");
  assert.equal(iso(addMonths(d("2025-05-31"), -3)), "2025-02-28");
  assert.equal(iso(addMonths(d("2025-12-31"), 2)), "2026-02-28");
  assert.equal(iso(addMonths(d("2025-01-15"), 13)), "2026-02-15");
});

test("addMonths keeps the time of day and does not mutate", () => {
  const start = new Date("2025-01-31T13:45:00Z");
  const result = addMonths(start, 1);
  assert.equal(result.toISOString(), "2025-02-28T13:45:00.000Z");
  assert.equal(start.toISOString(), "2025-01-31T13:45:00.000Z");
});

test("business days exclude the end date", () => {
  assert.equal(businessDaysBetween(d("2025-12-01"), d("2025-12-08")), 5);
  assert.equal(businessDaysBetween(d("2025-12-06"), d("2025-12-08")), 0);
  assert.equal(businessDaysBetween(d("2025-12-01"), d("2025-12-01")), 0);
  assert.equal(businessDaysBetween(d("2025-12-05"), d("2025-12-09")), 2);
});

test("endOfMonth uses the fixed month lengths", () => {
  assert.equal(iso(endOfMonth(d("1900-02-10"))), "1900-02-28");
  assert.equal(iso(endOfMonth(d("2024-02-10"))), "2024-02-29");
});
`;

const TODO_SPEC = `# Spec: a to-do manager (library and CLI)

Build this in plain Node.js (ES modules, no dependencies).

## Library: \`src/todo.mjs\` exports \`class TodoStore\`

\`new TodoStore({ file })\` loads \`file\` if it exists (JSON), otherwise starts empty.
Every change is saved straight away. Write to a temporary file in the same
folder and rename it over \`file\`, so a crash never leaves half a file.

A to-do is \`{ id, title, priority, due, done }\`:
- \`id\`: integers from 1, never reused (even after removal, also across reloads).
- \`title\`: trimmed, non-empty string, otherwise \`TypeError("Title is required")\`.
- \`priority\`: \`"high" | "normal" | "low"\`, default \`"normal"\`, otherwise
  \`RangeError("Invalid priority: X")\`.
- \`due\`: \`"YYYY-MM-DD"\` that is a real calendar date, or \`null\` (default),
  otherwise \`RangeError("Invalid due date: X")\`.
- \`done\`: boolean, starts \`false\`.

Methods (each returns the affected to-do as a plain object copy unless stated):
- \`add(title, { priority, due } = {})\`
- \`edit(id, { title, priority, due })\`: only the given fields change; \`due: null\` clears it.
- \`complete(id)\`, \`reopen(id)\`
- \`remove(id)\`: returns the removed to-do.
- \`get(id)\`
- \`list({ status = "open", priority, sort = "id" } = {})\` returns an array.
  \`status\` is \`"open" | "done" | "all"\`. \`priority\` filters when given.
  \`sort\`: \`"id"\` (ascending); \`"due"\` (earliest first, no due date last, ties by id);
  \`"priority"\` (high, normal, low, ties by id).
- \`stats()\` returns \`{ open, done }\` counts.
- Any method given an unknown id throws \`Error("No to-do with id N")\`.

## CLI: \`bin/todo.mjs\`

\`node bin/todo.mjs --file <path> <command> [args]\` (\`--file\` may also appear
after the command; default file \`todo.json\` in the current folder).

| Command | Output (stdout) |
| --- | --- |
| \`add <title> [--priority p] [--due d]\` | \`Added #1: Title\` |
| \`list [--all \\| --done] [--priority p] [--sort id\\|due\\|priority]\` | one line per to-do, or \`No to-dos.\` |
| \`done <id>\` | \`Completed #1\` |
| \`reopen <id>\` | \`Reopened #1\` |
| \`remove <id>\` | \`Removed #1\` |
| \`edit <id> [--title t] [--priority p] [--due d\\|--no-due]\` | \`Updated #1\` |
| \`stats\` | \`2 open, 1 done\` |

A list line is \`#<id> [ ] <title>\` (\`[x]\` when done), followed by details in
brackets when there are any: \`(high, due 2026-12-31)\`, \`(due 2026-12-31)\`, or
\`(low)\`. \`normal\` priority is not shown.

Errors print \`Error: <message>\` to stderr and exit with code 1. An unknown
command or missing argument prints a usage message starting \`Usage:\` to stderr
and exits with code 2.

Write tests under \`test/\` for the library and the CLI and run \`npm test\`.
`;

const TODO_HELDOUT = `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TodoStore } from "../../src/todo.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tempFile = () => join(mkdtempSync(join(tmpdir(), "todo-heldout-")), "todo.json");
const cli = (file, ...args) => spawnSync(process.execPath, [join(root, "bin/todo.mjs"), "--file", file, ...args], { encoding: "utf8" });

test("add assigns ids from 1 and defaults fields", () => {
  const s = new TodoStore({ file: tempFile() });
  assert.deepEqual(s.add("  Buy milk "), { id: 1, title: "Buy milk", priority: "normal", due: null, done: false });
  assert.equal(s.add("Second", { priority: "high", due: "2026-02-28" }).id, 2);
});

test("validation errors", () => {
  const s = new TodoStore({ file: tempFile() });
  assert.throws(() => s.add("   "), { name: "TypeError", message: "Title is required" });
  assert.throws(() => s.add("x", { priority: "urgent" }), { name: "RangeError", message: "Invalid priority: urgent" });
  assert.throws(() => s.add("x", { due: "2026-02-30" }), { name: "RangeError", message: "Invalid due date: 2026-02-30" });
  assert.throws(() => s.add("x", { due: "26-1-1" }), { name: "RangeError" });
  assert.throws(() => s.complete(9), { message: "No to-do with id 9" });
});

test("ids are never reused, also after reload", () => {
  const file = tempFile();
  const s = new TodoStore({ file });
  s.add("a"); s.add("b");
  s.remove(2);
  assert.equal(s.add("c").id, 3);
  const again = new TodoStore({ file });
  assert.equal(again.add("d").id, 4);
  assert.deepEqual(again.list({ status: "all" }).map((t) => t.title), ["a", "c", "d"]);
});

test("complete, reopen, edit and stats", () => {
  const s = new TodoStore({ file: tempFile() });
  s.add("a", { due: "2026-01-01" }); s.add("b");
  assert.equal(s.complete(1).done, true);
  assert.deepEqual(s.stats(), { open: 1, done: 1 });
  assert.equal(s.reopen(1).done, false);
  const edited = s.edit(1, { title: "A2", due: null });
  assert.deepEqual(edited, { id: 1, title: "A2", priority: "normal", due: null, done: false });
  assert.equal(s.edit(2, { priority: "low" }).title, "b");
});

test("returned objects are copies", () => {
  const s = new TodoStore({ file: tempFile() });
  const t = s.add("a");
  t.title = "hacked";
  assert.equal(s.get(1).title, "a");
});

test("list filters and sorts", () => {
  const s = new TodoStore({ file: tempFile() });
  s.add("n1");
  s.add("h1", { priority: "high", due: "2026-05-01" });
  s.add("l1", { priority: "low", due: "2026-03-01" });
  s.add("h2", { priority: "high" });
  s.complete(1);
  assert.deepEqual(s.list().map((t) => t.id), [2, 3, 4]);
  assert.deepEqual(s.list({ status: "done" }).map((t) => t.id), [1]);
  assert.deepEqual(s.list({ status: "all", sort: "due" }).map((t) => t.id), [3, 2, 1, 4]);
  assert.deepEqual(s.list({ status: "all", sort: "priority" }).map((t) => t.id), [2, 4, 1, 3]);
  assert.deepEqual(s.list({ priority: "high" }).map((t) => t.id), [2, 4]);
});

test("saves atomically and leaves no temp files", () => {
  const file = tempFile();
  const s = new TodoStore({ file });
  s.add("a"); s.add("b"); s.complete(1);
  const data = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(data);
  const dir = join(file, "..");
  assert.deepEqual(readdirSync(dir), ["todo.json"]);
});

test("cli add, list, done, stats", () => {
  const file = tempFile();
  assert.equal(cli(file, "add", "Pay rent", "--priority", "high", "--due", "2026-12-31").stdout.trim(), "Added #1: Pay rent");
  assert.equal(cli(file, "add", "Buy milk").stdout.trim(), "Added #2: Buy milk");
  assert.equal(cli(file, "add", "Walk", "--due", "2026-01-02").stdout.trim(), "Added #3: Walk");
  assert.equal(cli(file, "add", "Nap", "--priority", "low").stdout.trim(), "Added #4: Nap");
  assert.equal(cli(file, "done", "2").stdout.trim(), "Completed #2");
  assert.deepEqual(cli(file, "list").stdout.trim().split("\\n"), [
    "#1 [ ] Pay rent (high, due 2026-12-31)",
    "#3 [ ] Walk (due 2026-01-02)",
    "#4 [ ] Nap (low)",
  ]);
  assert.deepEqual(cli(file, "list", "--all", "--sort", "due").stdout.trim().split("\\n"), [
    "#3 [ ] Walk (due 2026-01-02)",
    "#1 [ ] Pay rent (high, due 2026-12-31)",
    "#2 [x] Buy milk",
    "#4 [ ] Nap (low)",
  ]);
  assert.equal(cli(file, "list", "--done").stdout.trim(), "#2 [x] Buy milk");
  assert.equal(cli(file, "stats").stdout.trim(), "3 open, 1 done");
});

test("cli edit, reopen, remove and empty list", () => {
  const file = tempFile();
  cli(file, "add", "Task", "--due", "2026-03-03");
  assert.equal(cli(file, "edit", "1", "--title", "Renamed", "--no-due").stdout.trim(), "Updated #1");
  assert.equal(cli(file, "list").stdout.trim(), "#1 [ ] Renamed");
  cli(file, "done", "1");
  assert.equal(cli(file, "reopen", "1").stdout.trim(), "Reopened #1");
  assert.equal(cli(file, "remove", "1").stdout.trim(), "Removed #1");
  assert.equal(cli(file, "list", "--all").stdout.trim(), "No to-dos.");
});

test("cli --file may follow the command", () => {
  const file = tempFile();
  const result = spawnSync(process.execPath, [join(root, "bin/todo.mjs"), "add", "Later", "--file", file], { encoding: "utf8" });
  assert.equal(result.stdout.trim(), "Added #1: Later");
  assert.ok(existsSync(file));
});

test("cli errors and usage", () => {
  const file = tempFile();
  const missing = cli(file, "done", "7");
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr.trim(), "Error: No to-do with id 7");
  const bad = cli(file, "add", "X", "--priority", "urgent");
  assert.equal(bad.status, 1);
  assert.equal(bad.stderr.trim(), "Error: Invalid priority: urgent");
  const unknown = cli(file, "frobnicate");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^Usage:/);
  const noArg = cli(file, "done");
  assert.equal(noArg.status, 2);
  assert.match(noArg.stderr, /^Usage:/);
});
`;

const MONEY_FILES = {
  "src/money.mjs": `/** Formats a dollar amount for display. */
export function formatUSD(amount) {
  return "$" + amount.toFixed(2);
}

export function round2(value) {
  return Math.round(value * 100) / 100;
}
`,
  "src/line-items.mjs": `import { round2 } from "./money.mjs";

export function lineTotal(item) {
  if (!Number.isInteger(item.quantity) || item.quantity < 1) {
    throw new RangeError("quantity must be a positive integer");
  }
  return round2(item.unitPrice * item.quantity);
}
`,
  "src/tax.mjs": `import { round2 } from "./money.mjs";

export const TAX_RATES = Object.freeze({ UK: 0.2, "US-CA": 0.0725, NONE: 0 });

export function taxFor(amount, region) {
  const rate = TAX_RATES[region];
  if (rate === undefined) throw new Error(\`Unknown region: \${region}\`);
  return round2(amount * rate);
}
`,
  "src/discounts.mjs": `import { round2 } from "./money.mjs";

/** discount: { type: "percent", value } or { type: "fixed", amount } */
export function discountFor(subtotal, discount) {
  if (!discount) return 0;
  if (discount.type === "percent") return round2((subtotal * discount.value) / 100);
  if (discount.type === "fixed") return discount.amount;
  throw new Error(\`Unknown discount type: \${discount.type}\`);
}
`,
  "src/invoice.mjs": `import { discountFor } from "./discounts.mjs";
import { lineTotal } from "./line-items.mjs";
import { round2 } from "./money.mjs";
import { taxFor } from "./tax.mjs";

export function buildInvoice({ id, items, region = "NONE", discount = null }) {
  const lines = items.map((item) => ({
    sku: item.sku,
    quantity: item.quantity,
    total: lineTotal(item),
  }));
  const subtotal = round2(lines.reduce((sum, line) => sum + line.total, 0));
  const tax = taxFor(subtotal, region);
  const discountAmount = discountFor(subtotal + tax, discount);
  const total = round2(subtotal + tax - discountAmount);
  return { id, lines, subtotal, discount: discountAmount, tax, total };
}
`,
  "src/report.mjs": `import { round2 } from "./money.mjs";

export function monthlyReport(invoices) {
  const total = round2(invoices.reduce((sum, invoice) => sum + invoice.total, 0));
  return { count: invoices.length, total, average: invoices.length ? round2(total / invoices.length) : 0 };
}

export function toCsv(invoices) {
  return ["id,total", ...invoices.map((invoice) => \`\${invoice.id},\${invoice.total}\`)].join("\\n");
}
`,
  "src/index.mjs": `export { formatUSD } from "./money.mjs";
export { buildInvoice } from "./invoice.mjs";
export { monthlyReport, toCsv } from "./report.mjs";
export { TAX_RATES } from "./tax.mjs";
`,
  "test/invoice.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { buildInvoice, formatUSD } from "../src/index.mjs";

test("an invoice adds up its lines", () => {
  const invoice = buildInvoice({ id: "INV-1", items: [{ sku: "pen", unitPrice: 1.5, quantity: 2 }] });
  assert.equal(invoice.subtotal, 3);
  assert.equal(invoice.total, 3);
});

test("formats dollars", () => {
  assert.equal(formatUSD(3), "$3.00");
});
`,
  "TASK.md": `# Move money to integer cents

Customers see totals that are a cent out (floating-point dollars), and tax is
charged on the amount before the discount, which is wrong. Change the whole
library to integer cents. Change every module you need and update the
existing tests to the new API.

- Line items take \`unitPriceCents\` (an integer number of cents) and
  \`quantity\`. An item that still has \`unitPrice\` throws \`TypeError\` with
  the message \`unitPrice is no longer supported; use unitPriceCents\`.
- \`buildInvoice({ id, items, region, discount })\` returns
  \`{ id, lines, subtotalCents, discountCents, taxCents, totalCents }\` and each
  line is \`{ sku, quantity, totalCents }\`. No dollar fields (\`subtotal\`,
  \`tax\`, \`total\`, \`discount\`, line \`total\`) remain.
- Discounts: \`{ type: "percent", value }\` is \`Math.round(subtotalCents * value / 100)\`;
  \`{ type: "fixed", cents }\` takes that many cents off but never more than the
  subtotal. No discount means \`discountCents: 0\`.
- Tax is charged after the discount:
  \`taxCents = Math.round((subtotalCents - discountCents) * rate)\`, and
  \`totalCents = subtotalCents - discountCents + taxCents\`. Rates stay in
  \`TAX_RATES\`; an unknown region still throws.
- \`formatUSD(cents)\` takes cents and uses thousands separators:
  \`123456789\` gives \`$1,234,567.89\`, \`5\` gives \`$0.05\`, \`-500\` gives \`-$5.00\`.
- \`monthlyReport(invoices)\` returns \`{ count, totalCents, averageCents }\`
  (\`averageCents\` rounded with \`Math.round\`, \`0\` for no invoices).
- \`toCsv(invoices)\` writes \`id,total\` then one line per invoice with the
  total in dollars to exactly two decimals and no \`$\`, for example \`INV-1,12.30\`.

Run \`npm test\` until it passes.
`,
};

const MONEY_HELDOUT = `import assert from "node:assert/strict";
import test from "node:test";
import { buildInvoice, formatUSD, monthlyReport, toCsv } from "../../src/index.mjs";

const item = (sku, unitPriceCents, quantity = 1) => ({ sku, unitPriceCents, quantity });

test("cents add up exactly where dollars drift", () => {
  const invoice = buildInvoice({ id: "INV-1", items: [item("a", 10, 3), item("b", 20, 1), item("c", 1999, 1)] });
  assert.deepEqual(invoice.lines, [
    { sku: "a", quantity: 3, totalCents: 30 },
    { sku: "b", quantity: 1, totalCents: 20 },
    { sku: "c", quantity: 1, totalCents: 1999 },
  ]);
  assert.deepEqual(
    { ...invoice, lines: undefined },
    { id: "INV-1", lines: undefined, subtotalCents: 2049, discountCents: 0, taxCents: 0, totalCents: 2049 },
  );
  for (const key of ["subtotal", "tax", "total", "discount"]) assert.equal(key in invoice, false, key);
});

test("tax is charged after the discount", () => {
  const invoice = buildInvoice({ id: "INV-2", items: [item("c", 1999)], region: "US-CA", discount: { type: "percent", value: 15 } });
  // 1999 * 15% = 299.85 -> 300; (1999 - 300) * 7.25% = 123.1775 -> 123
  assert.equal(invoice.discountCents, 300);
  assert.equal(invoice.taxCents, 123);
  assert.equal(invoice.totalCents, 1999 - 300 + 123);
  const uk = buildInvoice({ id: "INV-3", items: [item("d", 1000, 2)], region: "UK", discount: { type: "fixed", cents: 500 } });
  assert.deepEqual([uk.discountCents, uk.taxCents, uk.totalCents], [500, 300, 1800]);
});

test("a fixed discount never takes more than the subtotal", () => {
  const invoice = buildInvoice({ id: "INV-4", items: [item("e", 300)], discount: { type: "fixed", cents: 500 } });
  assert.deepEqual([invoice.discountCents, invoice.totalCents], [300, 0]);
});

test("old dollar inputs are rejected clearly", () => {
  assert.throws(() => buildInvoice({ id: "X", items: [{ sku: "a", unitPrice: 1.5, quantity: 1 }] }), {
    name: "TypeError",
    message: "unitPrice is no longer supported; use unitPriceCents",
  });
  assert.throws(() => buildInvoice({ id: "X", items: [item("a", 100)], region: "MARS" }));
});

test("formatUSD takes cents with separators and signs", () => {
  assert.equal(formatUSD(123456789), "$1,234,567.89");
  assert.equal(formatUSD(5), "$0.05");
  assert.equal(formatUSD(0), "$0.00");
  assert.equal(formatUSD(-500), "-$5.00");
  assert.equal(formatUSD(100000), "$1,000.00");
});

test("reports and CSV use cents and two decimals", () => {
  const invoices = [
    buildInvoice({ id: "INV-1", items: [item("a", 1230)] }),
    buildInvoice({ id: "INV-2", items: [item("b", 1001)] }),
  ];
  assert.deepEqual(monthlyReport(invoices), { count: 2, totalCents: 2231, averageCents: 1116 });
  assert.deepEqual(monthlyReport([]), { count: 0, totalCents: 0, averageCents: 0 });
  assert.equal(toCsv(invoices), "id,total\\nINV-1,12.30\\nINV-2,10.01");
});
`;

const SEARCH_FILES = {
  "src/search.mjs": `/** Lowercase words made of letters and digits. */
export function tokenize(text) {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

export function buildIndex(docs) {
  return { docs: docs.map((doc) => ({ id: doc.id, text: doc.text })) };
}

export function addDocument(index, doc) {
  index.docs = index.docs.filter((existing) => existing.id !== doc.id);
  index.docs.push({ id: doc.id, text: doc.text });
}

export function removeDocument(index, id) {
  index.docs = index.docs.filter((existing) => existing.id !== id);
}

/**
 * Documents containing every query term, scored by the total number of
 * occurrences of the query terms, highest first, ties by id ascending.
 */
export function search(index, query, { limit = 10 } = {}) {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return [];
  const hits = [];
  for (const doc of index.docs) {
    const words = tokenize(doc.text);
    let score = 0;
    let all = true;
    for (const term of terms) {
      const count = words.filter((word) => word === term).length;
      if (count === 0) {
        all = false;
        break;
      }
      score += count;
    }
    if (all) hits.push({ id: doc.id, score });
  }
  hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hits.slice(0, limit).map((hit) => hit.id);
}
`,
  "test/search.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { buildIndex, search } from "../src/search.mjs";

test("finds documents with every term", () => {
  const index = buildIndex([
    { id: "a", text: "Red apples and green apples" },
    { id: "b", text: "Green pears" },
  ]);
  assert.deepEqual(search(index, "green apples"), ["a"]);
});
`,
  "TASK.md": `# Make search fast

Search in \`src/search.mjs\` is correct but far too slow: with 20,000
documents of about 60 words each, 1,000 searches take over ten seconds. Make it fast
while returning exactly the same results.

- Building an index of 20,000 documents and running 1,000 searches must take
  under 1.5 seconds in total on a laptop.
- \`search\` keeps its exact behaviour: a document matches only if it contains
  every query term (terms are deduplicated); its score is the total number of
  occurrences of the query terms; results are ordered by score, highest
  first, then by id ascending (plain string comparison); at most \`limit\`
  ids (default 10) are returned. A query with no terms returns \`[]\`.
- \`addDocument(index, doc)\` adds a document or replaces the one with the
  same id, and \`removeDocument(index, id)\` removes one (unknown ids are
  ignored). Searches after either must reflect the change at once.
- Keep \`tokenize\` and the exported names as they are.

Add tests, including one for speed, and run \`npm test\`.
`,
};

const SEARCH_HELDOUT = `import assert from "node:assert/strict";
import test from "node:test";
import { addDocument, buildIndex, removeDocument, search } from "../../src/search.mjs";

const WORDS = Array.from({ length: 4000 }, (_, i) => "w" + i.toString(36));
function corpus(count, seed = 7) {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = () => WORDS[Math.floor(Math.pow(next(), 2.2) * WORDS.length)];
  return Array.from({ length: count }, (_, i) => ({
    id: "d" + String(i).padStart(5, "0"),
    text: Array.from({ length: 60 }, pick).join(" "),
  }));
}

test("ranking, ties and limits match the specification", () => {
  const index = buildIndex([
    { id: "b", text: "cat cat dog" },
    { id: "a", text: "Cat dog DOG" },
    { id: "c", text: "cat" },
    { id: "d", text: "dog dog dog cat cat" },
  ]);
  assert.deepEqual(search(index, "cat dog"), ["d", "a", "b"]);
  assert.deepEqual(search(index, "CAT cat"), ["b", "d", "a", "c"]);
  assert.deepEqual(search(index, "cat", { limit: 2 }), ["b", "d"]);
  assert.deepEqual(search(index, "  ...  "), []);
  assert.deepEqual(search(index, "cat fish"), []);
});

test("added, replaced and removed documents show up at once", () => {
  const index = buildIndex([{ id: "a", text: "alpha beta" }]);
  assert.deepEqual(search(index, "alpha"), ["a"]);
  addDocument(index, { id: "b", text: "alpha alpha" });
  assert.deepEqual(search(index, "alpha"), ["b", "a"]);
  addDocument(index, { id: "a", text: "gamma" });
  assert.deepEqual(search(index, "alpha"), ["b"]);
  assert.deepEqual(search(index, "gamma"), ["a"]);
  removeDocument(index, "b");
  removeDocument(index, "zzz");
  assert.deepEqual(search(index, "alpha"), []);
  assert.deepEqual(search(index, "gamma"), ["a"]);
});

test("results equal a brute-force reference on a real corpus", () => {
  const docs = corpus(1500, 11);
  const index = buildIndex(docs);
  const counts = docs.map((doc) => {
    const map = new Map();
    for (const word of doc.text.split(" ")) map.set(word, (map.get(word) ?? 0) + 1);
    return { id: doc.id, map };
  });
  for (const query of ["w0 w1", "w2", "w3 w0 w3", "w5 w9 w1", WORDS[300], WORDS[40] + " " + WORDS[2]]) {
    const terms = [...new Set(query.split(" "))];
    const expected = counts
      .filter(({ map }) => terms.every((t) => map.has(t)))
      .map(({ id, map }) => ({ id, score: terms.reduce((sum, t) => sum + map.get(t), 0) }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
      .slice(0, 10)
      .map((hit) => hit.id);
    assert.deepEqual(search(index, query), expected, query);
  }
});

test("20,000 documents and 1,000 searches take under 1.5 seconds", () => {
  const docs = corpus(20000, 3);
  const started = performance.now();
  const index = buildIndex(docs);
  let found = 0;
  for (let i = 0; i < 1000; i += 1) {
    const query = WORDS[i % 50] + " " + WORDS[(i * 7) % 400];
    found += search(index, query).length;
  }
  const elapsed = performance.now() - started;
  assert.ok(found > 0);
  assert.ok(elapsed < 1500, "took " + Math.round(elapsed) + " ms");
});
`;

const INVENTORY_FILES = {
  "src/units.mjs": `export const UNITS = Object.freeze({
  BOLT: { each: 1, box: 50 },
  NUT: { each: 1, box: 100 },
  WASHER: { each: 1, bag: 25, box: 500 },
});

/** Converts a quantity in a unit to single items. */
export function toEach(sku, quantity, unit = "each") {
  const units = UNITS[sku];
  if (!units) throw new Error(\`Unknown SKU: \${sku}\`);
  const factor = units[unit];
  if (!factor) throw new Error(\`Unknown unit for \${sku}: \${unit}\`);
  if (!Number.isInteger(quantity) || quantity <= 0) throw new RangeError("quantity must be a positive integer");
  return quantity * factor;
}
`,
  "src/ledger.mjs": `import { toEach } from "./units.mjs";

/** Stock movements in single items. Dates are "YYYY-MM-DD". */
export class Ledger {
  constructor() {
    this.entries = [];
  }

  #add(type, sku, quantity, unit, date) {
    const qtyEach = toEach(sku, quantity, unit);
    this.entries.push({ type, sku, qtyEach, date });
    return qtyEach;
  }

  receive(sku, quantity, unit, date) {
    return this.#add("receive", sku, quantity, unit, date);
  }

  ship(sku, quantity, unit, date) {
    if (toEach(sku, quantity, unit) > this.onHand(sku)) throw new Error(\`Not enough \${sku} on hand\`);
    return this.#add("ship", sku, quantity, unit, date);
  }

  return(sku, quantity, unit, date) {
    return this.#add("return", sku, quantity, unit, date);
  }

  onHand(sku) {
    let total = 0;
    for (const entry of this.entries) {
      if (entry.sku !== sku) continue;
      total += entry.type === "ship" ? -entry.qtyEach : entry.qtyEach;
    }
    return total;
  }
}
`,
  "src/reservations.mjs": `import { toEach } from "./units.mjs";

export class Reservations {
  constructor(ledger) {
    this.ledger = ledger;
    this.byOrder = new Map();
  }

  reserved(sku) {
    let total = 0;
    for (const reservation of this.byOrder.values()) {
      if (reservation.sku === sku) total += reservation.quantity;
    }
    return total;
  }

  available(sku) {
    return this.ledger.onHand(sku) - this.reserved(sku);
  }

  reserve(orderId, sku, quantity, unit = "each") {
    if (this.byOrder.has(orderId)) throw new Error(\`Order \${orderId} already has a reservation\`);
    if (toEach(sku, quantity, unit) > this.available(sku)) {
      throw new Error(\`Not enough \${sku} available\`);
    }
    this.byOrder.set(orderId, { sku, quantity, unit });
  }

  release(orderId) {
    this.byOrder.delete(orderId);
  }
}
`,
  "src/purchasing.mjs": `import { toEach } from "./units.mjs";

export class Purchasing {
  constructor(ledger) {
    this.ledger = ledger;
    this.orders = [];
  }

  place(sku, quantity, unit = "each") {
    const order = { id: "PO-" + (this.orders.length + 1), sku, qtyEach: toEach(sku, quantity, unit), status: "pending" };
    this.orders.push(order);
    return order.id;
  }

  receive(orderId, date) {
    const order = this.orders.find((candidate) => candidate.id === orderId);
    if (!order || order.status !== "pending") throw new Error(\`No pending order \${orderId}\`);
    order.status = "received";
    this.ledger.receive(order.sku, order.qtyEach, "each", date);
  }

  pending(sku) {
    return this.orders.filter((order) => order.sku === sku && order.status === "pending");
  }
}
`,
  "src/reorder.mjs": `/**
 * SKUs whose projected stock is at or below their reorder point, sorted.
 * points: { [sku]: reorderPointInEach }
 */
export function reorderReport({ reservations, points }) {
  return Object.keys(points)
    .filter((sku) => reservations.available(sku) <= points[sku])
    .sort();
}
`,
  "src/reports.mjs": `function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Items returned per SKU in a calendar month (month is 1-12). */
export function monthlyReturns(ledger, year, month) {
  const mm = String(month).padStart(2, "0");
  const start = \`\${year}-\${mm}-01\`;
  const end = \`\${year}-\${mm}-\${String(daysInMonth(year, month)).padStart(2, "0")}\`;
  const totals = {};
  for (const entry of ledger.entries) {
    if (entry.type !== "return") continue;
    if (entry.date >= start && entry.date < end) {
      totals[entry.sku] = (totals[entry.sku] ?? 0) + entry.qtyEach;
    }
  }
  return totals;
}
`,
  "src/index.mjs": `export { Ledger } from "./ledger.mjs";
export { Purchasing } from "./purchasing.mjs";
export { reorderReport } from "./reorder.mjs";
export { monthlyReturns } from "./reports.mjs";
export { Reservations } from "./reservations.mjs";
export { toEach, UNITS } from "./units.mjs";
`,
  "test/inventory.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { Ledger, Reservations, monthlyReturns, toEach } from "../src/index.mjs";

test("converts units", () => {
  assert.equal(toEach("BOLT", 2, "box"), 100);
});

test("tracks stock on hand", () => {
  const ledger = new Ledger();
  ledger.receive("NUT", 1, "box", "2026-03-02");
  ledger.ship("NUT", 30, "each", "2026-03-03");
  assert.equal(ledger.onHand("NUT"), 70);
});

test("reserves what is available", () => {
  const ledger = new Ledger();
  ledger.receive("BOLT", 10, "each", "2026-03-01");
  const reservations = new Reservations(ledger);
  reservations.reserve("A", "BOLT", 4);
  assert.equal(reservations.available("BOLT"), 6);
  assert.throws(() => reservations.reserve("B", "BOLT", 7));
});

test("counts returns in a month", () => {
  const ledger = new Ledger();
  ledger.return("WASHER", 1, "bag", "2026-03-10");
  assert.deepEqual(monthlyReturns(ledger, 2026, 3), { WASHER: 25 });
});
`,
  "ISSUE.md": `# Warehouse bug reports

1. **Oversold bolts.** We had exactly 2 boxes of BOLT (100 bolts). Order A
   reserved 2 boxes, then order B reserved 60 bolts and the system allowed it.
   Order B should have been refused.
2. **Reorder report nags about stock that is on its way.** NUT keeps showing
   on the reorder report although we placed a purchase order for 3 boxes last
   week that has not arrived yet. Stock that is ordered but not yet received
   should count towards the reorder check; once it arrives it counts as stock
   on hand, not twice.
3. **Missing returns.** The March returns report leaves out returns logged on
   31 March. Other days look fine.

Fix all three. The reorder check is: on hand - reserved + pending purchase
orders <= reorder point. \`reorderReport\` may take \`purchasing\` as well.
`,
};

const INVENTORY_HELDOUT = `import assert from "node:assert/strict";
import test from "node:test";
import { Ledger, Purchasing, Reservations, monthlyReturns, reorderReport } from "../../src/index.mjs";

test("a reservation in boxes counts every item in the boxes", () => {
  const ledger = new Ledger();
  ledger.receive("BOLT", 2, "box", "2026-03-01");
  const reservations = new Reservations(ledger);
  reservations.reserve("A", "BOLT", 2, "box");
  assert.equal(reservations.reserved("BOLT"), 100);
  assert.equal(reservations.available("BOLT"), 0);
  assert.throws(() => reservations.reserve("B", "BOLT", 60), /Not enough BOLT available/);
  reservations.release("A");
  reservations.reserve("B", "BOLT", 60);
  assert.equal(reservations.available("BOLT"), 40);
});

test("mixed units add up and exact fits are allowed", () => {
  const ledger = new Ledger();
  ledger.receive("WASHER", 1, "box", "2026-03-01");
  const reservations = new Reservations(ledger);
  reservations.reserve("A", "WASHER", 3, "bag");
  reservations.reserve("B", "WASHER", 400);
  reservations.reserve("C", "WASHER", 25);
  assert.equal(reservations.available("WASHER"), 0);
  assert.throws(() => reservations.reserve("D", "WASHER", 1));
});

test("pending purchase orders count towards the reorder check, once", () => {
  const ledger = new Ledger();
  ledger.receive("NUT", 50, "each", "2026-03-01");
  ledger.receive("BOLT", 40, "each", "2026-03-01");
  const reservations = new Reservations(ledger);
  const purchasing = new Purchasing(ledger);
  const points = { BOLT: 60, NUT: 120 };
  assert.deepEqual(reorderReport({ points, purchasing, reservations }), ["BOLT", "NUT"]);
  const po = purchasing.place("NUT", 3, "box");
  assert.deepEqual(reorderReport({ points, purchasing, reservations }), ["BOLT"]);
  purchasing.receive(po, "2026-03-05");
  assert.equal(ledger.onHand("NUT"), 350);
  assert.deepEqual(reorderReport({ points, purchasing, reservations }), ["BOLT"]);
  reservations.reserve("big", "NUT", 240);
  assert.deepEqual(reorderReport({ points, purchasing, reservations }), ["BOLT", "NUT"]);
});

test("returns on the last day of any month are counted", () => {
  const ledger = new Ledger();
  ledger.return("BOLT", 1, "each", "2026-03-31");
  ledger.return("BOLT", 2, "each", "2026-03-01");
  ledger.return("BOLT", 4, "each", "2026-04-01");
  ledger.return("NUT", 5, "each", "2028-02-29");
  ledger.return("NUT", 6, "each", "2026-12-31");
  assert.deepEqual(monthlyReturns(ledger, 2026, 3), { BOLT: 3 });
  assert.deepEqual(monthlyReturns(ledger, 2028, 2), { NUT: 5 });
  assert.deepEqual(monthlyReturns(ledger, 2026, 12), { NUT: 6 });
  assert.deepEqual(monthlyReturns(ledger, 2026, 4), { BOLT: 4 });
});
`;

export const CODING_FIXTURES = [
  {
    id: "lru-ttl",
    size: "single file, precise spec",
    prompt:
      "Implement the cache described in TASK.md in src/cache.mjs. Add tests for its behaviour under test/ and run npm test until it passes.",
    files: {
      "package.json": pkg("bench-lru"),
      "TASK.md": LRU_TASK,
      "src/cache.mjs":
        'export class LruCache {\n  constructor() {\n    throw new Error("Not implemented");\n  }\n}\n',
      "test/smoke.test.mjs":
        'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { LruCache } from "../src/cache.mjs";\n\ntest("stores a value", () => {\n  const cache = new LruCache({ maxEntries: 2 });\n  cache.set("a", 1);\n  assert.equal(cache.get("a"), 1);\n});\n',
    },
    heldout: { "test/heldout/lru.heldout.test.mjs": LRU_HELDOUT },
  },
  {
    id: "csv-rfc4180",
    size: "single file, many edge cases",
    prompt:
      "Implement parseCsv and stringifyCsv in src/csv.mjs exactly as TASK.md describes. Add tests under test/ and run npm test until it passes.",
    files: {
      "package.json": pkg("bench-csv"),
      "TASK.md": CSV_TASK,
      "src/csv.mjs":
        'export function parseCsv() {\n  throw new Error("Not implemented");\n}\n\nexport function stringifyCsv() {\n  throw new Error("Not implemented");\n}\n',
      "test/.gitkeep": "",
    },
    heldout: { "test/heldout/csv.heldout.test.mjs": CSV_HELDOUT },
  },
  {
    id: "cart-discounts",
    size: "feature across four modules",
    prompt:
      "Add the discount codes described in TASK.md to this shop. Change whichever modules you need, keep the existing tests passing, add tests for the new behaviour and run npm test.",
    files: { "package.json": pkg("bench-cart"), ...CART_FILES },
    heldout: { "test/heldout/cart.heldout.test.mjs": CART_HELDOUT },
  },
  {
    id: "date-bugs",
    size: "bug hunt from user reports",
    prompt:
      "Users reported the bugs in ISSUE.md. Find and fix them in src/dates.mjs, add regression tests under test/ and run npm test.",
    files: { "package.json": pkg("bench-dates"), ...DATES_FILES },
    heldout: { "test/heldout/dates.heldout.test.mjs": DATES_HELDOUT },
  },
  {
    id: "todo-build",
    size: "long build from a spec (library, CLI, persistence)",
    prompt:
      "Build the to-do manager described in SPEC.md: the library in src/todo.mjs and the CLI in bin/todo.mjs. Write tests for both under test/ and keep going until npm test passes and every point in the spec is covered.",
    files: {
      "package.json": pkg("bench-todo"),
      "SPEC.md": TODO_SPEC,
      "test/.gitkeep": "",
    },
    heldout: { "test/heldout/todo.heldout.test.mjs": TODO_HELDOUT },
  },
  {
    id: "money-cents",
    size: "refactor across six modules plus a bug",
    prompt:
      "Do the change described in TASK.md across this invoicing library: move every amount to integer cents, fix the tax order, update the existing tests to the new API, add tests for the new behaviour and run npm test until it passes.",
    files: { "package.json": pkg("bench-money"), ...MONEY_FILES },
    heldout: { "test/heldout/money.heldout.test.mjs": MONEY_HELDOUT },
  },
  {
    id: "search-perf",
    size: "performance rewrite that must stay identical",
    prompt:
      "Make the search in src/search.mjs fast as TASK.md describes without changing its results. Add tests, including one for speed, and run npm test until it passes.",
    files: { "package.json": pkg("bench-search"), ...SEARCH_FILES },
    heldout: { "test/heldout/search.heldout.test.mjs": SEARCH_HELDOUT },
  },
  {
    id: "inventory-bugs",
    size: "three bugs across seven modules from user reports",
    prompt:
      "Users reported the bugs in ISSUE.md in this warehouse library. Find and fix all three, add regression tests under test/ and run npm test.",
    files: { "package.json": pkg("bench-inventory"), ...INVENTORY_FILES },
    heldout: { "test/heldout/inventory.heldout.test.mjs": INVENTORY_HELDOUT },
  },
];
