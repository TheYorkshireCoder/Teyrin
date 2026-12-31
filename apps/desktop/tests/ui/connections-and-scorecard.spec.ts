import { expect, test } from "@playwright/test";

test("Connections app directory renders 25+ SVG brand logos, filters by category & search, handles Google OAuth recovery, and connects curated MCP apps", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: {
      googleConfigure: unknown[];
      mcpAdd: unknown[];
      mcpOAuth: unknown[];
    } = {
      googleConfigure: [],
      mcpAdd: [],
      mcpOAuth: [],
    };
    let googleOAuthStatus: {
      clientIdPreview?: string;
      hasClientSecret: boolean;
      hasCustomClientId: boolean;
    } = {
      hasClientSecret: false,
      hasCustomClientId: false,
    };
    let mcpServers: Array<{
      enabled: boolean;
      envNames: string[];
      headerNames: string[];
      id: string;
      name: string;
      status: "error" | "off" | "ready" | "waiting";
      target: string;
      tools: string[];
      transport: "http" | "stdio";
    }> = [];

    (window as unknown as Record<string, unknown>).__connProbe = calls;

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        connections: {
          list: async () => [],
        },
        connectors: {
          catalogue: async () => [],
        },
        developer: {
          getState: async () => null,
          onDeviceCode: () => () => undefined,
          refreshState: async () => null,
        },
        google: {
          // The real secret is typed in main's secure key window; the page
          // only asks for it with enterSecret.
          configureOAuth: async (input: {
            clientId: string;
            enterSecret?: boolean;
          }) => {
            calls.googleConfigure.push({
              hasSecret: input.enterSecret === true,
              clientId: input.clientId,
            });
            googleOAuthStatus = {
              clientIdPreview: `${input.clientId.slice(0, 8)}…`,
              hasClientSecret: input.enterSecret === true,
              hasCustomClientId: true,
            };
            return googleOAuthStatus;
          },
          connect: async () => {
            throw new Error(
              "Google requires a Client Secret for Desktop sign-in. Open Google setup in Connections and enter your Google OAuth Client ID and Client Secret.",
            );
          },
          disconnect: async () => ({ resources: [] }),
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => googleOAuthStatus,
          refresh: async () => ({ resources: [] }),
        },
        mcp: {
          add: async (server: {
            name: string;
            transport: "http" | "stdio";
            url?: string;
            command?: string;
          }) => {
            calls.mcpAdd.push(server);
            const created = {
              enabled: true,
              envNames: [],
              headerNames: server.transport === "http" ? ["Authorization"] : [],
              id: `mcp-${mcpServers.length + 1}`,
              name: server.name,
              status: "ready" as const,
              target: server.url ?? server.command ?? "local",
              tools: ["docs.lookup"],
              transport: server.transport,
            };
            mcpServers = [...mcpServers, created];
            return created;
          },
          addWithToken: async (input: {
            headerName?: string;
            name: string;
            url: string;
          }) => {
            // Main opens the secure key window; the renderer never holds
            // the token.
            calls.mcpAdd.push({ ...input, secureToken: true });
            const created = {
              enabled: true,
              envNames: [],
              headerNames: [input.headerName ?? "Authorization"],
              id: `mcp-${mcpServers.length + 1}`,
              name: input.name,
              status: "ready" as const,
              target: input.url,
              tools: ["docs.lookup"],
              transport: "http" as const,
            };
            mcpServers = [...mcpServers, created];
            return created;
          },
          connectOAuth: async (input: {
            name: string;
            url: string;
            clientId?: string;
          }) => {
            calls.mcpOAuth.push(input);
            mcpServers = [
              ...mcpServers,
              {
                enabled: true,
                envNames: [],
                headerNames: [],
                id: "mcp-linear-1",
                name: input.name,
                status: "ready",
                target: input.url,
                tools: ["linear.list_issues", "linear.create_issue"],
                transport: "http",
              },
            ];
            return { connected: true, serverId: "mcp-linear-1" };
          },
          list: async () => mcpServers,
          remove: async (id: string) => {
            mcpServers = mcpServers.filter((s) => s.id !== id);
            return mcpServers;
          },
          setEnabled: async (id: string, enabled: boolean) => {
            mcpServers = mcpServers.map((s) =>
              s.id === id ? { ...s, enabled } : s,
            );
            return mcpServers;
          },
          test: async () => mcpServers,
        },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: true,
            connections: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();

  await expect(
    page.getByRole("heading", { name: "Connections" }),
  ).toBeVisible();
  await expect(page.getByTestId("connected-count")).toHaveText(
    "Let Teyrin work with your email, calendar, files and apps.",
  );

  // 1. All 30 separated apps render with crisp SVG brand logos (dead Spotify removed);
  //    verified/one-click apps are front-and-center while requires_registered_app
  //    connectors start tucked under the expandable Custom app connectors section.
  const rows = page.locator("article.conn-row");
  await expect(rows).toHaveCount(30);
  await expect(page.locator("svg[data-brand-logo]")).toHaveCount(30);
  await expect(page.locator('svg[data-brand-logo="gmail"]')).toBeVisible();
  await expect(
    page.locator('svg[data-brand-logo="google_calendar"]').first(),
  ).toBeVisible();
  await expect(
    page.locator('svg[data-brand-logo="google_drive"]'),
  ).toBeVisible();
  await expect(page.locator('svg[data-brand-logo="linear"]')).toBeVisible();
  await expect(page.locator('svg[data-brand-logo="figma"]')).toBeVisible();
  // Stripe now offers one-click sign-in; HubSpot still needs your own app.
  await expect(page.locator('svg[data-brand-logo="stripe"]')).toBeVisible();
  await expect(page.locator('svg[data-brand-logo="hubspot"]')).toBeHidden();

  const customAppsSummary = page.locator("details.conn-custom-apps > summary");
  await expect(customAppsSummary).toContainText(
    "More that take some setting up",
  );
  await customAppsSummary.click();
  await expect(page.locator('svg[data-brand-logo="hubspot"]')).toBeVisible();
  await customAppsSummary.click();
  await expect(page.locator('svg[data-brand-logo="hubspot"]')).toBeHidden();

  // 2. Category filtering & search across separated apps
  const filterGroup = page.getByRole("group", {
    name: "Filter connections by category",
  });
  await filterGroup.getByRole("button", { name: "Deploys" }).click();
  await expect(rows).toHaveCount(3);
  await expect(
    page.locator('article[data-connector-id="cloudflare"]'),
  ).toBeVisible();
  await expect(
    page.locator('article[data-connector-id="netlify"]'),
  ).toBeVisible();
  await expect(
    page.locator('article[data-connector-id="vercel"]'),
  ).toBeVisible();

  await filterGroup.getByRole("button", { name: "Mail & Calendar" }).click();
  await expect(rows).toHaveCount(7);
  await expect(
    page.locator('article[data-connector-id="gmail"]'),
  ).toBeVisible();
  await expect(
    page.locator('article[data-connector-id="outlook_personal"]'),
  ).toBeVisible();

  await filterGroup.getByRole("button", { name: "All" }).click();
  const search = page.getByLabel("Filter apps");
  await search.fill("Figma");
  await expect(rows).toHaveCount(1);
  await expect(
    page.locator('article[data-connector-id="figma"]'),
  ).toBeVisible();
  await search.fill("");
  await expect(rows).toHaveCount(30);

  // 3. Google error recovery & custom OAuth Client ID/Secret drawer
  const googleCard = page.locator('article[data-connector-id="google_drive"]');
  await googleCard.getByRole("button", { name: "Connect" }).click();
  const googleDrawer = googleCard.getByRole("region", {
    name: "Google Drive setup",
  });
  await expect(googleDrawer).toBeVisible();
  await expect(googleDrawer.getByRole("alert")).toContainText(
    "Google requires a Client Secret for Desktop sign-in.",
  );
  await googleDrawer
    .getByLabel("Google OAuth Client ID")
    .fill("12345678-desktop.apps.googleusercontent.com");
  // No secret field on the page: the secret goes in the secure key window.
  await expect(googleDrawer.locator('input[type="password"]')).toHaveCount(0);
  await googleDrawer.getByLabel(/Also add the Client Secret/u).check();
  await googleDrawer.getByRole("button", { name: "Save credentials" }).click();
  await expect(
    page.getByText(
      /Google OAuth credentials saved securely in (Windows Credential Storage|your Mac's Keychain-protected storage)\./,
    ),
  ).toBeVisible();
  await expect(googleDrawer).toContainText("Client Secret saved");

  // 4. 1-Click MCP OAuth connect sheet (Linear)
  const linearCard = page.locator('article[data-connector-id="linear"]');
  await linearCard.getByRole("button", { name: "Connect" }).click();
  const linearDrawer = linearCard.getByRole("region", {
    name: "Linear setup",
  });
  await expect(linearDrawer).toBeVisible();
  await linearDrawer
    .getByRole("button", { name: "Connect with browser sign-in" })
    .click();
  await expect(
    page.getByText("Linear connected via browser sign-in."),
  ).toBeVisible();
  await expect(page.getByTestId("connected-count")).toHaveText("1 connected");
  await expect(
    linearCard.getByRole("button", { name: "Manage" }),
  ).toBeVisible();

  // 5. Token-based MCP connect sheet (Context7)
  const context7Card = page.locator('article[data-connector-id="context7"]');
  await context7Card.getByRole("button", { name: "Connect" }).click();
  const context7Drawer = context7Card.getByRole("region", {
    name: "Context7 setup",
  });
  await expect(context7Drawer).toBeVisible();
  await expect(
    context7Drawer.getByRole("button", {
      name: "Connect with browser sign-in",
    }),
  ).toBeVisible();
  await context7Drawer
    .getByRole("button", { name: "Use public access or API key" })
    .click();
  await expect(context7Drawer.getByLabel("MCP server URL")).toHaveValue(
    "https://mcp.context7.com/mcp",
  );
  // The token is typed in Teyrin's secure key window, not in the drawer.
  await expect(context7Drawer.locator('input[type="password"]')).toHaveCount(0);
  await expect(context7Drawer.getByLabel(/Needs an API token/u)).toBeChecked();
  await context7Drawer.getByRole("button", { name: "Save & connect" }).click();
  await expect(page.getByTestId("connected-count")).toHaveText("2 connected");

  const probe = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__connProbe,
  );
  expect(probe).toMatchObject({
    googleConfigure: [
      {
        clientId: "12345678-desktop.apps.googleusercontent.com",
        hasSecret: true,
      },
    ],
    mcpAdd: [expect.objectContaining({ name: "Context7", secureToken: true })],
    mcpOAuth: [
      {
        name: "Linear",
        url: "https://mcp.linear.app/mcp",
      },
    ],
  });
});

