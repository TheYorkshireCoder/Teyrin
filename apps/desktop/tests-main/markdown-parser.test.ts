import assert from "node:assert/strict";
import test from "node:test";

import { parseLatexMath } from "../src/renderer/markdown/math-parser.js";
import { parseMermaidDiagram } from "../src/renderer/markdown/mermaid-parser.js";
import {
  collapseRepeatedCitations,
  formatCitationChip,
  parseInline,
  parseMarkdown,
  sanitizeLinkUrl,
} from "../src/renderer/markdown/parser.js";
import {
  normalizeLanguage,
  tokenizeCode,
} from "../src/renderer/markdown/syntax-highlight.js";

test("parses headings h1-h6, paragraphs, thematic breaks, and multi-line blockquotes", () => {
  const md = [
    "# Heading One",
    "###### Heading Six",
    "",
    "Paragraph line one",
    "line two.",
    "",
    "---",
    "",
    "> Quoted first line",
    "> Quoted second line",
    ">",
    "> > Nested quote",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.equal(blocks.length, 5);
  assert.equal(blocks[0]!.kind, "heading");
  if (blocks[0]!.kind === "heading") assert.equal(blocks[0]!.level, 1);
  assert.equal(blocks[1]!.kind, "heading");
  if (blocks[1]!.kind === "heading") assert.equal(blocks[1]!.level, 6);
  assert.equal(blocks[2]!.kind, "paragraph");
  assert.equal(blocks[3]!.kind, "thematic_break");
  assert.equal(blocks[4]!.kind, "blockquote");
  if (blocks[4]!.kind === "blockquote") {
    assert.equal(blocks[4]!.blocks.length, 2);
    assert.equal(blocks[4]!.blocks[0]!.kind, "paragraph");
    assert.equal(blocks[4]!.blocks[1]!.kind, "blockquote");
  }
});

test("parses GFM tables with header, alignments, escaped pipes, and inline formatting", () => {
  const md = [
    "| Feature | Status | Score |",
    "| :--- | :---: | ---: |",
    "| **Parser** | `ready` | 100 |",
    "| Pipe \\| test | *ok* | 95 |",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.equal(blocks.length, 1);
  const table = blocks[0]!;
  assert.equal(table.kind, "table");
  if (table.kind === "table") {
    assert.deepEqual(table.alignments, ["left", "center", "right"]);
    assert.equal(table.headers.length, 3);
    assert.equal(table.rows.length, 2);
    assert.deepEqual(table.rows[0]![0], [
      { kind: "strong", children: [{ kind: "text", value: "Parser" }] },
    ]);
    assert.deepEqual(table.rows[0]![1], [{ kind: "code", value: "ready" }]);
    assert.deepEqual(table.rows[1]![0], [
      { kind: "text", value: "Pipe | test" },
    ]);
  }
});

test("parses nested unordered, ordered, and GFM task lists", () => {
  const md = [
    "- [x] Ship parser",
    "- [ ] Ship UI",
    "  1. Build tokens",
    "  2. Wire store",
    "     - Sub-item A",
    "     - Sub-item B",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.equal(blocks.length, 1);
  const list = blocks[0]!;
  assert.equal(list.kind, "list");
  if (list.kind === "list") {
    assert.equal(list.ordered, false);
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0]!.checked, true);
    assert.equal(list.items[1]!.checked, false);
    assert.equal(list.items[1]!.subBlocks.length, 1);
    const nested = list.items[1]!.subBlocks[0]!;
    assert.equal(nested.kind, "list");
    if (nested.kind === "list") {
      assert.equal(nested.ordered, true);
      assert.equal(nested.items.length, 2);
      assert.equal(nested.items[1]!.subBlocks.length, 1);
      const deep = nested.items[1]!.subBlocks[0]!;
      assert.equal(deep.kind, "list");
      if (deep.kind === "list") {
        assert.equal(deep.ordered, false);
        assert.equal(deep.items.length, 2);
      }
    }
  }
});

test("parses fenced code blocks and Mermaid blocks cleanly including streaming unclosed fences", () => {
  const md = [
    "```typescript",
    "const x = 42;",
    "```",
    "",
    "```mermaid",
    "graph TD",
    "  A[Start] --> B[End]",
    "```",
    "",
    "```py",
    "def partial():",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0]!.kind, "code");
  if (blocks[0]!.kind === "code") {
    assert.equal(blocks[0]!.language, "typescript");
    assert.equal(blocks[0]!.closed, true);
    assert.equal(blocks[0]!.code, "const x = 42;");
  }
  assert.equal(blocks[1]!.kind, "mermaid");
  if (blocks[1]!.kind === "mermaid") {
    assert.equal(blocks[1]!.closed, true);
    assert.match(blocks[1]!.code, /graph TD/u);
  }
  assert.equal(blocks[2]!.kind, "code");
  if (blocks[2]!.kind === "code") {
    assert.equal(blocks[2]!.language, "py");
    assert.equal(blocks[2]!.closed, false);
  }
});

