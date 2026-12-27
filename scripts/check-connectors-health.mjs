import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_TIMEOUT_MS = 8_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_CONCURRENCY = 4;
const DEAD_HTTP_STATUSES = new Set([404, 410]);

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONNECTOR_DIRECTORY_PATH = join(
  scriptDirectory,
  "..",
  "apps",
  "desktop",
  "src",
  "main",
  "connector-directory.ts",
);

/**
 * Extracts remote MCP connector entries with HTTPS endpoints from
 * `connector-directory.ts` without requiring a TypeScript build step.
 */
export function parseRemoteMcpDirectoryEntries(source) {
  const arrayStart = source.indexOf("const RAW_CONNECTOR_DIRECTORY_V1");
  if (arrayStart < 0) {
    throw new Error(
      "Could not locate RAW_CONNECTOR_DIRECTORY_V1 in connector-directory.ts.",
    );
  }
  const openBracket = source.indexOf("[", arrayStart);
  const closeArray = source.indexOf("\n];", openBracket);
  if (openBracket < 0 || closeArray < 0) {
    throw new Error(
      "Could not parse RAW_CONNECTOR_DIRECTORY_V1 array boundaries.",
    );
  }
  const body = source.slice(openBracket + 1, closeArray);
  const objectBlocks = extractTopLevelObjects(body);
  const entries = [];

  for (const block of objectBlocks) {
    const id = extractStringField(block, "id");
    const name = extractStringField(block, "name");
    // Sentry has both a native project connector and a hosted OAuth endpoint.
    const declaredKind = extractStringField(block, "kind");
    const kind =
      id === "sentry" && declaredKind === "native"
        ? "mcp_remote_oauth"
        : declaredKind;
    const endpointUrl = extractStringField(block, "endpointUrl");
    const healthCheckUrl = extractStringField(block, "healthCheckUrl");
    const authAvailability = extractStringField(block, "authAvailability");
    const oneClickSupported = extractBooleanField(block, "oneClickSupported");
    const hiddenByDefault = extractBooleanField(block, "hiddenByDefault");
    const verifiedByTeyrin = extractBooleanField(block, "verifiedByTeyrin");
    const probeUrl = healthCheckUrl ?? endpointUrl;
    if (!id || !name || !kind || !probeUrl) continue;
    if (kind !== "mcp_remote_oauth" && kind !== "mcp_remote_token") continue;
    entries.push({
      authAvailability: authAvailability ?? "ready",
      endpointUrl: endpointUrl ?? probeUrl,
      healthCheckUrl: probeUrl,
      hiddenByDefault: hiddenByDefault === true,
      id,
      kind,
      name,
      oneClickSupported: oneClickSupported !== false,
      verifiedByTeyrin: verifiedByTeyrin === true,
    });
  }

  if (entries.length === 0) {
    throw new Error(
      "No remote MCP connector endpoints were found in connector-directory.ts.",
    );
  }
  return entries;
}

/**
 * Builds the ordered probe URLs (primary MCP endpoint + RFC 9728 / RFC 8414
 * well-known OAuth metadata endpoints) for a remote MCP connector entry.
 */
export function buildProbeUrls(entry) {
  const target = new URL(entry.healthCheckUrl || entry.endpointUrl);
  if (target.protocol !== "https:" || target.username || target.password) {
    throw new Error(
      `Connector "${entry.id}" has a non-HTTPS or credentialed probe URL.`,
    );
  }
  const trimmedPath = target.pathname.replace(/\/+$/u, "");
  const protectedResourceUrls =
    trimmedPath && trimmedPath !== "/"
      ? [
          `${target.origin}/.well-known/oauth-protected-resource${trimmedPath}`,
          `${target.origin}/.well-known/oauth-protected-resource`,
        ]
      : [`${target.origin}/.well-known/oauth-protected-resource`];
  const authorizationServerUrl = `${target.origin}/.well-known/oauth-authorization-server`;
  return {
    authorizationServerUrl,
    primaryUrl: target.toString(),
    protectedResourceUrls,
  };
}