test("How your models are doing shows results, a verdict, and a folded-away way to start again", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let rows = [
      {
        avgCostUsd: 0,
        avgLatencyMs: 1800,
        lastUsedAt: "2026-11-27T15:00:00.000Z",
        modelId: "sonnet",
        modelLabel: "Claude Sonnet",
        providerId: "claude-cli",
        rating: "Great value",
        regenerations: 1,
        reliabilityPct: 96,
        requests: 25,
        retries: 0,
        topTaskKinds: ["coding", "general"],
        totalCostUsd: 0,
        undos: 0,
      },
      {
        avgCostUsd: 0.014,
        avgLatencyMs: 850,
        lastUsedAt: "2026-11-27T14:30:00.000Z",
        modelId: "gpt-6.2-sol",
        modelLabel: "GPT-6.2 Sol",
        providerId: "openai",
        rating: "Fast",
        regenerations: 0,
        reliabilityPct: 90,
        requests: 10,
        retries: 1,
        topTaskKinds: ["quick"],
        totalCostUsd: 0.14,
        undos: 1,
      },
      {
        avgCostUsd: 0,
        avgLatencyMs: 80,
        lastUsedAt: "2026-11-27T14:30:00.000Z",
        modelId: "never-used",
        modelLabel: "Never Used",
        providerId: "openrouter",
        rating: "Needs attention",
        regenerations: 0,
        reliabilityPct: 0,
        requests: 0,
        retries: 0,
        topTaskKinds: [],
        totalCostUsd: 0,
        undos: 0,
      },
    ];
    let resetCalls = 0;
    (window as unknown as Record<string, unknown>).__scorecardResets = () =>
      resetCalls;

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        models: {
          listLocalClis: async () => [],
          resetScorecard: async () => {
            resetCalls += 1;
            rows = [];
          },
          scorecard: async () => rows,
        },
        provider: {
          getState: async () => ({
            configured: true,
            endpoint: "https://api.openai.com/v1",
            model: "gpt-6.2-sol",
            profiles: [],
            provider: "OpenAI",
            researchConfigured: false,
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  await page
    .getByRole("group", { name: "Models & Keys sections" })
    .getByRole("button", { name: "How they are doing" })
    .click();

  const scorecard = page.getByRole("region", {
    name: "How your models are doing",
  });
  await expect(scorecard).toBeVisible();
  await expect(scorecard).toContainText("Claude Sonnet");
  await expect(scorecard).toContainText("96%");
  await expect(scorecard).toContainText("1.8s");
  await expect(scorecard).toContainText("$0");
  await expect(scorecard).toContainText("Great value");

  await expect(scorecard).toContainText("GPT-6.2 Sol");
  // A model Teyrin only tried out is counted, not marked as failing.
  await expect(scorecard).not.toContainText("Never Used");
  await expect(scorecard).not.toContainText("Needs attention");
  await expect(scorecard).toContainText(
    "Teyrin has also tried out 1 model you have not used yet.",
  );
  await expect(scorecard).toContainText("0.85s");
  await expect(scorecard).toContainText("$0.14");
  await expect(scorecard).toContainText("Fast");

  const clear = scorecard.getByRole("button", { name: "Clear results" });
  await expect(clear).toBeHidden();
  await scorecard.getByText("Trying new models", { exact: true }).click();
  await clear.click();
  await expect(scorecard).toContainText("Nothing yet.");

  const resets = await page.evaluate(() =>
    (
      window as unknown as { __scorecardResets: () => number }
    ).__scorecardResets(),
  );
  expect(resets).toBe(1);
});

test("R2 #8: Cached Connections render immediately with quiet Refreshing indicator while live probes settle in background", async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "teyrin:connections-cache:v1",
      JSON.stringify({
        cachedAt: new Date().toISOString(),
        connectedIds: ["github", "linear"],
        identities: {
          github: "@founder-cached",
          linear: "2 tools",
        },
        mcpServers: [
          {
            enabled: true,
            id: "mcp-linear-cached",
            name: "Linear",
            status: "ready",
            target: "https://mcp.linear.app/mcp",
            toolCount: 2,
            transport: "http",
          },
        ],
        needsAttentionIds: [],
        version: 1,
      }),
    );

    const delay = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        connections: {
          list: async () => {
            await delay(600);
            return [
              {
                connectionId: "conn-gh-1",
                displayIdentity: "@founder-live",
                lifecycle: "ready",
                provider: "github",
              },
            ];
          },
        },
        connectors: {
          catalogue: async () => [],
        },
        developer: {
          getState: async () => {
            await delay(600);
            return null;
          },
          onDeviceCode: () => () => undefined,
          refreshState: async () => null,
        },
        google: {
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => ({
            hasClientSecret: false,
            hasCustomClientId: false,
          }),
          refresh: async () => ({ resources: [] }),
        },
        mcp: {
          list: async () => {
            await delay(600);
            return [];
          },
        },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: false,
            connections: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();

  // Instant cached render: immediately shows "2 connected" and quiet "Refreshing…" without blocking skeleton
  await expect(page.getByTestId("connected-count")).toContainText(
    "2 connected",
  );
  await expect(page.getByTestId("connections-refreshing")).toContainText(
    "Refreshing…",
  );
  await expect(page.getByText("Checking connections…")).toHaveCount(0);
  await expect(
    page.locator('article[data-connector-id="github"]'),
  ).toContainText("@founder-cached");

  // Once live probes finish (~600ms), UI seamlessly updates to live state and hides "Refreshing…"
  await expect(page.getByTestId("connected-count")).toHaveText("1 connected");
  await expect(page.getByTestId("connections-refreshing")).toHaveCount(0);
  await expect(
    page.locator('article[data-connector-id="github"]'),
  ).toContainText("@founder-live");

  // Persisted cache is secret-free and reflects live state
  const persisted = await page.evaluate(() =>
    window.localStorage.getItem("teyrin:connections-cache:v1"),
  );
  expect(persisted).not.toBeNull();
  const parsed = JSON.parse(persisted!);
  expect(parsed.version).toBe(1);
  expect(parsed.connectedIds).toEqual(["github"]);
  expect(parsed.identities).toEqual({ github: "@founder-live" });
  expect(persisted).not.toMatch(/Bearer|token|secret|password/i);
});

