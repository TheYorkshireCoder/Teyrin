import type * as FileExtractionModule from "@teyrin/file-extraction" with {
  "resolution-mode": "import",
};

export {
  CLOUD_OWNER_ID_DOMAIN_PREFIX,
  CloudOwnerMigrateError,
  GOOGLE_CLOUD_CONNECTORS_FLAG_ENV,
  deriveCloudOwnerId,
  fetchCloudConnectorAccessToken,
  CloudConnectorNotFoundError,
  isGoogleCloudConnectorsEnabled,
  isValidCloudConnectorProviderKind,
  listPromotedCloudConnectors,
  migrateCloudOwner,
  normalizeCloudConnectorId,
  promoteConnectorToCloud,
  revokeCloudConnector,
  validateCloudOwnerId,
  type CloudConnectorAccessTokenResultV1,
  type CloudConnectorOAuthBundleV1,
  type CloudConnectorProviderKindV1,
  type CloudConnectorToolDescriptorV1,
  type FetchCloudConnectorAccessTokenInputV1,
  type ListPromotedCloudConnectorsInputV1,
  type MigrateCloudOwnerInputV1,
  type MigrateCloudOwnerResultV1,
  type PromoteConnectorToCloudInputV1,
  type PromoteConnectorToCloudResultV1,
  type PromotedCloudConnectorViewV1,
  type RevokeCloudConnectorInputV1,
  type RevokeCloudConnectorResultV1,
} from "./cloud-connector-promotion.js";
export {
  CLOUD_TOKEN_CACHE_SKEW_MS,
  CloudConnectorTokenVaultClient,
  type CloudConnectorTokenAuthorityV1,
  type CloudConnectorTokenVaultClientOptionsV1,
  type PromotedCloudConnectorBindingV1,
} from "./cloud-connector-token-vault.js";

import type { CodeGitHubShippingV1 } from "./code-tools.js";
import type { CloudflareDeployServiceV1 } from "./deploy-tools.js";
import type {
  ConnectedServicesV1,
  GitHubServiceV1,
  GoogleServiceV1,
  MicrosoftServiceV1,
  NotionServiceV1,
  SentryServiceV1,
  ServiceRecordV1,
} from "./connector-tools.js";
import type { DeveloperDesktopRuntime } from "./developer-runtime.js";
import type { GoogleDesktopRuntime } from "./google-runtime.js";
import type { MicrosoftDesktopRuntime } from "./microsoft-runtime.js";

/*
 * Binds the connected accounts to the chat tools' service interfaces. Only
 * accounts that are connected right now appear; tokens stay inside each
 * connector and are minted per call.
 */

export async function connectedServices(input: {
  readonly developer?: DeveloperDesktopRuntime;
  readonly google?: GoogleDesktopRuntime;
  readonly microsoft?: MicrosoftDesktopRuntime;
}): Promise<ConnectedServicesV1> {
  const live = input.developer?.liveConnections() ?? {};
  const google = input.google?.liveAccount();
  const microsoft = input.microsoft?.liveAccount();
  const extraction =
    google || microsoft ? await import("@teyrin/file-extraction") : undefined;
  return {
    ...(live.cloudflare
      ? { cloudflare: cloudflareService(live.cloudflare) }
      : {}),
    ...(live.github ? { github: githubService(live.github) } : {}),
    ...(google && extraction
      ? { google: googleService(google, extraction) }
      : {}),
    ...(microsoft && extraction
      ? { microsoft: microsoftService(microsoft, extraction) }
      : {}),
    ...(live.notion ? { notion: notionService(live.notion) } : {}),
    ...(live.sentry ? { sentry: sentryService(live.sentry) } : {}),
  };
}

type GoogleAccount = NonNullable<
  ReturnType<GoogleDesktopRuntime["liveAccount"]>
>;
type MicrosoftAccount = NonNullable<
  ReturnType<MicrosoftDesktopRuntime["liveAccount"]>
>;
type LiveConnections = ReturnType<DeveloperDesktopRuntime["liveConnections"]>;

