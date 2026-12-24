import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ActionConflictError,
  ActionPolicyError,
  MAX_COMMAND_EXECUTION_RUNTIME_MS,
  TrustedActionRepositoryV1,
} from "@teyrin/actions";
import { LocalStateStore } from "@teyrin/local-state";

import { codeTools } from "../src/main/code-tools.js";
import type {
  CodeWorkspaces,
  CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import { CodingVerificationTracker } from "../src/main/coding-verification.js";
import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import { createHostCommandRunner } from "../src/main/host-command-runner.js";
import { ToolWriteGate } from "../src/main/tool-approval.js";

const scope = {
  tenantId: "tenant_exec",
  userId: "user_exec",
  workspaceId: "workspace_exec",
} as const;
const authority = { deviceId: "device_exec", scope, sessionEpoch: 1 };

function makeRequest(
  toolCallId: string,
  kind: ToolWriteRequestV1["kind"] = "code.host_run",
  toolName = kind,
): ToolWriteRequestV1 {
  return {
    destination: kind === "code.host_run" ? "This computer · synth" : "Service",
    fields: [{ label: "Target", value: "synth" }],
    kind,
    payload:
      kind === "code.host_run"
        ? { command: "node -e 'process.exit(0)'", workspace: "ws_synth_00001" }
        : { subject: "Hi", to: ["user@example.test"] },
    question: "Proceed?",
    scope:
      kind === "code.host_run"
        ? {
            operation: "code.host_run",
            workspaceId: "ws_synth_00001",
            worktreePath: "/tmp/synth",
          }
        : undefined,
    toolCallId,
    toolName,
  } as ToolWriteRequestV1;
}

function makeHarness(
  options: {
    readonly dir?: string;
    readonly initialMs?: number;
    readonly isDenied?: (req: ToolWriteRequestV1) => boolean;
    readonly isGrantRevoked?: (req: ToolWriteRequestV1) => boolean;
  } = {},
) {
  const ownsDir = !options.dir;
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "teyrin-act-out-"));
  let nowMs = options.initialMs ?? Date.parse("2026-12-21T12:00:00.000Z");
  const store = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(7),
        keyId: "key_exec_test",
      }),
    },
    profileId: "exec_outcome_test",
  });
  const clock = () => new Date(nowMs);
  const ledger = new TrustedActionRepositoryV1(store, scope, clock);
  const gate = new ToolWriteGate({
    approve: async () => ({ alwaysAllow: false, approved: true }),
    authority,
    ...(options.isDenied ? { isDenied: options.isDenied } : {}),
    ...(options.isGrantRevoked
      ? { isGrantRevoked: options.isGrantRevoked }
      : {}),
    ledger,
    now: clock,
    preferences: {
      allowAlways: () => undefined,
      isAlwaysAllowed: () => false,
    },
    taskId: "task_exec_outcome",
  });
  return {
    advance: (ms: number) => {
      nowMs += ms;
    },
    close: () => {
      store.close();
      if (ownsDir) rmSync(dir, { force: true, recursive: true });
    },
    dir,
    gate,
    ledger,
    now: clock,
  };
}

test("code.host_run verifies legitimate late completions across 180s..360s without extending approval TTL", async () => {
  const durations = [180_000, 299_999, 300_000, 301_048, 307_301, 360_000];
  for (const durationMs of durations) {
    const h = makeHarness();
    try {
      let callbackCount = 0;
      const outcome = await h.gate.run(
        makeRequest(`call_${durationMs}`),
        async () => {
          callbackCount += 1;
          h.advance(durationMs);
          return { message: `ran-ok-${durationMs}` };
        },
      );
      const row = h.ledger.list()[0];
      assert.equal(callbackCount, 1, `duration=${durationMs}ms callbackCount`);
      assert.deepEqual(outcome, {
        message: `ran-ok-${durationMs}`,
        status: "done",
      });
      assert.equal(row?.status, "verified");
      const lease = h.ledger.getExecutionLease(row!.actionId);
      assert.ok(lease?.executionId.startsWith("exec_"));
      assert.equal(lease?.lateCompletionPolicy, "command_execution_only");
    } finally {
      h.close();
    }
  }
});