test("R2 #9: Official MCP Registry browser searches remote HTTPS servers, labels Verified vs Unverified, and prefills Add custom connector", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: {
      browseQueries: unknown[];
      mcpAdd: unknown[];
    } = {
      browseQueries: [],
      mcpAdd: [],
    };
    let mcpServers: Array<{
      enabled: boolean;
      envNames: string[];
      headerNames: string[];
      id: string;
      name: string;
      status: "error" | "off" | "ready" | "waiting";
      target: string;
      tools: string[];
      transport: "http" | "stdio";
    }> = [];

    (window as unknown as Record<string, unknown>).__registryProbe = calls;

    const allRegistryServers = [
      {
        description: "Official hosted Linear MCP server for issues and cycles.",
        endpointUrl: "https://mcp.linear.app/mcp",
        id: "app.linear/mcp",
        name: "Linear",
        teyrinConnectorId: "linear",
        transport: "http" as const,
        verifiedByTeyrin: true,
        version: "1.2.0",
      },
      {
        description: "Community remote documentation lookup server over HTTPS.",
        endpointUrl: "https://mcp.community-docs.example/mcp",
        id: "community/docs-server",
        name: "Community / Docs",
        transport: "http" as const,
        verifiedByTeyrin: false,
        version: "0.4.1",
      },
    ];

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        connections: { list: async () => [] },
        connectors: { catalogue: async () => [] },
        developer: {
          getState: async () => null,
          onDeviceCode: () => () => undefined,
          refreshState: async () => null,
        },
        google: {
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => ({
            hasClientSecret: false,
            hasCustomClientId: false,
          }),
          refresh: async () => ({ resources: [] }),
        },
        mcp: {
          connectOAuth: async (input: { name: string; url: string }) => {
            if (
              input.name !== "Community Docs" ||
              input.url !== "https://mcp.community-docs.example/mcp"
            )
              throw new Error("Unexpected server");
            throw new Error("Browser consent cancelled");
          },
          add: async (server: {
            name: string;
            transport: "http" | "stdio";
            url?: string;
          }) => {
            calls.mcpAdd.push(server);
            const created = {
              enabled: true,
              envNames: [],
              headerNames: [],
              id: `mcp-reg-${mcpServers.length + 1}`,
              name: server.name,
              status: "ready" as const,
              target: server.url ?? "remote",
              tools: ["docs.search"],
              transport: server.transport,
            };
            mcpServers = [...mcpServers, created];
            return created;
          },
          browseRegistry: async (input?: string | { query?: string }) => {
            calls.browseQueries.push(input ?? "");
            const q = (typeof input === "string" ? input : (input?.query ?? ""))
              .trim()
              .toLowerCase();
            const servers = q
              ? allRegistryServers.filter((srv) =>
                  `${srv.name} ${srv.description} ${srv.endpointUrl}`
                    .toLowerCase()
                    .includes(q),
                )
              : allRegistryServers;
            return {
              cached: false,
              fetchedAt: new Date().toISOString(),
              filteredOutCount: 3,
              offlineFallback: false,
              servers,
              sourceUrl: "https://registry.modelcontextprotocol.io/v0/servers",
            };
          },
          list: async () => mcpServers,
          remove: async (id: string) => {
            mcpServers = mcpServers.filter((s) => s.id !== id);
            return mcpServers;
          },
          setEnabled: async (id: string, enabled: boolean) => {
            mcpServers = mcpServers.map((s) =>
              s.id === id ? { ...s, enabled } : s,
            );
            return mcpServers;
          },
          test: async () => mcpServers,
        },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: false,
            connections: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();

  // The registry waits under "For developers"
  await page.getByText("For developers", { exact: true }).click();
  const toggleBtn = page.getByTestId("toggle-mcp-registry");
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
  await toggleBtn.click();
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "true");

  // Both Verified by Teyrin and Unverified community server badges appear
  const verifiedRow = page.locator(
    'li[data-registry-server-id="app.linear/mcp"]',
  );
  const unverifiedRow = page.locator(
    'li[data-registry-server-id="community/docs-server"]',
  );
  await expect(verifiedRow).toBeVisible();
  await expect(verifiedRow).toContainText("Verified by Teyrin");
  await expect(unverifiedRow).toBeVisible();
  await expect(unverifiedRow).toContainText("Unverified community server");

  // Search filters through browseRegistry
  const registrySearch = page.getByLabel("Search official MCP Registry");
  await registrySearch.fill("Community");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(unverifiedRow).toBeVisible();
  await expect(verifiedRow).toHaveCount(0);

  // One-click Add custom connector prefill with caution note for unverified server
  await unverifiedRow
    .getByRole("button", { name: "Add custom connector" })
    .click();
  const prefillDrawer = page.getByTestId("registry-prefill-drawer");
  await expect(prefillDrawer).toBeVisible();
  await expect(prefillDrawer).toContainText("Unverified community server");
  await expect(prefillDrawer.getByLabel("Connector name")).toHaveValue(
    "Community Docs",
  );
  await expect(prefillDrawer.getByLabel("Remote MCP server URL")).toHaveValue(
    "https://mcp.community-docs.example/mcp",
  );

  // The same browser-first form also preserves the unauthenticated route.
  await expect(
    prefillDrawer.getByRole("button", { name: "Sign in & connect" }),
  ).toBeInViewport();
  await prefillDrawer
    .getByRole("button", { name: "Sign in & connect" })
    .click();
  await expect(prefillDrawer.getByRole("alert")).toContainText(
    "Browser consent cancelled",
  );
  await expect(prefillDrawer.getByLabel("Remote MCP server URL")).toHaveValue(
    "https://mcp.community-docs.example/mcp",
  );
  await prefillDrawer.getByRole("radio", { name: /API key/ }).click();
  // Submit prefilled connector
  await prefillDrawer.getByRole("button", { name: "Add connector" }).click();
  await expect(
    page.getByText("Community Docs added to your active connectors."),
  ).toBeVisible();
  await expect(page.getByTestId("connected-count")).toHaveText("1 connected");

  const probe = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__registryProbe,
  );
  expect(probe).toMatchObject({
    mcpAdd: [
      {
        name: "Community Docs",
        transport: "http",
        url: "https://mcp.community-docs.example/mcp",
      },
    ],
  });
});