/**
 * Probes one remote MCP connector endpoint and, for OAuth connectors, its
 * `.well-known/oauth-protected-resource` and `.well-known/oauth-authorization-server`
 * metadata documents with bounded timeouts.
 */
export async function probeConnectorEndpoint(entry, options = {}) {
  const fetchImpl = options.fetchImplementation ?? fetch;
  const timeoutMs = clampTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const plan = buildProbeUrls(entry);
  const startedAt = Date.now();

  if (options.dryRun) {
    return {
      authAvailability: entry.authAvailability,
      dead: false,
      durationMs: 0,
      id: entry.id,
      kind: entry.kind,
      name: entry.name,
      oauthDiscovery:
        entry.kind === "mcp_remote_oauth"
          ? {
              authorizationServerUrl: plan.authorizationServerUrl,
              protectedResourceUrls: plan.protectedResourceUrls,
              status: "skipped_dry_run",
            }
          : undefined,
      oneClickSupported: entry.oneClickSupported,
      primaryUrl: plan.primaryUrl,
      status: "dry_run",
      verifiedByTeyrin: entry.verifiedByTeyrin,
    };
  }

  let primaryHttpStatus;
  let primaryError;
  try {
    const response = await fetchImpl(plan.primaryUrl, {
      headers: {
        accept: "application/json, text/event-stream",
        "user-agent": "Teyrin-Connector-HealthCheck/1.0",
      },
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    primaryHttpStatus = response.status;
    await response.body?.cancel?.().catch(() => undefined);
  } catch (error) {
    primaryError =
      error instanceof Error ? error.message : "Network probe failed.";
  }

  let oauthDiscovery;
  if (entry.kind === "mcp_remote_oauth") {
    oauthDiscovery = await probeOAuthMetadata(plan, fetchImpl, timeoutMs);
  }

  const dead =
    primaryHttpStatus !== undefined &&
    DEAD_HTTP_STATUSES.has(primaryHttpStatus);
  const healthy =
    !dead &&
    primaryHttpStatus !== undefined &&
    primaryHttpStatus >= 200 &&
    primaryHttpStatus < 500;

  return {
    authAvailability: entry.authAvailability,
    dead,
    durationMs: Date.now() - startedAt,
    ...(primaryError ? { error: primaryError } : {}),
    ...(primaryHttpStatus !== undefined
      ? { httpStatus: primaryHttpStatus }
      : {}),
    id: entry.id,
    kind: entry.kind,
    name: entry.name,
    ...(oauthDiscovery ? { oauthDiscovery } : {}),
    oneClickSupported: entry.oneClickSupported,
    primaryUrl: plan.primaryUrl,
    status: dead ? "dead" : healthy ? "ok" : "warn",
    verifiedByTeyrin: entry.verifiedByTeyrin,
  };
}

/**
 * Runs the connector directory health check end-to-end.
 */
export async function runConnectorHealthCheck(options = {}) {
  const directoryPath =
    options.directoryPath ?? DEFAULT_CONNECTOR_DIRECTORY_PATH;
  const source = await readFile(directoryPath, "utf8");
  const entries = parseRemoteMcpDirectoryEntries(source);
  const fetchImpl = options.mock
    ? createMockFetch(options.mockDeadIds ?? [])
    : (options.fetchImplementation ?? fetch);
  const concurrency = Math.max(
    1,
    Math.min(8, Number(options.concurrency ?? DEFAULT_CONCURRENCY)),
  );
  const timeoutMs = clampTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const results = new Array(entries.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < entries.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await probeConnectorEndpoint(entries[current], {
        dryRun: options.dryRun === true,
        fetchImplementation: fetchImpl,
        timeoutMs,
      });
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, entries.length) }, () =>
      worker(),
    ),
  );

  const deadCount = results.filter((item) => item.dead).length;
  const warnCount = results.filter((item) => item.status === "warn").length;
  const okCount = results.filter((item) => item.status === "ok").length;
  const dryRunCount = results.filter(
    (item) => item.status === "dry_run",
  ).length;

  return {
    checkedAt: new Date().toISOString(),
    deadCount,
    dryRun: options.dryRun === true,
    dryRunCount,
    mock: options.mock === true,
    ok: deadCount === 0,
    okCount,
    results,
    total: results.length,
    warnCount,
  };
}

