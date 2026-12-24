import assert from "node:assert/strict";
import test from "node:test";

import { GitHubTransportV2 } from "./transport-v2.js";

/**
 * A fetch stub matched by URL pattern, not queue order.
 *
 * Octokit controls its own request sequencing (pagination, retry, throttling)
 * so a strict queue would couple this test to Octokit's internal call order
 * rather than to what GitHubTransportV2 is actually asked to prove: the right
 * request went out and the response was projected correctly.
 */
function routedFetch(
  routes: readonly {
    readonly match: RegExp;
    readonly respond: (url: string) => Response;
  }[],
  calls?: string[],
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls?.push(url);
    const route = routes.find((candidate) => candidate.match.test(url));
    if (!route) throw new Error(`Unrouted request: ${url}`);
    const response = route.respond(url);
    // A bare `new Response(...)` always has `url: ""` - only a real fetch
    // implementation populates it from the request. Octokit's pagination
    // plugin resolves the next-page Link header against `response.url`, so
    // without this every paginated call fails inside Octokit's own internals
    // with `TypeError: Invalid URL, input: ''` regardless of what this stub
    // returns.
    Object.defineProperty(response, "url", { value: url });
    return response;
  }) as typeof fetch;
}

function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
    status: 200,
  });
}

function repositoryFixture(overrides: Record<string, unknown> = {}) {
  return {
    default_branch: "main",
    full_name: "TheYorkshireCoder/Teyrin",
    html_url: "https://github.com/TheYorkshireCoder/Teyrin",
    id: 987,
    name: "Teyrin",
    owner: { login: "TheYorkshireCoder" },
    private: true,
    ...overrides,
  };
}

test("the authenticated user is projected to a plain login", async () => {
  const transport = new GitHubTransportV2({
    accessToken: "token",
    fetch: routedFetch([
      {
        match: /\/user$/u,
        respond: () => json({ login: "TheYorkshireCoder" }),
      },
    ]),
    userAgent: "Teyrin-Test",
  });
  const user = await transport.user();
  assert.deepEqual(user, { login: "TheYorkshireCoder" });
});

test("installation ids are read and requested with a bounded page size", async () => {
  // Multi-page traversal itself is Octokit's own, separately-tested
  // pagination plugin; what this proves is that the transport asks for a
  // bounded page and projects exactly the ids from the response.
  const calls: string[] = [];
  const transport = new GitHubTransportV2({
    accessToken: "token",
    fetch: routedFetch(
      [
        {
          match: /\/user\/installations/u,
          respond: () =>
            json({ installations: [{ id: 1 }, { id: 2 }], total_count: 2 }),
        },
      ],
      calls,
    ),
    userAgent: "Teyrin-Test",
  });
  const ids = await transport.listInstallationIds();
  assert.deepEqual([...ids], [1, 2]);
  assert.ok(calls[0]?.includes("per_page=100"));
});

test("a repository is projected without leaking provider-shaped fields", async () => {
  const transport = new GitHubTransportV2({
    accessToken: "token",
    fetch: routedFetch([
      {
        match: /\/repos\/TheYorkshireCoder\/Teyrin$/u,
        respond: () => json(repositoryFixture()),
      },
    ]),
    userAgent: "Teyrin-Test",
  });
  const repository = await transport.getRepository(
    "TheYorkshireCoder",
    "Teyrin",
  );
  assert.deepEqual(repository, {
    defaultBranch: "main",
    fullName: "TheYorkshireCoder/Teyrin",
    isPrivate: true,
    name: "Teyrin",
    ownerLogin: "TheYorkshireCoder",
    providerRepositoryId: 987,
    webUrl: "https://github.com/TheYorkshireCoder/Teyrin",
  });
  // The projection is a fixed shape; nothing beyond it survives Octokit's
  // response object.
  assert.deepEqual(Object.keys(repository).sort(), [
    "defaultBranch",
    "fullName",
    "isPrivate",
    "name",
    "ownerLogin",
    "providerRepositoryId",
    "webUrl",
  ]);
});

