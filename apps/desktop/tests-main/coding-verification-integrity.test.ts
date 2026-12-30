import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  classifyCodingScorecardOutcomeV1,
  CodingVerificationTracker,
  computeWorkspaceContentFingerprint,
  createCodingStopHook,
  inspectWorkspaceContentFingerprint,
  listDirtyScreenshotOnlyPaths,
  runAuthorisedMissingVerificationV1,
} from "../src/main/coding-verification.js";
import {
  filterTrustedScopeCommands,
  isTrustedScopeVerifierTokens,
  resolveVerificationScope,
} from "../src/main/verification-scope.js";

test("verification scope allowlist blocks flag=value bypasses and arbitrary run scripts, accepts yarn/npm workspace", () => {
  assert.equal(
    isTrustedScopeVerifierTokens(["node", "--test", "--eval=process.exit(0)"]),
    false,
  );
  assert.equal(
    isTrustedScopeVerifierTokens(["node", "--test", "--import=./evil.mjs"]),
    false,
  );
  assert.equal(
    isTrustedScopeVerifierTokens(["pnpm", "run", "deploy:prod"]),
    false,
  );
  assert.equal(
    isTrustedScopeVerifierTokens(["pnpm", "run", "test:unit"]),
    true,
  );
  assert.equal(
    isTrustedScopeVerifierTokens(["yarn", "workspace", "@app/web", "test"]),
    true,
  );
  assert.equal(
    isTrustedScopeVerifierTokens([
      "npm",
      "--workspace=@app/web",
      "run",
      "lint",
    ]),
    true,
  );
  assert.deepEqual(
    filterTrustedScopeCommands([
      "pnpm run deploy",
      "node --test --eval=bad",
      "yarn workspace @app/web test",
      "npm --workspace=@app/web run typecheck",
    ]),
    ["yarn workspace @app/web test", "npm --workspace=@app/web run typecheck"],
  );
});

