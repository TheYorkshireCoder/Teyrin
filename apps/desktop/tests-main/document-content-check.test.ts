import assert from "node:assert/strict";
import test from "node:test";

import {
  hasTypedDrawing,
  refuseTypedDrawings,
} from "../src/main/document-content-check.js";

test("a drawing typed in characters is refused wherever it sits", () => {
  const plan =
    "+------------------+\n| DESK | WINDOW |\n+------------------+\n| DOOR |";
  assert.throws(
    () => refuseTypedDrawings([{ text: plan, type: "quote" }]),
    /schematic for a floor plan/u,
  );
  assert.ok(hasTypedDrawing([{ items: plan.split("\n"), type: "bullets" }]));
  assert.ok(hasTypedDrawing({ body: "┌────────┐\n│ Desk │\n└────────┘" }));
});

test("ordinary documents are left alone", () => {
  assert.doesNotThrow(() =>
    refuseTypedDrawings(
      undefined,
      [
        { text: "Sign here: ______________", type: "paragraph" },
        { text: "Terms\n--------------\nPay in 30 days", type: "paragraph" },
        { text: "| Item | Cost |\n| --- | --- |\n| Sand | £45 |" },
        { text: "Call +44 191 000 0000 or +44 113 000 0000" },
        { columns: ["A", "B"], rows: [["+5", "-3"]], type: "table" },
      ],
      { text: "One stray +----------+ in a sentence" },
    ),
  );
});
