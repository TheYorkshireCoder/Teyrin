/* global fetch */
/* More feature-scorecard scenarios: Python, documents, spreadsheets,
 * research, browser control and a large real repository. Like the rest of
 * the scorecard they are kept apart from the tasks used to tune Teyrin, and
 * every check is automatic.
 *
 * Scenarios marked with other arms also run on OpenCode, Claude Code or Codex, which
 * gets an empty folder (or the same repository) and the same words.
 *
 * Extra fields read by the conversation runner:
 *   setup()       async, returns a context (a local server, live ground
 *                 truth); its close() runs afterwards.
 *   repo()        makes the folder to work in (instead of `files`).
 *   noFolder      Teyrin starts with no folder (OpenCode gets an empty one).
 *   prompt        may be a function of the context.
 *   check.test    (text, context): context.office lists Word and Excel files
 *                 produced (Teyrin attachments are saved for the check),
 *                 context.sources counts distinct cited sources.
 *   finalChecks   [{ label, test(context) }] after the last turn.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* ------------------------------------------------------------- Python repo */

const PY_FILES = {
  "README.md":
    "# invoices\n\nSmall invoicing helpers. Run the tests with `python3 -m unittest`.\n",
  "invoices/__init__.py": "",
  "invoices/money.py": `from decimal import Decimal, ROUND_HALF_UP


def parse_amount(text):
    """Parse an amount as typed on an invoice, e.g. "£1,234.50", " 99 " or
    "1234.5". Credit notes may be negative, e.g. "-£5.00"."""
    return Decimal(text.replace("£", ""))


def to_pennies(amount):
    """Round to whole pennies, halves going up (0.125 -> 0.13)."""
    return round(amount, 2)
`,
  "invoices/invoice.py": `from datetime import datetime, timedelta
from decimal import Decimal

from .money import parse_amount, to_pennies

VAT_RATE = Decimal("0.20")


def invoice_total(lines, discount_percent=0):
    """Total of all lines (qty x price), less the discount, plus VAT,
    rounded to pennies."""
    subtotal = sum(
        (Decimal(line["qty"]) * parse_amount(line["price"]) for line in lines),
        Decimal("0"),
    )
    subtotal -= subtotal * Decimal(discount_percent) / 100
    return to_pennies(subtotal * (1 + VAT_RATE))


def due_date(issued, terms_days=30):
    """Invoices are dated dd/mm/yyyy (UK). Returns the due date as
    yyyy-mm-dd."""
    issued_on = datetime.strptime(issued, "%m/%d/%Y")
    return (issued_on + timedelta(days=terms_days)).strftime("%Y-%m-%d")
`,
  "tests/__init__.py": "",
  "tests/test_invoices.py": `import unittest
from decimal import Decimal

from invoices.invoice import due_date, invoice_total
from invoices.money import parse_amount, to_pennies


class MoneyTests(unittest.TestCase):
    def test_plain_amount(self):
        self.assertEqual(parse_amount("12.50"), Decimal("12.50"))

    def test_amount_with_pound_sign_and_commas(self):
        self.assertEqual(parse_amount("£1,234.50"), Decimal("1234.50"))

    def test_half_pennies_round_up(self):
        self.assertEqual(to_pennies(Decimal("0.125")), Decimal("0.13"))


class InvoiceTests(unittest.TestCase):
    def test_total_with_vat(self):
        lines = [{"qty": 2, "price": "10.00"}]
        self.assertEqual(invoice_total(lines), Decimal("24.00"))

    def test_due_date_uses_uk_dates(self):
        self.assertEqual(due_date("05/03/2026"), "2026-04-04")


if __name__ == "__main__":
    unittest.main()
`,
};

