import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";

// The website's passkey trial, under the website's own rules, with a made-up
// security chip in place of a real phone or computer.

const site = join(__dirname, "../../../../site");
const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
};
let address: string;
let website: Server;

test.beforeAll(async () => {
  const rules = readFileSync(join(site, "_headers"), "utf8");
  const policy =
    /\/passkey-test\/\*[\s\S]*?\n {2}Content-Security-Policy: (.+)/u.exec(
      rules,
    )![1]!;
  website = createServer((request, response) => {
    const path = request.url!.endsWith("/")
      ? `${request.url!}index.html`
      : request.url!;
    try {
      const body = readFileSync(join(site, path));
      response.writeHead(200, {
        "content-security-policy": policy,
        "content-type": TYPES[extname(path)] ?? "application/octet-stream",
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((done) => website.listen(0, "localhost", done));
  address = `http://localhost:${(website.address() as AddressInfo).port}/passkey-test/`;
});

test.afterAll(() => {
  website.close();
});

async function openWithChip(page: Page, hasPrf: boolean): Promise<void> {
  const chip = await page.context().newCDPSession(page);
  await chip.send("WebAuthn.enable");
  await chip.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      automaticPresenceSimulation: true,
      ctap2Version: "ctap2_1",
      hasPrf,
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      protocol: "ctap2",
      transport: "internal",
    },
  });
  await page.goto(address);
}

async function codes(page: Page): Promise<[string, string]> {
  await expect(page.locator("#result")).toBeVisible();
  return [
    await page.locator("#passkey").innerText(),
    await page.locator("#code").innerText(),
  ];
}

test("one passkey always gives the same code, and another gives a different one", async ({
  page,
}) => {
  const problems: string[] = [];
  page.on("console", (line) => {
    if (line.type() === "error") problems.push(line.text());
  });
  await openWithChip(page, true);
  const use = page.getByRole("button", { name: "Use my passkey" });
  const make = page.getByRole("button", { name: "Make a test passkey" });

  await make.click();
  await expect(page.getByRole("status")).toContainText(/made|works/u);
  await use.click();
  const first = await codes(page);
  expect(first[1]).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u);

  await page.reload();
  await use.click();
  expect(await codes(page)).toEqual(first);

  await openWithChip(await page.context().newPage(), true);
  const other = page.context().pages()[1]!;
  await other.getByRole("button", { name: "Make a test passkey" }).click();
  await expect(other.getByRole("status")).toContainText(/made|works/u);
  await other.getByRole("button", { name: "Use my passkey" }).click();
  const second = await codes(other);
  expect(second[0]).not.toBe(first[0]);
  expect(second[1]).not.toBe(first[1]);
  expect(problems).toEqual([]);
});

test("a device that can't unlock with a passkey says so", async ({ page }) => {
  await openWithChip(page, false);
  await page.getByRole("button", { name: "Make a test passkey" }).click();
  await expect(page.getByRole("status")).toContainText("Passkey made");
  await page.getByRole("button", { name: "Use my passkey" }).click();
  await expect(page.getByRole("status")).toContainText("gave no secret");
  await expect(page.locator("#result")).toBeHidden();
});
