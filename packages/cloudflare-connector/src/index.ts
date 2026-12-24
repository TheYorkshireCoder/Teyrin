import { createHash } from "node:crypto";

import {
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertConnectionProfileV1,
  assertResourceGrantV1,
  type CanonicalScopeV2,
  type ConnectionCapabilityManifestV1,
  type ConnectionProfileV1,
  type ConnectorPermissionSnapshotV1,
  type DeveloperConnectorHealthV1,
  type DeveloperReadMethodV1,
  type EvidenceEnvelopeV1,
  type ResourceGrantV1,
  type SnapshotIdentityV1,
} from "@teyrin/contracts";
import {
  createDeveloperConnectorManifestV2,
  developerCapabilityManifestHashV1,
  developerPermissionSnapshotHashV1,
  type DeveloperEvidenceEntryV1,
  type DeveloperEvidenceGenerationV1,
  type DeveloperEvidencePayloadV1,
  type DeveloperIntelligenceRepository,
  type DeveloperReadAuthorityV1,
} from "@teyrin/developer-intelligence";
import { stableJson } from "@teyrin/local-state";

const PROVIDER_ORIGIN = "https://api.cloudflare.com/client/v4";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ITEMS = 500;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 120_000;
const STALE_AFTER_MS = 60 * 60 * 1_000;

export const CLOUDFLARE_READ_METHODS_V1 = [
  "cloudflare.resources.read",
  "cloudflare.workers.snapshot",
  "cloudflare.pages.snapshot",
] as const satisfies readonly DeveloperReadMethodV1[];
export type CloudflareReadMethodV1 =
  (typeof CLOUDFLARE_READ_METHODS_V1)[number];