test("Claude Code Local Connectors (Opt-in) defaults OFF, shows compliance notice, lists connectors on toggle, handles uninstalled CLI, and stays overlap-free at 944x615", async ({
  page,
}) => {
  await page.setViewportSize({ width: 944, height: 615 });
  await page.addInitScript(() => {
    let claudeEnabled = false;
    const toggleCalls: boolean[] = [];
    const complianceNotice =
      "Uses your unmodified local claude CLI interactively on this PC. Never extracts OAuth tokens, never runs unattended/scheduled or for shared guests, and routes write/send permissions through Teyrin's approval cards.";
    const localConnectors = [
      { name: "github-local", status: "Connected", transport: "stdio" },
      { name: "linear-cli", status: "Ready", transport: "http" },
    ];

    (window as unknown as Record<string, unknown>).__claudeMcpCalls =
      toggleCalls;

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        connections: { list: async () => [] },
        connectors: {
          catalogue: async () => [],
          getClaudeCliMcp: async () => ({
            cliInstalled: true,
            complianceNotice,
            connectors: claudeEnabled ? localConnectors : [],
            enabled: claudeEnabled,
          }),
          setClaudeCliMcp: async (enabled: boolean) => {
            toggleCalls.push(enabled);
            claudeEnabled = enabled;
            return {
              cliInstalled: true,
              complianceNotice,
              connectors: claudeEnabled ? localConnectors : [],
              enabled: claudeEnabled,
            };
          },
        },
        developer: {
          getState: async () => null,
          onDeviceCode: () => () => undefined,
          refreshState: async () => null,
        },
        google: {
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => ({
            hasClientSecret: false,
            hasCustomClientId: false,
          }),
          refresh: async () => ({ resources: [] }),
        },
        mcp: { list: async () => [] },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: false,
            connections: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();

  const card = page.getByTestId("claude-cli-mcp-card");
  await expect(card).toBeHidden();
  await page.getByText("For developers", { exact: true }).click();
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible();
  await expect(
    card.getByRole("heading", {
      name: "Connections from Claude Code",
    }),
  ).toBeVisible();

  // Default OFF and Anthropic compliance notice visible
  const toggle = card.getByRole("switch", {
    name: "Use them in Teyrin",
  });
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(page.getByTestId("claude-cli-mcp-notice")).toContainText(
    "Never extracts OAuth tokens",
  );
  await expect(page.getByTestId("claude-cli-mcp-notice")).toContainText(
    "approval cards",
  );

  // Toggling ON lists configured Claude CLI connectors
  await toggle.click();
  await expect(toggle).toBeChecked();
  const list = page.getByTestId("claude-cli-mcp-list");
  await expect(list).toBeVisible();
  await expect(list).toContainText("github-local");
  await expect(list).toContainText("Connected");
  await expect(list).toContainText("linear-cli");
  await expect(list).toContainText("Ready");

  const calls = await page.evaluate(
    () =>
      (window as unknown as { __claudeMcpCalls: boolean[] }).__claudeMcpCalls,
  );
  expect(calls).toEqual([true]);

  // 944x615 layout remains overlap-free with zero horizontal overflow
  const metrics = await page.evaluate(() => {
    const scrollEl = document.querySelector(".settings-page-scroll");
    const badgeEl = document.querySelector('[data-testid="connected-count"]');
    const actionsEl = document.querySelector(
      ".conn-directory .settings-head > :last-child",
    );
    const cardEl = document.querySelector(
      '[data-testid="claude-cli-mcp-card"]',
    );
    const titleEl = cardEl?.querySelector("h3");
    const toggleEl = cardEl?.querySelector(".conn-claude-cli-toggle");
    if (
      !scrollEl ||
      !badgeEl ||
      !actionsEl ||
      !cardEl ||
      !titleEl ||
      !toggleEl
    ) {
      return null;
    }
    const overlap = (a: DOMRect, b: DOMRect) => {
      const ox = Math.max(
        0,
        Math.min(a.right, b.right) - Math.max(a.left, b.left),
      );
      const oy = Math.max(
        0,
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top),
      );
      return ox * oy;
    };
    return {
      cardHeaderOverlap: overlap(
        titleEl.getBoundingClientRect(),
        toggleEl.getBoundingClientRect(),
      ),
      headerOverlap: overlap(
        badgeEl.getBoundingClientRect(),
        actionsEl.getBoundingClientRect(),
      ),
      horizontalOverflow: scrollEl.scrollWidth - scrollEl.clientWidth,
    };
  });
  expect(metrics).not.toBeNull();
  expect(metrics!.headerOverlap).toBe(0);
  expect(metrics!.cardHeaderOverlap).toBe(0);
  expect(metrics!.horizontalOverflow).toBeLessThanOrEqual(1);
});

test("Claude Code Local Connectors card disables toggle and shows install note when Claude CLI is not installed", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        connections: { list: async () => [] },
        connectors: {
          catalogue: async () => [],
          getClaudeCliMcp: async () => ({
            cliInstalled: false,
            complianceNotice:
              "Uses your unmodified local claude CLI interactively on this PC.",
            connectors: [],
            enabled: false,
          }),
        },
        developer: {
          getState: async () => null,
          onDeviceCode: () => () => undefined,
          refreshState: async () => null,
        },
        google: {
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => ({
            hasClientSecret: false,
            hasCustomClientId: false,
          }),
          refresh: async () => ({ resources: [] }),
        },
        mcp: { list: async () => [] },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: false,
            connections: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();

  const card = page.getByTestId("claude-cli-mcp-card");
  await expect(card).toBeHidden();
  await page.getByText("For developers", { exact: true }).click();
  await card.scrollIntoViewIfNeeded();
  await expect(
    card.getByRole("switch", {
      name: "Use them in Teyrin",
    }),
  ).toBeDisabled();
  await expect(page.getByTestId("claude-cli-mcp-not-installed")).toContainText(
    "Install Claude Code CLI locally to use this option",
  );
});