test("a ref resolves to the exact commit sha, nothing else", async () => {
  const sha = "1".repeat(40);
  const transport = new GitHubTransportV2({
    accessToken: "token",
    fetch: routedFetch([
      {
        match: /\/repos\/TheYorkshireCoder\/Teyrin\/commits\/main$/u,
        respond: () => json({ sha, commit: { message: "irrelevant" } }),
      },
    ]),
    userAgent: "Teyrin-Test",
  });
  const resolved = await transport.resolveRef(
    "TheYorkshireCoder",
    "Teyrin",
    "main",
  );
  assert.deepEqual(resolved, { sha });
});

test("an archive downloads as a buffer", async () => {
  const sha = "2".repeat(40);
  const bytes = Buffer.from("not a real tarball, just bytes");
  const transport = new GitHubTransportV2({
    accessToken: "token",
    fetch: routedFetch([
      {
        match: /\/tarball\//u,
        respond: () =>
          new Response(bytes, {
            headers: { "content-type": "application/x-gzip" },
            status: 200,
          }),
      },
    ]),
    userAgent: "Teyrin-Test",
  });
  const archive = await transport.downloadArchive(
    "TheYorkshireCoder",
    "Teyrin",
    sha,
  );
  assert.ok(Buffer.isBuffer(archive));
  assert.deepEqual(archive, bytes);
});

test("an archive is rejected while streaming beyond its compressed-byte limit", async () => {
  const sha = "3".repeat(40);
  const transport = new GitHubTransportV2({
    accessToken: "token",
    fetch: routedFetch([
      {
        match: /\/tarball\//u,
        respond: () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(6));
                controller.enqueue(new Uint8Array(6));
                controller.close();
              },
            }),
          ),
      },
    ]),
    maxResponseBytes: 10,
    userAgent: "Teyrin-Test",
  });

  await assert.rejects(
    transport.downloadArchive("TheYorkshireCoder", "Teyrin", sha),
    /exceeded its bounded size/,
  );
});

test("an archive request that stalls is aborted at its approved timeout", async () => {
  const sha = "4".repeat(40);
  const stalledFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    })) as typeof fetch;
  const transport = new GitHubTransportV2({
    accessToken: "token",
    fetch: stalledFetch,
    requestTimeoutMs: 5,
    userAgent: "Teyrin-Test",
  });

  await assert.rejects(
    transport.downloadArchive("TheYorkshireCoder", "Teyrin", sha),
    /exceeded its timeout/,
  );
});

test("a persistent secondary rate limit fails the call rather than retrying forever", async () => {
  const calls: string[] = [];
  const transport = new GitHubTransportV2({
    accessToken: "token",
    fetch: routedFetch(
      [
        {
          match: /\/user$/u,
          respond: () =>
            new Response(
              JSON.stringify({
                message: "You have exceeded a secondary rate limit.",
              }),
              {
                headers: {
                  "content-type": "application/json",
                  "retry-after": "1",
                },
                status: 403,
              },
            ),
        },
      ],
      calls,
    ),
    userAgent: "Teyrin-Test",
  });
  await assert.rejects(transport.user());
  // Retried, but bounded: not once, and not indefinitely.
  assert.ok(calls.length > 1, "must retry at least once");
  assert.ok(
    calls.length <= 5,
    `must stop retrying eventually, got ${calls.length}`,
  );
});

/** Records method, url and JSON body, and answers by "METHOD path-regex". */
function recordingFetch(
  routes: readonly {
    readonly match: RegExp;
    readonly method?: string;
    readonly respond: () => Response;
  }[],
  calls: { method: string; url: string; body?: unknown }[],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({
      method,
      url,
      ...(typeof init?.body === "string"
        ? { body: JSON.parse(init.body) }
        : {}),
    });
    const route = routes.find(
      (candidate) =>
        candidate.match.test(url) && (candidate.method ?? method) === method,
    );
    if (!route) throw new Error(`Unrouted request: ${method} ${url}`);
    const response = route.respond();
    Object.defineProperty(response, "url", { value: url });
    return response;
  }) as typeof fetch;
}