const manifestSeed = {
  allowedMethods: CLOUDFLARE_READ_METHODS_V1,
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  dataClasses: ["configuration_metadata", "deployment_metadata"],
  deniedCapabilities: [
    "arbitrary.command",
    "cloudflare.deploy",
    "cloudflare.dns.write",
    "cloudflare.secret.read",
    "cloudflare.storage.write",
    "secret.read",
  ],
  id: "manifest_cloudflare_account_read_v1",
  limits: {
    maxItemsPerRequest: MAX_ITEMS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  provider: "cloudflare",
  resourceKinds: [
    "cloudflare_account",
    "cloudflare_pages_project",
    "cloudflare_worker",
    "cloudflare_zone",
  ],
  reviewedAt: "2026-08-14T00:00:00.000Z",
} as const;

export const CLOUDFLARE_CAPABILITY_MANIFEST_V1: ConnectionCapabilityManifestV1 =
  deepFreeze({
    ...manifestSeed,
    manifestHash: developerCapabilityManifestHashV1(manifestSeed),
  });

export const CLOUDFLARE_CONNECTOR_MANIFEST_V2 =
  createDeveloperConnectorManifestV2(CLOUDFLARE_CAPABILITY_MANIFEST_V1, {
    authModes: ["api_token"],
    normalizerVersion: "cloudflare_normalizer_v2",
    reviewedAt: "2026-08-20T00:00:00.000Z",
    transport: "fixed_https",
  });

export interface CloudflareSecretBroker {
  issueCloudflareApiToken(input: {
    readonly accountId: string;
    readonly connectionId: string;
  }): Promise<{ readonly apiToken: string }>;
  revokeCloudflareCredential(connectionId: string): Promise<void>;
  storeCloudflareCredential(input: {
    readonly accountId: string;
    readonly apiToken: string;
    readonly connectionId: string;
  }): Promise<void>;
}

export type CloudflareRecordV1 =
  | {
      readonly accountId: string;
      readonly kind: "account";
    }
  | {
      readonly compatibilityDate?: string;
      readonly compatibilityFlags: readonly string[];
      readonly createdOn?: string;
      readonly kind: "worker";
      readonly modifiedOn?: string;
      readonly name: string;
      readonly routes: readonly string[];
    }
  | {
      readonly createdOn: string;
      readonly deploymentId: string;
      readonly kind: "worker_deployment";
      readonly source: string;
      readonly workerName: string;
    }
  | {
      readonly bindingNames: readonly {
        readonly name: string;
        readonly type: string;
      }[];
      readonly kind: "worker_settings";
      readonly logpushEnabled: boolean;
      readonly observabilityEnabled: boolean;
      readonly workerName: string;
    }
  | {
      readonly compatibilityDate?: string;
      readonly compatibilityFlags: readonly string[];
      readonly createdOn?: string;
      readonly kind: "pages_project";
      readonly name: string;
      readonly productionBranch?: string;
    }
  | {
      readonly createdOn: string;
      readonly deploymentId: string;
      readonly environment: "preview" | "production";
      readonly kind: "pages_deployment";
      readonly projectName: string;
      readonly status: string;
    };

export type CloudflareFetchImplementation = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

/** Bounds on what one approved deploy may upload. */
export const CLOUDFLARE_DEPLOY_LIMITS_V1 = {
  maxFileBytes: 10 * 1024 * 1024,
  maxFiles: 2_000,
  maxTotalBytes: 50 * 1024 * 1024,
  maxWorkerBytes: 10 * 1024 * 1024,
} as const;

export interface CloudflarePagesDeployInputV1 {
  readonly branch?: string;
  /** Default true: create the Pages project when it does not exist. */
  readonly createProjectIfMissing?: boolean;
  readonly files: readonly {
    readonly content: Buffer;
    readonly path: string;
  }[];
  readonly projectName: string;
}

export interface CloudflarePagesDeployResultV1 {
  readonly deploymentId: string;
  readonly environment: "preview" | "production";
  readonly projectName: string;
  readonly url: string;
}

export interface CloudflareWorkerDeployInputV1 {
  readonly compatibilityDate?: string;
  readonly entryName?: string;
  readonly moduleContent: string;
  readonly scriptName: string;
}

export interface CloudflareWorkerDeployResultV1 {
  readonly id: string;
  readonly scriptName: string;
  readonly url: string;
  readonly workersDevUrl?: string;
}

export interface CloudflarePagesProjectSummaryV1 {
  readonly name: string;
  readonly productionBranch?: string;
  readonly url?: string;
}

export interface CloudflareWorkerSummaryV1 {
  readonly modifiedOn?: string;
  readonly name: string;
}

export interface CloudflareProjectListV1 {
  readonly pages: readonly CloudflarePagesProjectSummaryV1[];
  readonly workers: readonly CloudflareWorkerSummaryV1[];
}

export class CloudflareConnectorError extends Error {
  constructor(
    message: string,
    readonly code:
      | "access_denied"
      | "configuration"
      | "invalid_provider_response"
      | "provider_unavailable"
      | "rate_limited"
      | "scope_mismatch",
  ) {
    super(message);
    this.name = "CloudflareConnectorError";
  }
}

export class CloudflareApiTransport {
  readonly #fetch: CloudflareFetchImplementation;
  readonly #operationTimeoutMs: number;
  readonly #timeoutMs: number;

  constructor(
    options: {
      readonly fetchImplementation?: CloudflareFetchImplementation;
      readonly operationTimeoutMs?: number;
      readonly timeoutMs?: number;
    } = {},
  ) {
    this.#fetch =
      options.fetchImplementation ??
      ((input, init) => fetch(input, { ...init, redirect: "manual" }));
    this.#timeoutMs = boundedInteger(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      1,
      120_000,
    );
    this.#operationTimeoutMs = boundedInteger(
      options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS,
      1,
      600_000,
    );
  }

  async read(
    accountIdValue: string,
    apiTokenValue: string,
    method: CloudflareReadMethodV1,
    signal?: AbortSignal,
  ): Promise<readonly CloudflareRecordV1[]> {
    return this.readMany(accountIdValue, apiTokenValue, [method], signal);
  }

  async readMany(
    accountIdValue: string,
    apiTokenValue: string,
    methods: readonly CloudflareReadMethodV1[],
    signal?: AbortSignal,
  ): Promise<readonly CloudflareRecordV1[]> {
    const accountId = identifier(accountIdValue, "account identifier");
    const token = requiredToken(apiTokenValue);
    for (const method of methods) {
      if (!CLOUDFLARE_READ_METHODS_V1.includes(method)) {
        throw new CloudflareConnectorError(
          "Cloudflare method is not approved.",
          "configuration",
        );
      }
    }
    return this.#withinOperation(signal, async (operationSignal) => {
      const records: CloudflareRecordV1[] = [];
      for (const method of methods) {
        assertActive(operationSignal);
        switch (method) {
          case "cloudflare.resources.read":
            await Promise.all([
              this.#request(
                `/accounts/${accountId}/workers/scripts`,
                token,
                operationSignal,
              ),
              this.#request(
                `/accounts/${accountId}/pages/projects?page=1&per_page=1`,
                token,
                operationSignal,
              ),
            ]);
            records.push({ accountId, kind: "account" });
            break;
          case "cloudflare.workers.snapshot":
            records.push(
              ...(await this.#workers(accountId, token, operationSignal)),
            );
            break;
          case "cloudflare.pages.snapshot":
            records.push(
              ...(await this.#pages(accountId, token, operationSignal)),
            );
            break;
        }
      }
      return records;
    });
  }

  /**
   * Pages and Workers names for the account, without the per-project
   * deployment history `cloudflare.pages.snapshot` collects.
   */
  async listProjects(
    accountIdValue: string,
    apiTokenValue: string,
    signal?: AbortSignal,
  ): Promise<CloudflareProjectListV1> {
    const accountId = identifier(accountIdValue, "account identifier");
    const token = requiredToken(apiTokenValue);
    return this.#withinOperation(signal, async (operationSignal) => {
      const [pagesEnvelope, workersEnvelope] = await Promise.all([
        this.#request(
          `/accounts/${accountId}/pages/projects?page=1&per_page=100`,
          token,
          operationSignal,
        ),
        this.#request(
          `/accounts/${accountId}/workers/scripts`,
          token,
          operationSignal,
        ),
      ]);
      const pages = resultArray(pagesEnvelope)
        .slice(0, 100)
        .map((candidate): CloudflarePagesProjectSummaryV1 => {
          const project = record(candidate);
          const subdomain = optionalString(project.subdomain, 253);
          const productionBranch = optionalString(
            project.production_branch,
            256,
          );
          return {
            name: identifier(project.name, "Pages project name"),
            ...(productionBranch ? { productionBranch } : {}),
            ...(subdomain &&
            /^[a-z0-9][a-z0-9.-]*\.pages\.dev$/u.test(subdomain)
              ? { url: `https://${subdomain}` }
              : {}),
          };
        });
      const workers = resultArray(workersEnvelope)
        .slice(0, MAX_ITEMS)
        .map((candidate): CloudflareWorkerSummaryV1 => {
          const worker = record(candidate);
          const modifiedOn = optionalTimestamp(worker.modified_on);
          return {
            name: identifier(worker.id, "Worker name"),
            ...(modifiedOn ? { modifiedOn } : {}),
          };
        });
      return { pages, workers };
    });
  }

  /**
   * Cloudflare Pages "direct upload" of a built site: creates the project
   * when it is missing, then posts the manifest and every file in one
   * multipart request. The token is only ever sent in the Authorization
   * header and never appears in a returned value or an error.
   */
  async deployPagesDirectUpload(
    accountIdValue: string,
    apiTokenValue: string,
    input: CloudflarePagesDeployInputV1,
    signal?: AbortSignal,
  ): Promise<CloudflarePagesDeployResultV1> {
    const accountId = identifier(accountIdValue, "account identifier");
    const token = requiredToken(apiTokenValue);
    const projectName = pagesProjectName(input.projectName);
    const branch =
      input.branch === undefined ? undefined : gitBranchName(input.branch);
    const files = validatedPagesFiles(input.files);
    return this.#withinOperation(signal, async (operationSignal) => {
      const projectPath = `/accounts/${accountId}/pages/projects`;
      if (input.createProjectIfMissing !== false) {
        const existing = await this.#call(
          `${projectPath}/${encodeURIComponent(projectName)}`,
          token,
          operationSignal,
          { method: "GET", tolerateNotFound: true },
        );
        if (!existing) {
          await this.#call(projectPath, token, operationSignal, {
            json: {
              name: projectName,
              production_branch: branch ?? "main",
            },
            method: "POST",
          });
        }
      }
      const manifest: Record<string, string> = {};
      const form = new FormData();
      const appended = new Set<string>();
      for (const file of files) {
        manifest[`/${file.path}`] = file.digest;
        if (appended.has(file.digest)) continue;
        appended.add(file.digest);
        form.append(
          file.digest,
          new Blob([new Uint8Array(file.content)], {
            type: mimeTypeFor(file.path),
          }),
          file.digest,
        );
      }
      form.set("manifest", JSON.stringify(manifest));
      if (branch) form.set("branch", branch);
      const envelope = await this.#call(
        `${projectPath}/${encodeURIComponent(projectName)}/deployments`,
        token,
        operationSignal,
        { body: form, method: "POST" },
      );
      const deployment = record(envelope?.result);
      const url = optionalString(deployment.url, 512);
      if (!url || !/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?:\/\S*)?$/u.test(url))
        throw invalid("Cloudflare did not return a deployment URL.");
      return {
        deploymentId: identifier(deployment.id, "Pages deployment id"),
        environment: enumValue(
          deployment.environment,
          ["preview", "production"],
          "Pages environment",
        ),
        projectName,
        url,
      };
    });
  }

  /** Uploads one ES module as a Worker script (create or replace). */
  async deployWorkerScript(
    accountIdValue: string,
    apiTokenValue: string,
    input: CloudflareWorkerDeployInputV1,
    signal?: AbortSignal,
  ): Promise<CloudflareWorkerDeployResultV1> {
    const accountId = identifier(accountIdValue, "account identifier");
    const token = requiredToken(apiTokenValue);
    const scriptName = workerScriptName(input.scriptName);
    const entryName = workerEntryName(input.entryName ?? "worker.js");
    const compatibilityDate = compatibilityDateValue(
      input.compatibilityDate ?? new Date().toISOString().slice(0, 10),
    );
    if (
      typeof input.moduleContent !== "string" ||
      input.moduleContent.length === 0 ||
      Buffer.byteLength(input.moduleContent, "utf8") >
        CLOUDFLARE_DEPLOY_LIMITS_V1.maxWorkerBytes
    ) {
      throw new CloudflareConnectorError(
        "Worker script is empty or too large.",
        "configuration",
      );
    }
    return this.#withinOperation(signal, async (operationSignal) => {
      const form = new FormData();
      form.set(
        "metadata",
        new Blob(
          [
            JSON.stringify({
              compatibility_date: compatibilityDate,
              main_module: entryName,
            }),
          ],
          { type: "application/json" },
        ),
        "metadata.json",
      );
      form.set(
        entryName,
        new Blob([input.moduleContent], {
          type: "application/javascript+module",
        }),
        entryName,
      );
      const envelope = await this.#call(
        `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}`,
        token,
        operationSignal,
        { body: form, method: "PUT" },
      );
      const result = record(envelope?.result);
      let workersDevUrl: string | undefined;
      try {
        const subdomainEnvelope = await this.#request(
          `/accounts/${accountId}/workers/subdomain`,
          token,
          operationSignal,
        );
        const subdomain = optionalString(
          record(subdomainEnvelope.result).subdomain,
          63,
        );
        if (subdomain && /^[a-z0-9][a-z0-9-]*$/u.test(subdomain))
          workersDevUrl = `https://${scriptName}.${subdomain}.workers.dev`;
      } catch {
        // The account may not have a workers.dev subdomain; the dashboard
        // link below is still correct.
      }
      return {
        id: optionalString(result.id, 253) ?? scriptName,
        scriptName,
        url:
          workersDevUrl ??
          `https://dash.cloudflare.com/${accountId}/workers/services/view/${encodeURIComponent(scriptName)}/production`,
        ...(workersDevUrl ? { workersDevUrl } : {}),
      };
    });
  }

  async #call(
    path: string,
    token: string,
    operationSignal: AbortSignal,
    options: {
      readonly body?: BodyInit;
      readonly json?: unknown;
      readonly method: "GET" | "POST" | "PUT";
      readonly tolerateNotFound?: boolean;
    },
  ): Promise<ApiEnvelope | undefined> {
    if (!path.startsWith("/accounts/") || path.includes("..")) {
      throw new CloudflareConnectorError(
        "Cloudflare request path is invalid.",
        "configuration",
      );
    }
    assertActive(operationSignal);
    const controller = new AbortController();
    const abortFromOperation = () => controller.abort();
    operationSignal.addEventListener("abort", abortFromOperation, {
      once: true,
    });
    const timer = setTimeout(
      () => controller.abort(),
      this.#operationTimeoutMs,
    );
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        authorization: `Bearer ${token}`,
      };
      let body: BodyInit | undefined = options.body;
      if (options.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(options.json);
      }
      const response = await this.#fetch(`${PROVIDER_ORIGIN}${path}`, {
        ...(body === undefined ? {} : { body }),
        headers,
        method: options.method,
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status === 404 && options.tolerateNotFound) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      if ([401, 403].includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        throw new CloudflareConnectorError(
          "Cloudflare denied this request. The API token needs Pages Edit and Workers Scripts Edit permission for this account.",
          "access_denied",
        );
      }
      if (response.status === 429) {
        await response.body?.cancel().catch(() => undefined);
        throw new CloudflareConnectorError(
          "Cloudflare access is rate limited.",
          "rate_limited",
        );
      }
      if (!response.ok) {
        const detail = await providerErrorDetail(response, controller.signal);
        throw new CloudflareConnectorError(
          `Cloudflare rejected the request (HTTP ${response.status}${detail ? `: ${detail}` : ""}).`,
          "provider_unavailable",
        );
      }
      const value = await boundedJson(
        response,
        MAX_RESPONSE_BYTES,
        controller.signal,
      );
      const rawEnvelope = record(value);
      if (rawEnvelope.success !== true || !("result" in rawEnvelope)) {
        throw invalid("Cloudflare response envelope is invalid.");
      }
      return rawEnvelope as unknown as ApiEnvelope;
    } catch (error) {
      if (error instanceof CloudflareConnectorError) throw error;
      throw new CloudflareConnectorError(
        controller.signal.aborted
          ? operationSignal.aborted
            ? "Cloudflare operation was cancelled or timed out."
            : "Cloudflare request timed out."
          : "Cloudflare request failed.",
        "provider_unavailable",
      );
    } finally {
      clearTimeout(timer);
      operationSignal.removeEventListener("abort", abortFromOperation);
    }
  }

  async #workers(
    accountId: string,
    token: string,
    signal: AbortSignal,
  ): Promise<readonly CloudflareRecordV1[]> {
    const envelope = await this.#request(
      `/accounts/${accountId}/workers/scripts`,
      token,
      signal,
    );
    const workers = resultArray(envelope);
    if (workers.length > MAX_ITEMS) throw invalid("Too many Workers.");
    const records: CloudflareRecordV1[] = [];
    for (const candidate of workers) {
      const worker = record(candidate);
      const name = identifier(worker.id, "Worker name");
      records.push({
        compatibilityFlags: stringArray(
          worker.compatibility_flags,
          "compatibility flags",
        ),
        kind: "worker",
        name,
        routes: routePatterns(worker.routes),
        ...(optionalString(worker.compatibility_date, 32)
          ? { compatibilityDate: optionalString(worker.compatibility_date, 32) }
          : {}),
        ...(optionalTimestamp(worker.created_on)
          ? { createdOn: optionalTimestamp(worker.created_on) }
          : {}),
        ...(optionalTimestamp(worker.modified_on)
          ? { modifiedOn: optionalTimestamp(worker.modified_on) }
          : {}),
      });
      const [settingsEnvelope, deploymentsEnvelope] = await Promise.all([
        this.#request(
          `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/script-settings`,
          token,
          signal,
        ),
        this.#request(
          `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/deployments`,
          token,
          signal,
        ),
      ]);
      records.push(normaliseWorkerSettings(name, settingsEnvelope.result));
      const deploymentRoot = record(deploymentsEnvelope.result);
      const deployments = array(deploymentRoot.deployments, "deployments");
      for (const item of deployments.slice(0, 20)) {
        const deployment = record(item);
        records.push({
          createdOn: timestamp(deployment.created_on, "deployment created_on"),
          deploymentId: identifier(deployment.id, "deployment id"),
          kind: "worker_deployment",
          source: boundedString(deployment.source, 64, "deployment source"),
          workerName: name,
        });
      }
    }
    return records;
  }

  async #pages(
    accountId: string,
    token: string,
    signal: AbortSignal,
  ): Promise<readonly CloudflareRecordV1[]> {
    const envelope = await this.#request(
      `/accounts/${accountId}/pages/projects?page=1&per_page=100`,
      token,
      signal,
    );
    const projects = resultArray(envelope);
    if (projects.length > 100) throw invalid("Too many Pages projects.");
    const records: CloudflareRecordV1[] = [];
    for (const candidate of projects) {
      const project = record(candidate);
      const name = identifier(project.name, "Pages project name");
      records.push({
        compatibilityFlags: stringArray(
          project.compatibility_flags,
          "compatibility flags",
        ),
        kind: "pages_project",
        name,
        ...(optionalString(project.compatibility_date, 32)
          ? {
              compatibilityDate: optionalString(project.compatibility_date, 32),
            }
          : {}),
        ...(optionalTimestamp(project.created_on)
          ? { createdOn: optionalTimestamp(project.created_on) }
          : {}),
        ...(optionalString(project.production_branch, 256)
          ? { productionBranch: optionalString(project.production_branch, 256) }
          : {}),
      });
      const deploymentEnvelope = await this.#request(
        `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/deployments?page=1&per_page=20`,
        token,
        signal,
      );
      for (const item of resultArray(deploymentEnvelope)) {
        const deployment = record(item);
        const stage = record(deployment.latest_stage);
        records.push({
          createdOn: timestamp(
            deployment.created_on,
            "Pages deployment created_on",
          ),
          deploymentId: identifier(deployment.id, "Pages deployment id"),
          environment: enumValue(
            deployment.environment,
            ["preview", "production"],
            "Pages environment",
          ),
          kind: "pages_deployment",
          projectName: name,
          status: boundedString(stage.status, 32, "Pages deployment status"),
        });
      }
    }
    return records;
  }

  async #request(
    path: string,
    token: string,
    operationSignal: AbortSignal,
  ): Promise<ApiEnvelope> {
    if (!path.startsWith("/accounts/") || path.includes("..")) {
      throw new CloudflareConnectorError(
        "Cloudflare request path is invalid.",
        "configuration",
      );
    }
    assertActive(operationSignal);
    const controller = new AbortController();
    const abortFromOperation = () => controller.abort();
    operationSignal.addEventListener("abort", abortFromOperation, {
      once: true,
    });
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetch(`${PROVIDER_ORIGIN}${path}`, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
      if ([401, 403, 404].includes(response.status)) {
        throw new CloudflareConnectorError(
          "Cloudflare denied access to the selected account resource.",
          "access_denied",
        );
      }
      if (response.status === 429) {
        throw new CloudflareConnectorError(
          "Cloudflare access is rate limited.",
          "rate_limited",
        );
      }
      if (!response.ok) {
        throw new CloudflareConnectorError(
          "Cloudflare request failed.",
          "provider_unavailable",
        );
      }
      const value = await boundedJson(
        response,
        MAX_RESPONSE_BYTES,
        controller.signal,
      );
      const rawEnvelope = record(value);
      if (rawEnvelope.success !== true || !("result" in rawEnvelope)) {
        throw invalid("Cloudflare response envelope is invalid.");
      }
      return rawEnvelope as unknown as ApiEnvelope;
    } catch (error) {
      if (error instanceof CloudflareConnectorError) throw error;
      throw new CloudflareConnectorError(
        controller.signal.aborted
          ? operationSignal.aborted
            ? "Cloudflare operation was cancelled or timed out."
            : "Cloudflare request timed out."
          : "Cloudflare request failed.",
        "provider_unavailable",
      );
    } finally {
      clearTimeout(timer);
      operationSignal.removeEventListener("abort", abortFromOperation);
    }
  }

  async #withinOperation<T>(
    callerSignal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    if (callerSignal?.aborted) controller.abort();
    else
      callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
    const timer = setTimeout(
      () => controller.abort(),
      this.#operationTimeoutMs,
    );
    try {
      assertActive(controller.signal);
      return await operation(controller.signal);
    } catch (error) {
      if (error instanceof CloudflareConnectorError) throw error;
      if (controller.signal.aborted) {
        throw new CloudflareConnectorError(
          "Cloudflare operation was cancelled or timed out.",
          "provider_unavailable",
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
      callerSignal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

interface ApiEnvelope {
  readonly result: unknown;
  readonly success: true;
}

export class CloudflareConnector {
  readonly #now: () => Date;
  readonly #scope: CanonicalScopeV2;
  readonly #secretBroker: CloudflareSecretBroker;
  readonly #transport: CloudflareApiTransport;

  constructor(options: {
    readonly now?: () => Date;
    readonly scope: CanonicalScopeV2;
    readonly secretBroker: CloudflareSecretBroker;
    readonly transport?: CloudflareApiTransport;
  }) {
    assertCanonicalScopeV2(options.scope, "Cloudflare connector scope");
    this.#scope = options.scope;
    this.#secretBroker = options.secretBroker;
    this.#transport = options.transport ?? new CloudflareApiTransport();
    this.#now = options.now ?? (() => new Date());
  }

  async connectApiToken(
    apiTokenValue: string,
    accountIdValue: string,
  ): Promise<{ readonly profile: ConnectionProfileV1 }> {
    const apiToken = requiredToken(apiTokenValue);
    const accountId = identifier(accountIdValue, "account identifier");
    await this.#transport.read(
      accountId,
      apiToken,
      "cloudflare.resources.read",
    );
    const now = this.#now().toISOString();
    const connectionId = `conn_cf_${sha256(`${scopeKey(this.#scope)}:${accountId}`).slice(0, 32)}`;
    await this.#secretBroker.storeCloudflareCredential({
      accountId,
      apiToken,
      connectionId,
    });
    const profile: ConnectionProfileV1 = {
      authType: "api_token",
      capabilityManifestHash: CLOUDFLARE_CAPABILITY_MANIFEST_V1.manifestHash,
      capabilityManifestId: CLOUDFLARE_CAPABILITY_MANIFEST_V1.id,
      checkedAt: now,
      connectedAt: now,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      createdAt: now,
      displayIdentity: `Cloudflare account ${accountId}`,
      id: connectionId,
      provider: "cloudflare",
      scope: this.#scope,
      status: "connected",
    };
    assertConnectionProfileV1(profile);
    return { profile };
  }

  async inspectAccount(
    connection: ConnectionProfileV1,
    accountIdValue: string,
  ): Promise<ConnectorPermissionSnapshotV1> {
    this.#assertConnection(connection);
    const accountId = identifier(accountIdValue, "account identifier");
    const token = await this.#token(connection.id, accountId);
    await this.#transport.read(accountId, token, "cloudflare.resources.read");
    const checkedAt = this.#now().toISOString();
    const seed = {
      checkedAt,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      providerPermissions: ["Pages Read", "Workers Scripts Read"],
      providerPrincipalId: `cloudflare_account_${accountId}`,
      resourceGrantId: grantId(connection.id, accountId),
      status: "active" as const,
    };
    return { ...seed, hash: developerPermissionSnapshotHashV1(seed) };
  }

  /*
   * Deploy helpers. The API token is issued here, inside main, for exactly one
   * call and is never returned. Callers must have the owner's approval first
   * (the desktop `ToolWriteGate`); the read-only manifest above is unchanged.
   */
  async listProjects(
    connection: ConnectionProfileV1,
    accountIdValue: string,
    signal?: AbortSignal,
  ): Promise<CloudflareProjectListV1> {
    this.#assertConnection(connection);
    const accountId = identifier(accountIdValue, "account identifier");
    const token = await this.#token(connection.id, accountId);
    return this.#transport.listProjects(accountId, token, signal);
  }

  async deployPages(
    connection: ConnectionProfileV1,
    accountIdValue: string,
    input: CloudflarePagesDeployInputV1,
    signal?: AbortSignal,
  ): Promise<CloudflarePagesDeployResultV1> {
    this.#assertConnection(connection);
    const accountId = identifier(accountIdValue, "account identifier");
    const token = await this.#token(connection.id, accountId);
    return this.#transport.deployPagesDirectUpload(
      accountId,
      token,
      input,
      signal,
    );
  }

  async deployWorker(
    connection: ConnectionProfileV1,
    accountIdValue: string,
    input: CloudflareWorkerDeployInputV1,
    signal?: AbortSignal,
  ): Promise<CloudflareWorkerDeployResultV1> {
    this.#assertConnection(connection);
    const accountId = identifier(accountIdValue, "account identifier");
    const token = await this.#token(connection.id, accountId);
    return this.#transport.deployWorkerScript(accountId, token, input, signal);
  }

  /** Identity-only so an interrupted disconnect can always be retried. */
  async revoke(connection: ConnectionProfileV1): Promise<void> {
    this.#assertConnectionIdentity(connection);
    await this.#secretBroker.revokeCloudflareCredential(connection.id);
  }

  async freeze(
    authority: DeveloperReadAuthorityV1,
    signal?: AbortSignal,
  ): Promise<DeveloperEvidenceGenerationV1> {
    this.#assertAuthority(authority);
    const accountId = identifier(
      authority.grant.providerResourceId,
      "account identifier",
    );
    const token = await this.#token(authority.connection.id, accountId);
    const methods = CLOUDFLARE_READ_METHODS_V1.filter((method) =>
      authority.grant.capabilityMethods.includes(method),
    );
    const records = await this.#transport.readMany(
      accountId,
      token,
      methods,
      signal,
    );
    return buildGeneration(authority, accountId, records, this.#now());
  }

  /** Provider, scope and compiled-manifest binding, independent of status. */
  #assertConnectionIdentity(connection: ConnectionProfileV1): void {
    assertConnectionProfileV1(connection);
    if (
      connection.provider !== "cloudflare" ||
      !sameScope(connection.scope, this.#scope) ||
      connection.capabilityManifestHash !==
        CLOUDFLARE_CAPABILITY_MANIFEST_V1.manifestHash
    ) {
      throw new CloudflareConnectorError(
        "Cloudflare connection is outside the canonical workspace scope.",
        "scope_mismatch",
      );
    }
  }

  /** Identity plus an active status. Required before any provider read. */
  #assertConnection(connection: ConnectionProfileV1): void {
    this.#assertConnectionIdentity(connection);
    if (!["connected", "degraded"].includes(connection.status)) {
      throw new CloudflareConnectorError(
        "Cloudflare connection is no longer eligible for provider reads.",
        "scope_mismatch",
      );
    }
  }

  #assertAuthority(authority: DeveloperReadAuthorityV1): void {
    this.#assertConnection(authority.connection);
    assertResourceGrantV1(authority.grant);
    if (
      authority.grant.provider !== "cloudflare" ||
      authority.grant.resourceKind !== "cloudflare_account" ||
      authority.grant.connectionId !== authority.connection.id ||
      authority.manifest.manifestHash !==
        CLOUDFLARE_CAPABILITY_MANIFEST_V1.manifestHash ||
      !sameScope(authority.grant.scope, this.#scope)
    ) {
      throw new CloudflareConnectorError(
        "Cloudflare authority is outside the canonical account scope.",
        "scope_mismatch",
      );
    }
  }

  async #token(connectionId: string, accountId: string): Promise<string> {
    return requiredToken(
      (
        await this.#secretBroker.issueCloudflareApiToken({
          accountId,
          connectionId,
        })
      ).apiToken,
    );
  }
}