test("Phase B: Desktop Connections UI shows opt-in cloud switch for Microsoft 365 and keeps Google Workspace desktop-only by default", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const promoted: Array<{
      connectorId: string;
      displayName: string;
      enabled: boolean;
      executionBadge: "Via Teyrin Cloud";
      hasSecret: boolean;
      providerKind: string;
      updatedAt: string;
      zdrRequired: boolean;
    }> = [];
    const calls: { promote: unknown[]; revoke: unknown[] } = {
      promote: [],
      revoke: [],
    };
    (window as unknown as Record<string, unknown>).__cloudConnCalls = calls;
    let sharesAll = false;

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        cloudSync: {
          listCloudConnectors: async () => ({
            available: true,
            cloudSyncEnabled: true,
            connectors: [...promoted],
            googleCloudConnectorsEnabled: false,
            hasPaidPlan: true,
            sharesAll,
          }),
          shareAllConnections: async (enabled: boolean) => {
            sharesAll = enabled;
            promoted.length = 0;
            if (enabled) {
              promoted.push({
                connectorId: "microsoft_365",
                displayName: "Microsoft 365 (Owner)",
                enabled: true,
                executionBadge: "Via Teyrin Cloud",
                hasSecret: true,
                providerKind: "microsoft_365",
                updatedAt: "2026-12-29T16:00:00.000Z",
                zdrRequired: false,
              });
            }
            return { failed: [] };
          },
          promoteConnector: async (input: {
            connectorId: string;
            displayName?: string;
            explicitOptIn: true;
            providerKind: string;
          }) => {
            calls.promote.push(input);
            const record = {
              connectorId: input.connectorId,
              displayName: input.displayName ?? input.connectorId,
              enabled: true,
              executionBadge: "Via Teyrin Cloud" as const,
              hasSecret: true,
              providerKind: input.providerKind,
              updatedAt: "2026-12-29T16:00:00.000Z",
              zdrRequired: false,
            };
            promoted.push(record);
            return { connector: record, ok: true, promoted: true };
          },
          revokeCloudConnector: async (input: { connectorId: string }) => {
            calls.revoke.push(input);
            const idx = promoted.findIndex(
              (c) => c.connectorId === input.connectorId,
            );
            if (idx >= 0) promoted.splice(idx, 1);
            return {
              connectorId: input.connectorId,
              deleted: true,
              ok: true,
            };
          },
        },
        connections: {
          list: async () => [
            {
              connectionId: "goog_conn_1",
              displayIdentity: "owner@gmail.com",
              lifecycle: "connected",
              provider: "google",
            },
          ],
        },
        connectors: { catalogue: async () => [] },
        developer: {
          getState: async () => null,
          onDeviceCode: () => () => undefined,
          refreshState: async () => null,
        },
        google: {
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => ({
            hasClientSecret: true,
            hasCustomClientId: true,
          }),
          refresh: async () => ({ resources: [] }),
        },
        mcp: { list: async () => [] },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: true,
            connections: [
              {
                capabilities: ["mail.read", "calendar.read"],
                displayName: "Owner",
                health: { status: "connected" },
                id: "ms_conn_1",
                status: "connected",
                userPrincipalName: "owner@company.example",
              },
            ],
          }),
          oauthStatus: async () => ({
            configured: true,
            source: "builtin",
            tenantId: "common",
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();

  // Open Microsoft 365 manage drawer and toggle "Use on my other devices"
  const msRow = page.locator('article[data-connector-id="microsoft"]');
  await expect(msRow).toBeVisible();
  await msRow.getByRole("button", { name: "Manage" }).click();

  const msSwitch = msRow.getByRole("switch", {
    name: "Use on my other devices",
  });
  await expect(msSwitch).toBeVisible();
  await expect(msSwitch).toBeEnabled();
  await expect(msSwitch).not.toBeChecked();

  await msSwitch.click();
  await expect(msSwitch).toBeChecked();
  await expect(msRow).toContainText(
    "Your phone and other computers can use this.",
  );

  await msSwitch.click();
  await expect(msSwitch).not.toBeChecked();

  const probe = await page.evaluate(
    () =>
      (
        window as unknown as {
          __cloudConnCalls: {
            promote: Array<{
              connectorId: string;
              explicitOptIn: boolean;
              providerKind: string;
            }>;
            revoke: Array<{ connectorId: string }>;
          };
        }
      ).__cloudConnCalls,
  );
  expect(probe.promote).toHaveLength(1);
  expect(probe.promote[0]).toMatchObject({
    connectorId: "microsoft_365",
    explicitOptIn: true,
    providerKind: "microsoft_365",
  });
  expect(probe.revoke).toEqual([{ connectorId: "microsoft_365" }]);

  // Open Google Drive manage drawer -> switch is present but disabled (desktop-only until CASA)
  const googleRow = page.locator('article[data-connector-id="google_drive"]');
  await googleRow.getByRole("button", { name: "Manage" }).click();
  const googleSwitch = googleRow.getByRole("switch", {
    name: "Use on my other devices",
  });
  await expect(googleSwitch).toBeVisible();
  await expect(googleSwitch).toBeDisabled();
  await expect(googleRow).toContainText("Google needs this computer to be on");

  // One switch covers everything, so nobody has to do that one at a time.
  const all = page.getByTestId("share-all-connections");
  await all.getByRole("switch").click();
  await expect(all.getByRole("switch")).toBeChecked();
  await expect(all).toContainText(
    "On your phone and other computers: Microsoft 365.",
  );
  await expect(
    page.getByText(
      "Your phone and other computers can now use your connections.",
    ),
  ).toBeVisible();
  await all.getByRole("switch").click();
  await expect(all.getByRole("switch")).not.toBeChecked();
});