function status(code: number, message = "nope"): Response {
  return new Response(JSON.stringify({ message }), {
    headers: { "content-type": "application/json" },
    status: code,
  });
}

function newTransport(fetchImpl: typeof fetch): GitHubTransportV2 {
  return new GitHubTransportV2({
    accessToken: "token",
    fetch: fetchImpl,
    userAgent: "Teyrin-Test",
  });
}

test("a pull request is projected to mergeability and its exact head commit", async () => {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const transport = newTransport(
    recordingFetch(
      [
        {
          match: /\/repos\/o\/r\/pulls\/7$/u,
          respond: () =>
            json({
              base: { ref: "main" },
              head: {
                ref: "feature/x",
                repo: { full_name: "o/r" },
                sha: "a".repeat(40),
              },
              html_url: "https://github.com/o/r/pull/7",
              mergeable: true,
              mergeable_state: "clean",
              merged: false,
              number: 7,
              state: "open",
              title: "Add x",
            }),
        },
      ],
      calls,
    ),
  );
  assert.deepEqual(await transport.getPullRequest("o", "r", 7), {
    baseRef: "main",
    headRef: "feature/x",
    headRepository: "o/r",
    headSha: "a".repeat(40),
    mergeable: true,
    mergeableState: "clean",
    merged: false,
    number: 7,
    state: "open",
    title: "Add x",
    webUrl: "https://github.com/o/r/pull/7",
  });
  await assert.rejects(
    transport.getPullRequest("o", "r", 0),
    /positive integer/u,
  );
});

test("check runs roll up to failure, pending, success or neutral", async () => {
  const roll = async (check_runs: unknown[]) => {
    const transport = newTransport(
      recordingFetch(
        [
          {
            match: /\/commits\/main\/check-runs/u,
            respond: () => json({ check_runs, total_count: check_runs.length }),
          },
          {
            match: /\/commits\/main\/status/u,
            respond: () =>
              json({ state: "pending", statuses: [], total_count: 0 }),
          },
        ],
        [],
      ),
    );
    return transport.listCheckRuns("o", "r", "main");
  };
  const run = (name: string, status: string, conclusion: string | null) => ({
    conclusion,
    details_url: `https://ci/${name}`,
    html_url: `https://gh/${name}`,
    name,
    status,
  });
  const failed = await roll([
    run("a", "completed", "success"),
    run("b", "completed", "failure"),
  ]);
  assert.equal(failed.overallStatus, "failure");
  assert.equal(failed.totalCount, 2);
  assert.deepEqual(failed.runs[1], {
    conclusion: "failure",
    detailsUrl: "https://ci/b",
    name: "b",
    status: "completed",
  });
  assert.equal(
    (
      await roll([
        run("a", "completed", "success"),
        run("b", "in_progress", null),
      ])
    ).overallStatus,
    "pending",
  );
  assert.equal(
    (await roll([run("a", "completed", "success")])).overallStatus,
    "success",
  );
  assert.equal(
    (await roll([run("a", "completed", "skipped")])).overallStatus,
    "neutral",
  );
  assert.equal((await roll([])).overallStatus, "neutral");
});

