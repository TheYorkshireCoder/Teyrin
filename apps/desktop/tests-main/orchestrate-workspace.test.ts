import assert from "node:assert/strict";
import test from "node:test";

import {
  disposableWorkspaceProblem,
  requestsDisposableWorkspace,
} from "../src/main/orchestrate-workspace.js";

test("a request for a disposable workspace is recognised", () => {
  assert.equal(
    requestsDisposableWorkspace(
      "In a disposable repo, audit the README then fix one typo",
    ),
    true,
  );
  assert.equal(
    requestsDisposableWorkspace("Use a scratch workspace for this"),
    true,
  );
  assert.equal(requestsDisposableWorkspace("Add a test for the parser"), false);
});

test("Orchestrate will not plan against a real repository when a disposable one was asked for", () => {
  const problem = disposableWorkspaceProblem({
    prompt: "Use a disposable repo: audit it, then change one file",
    temporaryRoots: ["/tmp"],
    workspaceName: "Teyrin",
    workspaceRoot: "/Users/owner/Developer/Teyrin",
  });
  assert.match(problem ?? "", /folder open in Code is "Teyrin"/u);
  assert.match(problem ?? "", /no worktree was made/u);
  // A temporary folder, or one named like a throwaway, is fine.
  assert.equal(
    disposableWorkspaceProblem({
      prompt: "Use a disposable repo",
      temporaryRoots: ["/tmp"],
      workspaceName: "repo",
      workspaceRoot: "/tmp/teyrin-run/repo",
    }),
    undefined,
  );
  assert.equal(
    disposableWorkspaceProblem({
      prompt: "Use a disposable repo",
      temporaryRoots: ["/tmp"],
      workspaceName: "orchestrate-scratch",
      workspaceRoot: "/Users/owner/code/orchestrate-scratch",
    }),
    undefined,
  );
  // Without the request, nothing is checked.
  assert.equal(
    disposableWorkspaceProblem({
      prompt: "Fix the typo in the README",
      temporaryRoots: ["/tmp"],
      workspaceName: "Teyrin",
      workspaceRoot: "/Users/owner/Developer/Teyrin",
    }),
    undefined,
  );
});
