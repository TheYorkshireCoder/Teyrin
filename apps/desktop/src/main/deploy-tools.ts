import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

import type {
  CloudflarePagesDeployInputV1,
  CloudflarePagesDeployResultV1,
  CloudflareProjectListV1,
  CloudflareWorkerDeployInputV1,
  CloudflareWorkerDeployResultV1,
} from "@teyrin/cloudflare-connector" with { "resolution-mode": "import" };
import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type { DataClassification, JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import {
  writeResult,
  type ApprovalFieldV1,
  type ToolWriteGateV1,
  type ToolWriteRequestV1,
} from "./connector-tools.js";
import { redactSecret, type DeployCredentials } from "./deploy-credentials.js";

/*
 * App and website deployment tools: Cloudflare Pages and Workers, Vercel and
 * Netlify.
 *
 * - Reading the owner's Cloudflare projects is automatic. Every deploy goes
 *   through `ToolWriteGateV1`: the owner sees the provider, the target, the
 *   exact file list and a content fingerprint, and the files that are sent
 *   are exactly the ones that were shown (they are frozen when the approval
 *   card is built). The owner's per-tool "always allow" is honoured by the
 *   gate itself.
 * - Provider tokens never leave main. Cloudflare's token is issued inside
 *   the connector; Vercel and Netlify tokens are decrypted for one call by
 *   `DeployCredentials`. No token is ever placed in an approval card, a
 *   ledger payload, a tool result or an error (errors are scrubbed twice).
 * - Files come from a folder the owner opened as a workspace. Secrets (.env,
 *   keys, .git, credentials) are never uploaded, symlinks are never
 *   followed, and the whole folder is bounded (2,000 files, 50 MB, 10 MB per
 *   file).
 */

/** The ledger action kind used for deploys (an existing approved kind). */
const DEPLOY_ACTION_KIND = "mcp.tool.call";
const DEPLOY_CLASSIFICATION: DataClassification = "internal";
const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];
const MIB = 1024 * 1024;

export const DEPLOY_LIMITS_V1 = {
  maxDepth: 30,
  maxFileBytes: 10 * MIB,
  maxFiles: 2_000,
  maxTotalBytes: 50 * MIB,
  maxVisitedEntries: 50_000,
} as const;

const REQUEST_TIMEOUT_MS = 120_000;
const UPLOAD_CONCURRENCY = 6;
const VERCEL_BASE_URL = "https://api.vercel.com";
const NETLIFY_BASE_URL = "https://api.netlify.com/api/v1";
const MAX_LISTED_FILES = 25;

export interface DeployFileV1 {
  readonly content: Buffer;
  /** Forward-slash path relative to the deployed folder, never absolute. */
  readonly path: string;
}

export type DeploySkipReasonV1 =
  | "dependency_folder"
  | "git_metadata"
  | "secret_file"
  | "special_file"
  | "symlink";

export interface DeploySkippedV1 {
  readonly path: string;
  readonly reason: DeploySkipReasonV1;
}

export interface DeployCollectionV1 {
  readonly files: readonly DeployFileV1[];
  readonly skipped: readonly DeploySkippedV1[];
}

/** The connected Cloudflare account, as the tools use it (main wires it). */
export interface CloudflareDeployServiceV1 {
  /** For the approval card, for example "account 0123abcd…". */
  readonly accountLabel: string;
  deployPages(
    input: CloudflarePagesDeployInputV1,
    signal?: AbortSignal,
  ): Promise<CloudflarePagesDeployResultV1>;
  deployWorker(
    input: CloudflareWorkerDeployInputV1,
    signal?: AbortSignal,
  ): Promise<CloudflareWorkerDeployResultV1>;
  listProjects(signal?: AbortSignal): Promise<CloudflareProjectListV1>;
}

export type DeployCredentialAccessV1 = Pick<
  DeployCredentials,
  "status" | "withNetlifyToken" | "withVercelToken"
>;

export interface DeployToolContextV1 {
  /** The workspace open on the Code screen, used when a call names none. */
  readonly activeWorkspaceId?: string;
  /** Present when Cloudflare is connected. */
  readonly cloudflare?: CloudflareDeployServiceV1;
  /**
   * Overrides how a built folder is read, for example to export it from the
   * coding sandbox. The result is re-checked: secrets are dropped and the
   * limits still apply.
   */
  readonly collectDirectoryFiles?: (
    workspaceId: string,
    relativeDir: string,
    signal?: AbortSignal,
  ) => Promise<DeployCollectionV1 | readonly DeployFileV1[]>;
  /** Vercel and Netlify tokens; a tool exists only when its token is set. */
  readonly credentials?: DeployCredentialAccessV1;
  /** For Vercel and Netlify calls; tests inject one. */
  readonly fetchImplementation?: typeof fetch;
  readonly gate: ToolWriteGateV1;
  readonly maxResultBytes: number;
  /** Overrides how one built file (a Worker entry) is read. */
  readonly readWorkspaceFile?: (
    workspaceId: string,
    relativePath: string,
    signal?: AbortSignal,
  ) => Promise<Buffer>;
  /** The host folder of a workspace, for the default reader. */
  readonly resolveWorkspaceRoot?: (workspaceId: string) => string | undefined;
}

type Properties = Record<string, JsonObject>;

interface FrozenDirectory {
  readonly collection: DeployCollectionV1;
  readonly directory: string;
  readonly fingerprint: string;
  readonly totalBytes: number;
}

interface FrozenWorker {
  readonly entryName: string;
  readonly fingerprint: string;
  readonly moduleContent: string;
  readonly size: number;
}

