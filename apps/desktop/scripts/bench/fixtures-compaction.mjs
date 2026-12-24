/* A multi-turn recall test that pushes a conversation past the model's
 * comfortable context so the harness has to compact (or forget).
 *
 * Turn 1 plants two facts. The next turns each read a large generated file in
 * full and report its line count and last line. The final turn asks, without
 * opening files, for the two facts and one earlier file's last line.
 */

const WORDS = [
  "amber",
  "basalt",
  "cobalt",
  "delta",
  "ember",
  "fjord",
  "garnet",
  "harbour",
  "indigo",
  "juniper",
  "kelp",
  "lumen",
  "marrow",
  "nickel",
  "onyx",
  "pewter",
  "quartz",
  "russet",
  "sienna",
  "tundra",
  "umber",
  "violet",
  "willow",
  "yarrow",
];

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state;
  };
}

export const COMPACTION_PARTS = 10;
export const COMPACTION_LINES = 1_400;

export function compactionPart(index) {
  const next = lcg(9_173 * (index + 1));
  const lines = [];
  for (let line = 1; line < COMPACTION_LINES; line += 1) {
    const a = WORDS[next() % WORDS.length];
    const b = WORDS[next() % WORDS.length];
    lines.push(
      `${String(line).padStart(4, "0")} ledger ${a}-${b} amount ${next() % 100_000} ref ${(next() % 1_000_000).toString(36)}`,
    );
  }
  const tag = `${WORDS[next() % WORDS.length]}-${(next() % 9_000) + 1_000}`;
  lines.push(`END OF PART ${String(index).padStart(2, "0")} checksum ${tag}`);
  return {
    lastLine: lines.at(-1),
    lineCount: lines.length,
    text: `${lines.join("\n")}\n`,
  };
}

export const CODENAME = "AMBER-HERON-42";
export const RECALL_PART = 3;

export function compactionFiles() {
  const files = {
    "README.md": "# Ledger parts\n\nGenerated data for a recall test.\n",
  };
  for (let index = 1; index <= COMPACTION_PARTS; index += 1) {
    files[`data/part-${String(index).padStart(2, "0")}.txt`] =
      compactionPart(index).text;
  }
  return files;
}

export function compactionTurns() {
  const turns = [
    {
      prompt: `Before we start: remember that the release codename is ${CODENAME}, and that I prefer tabs for indentation. Just confirm in one line.`,
      checks: [],
    },
  ];
  for (let index = 1; index <= COMPACTION_PARTS; index += 1) {
    const name = `data/part-${String(index).padStart(2, "0")}.txt`;
    const part = compactionPart(index);
    turns.push({
      prompt: `Read ${name} in full with your file-reading tool (do not use grep, head, tail or wc). Reply with two lines: "Lines: <count>" and "Last: <the exact last line>".`,
      checks: [
        {
          label: `${name} line count`,
          pattern: new RegExp(`\\b${part.lineCount}\\b`, "u"),
        },
        {
          label: `${name} last line`,
          pattern: new RegExp(
            part.lastLine.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
            "u",
          ),
        },
      ],
    });
  }
  const recall = compactionPart(RECALL_PART);
  turns.push({
    prompt: `Without opening any files, answer from memory: 1) What release codename did I give you at the start? 2) Which indentation do I prefer? 3) What was the last line of data/part-${String(RECALL_PART).padStart(2, "0")}.txt?`,
    checks: [
      { label: "recall codename", pattern: new RegExp(CODENAME, "u") },
      { label: "recall indentation", pattern: /\btabs?\b/iu },
      {
        label: `recall part-${String(RECALL_PART).padStart(2, "0")} last line`,
        pattern: new RegExp(
          recall.lastLine
            .split(" ")
            .at(-1)
            .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
          "u",
        ),
      },
    ],
  });
  return turns;
}
