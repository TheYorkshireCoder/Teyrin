import { expect, test } from "@playwright/test";
import { getConnectorDirectory } from "../../src/main/connector-directory.js";

test("production catalogue prefers browser consent, preserves alternatives and handles reconnect", async ({
  page,
}) => {
  const directory = getConnectorDirectory().map((item) => ({
    ...item,
    kind: item.kind === "native" ? "builtin" : item.kind,
  }));
  const calls: string[] = [];
  await page.exposeFunction("recordSignIn", (value: string) => {
    calls.push(value);
  });
  await page.addInitScript((items) => {
    const record = (
      window as unknown as { recordSignIn: (value: string) => Promise<void> }
    ).recordSignIn;
    let expired = true;
    let msStarted = false;
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        connectors: { directory: async () => items, catalogue: async () => [] },
        connections: { list: async () => [] },
        developer: {
          getState: async () => null,
          refreshState: async () => null,
          onDeviceCode: () => () => undefined,
        },
        microsoft: {
          getState: async () => ({
            configured: true,
            authorisationPending: false,
            connections: msStarted
              ? [{ id: "ms1", userPrincipalName: "user@example.test" }]
              : [],
          }),
          oauthStatus: async () => ({
            configured: true,
            source: "builtin",
            tenantId: "organizations",
          }),
          connect: () => {
            msStarted = true;
            return record("Microsoft");
          },
        },
        google: {
          getState: async () => ({ resources: [] }),
          refresh: async () => ({ resources: [] }),
          connect: async () => {
            await record("Google");
            throw new Error("Google sign-in cancelled");
          },
        },
        mcp: {
          list: async () => [
            {
              id: "existing",
              name: "Linear",
              target: "https://mcp.linear.app/mcp",
              transport: "http",
              enabled: true,
              envNames: [],
              headerNames: [],
              status: expired ? "needs_reauth" : "ready",
              tools: [],
            },
          ],
          addWithToken: () => record("unexpected token request"),
          connectOAuth: async ({
            name,
            url,
          }: {
            name: string;
            url: string;
          }) => {
            await record(url);
            if (name === "Linear") {
              expired = false;
              return { connected: true, serverId: "existing" };
            }
            throw new Error("Browser sign-in cancelled");
          },
        },
      },
    });
  }, directory);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Connections" }).click();
  const card = (id: string) =>
    page.locator('article[data-connector-id="' + id + '"]');
  const open = async (id: string) => {
    await card(id)
      .getByRole("button", { name: "Connect", exact: true })
      .click();
  };
  const expired = card("linear");
  await expect(
    expired.getByText("Needs attention", { exact: true }),
  ).toBeVisible();
  await expired.getByRole("button", { name: "Manage" }).click();
  await expired.getByRole("button", { name: "Sign in again" }).click();
  await expect(page.getByTestId("connected-count")).toHaveText("1 connected");
  for (const id of [
    "airtable",
    "pipedrive",
    "gitlab",
    "sentry",
    "context7",
    "netlify",
    "vercel",
  ]) {
    await open(id);
    await expect(
      card(id).getByRole("button", { name: /deploy token|connect sentry/i }),
    ).toHaveCount(0);
    await card(id)
      .getByRole("button", { name: "Connect with browser sign-in" })
      .click();
    await expect(card(id).getByText("Browser sign-in cancelled")).toBeVisible();
    expect(calls.at(-1)).toBe(
      directory.find((row) => row.id === id)?.endpointUrl,
    );
  }
  await card("vercel")
    .getByText("Optional setup for direct deployments")
    .click();
  await expect(
    card("vercel").getByRole("button", { name: "Enter deploy token…" }),
  ).toBeVisible();
  await open("salesforce");
  const start = card("salesforce").getByRole("button", {
    name: "Connect with browser sign-in",
  });
  await expect(start).toBeDisabled();
  await card("salesforce")
    .getByLabel("MCP server URL")
    .fill("https://crm.example.com/mcp");
  await start.click();
  await expect(
    card("salesforce").getByText("Browser sign-in cancelled"),
  ).toBeVisible();
  await open("google_calendar");
  await expect(card("google_calendar").locator("input:visible")).toHaveCount(0);
  await card("google_calendar")
    .getByRole("button", { name: "Sign in with Google" })
    .click();
  await expect.poll(() => calls.at(-1)).toBe("Google");
  await expect(card("google_calendar").getByRole("alert")).toHaveText(
    "Google sign-in cancelled",
  );
  await open("outlook_personal");
  await expect(card("outlook_personal").locator("input:visible")).toHaveCount(
    0,
  );
  await expect(
    card("outlook_personal").getByText(/work or school only/),
  ).toBeVisible();
  await open("microsoft");
  await expect(card("microsoft").locator("input:visible")).toHaveCount(0);
  await card("microsoft")
    .getByRole("button", { name: "Sign in with Microsoft" })
    .click();
  await expect.poll(() => calls.at(-1)).toBe("Microsoft");
  await expect(
    page.getByText("Finish signing in with Microsoft in your browser."),
  ).toBeVisible();
  await expect(
    page.getByText(/Signed in with Microsoft. Manage this account/),
  ).toBeVisible();
  await expect(page.getByTestId("connected-count")).toHaveText("2 connected");
  expect(calls).not.toContain("unexpected token request");
  expect(calls).toContain("https://crm.example.com/mcp");
});