function microsoftService(
  account: MicrosoftAccount,
  extraction: typeof FileExtractionModule,
): MicrosoftServiceV1 {
  const { client } = account;
  return {
    account: account.displayIdentity,
    createDraft: (draft, signal) =>
      client.createDraft({
        body: draft.body,
        ...(draft.cc ? { cc: draft.cc } : {}),
        ...(signal ? { signal } : {}),
        subject: draft.subject,
        to: draft.to,
      }),
    createEvent: (event, signal) =>
      client.createEvent({
        ...(event.attendees ? { attendees: event.attendees } : {}),
        end: event.end,
        ...(event.location ? { location: event.location } : {}),
        ...(event.notes ? { notes: event.notes } : {}),
        ...(signal ? { signal } : {}),
        start: event.start,
        title: event.title,
      }),
    listEvents: (window, signal) =>
      client.listEvents({
        from: window.from,
        ...(window.query ? { query: window.query } : {}),
        ...(signal ? { signal } : {}),
        to: window.to,
      }),
    readMail: (id, signal) =>
      client.readMail({ id, ...(signal ? { signal } : {}) }),
    readSharePointItem: async (input, signal) => {
      const content = await client.readSharePointItem({
        ...(input.driveId ? { driveId: input.driveId } : {}),
        id: input.id,
        ...(signal ? { signal } : {}),
      });
      const record = (text: string): ServiceRecordV1 => ({
        content: text,
        id: content.file.id,
        title: content.file.name,
        ...(content.file.webUrl ? { url: content.file.webUrl } : {}),
      });
      if (content.kind === "text")
        return record(content.text.slice(0, 200_000));
      // Office files and PDFs are read like an attached file.
      const mediaType = extraction.detectMediaType(
        content.file.name,
        content.bytes,
      );
      const read = await extraction.extractFile(content.bytes, mediaType);
      if (read.status !== "extracted")
        return record(`(${read.summary}; no text could be read.)`);
      return record(
        read.units
          .map((unit) => `${unit.label}\n${unit.text}`)
          .join("\n\n")
          .slice(0, 200_000),
      );
    },
    searchMail: (query, limit, signal) =>
      client.searchMail({
        limit,
        query,
        ...(signal ? { signal } : {}),
      }),
    searchSharePoint: (query, limit, signal) =>
      client.searchSharePoint({
        limit,
        query,
        ...(signal ? { signal } : {}),
      }),
    sendMail: (draft, signal) =>
      client.sendMail({
        body: draft.body,
        ...(draft.cc ? { cc: draft.cc } : {}),
        ...(signal ? { signal } : {}),
        subject: draft.subject,
        to: draft.to,
      }),
  };
}

function googleService(
  account: GoogleAccount,
  extraction: typeof FileExtractionModule,
): GoogleServiceV1 {
  const { client, connectionId } = account;
  return {
    account: account.displayIdentity,
    createDraft: (draft, signal) =>
      client.createDraft({
        connectionId,
        draft,
        ...(signal ? { signal } : {}),
      }),
    createEvent: (event, signal) =>
      client.createEvent({
        connectionId,
        event,
        ...(signal ? { signal } : {}),
      }),
    listEvents: (window, signal) =>
      client.listEvents({
        ...(window.calendarId ? { calendarId: window.calendarId } : {}),
        connectionId,
        ...(window.query ? { query: window.query } : {}),
        timeMax: window.to,
        timeMin: window.from,
        ...(signal ? { signal } : {}),
      }),
    listEventsDetailed: (window, signal) =>
      client.listEventsDetailed({
        ...(window.calendarId ? { calendarId: window.calendarId } : {}),
        connectionId,
        ...(window.query ? { query: window.query } : {}),
        timeMax: window.to,
        timeMin: window.from,
        ...(signal ? { signal } : {}),
      }),
    readDrive: async (id, signal) => {
      const content = await client.readDrive({
        connectionId,
        id,
        ...(signal ? { signal } : {}),
      });
      const record = (text: string): ServiceRecordV1 => ({
        content: text,
        id: content.file.id,
        title: content.file.name,
        ...(content.file.webUrl ? { url: content.file.webUrl } : {}),
      });
      if (content.kind === "text") return record(content.text);
      // Office files and PDFs are read like an attached file.
      const mediaType = extraction.detectMediaType(
        content.file.name,
        content.bytes,
      );
      const read = await extraction.extractFile(content.bytes, mediaType);
      if (read.status !== "extracted")
        return record(`(${read.summary}; no text could be read.)`);
      return record(
        read.units
          .map((unit) => `${unit.label}\n${unit.text}`)
          .join("\n\n")
          .slice(0, 200_000),
      );
    },
    readMail: (id, signal) =>
      client.readMail({ connectionId, id, ...(signal ? { signal } : {}) }),
    searchDrive: (query, limit, signal) =>
      client.searchDrive({
        connectionId,
        limit,
        query,
        ...(signal ? { signal } : {}),
      }),
    searchMail: (query, limit, signal) =>
      client.searchMail({
        connectionId,
        limit,
        query,
        ...(signal ? { signal } : {}),
      }),
    sendMail: (draft, signal) =>
      client.sendMail({ connectionId, draft, ...(signal ? { signal } : {}) }),
  };
}