test("delayed first start at or after expiry executes zero times and non-coding actions stay TTL-bound", async () => {
  // Delayed first start on code.host_run at exactly 300,000ms executes 0 times.
  {
    const h = makeHarness();
    try {
      const action = h.ledger.approve(
        h.ledger.propose(
          {
            destinationLabel: "This computer · synth",
            idempotencyKey: "delayed_start_1",
            kind: "code.host_run",
            payload: { command: "echo hi", workspace: "ws_1" },
            preview: "echo hi",
            taskId: "task_1",
          },
          authority,
        ).actionId,
        authority,
      );
      h.advance(300_000);
      let callbackCount = 0;
      assert.throws(
        () => h.ledger.beginExecutionWithLease(action.actionId, authority),
        ActionPolicyError,
      );
      assert.equal(callbackCount, 0);
      assert.equal(h.ledger.get(action.actionId).status, "approved");
      callbackCount += 0;
    } finally {
      h.close();
    }
  }

  // Non-coding consequential actions fail closed at >= 300s AND move cleanly to reconciliation_required.
  for (const kind of [
    "google.gmail.send",
    "microsoft.outlook.send",
    "filesystem.delete",
    "code.delete",
    "browser.submit",
  ] as const) {
    const h = makeHarness();
    try {
      let callbackCount = 0;
      const outcome = await h.gate.run(
        makeRequest(`noncoding_${kind}`, kind),
        async () => {
          callbackCount += 1;
          h.advance(301_048);
          return { message: "sent" };
        },
      );
      assert.equal(callbackCount, 1);
      assert.equal(outcome.status, "failed");
      assert.match(
        outcome.status === "failed" ? outcome.message : "",
        /expired/iu,
      );
      const row = h.ledger.list()[0];
      assert.equal(
        row?.status,
        "reconciliation_required",
        `${kind} must not stay orphaned in executing`,
      );
      assert.throws(
        () => h.ledger.beginExecution(row!.actionId, authority),
        ActionConflictError,
      );
    } finally {
      h.close();
    }
  }

  // Callback throwing a secret-bearing error before returning preserves sanitised error even past 300s.
  {
    const h = makeHarness();
    try {
      const outcome = await h.gate.run(
        makeRequest("throw_late_secret"),
        async () => {
          h.advance(307_301);
          throw new Error("Runner failed: Bearer sk-secret-1234567890");
        },
      );
      assert.equal(outcome.status, "failed");
      const msg = outcome.status === "failed" ? outcome.message : "";
      assert.match(msg, /Runner failed:/u);
      assert.doesNotMatch(msg, /sk-secret-1234567890/u);
      assert.equal(h.ledger.list()[0]?.status, "reconciliation_required");
    } finally {
      h.close();
    }
  }
});