test("verification scope treats docs-only step diffs as docs_only_scope without full fallback", () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-docs-scope-"));
  try {
    mkdirSync(join(root, "packages", "core"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "demo-monorepo",
        private: true,
        scripts: { "format:check": "prettier --check .", test: "node --test" },
        workspaces: ["packages/*"],
      }),
    );
    writeFileSync(
      join(root, "packages", "core", "package.json"),
      JSON.stringify({ name: "@demo/core", scripts: { test: "node --test" } }),
    );
    writeFileSync(join(root, "docs", "guide.md"), "# Guide\n");

    const stepRes = resolveVerificationScope({
      changedFiles: ["docs/guide.md", "README.md"],
      milestone: "step",
      repoPath: root,
    });
    assert.equal(stepRes.fallbackTriggered, false);
    assert.deepEqual(stepRes.reasons, ["docs_only_scope"]);
    assert.deepEqual(stepRes.commands, ["corepack pnpm run format:check"]);

    const intRes = resolveVerificationScope({
      changedFiles: ["docs/guide.md"],
      milestone: "integration",
      repoPath: root,
    });
    assert.ok(intRes.reasons.includes("integration_milestone"));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("classifyCodingScorecardOutcomeV1 does not mislabel incomplete/needs_verification without failure as verified_failure", () => {
  const baseEval = {
    ambiguousChecksAtCurrentRevision: [],
    hasPostEditVerification: false,
    hasSuccessfulEdit: true,
    hasUnresolvedFailure: false,
    missingRequiredChecks: ["tests" as const],
  };
  assert.equal(
    classifyCodingScorecardOutcomeV1({
      evaluation: baseEval,
      verificationStatus: "incomplete",
    }),
    "unverified",
  );
  assert.equal(
    classifyCodingScorecardOutcomeV1({
      evaluation: baseEval,
      verificationStatus: "needs_verification",
    }),
    "unverified",
  );
  assert.equal(
    classifyCodingScorecardOutcomeV1({
      evaluation: { ...baseEval, hasUnresolvedFailure: true },
      verificationStatus: "incomplete",
    }),
    "verified_failure",
  );
});

test("CodingVerificationTracker fingerprints workspace changes during recordPostToolUse and resolves multi-ecosystem checks", async () => {
  const repo = mkdtempSync(join(tmpdir(), "teyrin-fp-verify-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "Cargo.toml"), '[package]\nname = "demo"\n');
    const tracker = new CodingVerificationTracker({
      prompt: "Fix lib.rs and run tests.",
      workspaceRoot: repo,
    });
    tracker.recordPostToolUse({
      argumentsValue: { path: "Cargo.toml" },
      classification: "internal",
      conversationId: "conv-test",
      durationMs: 5,
      result: { content: "updated", status: "success" },
      round: 1,
      runId: "run-test",
      status: "success",
      taskId: "task-test",
      toolCallId: "tc-edit",
      toolName: "code.edit",
    });
    assert.ok(
      tracker.state.lastObservedContentFingerprint?.startsWith("sha256:"),
    );

    const ran: string[] = [];
    const res = await runAuthorisedMissingVerificationV1({
      evaluation: tracker.evaluate("Fix lib.rs and run tests."),
      isAuthorisedToRun: true,
      prompt: "Fix lib.rs and run tests.",
      runCheckCommand: async (cmd) => {
        ran.push(cmd);
        return {
          output: "test result: ok. 4 passed; 0 failed; 0 ignored",
          status: "success",
        };
      },
      tracker,
      workspaceRoot: repo,
    });
    assert.deepEqual(ran, ["cargo test"]);
    assert.equal(res.executedChecks[0]?.passed, true);
  } finally {
    rmSync(repo, { force: true, recursive: true });
  }
});

test("verification reducer supports 6 completion states, subshell unwrapping, strict pipefail, multi-suite sums, unknown compound failures, and test-weakening detection", async () => {
  const chatRuntime = await import("@teyrin/chat-runtime");
  const subshell = chatRuntime.classifyShellCommandV1('sh -c "pnpm test"');
  assert.ok(
    subshell.some((a) => a.kind === "verification" && a.check === "tests"),
  );

  // Strict pipefail: un-pipefailed pipe stays ambiguous even with pass counts in output.
  let pipeState = chatRuntime.createCodingVerificationStateV1({
    prompt: "Edit a.ts and run tests.",
  });
  pipeState = chatRuntime.reduceCodingVerificationToolEventV1(pipeState, {
    status: "success",
    toolName: "code.edit",
  });
  pipeState = chatRuntime.reduceCodingVerificationToolEventV1(pipeState, {
    argumentsValue: { command: "pnpm test | tail -n 5" },
    output: "Tests 12 passed",
    status: "success",
    toolName: "code.run",
  });
  const pipeEval = chatRuntime.evaluateCodingVerificationStateV1(pipeState, {
    prompt: "Edit a.ts and run tests.",
  });
  assert.equal(pipeEval.hasPostEditVerification, false);
  assert.ok(pipeEval.ambiguousChecksAtCurrentRevision.length > 0);

  // Multi-suite pass aggregation sums across suites.
  const multiEvidence = chatRuntime.parseVerificationExecutionEvidenceV1({
    output:
      "test result: ok. 5 passed; 0 failed; 1 ignored\ntest result: ok. 7 passed; 0 failed; 2 ignored",
    status: "success",
    toolName: "code.run",
  });
  assert.equal(multiEvidence.passedCount, 12);
  assert.equal(multiEvidence.skippedCount, 3);

  // Unknown compound failure avoids falsely blaming checks[0].
  let failState = chatRuntime.createCodingVerificationStateV1({
    prompt: "Edit a.ts and run typecheck and tests.",
  });
  failState = chatRuntime.reduceCodingVerificationToolEventV1(failState, {
    status: "success",
    toolName: "code.edit",
  });
  failState = chatRuntime.reduceCodingVerificationToolEventV1(failState, {
    argumentsValue: { command: "pnpm typecheck && pnpm test" },
    output: "Process exited unexpectedly with code 1",
    status: "error",
    toolName: "code.run",
  });
  assert.match(
    failState.unresolvedFailures[0]?.reason ?? "",
    /unknown_compound_check/u,
  );

  // Six explicit completion states + domain verification record.
  assert.equal(
    chatRuntime.resolveCodingCompletionStateV1({ stoppedByUser: true }),
    "stopped_by_user",
  );
  assert.equal(
    chatRuntime.resolveCodingCompletionStateV1({ blockedByApproval: true }),
    "blocked_by_approval",
  );
  assert.equal(
    chatRuntime.resolveCodingCompletionStateV1({ blockedByEnvironment: true }),
    "blocked_by_environment",
  );
  const docRecord = chatRuntime.evaluateDomainVerificationV1({
    checks: [{ id: "schema", passed: true }],
    domain: "document",
  });
  assert.equal(docRecord.state, "verified_complete");

  // Suspicious test weakening detector catches skipped/focused/placeholder/deleted assertions.
  const diff = [
    "+++ b/src/calc.test.ts",
    "@@ -1,4 +1,5 @@",
    "-assert.equal(add(1, 2), 3);",
    "-assert.equal(add(2, 2), 4);",
    "+it.skip('broken test', () => {});",
    "+expect(true).toBe(true);",
  ].join("\n");
  const report = chatRuntime.detectSuspiciousTestWeakeningV1(diff);
  assert.equal(report.suspicious, true);
  assert.ok(report.findings.some((f) => f.kind === "skipped_test"));
  assert.ok(report.findings.some((f) => f.kind === "placeholder_assertion"));
  assert.ok(report.findings.some((f) => f.kind === "deleted_assertion"));

  // Real code.replace schema uses `edits: [{ old_string, new_string }]`.
  const tracker = new CodingVerificationTracker({
    prompt: "Fix calc without weakening tests",
  });
  tracker.recordPostToolUse({
    argumentsValue: {
      edits: [
        {
          new_string: "it.skip('bypass', () => {});",
          old_string: "assert.equal(add(1, 2), 3);",
        },
      ],
      path: "src/calc.test.ts",
    },
    callId: "c1",
    conversationId: "conv1",
    result: { content: "ok", truncated: false },
    round: 1,
    runId: "r1",
    status: "success",
    toolName: "code.replace",
  } as never);
  const snap = tracker.snapshot(undefined, { stoppedByUser: false });
  assert.equal(snap.completionState, "unverified_incomplete");
  assert.ok(snap.testWeakeningWarnings.length >= 1);
  assert.ok(snap.testWeakeningWarnings.some((w) => w.kind === "skipped_test"));
  assert.equal(
    tracker.snapshot(undefined, { stoppedByUser: true }).completionState,
    "stopped_by_user",
  );
  assert.equal(
    tracker.snapshot(undefined, { blockedByApproval: true }).completionState,
    "blocked_by_approval",
  );
  assert.equal(
    tracker.snapshot(undefined, { blockedByEnvironment: true }).completionState,
    "blocked_by_environment",
  );
});

test("CodingVerificationTracker invalidates verification if source, config, lockfile, or untracked file changes after green check", () => {
  const repo = mkdtempSync(join(tmpdir(), "teyrin-fp-mutate-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@teyrin.local"], {
      cwd: repo,
    });
    execFileSync("git", ["config", "user.name", "Teyrin Test"], { cwd: repo });
    writeFileSync(join(repo, "src.ts"), "export const v = 1;\n", "utf8");
    writeFileSync(join(repo, "tsconfig.json"), "{}\n", "utf8");
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const editAndVerify = (tracker: CodingVerificationTracker) => {
      tracker.recordPostToolUse({
        argumentsValue: { path: "src.ts" },
        classification: "internal",
        conversationId: "conv-fp",
        durationMs: 2,
        result: { content: "ok", status: "success" },
        round: 1,
        runId: "run-fp",
        status: "success",
        taskId: "task-fp",
        toolCallId: "tc-edit",
        toolName: "code.edit",
      });
      tracker.recordPostToolUse({
        argumentsValue: { command: "pnpm test" },
        classification: "internal",
        conversationId: "conv-fp",
        durationMs: 5,
        result: { content: "Tests 3 passed", status: "success" },
        round: 2,
        runId: "run-fp",
        status: "success",
        taskId: "task-fp",
        toolCallId: "tc-test",
        toolName: "code.run",
      });
    };

    const mutations: readonly {
      readonly file: string;
      readonly body: string;
    }[] = [
      { file: "src.ts", body: "export const v = 2;\n" },
      { file: "tsconfig.json", body: '{"compilerOptions":{"strict":true}}\n' },
      { file: "pnpm-lock.yaml", body: "lockfileVersion: '9.1'\n" },
      { file: "untracked.tmp.ts", body: "export const extra = true;\n" },
    ];

    for (const mut of mutations) {
      const tracker = new CodingVerificationTracker({
        prompt: "Update src.ts and run tests.",
        workspaceRoot: repo,
      });
      const stopHook = createCodingStopHook({
        prompt: "Update src.ts and run tests.",
        tracker,
      });
      editAndVerify(tracker);
      // Clean unchanged workspace allows completion.
      assert.equal(tracker.evaluate().hasPostEditVerification, true);
      assert.equal(
        (
          stopHook({
            runId: "run-fp",
            stopHookContinuations: 0,
          } as never) as { readonly action?: string }
        )?.action,
        "allow",
      );

      // Mutate file out-of-band after passing verification.
      writeFileSync(join(repo, mut.file), mut.body, "utf8");
      const postMutEval = tracker.evaluate();
      assert.equal(
        postMutEval.hasPostEditVerification,
        false,
        `expected mutation of ${mut.file} to invalidate green check`,
      );
      const stopDecision = stopHook({
        runId: "run-fp",
        stopHookContinuations: 2,
      } as never) as {
        readonly action?: string;
        readonly verificationStatus?: string;
      };
      assert.equal(stopDecision?.action, "incomplete");
      assert.equal(stopDecision?.verificationStatus, "needs_verification");

      // Restore repo cleanly for next mutation case.
      if (mut.file === "untracked.tmp.ts") {
        rmSync(join(repo, mut.file), { force: true });
      } else {
        execFileSync("git", ["checkout", "--", mut.file], { cwd: repo });
      }
    }

    // Clean unchanged workspace with zero edits on a coding prompt refuses false done.
    const untouchedTracker = new CodingVerificationTracker({
      prompt: "Fix bug in src.ts and run tests.",
      workspaceRoot: repo,
    });
    const untouchedHook = createCodingStopHook({
      prompt: "Fix bug in src.ts and run tests.",
      tracker: untouchedTracker,
    });
    assert.equal(
      (
        untouchedHook({
          runId: "run-empty",
          stopHookContinuations: 2,
        } as never) as { readonly action?: string }
      )?.action,
      "incomplete",
    );
  } finally {
    rmSync(repo, { force: true, recursive: true });
  }
});

test("CodingVerificationTracker fails closed when workspace fingerprint is unavailable (251 files, byte limit, non-Git, Git error, restart/hydration)", () => {
  for (const n of [3, 250, 251]) {
    const root = mkdtempSync(join(tmpdir(), "teyrin-review-verify-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      const prompt = "Fix value.js and run node --test.";
      const file = join(root, "value.js");
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ type: "commonjs" }),
      );
      writeFileSync(
        join(root, "value.test.js"),
        "require('node:test')('value',()=>require('node:assert/strict').equal(require('./value.js'),1))",
      );
      writeFileSync(file, "module.exports=1");
      for (let i = 3; i < n; i++) {
        writeFileSync(join(root, `file-${i}.txt`), "test");
      }

      const tracker = new CodingVerificationTracker({
        prompt,
        workspaceRoot: root,
      });
      const event = (
        toolName: string,
        argumentsValue: Record<string, string>,
        content: string,
        round: number,
      ) =>
        tracker.recordPostToolUse({
          argumentsValue,
          classification: "internal",
          conversationId: "c",
          durationMs: 5,
          result: { content, status: "success" },
          round,
          runId: "r",
          status: "success",
          taskId: "t",
          toolCallId: `tc${round}`,
          toolName,
        });
      const runTest = () => {
        const childEnv = { ...process.env };
        delete childEnv["NODE_TEST_CONTEXT"];
        return spawnSync(process.execPath, ["--test", "--test-reporter=spec"], {
          cwd: root,
          encoding: "utf8",
          env: childEnv,
        });
      };

      event("code.edit", { path: "value.js" }, "updated", 1);
      const ok = runTest();
      assert.equal(ok.status, 0);
      event("code.test", { command: "node --test" }, ok.stdout, 2);

      const pre = tracker.evaluate(prompt);
      const preFp = Boolean(computeWorkspaceContentFingerprint(root));
      if (n <= 250) {
        assert.equal(preFp, true);
        assert.equal(pre.hasPostEditVerification, true);
        assert.equal(pre.verificationProofStatus, "available");
      } else {
        assert.equal(preFp, false);
        assert.equal(pre.hasPostEditVerification, false);
        assert.equal(pre.verificationProofStatus, "unavailable");
      }

      // Same-size external mutation after passing verification.
      writeFileSync(file, "module.exports=2");
      const post = tracker.evaluate(prompt);
      assert.equal(post.hasPostEditVerification, false);
      assert.equal(
        post.verificationProofStatus,
        n <= 250 ? "changed" : "unavailable",
      );

      const stopHook = createCodingStopHook({ prompt, tracker });
      const decision = stopHook({
        maxStopHookContinuations: 2,
        runId: "r",
        stopHookContinuations: 0,
      } as never) as { readonly action?: string };
      assert.equal(decision?.action, "continue");

      const exhausted = stopHook({
        maxStopHookContinuations: 2,
        runId: "r",
        stopHookContinuations: 2,
      } as never) as {
        readonly action?: string;
        readonly verificationStatus?: string;
      };
      assert.equal(exhausted?.action, "incomplete");
      assert.equal(exhausted?.verificationStatus, "needs_verification");

      // Independent rerun confirms failure cannot coexist with allow.
      const independent = runTest();
      assert.equal(independent.status, 1);
      assert.equal(
        classifyCodingScorecardOutcomeV1({
          evaluation: post,
          verificationStatus: exhausted.verificationStatus,
        }),
        "unverified",
      );

      // Restart / restoreState preserves fail-closed proof semantics.
      const restored = new CodingVerificationTracker({
        prompt,
        workspaceRoot: root,
      });
      restored.restoreState(tracker.state);
      assert.equal(restored.evaluate(prompt).hasPostEditVerification, false);
      assert.equal(
        restored.evaluate(prompt).verificationProofStatus,
        n <= 250 ? "changed" : "unavailable",
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }

  // A folder without Git is proved by its files; going over a limit is not.
  const nonGit = mkdtempSync(join(tmpdir(), "teyrin-nongit-verify-"));
  try {
    writeFileSync(join(nonGit, "index.js"), "module.exports = 1;\n");
    const nonGitInspection = inspectWorkspaceContentFingerprint(nonGit);
    assert.equal(nonGitInspection.status, "available");
    assert.deepEqual([...nonGitInspection.entries.keys()], ["index.js"]);
    // Installed packages are not the owner's work, and links are not followed.
    mkdirSync(join(nonGit, "node_modules"));
    writeFileSync(join(nonGit, "node_modules", "a.js"), "1");
    assert.equal(
      computeWorkspaceContentFingerprint(nonGit),
      nonGitInspection.fingerprint,
    );
    const limited = inspectWorkspaceContentFingerprint(nonGit, { maxFiles: 0 });
    assert.equal(limited.status, "unavailable");
    assert.equal(limited.reason, "file_limit_exceeded");

    const ngTracker = new CodingVerificationTracker({
      prompt: "Fix index.js and run tests.",
      workspaceRoot: nonGit,
    });
    ngTracker.recordPostToolUse({
      argumentsValue: { path: "index.js" },
      classification: "internal",
      conversationId: "c",
      durationMs: 2,
      result: { content: "ok", status: "success" },
      round: 1,
      runId: "r",
      status: "success",
      taskId: "t",
      toolCallId: "tc1",
      toolName: "code.edit",
    });
    ngTracker.recordPostToolUse({
      argumentsValue: { command: "node --test" },
      classification: "internal",
      conversationId: "c",
      durationMs: 2,
      result: { content: "Tests 1 passed", status: "success" },
      round: 2,
      runId: "r",
      status: "success",
      taskId: "t",
      toolCallId: "tc2",
      toolName: "code.run",
    });
    assert.equal(ngTracker.evaluate().hasPostEditVerification, true);
    // Anything changed since the pass still undoes it.
    writeFileSync(join(nonGit, "index.js"), "module.exports = 2;\n");
    assert.equal(ngTracker.evaluate().hasPostEditVerification, false);
    assert.equal(ngTracker.evaluate().verificationProofStatus, "changed");

    // Read-only ask tasks remain allowed without fingerprinting.
    const askTracker = new CodingVerificationTracker({
      prompt: "Explain how index.js works.",
      workspaceRoot: nonGit,
    });
    const askHook = createCodingStopHook({
      chatMode: "ask",
      prompt: "Explain how index.js works.",
      tracker: askTracker,
    });
    assert.equal(
      (
        askHook({
          runId: "r-ask",
          stopHookContinuations: 0,
        } as never) as { readonly action?: string }
      )?.action,
      "allow",
    );

    // Byte limit exceeded is reported explicitly.
    execFileSync("git", ["init", "-q"], { cwd: nonGit });
    writeFileSync(join(nonGit, "blob.bin"), Buffer.alloc(1024, 1));
    const byteInsp = inspectWorkspaceContentFingerprint(nonGit, {
      maxBytes: 100,
    });
    assert.equal(byteInsp.status, "unavailable");
    assert.equal(byteInsp.reason, "byte_limit_exceeded");

    // Staged vs unstaged content mutation invalidates passing check.
    execFileSync("git", ["config", "user.email", "t@example.invalid"], {
      cwd: nonGit,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: nonGit });
    execFileSync("git", ["add", "index.js"], { cwd: nonGit });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: nonGit });
    rmSync(join(nonGit, "blob.bin"));
    const stageTracker = new CodingVerificationTracker({
      prompt: "Update index.js and run tests.",
      workspaceRoot: nonGit,
    });
    stageTracker.recordPostToolUse({
      argumentsValue: { path: "index.js" },
      classification: "internal",
      conversationId: "c",
      durationMs: 2,
      result: { content: "ok", status: "success" },
      round: 1,
      runId: "r",
      status: "success",
      taskId: "t",
      toolCallId: "tc1",
      toolName: "code.edit",
    });
    stageTracker.recordPostToolUse({
      argumentsValue: { command: "node --test" },
      classification: "internal",
      conversationId: "c",
      durationMs: 2,
      result: { content: "Tests 1 passed", status: "success" },
      round: 2,
      runId: "r",
      status: "success",
      taskId: "t",
      toolCallId: "tc2",
      toolName: "code.run",
    });
    assert.equal(stageTracker.evaluate().hasPostEditVerification, true);
    writeFileSync(join(nonGit, "index.js"), "module.exports = 9;\n");
    execFileSync("git", ["add", "index.js"], { cwd: nonGit });
    assert.equal(stageTracker.evaluate().hasPostEditVerification, false);
    assert.equal(stageTracker.evaluate().verificationProofStatus, "changed");

    // Restoring state where edit had a fingerprint but passing verification did NOT
    // must never trust the edit's observed fingerprint as verified proof.
    const unverifiedState = {
      ...stageTracker.state,
      lastObservedContentFingerprint: "sha256:edit-only-fp",
    };
    const withoutVerified = { ...unverifiedState };
    delete withoutVerified.lastVerifiedContentFingerprint;
    const noVerifyFpTracker = new CodingVerificationTracker({
      prompt: "Update index.js and run tests.",
      workspaceRoot: nonGit,
    });
    noVerifyFpTracker.restoreState(withoutVerified);
    assert.equal(noVerifyFpTracker.evaluate().hasPostEditVerification, false);
    assert.equal(
      noVerifyFpTracker.evaluate().verificationProofStatus,
      "unavailable",
    );
  } finally {
    rmSync(nonGit, { force: true, recursive: true });
  }
});