export class CloudflareDevelopmentRuntime {
  readonly #connector: CloudflareConnector;
  readonly #now: () => Date;
  readonly #repository: DeveloperIntelligenceRepository;

  constructor(options: {
    readonly connector: CloudflareConnector;
    readonly now?: () => Date;
    readonly repository: DeveloperIntelligenceRepository;
  }) {
    this.#connector = options.connector;
    this.#now = options.now ?? (() => new Date());
    this.#repository = options.repository;
  }

  registerConnection(
    connection: { readonly profile: ConnectionProfileV1 },
    idempotencyKey: string,
  ): ConnectionProfileV1 {
    return this.#repository.upsertConnection(
      connection.profile,
      idempotencyKey,
    );
  }

  async grantAccount(input: {
    readonly accountId: string;
    readonly classificationCeiling: ResourceGrantV1["classificationCeiling"];
    readonly connectionId: string;
    readonly idempotencyKey: string;
  }): Promise<ResourceGrantV1> {
    const connection = this.#repository
      .listConnections()
      .find((candidate) => candidate.id === input.connectionId);
    if (!connection) throw new Error("Cloudflare connection is unavailable.");
    const permission = await this.#connector.inspectAccount(
      connection,
      input.accountId,
    );
    const grant: ResourceGrantV1 = {
      capabilityMethods: [...CLOUDFLARE_READ_METHODS_V1],
      checkedAt: permission.checkedAt,
      classificationCeiling: input.classificationCeiling,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      displayName: `Cloudflare account ${input.accountId}`,
      grantedAt: permission.checkedAt,
      id: permission.resourceGrantId,
      provider: "cloudflare",
      providerResourceId: input.accountId,
      resourceKind: "cloudflare_account",
      scope: connection.scope,
      selectors: [],
      status: "active",
    };
    this.#repository.upsertGrant(grant, `${input.idempotencyKey}_grant`);
    this.#repository.recordPermission(
      permission,
      `${input.idempotencyKey}_permission`,
    );
    return grant;
  }

  async syncAccount(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly idempotencyKey: string;
    readonly signal?: AbortSignal;
  }): Promise<SnapshotIdentityV1> {
    let authority: DeveloperReadAuthorityV1 | undefined;
    for (const method of CLOUDFLARE_READ_METHODS_V1) {
      authority = this.#repository.resolveReadAuthority(
        {
          connectionId: input.connectionId,
          grantId: input.grantId,
          method,
        },
        this.#now(),
      );
    }
    try {
      const generation = await this.#connector.freeze(authority!, input.signal);
      const snapshot = this.#repository.commitEvidenceGeneration(
        generation,
        input.idempotencyKey,
        this.#now(),
      );
      // The snapshot keeps the timestamp of the observation that first created
      // its immutable identity, so health must record this observation instead.
      const observedAt = this.#now().toISOString();
      this.#repository.recordHealth(
        {
          checkedAt: observedAt,
          connectionId: input.connectionId,
          contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
          lastSuccessfulSyncAt: observedAt,
          status: "connected",
        },
        `${input.idempotencyKey}_health`,
      );
      return snapshot;
    } catch (error) {
      if (error instanceof CloudflareConnectorError && authority) {
        this.#recordFailure(
          authority,
          error,
          `${input.idempotencyKey}_failure`,
        );
      }
      throw error;
    }
  }

  #recordFailure(
    authority: DeveloperReadAuthorityV1,
    error: CloudflareConnectorError,
    idempotencyKey: string,
  ): void {
    const checkedAt = this.#now().toISOString();
    if (error.code === "access_denied") {
      this.#repository.revokeGrant(
        authority.grant.id,
        checkedAt,
        `${idempotencyKey}_grant`,
      );
      const seed = {
        checkedAt,
        connectionId: authority.permission.connectionId,
        contractVersion: authority.permission.contractVersion,
        providerPermissions: authority.permission.providerPermissions,
        providerPrincipalId: authority.permission.providerPrincipalId,
        resourceGrantId: authority.permission.resourceGrantId,
        status: "revoked" as const,
      };
      this.#repository.recordPermission(
        { ...seed, hash: developerPermissionSnapshotHashV1(seed) },
        `${idempotencyKey}_permission`,
      );
    }
    const health: DeveloperConnectorHealthV1 = {
      checkedAt,
      connectionId: authority.connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      errorCode:
        error.code === "access_denied"
          ? "access_denied"
          : error.code === "rate_limited"
            ? "rate_limited"
            : error.code === "configuration" || error.code === "scope_mismatch"
              ? "configuration"
              : "invalid_provider_response",
      status: error.code === "rate_limited" ? "rate_limited" : "degraded",
    };
    this.#repository.recordHealth(health, `${idempotencyKey}_health`);
  }
}

