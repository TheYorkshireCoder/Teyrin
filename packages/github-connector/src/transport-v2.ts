import { Octokit as OctokitCore } from "@octokit/rest";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";

const Octokit = OctokitCore.plugin(retry, throttling);

/** Bounded so a client that never stops retrying cannot stall a review indefinitely. */
const MAX_RETRIES = 3;
/** Bounded so a listing that never stops paginating cannot stall a review indefinitely. */
const MAX_LISTED_ITEMS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface GitHubTransportRequestOptionsV1 {
  readonly signal?: AbortSignal;
}

export interface GitHubTransportRepositoryV1 {
  readonly defaultBranch: string;
  readonly fullName: string;
  readonly isPrivate: boolean;
  readonly name: string;
  readonly ownerLogin: string;
  readonly providerRepositoryId: number;
  readonly webUrl: string;
}

/**
 * The narrow set of GitHub operations Connection Fabric needs, over Octokit.
 *
 * Everything volatile about talking to GitHub - endpoint construction,
 * pagination, the primary rate limit, retry-after handling and GitHub's
 * secondary/abuse rate limiter - is Octokit's problem now, not this file's.
 * What stays Teyrin's is what comes out the other side: every response is
 * read once here and immediately projected into the plain types the rest of
 * the connector already expects. An Octokit response object is never passed
 * on whole; nothing downstream ever sees a request ID, a rate-limit header or
 * an SDK-shaped object.
 */
export class GitHubTransportV2 {
  readonly #client: InstanceType<typeof Octokit>;

