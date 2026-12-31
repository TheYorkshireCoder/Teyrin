import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hostGitMerge } from "../src/main/code-host-workspace.js";
import type {
  CodeSandboxV1,
  SandboxResultV1,
  SandboxRunOptionsV1,
} from "../src/main/code-sandbox.js";
import { codeTools, type CodeGitHubV1 } from "../src/main/code-tools.js";
import {
  CodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import type {
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "../src/main/connector-tools.js";
import { HostGit } from "../src/main/host-git.js";

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "owner@example.com",
      GIT_AUTHOR_NAME: "Owner",
      GIT_COMMITTER_EMAIL: "owner@example.com",
      GIT_COMMITTER_NAME: "Owner",
    },
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
  );
  return result.stdout.trim();
}

function makeGate(
  options: {
    readonly alwaysAllow?: ReadonlySet<string>;
    readonly decision?: "approve" | "decline";
  } = {},
) {
  const requests: ToolWriteRequestV1[] = [];
  const prompted: ToolWriteRequestV1[] = [];
  let decision = options.decision ?? "approve";
  const alwaysAllow = options.alwaysAllow ?? new Set<string>();
  const gate: ToolWriteGateV1 = {
    async run(request, execute) {
      requests.push(request);
      if (!alwaysAllow.has(request.toolName)) {
        prompted.push(request);
        if (decision === "decline") return { status: "declined" };
      }
      try {
        return { status: "done", ...(await execute()) };
      } catch (error) {
        return {
          message: error instanceof Error ? error.message : String(error),
          status: "failed",
        };
      }
    },
  };
  return {
    decline: () => {
      decision = "decline";
    },
    gate,
    prompted,
    requests,
  };
}

function stubSandbox(
  handler: (
    script: string,
    options?: SandboxRunOptionsV1,
  ) => Partial<SandboxResultV1>,
): {
  readonly runs: { readonly input?: string; readonly script: string }[];
  readonly sandbox: CodeSandboxV1;
} {
  const runs: { input?: string; script: string }[] = [];
  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_id, script, options): Promise<SandboxResultV1> {
      runs.push({
        ...(options?.input ? { input: options.input.toString("utf8") } : {}),
        script,
      });
      return {
        exitCode: 0,
        output: "",
        timedOut: false,
        truncated: false,
        ...handler(script, options),
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };
  return { runs, sandbox };
}