test("parses display math, inline math, escaped dollar signs, and avoids currency false positives", () => {
  const md = [
    "$$",
    "\\frac{a + b}{c} = \\sum_{i=1}^{n} x_i",
    "$$",
    "",
    "\\[ E = mc^2 \\]",
    "",
    "Inline $x^2 + y^2$, paren \\(\\alpha + \\beta\\), escaped \\$10, and prices $5 and $10.",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0]!.kind, "math");
  if (blocks[0]!.kind === "math") {
    assert.equal(blocks[0]!.closed, true);
    assert.equal(
      blocks[0]!.expression,
      "\\frac{a + b}{c} = \\sum_{i=1}^{n} x_i",
    );
  }
  assert.equal(blocks[1]!.kind, "math");
  if (blocks[1]!.kind === "math") {
    assert.equal(blocks[1]!.expression, "E = mc^2");
  }
  assert.equal(blocks[2]!.kind, "paragraph");
  if (blocks[2]!.kind === "paragraph") {
    const mathNodes = blocks[2]!.children.filter((n) => n.kind === "math");
    assert.deepEqual(mathNodes, [
      { kind: "math", expression: "x^2 + y^2" },
      { kind: "math", expression: "\\alpha + \\beta" },
    ]);
    const textJoined = blocks[2]!.children
      .filter((n) => n.kind === "text")
      .map((n) => n.value)
      .join("");
    assert.match(textJoined, /escaped \$10/u);
    assert.match(textJoined, /prices \$5 and \$10/u);
  }
});

test("enforces safe links and rejects javascript, data, file, and obfuscated XSS URLs", () => {
  assert.equal(
    sanitizeLinkUrl("https://example.com/docs"),
    "https://example.com/docs",
  );
  assert.equal(
    sanitizeLinkUrl("mailto:owner@example.com"),
    "mailto:owner@example.com",
  );
  assert.equal(sanitizeLinkUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeLinkUrl("JaVaScRiPt:alert(1)"), null);
  assert.equal(sanitizeLinkUrl("java\tscript:alert(1)"), null);
  assert.equal(
    sanitizeLinkUrl("data:text/html,<script>alert(1)</script>"),
    null,
  );
  assert.equal(sanitizeLinkUrl("file:///C:/Windows/System32/cmd.exe"), null);
  assert.equal(sanitizeLinkUrl("//evil.example/payload"), null);

  const inlines = parseInline(
    "Safe [docs](https://example.com) and unsafe [click](javascript:alert(1)) and <script>alert(1)</script>",
  );
  const links = inlines.filter((n) => n.kind === "link");
  assert.equal(links.length, 1);
  if (links[0]!.kind === "link") {
    assert.equal(links[0]!.href, "https://example.com/");
  }
  const textContent = inlines
    .filter((n) => n.kind === "text")
    .map((n) => n.value)
    .join("");
  assert.match(textContent, /click/u);
  assert.match(textContent, /<script>alert\(1\)<\/script>/u);
});

test("parses bold, italic, bold-italic, strikethrough, inline code, and [[cite:...]] markers", () => {
  const nodes = parseInline(
    "**bold** *italic* ***both*** ~~gone~~ `code` [[cite:src-1]]",
  );
  assert.ok(nodes.some((n) => n.kind === "strong"));
  assert.ok(nodes.some((n) => n.kind === "em"));
  assert.ok(nodes.some((n) => n.kind === "del"));
  assert.ok(nodes.some((n) => n.kind === "code" && n.value === "code"));
  assert.ok(nodes.some((n) => n.kind === "citation" && n.citeId === "src-1"));

  assert.equal(formatCitationChip("cite-1"), "[1]");
  assert.equal(formatCitationChip("2"), "[2]");
  assert.equal(
    formatCitationChip("web_bf41f58790abcdef1234567890abcdef"),
    "[source]",
  );
  assert.equal(formatCitationChip("web_bf41f58790abcdef123"), "[source]");
});

