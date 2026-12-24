import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

function pythonCandidates() {
  const configured = process.env.PYTHON;
  return [
    ...(configured ? [[configured, []]] : []),
    ...(process.platform === "win32"
      ? [
          ["python", []],
          ["py", ["-3"]],
        ]
      : [
          ["python3", []],
          ["python", []],
        ]),
  ];
}

test("document worker passes its standard-library adversarial suite", () => {
  for (const [executable, prefix] of pythonCandidates()) {
    const probe = spawnSync(executable, [...prefix, "--version"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (probe.error || probe.status !== 0) continue;
    const result = spawnSync(
      executable,
      [...prefix, "-m", "unittest", "infra/sandbox/document_worker_test.py"],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(
      result.status,
      0,
      `Python document-worker tests failed.\n${result.stdout}\n${result.stderr}`,
    );
    return;
  }
  assert.fail("A Python 3 runtime is required for document-worker validation.");
});
