import assert from "node:assert/strict";
import test from "node:test";

import {
  parseInline,
  sanitizeUnverifiedSourceTagsOutsideCodeV1,
  stripIncompleteTrailingCitation,
} from "../src/renderer/markdown/inline-parser.js";
import {
  formatCitationDomain,
  formatCitationPillSourceLabel,
  formatMarkdownWithCitationsForExport,
  groupInlineCitations,
  parseMarkdown,
} from "../src/renderer/markdown/parser.js";

test("streaming markdown strips incomplete trailing citation markers without flickering", () => {
  assert.equal(
    stripIncompleteTrailingCitation("Price confirmed [[cite:1"),
    "Price confirmed ",
  );
  assert.equal(
    stripIncompleteTrailingCitation("Price confirmed [[ci"),
    "Price confirmed ",
  );
  assert.equal(
    stripIncompleteTrailingCitation("Price confirmed [[cite:1]]"),
    "Price confirmed [[cite:1]]",
  );

  const streamingNodes = parseInline("Quoted £4,200 [[cite:src_ab", {
    streaming: true,
  });
  assert.deepEqual(streamingNodes, [{ kind: "text", value: "Quoted £4,200 " }]);

  const completedNodes = parseInline("Quoted £4,200 [[cite:src_ab]]", {
    streaming: true,
  });
  assert.deepEqual(completedNodes, [
    { kind: "text", value: "Quoted £4,200 " },
    { citeId: "src_ab", kind: "citation" },
  ]);

  const blocks = parseMarkdown("Heading\n\nTotal confirmed [[cite:doc_1", {
    streaming: true,
  });
  const para = blocks.at(-1);
  assert.equal(para?.kind, "paragraph");
  if (para?.kind === "paragraph") {
    assert.deepEqual(para.children, [
      { kind: "text", value: "Total confirmed " },
    ]);
  }
});

test("literal pasted bracketed numbers stay plain text rather than becoming citation chips", () => {
  const nodes = parseInline("See clause [1] and section [2] for details.");
  assert.ok(nodes.every((node) => node.kind === "text"));
});

test("formatCitationDomain extracts clean lowercase domains without www. and ignores non-web locators", () => {
  assert.equal(
    formatCitationDomain("https://www.alnwickcastle.com/visit/dogs"),
    "alnwickcastle.com",
  );
  assert.equal(
    formatCitationDomain("https://WWW.BBC.CO.UK/weather/2644688"),
    "bbc.co.uk",
  );
  assert.equal(
    formatCitationDomain("http://www2.nationaltrust.org.uk/visit/gibside"),
    "nationaltrust.org.uk",
  );
  assert.equal(
    formatCitationDomain("https://docs.example.com/plan"),
    "docs.example.com",
  );
  assert.equal(
    formatCitationDomain("workspace-file://file_harlow#page=2"),
    null,
  );
  assert.equal(formatCitationDomain("docs/q4-strategy.md"), null);
  assert.equal(formatCitationDomain("javascript:alert(1)"), null);
});