test("execution lease rejects runtime overrun, duplicate/conflicting receipts, replay, mismatched payload, changed authority, revocation, abort and restart orphans", async () => {
  // 1. Runtime ceiling exceeded (> 16m) fails closed into reconciliation_required.
  {
    const h = makeHarness();
    try {
      const outcome = await h.gate.run(makeRequest("overrun_1"), async () => {
        h.advance(MAX_COMMAND_EXECUTION_RUNTIME_MS + 1);
        return { message: "too-late" };
      });
      assert.equal(outcome.status, "failed");
      assert.match(
        outcome.status === "failed" ? outcome.message : "",
        /maximum runtime limit/iu,
      );
      assert.equal(h.ledger.list()[0]?.status, "reconciliation_required");
    } finally {
      h.close();
    }
  }

  // 2. Duplicate, conflicting, replayed executionId, mismatched payload/revision/policy, changed authority.
  {
    const h = makeHarness();
    try {
      const a1 = h.ledger.approve(
        h.ledger.propose(
          {
            destinationLabel: "This computer",
            idempotencyKey: "lease_a1",
            kind: "code.host_run",
            payload: { command: "echo 1", workspace: "ws_1" },
            preview: "echo 1",
            taskId: "t1",
          },
          authority,
        ).actionId,
        authority,
      );
      const a2 = h.ledger.approve(
        h.ledger.propose(
          {
            destinationLabel: "This computer",
            idempotencyKey: "lease_a2",
            kind: "code.host_run",
            payload: { command: "echo 2", workspace: "ws_1" },
            preview: "echo 2",
            taskId: "t1",
          },
          authority,
        ).actionId,
        authority,
      );
      const s1 = h.ledger.beginExecutionWithLease(a1.actionId, authority);
      const s2 = h.ledger.beginExecutionWithLease(a2.actionId, authority);
      h.advance(310_000);

      const goodHash = "a".repeat(64);
      const altHash = "b".repeat(64);
      const makeVerification = (actionId: string, hash: string) => ({
        actionId,
        checkedAt: h.now().toISOString(),
        contractVersion: a1.contractVersion,
        result: "verified" as const,
        verificationHash: hash,
        verifierId: "code.host_run",
      });

      // Replayed executionId from a1 onto a2 fails.
      assert.throws(
        () =>
          h.ledger.verify(
            a2.actionId,
            authority,
            makeVerification(a2.actionId, goodHash),
            { executionId: s1.executionId, outcomeKind: "completed" },
          ),
        ActionPolicyError,
      );
      // Mismatched payloadHash fails.
      assert.throws(
        () =>
          h.ledger.verify(
            a1.actionId,
            authority,
            makeVerification(a1.actionId, goodHash),
            {
              executionId: s1.executionId,
              outcomeKind: "completed",
              payloadHash: altHash,
            },
          ),
        ActionPolicyError,
      );
      // Changed authority (sessionEpoch) fails.
      assert.throws(
        () =>
          h.ledger.verify(
            a1.actionId,
            { ...authority, sessionEpoch: 2 },
            makeVerification(a1.actionId, goodHash),
            { executionId: s1.executionId, outcomeKind: "completed" },
          ),
        ActionPolicyError,
      );
      // Valid late receipt verifies a1.
      const verified = h.ledger.verify(
        a1.actionId,
        authority,
        makeVerification(a1.actionId, goodHash),
        {
          executionId: s1.executionId,
          outcomeKind: "completed",
          payloadHash: a1.payloadHash,
          policyDecisionHash: a1.policy.decisionHash,
          revision: a1.revision,
        },
      );
      assert.equal(verified.status, "verified");
      // Duplicate receipt rejected.
      assert.throws(
        () =>
          h.ledger.verify(
            a1.actionId,
            authority,
            makeVerification(a1.actionId, goodHash),
            { executionId: s1.executionId, outcomeKind: "completed" },
          ),
        ActionConflictError,
      );
      // Conflicting receipt rejected.
      assert.throws(
        () =>
          h.ledger.verify(
            a1.actionId,
            authority,
            makeVerification(a1.actionId, altHash),
            { executionId: s1.executionId, outcomeKind: "completed" },
          ),
        /Conflicting execution receipt/u,
      );
      // Reconciliation with wrong executionId rejected on a2.
      assert.throws(
        () =>
          h.ledger.markReconciliationRequired(a2.actionId, authority, {
            executionId: s1.executionId,
            outcomeKind: "unknown",
          }),
        ActionPolicyError,
      );
      assert.equal(s2.action.status, "executing");
    } finally {
      h.close();
    }
  }

  // 3. Grant withdrawal mid-run & Stop abort both move to reconciliation_required.
  {
    let revoked = false;
    const h = makeHarness({ isGrantRevoked: () => revoked });
    try {
      const revOutcome = await h.gate.run(
        makeRequest("revoked_midrun"),
        async () => {
          revoked = true;
          h.advance(305_000);
          return { message: "ran" };
        },
      );
      assert.equal(revOutcome.status, "failed");
      assert.match(
        revOutcome.status === "failed" ? revOutcome.message : "",
        /withdrawn/iu,
      );
      assert.equal(h.ledger.list()[0]?.status, "reconciliation_required");
    } finally {
      h.close();
    }
  }
  {
    const controller = new AbortController();
    const h = makeHarness();
    try {
      const stopOutcome = await h.gate.run(
        makeRequest("aborted_midrun"),
        async () => {
          h.advance(305_000);
          controller.abort();
          return { message: "ran" };
        },
        controller.signal,
      );
      assert.equal(stopOutcome.status, "failed");
      assert.equal(h.ledger.list()[0]?.status, "reconciliation_required");
    } finally {
      h.close();
    }
  }

  // 4. Restart recovery clears orphaned executing rows and forbids second start.
  const sharedDir = mkdtempSync(join(tmpdir(), "teyrin-restart-orphan-"));
  try {
    let actionId = "";
    {
      const h1 = makeHarness({ dir: sharedDir });
      const proposed = h1.ledger.propose(
        {
          destinationLabel: "This computer",
          idempotencyKey: "restart_exec_1",
          kind: "code.host_run",
          payload: { command: "sleep 1", workspace: "ws_1" },
          preview: "sleep 1",
          taskId: "t_restart",
        },
        authority,
      );
      actionId = proposed.actionId;
      h1.ledger.approve(actionId, authority);
      h1.ledger.beginExecutionWithLease(actionId, authority);
      assert.equal(h1.ledger.get(actionId).status, "executing");
      h1.close();
    }
    {
      const h2 = makeHarness({
        dir: sharedDir,
        initialMs: Date.parse("2026-12-21T12:10:00.000Z"),
      });
      const reconciled = h2.ledger.reconcileAbandonedExecutions(authority);
      assert.equal(reconciled.length, 1);
      assert.equal(reconciled[0]?.actionId, actionId);
      assert.equal(h2.ledger.get(actionId).status, "reconciliation_required");
      assert.throws(
        () => h2.ledger.beginExecution(actionId, authority),
        ActionConflictError,
      );
      h2.close();
    }
  } finally {
    rmSync(sharedDir, { force: true, recursive: true });
  }
});

