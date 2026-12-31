import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";

import { PasskeySignInV1 } from "../../src/main/passkey-sign-in";

// The website's sign-in page, under the website's own rules, with the real
// plan service behind it. This test plays the app and the person's passkey.

const site = join(__dirname, "../../../../site");
const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
};
const PLANS = "https://billing.teyrin.app";
const RECOVERY_KEY = (
  JSON.parse(
    readFileSync(
      join(
        __dirname,
        "../../../../packages/contracts/fixtures/passkey-sign-in.json",
      ),
      "utf8",
    ),
  ) as { recoveryKey: string }
).recoveryKey;

let website: Server;
let service: ChildProcess;
let page$: string;
let plans: string;
let licence: string;

const listen = async (server: Server, host: string) => {
  await new Promise<void>((done) => server.listen(0, host, done));
  return (server.address() as AddressInfo).port;
};

test.beforeAll(async () => {
  const rules = readFileSync(join(site, "_headers"), "utf8");
  const policy =
    /\/sign-in\/\*[\s\S]*?\n {2}Content-Security-Policy: (.+)/u.exec(
      rules,
    )![1]!;
  expect(policy).toContain(PLANS);
  website = createServer((request, response) => {
    const path = request.url!.endsWith("/")
      ? `${request.url!}index.html`
      : request.url!;
    try {
      const body = readFileSync(join(site, path));
      response.writeHead(200, {
        "content-security-policy": policy.replace(PLANS, plans),
        "content-type": TYPES[extname(path)] ?? "application/octet-stream",
      });
      response.end(
        path.endsWith(".html")
          ? body.toString("utf8").replace(PLANS, plans)
          : body,
      );
    } catch {
      response.writeHead(404).end();
    }
  });
  const origin = `http://localhost:${await listen(website, "localhost")}`;
  page$ = `${origin}/sign-in/`;
  service = spawn(
    process.execPath,
    [join(__dirname, "passkey-service.mjs"), origin],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const first = await new Promise<string>((done, fail) => {
    service.stdout!.once("data", (line: Buffer) => done(line.toString("utf8")));
    service.once("exit", () => fail(new Error("The plan service stopped.")));
  });
  const started = JSON.parse(first) as { licence: string; port: number };
  licence = started.licence;
  plans = `http://localhost:${started.port}`;
});

test.afterAll(() => {
  service.kill();
  website.close();
});

async function ask(action: string, body: object) {
  const answer = await fetch(`${plans}/v1/passkeys/${action}`, {
    body: JSON.stringify(body),
    method: "POST",
  });
  const said = (await answer.json()) as Record<string, string>;
  expect(answer.status, JSON.stringify(said)).toBe(200);
  return said;
}

/** Teyrin's own sign-in, opening its page in this test's browser. */
function openApp(page: Page) {
  return new PasskeySignInV1({
    ask: (action, body, withLicence) =>
      ask(action, withLicence ? { ...body, licence } : body),
    openExternal: async (url) => {
      await page.goto(url);
    },
    page: page$,
    platform: "darwin",
  });
}

async function addChip(page: Page, hasPrf: boolean): Promise<CDPSession> {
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
  return chip;
}

/** Some devices give the secret only when the new passkey is used. */
async function makePasskey(page: Page) {
  await page.getByRole("button", { name: "Add a passkey" }).click();
  const finish = page.getByRole("button", { name: "Finish" });
  const back = page.getByRole("heading", { name: "Teyrin is connected" });
  await expect(finish.or(back)).toBeVisible();
  if (await finish.isVisible()) await finish.click();
}

test("one passkey signs in on a new device and opens the same chats", async ({
  page,
}) => {
  const problems: string[] = [];
  page.on("console", (line) => {
    if (line.type() === "error") problems.push(line.text());
  });
  await addChip(page, true);
  const app = openApp(page);
  const adding = app.add(RECOVERY_KEY);
  await expect(page.getByRole("heading")).toHaveText("Add a passkey");
  await expect(page.getByText("Only carry on if")).toBeVisible();
  expect(page.url()).toBe(page$);
  await makePasskey(page);
  await adding;
  const [passkey, ...others] = await app.list(RECOVERY_KEY);
  expect(others).toEqual([]);
  expect(passkey?.madeOn).toBe("mac");

  const newComputer = openApp(page);
  const signingIn = newComputer.signIn();
  await expect(page.getByRole("heading")).toHaveText("Sign in to Teyrin");
  await page.getByRole("button", { name: "Continue with a passkey" }).click();
  const signedIn = await signingIn;
  expect(signedIn.activationCode).toMatch(/^[2-9A-Z-]{23}$/u);
  expect(signedIn.recoveryKey).toBe(RECOVERY_KEY);
  await expect(page.getByRole("heading")).toHaveText("Teyrin is connected");

  // The same passwords app has nothing more to add.
  const again = expect(app.add(RECOVERY_KEY)).rejects.toThrow("cancelled");
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.getByRole("status")).toContainText("already have");
  app.cancel();
  await again;

  // Once removed, it signs nobody in.
  await app.remove(RECOVERY_KEY, passkey!.id);
  expect(await app.list(RECOVERY_KEY)).toEqual([]);
  expect(problems).toEqual([]);
  const refused = expect(newComputer.signIn()).rejects.toThrow("cancelled");
  await page.getByRole("button", { name: "Continue with a passkey" }).click();
  await expect(page.getByRole("status")).toContainText("doesn't know");
  await expect(
    page.getByRole("button", { name: "Continue with a passkey" }),
  ).toBeEnabled();
  newComputer.cancel();
  await refused;
});

test("a passkey that can't unlock chats is not added", async ({ page }) => {
  await addChip(page, false);
  const { generateSyncRecoveryKey } = await import("@teyrin/cloud-sync");
  const app = openApp(page);
  const adding = expect(app.add(generateSyncRecoveryKey())).rejects.toThrow(
    "cancelled",
  );
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.getByRole("status")).toContainText("was not added");
  await expect(page.getByRole("button")).toHaveCount(0);
  app.cancel();
  await adding;
});

test("a link that is broken, old or points elsewhere does nothing", async ({
  page,
}) => {
  const id = "A".repeat(43);
  const key = `B${"A".repeat(86)}`;
  for (const to of ["https://teyrin.example", "80", "99999", ""]) {
    await page.goto("about:blank");
    await page.goto(`${page$}#id=${id}&key=${key}&to=${to}`);
    await expect(
      page.getByText("Open Teyrin and choose Sign in"),
    ).toBeVisible();
    await expect(page.getByRole("button")).toHaveCount(0);
  }
  await page.goto("about:blank");
  await page.goto(`${page$}#id=${id}&key=${key}&to=5000`);
  await expect(page.getByRole("status")).toContainText("has expired");
  await expect(page.getByRole("button")).toHaveCount(0);
});