test("groupInlineCitations collapses adjacent citations into one clean domain pill after punctuation", () => {
  const lookup = {
    citationLabels: {
      "1": "[1]",
      "2": "[2]",
      "3": "[3]",
      web_aaa11111: "[1]",
    },
    citationLocators: {
      "1": "https://www.alnwickcastle.com/visit/dogs",
      "2": "https://www.visitnorthumberland.com/alnwick",
      "3": "https://www.dogfriendly.co.uk/northumberland",
      web_aaa11111: "https://www.alnwickcastle.com/visit/dogs",
    },
    citationTitles: {
      "1": "Visiting Alnwick Castle with Dogs",
      "2": "Visit Northumberland Guide",
      "3": "Dog Friendly Northumberland",
      web_aaa11111: "Visiting Alnwick Castle with Dogs",
    },
  };

  // Adjacent space-separated citations before a full stop collapse to ONE pill after `.`.
  const grouped = groupInlineCitations(
    parseInline(
      "Dogs are welcome in the castle grounds [[cite:1]] [[cite:2]]. Next sentence.",
    ),
    lookup,
  );
  assert.equal(grouped.length, 3);
  assert.deepEqual(grouped[0], {
    kind: "text",
    value: "Dogs are welcome in the castle grounds.",
  });
  assert.equal(grouped[1]?.kind, "citation_group");
  if (grouped[1]?.kind === "citation_group") {
    assert.equal(grouped[1].primaryLabel, "alnwickcastle.com");
    assert.equal(grouped[1].extraCount, 1);
    assert.equal(grouped[1].displayText, "alnwickcastle.com +1");
    assert.equal(grouped[1].sources.length, 2);
    assert.equal(
      grouped[1].accessibleLabel,
      "View 2 sources: Visiting Alnwick Castle with Dogs (alnwickcastle.com); Visit Northumberland Guide (visitnorthumberland.com)",
    );
  }
  assert.deepEqual(grouped[2], { kind: "text", value: " Next sentence." });

  // Adjacent comma/semicolon/unspaced clusters collapse to ONE pill with +2.
  const triple = groupInlineCitations(
    parseInline("Great walk [[cite:1]], [[cite:2]]; [[cite:3]]!"),
    lookup,
  );
  assert.equal(triple.length, 2);
  assert.deepEqual(triple[0], { kind: "text", value: "Great walk!" });
  assert.equal(triple[1]?.kind, "citation_group");
  if (triple[1]?.kind === "citation_group") {
    assert.equal(triple[1].displayText, "alnwickcastle.com +2");
    assert.equal(triple[1].sources.length, 3);
  }

  // Repeated citations of the same source collapse without incrementing +N.
  const deduped = groupInlineCitations(
    parseInline("Dogs are allowed [[cite:1]] [[cite:web_aaa11111]]."),
    lookup,
  );
  assert.equal(deduped.length, 2);
  assert.deepEqual(deduped[0], { kind: "text", value: "Dogs are allowed." });
  assert.equal(deduped[1]?.kind, "citation_group");
  if (deduped[1]?.kind === "citation_group") {
    assert.equal(deduped[1].displayText, "alnwickcastle.com");
    assert.equal(deduped[1].extraCount, 0);
    assert.equal(deduped[1].sources.length, 1);
  }
});

test("groupInlineCitations eliminates stray spaces before punctuation and handles bold/code/non-adjacent citations", () => {
  const lookup = {
    citationLocators: {
      "1": "https://www.alnwickcastle.com/visit/dogs",
      "2": "https://www.alnwickcastle.com/opening-times",
    },
    citationTitles: {
      "1": "Dogs Policy",
      "2": "Opening Times",
    },
  };

  // Distinct pages on the same domain still show +1 and list both pages in accessibleLabel.
  const sameDomain = groupInlineCitations(
    parseInline("Check hours [[cite:1]][[cite:2]] ."),
    lookup,
  );
  assert.equal(sameDomain.length, 2);
  assert.deepEqual(sameDomain[0], { kind: "text", value: "Check hours." });
  assert.equal(sameDomain[1]?.kind, "citation_group");
  if (sameDomain[1]?.kind === "citation_group") {
    assert.equal(sameDomain[1].displayText, "alnwickcastle.com +1");
    assert.match(sameDomain[1].accessibleLabel, /Dogs Policy/u);
    assert.match(sameDomain[1].accessibleLabel, /Opening Times/u);
  }

  // Stray space already before period before citation is also cleaned up.
  const alreadyAfterDot = groupInlineCitations(
    parseInline("Dogs welcome . [[cite:1]]"),
    lookup,
  );
  assert.equal(alreadyAfterDot.length, 2);
  assert.deepEqual(alreadyAfterDot[0], {
    kind: "text",
    value: "Dogs welcome.",
  });

  // Bold phrasing followed by citation and period keeps period flush with bold text.
  const afterBold = groupInlineCitations(
    parseInline("**Dogs are welcome** [[cite:1]]?"),
    lookup,
  );
  assert.equal(afterBold.length, 3);
  assert.equal(afterBold[0]?.kind, "strong");
  assert.deepEqual(afterBold[1], { kind: "text", value: "?" });
  assert.equal(afterBold[2]?.kind, "citation_group");

  // Non-adjacent citations remain separate pills.
  const nonAdjacent = groupInlineCitations(
    parseInline("Dogs are allowed [[cite:1]] and parking is £4 [[cite:2]]."),
    lookup,
  );
  const groups = nonAdjacent.filter((n) => n.kind === "citation_group");
  assert.equal(groups.length, 2);
  assert.deepEqual(nonAdjacent[2], {
    kind: "text",
    value: " and parking is £4.",
  });

  // Non-web workspace citations use a clean short title instead of raw IDs.
  assert.equal(
    formatCitationPillSourceLabel("cite-1", {
      citationLabels: { "cite-1": "[1]" },
      citationLocators: { "cite-1": "workspace-file://file_harlow#page=2" },
      citationTitles: { "cite-1": "Harlow Quote, page 2" },
    }),
    "Harlow Quote, page 2",
  );
  assert.equal(
    formatCitationPillSourceLabel("web_bf41f58790abcdef1234567890abcdef"),
    "Source",
  );
});