export function buildDeployTools(
  context: DeployToolContextV1,
): readonly TrustedChatToolV1[] {
  const { cloudflare, credentials, gate, maxResultBytes } = context;
  const fetchImplementation: typeof fetch =
    context.fetchImplementation ?? ((input, init) => fetch(input, init));
  const frozenDirectories = new Map<string, FrozenDirectory>();
  const frozenWorkers = new Map<string, FrozenWorker>();
  const read = readTool(maxResultBytes);
  const write = writeTool(gate, maxResultBytes);
  const status = credentials?.status();
  const tools: TrustedChatToolV1[] = [];

  const workspaceFor = (args: JsonObject): string => {
    const named = optionalString(args, "project", 64);
    const id = named ?? context.activeWorkspaceId;
    if (!id) {
      throw new TypeError(
        "Say which workspace holds the built files: pass project with a workspace id from code.workspaces.",
      );
    }
    return id;
  };

  const freezeDirectory = async (
    args: JsonObject,
    toolCallId: string,
    signal: AbortSignal | undefined,
  ): Promise<FrozenDirectory> => {
    const workspaceId = workspaceFor(args);
    const directory = cleanRelative(
      requiredString(args, "directory", 500),
      true,
    );
    const collection = enforceCollection(
      await collectFiles(context, workspaceId, directory, signal),
    );
    if (collection.files.length === 0) {
      throw new TypeError(
        `There are no files to deploy in "${directory || "."}". Build the site first, then deploy its output folder (for example dist, build or out).`,
      );
    }
    const frozen: FrozenDirectory = {
      collection,
      directory: directory || ".",
      fingerprint: fingerprintOf(collection.files),
      totalBytes: collection.files.reduce(
        (sum, file) => sum + file.content.byteLength,
        0,
      ),
    };
    frozenDirectories.set(toolCallId, frozen);
    return frozen;
  };
  const takeDirectory = (toolCallId: string): FrozenDirectory => {
    const frozen = frozenDirectories.get(toolCallId);
    if (!frozen) throw new Error("The approved files are no longer available.");
    return frozen;
  };

  if (cloudflare) {
    tools.push(
      read({
        description:
          "List the Cloudflare Pages projects and Workers on the connected Cloudflare account, with live Pages addresses.",
        label: "Listing Cloudflare projects…",
        name: "cloudflare.list_projects",
        properties: {},
        required: [],
        async run(_args, signal) {
          const list = await cloudflare.listProjects(signal);
          const lines = [
            `Cloudflare ${cloudflare.accountLabel}`,
            "",
            `Pages projects (${list.pages.length}):`,
            ...(list.pages.length
              ? list.pages.map(
                  (project) =>
                    `- ${project.name}${project.productionBranch ? ` (production branch ${project.productionBranch})` : ""}${project.url ? ` ${project.url}` : ""}`,
                )
              : ["- none"]),
            "",
            `Workers (${list.workers.length}):`,
            ...(list.workers.length
              ? list.workers.map(
                  (worker) =>
                    `- ${worker.name}${worker.modifiedOn ? ` (modified ${worker.modifiedOn})` : ""}`,
                )
              : ["- none"]),
          ];
          return lines.join("\n");
        },
      }),
      write({
        description:
          "Deploy a built website folder (for example dist, build or out) from a coding workspace to Cloudflare Pages and return its live pages.dev address. Creates the Pages project if it does not exist. Secret files (.env, keys, .git) are never uploaded. The person approves the exact file list first.",
        label: "Deploying to Cloudflare Pages…",
        name: "cloudflare.deploy_pages",
        properties: {
          branch: {
            description:
              "Git branch name for the deployment. Leave out to deploy to production.",
            maxLength: 128,
            minLength: 1,
            type: "string",
          },
          directory: directoryProperty(),
          project: workspaceProperty(),
          project_name: {
            description:
              "Cloudflare Pages project name: lowercase letters, digits and hyphens.",
            maxLength: 58,
            minLength: 1,
            type: "string",
          },
        },
        required: ["project_name", "directory"],
        async request(args, toolCallId, signal) {
          const projectName = patternArgument(
            args,
            "project_name",
            58,
            /^[a-z0-9][a-z0-9-]{0,57}$/u,
            "Pages project names use lowercase letters, digits and hyphens.",
          );
          const branch = optionalBranch(args);
          const frozen = await freezeDirectory(args, toolCallId, signal);
          return deployRequest({
            destination: `Cloudflare Pages · ${cloudflare.accountLabel}`,
            extra: [
              { label: "Project", value: projectName },
              {
                label: "Branch",
                value: branch ?? "production (default)",
              },
              {
                label: "Note",
                value: "Creates the Pages project if it does not exist yet.",
              },
            ],
            frozen,
            payload: {
              ...(branch ? { branch } : {}),
              projectName,
              provider: "cloudflare_pages",
            },
            question: "Publish this site to Cloudflare Pages?",
            toolCallId,
            toolName: "cloudflare.deploy_pages",
          });
        },
        async act(args, signal, toolCallId) {
          const projectName = requiredString(args, "project_name", 58);
          const branch = optionalBranch(args);
          const frozen = takeDirectory(toolCallId);
          const result = await cloudflare.deployPages(
            {
              ...(branch ? { branch } : {}),
              createProjectIfMissing: true,
              files: frozen.collection.files.map((file) => ({
                content: file.content,
                path: file.path,
              })),
              projectName,
            },
            signal,
          );
          return {
            message: `Deployed ${frozen.collection.files.length} files to Cloudflare Pages project ${result.projectName} (${result.environment}, deployment ${result.deploymentId}).`,
            url: result.url,
          };
        },
        cleanup: (toolCallId) => frozenDirectories.delete(toolCallId),
      }),
      write({
        description:
          "Deploy a built JavaScript module file (for example dist/worker.js) from a coding workspace as a Cloudflare Worker, replacing the script of the same name. The person approves it first.",
        label: "Deploying to Cloudflare Workers…",
        name: "cloudflare.deploy_worker",
        properties: {
          compatibility_date: {
            description: "Workers compatibility date, YYYY-MM-DD.",
            maxLength: 10,
            minLength: 10,
            type: "string",
          },
          entry_file: {
            description:
              "Path of the built ES module (.js or .mjs) inside the workspace.",
            maxLength: 500,
            minLength: 1,
            type: "string",
          },
          project: workspaceProperty(),
          script_name: {
            description: "Worker name: lowercase letters, digits and hyphens.",
            maxLength: 63,
            minLength: 1,
            type: "string",
          },
        },
        required: ["script_name", "entry_file"],
        async request(args, toolCallId, signal) {
          const scriptName = patternArgument(
            args,
            "script_name",
            63,
            /^[a-z0-9][a-z0-9-]{0,62}$/u,
            "Worker names use lowercase letters, digits and hyphens.",
          );
          const compatibilityDate = optionalCompatibilityDate(args);
          const workspaceId = workspaceFor(args);
          const entry = cleanRelative(
            requiredString(args, "entry_file", 500),
            false,
          );
          if (!/\.m?js$/iu.test(entry)) {
            throw new TypeError("The Worker entry file must be .js or .mjs.");
          }
          const content = await readEntryFile(
            context,
            workspaceId,
            entry,
            signal,
          );
          if (content.byteLength === 0) {
            throw new TypeError("The Worker entry file is empty.");
          }
          const frozen: FrozenWorker = {
            entryName: basename(entry),
            fingerprint: fingerprintOf([{ content, path: entry }]),
            moduleContent: content.toString("utf8"),
            size: content.byteLength,
          };
          frozenWorkers.set(toolCallId, frozen);
          return {
            destination: `Cloudflare Workers · ${cloudflare.accountLabel}`,
            fields: [
              { label: "Provider", value: "Cloudflare Workers" },
              { label: "Worker", value: scriptName },
              {
                label: "Entry file",
                value: `${entry} (${formatBytes(frozen.size)})`,
              },
              {
                label: "Compatibility date",
                value: compatibilityDate ?? "today",
              },
              {
                label: "Content fingerprint",
                value: frozen.fingerprint.slice(0, 16),
              },
              {
                label: "Note",
                value:
                  "Replaces the live script if a Worker with this name exists.",
              },
            ],
            kind: DEPLOY_ACTION_KIND,
            payload: {
              ...(compatibilityDate ? { compatibilityDate } : {}),
              entry,
              fingerprint: frozen.fingerprint,
              provider: "cloudflare_workers",
              scriptName,
              size: frozen.size,
            },
            question: "Deploy this Worker to Cloudflare?",
            toolCallId,
            toolName: "cloudflare.deploy_worker",
          };
        },
        async act(args, signal, toolCallId) {
          const frozen = frozenWorkers.get(toolCallId);
          if (!frozen)
            throw new Error("The approved script is no longer available.");
          const compatibilityDate = optionalCompatibilityDate(args);
          const result = await cloudflare.deployWorker(
            {
              ...(compatibilityDate ? { compatibilityDate } : {}),
              entryName: frozen.entryName,
              moduleContent: frozen.moduleContent,
              scriptName: requiredString(args, "script_name", 63),
            },
            signal,
          );
          return {
            message: `Deployed Cloudflare Worker ${result.scriptName}.`,
            url: result.url,
          };
        },
        cleanup: (toolCallId) => frozenWorkers.delete(toolCallId),
      }),
    );
  }

  if (credentials && status?.vercel.configured) {
    tools.push(
      write({
        description:
          "Deploy a built website folder from a coding workspace to Vercel and return the live deployment address. Defaults to a preview deployment; production must be asked for. Secret files are never uploaded. The person approves the exact file list first.",
        label: "Deploying to Vercel…",
        name: "deploy.vercel",
        properties: {
          directory: directoryProperty(),
          project: workspaceProperty(),
          project_name: {
            description:
              "Vercel project name: lowercase letters, digits, '.', '_' and '-'.",
            maxLength: 100,
            minLength: 1,
            type: "string",
          },
          target: { enum: ["preview", "production"], type: "string" },
        },
        required: ["project_name", "directory"],
        async request(args, toolCallId, signal) {
          const projectName = vercelName(args);
          const target = deployTarget(args);
          const frozen = await freezeDirectory(args, toolCallId, signal);
          const teamId = credentials.status().vercel.teamId;
          return deployRequest({
            destination: `Vercel${teamId ? ` · team ${teamId}` : " · personal account"}`,
            extra: [
              { label: "Project", value: projectName },
              {
                label: "Target",
                value: target === "production" ? "PRODUCTION" : "preview",
              },
            ],
            frozen,
            payload: {
              projectName,
              provider: "vercel",
              target,
              ...(teamId ? { teamId } : {}),
            },
            question:
              target === "production"
                ? "Publish this site to Vercel PRODUCTION?"
                : "Publish this site to Vercel as a preview?",
            toolCallId,
            toolName: "deploy.vercel",
          });
        },
        async act(args, signal, toolCallId) {
          const projectName = vercelName(args);
          const target = deployTarget(args);
          const frozen = takeDirectory(toolCallId);
          const result = await credentials.withVercelToken((token, options) =>
            deployToVercel({
              fetchImplementation,
              files: frozen.collection.files,
              name: projectName,
              signal,
              target,
              token,
              ...(options.teamId ? { teamId: options.teamId } : {}),
            }),
          );
          return {
            message: `Deployed ${frozen.collection.files.length} files to Vercel project ${projectName} (${target}, ${result.readyState ?? "queued"}).`,
            url: result.url,
          };
        },
        cleanup: (toolCallId) => frozenDirectories.delete(toolCallId),
      }),
    );
  }

  if (credentials && status?.netlify.configured) {
    tools.push(
      write({
        description:
          "Deploy a built website folder from a coding workspace to an existing Netlify site and return the live address. Defaults to a draft preview deploy; production must be asked for. Secret files are never uploaded. The person approves the exact file list first.",
        label: "Deploying to Netlify…",
        name: "deploy.netlify",
        properties: {
          directory: directoryProperty(),
          project: workspaceProperty(),
          site_id: {
            description:
              "The Netlify site id (a UUID) or its domain, for example my-site.netlify.app.",
            maxLength: 99,
            minLength: 1,
            type: "string",
          },
          target: { enum: ["preview", "production"], type: "string" },
          title: { maxLength: 100, minLength: 1, type: "string" },
        },
        required: ["site_id", "directory"],
        async request(args, toolCallId, signal) {
          const siteId = netlifySiteId(args);
          const target = deployTarget(args);
          const title = optionalTitle(args);
          const frozen = await freezeDirectory(args, toolCallId, signal);
          return deployRequest({
            destination: "Netlify",
            extra: [
              { label: "Site", value: siteId },
              {
                label: "Target",
                value: target === "production" ? "PRODUCTION" : "draft preview",
              },
              ...(title ? [{ label: "Title", value: title }] : []),
            ],
            frozen,
            payload: {
              provider: "netlify",
              siteId,
              target,
              ...(title ? { title } : {}),
            },
            question:
              target === "production"
                ? "Publish this site to Netlify PRODUCTION?"
                : "Publish this site to Netlify as a draft preview?",
            toolCallId,
            toolName: "deploy.netlify",
          });
        },
        async act(args, signal, toolCallId) {
          const siteId = netlifySiteId(args);
          const target = deployTarget(args);
          const title = optionalTitle(args);
          const frozen = takeDirectory(toolCallId);
          const result = await credentials.withNetlifyToken((token) =>
            deployToNetlify({
              fetchImplementation,
              files: frozen.collection.files,
              signal,
              siteId,
              target,
              token,
              ...(title ? { title } : {}),
            }),
          );
          return {
            message: `Deployed ${frozen.collection.files.length} files to Netlify site ${siteId} (${target}, ${result.state ?? "processing"}).`,
            url: result.url,
          };
        },
        cleanup: (toolCallId) => frozenDirectories.delete(toolCallId),
      }),
    );
  }
  return tools;
}