function normaliseWorkerSettings(
  workerName: string,
  value: unknown,
): CloudflareRecordV1 {
  const settings = record(value);
  const bindingsValue = settings.bindings;
  const bindingNames = Array.isArray(bindingsValue)
    ? bindingsValue.slice(0, 128).map((candidate) => {
        const binding = record(candidate);
        return {
          name: identifier(binding.name, "binding name"),
          type: boundedString(binding.type, 64, "binding type"),
        };
      })
    : [];
  const observability = isRecord(settings.observability)
    ? settings.observability
    : {};
  return {
    bindingNames,
    kind: "worker_settings",
    logpushEnabled: settings.logpush === true,
    observabilityEnabled: observability.enabled === true,
    workerName,
  };
}

function buildGeneration(
  authority: DeveloperReadAuthorityV1,
  accountId: string,
  records: readonly CloudflareRecordV1[],
  now: Date,
): DeveloperEvidenceGenerationV1 {
  const createdAt = now.toISOString();
  const canonicalRecords = [...records].sort((left, right) =>
    stableJson(left).localeCompare(stableJson(right)),
  );
  const drafts = canonicalRecords.map((item) => {
    const bytes = Buffer.from(stableJson(item), "utf8");
    const hash = sha256Bytes(bytes);
    const payload: DeveloperEvidencePayloadV1 = {
      bytesBase64: bytes.toString("base64"),
      mimeType: "application/json",
      sha256: hash,
      sizeBytes: bytes.byteLength,
    };
    return { hash, item, payload };
  });
  const providerVersion = sha256(stableJson(canonicalRecords));
  const rootHash = sha256(stableJson(drafts.map(({ hash }) => hash).sort()));
  const snapshotId = `snapshot_cf_${sha256(`${authority.grant.id}:${providerVersion}`).slice(0, 32)}`;
  const component = {
    connectionId: authority.connection.id,
    evidenceGeneration: 1,
    evidenceRootHash: rootHash,
    provider: "cloudflare" as const,
    providerResourceVersion: providerVersion,
    resourceGrantId: authority.grant.id,
  };
  const snapshot: SnapshotIdentityV1 = {
    components: [component],
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt,
    id: snapshotId,
    manifestHash: sha256(stableJson([component])),
    scope: authority.connection.scope,
    status: "complete",
  };
  const entries: DeveloperEvidenceEntryV1[] = drafts.map(
    ({ hash, item, payload }, index) => {
      const objectId = `${item.kind}:${"name" in item ? item.name : "deploymentId" in item ? item.deploymentId : accountId}:${index}`;
      const envelope: EvidenceEnvelopeV1 = {
        classification: authority.grant.classificationCeiling,
        connectionId: authority.connection.id,
        contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
        createdAt,
        freshness: {
          generation: 1,
          observedAt: createdAt,
          staleAfter: new Date(now.getTime() + STALE_AFTER_MS).toISOString(),
          state: "fresh",
        },
        hash,
        id: `evidence_cf_${sha256(`${authority.grant.id}:${objectId}:${hash}`).slice(0, 32)}`,
        kind: "deployment",
        locator: {
          contentHash: hash,
          provider: "cloudflare",
          providerObjectId: objectId,
          providerVersion,
          resourceGrantId: authority.grant.id,
          snapshotId,
        },
        mimeType: "application/json",
        payloadRef: `payload_cf_${sha256(`${authority.grant.id}:${hash}`).slice(0, 32)}`,
        permissionSnapshot: authority.permission,
        provider: "cloudflare",
        redactions: [],
        resourceGrantId: authority.grant.id,
        scope: authority.connection.scope,
        sizeBytes: payload.sizeBytes,
        sourceTrust: "external_untrusted",
        truncation: { truncated: false },
      };
      return { envelope, payload };
    },
  );
  return {
    cursors: [
      {
        connectionId: authority.connection.id,
        contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
        cursorRef: `cursor_cf_${providerVersion.slice(0, 32)}`,
        generation: 1,
        id: `cursor_cf_${sha256(`${authority.grant.id}:${providerVersion}`).slice(0, 32)}`,
        resourceGrantId: authority.grant.id,
        scope: authority.connection.scope,
        snapshotId,
        updatedAt: createdAt,
      },
    ],
    entries,
    snapshot,
  };
}