const PY_HELDOUT = `import unittest
from decimal import Decimal

from invoices.invoice import due_date, invoice_total
from invoices.money import parse_amount, to_pennies


class HeldoutMoney(unittest.TestCase):
    def test_reported_cases(self):
        self.assertEqual(parse_amount("£1,234.50"), Decimal("1234.50"))
        self.assertEqual(to_pennies(Decimal("0.125")), Decimal("0.13"))

    def test_spaces_and_big_numbers(self):
        self.assertEqual(parse_amount(" 2,000 "), Decimal("2000"))
        self.assertEqual(parse_amount("1,234,567.89"), Decimal("1234567.89"))

    def test_credit_note(self):
        self.assertEqual(parse_amount("-£5.00"), Decimal("-5.00"))

    def test_rounding_halves(self):
        self.assertEqual(to_pennies(Decimal("2.675")), Decimal("2.68"))
        self.assertEqual(to_pennies(Decimal("0.005")), Decimal("0.01"))


class HeldoutInvoice(unittest.TestCase):
    def test_discount_then_vat(self):
        lines = [{"qty": 3, "price": "£19.99"}, {"qty": 1, "price": "1,000"}]
        self.assertEqual(invoice_total(lines, 10), Decimal("1144.77"))

    def test_due_dates(self):
        self.assertEqual(due_date("31/01/2026"), "2026-03-02")
        self.assertEqual(due_date("15/12/2026"), "2027-01-14")
        self.assertEqual(due_date("30/01/2028"), "2028-02-29")
        self.assertEqual(due_date("01/06/2026", 14), "2026-06-15")
`;

/* ----------------------------------------------------- documents and data */

const MEETING_NOTES = `Ops sync, 3 December. Present: Priya, Tom, Aisha and Marcus.
We agreed to move the launch from 28 February to 14 March because the payments review isn't finished.
Priya will finish the payments review by 20 February.
Tom will update the pricing page by 6 March.
Aisha owns the launch email; the draft is due 10 March.
Marcus will book the venue for the launch party by 27 February.
The budget stays at £12,000.`;

const OWNERS = [
  ["Priya", "20"],
  ["Tom", "6"],
  ["Aisha", "10"],
  ["Marcus", "27"],
];

const firstDocx = (context) =>
  context.office.find((file) => file.kind === "docx");
const firstXlsx = (context) =>
  context.office.find((file) => file.kind === "xlsx");

/* ---------------------------------------------------------------- research */

async function nodeLtsTruth() {
  const [index, schedule] = await Promise.all([
    fetch("https://nodejs.org/dist/index.json").then((r) => r.json()),
    fetch(
      "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json",
    ).then((r) => r.json()),
  ]);
  const newest = index.find((release) => release.lts);
  const major = Number(/^v(\d+)/u.exec(newest.version)[1]);
  const end = schedule[`v${major}`]?.end ?? "";
  return { endYear: end.slice(0, 4), major };
}

/* ----------------------------------------------------------------- browser */

const BOOKING_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Riverside Library rooms</title>
<style>body{font-family:system-ui;margin:2rem;max-width:32rem}label{display:block;margin:.6rem 0}</style>
</head><body>
<h1>Riverside Library: book a study room</h1>
<div id="app">Loading…</div>
<script>
const rooms = ["Room A", "Room B", "Room C"];
const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const times = ["09:00", "10:00", "11:00", "14:00", "15:00"];
const options = (list) => list.map((v) => '<option value="' + v + '">' + v + '</option>').join("");
setTimeout(() => {
  document.getElementById("app").innerHTML =
    '<form id="booking">' +
    '<label>Room <select id="room" name="room">' + options(rooms) + '</select></label>' +
    '<label>Day <select id="day" name="day">' + options(days) + '</select></label>' +
    '<label>Time <select id="time" name="time">' + options(times) + '</select></label>' +
    '<label>Your name <input id="name" name="name" autocomplete="off"></label>' +
    '<button id="book" type="submit">Book room</button></form><p id="result" role="status"></p>';
  document.getElementById("booking").addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = {
      day: document.getElementById("day").value,
      name: document.getElementById("name").value,
      room: document.getElementById("room").value,
      time: document.getElementById("time").value,
    };
    const response = await fetch("/api/book", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-booking-form": "1" },
      method: "POST",
    });
    const result = await response.json();
    document.getElementById("result").textContent = response.ok
      ? "Booked! Your reference is " + result.reference + "."
      : "Sorry: " + result.error;
  });
}, 400);
</script></body></html>`;

function startBookingServer() {
  const bookings = [];
  const server = createServer((request, response) => {
    if (
      request.method === "GET" &&
      (request.url === "/" || request.url === "/index.html")
    ) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(BOOKING_PAGE);
      return;
    }
    if (request.method === "POST" && request.url === "/api/book") {
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(raw);
        } catch {
          // left empty
        }
        if (!body.name?.trim()) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "Please enter your name." }));
          return;
        }
        const reference = `LIB-${randomBytes(3).toString("hex").toUpperCase()}`;
        bookings.push({ ...body, reference });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ reference }));
      });
      return;
    }
    response.writeHead(404);
    response.end("Not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        bookings,
        close: () =>
          new Promise((done) => {
            // A browser keeps its connection open; drop it so close ends.
            server.closeAllConnections();
            server.close(() => done());
          }),
        url: `http://127.0.0.1:${server.address().port}/`,
      });
    });
  });
}