test("real host command adapter preserves stdout, stderr, exit code, timeout and stop across 307s clock advance", async () => {
  const repo = mkdtempSync(join(tmpdir(), "teyrin-real-adapter-"));
  const h = makeHarness();
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@teyrin.local"], {
      cwd: repo,
    });
    execFileSync("git", ["config", "user.name", "Teyrin Test"], { cwd: repo });
    writeFileSync(join(repo, "app.js"), "module.exports = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const runner = createHostCommandRunner({ sigtermGraceMs: 250 });
    const workspace: CodeWorkspaceV1 = {
      createdAt: "2026-12-21T00:00:00.000Z",
      execution: "host",
      hostPath: repo,
      id: "ws-adapter-001",
      kind: "folder",
      label: "adapter",
      mode: "direct",
      name: "adapter",
      source: { hostPath: repo, kind: "folder" },
      status: "ready",
      updatedAt: "2026-12-21T00:00:00.000Z",
    } as unknown as CodeWorkspaceV1;
    let advanceOnRunMs = 307_301;
    const workspaces = {
      executionTarget: () => "host",
      get: () => workspace,
      hostCommandRunner: runner,
      hostReadableRoot: () => repo,
      list: () => [workspace],
      run: async (
        _id: string,
        command: string,
        timeoutMs: number,
        opts?: {
          readonly idleTimeoutMs?: number;
          readonly signal?: AbortSignal;
        },
      ) => {
        const res = await runner.run(repo, command, {
          ...(opts?.idleTimeoutMs !== undefined
            ? { idleTimeoutMs: opts.idleTimeoutMs }
            : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
          timeoutMs,
        });
        h.advance(advanceOnRunMs);
        return res;
      },
      testCommand: async () => undefined,
    } as unknown as CodeWorkspaces;
    const tools = codeTools({
      activeWorkspaceId: workspace.id,
      gate: h.gate,
      maxResultBytes: 16_384,
      restrictToActiveWorkspace: true,
      workspaces,
    } as unknown as Parameters<typeof codeTools>[0]);
    const runTool = tools.find((t) => t.name === "code.run")!;
    const tracker = new CodingVerificationTracker({
      prompt: "Update app.js and run tests.",
      workspaceRoot: repo,
    });
    tracker.recordToolResult({
      argumentsValue: { path: "app.js" },
      status: "success",
      toolName: "code.edit",
    });

    // (a) Late nonzero exit stays failed in tool result AND tracker while ledger records action completion.
    const nodeBin = JSON.stringify(process.execPath);
    const failCmd = `${nodeBin} -e "console.log('OUT_MARKER'); console.error('ERR_MARKER'); process.exit(1)"`;
    const rFail = await runTool.execute(
      { command: failCmd, timeout_seconds: 60 },
      undefined,
      { toolCallId: "real_fail_1" },
    );
    assert.equal(rFail.status, "error");
    assert.match(rFail.content, /Exit code 1/u);
    assert.match(rFail.content, /OUT_MARKER/u);
    assert.match(rFail.content, /ERR_MARKER/u);
    assert.equal(h.ledger.list()[0]?.status, "verified");
    tracker.recordToolResult({
      argumentsValue: { command: "npm test" },
      output: rFail.content,
      status: rFail.status,
      toolName: "code.run",
    });
    assert.equal(tracker.evaluate().hasUnresolvedFailure, true);
    assert.equal(tracker.evaluate().hasPostEditVerification, false);

    // (b) Late timeout preserves timeout classification.
    advanceOnRunMs = 307_301;
    const timeoutCmd = `${nodeBin} -e "setTimeout(() => console.log('never'), 10000)"`;
    const rTimeout = await runTool.execute(
      { command: timeoutCmd, timeout_seconds: 1 },
      undefined,
      { toolCallId: "real_timeout_1" },
    );
    assert.equal(rTimeout.status, "error");
    assert.match(rTimeout.content, /Stopped after producing no output\./u);
    assert.match(rTimeout.content, /produced no output for 1 second/iu);
    assert.equal(h.ledger.list()[0]?.status, "verified");

    // (c) Stop aborts running process tree and moves action to reconciliation_required.
    const stopController = new AbortController();
    setTimeout(() => stopController.abort(), 150);
    const rStop = await runTool.execute(
      { command: timeoutCmd, timeout_seconds: 30 },
      stopController.signal,
      { toolCallId: "real_stop_1" },
    );
    assert.equal(rStop.status, "error");
    assert.equal(h.ledger.list()[0]?.status, "reconciliation_required");
  } finally {
    h.close();
    rmSync(repo, {
      force: true,
      maxRetries: 15,
      recursive: true,
      retryDelay: 100,
    });
  }
});