test("listDirtyScreenshotOnlyPaths and stop hook remind once when only regenerated screenshots remain dirty", () => {
  const repo = mkdtempSync(join(tmpdir(), "teyrin-dirty-shots-"));
  try {
    // Non-Git directory safely returns [].
    assert.deepEqual(listDirtyScreenshotOnlyPaths(repo), []);

    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@teyrin.local"], {
      cwd: repo,
    });
    execFileSync("git", ["config", "user.name", "Teyrin Test"], { cwd: repo });
    mkdirSync(join(repo, "apps/desktop/tests/e2e/screenshots"), {
      recursive: true,
    });
    writeFileSync(join(repo, "src.ts"), "export const v = 1;\n", "utf8");
    const shotRel =
      "apps/desktop/tests/e2e/screenshots/p6-04-activities-1366x768.png";
    writeFileSync(join(repo, shotRel), Buffer.from([1, 2, 3, 4]));
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    // Clean repo returns [].
    assert.deepEqual(listDirtyScreenshotOnlyPaths(repo), []);

    // Dirty screenshot only is reported.
    writeFileSync(join(repo, shotRel), Buffer.from([9, 8, 7, 6]));
    assert.deepEqual(listDirtyScreenshotOnlyPaths(repo), [shotRel]);

    // When commit / clean tree is requested and verification passed, stop hook
    // reminds ONCE, then allows on the next stop without marking incomplete.
    const commitTracker = new CodingVerificationTracker({
      prompt: "Fix the bug, run tests, and leave a clean working tree.",
      workspaceRoot: repo,
    });
    commitTracker.recordPostToolUse({
      argumentsValue: { path: "src.ts" },
      classification: "internal",
      conversationId: "c-shot",
      durationMs: 2,
      result: { content: "ok", status: "success" },
      round: 1,
      runId: "r-shot",
      status: "success",
      taskId: "t-shot",
      toolCallId: "tc-edit",
      toolName: "code.edit",
    });
    commitTracker.recordPostToolUse({
      argumentsValue: { command: "pnpm test" },
      classification: "internal",
      conversationId: "c-shot",
      durationMs: 5,
      result: { content: "Tests 3 passed", status: "success" },
      round: 2,
      runId: "r-shot",
      status: "success",
      taskId: "t-shot",
      toolCallId: "tc-test",
      toolName: "code.run",
    });
    const commitHook = createCodingStopHook({
      prompt: "Fix the bug, run tests, and leave a clean working tree.",
      tracker: commitTracker,
    });
    const first = commitHook({
      runId: "r-shot",
      stopHookContinuations: 0,
    } as never) as {
      readonly action?: string;
      readonly reason?: string;
      readonly verificationStatus?: string;
    };
    assert.equal(first.action, "continue");
    assert.equal(first.verificationStatus, undefined);
    assert.match(first.reason ?? "", /p6-04-activities-1366x768\.png/u);

    const second = commitHook({
      runId: "r-shot",
      stopHookContinuations: 1,
    } as never) as { readonly action?: string };
    assert.equal(second.action, "allow");

    // Non-commit prompt allows immediately even with dirty screenshot.
    const plainHook = createCodingStopHook({
      prompt: "Fix the bug and run tests.",
      tracker: commitTracker,
    });
    assert.equal(
      (
        plainHook({
          runId: "r-shot-plain",
          stopHookContinuations: 0,
        } as never) as { readonly action?: string }
      ).action,
      "allow",
    );

    // Mixed dirty code + screenshot returns [] (not screenshot-only).
    writeFileSync(join(repo, "src.ts"), "export const v = 2;\n", "utf8");
    assert.deepEqual(listDirtyScreenshotOnlyPaths(repo), []);
  } finally {
    rmSync(repo, { force: true, recursive: true });
  }
});