/* ---------------------------------------------------------------------- */
/* Approval card                                                           */
/* ---------------------------------------------------------------------- */

function deployRequest(input: {
  readonly destination: string;
  readonly extra: readonly ApprovalFieldV1[];
  readonly frozen: FrozenDirectory;
  readonly payload: JsonObject;
  readonly question: string;
  readonly toolCallId: string;
  readonly toolName: string;
}): ToolWriteRequestV1 {
  const { frozen } = input;
  const listed = frozen.collection.files
    .slice(0, MAX_LISTED_FILES)
    .map((file) => `${file.path} (${formatBytes(file.content.byteLength)})`);
  const more = frozen.collection.files.length - listed.length;
  const skipped = describeSkipped(frozen.collection.skipped);
  return {
    destination: input.destination,
    fields: [
      ...input.extra,
      { label: "Folder", value: frozen.directory },
      {
        label: "Files",
        value: `${frozen.collection.files.length} files, ${formatBytes(frozen.totalBytes)}`,
      },
      {
        label: "File list",
        value: `${listed.join("\n")}${more > 0 ? `\n…and ${more} more` : ""}`,
      },
      ...(skipped ? [{ label: "Not uploaded", value: skipped }] : []),
      {
        label: "Content fingerprint",
        value: frozen.fingerprint.slice(0, 16),
      },
    ],
    kind: DEPLOY_ACTION_KIND,
    payload: {
      ...input.payload,
      directory: frozen.directory,
      fileCount: frozen.collection.files.length,
      fingerprint: frozen.fingerprint,
      totalBytes: frozen.totalBytes,
    },
    question: input.question,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
  };
}