function pagesProjectName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,57}$/u.test(value)) {
    throw new CloudflareConnectorError(
      "Pages project name must be 1 to 58 lowercase letters, digits or hyphens.",
      "configuration",
    );
  }
  return value;
}
function workerScriptName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(value)) {
    throw new CloudflareConnectorError(
      "Worker name must be 1 to 63 lowercase letters, digits or hyphens.",
      "configuration",
    );
  }
  return value;
}
function workerEntryName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.m?js$/u.test(value)
  ) {
    throw new CloudflareConnectorError(
      "Worker entry file name is invalid.",
      "configuration",
    );
  }
  return value;
}
function compatibilityDateValue(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new CloudflareConnectorError(
      "Compatibility date must look like 2026-01-31.",
      "configuration",
    );
  }
  return value;
}
function gitBranchName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(value) ||
    value.includes("..") ||
    value.endsWith("/") ||
    value.endsWith(".lock")
  ) {
    throw new CloudflareConnectorError(
      "Branch name is invalid.",
      "configuration",
    );
  }
  return value;
}
function validatedPagesFiles(
  files: CloudflarePagesDeployInputV1["files"],
): readonly {
  readonly content: Buffer;
  readonly digest: string;
  readonly path: string;
}[] {
  const limits = CLOUDFLARE_DEPLOY_LIMITS_V1;
  if (!Array.isArray(files) || files.length === 0) {
    throw new CloudflareConnectorError(
      "There are no files to deploy.",
      "configuration",
    );
  }
  if (files.length > limits.maxFiles) {
    throw new CloudflareConnectorError(
      `A Pages deploy is limited to ${limits.maxFiles} files.`,
      "configuration",
    );
  }
  const seen = new Set<string>();
  let total = 0;
  return files.map((file) => {
    const path = file.path;
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.length > 1_024 ||
      /[\p{C}\\]/u.test(path) ||
      path.startsWith("/") ||
      path
        .split("/")
        .some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new CloudflareConnectorError(
        "A file path in the deploy is invalid.",
        "configuration",
      );
    }
    if (seen.has(path)) {
      throw new CloudflareConnectorError(
        "The deploy lists the same file twice.",
        "configuration",
      );
    }
    seen.add(path);
    if (
      !Buffer.isBuffer(file.content) ||
      file.content.byteLength > limits.maxFileBytes
    ) {
      throw new CloudflareConnectorError(
        `A deploy file is larger than ${limits.maxFileBytes} bytes.`,
        "configuration",
      );
    }
    total += file.content.byteLength;
    if (total > limits.maxTotalBytes) {
      throw new CloudflareConnectorError(
        `The deploy is larger than ${limits.maxTotalBytes} bytes.`,
        "configuration",
      );
    }
    return {
      content: file.content,
      digest: sha256Bytes(file.content).slice(0, 32),
      path,
    };
  });
}
const MIME_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".gif": "image/gif",
  ".html": "text/html",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".mjs": "text/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};