async function probeOAuthMetadata(plan, fetchImpl, timeoutMs) {
  let prmStatus;
  let prmUrl;
  let authServerOrigin;

  for (const candidate of plan.protectedResourceUrls) {
    try {
      const response = await fetchImpl(candidate, {
        headers: {
          accept: "application/json",
          "user-agent": "Teyrin-Connector-HealthCheck/1.0",
        },
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      prmStatus = response.status;
      prmUrl = candidate;
      if (response.ok) {
        const parsed = await safeReadJson(response);
        if (
          parsed &&
          Array.isArray(parsed.authorization_servers) &&
          typeof parsed.authorization_servers[0] === "string"
        ) {
          authServerOrigin = parsed.authorization_servers[0];
        }
        break;
      }
      await response.body?.cancel?.().catch(() => undefined);
    } catch {
      // Try next candidate or fall back to origin authorization server metadata.
    }
  }

  let asUrl = plan.authorizationServerUrl;
  if (authServerOrigin) {
    try {
      const parsed = new URL(authServerOrigin);
      if (parsed.protocol === "https:") {
        const trimmed = parsed.pathname.replace(/\/+$/u, "");
        asUrl =
          trimmed && trimmed !== "/"
            ? `${parsed.origin}/.well-known/oauth-authorization-server${trimmed}`
            : `${parsed.origin}/.well-known/oauth-authorization-server`;
      }
    } catch {
      // Fall back to origin authorization server URL.
    }
  }

  let asStatus;
  let supportsDcr = false;
  let supportsClientIdMetadata = false;
  try {
    const response = await fetchImpl(asUrl, {
      headers: {
        accept: "application/json",
        "user-agent": "Teyrin-Connector-HealthCheck/1.0",
      },
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    asStatus = response.status;
    if (response.ok) {
      const parsed = await safeReadJson(response);
      if (parsed) {
        supportsDcr = typeof parsed.registration_endpoint === "string";
        supportsClientIdMetadata =
          parsed.client_id_metadata_document_supported === true;
      }
    } else {
      await response.body?.cancel?.().catch(() => undefined);
    }
  } catch {
    // Non-fatal metadata fetch failure; primary endpoint status determines liveness.
  }

  return {
    ...(asStatus !== undefined ? { authorizationServerStatus: asStatus } : {}),
    authorizationServerUrl: asUrl,
    ...(prmStatus !== undefined ? { protectedResourceStatus: prmStatus } : {}),
    ...(prmUrl ? { protectedResourceUrl: prmUrl } : {}),
    supportsClientIdMetadata,
    supportsDcr,
  };
}

function createMockFetch(deadIds) {
  const deadSet = new Set(deadIds.map((value) => value.toLowerCase()));
  return async (input) => {
    const url = String(input);
    const parsed = new URL(url);
    const matchesDead = [...deadSet].some(
      (id) =>
        parsed.hostname.toLowerCase().includes(id) ||
        parsed.pathname.toLowerCase().includes(id),
    );
    if (matchesDead && !parsed.pathname.includes(".well-known")) {
      return new Response("Gone", { status: 410 });
    }
    if (parsed.pathname.includes("/.well-known/oauth-protected-resource")) {
      return new Response(
        JSON.stringify({
          authorization_servers: [parsed.origin],
          resource: url,
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    if (parsed.pathname.includes("/.well-known/oauth-authorization-server")) {
      return new Response(
        JSON.stringify({
          authorization_endpoint: `${parsed.origin}/oauth/authorize`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ["S256"],
          issuer: parsed.origin,
          registration_endpoint: `${parsed.origin}/oauth/register`,
          token_endpoint: `${parsed.origin}/oauth/token`,
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    return new Response("Unauthorized", { status: 401 });
  };
}

async function safeReadJson(response) {
  try {
    const text = await response.text();
    if (text.length > 64 * 1024) return undefined;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function extractTopLevelObjects(arrayBody) {
  const blocks = [];
  let depth = 0;
  let start = -1;
  let inString = null;
  let escaped = false;

  for (let i = 0; i < arrayBody.length; i += 1) {
    const ch = arrayBody[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inString = ch;
      continue;
    }
    if (ch === "/" && arrayBody[i + 1] === "/") {
      const nl = arrayBody.indexOf("\n", i);
      i = nl < 0 ? arrayBody.length : nl;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        blocks.push(arrayBody.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return blocks;
}

function extractStringField(block, fieldName) {
  const match = new RegExp(
    `\\b${fieldName}\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"`,
    "u",
  ).exec(block);
  return match ? match[1] : undefined;
}

function extractBooleanField(block, fieldName) {
  const match = new RegExp(`\\b${fieldName}\\s*:\\s*(true|false)\\b`, "u").exec(
    block,
  );
  return match ? match[1] === "true" : undefined;
}

function clampTimeout(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_TIMEOUT_MS;
  return Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, Math.floor(numeric)),
  );
}

function parseCliArgs(argv) {
  let dryRun = false;
  let mock = false;
  let json = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const mockDeadIds = [];

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--mock") {
      mock = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = clampTimeout(arg.slice("--timeout-ms=".length));
    } else if (arg.startsWith("--mock-dead=")) {
      const raw = arg.slice("--mock-dead=".length);
      for (const id of raw
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)) {
        mockDeadIds.push(id);
      }
    }
  }
  return { dryRun, json, mock, mockDeadIds, timeoutMs };
}

function formatReport(report) {
  const lines = [
    `Connector health check (${report.dryRun ? "dry-run" : report.mock ? "mock" : "live"}) — ${report.total} remote MCP endpoints`,
  ];
  for (const item of report.results) {
    const statusLabel = item.status.toUpperCase().padEnd(7, " ");
    const httpPart =
      item.httpStatus !== undefined ? `HTTP ${item.httpStatus}` : item.status;
    const authPart = item.oauthDiscovery
      ? item.oauthDiscovery.status === "skipped_dry_run"
        ? `prm=${item.oauthDiscovery.protectedResourceUrls[0]}`
        : `prm=${item.oauthDiscovery.protectedResourceStatus ?? "n/a"} as=${item.oauthDiscovery.authorizationServerStatus ?? "n/a"} dcr=${item.oauthDiscovery.supportsDcr} cimd=${item.oauthDiscovery.supportsClientIdMetadata}`
      : "token/open";
    const availTag = item.oneClickSupported ? "1-click" : item.authAvailability;
    lines.push(
      `  [${statusLabel}] ${item.id.padEnd(12, " ")} ${item.primaryUrl} (${httpPart}; ${availTag}; ${authPart})${item.error ? ` — ${item.error}` : ""}`,
    );
  }
  lines.push(
    `Summary: total=${report.total} ok=${report.okCount} dryRun=${report.dryRunCount} warn=${report.warnCount} dead=${report.deadCount}`,
  );
  return lines.join("\n");
}

const isMainModule =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = await runConnectorHealthCheck(cli);
  if (cli.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  if (!report.ok) {
    console.error(
      `Connector health check failed: ${report.deadCount} dead (404/410) endpoint(s) detected.`,
    );
    process.exitCode = 1;
  }
}