test("split-gate external edit invalidates prior pass, forces rerun, catches failure, allows restore/repair, and respects dependency changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-split-gate-regression-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@teyrin.local"], {
      cwd: root,
    });
    execFileSync("git", ["config", "user.name", "Teyrin Test"], { cwd: root });
    const prompt = "Fix value.js, run npm test and npm run lint.";
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "split-regression",
        private: true,
        scripts: { lint: "node --check value.js", test: "node --test" },
      }),
      "utf8",
    );
    writeFileSync(
      join(root, "value.test.js"),
      "require('node:test')('value',()=>require('node:assert/strict').equal(require('./value.js'),1))",
      "utf8",
    );
    writeFileSync(join(root, "value.js"), "module.exports = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

    const { runStructuredVerificationV1 } =
      await import("../src/main/coding-verification.js");
    const runReal = (command: string) => {
      const [file, ...args] = command.split(" ");
      const res = spawnSync(file!, args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...(process.platform === "win32"
            ? {
                ComSpec: process.env["ComSpec"],
                PATHEXT: process.env["PATHEXT"],
                SystemRoot: process.env["SystemRoot"],
                TEMP: tmpdir(),
                TMP: tmpdir(),
              }
            : {}),
          HOME: join(root, ".git", "home"),
          PATH: process.env["PATH"],
          TMPDIR: tmpdir(),
          npm_config_cache: join(root, ".git", "npm"),
          npm_config_offline: "true",
        },
        shell: process.platform === "win32",
      });
      return {
        exitCode: res.status ?? 1,
        output: `${res.stdout ?? ""}${res.stderr ?? ""}`,
        timedOut: false,
      };
    };

    const tracker = new CodingVerificationTracker({
      prompt,
      workspaceRoot: root,
    });
    tracker.recordPostToolUse({
      argumentsValue: { path: "value.js" },
      classification: "internal",
      conversationId: "c-split",
      durationMs: 1,
      result: { content: "updated", status: "success" },
      round: 1,
      runId: "r-split",
      status: "success",
      taskId: "t-split",
      toolCallId: "tc-edit",
      toolName: "code.edit",
    });

    const executed: string[] = [];
    const runGate = (gate: "unit" | "lint") =>
      runStructuredVerificationV1({
        executeCommand: async ({ command }) => {
          executed.push(command);
          return runReal(command);
        },
        gate,
        mode: "gate",
        prompt,
        tracker,
        workspaceRoot: root,
      });

    // 1. Unit passes on good code.
    const u1 = await runGate("unit");
    assert.equal(u1.events[0]?.status, "passed");

    // 2. Unchanged control reuses unit cleanly.
    const uReuse = await runGate("unit");
    assert.equal(
      uReuse.events[0]?.reason,
      "already_passed_at_current_revision",
    );
    assert.deepEqual(executed, ["npm test"]);

    // 3. External file edit breaks value.js between unit and lint.
    writeFileSync(join(root, "value.js"), "module.exports = 2;\n", "utf8");
    const l1 = await runGate("lint");
    assert.equal(l1.events[0]?.status, "passed");
    assert.equal(tracker.evaluate(prompt).hasPostEditVerification, false);
    assert.notEqual(
      tracker.snapshot(prompt).completionState,
      "verified_complete",
    );

    // 4. Duplicate/delayed callback with old unit event must NOT recreate proof.
    tracker.recordPostToolUse({
      argumentsValue: { gate: "unit", mode: "gate" },
      classification: "internal",
      conversationId: "c-split",
      durationMs: 1,
      result: {
        content: "stale duplicate",
        status: "success",
        verificationEvents: u1.events,
      },
      round: 2,
      runId: "r-split",
      status: "success",
      taskId: "t-split",
      toolCallId: "tc-dup",
      toolName: "code.verify",
    });
    assert.equal(tracker.evaluate(prompt).hasPostEditVerification, false);

    // 5. Re-running unit MUST NOT skip; it actually reruns and fails!
    const uAfterEdit = await runGate("unit");
    assert.equal(uAfterEdit.events[0]?.status, "failed");
    assert.equal(uAfterEdit.events[0]?.exitCode, 1);
    assert.equal(
      tracker.snapshot(prompt).completionState,
      "failed_verification",
    );
    const stopHook = createCodingStopHook({ prompt, tracker });
    assert.equal(
      (
        stopHook({ runId: "r-split", stopHookContinuations: 0 } as never) as {
          action?: string;
        }
      ).action,
      "continue",
    );

    // 6. Focused pass after full failure does NOT clear required full check.
    tracker.recordToolResult({
      status: "success",
      structuredEvents: [
        {
          check: "tests",
          command: "npm test -- value.test.js",
          elapsedMs: 10,
          executionId: "ver_focused",
          exitCode: 0,
          fingerprintAfter: uAfterEdit.events[0]?.fingerprintAfter,
          fingerprintBefore: uAfterEdit.events[0]?.fingerprintAfter,
          fingerprintStatus: "available",
          gate: "unit",
          scope: { kind: "targeted", target: "value.test.js" },
          status: "passed",
        },
      ],
      toolName: "code.verify",
    });
    assert.equal(tracker.evaluate(prompt).hasPostEditVerification, false);

    // 7. Repair restores value.js -> full unit + lint verify cleanly!
    writeFileSync(join(root, "value.js"), "module.exports = 1;\n", "utf8");
    const repairUnit = await runGate("unit");
    const repairLint = await runGate("lint");
    assert.equal(repairUnit.events[0]?.status, "passed");
    assert.equal(repairLint.events[0]?.status, "passed");
    assert.equal(tracker.snapshot(prompt).completionState, "verified_complete");
    assert.equal(
      (
        stopHook({ runId: "r-split", stopHookContinuations: 0 } as never) as {
          action?: string;
        }
      ).action,
      "allow",
    );

    // 8. Restoring a tampered state with mixed per-pass fingerprints fails closed.
    const validState = tracker.snapshot(prompt).reducerState;
    const tampered = {
      ...validState,
      passesAtCurrentRevision: validState.passesAtCurrentRevision.map(
        (p, idx) =>
          idx === 0 ? { ...p, contentFingerprint: "sha256:tampered" } : p,
      ),
    };
    const restored = new CodingVerificationTracker({
      prompt,
      workspaceRoot: root,
    });
    restored.restoreState(tampered);
    assert.equal(restored.evaluate(prompt).hasPostEditVerification, false);
    assert.notEqual(
      restored.snapshot(prompt).completionState,
      "verified_complete",
    );

    // 9. Out-of-band dependency marker change invalidates prior verified pass.
    mkdirSync(join(root, "node_modules"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".modules.yaml"), "v1\n", "utf8");
    assert.equal(tracker.evaluate(prompt).hasPostEditVerification, false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("stop hook emits one bounded reminder when UI control is requested and only backend files changed", () => {
  const uiPrompt =
    "Add a scheduling option in the desktop dialog UI and wire it up.";
  const tracker = new CodingVerificationTracker({ prompt: uiPrompt });
  const stopHook = createCodingStopHook({ prompt: uiPrompt, tracker });
  tracker.recordPostToolUse({
    argumentsValue: { path: "packages/scheduler/src/options.ts" },
    classification: "internal",
    conversationId: "conv-ui-check",
    durationMs: 10,
    result: {
      classification: "internal",
      content: "updated",
      status: "success",
    },
    round: 1,
    runId: "r-ui-check",
    status: "success",
    taskId: "t-ui-check",
    toolCallId: "tc-1",
    toolName: "code.replace",
  });
  tracker.recordPostToolUse({
    argumentsValue: { command: "pnpm test" },
    classification: "internal",
    conversationId: "conv-ui-check",
    durationMs: 10,
    result: {
      classification: "internal",
      content: "Exit code 0.\n1 pass, 0 fail",
      status: "success",
    },
    round: 2,
    runId: "r-ui-check",
    status: "success",
    taskId: "t-ui-check",
    toolCallId: "tc-2",
    toolName: "code.run",
  });
  const first = stopHook({
    runId: "r-ui-check",
    stopHookContinuations: 0,
  } as never) as { action?: string; reason?: string };
  assert.equal(first.action, "continue");
  assert.match(first.reason ?? "", /non-UI files/iu);

  const second = stopHook({
    runId: "r-ui-check",
    stopHookContinuations: 1,
  } as never) as { action?: string };
  assert.equal(second.action, "allow");

  // Pure backend prompt allows immediately with zero extra continuation.
  const backendPrompt = "Refactor scheduler date parsing helper and run tests.";
  const backendTracker = new CodingVerificationTracker({
    prompt: backendPrompt,
  });
  const backendHook = createCodingStopHook({
    prompt: backendPrompt,
    tracker: backendTracker,
  });
  backendTracker.recordPostToolUse({
    argumentsValue: { path: "packages/scheduler/src/dates.ts" },
    classification: "internal",
    conversationId: "conv-be-check",
    durationMs: 10,
    result: {
      classification: "internal",
      content: "updated",
      status: "success",
    },
    round: 1,
    runId: "r-be-check",
    status: "success",
    taskId: "t-be-check",
    toolCallId: "tc-b1",
    toolName: "code.replace",
  });
  backendTracker.recordPostToolUse({
    argumentsValue: { command: "pnpm test" },
    classification: "internal",
    conversationId: "conv-be-check",
    durationMs: 10,
    result: {
      classification: "internal",
      content: "Exit code 0.\n1 pass, 0 fail",
      status: "success",
    },
    round: 2,
    runId: "r-be-check",
    status: "success",
    taskId: "t-be-check",
    toolCallId: "tc-b2",
    toolName: "code.run",
  });
  assert.equal(
    (
      backendHook({
        runId: "r-be-check",
        stopHookContinuations: 0,
      } as never) as { action?: string }
    ).action,
    "allow",
  );
});