function mimeTypeFor(path: string): string {
  const dot = path.lastIndexOf(".");
  return (
    (dot >= 0 ? MIME_TYPES[path.slice(dot).toLowerCase()] : undefined) ??
    "application/octet-stream"
  );
}
/** A short provider reason, e.g. "8000000: Project already exists". */
async function providerErrorDetail(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  try {
    const value = record(await boundedJson(response, 64 * 1_024, signal));
    const first = Array.isArray(value.errors) ? value.errors[0] : undefined;
    if (!isRecord(first)) return "";
    const code =
      typeof first.code === "number" && Number.isSafeInteger(first.code)
        ? `${first.code}: `
        : "";
    const message =
      typeof first.message === "string"
        ? first.message.replace(/\p{C}/gu, " ").slice(0, 160)
        : "";
    return message ? `${code}${message}` : "";
  } catch {
    return "";
  }
}

function resultArray(envelope: ApiEnvelope): readonly unknown[] {
  return array(envelope.result, "result");
}
function array(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw invalid(`Cloudflare ${label} is invalid.`);
  return value;
}
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw invalid("Cloudflare object is invalid.");
  return value;
}
function routePatterns(value: unknown): readonly string[] {
  if (value === undefined) return [];
  return array(value, "routes")
    .slice(0, 128)
    .map((item) => {
      const route = record(item);
      return boundedString(route.pattern, 1_024, "route pattern");
    });
}
function stringArray(value: unknown, label: string): readonly string[] {
  if (value === undefined) return [];
  return array(value, label)
    .slice(0, 128)
    .map((item) => boundedString(item, 128, label));
}
function optionalString(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum
    ? value
    : undefined;
}
function optionalTimestamp(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return timestamp(value, "timestamp");
}
function timestamp(value: unknown, label: string): string {
  const result = boundedString(value, 64, label);
  if (!Number.isFinite(Date.parse(result)))
    throw invalid(`${label} is invalid.`);
  return result;
}
function identifier(value: unknown, label: string): string {
  const result = boundedString(value, 253, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(result)) {
    throw new CloudflareConnectorError(`${label} is invalid.`, "configuration");
  }
  return result;
}
function boundedString(value: unknown, maximum: number, label: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > maximum ||
    /\p{C}/u.test(value)
  ) {
    throw invalid(`${label} is invalid.`);
  }
  return value;
}
function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw invalid(`${label} is invalid.`);
  }
  return value as T;
}
function requiredToken(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 8 ||
    value.length > 4_096 ||
    /\s/u.test(value)
  ) {
    throw new CloudflareConnectorError(
      "Cloudflare credential is invalid.",
      "configuration",
    );
  }
  return value;
}
function boundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new CloudflareConnectorError(
      "Cloudflare request limit is invalid.",
      "configuration",
    );
  }
  return value;
}
async function boundedJson(
  response: Response,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw invalid("Cloudflare response exceeds the permitted size.");
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    const cancelReader = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener("abort", cancelReader, { once: true });
    try {
      for (;;) {
        assertActive(signal);
        const chunk = await reader.read();
        assertActive(signal);
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maximumBytes) {
          await reader.cancel().catch(() => undefined);
          throw invalid("Cloudflare response exceeds the permitted size.");
        }
        chunks.push(chunk.value);
      }
    } finally {
      signal.removeEventListener("abort", cancelReader);
    }
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown;
  } catch {
    throw invalid("Cloudflare returned invalid JSON.");
  }
}
function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Cloudflare operation aborted.");
}
function invalid(message: string): CloudflareConnectorError {
  return new CloudflareConnectorError(message, "invalid_provider_response");
}
function grantId(connectionId: string, accountId: string): string {
  return `grant_cf_${sha256(`${connectionId}:${accountId}`).slice(0, 32)}`;
}
function scopeKey(scope: CanonicalScopeV2): string {
  return `${scope.tenantId}:${scope.userId}:${scope.workspaceId}`;
}
function sameScope(left: CanonicalScopeV2, right: CanonicalScopeV2): boolean {
  return scopeKey(left) === scopeKey(right);
}
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>))
      deepFreeze(child);
  }
  return value;
}
