import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

import {
  PLAN_FILE,
  PROJECT,
  startShare,
  type Share,
} from "../../tests-main/collab-share-fixture";

// The page a guest opens, as it is built for the website and under the
// website's own rules, talking to a real shared project over the real link.

const root = join(__dirname, "../../../..");
const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
};

let folder: string;
let origin: string;
let share: Share;
let website: Server;

/** What the website sends with the share page, with this link's address. */
function contentPolicy(port: string): string {
  const rules = readFileSync(join(root, "site/_headers"), "utf8");
  const policy = /\/share\/\*[\s\S]*?\n {2}Content-Security-Policy: (.+)/u.exec(
    rules,
  )![1]!;
  expect(policy).toContain("connect-src wss://link.teyrin.app;");
  return policy.replace("wss://link.teyrin.app", `ws://localhost:${port}`);
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(60_000);
  folder = mkdtempSync(join(tmpdir(), "teyrin-share-page-"));
  execFileSync(
    process.execPath,
    [
      join(root, "apps/collab-web/node_modules/vite/bin/vite.js"),
      "build",
      "--config",
      "vite.share.config.ts",
      "--outDir",
      folder,
    ],
    { cwd: join(root, "apps/collab-web"), stdio: "ignore" },
  );
  let policy = "";
  website = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const file = pathname === "/share/" ? "/share/index.html" : pathname;
    try {
      const body = readFileSync(join(folder, file.replace("/share/", "/")));
      response.setHeader("Content-Security-Policy", policy);
      response.setHeader("Content-Type", TYPES[extname(file)] ?? "image/png");
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) =>
    website.listen(0, "localhost", () => resolve()),
  );
  origin = `http://localhost:${(website.address() as AddressInfo).port}`;
  share = await startShare(origin);
  policy = contentPolicy(share.relay.host.split(":")[1]!);
});

test.afterAll(async () => {
  website?.close();
  await share?.stop();
  rmSync(folder, { force: true, recursive: true });
});

async function invite(role: "editor" | "viewer" = "editor"): Promise<string> {
  await share.host.createOrUpdateShare({
    hostingMode: "pc_live",
    projectId: PROJECT,
    projectName: "Kitchen",
    shared: { excluded: ["chat_budget"], included: [], newItems: true },
  });
  const { link } = await share.host.createInvite({
    expiresInHours: 24,
    projectId: PROJECT,
    role,
  });
  await expect.poll(() => share.link.state).toBe("online");
  const { hash } = new URL(link);
  return `${origin}/share/?via=${share.relay.host.split(":")[1]}${hash}`;
}

async function open(page: Page, address: string, name = "Sam") {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(String(error)));
  await page.goto(address);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Open the project" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Kitchen");
  await expect(page.getByRole("status")).toHaveText("Connected");
  return problems;
}

test("a guest opens an invite, reads a chat and downloads a file", async ({
  page,
}) => {
  const problems = await open(page, await invite());
  expect(page.url(), "the invite doesn't stay in the address").not.toContain(
    "token",
  );
  const list = page.getByRole("navigation", { name: "Project" });
  await expect(list).toContainText("Quotes");
  await expect(list).not.toContainText("budget");

  await list.getByRole("button", { name: /^Quotes/u }).click();
  // Drawn as in Teyrin: a real table, not a row of bars.
  await expect(page.getByRole("cell", { name: "£8,200" })).toBeVisible();
  await expect(page.getByText("the cheapest")).toHaveCSS(
    "font-weight",
    /[67]00/u,
  );

  await list.getByRole("button", { name: /^Kitchen plan\.md/u }).click();
  await expect(page.getByRole("listitem")).toHaveText("Order the oak");
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("Kitchen plan.md");
  expect(readFileSync(await download.path())).toEqual(PLAN_FILE);

  // Still there after a reload, though the invite is no longer in the address.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Kitchen");
  await expect(page.getByRole("status")).toHaveText("Connected");
  expect(problems.filter((text) => !/404/u.test(text))).toEqual([]);
});

test("the owner and a guest write to each other as it happens", async ({
  page,
}) => {
  await open(page, await invite());
  share.host.postOwnerMessage(PROJECT, "Have a look at the quotes");
  const list = page.getByRole("navigation", { name: "Project" });
  await expect(list.getByLabel("1 new")).toBeVisible();
  await list.getByRole("button", { name: /^Messages/u }).click();
  await expect(page.getByText("Have a look at the quotes")).toBeVisible();
  await page.getByLabel("Write a message").fill("Oakley, I think");
  await page.getByLabel("Write a message").press("Enter");
  await expect(page.getByText("Oakley, I think")).toBeVisible();
  await expect(page.getByLabel("Write a message")).toHaveValue("");
  expect(share.host.getState(PROJECT)!.messages.at(-1)!.text).toBe(
    "Oakley, I think",
  );
});

test("a reader is told they can't write, and a phone fits", async ({
  page,
}) => {
  await page.setViewportSize({ height: 740, width: 360 });
  await open(page, await invite("viewer"));
  await page.getByRole("button", { name: /^Messages/u }).click();
  await expect(page.getByText("lets you read, not write")).toBeVisible();
  await expect(page.getByLabel("Write a message")).toHaveCount(0);
  await page.getByRole("button", { name: "← Everything" }).click();
  await page.getByRole("button", { name: /^Quotes/u }).click();
  await expect(page.getByRole("cell", { name: "£8,200" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(360);
});

test("the page says so when the computer goes, and carries on after", async ({
  page,
}) => {
  await open(page, await invite());
  await share.host.pauseLiveHost(PROJECT, true);
  await expect(page.getByRole("status")).toHaveText(
    "Their computer is offline",
  );
  await share.host.pauseLiveHost(PROJECT, false);
  await expect(page.getByRole("status")).toHaveText("Connected", {
    timeout: 20_000,
  });
});

test("an ended or broken invite is explained", async ({ page }) => {
  const address = await invite();
  await open(page, address);
  const newest = share.host.getProjectShare(PROJECT)!.invites.at(-1)!;
  await share.host.revokeInvite(PROJECT, newest.id);
  await expect(
    page.getByRole("heading", { name: "This share has ended" }),
  ).toBeVisible();

  await page.goto("about:blank");
  await page.goto(address);
  await page.getByLabel("Your name").fill("Sam");
  await page.getByRole("button", { name: "Open the project" }).click();
  await expect(page.getByRole("status")).toContainText("Ask for a new one");

  // Another computer answering in its place is refused before it hears a word.
  await page.goto("about:blank");
  await page.goto(address.replace(/key=[\w-]{43}/u, `key=${"A".repeat(43)}`));
  await page.getByLabel("Your name").fill("Sam");
  await page.getByRole("button", { name: "Open the project" }).click();
  await expect(page.getByRole("status")).toContainText(
    "isn't the computer that invited you",
  );

  await page.goto("about:blank");
  await page.goto(`${origin}/share/`);
  await expect(
    page.getByRole("heading", { name: "Open your invite link" }),
  ).toBeVisible();
});