test("Finding 2: Cloud connector opt-in switch requires Cloud Sync to be enabled before toggling on", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        cloudSync: {
          listCloudConnectors: async () => ({
            available: true,
            cloudSyncEnabled: false,
            connectors: [],
            googleCloudConnectorsEnabled: false,
            hasPaidPlan: true,
          }),
          promoteConnector: async () => {
            throw new Error("Should not promote while Cloud Sync is off");
          },
          revokeCloudConnector: async () => ({
            connectorId: "microsoft_365",
            deleted: true,
            ok: true,
          }),
        },
        connections: { list: async () => [] },
        connectors: { catalogue: async () => [] },
        developer: {
          getState: async () => null,
          onDeviceCode: () => () => undefined,
          refreshState: async () => null,
        },
        google: {
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => ({
            hasClientSecret: false,
            hasCustomClientId: false,
          }),
          refresh: async () => ({ resources: [] }),
        },
        mcp: { list: async () => [] },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: true,
            connections: [
              {
                capabilities: ["mail.read"],
                displayName: "Owner",
                health: { status: "connected" },
                id: "ms_conn_1",
                status: "connected",
                userPrincipalName: "owner@company.example",
              },
            ],
          }),
          oauthStatus: async () => ({
            configured: true,
            source: "builtin",
            tenantId: "common",
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();

  const msRow = page.locator('article[data-connector-id="microsoft"]');
  await expect(msRow).toBeVisible();
  await msRow.getByRole("button", { name: "Manage" }).click();

  const msSwitch = msRow.getByRole("switch", {
    name: "Use on my other devices",
  });
  await expect(msSwitch).toBeVisible();
  await expect(msSwitch).toBeDisabled();
  await expect(msRow).toContainText("Turn on Cloud Sync first.");
});
