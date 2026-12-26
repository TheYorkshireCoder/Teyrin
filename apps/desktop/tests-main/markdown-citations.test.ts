import assert from "node:assert/strict";
import test from "node:test";

import {
  parseInline,
  stripIncompleteTrailingCitation,
} from "../src/renderer/markdown/inline-parser.js";
import { parseMarkdown } from "../src/renderer/markdown/parser.js";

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