test("hostGitMerge and git.merge support no-ff, ff-only, squash, conflict abort, and gate approval + always-allow on a Direct-Folder repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-merge-direct-"));
  const hostGit = new HostGit();
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "core.autocrlf", "false");
    writeFileSync(join(repo, "app.txt"), "base\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "initial");

    // Create a clean feature branch.
    git(repo, "checkout", "-b", "feat/clean");
    writeFileSync(join(repo, "feature.txt"), "hello\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "add feature");

    // Create a squash branch.
    git(repo, "checkout", "main");
    git(repo, "checkout", "-b", "feat/squash");
    writeFileSync(join(repo, "s1.txt"), "1\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "squash 1");
    writeFileSync(join(repo, "s2.txt"), "2\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "squash 2");

    // Create a conflicting branch.
    git(repo, "checkout", "main");
    git(repo, "checkout", "-b", "feat/conflict");
    writeFileSync(join(repo, "app.txt"), "from branch\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "conflict change");

    // Advance main on app.txt so feat/conflict conflicts.
    git(repo, "checkout", "main");
    writeFileSync(join(repo, "app.txt"), "from main\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "main change");

    // Invalid branch name is rejected before running git.
    await assert.rejects(
      hostGitMerge(repo, "../bad", hostGit, [repo]),
      /branch name is invalid/u,
    );

    // 1. Open Direct-Folder workspace and run git.merge via tool gate.
    const { sandbox } = stubSandbox(() => ({}));
    let saved: readonly CodeWorkspaceV1[] = [];
    const workspaces = new CodeWorkspaces(
      sandbox,
      { load: () => saved, save: (next) => (saved = next) },
      hostGit,
    );
    const ws = await workspaces.openFolder(repo, { mode: "direct" });

    // Declined merge does nothing.
    const declinedGate = makeGate({ decision: "decline" });
    const declinedTools = codeTools({
      activeWorkspaceId: ws.id,
      gate: declinedGate.gate,
      maxResultBytes: 16_000,
      workspaces,
    });
    const declinedMerge = declinedTools.find((t) => t.name === "git.merge")!;
    const declinedRes = await declinedMerge.execute(
      { branch: "feat/clean", mode: "no-ff" },
      undefined,
      { toolCallId: "call-decline" },
    );
    assert.equal(declinedRes.status, "error");
    assert.match(declinedRes.content, /declined/u);
    assert.equal(declinedGate.requests.length, 1);
    assert.equal(
      declinedGate.requests[0]?.fields.find((f) => f.label === "Merge")?.value,
      "feat/clean -> main",
    );
    assert.equal(
      declinedGate.requests[0]?.fields.find((f) => f.label === "Mode")?.value,
      "no-ff",
    );

    // Approved merge via always-allow (no prompt) succeeds with no-ff.
    const allowGate = makeGate({ alwaysAllow: new Set(["git.merge"]) });
    const tools = codeTools({
      activeWorkspaceId: ws.id,
      gate: allowGate.gate,
      maxResultBytes: 16_000,
      workspaces,
    });
    const mergeTool = tools.find((t) => t.name === "git.merge")!;
    const okRes = await mergeTool.execute(
      { branch: "feat/clean", mode: "no-ff" },
      undefined,
      { toolCallId: "call-noff" },
    );
    assert.equal(okRes.status, "success", okRes.content);
    assert.equal(allowGate.requests.length, 1);
    assert.equal(allowGate.prompted.length, 0);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "hello\n");

    // Squash merge creates a single commit on main.
    const squashRes = await mergeTool.execute(
      {
        branch: "feat/squash",
        message: "Squash feat/squash",
        mode: "squash",
      },
      undefined,
      { toolCallId: "call-squash" },
    );
    assert.equal(squashRes.status, "success", squashRes.content);
    assert.equal(readFileSync(join(repo, "s1.txt"), "utf8"), "1\n");
    assert.equal(readFileSync(join(repo, "s2.txt"), "utf8"), "2\n");
    assert.match(git(repo, "log", "-1", "--format=%s"), /Squash feat\/squash/u);

    // Conflict lists conflicted files and aborts cleanly so repo stays clean.
    const conflictResult = await workspaces.merge(ws.id, {
      mode: "no-ff",
      source: "feat/conflict",
    });
    assert.equal(conflictResult.merged, false);
    assert.deepEqual(conflictResult.conflictedFiles, ["app.txt"]);
    assert.match(conflictResult.summary, /aborted/u);
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "from main\n");

    // ff-only refuses a diverged branch cleanly.
    const ffRefused = await workspaces.merge(ws.id, {
      mode: "ff-only",
      source: "feat/conflict",
    });
    assert.equal(ffRefused.merged, false);
    assert.match(ffRefused.summary, /fast-forward/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("workspaces.merge supports Sandbox-copy workspaces (clean merge + checkpoint, and conflict abort)", async () => {
  const ws: CodeWorkspaceV1 = {
    baseCommit: "a".repeat(40),
    checkpoints: [],
    createdAt: "2026-11-28T00:00:00.000Z",
    id: "ws_112233445566",
    mode: "sandbox",
    name: "sandbox-repo",
    source: { kind: "clone", url: "https://github.com/owner/demo.git" },
  };
  const beforeSha = "a".repeat(40);
  const afterSha = "b".repeat(40);
  const cpSha = "c".repeat(40);
  let mode: "clean" | "conflict" = "clean";
  const { sandbox } = stubSandbox((script) => {
    if (script.includes("CURRENT:")) {
      return { output: "CURRENT:main\nLOCAL:main\nLOCAL:feat/x\n" };
    }
    if (script.includes("TEYRIN_CONFLICT:")) {
      if (mode === "conflict") {
        return {
          exitCode: 20,
          output: "TEYRIN_CONFLICT:src/a.ts\nTEYRIN_ABORTED\n",
        };
      }
      return {
        exitCode: 0,
        output: `TEYRIN_BEFORE:${beforeSha}\nTEYRIN_HEAD:${afterSha}\n`,
      };
    }
    if (script.includes("teyrin-checkpoint-index")) {
      return {
        exitCode: 0,
        output: `__TEYRIN_CP__:${cpSha}\t${afterSha}\tmain\n`,
      };
    }
    return { exitCode: 0, output: "" };
  });
  let saved: readonly CodeWorkspaceV1[] = [ws];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "pushed",
    },
  );

  const ok = await workspaces.merge(ws.id, {
    mode: "no-ff",
    source: "feat/x",
  });
  assert.equal(ok.merged, true);
  assert.equal(ok.headSha, afterSha);
  assert.equal(workspaces.get(ws.id).checkpoints.length, 1);

  mode = "conflict";
  const conflicted = await workspaces.merge(ws.id, {
    mode: "no-ff",
    source: "feat/x",
  });
  assert.equal(conflicted.merged, false);
  assert.deepEqual(conflicted.conflictedFiles, ["src/a.ts"]);
  assert.match(conflicted.summary, /aborted/u);
});

test("code.export_artifacts copies build output into the granted host folder and blocks traversal, .git, and host symlinks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-artifacts-"));
  try {
    const hostRoot = join(dir, "host-app");
    mkdirSync(hostRoot, { recursive: true });
    const artifactBytes = Buffer.from("installer-binary-payload-12345", "utf8");
    const ws: CodeWorkspaceV1 = {
      baseCommit: "0".repeat(40),
      checkpoints: [],
      createdAt: "2026-11-28T00:00:00.000Z",
      id: "ws_abcdef012345",
      mode: "direct",
      name: "host-app",
      source: { hostPath: hostRoot, kind: "folder", label: "host-app" },
    };

    const { sandbox } = stubSandbox((script, options) => {
      if (script.includes("python3 -c") && options?.input) {
        return {
          exitCode: 0,
          output: JSON.stringify({
            files: [["dist/app-setup.exe", artifactBytes.length]],
          }),
        };
      }
      if (script.includes("base64 -w0")) {
        return {
          exitCode: 0,
          output: artifactBytes.toString("base64"),
        };
      }
      return { exitCode: 0, output: "" };
    });

    let saved: readonly CodeWorkspaceV1[] = [ws];
    const workspaces = new CodeWorkspaces(
      sandbox,
      { load: () => saved, save: (next) => (saved = next) },
      {
        cloneBare: async () => {
          throw new Error("unused");
        },
        pushBundle: async () => "pushed",
      },
    );
    const { gate, requests } = makeGate();
    const tools = codeTools({
      activeWorkspaceId: ws.id,
      gate,
      maxResultBytes: 16_000,
      workspaces,
    });
    const exportTool = tools.find((t) => t.name === "code.export_artifacts")!;
    assert.ok(exportTool);

    // 1. Valid export copies the file into the host folder after approval.
    const ok = await exportTool.execute({ paths: ["dist"] }, undefined, {
      toolCallId: "art-1",
    });
    assert.equal(ok.status, "success", ok.content);
    assert.equal(requests.length, 1);
    assert.equal(
      requests[0]?.fields.find((f) => f.label === "Target Host Folder")?.value,
      hostRoot,
    );
    assert.equal(
      requests[0]?.fields.find((f) => f.label === "Artifact Paths")?.value,
      "dist",
    );
    assert.deepEqual(
      readFileSync(join(hostRoot, "dist", "app-setup.exe")),
      artifactBytes,
    );

    // 2. Traversal, absolute paths, and .git paths are rejected before gate approval.
    for (const bad of [
      "../outside",
      ".git/config",
      "dist/.GIT/hooks",
      "/etc/passwd",
      "C:\\Windows",
    ]) {
      const res = await exportTool.execute({ paths: [bad] }, undefined, {
        toolCallId: `bad-${bad}`,
      });
      assert.equal(res.status, "error", `expected rejection for ${bad}`);
      assert.match(res.content, /not a valid artifact path/u);
    }
    assert.equal(requests.length, 1, "rejected paths must not prompt the gate");

    // 3. Host-side symlink inside the target folder is blocked.
    const outside = join(dir, "outside");
    mkdirSync(outside, { recursive: true });
    let createdSymlink = false;
    try {
      symlinkSync(outside, join(hostRoot, "linked-out"), "junction");
      createdSymlink = true;
    } catch {
      // Some locked-down Windows environments disallow symlinks/junctions.
    }
    if (createdSymlink) {
      const symSandbox = stubSandbox((script) => {
        if (script.includes("python3 -c")) {
          return {
            exitCode: 0,
            output: JSON.stringify({
              files: [["linked-out/escape.bin", 4]],
            }),
          };
        }
        return { exitCode: 0, output: Buffer.from("evil").toString("base64") };
      }).sandbox;
      const symWorkspaces = new CodeWorkspaces(
        symSandbox,
        { load: () => saved, save: (next) => (saved = next) },
        {
          cloneBare: async () => {
            throw new Error("unused");
          },
          pushBundle: async () => "pushed",
        },
      );
      await assert.rejects(
        symWorkspaces.exportArtifacts(ws.id, ["linked-out"]),
        /symlink or junction/u,
      );
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("GitHub shipping tools cover PR checks, PR merge (+ optional deleteBranch), workflow runs, workflow dispatch, and releases with ToolWriteGate", async () => {
  const ws: CodeWorkspaceV1 = {
    baseCommit: "a".repeat(40),
    checkpoints: [],
    createdAt: "2026-11-28T00:00:00.000Z",
    id: "ws_998877665544",
    mode: "sandbox",
    name: "owner/demo",
    source: { kind: "clone", url: "https://github.com/owner/demo.git" },
  };
  const { sandbox } = stubSandbox((script) => {
    if (script.includes("remote get-url")) {
      return { output: "https://github.com/owner/demo.git\n" };
    }
    return { output: "" };
  });
  let saved: readonly CodeWorkspaceV1[] = [ws];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "pushed",
    },
  );

  const calls: { readonly fn: string; readonly input: unknown }[] = [];
  const headSha = "d".repeat(40);
  const github: CodeGitHubV1 = {
    createPullRequest: async () => ({
      number: 1,
      webUrl: "https://github.com/owner/demo/pull/1",
    }),
    createRelease: async (input) => {
      calls.push({ fn: "createRelease", input });
      return {
        id: 101,
        tagName: input.tagName,
        webUrl: `https://github.com/owner/demo/releases/tag/${input.tagName}`,
      };
    },
    getPullRequestChecks: async (input) => {
      calls.push({ fn: "getPullRequestChecks", input });
      return {
        checks: {
          overallStatus: "success",
          runs: [
            {
              conclusion: "success",
              detailsUrl: "https://github.com/owner/demo/runs/1",
              name: "ci/test",
              status: "completed",
            },
          ],
          totalCount: 1,
        },
        pullRequest: {
          baseRef: "main",
          headRef: "feat/ship",
          headSha,
          mergeable: true,
          mergeableState: "clean",
          merged: false,
          number: input.number,
          state: "open",
          title: "Ship autonomous tools",
          webUrl: `https://github.com/owner/demo/pull/${input.number}`,
        },
      };
    },
    listWorkflowRuns: async (input) => {
      calls.push({ fn: "listWorkflowRuns", input });
      return [
        {
          conclusion: "success",
          createdAt: "2026-11-28T07:00:00Z",
          headBranch: input.branch ?? "main",
          headSha,
          id: 500,
          name: "Release",
          status: "completed",
          webUrl: "https://github.com/owner/demo/actions/runs/500",
        },
      ];
    },
    mergePullRequest: async (input) => {
      calls.push({ fn: "mergePullRequest", input });
      return {
        ...(input.deleteBranch ? { branchDeleted: "feat/ship" } : {}),
        merged: true,
        message: "Pull Request successfully merged",
        sha: "e".repeat(40),
      };
    },
    triggerWorkflow: async (input) => {
      calls.push({ fn: "triggerWorkflow", input });
      return {
        ref: input.ref,
        triggered: true,
        webUrl: `https://github.com/owner/demo/actions/workflows/${String(input.workflowId)}`,
        workflowId: input.workflowId,
      };
    },
    withToken: async (op) => op("gho_secret_never_logged"),
  };

  const { gate, requests } = makeGate();
  const tools = codeTools({
    activeWorkspaceId: ws.id,
    gate,
    github,
    maxResultBytes: 16_000,
    workspaces,
  });
  const byName = (name: string) => {
    const found = tools.find((t) => t.name === name);
    assert.ok(found, `missing tool ${name}`);
    return found;
  };

  // 1. Read-only PR checks.
  const checksRes = await byName("github.get_pr_checks").execute(
    { number: 42 },
    undefined,
    { toolCallId: "gh-1" },
  );
  assert.equal(checksRes.status, "success", checksRes.content);
  assert.match(checksRes.content, /#42: Ship autonomous tools/u);
  assert.match(checksRes.content, /CI: success \(1 check\(s\)\)/u);
  assert.equal(requests.length, 0, "read-only check tool must not prompt gate");

  // 2. Approved PR merge with squash + delete_branch.
  const mergeRes = await byName("github.merge_pull_request").execute(
    { delete_branch: true, merge_method: "squash", number: 42 },
    undefined,
    { toolCallId: "gh-2" },
  );
  assert.equal(mergeRes.status, "success", mergeRes.content);
  assert.match(mergeRes.content, /Merged pull request #42/u);
  assert.match(mergeRes.content, /Deleted branch feat\/ship/u);
  assert.equal(requests[0]?.toolName, "github.merge_pull_request");
  assert.equal(
    requests[0]?.fields.find((f) => f.label === "Delete Head Branch")?.value,
    "feat/ship",
  );
  const mergeCall = calls.find((c) => c.fn === "mergePullRequest");
  assert.deepEqual(mergeCall?.input, {
    deleteBranch: true,
    mergeMethod: "squash",
    number: 42,
    repository: "owner/demo",
    sha: headSha,
  });

  // 3. Read-only list workflow runs.
  const runsRes = await byName("github.list_workflow_runs").execute(
    { branch: "main", limit: 5 },
    undefined,
    { toolCallId: "gh-3" },
  );
  assert.equal(runsRes.status, "success", runsRes.content);
  assert.match(runsRes.content, /500\s+Release\s+completed\/success/u);

  // 4. Approved workflow dispatch.
  const triggerRes = await byName("github.trigger_workflow").execute(
    { inputs: { env: "prod" }, ref: "main", workflow: "release.yml" },
    undefined,
    { toolCallId: "gh-4" },
  );
  assert.equal(triggerRes.status, "success", triggerRes.content);
  assert.match(triggerRes.content, /Started workflow release\.yml on main/u);
  assert.equal(requests[1]?.toolName, "github.trigger_workflow");

  // 5. Approved release creation.
  const relRes = await byName("github.create_release").execute(
    {
      body: "Changelog",
      draft: false,
      name: "v2.0.0",
      prerelease: false,
      tag_name: "v2.0.0",
      target: "main",
    },
    undefined,
    { toolCallId: "gh-5" },
  );
  assert.equal(relRes.status, "success", relRes.content);
  assert.match(relRes.content, /Created release v2\.0\.0/u);
  assert.equal(requests[2]?.toolName, "github.create_release");

  // No secret token ever appeared in any tool result.
  for (const text of [
    checksRes.content,
    mergeRes.content,
    runsRes.content,
    triggerRes.content,
    relRes.content,
  ]) {
    assert.ok(!text.includes("gho_secret_never_logged"));
  }
});