function githubService(
  github: NonNullable<LiveConnections["github"]>,
): GitHubServiceV1 & CodeGitHubShippingV1 {
  const { connection, connector } = github;
  const split = (repository: string) => {
    const [owner, name] = repository.split("/");
    if (!owner || !name)
      throw new TypeError("Name the repository as owner/name.");
    return [owner, name] as const;
  };
  const request = (signal: AbortSignal | undefined) => ({
    ...(signal ? { signal } : {}),
  });
  return {
    findRepositories: async (query, signal) => {
      const normalize = (text: string) =>
        text.toLowerCase().replace(/[^a-z0-9]/gu, "");
      const target = normalize(query);
      if (!target) return [];
      const repos = await connector.listRepositories(
        connection,
        request(signal),
      );
      return repos
        .filter((repo) => normalize(repo.fullName).includes(target))
        .slice(0, 12)
        .map((repo) => ({
          id: repo.fullName,
          title: repo.fullName,
          content: repo.fullName,
        }));
    },
    getPullRequestChecks: async (input, signal) => {
      const [owner, repo] = split(input.repository);
      const pullRequest = await connector.live(
        connection,
        (transport) =>
          transport.getPullRequest(owner, repo, input.number, request(signal)),
        signal,
      );
      const checks = await connector.live(
        connection,
        (transport) =>
          transport.listCheckRuns(
            owner,
            repo,
            pullRequest.headSha,
            request(signal),
          ),
        signal,
      );
      return { checks, pullRequest };
    },
    mergePullRequest: async (input, signal) => {
      const [owner, repo] = split(input.repository);
      // Read the head branch first; it is gone from the pull request's point
      // of view only after the merge, and it must belong to this repository.
      const pull = input.deleteBranch
        ? await connector.live(
            connection,
            (transport) =>
              transport.getPullRequest(
                owner,
                repo,
                input.number,
                request(signal),
              ),
            signal,
          )
        : undefined;
      const merge = await connector.live(
        connection,
        (transport) =>
          transport.mergePullRequest(
            owner,
            repo,
            {
              ...(input.commitMessage !== undefined
                ? { commitMessage: input.commitMessage }
                : {}),
              ...(input.commitTitle !== undefined
                ? { commitTitle: input.commitTitle }
                : {}),
              ...(input.mergeMethod ? { mergeMethod: input.mergeMethod } : {}),
              pullNumber: input.number,
              ...(input.sha ? { sha: input.sha } : {}),
            },
            request(signal),
          ),
        signal,
      );
      if (!merge.merged || !pull) return merge;
      const protectedName =
        pull.headRef === pull.baseRef ||
        /^(?:main|master|trunk|develop|development|production|release)$/u.test(
          pull.headRef,
        );
      if (
        protectedName ||
        pull.headRepository.toLowerCase() !== `${owner}/${repo}`.toLowerCase()
      )
        return {
          ...merge,
          branchDeleteSkipped: protectedName
            ? `Kept branch ${pull.headRef} (protected name).`
            : `Kept branch ${pull.headRef} (it lives in another repository).`,
        };
      try {
        await connector.live(
          connection,
          (transport) =>
            transport.deleteBranch(owner, repo, pull.headRef, request(signal)),
          signal,
        );
        return { ...merge, branchDeleted: pull.headRef };
      } catch (error) {
        return {
          ...merge,
          branchDeleteSkipped: `Merged, but branch ${pull.headRef} could not be deleted: ${
            error instanceof Error ? error.message.slice(0, 200) : "failed"
          }`,
        };
      }
    },
    listWorkflowRuns: (input, signal) =>
      connector.live(
        connection,
        (transport) =>
          transport.listWorkflowRuns(...split(input.repository), {
            ...(input.branch ? { branch: input.branch } : {}),
            ...(input.limit ? { limit: input.limit } : {}),
            ...request(signal),
          }),
        signal,
      ),
    triggerWorkflow: (input, signal) =>
      connector.live(
        connection,
        (transport) =>
          transport.triggerWorkflow(
            ...split(input.repository),
            {
              ...(input.inputs ? { inputs: input.inputs } : {}),
              ref: input.ref,
              workflowId: input.workflowId,
            },
            request(signal),
          ),
        signal,
      ),
    createRelease: (input, signal) =>
      connector.live(
        connection,
        (transport) =>
          transport.createRelease(
            ...split(input.repository),
            {
              ...(input.body !== undefined ? { body: input.body } : {}),
              ...(input.draft !== undefined ? { draft: input.draft } : {}),
              ...(input.name ? { name: input.name } : {}),
              ...(input.prerelease !== undefined
                ? { prerelease: input.prerelease }
                : {}),
              tagName: input.tagName,
              ...(input.targetCommitish
                ? { targetCommitish: input.targetCommitish }
                : {}),
            },
            request(signal),
          ),
        signal,
      ),
    comment: (input, signal) =>
      connector.live(
        connection,
        (transport) =>
          transport.createComment(
            ...split(input.repository),
            input.number,
            input.body,
            {
              ...(signal ? { signal } : {}),
            },
          ),
        signal,
      ),
    createIssue: (input, signal) =>
      connector.live(
        connection,
        (transport) =>
          transport.createIssue(
            ...split(input.repository),
            { body: input.body, title: input.title },
            { ...(signal ? { signal } : {}) },
          ),
        signal,
      ),
    createPullRequest: (input, signal) =>
      connector.live(
        connection,
        (transport) =>
          transport.createPullRequest(
            ...split(input.repository),
            {
              base: input.base,
              body: input.body,
              draft: input.draft,
              head: input.head,
              title: input.title,
            },
            { ...(signal ? { signal } : {}) },
          ),
        signal,
      ),
    withGitToken: (operation, signal) =>
      connector.withGitCredential(connection, operation, signal),
    listPullRequests: (input, signal) =>
      connector.live(
        connection,
        (transport) =>
          transport.listPullRequests(
            ...split(input.repository),
            input.state,
            20,
            {
              ...(signal ? { signal } : {}),
            },
          ),
        signal,
      ),
    readFile: async (input, signal) => {
      const file = await connector.live(
        connection,
        (transport) =>
          transport.readFile(
            ...split(input.repository),
            input.path,
            input.ref,
            {
              ...(signal ? { signal } : {}),
            },
          ),
        signal,
      );
      return {
        content:
          file.kind === "file"
            ? file.text.slice(0, 200_000)
            : `Directory listing:\n${file.entries.join("\n")}`,
        id: `${input.repository}/${file.path}@${file.sha || input.ref || "HEAD"}`,
        title: `${input.repository} ${file.path}`,
        url: file.webUrl,
      };
    },
    searchCode: (query, limit, signal) =>
      connector.live(
        connection,
        (transport) =>
          transport.searchCode(query, limit, { ...(signal ? { signal } : {}) }),
        signal,
      ),
  };
}