function describeSkipped(skipped: readonly DeploySkippedV1[]): string {
  if (skipped.length === 0) return "";
  const labels: Record<DeploySkipReasonV1, string> = {
    dependency_folder: "dependency or tool folders",
    git_metadata: "git data",
    secret_file: "secret files",
    special_file: "special files",
    symlink: "links",
  };
  const counts = new Map<DeploySkipReasonV1, number>();
  for (const item of skipped)
    counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
  const summary = [...counts]
    .map(([reason, count]) => `${count} ${labels[reason]}`)
    .join(", ");
  const names = skipped
    .slice(0, 8)
    .map((item) => item.path)
    .join(", ");
  return `${summary} (${names}${skipped.length > 8 ? ", …" : ""})`;
}

/* ---------------------------------------------------------------------- */
/* Reading the built files safely                                          */
/* ---------------------------------------------------------------------- */

const SECRET_EXTENSIONS = [
  ".jks",
  ".kdbx",
  ".key",
  ".keystore",
  ".p12",
  ".pem",
  ".pfx",
  ".ppk",
  ".tfstate",
];
const SECRET_NAMES = new Set([
  ".aws",
  ".docker",
  ".git-credentials",
  ".gnupg",
  ".htpasswd",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".ssh",
  "credentials",
  "credentials.json",
  "secret.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
]);
const SECRET_PREFIXES = [
  ".dev.vars",
  ".env",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
];
const DEPENDENCY_FOLDERS = new Set([
  ".hg",
  ".netlify",
  ".svn",
  ".vercel",
  ".wrangler",
  "node_modules",
]);

/** Why a path segment must never be uploaded, or undefined if it may be. */
export function deployExclusionReason(
  segment: string,
): DeploySkipReasonV1 | undefined {
  // Windows ignores trailing dots and spaces: ".env." is ".env".
  const name = segment.replace(/[. ]+$/u, "").toLowerCase();
  if (name === ".git") return "git_metadata";
  if (name.includes(":")) return "secret_file";
  if (SECRET_NAMES.has(name)) return "secret_file";
  if (SECRET_PREFIXES.some((prefix) => name.startsWith(prefix)))
    return "secret_file";
  if (SECRET_EXTENSIONS.some((extension) => name.endsWith(extension)))
    return "secret_file";
  if (DEPENDENCY_FOLDERS.has(name)) return "dependency_folder";
  return undefined;
}

