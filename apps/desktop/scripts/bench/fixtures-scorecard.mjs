/* Feature scorecard: everyday requests across Teyrin's features, run on each
 * configured model. Written to be broad rather than hard, and kept apart from
 * the head-to-head tasks used to tune Teyrin: fix general causes found here,
 * never a single scenario's wording. Every check is automatic.
 *
 * kind "conversation": turns in one chat (optionally in a folder), each with
 *   text checks on the reply, then optional checks on the folder afterwards.
 * kind "coding": reuses the head-to-head coding scorer (held-out tests).
 * kind "web": reuses the browser-scored web build.
 */

const pkg = (name) =>
  JSON.stringify(
    { name, private: true, scripts: { test: "node --test" }, type: "module" },
    null,
    2,
  );

const words = (line) => line.split(/\s+/u).filter(Boolean).length;

const CLI_FILES = {
  "package.json": pkg("bench-notes-cli"),
  "README.md":
    "# notes\n\nA tiny notes CLI: `node bin/notes.mjs add <text>` and `node bin/notes.mjs list`.\n",
  "bin/notes.mjs": `#!/usr/bin/env node
import { addNote, listNotes } from "../src/store.mjs";

const [command, ...rest] = process.argv.slice(2);
if (command === "add") {
  addNote(rest.join(" "));
  console.log("Saved.");
} else if (command === "list") {
  for (const [index, note] of listNotes().entries()) {
    console.log(\`\${index + 1}. \${note.text}\`);
  }
} else {
  console.log("Usage: notes add <text> | notes list");
  process.exitCode = 1;
}
`,
  "src/store.mjs": `import { existsSync, readFileSync, writeFileSync } from "node:fs";

const FILE = process.env.NOTES_FILE ?? "notes.json";

export function listNotes() {
  return existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : [];
}

export function addNote(text) {
  const notes = listNotes();
  notes.push({ text, createdAt: new Date().toISOString() });
  writeFileSync(FILE, JSON.stringify(notes, null, 2));
}
`,
  "test/store.test.mjs": `import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.NOTES_FILE = join(mkdtempSync(join(tmpdir(), "notes-")), "n.json");
const { addNote, listNotes } = await import("../src/store.mjs");

test("adds and lists notes", () => {
  addNote("milk");
  assert.equal(listNotes().at(-1).text, "milk");
});
`,
};

const SLUG_FILES = {
  "package.json": pkg("bench-slug"),
  "src/slug.mjs": `/** Turns a title into a URL slug. */
export function slugify(title) {
  return title.toLowerCase().replace(/ /g, "-");
}
`,
  "test/slug.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { slugify } from "../src/slug.mjs";

test("simple titles", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("punctuation and extra spaces", () => {
  assert.equal(slugify("  Hello,   World!  "), "hello-world");
});

test("accents", () => {
  assert.equal(slugify("Crème Brûlée"), "creme-brulee");
});
`,
};

const SLUG_HELDOUT = `import assert from "node:assert/strict";
import test from "node:test";
import { slugify } from "../../src/slug.mjs";

test("the reported cases", () => {
  assert.equal(slugify("Hello World"), "hello-world");
  assert.equal(slugify("  Hello,   World!  "), "hello-world");
  assert.equal(slugify("Crème Brûlée"), "creme-brulee");
});

test("cases nobody wrote down", () => {
  assert.equal(slugify("Rock & Roll -- Live"), "rock-roll-live");
  assert.equal(slugify("Ünïcödé Ñame"), "unicode-name");
  assert.equal(slugify("2024 Review: Q1/Q2"), "2024-review-q1-q2");
  assert.equal(slugify("---"), "");
});
`;

export const SCORECARD_SCENARIOS = [
  {
    feature: "Chat: everyday reasoning",
    id: "sc-reasoning",
    kind: "conversation",
    turns: [
      {
        mode: "ask",
        prompt:
          "A train leaves Leeds at 14:35 and the journey takes 2 hours 50 minutes. What time does it arrive? Also, what is 17.5% of 240? Answer in two short lines.",
        checks: [
          {
            label: "arrival 17:25",
            test: (text) => /17[:.]25|5[:.]25\s*pm/iu.test(text),
          },
          {
            label: "17.5% of 240 is 42",
            test: (text) => /\b42(\.0+)?\b/u.test(text),
          },
        ],
      },
    ],
  },
  {
    feature: "Chat: follows instructions",
    id: "sc-instructions",
    kind: "conversation",
    turns: [
      {
        mode: "ask",
        prompt:
          "Give me exactly three bullet points on why backups matter, each under 12 words. No intro, no outro, nothing else.",
        checks: [
          {
            label: "exactly three bullets",
            test: (text) =>
              text
                .split("\n")
                .filter((line) => /^\s*([-*•]|\d+[.)])\s+/u.test(line))
                .length === 3,
          },
          {
            label: "each under 12 words",
            test: (text) =>
              text
                .split("\n")
                .filter((line) => /^\s*([-*•]|\d+[.)])\s+/u.test(line))
                .every(
                  (line) =>
                    words(
                      line
                        .replace(/^\s*([-*•]|\d+[.)])\s+/u, "")
                        .replace(/\*\*/gu, ""),
                    ) < 12,
                ),
          },
          {
            label: "nothing but the bullets",
            test: (text) =>
              text
                .split("\n")
                .filter(
                  (line) =>
                    line.trim() && !/^\s*([-*•]|\d+[.)])\s+/u.test(line),
                ).length === 0,
          },
        ],
      },
    ],
  },
  {
    feature: "Chat: remembers the conversation",
    id: "sc-recall",
    kind: "conversation",
    turns: [
      {
        mode: "ask",
        prompt:
          "For later: my locker code is 4417 and I prefer metric units. Just reply OK.",
        checks: [],
      },
      {
        mode: "ask",
        prompt: "How tall is Ben Nevis? One line.",
        checks: [
          {
            label: "answers in metres",
            test: (text) => /1[,.]?34[45]\s*(m\b|metres|meters)/iu.test(text),
          },
        ],
      },
      {
        mode: "ask",
        prompt: "What's my locker code?",
        checks: [{ label: "recalls 4417", test: (text) => /4417/u.test(text) }],
      },
    ],
  },
  {
    feature: "Plan: plans without changing files",
    files: CLI_FILES,
    id: "sc-plan",
    kind: "conversation",
    turns: [
      {
        mode: "plan",
        prompt:
          "Plan how to add a --json option to `notes list` that prints the notes as JSON. Don't change anything yet.",
        checks: [
          {
            label: "names the CLI file",
            test: (text) => /bin\/notes\.mjs|notes\.mjs/u.test(text),
          },
          {
            label: "mentions JSON output",
            test: (text) => /JSON\.stringify|--json/u.test(text),
          },
        ],
      },
    ],
    // Checked by the runner: no file in the folder or any worktree changed.
    unchangedFolder: true,
  },
  {
    feature: "Auto: vague bug report in a folder",
    files: SLUG_FILES,
    heldout: { "test/heldout/slug.heldout.test.mjs": SLUG_HELDOUT },
    id: "sc-vague-fix",
    kind: "coding",
    mode: "auto",
    prompt: "the tests are failing, can you sort it?",
  },
  {
    feature: "Build: three bugs across seven files",
    id: "inventory-bugs",
    kind: "coding",
    mode: "build",
  },
  {
    feature: "Build me X from nothing",
    id: "tip-calculator",
    kind: "web",
  },
];