test("syntax highlighter tokenizes major languages and unified diffs accurately", () => {
  assert.equal(normalizeLanguage("tsx"), "ts");
  assert.equal(normalizeLanguage("powershell"), "shell");
  assert.equal(normalizeLanguage("patch"), "diff");

  const tsTokens = tokenizeCode('const n: MyType = fn("hi"); // note', "ts");
  assert.ok(tsTokens.some((t) => t.type === "keyword" && t.value === "const"));
  assert.ok(tsTokens.some((t) => t.type === "type" && t.value === "MyType"));
  assert.ok(tsTokens.some((t) => t.type === "fn" && t.value === "fn"));
  assert.ok(tsTokens.some((t) => t.type === "string" && t.value === '"hi"'));
  assert.ok(
    tsTokens.some((t) => t.type === "comment" && t.value === "// note"),
  );

  const pyTokens = tokenizeCode(
    "def greet(name):\n  return 'ok' # done",
    "python",
  );
  assert.ok(pyTokens.some((t) => t.type === "keyword" && t.value === "def"));
  assert.ok(pyTokens.some((t) => t.type === "fn" && t.value === "greet"));
  assert.ok(pyTokens.some((t) => t.type === "comment" && t.value === "# done"));

  const jsonTokens = tokenizeCode('{"count": 3, "ok": true}', "json");
  assert.ok(jsonTokens.some((t) => t.type === "attr" && t.value === '"count"'));
  assert.ok(jsonTokens.some((t) => t.type === "number" && t.value === "3"));
  assert.ok(jsonTokens.some((t) => t.type === "keyword" && t.value === "true"));

  const sqlTokens = tokenizeCode("SELECT id FROM runs WHERE cost > 0;", "sql");
  assert.ok(
    sqlTokens.some((t) => t.type === "keyword" && t.value === "SELECT"),
  );

  const diffTokens = tokenizeCode("@@ -1,2 +1,2 @@\n-old\n+new", "diff");
  assert.equal(diffTokens[0]!.type, "diff-hunk");
  assert.equal(diffTokens[1]!.type, "diff-del");
  assert.equal(diffTokens[2]!.type, "diff-add");
});

test("math AST parser handles fractions, roots, Greek symbols, limits, and matrices", () => {
  const ast = parseLatexMath(
    "\\frac{\\alpha + \\sqrt{x_i^2}}{\\beta} \\le \\sum_{k=1}^{n} k",
  );
  assert.equal(ast[0]!.kind, "frac");
  assert.ok(ast.some((n) => n.kind === "operator" && n.value === "\u2264"));
  const sumNode = ast.find((n) => n.kind === "script");
  assert.ok(sumNode && sumNode.kind === "script");
  assert.ok(sumNode.sub && sumNode.sup);

  const mat = parseLatexMath(
    "\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}",
  );
  assert.equal(mat.length, 1);
  assert.equal(mat[0]!.kind, "matrix");
  if (mat[0]!.kind === "matrix") {
    assert.equal(mat[0]!.env, "pmatrix");
    assert.equal(mat[0]!.rows.length, 2);
    assert.equal(mat[0]!.rows[0]!.length, 2);
  }
});

test("mermaid parser lays out flowcharts and sequence diagrams safely", () => {
  const flow = parseMermaidDiagram(
    "flowchart LR\n  A[Input] -->|parse| B{Valid?}\n  B -.-> C(Done)",
  );
  assert.equal(flow.kind, "flowchart");
  if (flow.kind === "flowchart") {
    assert.equal(flow.direction, "LR");
    assert.equal(flow.nodes.length, 3);
    assert.equal(flow.edges.length, 2);
    assert.equal(flow.edges[0]!.label, "parse");
    assert.equal(flow.edges[1]!.dashed, true);
  }

  const seq = parseMermaidDiagram(
    "sequenceDiagram\n  participant U as User\n  participant T as Teyrin\n  U->>T: Ask\n  T-->>U: Answer",
  );
  assert.equal(seq.kind, "sequence");
  if (seq.kind === "sequence") {
    assert.equal(seq.participants.length, 2);
    assert.equal(seq.messages.length, 2);
    assert.equal(seq.messages[1]!.dashed, true);
  }
});