test("check runs fall back to the combined commit status when the Checks API is not granted", async () => {
  const transport = newTransport(
    recordingFetch(
      [
        {
          match: /\/commits\/main\/check-runs/u,
          respond: () => status(403, "Resource not accessible"),
        },
        {
          match: /\/commits\/main\/status/u,
          respond: () =>
            json({
              state: "success",
              statuses: [
                {
                  context: "ci/jenkins",
                  state: "success",
                  target_url: "https://jenkins/1",
                },
                { context: "ci/lint", state: "pending", target_url: null },
              ],
              total_count: 2,
            }),
        },
      ],
      [],
    ),
  );
  const checks = await transport.listCheckRuns("o", "r", "main");
  assert.equal(checks.totalCount, 2);
  assert.equal(checks.overallStatus, "pending");
  assert.deepEqual(checks.runs[0], {
    conclusion: "success",
    detailsUrl: "https://jenkins/1",
    name: "ci/jenkins",
    status: "completed",
  });
  assert.equal(checks.runs[1]?.status, "in_progress");
});

test("check runs surface the fallback failure when neither API is readable, but other errors at once", async () => {
  const neither = newTransport(
    recordingFetch(
      [
        { match: /check-runs/u, respond: () => status(404) },
        { match: /\/status/u, respond: () => status(404) },
      ],
      [],
    ),
  );
  await assert.rejects(neither.listCheckRuns("o", "r", "main"));
  const calls: { method: string; url: string }[] = [];
  const broken = newTransport(
    recordingFetch(
      [{ match: /check-runs/u, respond: () => status(422) }],
      calls,
    ),
  );
  await assert.rejects(broken.listCheckRuns("o", "r", "main"));
  assert.ok(!calls.some((call) => /\/status/u.test(call.url)));
});

test("a pull request merge sends the method, message and expected head sha", async () => {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const transport = newTransport(
    recordingFetch(
      [
        {
          match: /\/repos\/o\/r\/pulls\/7\/merge$/u,
          method: "PUT",
          respond: () =>
            json({
              merged: true,
              message: "Pull Request successfully merged",
              sha: "b".repeat(40),
            }),
        },
      ],
      calls,
    ),
  );
  const result = await transport.mergePullRequest("o", "r", {
    commitMessage: "body",
    commitTitle: "title",
    mergeMethod: "squash",
    pullNumber: 7,
    sha: "a".repeat(40),
  });
  assert.deepEqual(result, {
    merged: true,
    message: "Pull Request successfully merged",
    sha: "b".repeat(40),
  });
  assert.deepEqual(calls[0]?.body, {
    commit_message: "body",
    commit_title: "title",
    merge_method: "squash",
    sha: "a".repeat(40),
  });
  await assert.rejects(
    transport.mergePullRequest("o", "r", {
      mergeMethod: "fast" as "merge",
      pullNumber: 7,
    }),
    /Merge method/u,
  );
  await assert.rejects(
    transport.mergePullRequest("o", "r", { pullNumber: 7, sha: "not a sha" }),
    /valid SHA/u,
  );
});

test("a refused merge surfaces GitHub's status instead of pretending it merged", async () => {
  const transport = newTransport(
    recordingFetch(
      [
        {
          match: /\/pulls\/7\/merge$/u,
          method: "PUT",
          respond: () => status(409, "Head branch was modified"),
        },
      ],
      [],
    ),
  );
  await assert.rejects(
    transport.mergePullRequest("o", "r", { pullNumber: 7 }),
    (error: { status?: number }) => error.status === 409,
  );
});

test("deleting a branch only ever targets refs/heads and rejects unsafe names", async () => {
  const calls: { method: string; url: string }[] = [];
  const transport = newTransport(
    recordingFetch(
      [
        {
          match: /\/git\/refs\/heads(?:\/|%2F)feature(?:\/|%2F)x$/u,
          method: "DELETE",
          respond: () => new Response(null, { status: 204 }),
        },
      ],
      calls,
    ),
  );
  assert.deepEqual(await transport.deleteBranch("o", "r", "feature/x"), {
    branch: "feature/x",
    deleted: true,
  });
  assert.equal(calls[0]?.method, "DELETE");
  for (const bad of [
    "",
    " ",
    "..",
    "a..b",
    "-x",
    "a b",
    "x/",
    "x.lock",
    "a~b",
    "a\\b",
  ]) {
    await assert.rejects(
      transport.deleteBranch("o", "r", bad),
      /invalid/u,
      JSON.stringify(bad),
    );
  }
  assert.equal(calls.length, 1);
});

