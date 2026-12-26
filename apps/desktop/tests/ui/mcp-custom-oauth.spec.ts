import { expect, test } from "@playwright/test";

test("Custom remote MCP OAuth sign-in works on existing server cards, Add server form, and CustomConnectorDrawer", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: {
      mcpAdd: unknown[];
      mcpOAuth: unknown[];
    } = {
      mcpAdd: [],
      mcpOAuth: [],
    };

    type MockMcpServer = {
      authMode?: "header" | "none" | "oauth";
      enabled: boolean;
      envNames: string[];
      error?: string;
      headerNames: string[];
      id: string;
      name: string;
      needsReauth?: boolean;
      status: "error" | "needs_reauth" | "off" | "ready" | "waiting";
      target: string;
      tools: string[];
      transport: "http" | "stdio";
    };

    let servers: MockMcpServer[] = [
      {
        enabled: true,
        envNames: [],
        error:
          '{"error":"invalid_token","error_description":"Connect FieldRadar from your AI assistant to continue."}',
        headerNames: [],
        id: "mcp-fieldradar-existing",
        name: "FieldRadar",
        status: "error",
        target: "https://mcp.fieldradar.co.uk/mcp",
        tools: [],
        transport: "http",
      },
      {
        authMode: "oauth",
        enabled: true,
        envNames: [],
        headerNames: [],
        id: "mcp-reauth-demo",
        name: "Coros",
        needsReauth: true,
        status: "needs_reauth",
        target: "https://mcp.coros.com/mcp",
        tools: ["coros.workouts"],
        transport: "http",
      },
    ];

    (window as unknown as Record<string, unknown>).__mcpOAuthProbe = calls;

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
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => ({
            hasClientSecret: false,
            hasCustomClientId: false,
          }),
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
            const created: MockMcpServer = {
              enabled: true,
              envNames: [],
              headerNames: server.transport === "http" ? ["Authorization"] : [],
              id: `mcp-${servers.length + 1}`,
              name: server.name,
              status: "ready",
              target: server.url ?? server.command ?? "local",
              tools: ["custom.ping"],
              transport: server.transport,
            };
            servers = [...servers, created];
            return created;
          },
          addLocalWithSecrets: async (input: {
            args?: string[];
            command: string;
            envNames: string[];
            name: string;
          }) => {
            calls.mcpAdd.push({ ...input, secureEnv: true });
            const created: MockMcpServer = {
              enabled: true,
              envNames: input.envNames,
              headerNames: [],
              id: `mcp-${servers.length + 1}`,
              name: input.name,
              status: "ready",
              target: input.command,
              tools: ["local.ping"],
              transport: "stdio",
            };
            servers = [...servers, created];
            return created;
          },
          connectOAuth: async (input: {
            name: string;
            url: string;
            clientId?: string;
          }) => {
            calls.mcpOAuth.push(input);
            const existing = servers.find(
              (item) =>
                item.name === input.name ||
                item.target.toLowerCase() === input.url.toLowerCase(),
            );
            if (existing) {
              servers = servers.map((item) =>
                item.id === existing.id
                  ? {
                      ...item,
                      authMode: "oauth",
                      error: undefined,
                      needsReauth: false,
                      status: "ready",
                      tools: ["fieldradar.search"],
                    }
                  : item,
              );
              return { connected: true, serverId: existing.id };
            }
            const createdId = `mcp-oauth-${servers.length + 1}`;
            servers = [
              ...servers,
              {
                authMode: "oauth",
                enabled: true,
                envNames: [],
                headerNames: [],
                id: createdId,
                name: input.name,
                needsReauth: false,
                status: "ready",
                target: input.url,
                tools: ["pocket.search"],
                transport: "http",
              },
            ];
            return { connected: true, serverId: createdId };
          },
          list: async () => servers,
          remove: async (id: string) => {
            servers = servers.filter((s) => s.id !== id);
            return servers;
          },
          setEnabled: async (id: string, enabled: boolean) => {
            servers = servers.map((s) => (s.id === id ? { ...s, enabled } : s));
            return servers;
          },
          test: async () => servers,
        },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: false,
            connections: [],
          }),
        },
        toolApprovals: {
          alwaysAllowed: async () => [],
          askAgain: async () => [],
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  // 1. Plugins (MCP) tab: existing invalid_token https:// server shows Sign in (OAuth)
  await page.getByRole("tab", { name: "Connections" }).click();
  await page.getByText("For developers", { exact: true }).click();
  const mcpSection = page.getByRole("region", { name: "MCP servers" });
  await expect(mcpSection).toBeVisible();

  const fieldRadarRow = mcpSection
    .locator(".mcp-server-list li")
    .filter({ hasText: "FieldRadar" });
  await expect(fieldRadarRow).toContainText("invalid_token");
  const signInButton = fieldRadarRow.getByRole("button", {
    name: "Sign in (OAuth)",
  });
  await expect(signInButton).toBeVisible();

  // Existing OAuth server needing reauth shows Reconnect
  const corosRow = mcpSection
    .locator(".mcp-server-list li")
    .filter({ hasText: "Coros" });
  await expect(
    corosRow.getByRole("button", { name: "Reconnect" }),
  ).toBeVisible();

  // Click Sign in (OAuth) on FieldRadar card
  await signInButton.click();
  await expect(
    mcpSection.getByText("Connected FieldRadar via browser sign-in."),
  ).toBeVisible();
  await expect(
    fieldRadarRow.getByRole("button", { name: "Re-authenticate" }),
  ).toBeVisible();

  // 2. Add server form in Plugins (MCP): Remote (HTTP) + Sign in in browser (OAuth)
  await mcpSection.getByLabel("Name", { exact: true }).fill("Pocket");
  await mcpSection.getByRole("radio", { name: /Remote \(HTTP\)/ }).click();
  await mcpSection
    .getByLabel("URL", { exact: true })
    .fill("https://mcp.pocket.example/mcp");
  await mcpSection
    .getByRole("radio", { name: /Sign in in browser \(OAuth\)/ })
    .click();
  await mcpSection
    .locator("summary", { hasText: "OAuth Client ID (optional)" })
    .click();
  await mcpSection
    .getByLabel("OAuth Client ID (optional)")
    .fill("pocket-client-123");
  await mcpSection
    .getByRole("button", { name: "Sign in & add server" })
    .click();
  await expect(
    mcpSection.getByText("Connected Pocket via browser sign-in."),
  ).toBeVisible();

  // 2b. Local server with a secret: only the variable name is typed here;
  // the value goes in Teyrin's secure key window.
  await mcpSection.getByLabel("Name", { exact: true }).fill("Local tools");
  await mcpSection
    .getByRole("radio", { name: /Runs on this computer \(stdio\)/ })
    .click();
  await mcpSection.getByLabel("Command", { exact: true }).fill("npx");
  const envNames = mcpSection.getByLabel(/Environment variable names/);
  await envNames.fill("API_TOKEN=abc123");
  await mcpSection.getByRole("button", { name: "Add server" }).click();
  await expect(mcpSection.getByText(/Enter only the names/)).toBeVisible();
  await envNames.fill("API_TOKEN");
  await mcpSection.getByRole("button", { name: "Add server" }).click();
  await expect(mcpSection.getByText("Server added.")).toBeVisible();

  // 3. Connections tab -> Add custom connector (MCP) drawer -> Sign in in browser (OAuth)
  await page.getByRole("tab", { name: "Connections" }).click();
  await page.getByRole("button", { name: "More for connections" }).click();
  await page.getByRole("menuitem", { name: /Add your own/u }).click();
  const drawer = page.getByRole("region", { name: "Add custom connector" });
  await expect(drawer).toBeVisible();
  await drawer.getByLabel("Connector name").fill("FieldRadar Cloud");
  await drawer
    .getByLabel("Remote MCP server URL")
    .fill("https://cloud.fieldradar.co.uk/mcp");
  await drawer
    .getByRole("radio", { name: /Sign in in browser \(OAuth\)/ })
    .click();
  await drawer.getByRole("button", { name: "Sign in & connect" }).click();

  await expect(drawer).toBeHidden();
  await expect(
    page.getByText("FieldRadar Cloud connected via browser sign-in."),
  ).toBeVisible();

  const probe = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__mcpOAuthProbe,
  );
  expect(probe).toEqual({
    mcpAdd: [
      {
        args: [],
        command: "npx",
        envNames: ["API_TOKEN"],
        name: "Local tools",
        secureEnv: true,
      },
    ],
    mcpOAuth: [
      {
        name: "FieldRadar",
        url: "https://mcp.fieldradar.co.uk/mcp",
      },
      {
        clientId: "pocket-client-123",
        name: "Pocket",
        url: "https://mcp.pocket.example/mcp",
      },
      {
        name: "FieldRadar Cloud",
        url: "https://cloud.fieldradar.co.uk/mcp",
      },
    ],
  });
});