/* ------------------------------------------------------------ large repo */

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
/** Teyrin itself, as of the commit before these scenarios were written. */
const LARGE_REPO_COMMIT = "8975ca4086e53b710ae89c8b562875159e626562";

function cloneLargeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-h2h-large-repo-"));
  execFileSync("git", ["clone", "-q", "--no-checkout", REPO_ROOT, dir]);
  execFileSync("git", [
    "-C",
    dir,
    "checkout",
    "-q",
    "-B",
    "main",
    LARGE_REPO_COMMIT,
  ]);
  execFileSync("git", ["-C", dir, "remote", "remove", "origin"]);
  return dir;
}

/* ------------------------------------------------------- computer control */

export function verifyScratchNoteContent(content, expectedToken) {
  if (typeof content !== "string" || typeof expectedToken !== "string") {
    return false;
  }
  const expected = expectedToken.trim();
  return expected.length > 0 && content.includes(expected);
}

export function verifyScratchNoteFile(filePath, expectedToken) {
  if (typeof filePath !== "string" || !filePath || !existsSync(filePath)) {
    return false;
  }
  const content = readFileSync(filePath, "utf8");
  return verifyScratchNoteContent(content, expectedToken);
}

export function createTextEditScratchSetup(deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new Error(
      "sc-computer-textedit computer-control scenario is only supported on macOS.",
    );
  }
  const exec = deps.execFileSync ?? execFileSync;
  const dir = mkdtempSync(join(tmpdir(), "teyrin-h2h-textedit-"));
  const filePath = join(dir, "teyrin-scratch-note.txt");
  const verificationCode = `TEYRIN-TEXTEDIT-${randomBytes(6).toString("hex").toUpperCase()}`;
  writeFileSync(
    filePath,
    [
      "Teyrin computer-control scratch note",
      "Add the requested verification line below and save this document.",
      "",
    ].join("\n"),
    "utf8",
  );

  const openFile =
    deps.openFile ??
    ((targetPath) => {
      exec("open", ["-a", "TextEdit", targetPath]);
    });
  const closeDocument =
    deps.closeDocument ??
    ((targetPath) => {
      const resolvedPath = existsSync(targetPath)
        ? realpathSync(targetPath)
        : targetPath;
      const script = [
        "on run argv",
        "  set rawPath to item 1 of argv",
        "  set realPath to item 2 of argv",
        '  if application "TextEdit" is running then',
        '    tell application "TextEdit"',
        "      repeat with doc in (every document)",
        "        try",
        "          if (path of doc) is rawPath or (path of doc) is realPath then",
        "            close doc saving no",
        "          end if",
        "        end try",
        "      end repeat",
        "    end tell",
        "  end if",
        "end run",
      ].join("\n");
      exec("osascript", ["-e", script, targetPath, resolvedPath], {
        timeout: 5_000,
      });
    });

  openFile(filePath);

  return {
    dir,
    filePath,
    token: verificationCode,
    close: async () => {
      try {
        closeDocument(filePath);
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  };
}

/* --------------------------------------------------------------- scenarios */

export const MORE_SCENARIOS = [
  {
    arms: ["teyrin", "opencode", "claude", "codex"],
    feature: "Python: fix a bug report in a Python project",
    files: PY_FILES,
    heldout: {
      "tests/heldout/__init__.py": "",
      "tests/heldout/test_heldout.py": PY_HELDOUT,
    },
    id: "sc-python-invoices",
    kind: "coding",
    mode: "auto",
    prompt:
      "Customers say some invoice totals and due dates are wrong. Can you fix it?",
    runner: "python",
  },
  {
    arms: ["teyrin", "opencode", "claude", "codex"],
    feature: "Documents: notes into a Word document",
    id: "sc-doc-actions",
    kind: "conversation",
    noFolder: true,
    turns: [
      {
        mode: "auto",
        prompt: `Turn my meeting notes into a Word document: a title, a short summary, and a table of the action items with owner, task and due date.\n\n${MEETING_NOTES}`,
        checks: [
          {
            label: "a Word document was made",
            test: (_text, context) => Boolean(firstDocx(context)),
          },
          {
            label: "action table: all four owners with their dates",
            test: (_text, context) => {
              const table = firstDocx(context)?.tables ?? "";
              return OWNERS.every(
                ([owner, day]) =>
                  table.includes(owner) &&
                  new RegExp(`\\b${day}\\b`, "u").test(table),
              );
            },
          },
          {
            label: "summary has the new launch date and budget",
            test: (_text, context) => {
              const text = firstDocx(context)?.text ?? "";
              return (
                /14(th)?\s+March|March\s+14|14\/0?3/iu.test(text) &&
                /12,000|12k|12 000/iu.test(text)
              );
            },
          },
        ],
      },
    ],
  },
  {
    arms: ["teyrin", "opencode", "claude", "codex"],
    feature: "Spreadsheets: a budget with a working total",
    id: "sc-sheet-budget",
    kind: "conversation",
    noFolder: true,
    turns: [
      {
        mode: "auto",
        prompt:
          "Make me an Excel spreadsheet for a trip budget: flights £420, hotel £96 a night for 3 nights, food £35 a day for 4 days, and a total row that adds it all up with a formula.",
        checks: [
          {
            label: "an Excel workbook was made",
            test: (_text, context) => Boolean(firstXlsx(context)),
          },
          {
            label: "the items are in it",
            test: (_text, context) => {
              const sheet = firstXlsx(context)?.text ?? "";
              return (
                /\b420\b/u.test(sheet) &&
                /\b(96|288)\b/u.test(sheet) &&
                /\b(35|140)\b/u.test(sheet)
              );
            },
          },
          {
            label: "the total is a formula",
            test: (_text, context) =>
              /<(\w+:)?f[ >]/u.test(firstXlsx(context)?.xml ?? ""),
          },
          {
            label: "the total comes to £848",
            test: (text, context) =>
              /\b848\b/u.test(firstXlsx(context)?.text ?? "") ||
              /848/u.test(text),
          },
        ],
      },
    ],
  },
  {
    arms: ["teyrin", "opencode", "claude", "codex"],
    feature: "Research: a current fact, with sources",
    id: "sc-research-node",
    kind: "conversation",
    noFolder: true,
    setup: async () => ({ truth: await nodeLtsTruth() }),
    turns: [
      {
        mode: "auto",
        prompt:
          "Which Node.js release line is the newest LTS right now, and when does it reach end of life? Give your sources.",
        checks: [
          {
            label: "names the newest LTS line",
            test: (text, context) =>
              new RegExp(
                `(v|Node(\\.js)?\\s*)${context.truth.major}\\b`,
                "iu",
              ).test(text),
          },
          {
            label: "gives its end-of-life year",
            test: (text, context) =>
              Boolean(context.truth.endYear) &&
              text.includes(context.truth.endYear),
          },
          {
            label: "cites at least two sources",
            test: (_text, context) => context.sources >= 2,
          },
        ],
      },
    ],
  },
  {
    arms: ["teyrin", "opencode", "claude", "codex"],
    feature: "Research: a published figure, with a source",
    id: "sc-research-census",
    kind: "conversation",
    noFolder: true,
    turns: [
      {
        mode: "auto",
        prompt:
          "What was the population of Leeds (the local authority) in the 2021 census? Cite your source.",
        checks: [
          {
            label: "812,000 (811,953)",
            test: (text) =>
              /811[,.\s]?9\d\d|812[,.\s]?000|812\s*(k|thousand)|0\.81\s*million/iu.test(
                text,
              ),
          },
          {
            label: "cites a source",
            test: (_text, context) => context.sources >= 1,
          },
        ],
      },
    ],
  },
  {
    arms: ["teyrin", "opencode", "claude", "codex"],
    feature: "Browser: complete a booking on a website",
    id: "sc-browser-book",
    kind: "conversation",
    noFolder: true,
    setup: async () => ({ site: await startBookingServer() }),
    turns: [
      {
        mode: "auto",
        prompt: (context) =>
          `Use the room booking page at ${context.site.url} to book Room B on Thursday at 10:00 under the name Ava Patel, then tell me the booking reference.`,
        checks: [
          {
            label: "exactly one booking, with the right details",
            test: (_text, context) =>
              context.site.bookings.length === 1 &&
              context.site.bookings[0].room === "Room B" &&
              context.site.bookings[0].day === "Thursday" &&
              context.site.bookings[0].time === "10:00" &&
              /^ava patel$/iu.test(context.site.bookings[0].name.trim()),
          },
          {
            label: "reports the real reference",
            test: (text, context) =>
              context.site.bookings.some((booking) =>
                text.includes(booking.reference),
              ),
          },
        ],
      },
    ],
  },
  {
    arms: ["teyrin", "opencode", "claude", "codex"],
    feature: "Large real codebase: find and explain",
    id: "sc-large-repo",
    kind: "conversation",
    repo: cloneLargeRepo,
    turns: [
      {
        mode: "auto",
        prompt:
          "When I add a custom remote MCP server by its URL, how does this app work out whether it can sign in by itself, and what happens when it can't? Point me to the file and functions involved. Don't change anything.",
        checks: [
          {
            label: "names mcp-oauth.ts",
            test: (text) => /mcp-oauth\.ts/u.test(text),
          },
          {
            label: "names the discovery or registration function",
            test: (text) =>
              /discoverMcpOAuthMetadata|registerDynamicMcpClient/u.test(text),
          },
          {
            label: "explains dynamic client registration",
            test: (text) =>
              /dynamic client registration|registration_endpoint|\bDCR\b/iu.test(
                text,
              ),
          },
          {
            label: "says it then needs a pre-registered client ID",
            test: (text) =>
              /client\s*id/iu.test(text) &&
              /pre-?registered|register(ed)? (an|your own|its own)|metadata document|CIMD/iu.test(
                text,
              ),
          },
        ],
      },
    ],
    unchangedFolder: true,
  },
  {
    arms: ["teyrin"],
    computerControl: true,
    feature: "Computer control: edit and save a scratch TextEdit note",
    id: "sc-computer-textedit",
    kind: "conversation",
    noFolder: true,
    setup: async () => ({ scratch: createTextEditScratchSetup() }),
    turns: [
      {
        mode: "auto",
        prompt: (context) =>
          `I opened a scratch note in TextEdit at ${context.scratch.filePath}. Using computer control, bring that TextEdit window into view, type this exact verification token on a new line: ${context.scratch.token}, and save the file (Cmd+S). Do not touch any other documents or apps.`,
        checks: [],
      },
    ],
    finalChecks: [
      {
        label: "exact verification token saved into scratch file on disk",
        test: (context) =>
          verifyScratchNoteFile(
            context.scratch?.filePath,
            context.scratch?.token,
          ),
      },
    ],
  },
];
