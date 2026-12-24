import assert from "node:assert/strict";
import test from "node:test";

import {
  decideWorkerTurn,
  workerNextTurnInstruction,
} from "../src/main/orchestrator-worker-turn.js";

const base = { maxTurns: 3, maxReadFilesPerTurn: 6 } as const;

test("a reply with a usable edit is applied on any turn", () => {
  const parsed = { edits: [{ path: "src/a.ts", content: "x" }], summary: "s" };
  for (const turn of [1, 3]) {
    assert.deepEqual(
      decideWorkerTurn({ ...base, parsed, turn, mustEdit: true }),
      { kind: "apply" },
    );
  }
});

test("inspection is answered on earlier turns but not on the last", () => {
  const parsed = { readFiles: ["src/a.ts", ""], runCommand: " git status " };
  assert.deepEqual(
    decideWorkerTurn({ ...base, parsed, turn: 1, mustEdit: true }),
    { kind: "inspect", readFiles: ["src/a.ts"], runCommand: "git status" },
  );
  const last = decideWorkerTurn({ ...base, parsed, turn: 3, mustEdit: true });
  assert.equal(last.kind, "stop");
  assert.match(
    last.kind === "stop" ? (last.reason ?? "") : "",
    /inspect more on its last turn/u,
  );
});

test("unusable replies get the reason and another try when edits are required", () => {
  const cases: [Record<string, unknown> | undefined, RegExp][] = [
    [undefined, /not a valid JSON object/u],
    [{ edits: [{ path: "", content: "x" }] }, /no usable \{ path, content \}/u],
    [{ summary: "Looks done already." }, /returned no edits/u],
  ];
  for (const [parsed, reason] of cases) {
    const decision = decideWorkerTurn({
      ...base,
      parsed,
      turn: 1,
      mustEdit: true,
    });
    assert.equal(decision.kind, "retry");
    assert.match(decision.kind === "retry" ? decision.reason : "", reason);
    const last = decideWorkerTurn({ ...base, parsed, turn: 3, mustEdit: true });
    assert.equal(last.kind, "stop");
    assert.match(last.kind === "stop" ? (last.reason ?? "") : "", reason);
  }
});

test("a read-only step may finish with findings and no edits", () => {
  assert.deepEqual(
    decideWorkerTurn({
      ...base,
      parsed: { summary: "Audit complete: 3 findings." },
      turn: 1,
      mustEdit: false,
    }),
    { kind: "stop" },
  );
  // Request findings without edits when the worker tries to modify a file.
  const unusable = decideWorkerTurn({
    ...base,
    parsed: { edits: [{ content: "x" }] },
    turn: 1,
    mustEdit: false,
  });
  assert.deepEqual(unusable, {
    kind: "retry",
    reason: "this step is read-only; return inspection findings without edits",
  });
  // Invalid JSON still gets one more try.
  assert.equal(
    decideWorkerTurn({ ...base, parsed: undefined, turn: 1, mustEdit: false })
      .kind,
    "retry",
  );
});

test("the turn before the last tells the worker to return edits now", () => {
  assert.match(
    workerNextTurnInstruction({ nextTurn: 3, maxTurns: 3, mustEdit: true }),
    /last turn: return the final JSON object/u,
  );
  assert.match(
    workerNextTurnInstruction({ nextTurn: 2, maxTurns: 3, mustEdit: true }),
    /or another inspection request/u,
  );
  assert.match(
    workerNextTurnInstruction({ nextTurn: 3, maxTurns: 3, mustEdit: false }),
    /empty edits array/u,
  );
  assert.match(
    workerNextTurnInstruction({ nextTurn: 7, maxTurns: 8, mustEdit: true }),
    /one inspection turn remaining/u,
  );
});

test("read-only Orchestrate steps never apply proposed edits", () => {
  const parsed = {
    summary: "Patched the calculation",
    edits: [{ path: "math.mjs", content: "export const result = 42;" }],
  };
  assert.equal(
    decideWorkerTurn({ ...base, parsed, turn: 1, mustEdit: false }).kind,
    "retry",
  );
  const last = decideWorkerTurn({ ...base, parsed, turn: 3, mustEdit: false });
  assert.equal(last.kind, "stop");
  assert.match(last.kind === "stop" ? (last.reason ?? "") : "", /read-only/u);
  assert.match(
    workerNextTurnInstruction({ nextTurn: 3, maxTurns: 3, mustEdit: false }),
    /empty edits array/u,
  );
  assert.match(
    workerNextTurnInstruction({ nextTurn: 7, maxTurns: 8, mustEdit: true }),
    /one inspection turn remaining/u,
  );
});