function notionService(
  notion: NonNullable<LiveConnections["notion"]>,
): NotionServiceV1 {
  const { connection, connector, grantedRootPageIds } = notion;
  const readOptions = { grantedRootPageIds };
  return {
    createPage: (page) => connector.createPage(connection, page),
    read: async (idOrUrl) => {
      const page = await connector.fetchPage(connection, idOrUrl, readOptions);
      return {
        content: page.text,
        id: page.url || idOrUrl,
        title: page.title,
        ...(page.url ? { url: page.url } : {}),
      };
    },
    search: (query, limit) =>
      connector.search(connection, query, limit, readOptions),
  };
}

function sentryService(
  sentry: NonNullable<LiveConnections["sentry"]>,
): SentryServiceV1 {
  const { connection, connector, organisations } = sentry;
  return {
    listIssues: (input) => {
      const organisation = input.organisation ?? organisations[0]!;
      if (!organisations.includes(organisation))
        throw new TypeError(
          `Sentry organisation ${organisation} is not connected.`,
        );
      return connector.listIssues(connection, organisation, {
        limit: input.limit,
        ...(input.project ? { projectSlug: input.project } : {}),
        ...(input.query ? { query: input.query } : {}),
      });
    },
    organisations,
  };
}

function cloudflareService(
  cloudflare: NonNullable<LiveConnections["cloudflare"]>,
): CloudflareDeployServiceV1 {
  const { accountId, connection, connector } = cloudflare;
  const label = `account ${accountId.slice(0, Math.min(8, accountId.length))}…`;
  return {
    accountLabel: label,
    deployPages: (input, signal) =>
      connector.deployPages(connection, accountId, input, signal),
    deployWorker: (input, signal) =>
      connector.deployWorker(connection, accountId, input, signal),
    listProjects: (signal) =>
      connector.listProjects(connection, accountId, signal),
  };
}
