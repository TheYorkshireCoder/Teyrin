import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

import {
  CONNECTOR_DIRECTORY_CATEGORIES_V1,
  CONNECTOR_DIRECTORY_V1,
  assertConnectorDirectoryEntryV1,
  findConnectorDirectoryEntry,
  getConnectorDirectory,
} from "../src/main/connector-directory.js";

const EXPECTED_NATIVE_IDS = [
  "google",
  "microsoft",
  "github",
  "notion",
  "sentry",
] as const;

const EXPECTED_CURATED_MCP_IDS = [
  "slack",
  "linear",
  "jira",
  "confluence",
  "asana",
  "figma",
  "stripe",
  "hubspot",
  "salesforce",
  "airtable",
  "pipedrive",
  "gitlab",
  "todoist",
  "intercom",
  "discord",
  "cloudflare",
  "supabase",
  "vercel",
  "netlify",
  "postgres",
  "context7",
  "paypal",
] as const;

test("CONNECTOR_DIRECTORY_V1 contains all curated connectors with valid schema metadata", () => {
  assert.ok(
    CONNECTOR_DIRECTORY_V1.length >= 48,
    `Expected at least 48 connectors, got ${CONNECTOR_DIRECTORY_V1.length}`,
  );
  assert.equal(Object.isFrozen(CONNECTOR_DIRECTORY_V1), true);

  const ids = new Set<string>();
  for (const entry of CONNECTOR_DIRECTORY_V1) {
    assert.doesNotThrow(() => assertConnectorDirectoryEntryV1(entry));
    assert.equal(
      ids.has(entry.id),
      false,
      `Duplicate connector id ${entry.id}`,
    );
    ids.add(entry.id);
    assert.equal(Object.isFrozen(entry), true);
  }

  for (const nativeId of EXPECTED_NATIVE_IDS) {
    const found = findConnectorDirectoryEntry(nativeId);
    assert.ok(found, `Missing native connector ${nativeId}`);
    assert.equal(found.kind, "native");
  }

  for (const mcpId of EXPECTED_CURATED_MCP_IDS) {
    const found = findConnectorDirectoryEntry(mcpId);
    assert.ok(found, `Missing curated MCP connector ${mcpId}`);
    assert.notEqual(found.kind, "native");
  }

  // Spot-check required official hosted MCP endpoints (migrated off dead/legacy SSE).
  assert.equal(
    findConnectorDirectoryEntry("linear")?.endpointUrl,
    "https://mcp.linear.app/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("jira")?.endpointUrl,
    "https://mcp.atlassian.com/v1/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("confluence")?.endpointUrl,
    "https://mcp.atlassian.com/v1/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("asana")?.endpointUrl,
    "https://mcp.asana.com/v2/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("figma")?.endpointUrl,
    "https://mcp.figma.com/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("stripe")?.endpointUrl,
    "https://mcp.stripe.com",
  );
  assert.equal(
    findConnectorDirectoryEntry("hubspot")?.endpointUrl,
    "https://mcp.hubspot.com",
  );
  assert.equal(
    findConnectorDirectoryEntry("todoist")?.endpointUrl,
    "https://ai.todoist.net/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("intercom")?.endpointUrl,
    "https://mcp.intercom.com/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("cloudflare")?.endpointUrl,
    "https://mcp.cloudflare.com/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("supabase")?.endpointUrl,
    "https://mcp.supabase.com/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("vercel")?.endpointUrl,
    "https://mcp.vercel.com",
  );
  assert.equal(
    findConnectorDirectoryEntry("netlify")?.endpointUrl,
    "https://mcp.netlify.com/mcp",
  );
  assert.equal(
    findConnectorDirectoryEntry("context7")?.endpointUrl,
    "https://mcp.context7.com/mcp/oauth",
  );
  assert.equal(
    findConnectorDirectoryEntry("paypal")?.endpointUrl,
    "https://mcp.paypal.com/mcp",
  );

  // Servers whose sign-in has no dynamic client registration (checked live
  // 8 December 2026) are flagged and hidden by default.
  for (const id of ["slack", "hubspot", "asana"] as const) {
    const entry = findConnectorDirectoryEntry(id);
    assert.ok(entry, `Missing ${id}`);
    assert.equal(entry.authAvailability, "requires_registered_app");
    assert.equal(entry.oneClickSupported, false);
    assert.equal(entry.hiddenByDefault, true);
    assert.equal(entry.verifiedByTeyrin, false);
    assert.ok(entry.healthCheckUrl?.startsWith("https://"));
  }

  // Verified streamable HTTP endpoints expose verifiedByTeyrin & healthCheckUrl.
  for (const id of [
    "stripe",
    "zapier",
    "jira",
    "confluence",
    "linear",
    "vercel",
  ] as const) {
    const entry = findConnectorDirectoryEntry(id);
    assert.equal(entry?.verifiedByTeyrin, true);
    assert.equal(entry?.oneClickSupported, true);
    assert.equal(entry?.healthCheckUrl, entry?.endpointUrl);
  }

  // Stdio entries never use unpinned npx -y or archived server-postgres.
  const discord = findConnectorDirectoryEntry("discord");
  assert.deepEqual(discord?.args, ["mcp-discord@1.5.3"]);
  assert.equal(discord?.oneClickSupported, false);
  const postgres = findConnectorDirectoryEntry("postgres");
  assert.deepEqual(postgres?.args, ["@bytebase/dbhub@2.1.0", "--readonly"]);
  assert.equal(postgres?.oneClickSupported, false);
  assert.equal(
    JSON.stringify(CONNECTOR_DIRECTORY_V1).includes("server-postgres"),
    false,
  );

  // Every declared category has at least one connector.
  for (const category of CONNECTOR_DIRECTORY_CATEGORIES_V1) {
    assert.ok(
      getConnectorDirectory({ category }).length > 0,
      `Expected at least one connector in category ${category}`,
    );
  }
});