  constructor(options: {
    readonly accessToken: string;
    readonly fetch: typeof fetch;
    readonly maxResponseBytes?: number;
    readonly requestTimeoutMs?: number;
    readonly userAgent: string;
  }) {
    const maxResponseBytes = boundedPositiveInteger(
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      "GitHub response byte limit",
    );
    const requestTimeoutMs = boundedPositiveInteger(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      "GitHub request timeout",
    );
    this.#client = new Octokit({
      auth: options.accessToken,
      request: {
        fetch: (
          input: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) =>
          isArchiveRequest(input)
            ? boundedFetch(options.fetch, input, init, {
                maxResponseBytes,
                requestTimeoutMs,
              })
            : options.fetch(input, init),
      },
      // Retry and throttling are separate plugins with separate jobs: retry
      // covers transient network/5xx failures, throttling covers GitHub's
      // rate limiters. Widening retry's own scope onto throttling's territory
      // made both retry the same 403 independently, compounding into far more
      // attempts than either handler's own cap intended.
      throttle: {
        // Octokit's default handler already retries; overridden only to cap
        // the count, so a persistently limited endpoint fails the review
        // rather than retrying in silence for as long as GitHub keeps saying
        // "wait".
        onRateLimit: (_retryAfter, _options, _octokit, retryCount) =>
          retryCount < MAX_RETRIES,
        onSecondaryRateLimit: (_retryAfter, _options, _octokit, retryCount) =>
          retryCount < MAX_RETRIES,
      },
      userAgent: options.userAgent,
    });
  }

  async user(
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{ readonly login: string }> {
    const response = await this.#client.rest.users.getAuthenticated({
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return { login: response.data.login };
  }

  async listInstallationIds(
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<readonly number[]> {
    const ids: number[] = [];
    const request = options?.signal
      ? { request: { signal: options.signal } }
      : {};
    for await (const page of this.#client.paginate.iterator(
      this.#client.rest.apps.listInstallationsForAuthenticatedUser,
      { per_page: 100, ...request },
    )) {
      for (const installation of page.data) {
        if (ids.length >= MAX_LISTED_ITEMS) {
          throw new Error(
            "GitHub installation list exceeded its bounded size.",
          );
        }
        ids.push(installation.id);
      }
    }
    return ids;
  }

  async listInstallationRepositories(
    installationId: number,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<readonly GitHubTransportRepositoryV1[]> {
    const repositories: GitHubTransportRepositoryV1[] = [];
    const request = options?.signal
      ? { request: { signal: options.signal } }
      : {};
    for await (const page of this.#client.paginate.iterator(
      this.#client.rest.apps.listInstallationReposForAuthenticatedUser,
      { installation_id: installationId, per_page: 100, ...request },
    )) {
      for (const repository of page.data) {
        if (repositories.length >= MAX_LISTED_ITEMS) {
          throw new Error(
            "GitHub installation repository list exceeded its bounded size.",
          );
        }
        repositories.push(projectRepository(repository));
      }
    }
    return repositories;
  }

  async getRepository(
    owner: string,
    repo: string,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<GitHubTransportRepositoryV1> {
    const response = await this.#client.rest.repos.get({
      owner,
      repo,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return projectRepository(response.data);
  }

  async resolveRef(
    owner: string,
    repo: string,
    ref: string,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{ readonly sha: string }> {
    const response = await this.#client.rest.repos.getCommit({
      owner,
      ref,
      repo,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return { sha: response.data.sha };
  }

  /**
   * Downloads the tarball of one exact commit.
   *
   * One bounded request replaces what used to be a tree listing plus one
   * request per file. That is the change that actually removes the secondary
   * rate limit exposure, rather than retrying around it.
   */
  async downloadArchive(
    owner: string,
    repo: string,
    sha: string,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<Buffer> {
    const response = await this.#client.rest.repos.downloadTarballArchive({
      owner,
      ref: sha,
      repo,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    const data = response.data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (Buffer.isBuffer(data)) return data;
    if (typeof data === "string") return Buffer.from(data, "binary");
    throw new Error("GitHub archive response was not binary.");
  }

  /** Code search, limited by GitHub to what this token can read. */
  async searchCode(
    query: string,
    limit: number,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<readonly GitHubCodeHitV1[]> {
    const response = await this.#client.rest.search.code({
      headers: { accept: "application/vnd.github.text-match+json" },
      per_page: limit,
      q: query,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return response.data.items.slice(0, limit).map((item) => ({
      fragments: (item.text_matches ?? [])
        .map((match) => match.fragment ?? "")
        .filter(Boolean),
      path: item.path,
      repository: item.repository.full_name,
      sha: item.sha,
      webUrl: item.html_url,
    }));
  }

  /** One file's text at a ref (the default branch when omitted). */
  async readFile(
    owner: string,
    repo: string,
    path: string,
    ref: string | undefined,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<GitHubFileV1> {
    const response = await this.#client.rest.repos.getContent({
      owner,
      path,
      repo,
      ...(ref ? { ref } : {}),
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    const data = response.data;
    if (Array.isArray(data)) {
      return {
        entries: data.map(
          (entry) => `${entry.type === "dir" ? "dir " : ""}${entry.path}`,
        ),
        kind: "directory",
        path,
        sha: "",
        webUrl: `https://github.com/${owner}/${repo}/tree/${ref ?? "HEAD"}/${path}`,
      };
    }
    if (data.type !== "file" || !("content" in data))
      throw new Error("That GitHub path is not a file.");
    return {
      kind: "file",
      path: data.path,
      sha: data.sha,
      text: Buffer.from(data.content, "base64").toString("utf8"),
      webUrl:
        data.html_url ??
        `https://github.com/${owner}/${repo}/blob/${ref ?? "HEAD"}/${path}`,
    };
  }

  async listPullRequests(
    owner: string,
    repo: string,
    state: "all" | "closed" | "open",
    limit: number,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<readonly GitHubIssueSummaryV1[]> {
    const response = await this.#client.rest.pulls.list({
      owner,
      per_page: limit,
      repo,
      sort: "updated",
      state,
      direction: "desc",
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return response.data.slice(0, limit).map((pull) => ({
      author: pull.user?.login ?? "",
      body: pull.body ?? "",
      number: pull.number,
      state: pull.merged_at ? "merged" : pull.state,
      title: pull.title,
      updatedAt: pull.updated_at,
      webUrl: pull.html_url,
    }));
  }

  async createIssue(
    owner: string,
    repo: string,
    issue: { readonly body: string; readonly title: string },
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{ readonly number: number; readonly webUrl: string }> {
    const response = await this.#client.rest.issues.create({
      body: issue.body,
      owner,
      repo,
      title: issue.title,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return { number: response.data.number, webUrl: response.data.html_url };
  }

  async createPullRequest(
    owner: string,
    repo: string,
    pull: {
      readonly base: string;
      readonly body: string;
      readonly draft: boolean;
      readonly head: string;
      readonly title: string;
    },
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{ readonly number: number; readonly webUrl: string }> {
    const response = await this.#client.rest.pulls.create({
      base: pull.base,
      body: pull.body,
      draft: pull.draft,
      head: pull.head,
      owner,
      repo,
      title: pull.title,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return { number: response.data.number, webUrl: response.data.html_url };
  }

  /** A comment on an issue or pull request (they share numbering). */
  async createComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{ readonly webUrl: string }> {
    const response = await this.#client.rest.issues.createComment({
      body,
      issue_number: issueNumber,
      owner,
      repo,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return { webUrl: response.data.html_url };
  }

  /** One pull request: its state, mergeability and the exact head commit. */
  async getPullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<GitHubPullRequestV1> {
    const response = await this.#client.rest.pulls.get({
      owner,
      pull_number: positiveInteger(pullNumber, "Pull request number"),
      repo,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    const pull = response.data;
    return {
      baseRef: pull.base.ref,
      headRef: pull.head.ref,
      headRepository: pull.head.repo?.full_name ?? "",
      headSha: pull.head.sha,
      mergeable: pull.mergeable ?? null,
      mergeableState: pull.mergeable_state,
      merged: pull.merged,
      number: pull.number,
      state: pull.merged ? "merged" : pull.state,
      title: pull.title,
      webUrl: pull.html_url,
    };
  }

  /**
   * CI results for one ref. Reads the Checks API; when that API is not granted
   * to this token (403/404) it falls back to the older combined commit status.
   */
  async listCheckRuns(
    owner: string,
    repo: string,
    ref: string,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<GitHubCheckRunsV1> {
    const safeRef = validatedRefName(ref, "Check ref");
    const request = options?.signal
      ? { request: { signal: options.signal } }
      : {};
    let runs: GitHubCheckRunV1[] | undefined;
    let totalCount = 0;
    try {
      const response = await this.#client.rest.checks.listForRef({
        owner,
        per_page: 100,
        ref: safeRef,
        repo,
        ...request,
      });
      totalCount = response.data.total_count;
      runs = response.data.check_runs.map((run) => ({
        conclusion: run.conclusion ?? null,
        detailsUrl: run.details_url ?? run.html_url ?? "",
        name: run.name,
        status: run.status,
      }));
    } catch (error) {
      if (!isPermissionOrMissing(error)) throw error;
    }
    if (runs === undefined || runs.length === 0) {
      // The Checks API was not available, or had nothing: older CI systems
      // report through commit statuses instead.
      const combined = await this.#combinedStatus(
        owner,
        repo,
        safeRef,
        request,
        runs === undefined,
      );
      if (combined && combined.length > 0) {
        runs = combined;
        totalCount = combined.length;
      }
    }
    const final = runs ?? [];
    return {
      overallStatus: overallCheckStatus(final),
      runs: final,
      totalCount: totalCount || final.length,
    };
  }

  async #combinedStatus(
    owner: string,
    repo: string,
    ref: string,
    request: { readonly request?: { readonly signal: AbortSignal } },
    required: boolean,
  ): Promise<GitHubCheckRunV1[] | undefined> {
    try {
      const response = await this.#client.rest.repos.getCombinedStatusForRef({
        owner,
        per_page: 100,
        ref,
        repo,
        ...request,
      });
      return response.data.statuses.map((status) => ({
        conclusion: status.state,
        detailsUrl: status.target_url ?? "",
        name: status.context,
        status: status.state === "pending" ? "in_progress" : "completed",
      }));
    } catch (error) {
      if (required) throw error;
      return undefined;
    }
  }

  /** Merges a pull request. `sha` makes GitHub refuse if the head moved. */
  async mergePullRequest(
    owner: string,
    repo: string,
    input: {
      readonly commitMessage?: string;
      readonly commitTitle?: string;
      readonly mergeMethod?: "merge" | "rebase" | "squash";
      readonly pullNumber: number;
      readonly sha?: string;
    },
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{
    readonly merged: boolean;
    readonly message: string;
    readonly sha: string;
  }> {
    const method = input.mergeMethod ?? "merge";
    if (method !== "merge" && method !== "squash" && method !== "rebase")
      throw new TypeError("Merge method must be merge, squash or rebase.");
    if (input.sha !== undefined && !/^[a-f0-9]{7,64}$/iu.test(input.sha))
      throw new TypeError("The expected head commit is not a valid SHA.");
    const response = await this.#client.rest.pulls.merge({
      ...(input.commitMessage !== undefined
        ? { commit_message: input.commitMessage }
        : {}),
      ...(input.commitTitle !== undefined
        ? { commit_title: input.commitTitle }
        : {}),
      merge_method: method,
      owner,
      pull_number: positiveInteger(input.pullNumber, "Pull request number"),
      repo,
      ...(input.sha !== undefined ? { sha: input.sha } : {}),
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return {
      merged: response.data.merged,
      message: response.data.message,
      sha: response.data.sha,
    };
  }

  /** Deletes one branch (`refs/heads/<branch>`); never a tag or other ref. */
  async deleteBranch(
    owner: string,
    repo: string,
    branch: string,
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{ readonly branch: string; readonly deleted: true }> {
    const name = validatedRefName(branch, "Branch name");
    await this.#client.rest.git.deleteRef({
      owner,
      ref: `heads/${name}`,
      repo,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return { branch: name, deleted: true };
  }

  /** The most recent GitHub Actions runs, optionally for one branch. */
  async listWorkflowRuns(
    owner: string,
    repo: string,
    options?: GitHubTransportRequestOptionsV1 & {
      readonly branch?: string;
      readonly limit?: number;
    },
  ): Promise<readonly GitHubWorkflowRunV1[]> {
    const limit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 10)));
    const branch =
      options?.branch !== undefined
        ? validatedRefName(options.branch, "Branch name")
        : undefined;
    const response = await this.#client.rest.actions.listWorkflowRunsForRepo({
      ...(branch ? { branch } : {}),
      owner,
      per_page: limit,
      repo,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return response.data.workflow_runs.slice(0, limit).map((run) => ({
      conclusion: run.conclusion ?? null,
      createdAt: run.created_at,
      headBranch: run.head_branch ?? "",
      headSha: run.head_sha,
      id: run.id,
      name: run.name ?? run.display_title ?? "",
      status: run.status ?? "",
      webUrl: run.html_url,
    }));
  }

  /** Starts a `workflow_dispatch` run of one workflow on a branch or tag. */
  async triggerWorkflow(
    owner: string,
    repo: string,
    input: {
      readonly inputs?: Readonly<Record<string, string>>;
      readonly ref: string;
      readonly workflowId: string | number;
    },
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{
    readonly ref: string;
    readonly triggered: true;
    readonly webUrl: string;
    readonly workflowId: string | number;
  }> {
    const workflowId = validatedWorkflowId(input.workflowId);
    const ref = validatedRefName(input.ref, "Workflow ref");
    const inputs = input.inputs ?? {};
    const entries = Object.entries(inputs);
    if (
      entries.length > 25 ||
      entries.some(
        ([key, value]) =>
          !key ||
          key.length > 100 ||
          typeof value !== "string" ||
          value.length > 1_000,
      )
    )
      throw new TypeError("Workflow inputs are invalid.");
    await this.#client.rest.actions.createWorkflowDispatch({
      ...(entries.length > 0 ? { inputs: Object.fromEntries(entries) } : {}),
      owner,
      ref,
      repo,
      workflow_id: workflowId,
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return {
      ref,
      triggered: true,
      webUrl:
        typeof workflowId === "string"
          ? `https://github.com/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowId)}`
          : `https://github.com/${owner}/${repo}/actions`,
      workflowId,
    };
  }

  /** Creates a tagged GitHub Release (a draft when `draft` is set). */
  async createRelease(
    owner: string,
    repo: string,
    input: {
      readonly body?: string;
      readonly draft?: boolean;
      readonly name?: string;
      readonly prerelease?: boolean;
      readonly tagName: string;
      readonly targetCommitish?: string;
    },
    options?: GitHubTransportRequestOptionsV1,
  ): Promise<{
    readonly id: number;
    readonly tagName: string;
    readonly webUrl: string;
  }> {
    const tagName = validatedRefName(input.tagName, "Tag name");
    const target =
      input.targetCommitish !== undefined
        ? validatedRefName(input.targetCommitish, "Release target")
        : undefined;
    const response = await this.#client.rest.repos.createRelease({
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      owner,
      ...(input.prerelease !== undefined
        ? { prerelease: input.prerelease }
        : {}),
      repo,
      tag_name: tagName,
      ...(target ? { target_commitish: target } : {}),
      ...(options?.signal ? { request: { signal: options.signal } } : {}),
    });
    return {
      id: response.data.id,
      tagName: response.data.tag_name,
      webUrl: response.data.html_url,
    };
  }
}

export interface GitHubPullRequestV1 {
  readonly baseRef: string;
  readonly headRef: string;
  /** `owner/name` of the head repository ("" when it was deleted). */
  readonly headRepository: string;
  readonly headSha: string;
  readonly mergeable: boolean | null;
  readonly mergeableState: string;
  readonly merged: boolean;
  readonly number: number;
  readonly state: string;
  readonly title: string;
  readonly webUrl: string;
}

export interface GitHubCheckRunV1 {
  readonly conclusion: string | null;
  readonly detailsUrl: string;
  readonly name: string;
  readonly status: string;
}

export interface GitHubCheckRunsV1 {
  readonly overallStatus: "failure" | "neutral" | "pending" | "success";
  readonly runs: readonly GitHubCheckRunV1[];
  readonly totalCount: number;
}

export interface GitHubWorkflowRunV1 {
  readonly conclusion: string | null;
  readonly createdAt: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly webUrl: string;
}

const FAILING_CONCLUSIONS = new Set([
  "action_required",
  "cancelled",
  "error",
  "failure",
  "stale",
  "startup_failure",
  "timed_out",
]);
const NEUTRAL_CONCLUSIONS = new Set(["neutral", "skipped"]);

function overallCheckStatus(
  runs: readonly GitHubCheckRunV1[],
): GitHubCheckRunsV1["overallStatus"] {
  if (runs.length === 0) return "neutral";
  if (
    runs.some(
      (run) =>
        run.conclusion !== null && FAILING_CONCLUSIONS.has(run.conclusion),
    )
  )
    return "failure";
  if (runs.some((run) => run.status !== "completed" || run.conclusion === null))
    return "pending";
  if (runs.every((run) => NEUTRAL_CONCLUSIONS.has(run.conclusion ?? "")))
    return "neutral";
  return "success";
}

function isPermissionOrMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("status" in error))
    return false;
  const status = (error as { readonly status: unknown }).status;
  return status === 403 || status === 404;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new TypeError(`${label} must be a positive integer.`);
  return value;
}