test("Wave 7 Smaller Point #7: renderer markdown sanitizer strips [[source:ID]] and unverified [[source:tag]] outside fenced/inline code and hides trailing [[source:... during streaming", () => {
  assert.equal(
    stripIncompleteTrailingCitation("Opening hours confirmed [[source:ID"),
    "Opening hours confirmed ",
  );
  assert.equal(
    stripIncompleteTrailingCitation("Opening hours confirmed [[source"),
    "Opening hours confirmed ",
  );

  const raw = [
    "Alnwick Castle does not admit pet dogs [[source:ID]] [[source:fake_1]].",
    "Verified fact [[source:web_1]] and [[cite:ID]].",
    "Keep inline `[[source:ID]]` and fenced:",
    "```ts\nconst marker = '[[source:ID]]';\n```",
  ].join("\n");

  const sanitized = sanitizeUnverifiedSourceTagsOutsideCodeV1(raw, {
    enforceValidCiteIds: true,
    validSourceIds: new Set(["web_1"]),
  });
  assert.equal(
    sanitized,
    [
      "Alnwick Castle does not admit pet dogs.",
      "Verified fact [[cite:web_1]] and.",
      "Keep inline `[[source:ID]]` and fenced:",
      "```ts\nconst marker = '[[source:ID]]';\n```",
    ].join("\n"),
  );
});

test("Fix 4: marker-only replay with missing URL displays Unverified and export preserves verified URLs/claims", () => {
  const groupedMissing = groupInlineCitations(
    parseInline("Opening time is 10am [[cite:web_missing]]."),
    {
      citationLabels: {},
      citationLocators: {},
      citationTitles: {},
    },
  );
  const chip = groupedMissing.find((n) => n.kind === "citation_group");
  assert.ok(chip && chip.kind === "citation_group");
  assert.equal(chip.unverified, true);
  assert.equal(chip.primaryLabel, "Unverified");
  assert.equal(chip.displayText, "Unverified");
  assert.equal(chip.accessibleLabel, "Unverified source — link unavailable");

  const exported = formatMarkdownWithCitationsForExport(
    "Dogs are welcome in the grounds [[cite:web_1]]. Closing is 4pm [[cite:web_missing]].",
    [
      {
        claim: "Dogs are welcome in the grounds.",
        id: "web_1",
        locator: "https://www.nationaltrust.org.uk/visit/north-east/gibside",
        title: "Gibside visitor guide",
      },
    ],
  );
  assert.match(exported, /Dogs are welcome in the grounds \[1\]\./u);
  assert.match(exported, /Closing is 4pm \[unverified\]\./u);
  assert.match(exported, /### Sources/u);
  assert.match(
    exported,
    /\[1\] Gibside visitor guide — https:\/\/www\.nationaltrust\.org\.uk\/visit\/north-east\/gibside/u,
  );
  assert.match(exported, /> Dogs are welcome in the grounds\./u);
});

test("bare <br> HTML tags become safe line breaks while all other HTML remains literal text", () => {
  for (const tag of ["<br>", "<br/>", "<br />", "<BR/>"]) {
    const nodes = parseInline(`Café pizza.${tag}New Garden Tap`);
    assert.ok(
      nodes.some((n) => n.kind === "break"),
      `Expected ${tag} to produce a break node`,
    );
  }
  for (const unsafe of [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    '<br onclick="alert(1)">',
  ]) {
    const nodes = parseInline(`Before ${unsafe} after`);
    assert.ok(
      nodes.every((n) => n.kind === "text"),
      `Expected unsafe HTML ${unsafe} to remain plain text`,
    );
    assert.ok(
      nodes
        .filter((n) => n.kind === "text")
        .map((n) => n.value)
        .join("")
        .includes(unsafe),
    );
  }
});