test("browser-first providers use their published endpoints and retain native Sentry", () => {
  for (const [id, url] of Object.entries({
    airtable: "https://mcp.airtable.com/mcp",
    pipedrive: "https://mcp.pipedrive.ai/mcp",
    gitlab: "https://gitlab.com/api/v4/mcp",
    context7: "https://mcp.context7.com/mcp/oauth",
    vercel: "https://mcp.vercel.com",
    netlify: "https://mcp.netlify.com/mcp",
    sentry: "https://mcp.sentry.dev/mcp",
  })) {
    const item = findConnectorDirectoryEntry(id);
    assert.equal(item?.kind, id === "sentry" ? "native" : "mcp_remote_oauth");
    assert.equal(item?.endpointUrl, url);
    assert.equal(item?.healthCheckUrl, url);
    assert.equal(item?.oneClickSupported, true);
  }
});

test("getConnectorDirectory filters by category, kind, popularOnly, includeHidden, oneClickOnly, and search query", () => {
  assert.equal(getConnectorDirectory().length, CONNECTOR_DIRECTORY_V1.length);

  const visibleDefault = getConnectorDirectory({ includeHidden: false });
  assert.ok(visibleDefault.every((entry) => entry.hiddenByDefault !== true));
  assert.equal(
    visibleDefault.some((entry) => entry.id === "slack"),
    false,
  );

  const oneClick = getConnectorDirectory({ oneClickOnly: true });
  assert.ok(oneClick.every((entry) => entry.oneClickSupported !== false));
  assert.equal(
    oneClick.some((entry) => entry.id === "asana"),
    false,
  );
  assert.equal(
    oneClick.some((entry) => entry.id === "stripe"),
    true,
  );

  const popular = getConnectorDirectory({ popularOnly: true });
  assert.ok(popular.length > 0);
  assert.ok(popular.every((entry) => entry.popular));

  const devOAuth = getConnectorDirectory({
    category: "developer",
    kind: "mcp_remote_oauth",
  });
  assert.ok(devOAuth.some((entry) => entry.id === "cloudflare"));
  assert.ok(devOAuth.some((entry) => entry.id === "supabase"));
  assert.ok(devOAuth.every((entry) => entry.category === "developer"));

  const sqlSearch = getConnectorDirectory({ query: "sql" });
  assert.ok(sqlSearch.some((entry) => entry.id === "postgres"));
});