/** A branch, tag or ref name that is safe to put in a request path. */
function validatedRefName(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 255 ||
    value !== value.trim() ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".lock") ||
    value.endsWith(".") ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0020\u007f~^:?*[\\]/u.test(value)
  )
    throw new TypeError(`${label} is invalid.`);
  return value;
}

function validatedWorkflowId(value: string | number): string | number {
  if (typeof value === "number") return positiveInteger(value, "Workflow id");
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 200 ||
    value.includes("..") ||
    value.includes("/") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0020\u007f\\]/u.test(value)
  )
    throw new TypeError("Workflow id is invalid.");
  return /^[0-9]+$/u.test(value)
    ? positiveInteger(Number(value), "Workflow id")
    : value;
}

export interface GitHubCodeHitV1 {
  readonly fragments: readonly string[];
  readonly path: string;
  readonly repository: string;
  readonly sha: string;
  readonly webUrl: string;
}

export type GitHubFileV1 =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly sha: string;
      readonly text: string;
      readonly webUrl: string;
    }
  | {
      readonly entries: readonly string[];
      readonly kind: "directory";
      readonly path: string;
      readonly sha: "";
      readonly webUrl: string;
    };

export interface GitHubIssueSummaryV1 {
  readonly author: string;
  readonly body: string;
  readonly number: number;
  readonly state: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly webUrl: string;
}