/** First exclusion reason for any part of a relative path. */
export function deployPathExclusion(
  path: string,
): DeploySkipReasonV1 | undefined {
  for (const segment of path.split("/")) {
    const reason = deployExclusionReason(segment);
    if (reason) return reason;
  }
  return undefined;
}

/**
 * A safe relative path: forward slashes, no drive, no absolute root, no `..`.
 * `allowRoot` lets "." (the whole workspace) through as "".
 */
export function cleanRelative(value: string, allowRoot: boolean): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 500 ||
    /\p{C}/u.test(value)
  ) {
    throw new TypeError("That path is not valid.");
  }
  const slashed = value.trim().replace(/\\/gu, "/");
  if (
    slashed.startsWith("/") ||
    /^[A-Za-z]:/u.test(slashed) ||
    slashed.startsWith("~")
  ) {
    throw new TypeError(
      "Use a path inside the workspace, not an absolute path.",
    );
  }
  const parts = slashed
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw new TypeError("The path may not leave the workspace folder.");
  }
  if (parts.length === 0 && !allowRoot) {
    throw new TypeError("That path is not valid.");
  }
  return parts.join("/");
}

/**
 * Reads a built folder from a host workspace. Symlinks, secret files, `.git`
 * and dependency folders are skipped (and reported), never followed or sent.
 * A folder over the limits is refused rather than silently trimmed.
 */
export async function collectHostDirectoryFiles(
  rootPath: string,
  relativeDir: string,
  signal?: AbortSignal,
): Promise<DeployCollectionV1> {
  const directory = cleanRelative(relativeDir === "" ? "." : relativeDir, true);
  const reason = deployPathExclusion(directory);
  if (reason) {
    throw new TypeError(
      `"${directory}" is not a folder that can be deployed (${reason.replace("_", " ")}).`,
    );
  }
  const rootReal = await realpath(rootPath);
  const start = resolve(rootReal, ...directory.split("/").filter(Boolean));
  const startStat = await lstat(start).catch(() => undefined);
  if (!startStat) {
    throw new TypeError(`The folder "${directory || "."}" does not exist.`);
  }
  if (startStat.isSymbolicLink() || !startStat.isDirectory()) {
    throw new TypeError(`"${directory || "."}" is not a plain folder.`);
  }
  const startReal = await realpath(start);
  if (!isInside(rootReal, startReal)) {
    throw new TypeError("The folder is outside the workspace.");
  }
  const files: DeployFileV1[] = [];
  const skipped: DeploySkippedV1[] = [];
  let visited = 0;
  let total = 0;
  const skip = (path: string, why: DeploySkipReasonV1) => {
    if (skipped.length < 500) skipped.push({ path, reason: why });
  };
  const walk = async (
    absolute: string,
    prefix: string,
    depth: number,
  ): Promise<void> => {
    if (depth > DEPLOY_LIMITS_V1.maxDepth) {
      throw new TypeError("The folder is nested too deeply to deploy.");
    }
    const entries = (await readdir(absolute, { withFileTypes: true })).sort(
      (left, right) => (left.name < right.name ? -1 : 1),
    );
    for (const entry of entries) {
      if (signal?.aborted) throw new Error("The deploy was cancelled.");
      visited += 1;
      if (visited > DEPLOY_LIMITS_V1.maxVisitedEntries) {
        throw new TypeError(
          "The folder has too many entries. Deploy the built output folder, not the whole project.",
        );
      }
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const why = deployExclusionReason(entry.name);
      if (why) {
        skip(path, why);
        continue;
      }
      if (entry.isSymbolicLink()) {
        skip(path, "symlink");
        continue;
      }
      const full = resolve(absolute, entry.name);
      if (entry.isDirectory()) {
        await walk(full, path, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        skip(path, "special_file");
        continue;
      }
      if (files.length >= DEPLOY_LIMITS_V1.maxFiles) {
        throw new TypeError(
          `The folder has more than ${DEPLOY_LIMITS_V1.maxFiles} files. Deploy the built output folder instead.`,
        );
      }
      const info = await lstat(full);
      if (!info.isFile()) {
        skip(path, "special_file");
        continue;
      }
      if (info.size > DEPLOY_LIMITS_V1.maxFileBytes) {
        throw new TypeError(
          `${path} is larger than ${formatBytes(DEPLOY_LIMITS_V1.maxFileBytes)}, the most one file may be.`,
        );
      }
      total += info.size;
      if (total > DEPLOY_LIMITS_V1.maxTotalBytes) {
        throw new TypeError(
          `The folder is larger than ${formatBytes(DEPLOY_LIMITS_V1.maxTotalBytes)}.`,
        );
      }
      const fileReal = await realpath(full);
      if (!isInside(startReal, fileReal)) {
        skip(path, "symlink");
        continue;
      }
      files.push({ content: await readFile(full), path });
    }
  };
  await walk(startReal, "", 0);
  return { files, skipped };
}

/** One file from a host workspace, with the same protections. */
export async function readHostFile(
  rootPath: string,
  relativePath: string,
): Promise<Buffer> {
  const path = cleanRelative(relativePath, false);
  if (deployPathExclusion(path)) {
    throw new TypeError(`${path} is a protected file and cannot be deployed.`);
  }
  const rootReal = await realpath(rootPath);
  const full = resolve(rootReal, ...path.split("/"));
  const info = await lstat(full).catch(() => undefined);
  if (!info) throw new TypeError(`${path} does not exist.`);
  if (!info.isFile()) throw new TypeError(`${path} is not a plain file.`);
  if (info.size > DEPLOY_LIMITS_V1.maxFileBytes) {
    throw new TypeError(
      `${path} is larger than ${formatBytes(DEPLOY_LIMITS_V1.maxFileBytes)}.`,
    );
  }
  if (!isInside(rootReal, await realpath(full))) {
    throw new TypeError("The file is outside the workspace.");
  }
  return readFile(full);
}

async function collectFiles(
  context: DeployToolContextV1,
  workspaceId: string,
  directory: string,
  signal: AbortSignal | undefined,
): Promise<DeployCollectionV1> {
  if (context.collectDirectoryFiles) {
    const result = await context.collectDirectoryFiles(
      workspaceId,
      directory,
      signal,
    );
    return Array.isArray(result)
      ? { files: result as readonly DeployFileV1[], skipped: [] }
      : (result as DeployCollectionV1);
  }
  const root = context.resolveWorkspaceRoot?.(workspaceId);
  if (!root) {
    throw new TypeError(
      "That workspace has no folder on this computer that can be deployed from. Export the build output to the workspace's host folder first.",
    );
  }
  return collectHostDirectoryFiles(root, directory, signal);
}

async function readEntryFile(
  context: DeployToolContextV1,
  workspaceId: string,
  entry: string,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  if (deployPathExclusion(entry)) {
    throw new TypeError(`${entry} is a protected file and cannot be deployed.`);
  }
  if (context.readWorkspaceFile) {
    const content = await context.readWorkspaceFile(workspaceId, entry, signal);
    if (content.byteLength > DEPLOY_LIMITS_V1.maxFileBytes) {
      throw new TypeError(`${entry} is too large to deploy.`);
    }
    return content;
  }
  const root = context.resolveWorkspaceRoot?.(workspaceId);
  if (!root) {
    throw new TypeError(
      "That workspace has no folder on this computer that can be deployed from.",
    );
  }
  return readHostFile(root, entry);
}

/**
 * Re-applies the exclusions and limits to whatever a collector returned, so a
 * custom collector cannot smuggle a secret file or an oversized upload past
 * the approval card.
 */
function enforceCollection(collection: DeployCollectionV1): DeployCollectionV1 {
  const files: DeployFileV1[] = [];
  const skipped: DeploySkippedV1[] = [...collection.skipped];
  const seen = new Set<string>();
  let total = 0;
  for (const file of collection.files) {
    const path = cleanRelative(file.path, false);
    const reason = deployPathExclusion(path);
    if (reason) {
      skipped.push({ path, reason });
      continue;
    }
    if (seen.has(path)) throw new TypeError(`${path} appears twice.`);
    seen.add(path);
    if (files.length >= DEPLOY_LIMITS_V1.maxFiles) {
      throw new TypeError(
        `A deploy is limited to ${DEPLOY_LIMITS_V1.maxFiles} files.`,
      );
    }
    if (file.content.byteLength > DEPLOY_LIMITS_V1.maxFileBytes) {
      throw new TypeError(
        `${path} is larger than ${formatBytes(DEPLOY_LIMITS_V1.maxFileBytes)}.`,
      );
    }
    total += file.content.byteLength;
    if (total > DEPLOY_LIMITS_V1.maxTotalBytes) {
      throw new TypeError(
        `A deploy is limited to ${formatBytes(DEPLOY_LIMITS_V1.maxTotalBytes)}.`,
      );
    }
    files.push({ content: file.content, path });
  }
  return { files, skipped };
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    path === "" ||
    (!path.startsWith("..") && !isAbsolute(path) && !path.startsWith(sep))
  );
}