test("workflow runs are projected, bounded and filtered by branch", async () => {
  const calls: { method: string; url: string }[] = [];
  const transport = newTransport(
    recordingFetch(
      [
        {
          match: /\/actions\/runs\?/u,
          respond: () =>
            json({
              total_count: 1,
              workflow_runs: [
                {
                  conclusion: "success",
                  created_at: "2026-11-28T00:00:00Z",
                  head_branch: "main",
                  head_sha: "c".repeat(40),
                  html_url: "https://github.com/o/r/actions/runs/9",
                  id: 9,
                  name: "CI",
                  status: "completed",
                },
              ],
            }),
        },
      ],
      calls,
    ),
  );
  const runs = await transport.listWorkflowRuns("o", "r", {
    branch: "main",
    limit: 500,
  });
  assert.deepEqual(runs, [
    {
      conclusion: "success",
      createdAt: "2026-11-28T00:00:00Z",
      headBranch: "main",
      headSha: "c".repeat(40),
      id: 9,
      name: "CI",
      status: "completed",
      webUrl: "https://github.com/o/r/actions/runs/9",
    },
  ]);
  assert.ok(calls[0]?.url.includes("branch=main"));
  assert.ok(calls[0]?.url.includes("per_page=100"));
});

test("triggering a workflow dispatches on the ref with string inputs only", async () => {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const transport = newTransport(
    recordingFetch(
      [
        {
          match: /\/actions\/workflows\/release\.yml\/dispatches$/u,
          method: "POST",
          respond: () => new Response(null, { status: 204 }),
        },
      ],
      calls,
    ),
  );
  const result = await transport.triggerWorkflow("o", "r", {
    inputs: { channel: "beta" },
    ref: "main",
    workflowId: "release.yml",
  });
  assert.deepEqual(result, {
    ref: "main",
    triggered: true,
    webUrl: "https://github.com/o/r/actions/workflows/release.yml",
    workflowId: "release.yml",
  });
  assert.deepEqual(calls[0]?.body, {
    inputs: { channel: "beta" },
    ref: "main",
  });
  await assert.rejects(
    transport.triggerWorkflow("o", "r", { ref: "main", workflowId: "../x" }),
    /Workflow id/u,
  );
  await assert.rejects(
    transport.triggerWorkflow("o", "r", { ref: "-x", workflowId: "a.yml" }),
    /Workflow ref/u,
  );
  assert.equal(calls.length, 1);
});

test("creating a release sends the tag, notes and flags", async () => {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const transport = newTransport(
    recordingFetch(
      [
        {
          match: /\/repos\/o\/r\/releases$/u,
          method: "POST",
          respond: () =>
            json({
              html_url: "https://github.com/o/r/releases/tag/v1.0.0",
              id: 55,
              tag_name: "v1.0.0",
            }),
        },
      ],
      calls,
    ),
  );
  const release = await transport.createRelease("o", "r", {
    body: "notes",
    draft: true,
    name: "v1",
    prerelease: false,
    tagName: "v1.0.0",
    targetCommitish: "main",
  });
  assert.deepEqual(release, {
    id: 55,
    tagName: "v1.0.0",
    webUrl: "https://github.com/o/r/releases/tag/v1.0.0",
  });
  assert.deepEqual(calls[0]?.body, {
    body: "notes",
    draft: true,
    name: "v1",
    prerelease: false,
    tag_name: "v1.0.0",
    target_commitish: "main",
  });
  await assert.rejects(
    transport.createRelease("o", "r", { tagName: "bad tag" }),
    /Tag name/u,
  );
});