test("diagram words fit their boxes and arrows go round, not through", () => {
  const flow = parseMermaidDiagram(
    [
      "flowchart TD",
      '  A["Set a budget and get a mortgage agreement in principle"] --> B["Offer<br/>accepted (sale agreed)"]',
      "  B --> C{Survey fine?} & D[[Searches]]",
      '  C -->|"no, low-price offer"| B',
      "  C -- yes, go on --> E([Exchange]):::done",
      "  D --> E",
      "  A --> E",
    ].join("\n"),
  );
  assert.equal(flow.kind, "flowchart");
  if (flow.kind !== "flowchart") return;
  assert.deepEqual(flow.nodes.map((node) => node.id).sort(), [
    "A",
    "B",
    "C",
    "D",
    "E",
  ]);
  assert.equal(flow.edges.length, 7);
  const byId = new Map(flow.nodes.map((node) => [node.id, node]));
  assert.deepEqual(byId.get("B")!.lines, ["Offer", "accepted (sale agreed)"]);
  assert.ok(byId.get("A")!.lines.length > 1);
  assert.equal(
    flow.edges.find((edge) => edge.from === "C" && edge.to === "B")!.label,
    "no, low-price offer",
  );
  for (const node of flow.nodes) {
    const longest = Math.max(...node.lines.map((line) => line.length));
    assert.ok(node.width >= longest * 6.8, node.id);
    assert.ok(node.height >= node.lines.length * 16, node.id);
    assert.ok(
      node.x >= flow.left && node.x + node.width <= flow.left + flow.width,
      node.id,
    );
    assert.ok(node.y >= 0 && node.y + node.height <= flow.height, node.id);
    for (const other of flow.nodes) {
      if (other === node) continue;
      assert.ok(
        node.x + node.width <= other.x ||
          other.x + other.width <= node.x ||
          node.y + node.height <= other.y ||
          other.y + other.height <= node.y,
        `${node.id} overlaps ${other.id}`,
      );
    }
  }
  // Back to an earlier step, and past other steps, both take the outside lane.
  for (const [from, to] of [
    ["C", "B"],
    ["A", "E"],
  ]) {
    const edge = flow.edges.find((e) => e.from === from && e.to === to)!;
    assert.match(edge.path, / H .* V .* H /u);
  }
});

test("a long sideways diagram runs down the page, and a loop still draws", () => {
  const long = parseMermaidDiagram(
    `flowchart LR\n${Array.from({ length: 9 }, (_, i) => `  S${i}[Step number ${i}] --> S${i + 1}[Step number ${i + 1}]`).join("\n")}`,
  );
  assert.equal(long.kind === "flowchart" && long.direction, "TD");
  const loop = parseMermaidDiagram(
    "flowchart LR\n  A --> B\n  B --> A\n  B --> B",
  );
  assert.equal(loop.kind === "flowchart" && loop.edges.length, 3);
});

test("repeated citations of one source collapse to a single chip", () => {
  const labels: Record<string, string> = {
    "1": "[1]",
    "web.ab12cd": "[1]",
    "2": "[2]",
  };
  const labelFor = (id: string) => labels[id] ?? formatCitationChip(id);
  const kinds = (input: string) =>
    collapseRepeatedCitations(parseInline(input), labelFor)
      .map((node) =>
        node.kind === "citation" ? `cite:${labelFor(node.citeId)}` : node.kind,
      )
      .join(",");
  assert.equal(kinds("Fact [[cite:1]] [[cite:web.ab12cd]]"), "text,cite:[1]");
  assert.equal(kinds("Fact [[cite:1]][[cite:2]]"), "text,cite:[1],cite:[2]");
  assert.equal(
    kinds("A [[cite:1]] and B [[cite:1]]"),
    "text,cite:[1],text,cite:[1]",
  );
  assert.equal(
    kinds("Fact [[cite:web.ffffffff11]] [[cite:web.eeeeeeee22]]"),
    "text,cite:[source],text,cite:[source]",
  );
});