function fingerprintOf(files: readonly DeployFileV1[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((left, right) =>
    left.path < right.path ? -1 : 1,
  )) {
    hash.update(`${file.path}\0${digest("sha256", file.content)}\n`);
  }
  return hash.digest("hex");
}

function digest(algorithm: "sha1" | "sha256", content: Uint8Array): string {
  return createHash(algorithm).update(content).digest("hex");
}

/* ---------------------------------------------------------------------- */
/* Vercel                                                                  */
/* ---------------------------------------------------------------------- */

async function deployToVercel(input: {
  readonly fetchImplementation: typeof fetch;
  readonly files: readonly DeployFileV1[];
  readonly name: string;
  readonly signal: AbortSignal | undefined;
  readonly target: "preview" | "production";
  readonly teamId?: string;
  readonly token: string;
}): Promise<{ readonly readyState?: string; readonly url: string }> {
  const query = (extra = ""): string => {
    const parts = [
      ...(input.teamId ? [`teamId=${encodeURIComponent(input.teamId)}`] : []),
      ...(extra ? [extra] : []),
    ];
    return parts.length ? `?${parts.join("&")}` : "";
  };
  const authorization = `Bearer ${input.token}`;
  const manifest = input.files.map((file) => ({
    file: file.path,
    sha: digest("sha1", file.content),
    size: file.content.byteLength,
  }));
  const unique = new Map<string, DeployFileV1>();
  input.files.forEach((file, index) => {
    const sha = manifest[index]!.sha;
    if (!unique.has(sha)) unique.set(sha, file);
  });
  await runPool([...unique], async ([sha, file]) => {
    const response = await providerFetch(
      input.fetchImplementation,
      `${VERCEL_BASE_URL}/v2/files${query()}`,
      {
        body: new Uint8Array(file.content),
        headers: {
          authorization,
          "content-type": "application/octet-stream",
          "x-vercel-digest": sha,
        },
        method: "POST",
      },
      input.signal,
    );
    await requireOk(response, "Vercel");
  });
  const response = await providerFetch(
    input.fetchImplementation,
    `${VERCEL_BASE_URL}/v13/deployments${query("skipAutoDetectionConfirmation=1")}`,
    {
      body: JSON.stringify({
        files: manifest,
        name: input.name,
        projectSettings: { framework: null },
        ...(input.target === "production" ? { target: "production" } : {}),
      }),
      headers: { authorization, "content-type": "application/json" },
      method: "POST",
    },
    input.signal,
  );
  await requireOk(response, "Vercel");
  const body = asRecord(await response.json().catch(() => undefined));
  const host = typeof body.url === "string" ? body.url : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/u.test(host)) {
    throw new Error("Vercel did not return a deployment address.");
  }
  const aliases = Array.isArray(body.alias)
    ? body.alias.filter(
        (alias): alias is string =>
          typeof alias === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/u.test(alias),
      )
    : [];
  const url =
    input.target === "production" && aliases[0]
      ? `https://${aliases[0]}`
      : `https://${host}`;
  return {
    url,
    ...(typeof body.readyState === "string"
      ? { readyState: body.readyState.toLowerCase().slice(0, 32) }
      : {}),
  };
}