test("assertConnectorDirectoryEntryV1 rejects insecure, unpinned npx -y, or malformed entries", () => {
  const validBase = {
    authAvailability: "ready" as const,
    authHint: "Sign in via browser.",
    category: "developer" as const,
    description: "Test connector description.",
    docsUrl: "https://example.com/docs",
    endpointUrl: "https://mcp.example.com/mcp",
    healthCheckUrl: "https://mcp.example.com/mcp",
    id: "example",
    kind: "mcp_remote_oauth" as const,
    logoKey: "example",
    name: "Example",
    oneClickSupported: true,
    popular: false,
    tagline: "Example connector",
    verifiedByTeyrin: true,
  };
  assert.doesNotThrow(() => assertConnectorDirectoryEntryV1(validBase));

  assert.throws(
    () =>
      assertConnectorDirectoryEntryV1({
        ...validBase,
        endpointUrl: "http://mcp.example.com/mcp",
      }),
    /HTTPS/u,
  );
  assert.throws(
    () =>
      assertConnectorDirectoryEntryV1({
        ...validBase,
        healthCheckUrl: "http://mcp.example.com/mcp",
      }),
    /HTTPS/u,
  );
  assert.throws(
    () =>
      assertConnectorDirectoryEntryV1({
        ...validBase,
        endpointUrl: undefined,
      }),
    /requires an HTTPS endpointUrl/u,
  );
  assert.throws(
    () =>
      assertConnectorDirectoryEntryV1({
        ...validBase,
        category: "unknown_category",
      }),
    /category is invalid/u,
  );
  assert.throws(
    () =>
      assertConnectorDirectoryEntryV1({
        ...validBase,
        authAvailability: "bogus",
      }),
    /authAvailability is invalid/u,
  );
  assert.throws(
    () =>
      assertConnectorDirectoryEntryV1({
        ...validBase,
        command: undefined,
        endpointUrl: undefined,
        healthCheckUrl: undefined,
        kind: "mcp_stdio",
      }),
    /command/u,
  );
  assert.throws(
    () =>
      assertConnectorDirectoryEntryV1({
        ...validBase,
        args: ["-y", "mcp-discord"],
        command: "npx",
        endpointUrl: undefined,
        healthCheckUrl: undefined,
        kind: "mcp_stdio",
      }),
    /npx -y/u,
  );
  assert.throws(
    () =>
      assertConnectorDirectoryEntryV1({
        ...validBase,
        args: ["mcp-discord@latest"],
        command: "npx",
        endpointUrl: undefined,
        healthCheckUrl: undefined,
        kind: "mcp_stdio",
      }),
    /pin an exact package version/u,
  );
});

test("scripts/check-connectors-health.mjs supports --dry-run, --mock, and fails on 410 dead endpoints", () => {
  const repoRoot = join(__dirname, "..", "..", "..", "..");
  const scriptPath = join(repoRoot, "scripts", "check-connectors-health.mjs");

  const dryRunJson = execFileSync(
    process.execPath,
    [scriptPath, "--dry-run", "--json"],
    { encoding: "utf8" },
  );
  const dryRunReport = JSON.parse(dryRunJson) as {
    dryRun: boolean;
    ok: boolean;
    results: { id: string; primaryUrl: string }[];
    total: number;
  };
  assert.equal(dryRunReport.dryRun, true);
  assert.equal(dryRunReport.ok, true);
  assert.ok(dryRunReport.total >= 15);
  assert.equal(
    dryRunReport.results.find((item) => item.id === "asana")?.primaryUrl,
    "https://mcp.asana.com/v2/mcp",
  );
  assert.equal(
    dryRunReport.results.find((item) => item.id === "jira")?.primaryUrl,
    "https://mcp.atlassian.com/v1/mcp",
  );

  const mockJson = execFileSync(
    process.execPath,
    [scriptPath, "--mock", "--json"],
    { encoding: "utf8" },
  );
  const mockReport = JSON.parse(mockJson) as {
    deadCount: number;
    ok: boolean;
    okCount: number;
    total: number;
  };
  assert.equal(mockReport.ok, true);
  assert.equal(mockReport.deadCount, 0);
  assert.equal(mockReport.okCount, mockReport.total);

  // Dead 410 endpoint exits non-zero.
  assert.throws(() => {
    execFileSync(
      process.execPath,
      [scriptPath, "--mock", "--mock-dead=asana", "--json"],
      { encoding: "utf8", stdio: "pipe" },
    );
  });
});

test("Connections Findings 3 & 10: Figma and Canva report approval required, and renderer fallback has no Spotify or unpinned npx -y", async () => {
  const { readFileSync } = await import("node:fs");
  const figma = findConnectorDirectoryEntry("figma");
  const canva = findConnectorDirectoryEntry("canva");
  assert.equal(figma?.authAvailability, "requires_registered_app");
  assert.equal(figma?.oneClickSupported, false);
  assert.equal(canva?.authAvailability, "requires_registered_app");
  assert.equal(canva?.oneClickSupported, false);

  const fallbackPath = join(
    process.cwd(),
    "src",
    "renderer",
    "components",
    "settings",
    "connector-directory-data.ts",
  );
  const fallbackSource = readFileSync(fallbackPath, "utf8");
  assert.equal(fallbackSource.includes("mcp.spotify.com"), false);
  assert.equal(fallbackSource.includes("server-postgres"), false);
  assert.equal(fallbackSource.includes("discord-mcp"), false);
  assert.equal(fallbackSource.includes("mcp.asana.com/sse"), false);
  assert.equal(fallbackSource.includes("mcp.atlassian.com/v1/sse"), false);
  assert.equal(fallbackSource.includes("@bytebase/dbhub@2.1.0"), true);
  assert.equal(fallbackSource.includes("mcp-discord@1.5.3"), true);
});