function isArchiveRequest(input: Parameters<typeof fetch>[0]): boolean {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  return /\/tarball(?:\/|\?|$)/u.test(url);
}

async function boundedFetch(
  implementation: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  limits: {
    readonly maxResponseBytes: number;
    readonly requestTimeoutMs: number;
  },
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), limits.requestTimeoutMs);
  const callerSignal = init?.signal;
  const abortFromCaller = () => controller.abort();
  callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  try {
    const response = await implementation(input, {
      ...init,
      signal: controller.signal,
    });
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limits.maxResponseBytes) {
      await response.body?.cancel();
      throw new Error("GitHub response exceeded its bounded size.");
    }
    if (!response.body) return response;

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limits.maxResponseBytes) {
        await reader.cancel();
        throw new Error("GitHub response exceeded its bounded size.");
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new Response(bytes, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  } catch (error) {
    if (controller.signal.aborted && !callerSignal?.aborted) {
      throw new Error("GitHub request exceeded its timeout.", { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  }
}

function boundedPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer.`);
  }
  return value;
}

function projectRepository(repository: {
  readonly default_branch: string;
  readonly full_name: string;
  readonly html_url: string;
  readonly id: number;
  readonly name: string;
  readonly owner: { readonly login: string };
  readonly private: boolean;
}): GitHubTransportRepositoryV1 {
  return {
    defaultBranch: repository.default_branch,
    fullName: repository.full_name,
    isPrivate: repository.private,
    name: repository.name,
    ownerLogin: repository.owner.login,
    providerRepositoryId: repository.id,
    webUrl: repository.html_url,
  };
}