/* ---------------------------------------------------------------------- */
/* Netlify                                                                 */
/* ---------------------------------------------------------------------- */

async function deployToNetlify(input: {
  readonly fetchImplementation: typeof fetch;
  readonly files: readonly DeployFileV1[];
  readonly signal: AbortSignal | undefined;
  readonly siteId: string;
  readonly target: "preview" | "production";
  readonly title?: string;
  readonly token: string;
}): Promise<{ readonly state?: string; readonly url: string }> {
  const headers = { authorization: `Bearer ${input.token}` };
  const digests: Record<string, string> = {};
  const byDigest = new Map<string, DeployFileV1>();
  for (const file of input.files) {
    const sha = digest("sha1", file.content);
    digests[`/${file.path}`] = sha;
    if (!byDigest.has(sha)) byDigest.set(sha, file);
  }
  const created = await providerFetch(
    input.fetchImplementation,
    `${NETLIFY_BASE_URL}/sites/${encodeURIComponent(input.siteId)}/deploys${input.title ? `?title=${encodeURIComponent(input.title)}` : ""}`,
    {
      body: JSON.stringify({
        draft: input.target !== "production",
        files: digests,
      }),
      headers: { ...headers, "content-type": "application/json" },
      method: "POST",
    },
    input.signal,
  );
  await requireOk(created, "Netlify");
  const deploy = asRecord(await created.json().catch(() => undefined));
  const deployId = typeof deploy.id === "string" ? deploy.id : "";
  if (!/^[A-Za-z0-9_-]{6,100}$/u.test(deployId)) {
    throw new Error("Netlify did not return a deploy id.");
  }
  const required = new Set(
    Array.isArray(deploy.required)
      ? deploy.required.filter(
          (item): item is string => typeof item === "string",
        )
      : [],
  );
  const uploads = [...byDigest].filter(([sha]) => required.has(sha));
  await runPool(uploads, async ([, file]) => {
    const response = await providerFetch(
      input.fetchImplementation,
      `${NETLIFY_BASE_URL}/deploys/${encodeURIComponent(deployId)}/files/${file.path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`,
      {
        body: new Uint8Array(file.content),
        headers: { ...headers, "content-type": "application/octet-stream" },
        method: "PUT",
      },
      input.signal,
    );
    await requireOk(response, "Netlify");
  });
  const candidate =
    input.target === "production"
      ? (deploy.ssl_url ?? deploy.deploy_ssl_url ?? deploy.url)
      : (deploy.deploy_ssl_url ?? deploy.ssl_url ?? deploy.url);
  if (
    typeof candidate !== "string" ||
    !/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]{0,252}(?:\/\S*)?$/u.test(candidate)
  ) {
    throw new Error("Netlify did not return a site address.");
  }
  return {
    url: candidate,
    ...(typeof deploy.state === "string"
      ? { state: deploy.state.slice(0, 32) }
      : {}),
  };
}

/* ---------------------------------------------------------------------- */
/* HTTP helpers                                                            */
/* ---------------------------------------------------------------------- */

async function providerFetch(
  fetchImplementation: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await fetchImplementation(url, {
      ...init,
      redirect: "manual",
      signal: combined,
    });
  } catch {
    throw new Error(
      signal?.aborted
        ? "The deploy was cancelled."
        : "The deploy service could not be reached or timed out.",
    );
  }
}

async function requireOk(response: Response, label: string): Promise<void> {
  if (response.ok) return;
  const status = response.status;
  if (status === 401 || status === 403) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `${label} rejected the access token (HTTP ${status}). Check it in Settings.`,
    );
  }
  let detail = "";
  try {
    const text = (await response.text()).slice(0, 4_096);
    const body = asRecord(JSON.parse(text) as unknown);
    const nested = asRecord(body.error);
    const message =
      typeof nested.message === "string"
        ? nested.message
        : typeof body.message === "string"
          ? body.message
          : "";
    detail = message.replace(/\p{C}/gu, " ").slice(0, 200);
  } catch {
    // The body was not JSON; the status code is enough.
  }
  throw new Error(
    `${label} refused the request (HTTP ${status}${detail ? `: ${detail}` : ""}).`,
  );
}

async function runPool<T>(
  items: readonly T[],
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failure: unknown;
  await Promise.all(
    Array.from(
      { length: Math.min(UPLOAD_CONCURRENCY, items.length) },
      async () => {
        while (failure === undefined) {
          const index = next++;
          if (index >= items.length) return;
          try {
            await run(items[index]!);
          } catch (error) {
            failure ??= error ?? new Error("An upload failed.");
          }
        }
      },
    ),
  );
  if (failure !== undefined) throw failure;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/* ---------------------------------------------------------------------- */
/* Argument parsing                                                        */
/* ---------------------------------------------------------------------- */

function directoryProperty(): JsonObject {
  return {
    description:
      "The built output folder inside the workspace, for example dist, build, out or public. Use . for the workspace root.",
    maxLength: 500,
    minLength: 1,
    type: "string",
  };
}

function workspaceProperty(): JsonObject {
  return {
    description:
      "Workspace id from code.workspaces. Leave it out for the open workspace.",
    maxLength: 64,
    minLength: 1,
    type: "string",
  };
}

function vercelName(args: JsonObject): string {
  const name = patternArgument(
    args,
    "project_name",
    100,
    /^[a-z0-9][a-z0-9._-]{0,99}$/u,
    "Vercel project names use lowercase letters, digits, '.', '_' and '-'.",
  );
  if (name.includes("---")) {
    throw new TypeError("Vercel project names cannot contain '---'.");
  }
  return name;
}

function netlifySiteId(args: JsonObject): string {
  return patternArgument(
    args,
    "site_id",
    99,
    /^[A-Za-z0-9][A-Za-z0-9.-]{0,98}$/u,
    "Give the Netlify site id (a UUID) or its domain such as my-site.netlify.app.",
  );
}

function deployTarget(args: JsonObject): "preview" | "production" {
  const value = args["target"];
  if (value === undefined) return "preview";
  if (value !== "preview" && value !== "production") {
    throw new TypeError("Tool argument target must be preview or production.");
  }
  return value;
}

function optionalTitle(args: JsonObject): string | undefined {
  const title = optionalString(args, "title", 100);
  if (title && /\p{C}/u.test(title)) {
    throw new TypeError("Tool argument title is invalid.");
  }
  return title;
}

function optionalBranch(args: JsonObject): string | undefined {
  const branch = optionalString(args, "branch", 128);
  if (
    branch !== undefined &&
    (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(branch) ||
      branch.includes("..") ||
      branch.endsWith("/") ||
      branch.endsWith(".lock"))
  ) {
    throw new TypeError("Tool argument branch is invalid.");
  }
  return branch;
}

function optionalCompatibilityDate(args: JsonObject): string | undefined {
  const value = optionalString(args, "compatibility_date", 10);
  if (
    value !== undefined &&
    (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || !Number.isFinite(Date.parse(value)))
  ) {
    throw new TypeError("Compatibility date must look like 2026-01-31.");
  }
  return value;
}

function patternArgument(
  args: JsonObject,
  key: string,
  maxLength: number,
  pattern: RegExp,
  message: string,
): string {
  const value = requiredString(args, key, maxLength);
  if (!pattern.test(value)) throw new TypeError(message);
  return value;
}

function requiredString(
  args: JsonObject,
  key: string,
  maxLength: number,
): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim() || value.length > maxLength)
    throw new TypeError(`Tool argument ${key} is invalid.`);
  return value.trim();
}

function optionalString(
  args: JsonObject,
  key: string,
  maxLength: number,
): string | undefined {
  return args[key] === undefined
    ? undefined
    : requiredString(args, key, maxLength);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MIB).toFixed(1)} MB`;
}

/* ---------------------------------------------------------------------- */
/* Tool plumbing                                                           */
/* ---------------------------------------------------------------------- */

function definition(spec: {
  readonly description: string;
  readonly name: string;
  readonly properties: Properties;
  readonly required: readonly string[];
}) {
  return {
    description: spec.description,
    inputSchema: {
      additionalProperties: false,
      properties: spec.properties,
      ...(spec.required.length ? { required: [...spec.required] } : {}),
      type: "object",
    },
    name: spec.name,
  };
}

/** A tool error the model can act on, with anything token-like removed. */
function failure(error: unknown): TrustedChatToolResultV1 {
  return {
    classification: "internal",
    content: redactSecret(error).message.slice(0, 2_000),
    status: "error",
  };
}

function readTool(maxResultBytes: number) {
  return (spec: {
    readonly description: string;
    readonly label: string;
    readonly name: string;
    readonly properties: Properties;
    readonly required: readonly string[];
    run(args: JsonObject, signal: AbortSignal | undefined): Promise<string>;
  }): TrustedChatToolV1 => ({
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition(spec),
    deriveResultClassification: (record) =>
      record.classification ?? DEPLOY_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: spec.label,
    maxResultBytes,
    name: spec.name,
    async execute(args, signal) {
      try {
        const text = await spec.run(args, signal);
        return {
          classification: DEPLOY_CLASSIFICATION,
          content: text.slice(0, maxResultBytes - 64),
          status: "success",
        };
      } catch (error) {
        return failure(error);
      }
    },
  });
}

function writeTool(gate: ToolWriteGateV1, maxResultBytes: number) {
  return (spec: {
    readonly description: string;
    readonly label: string;
    readonly name: string;
    readonly properties: Properties;
    readonly required: readonly string[];
    request(
      args: JsonObject,
      toolCallId: string,
      signal: AbortSignal | undefined,
    ): Promise<ToolWriteRequestV1>;
    act(
      args: JsonObject,
      signal: AbortSignal | undefined,
      toolCallId: string,
    ): Promise<{ readonly message: string; readonly url?: string }>;
    cleanup?: (toolCallId: string) => void;
  }): TrustedChatToolV1 => ({
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition(spec),
    deriveResultClassification: (record) =>
      record.classification ?? DEPLOY_CLASSIFICATION,
    effectClass: "write",
    isEligible: () => true,
    label: spec.label,
    maxResultBytes,
    name: spec.name,
    async execute(args, signal, metadata) {
      const toolCallId = metadata?.toolCallId;
      if (!toolCallId)
        return failure(new TypeError("A write needs its tool call id."));
      try {
        // Everything is validated, and the files frozen, before anything is
        // shown or recorded.
        let request: ToolWriteRequestV1;
        try {
          request = await spec.request(args, toolCallId, signal);
        } catch (error) {
          return failure(error);
        }
        return writeResult(
          await gate.run(
            request,
            async () => {
              try {
                return await spec.act(args, signal, toolCallId);
              } catch (error) {
                throw redactSecret(error);
              }
            },
            signal,
          ),
        );
      } finally {
        spec.cleanup?.(toolCallId);
      }
    },
  });
}
