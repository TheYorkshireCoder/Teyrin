import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BrowserContext, Worker } from "playwright-core";

import { createCdpBrowserDriver } from "../src/main/browser-cdp-driver.js";
import {
  CHROME_BRIDGE_PORT,
  ChromeBridge,
  siteOf,
} from "../src/main/browser-chrome-bridge.js";
import {
  BrowserControlManager,
  type BrowserSessionDriverV1,
} from "../src/main/browser-control.js";
import { buildBrowserTools } from "../src/main/browser-tools.js";
import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import { approvalSafetyFloor } from "../src/main/approval-safety-floor.js";

const encryption = {
  decrypt: (encrypted: Buffer) =>
    Buffer.from(encrypted.toString("utf8"), "base64").toString("utf8"),
  encrypt: (plaintext: string) =>
    Buffer.from(Buffer.from(plaintext).toString("base64")),
};

declare const connect: () => Promise<void>;
declare const chrome: {
  storage: { local: { set(value: object): Promise<void> } };
  tabs: { query(value: object): Promise<{ id: number }[]> };
};

async function until(done: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a site is its host, and permission covers what is under it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-bridge-"));
  try {
    assert.equal(siteOf("https://www.Example.com/a"), "example.com");
    assert.equal(siteOf("file:///etc/passwd"), undefined);
    const bridge = new ChromeBridge({
      encryption,
      storePath: join(directory, "code"),
    });
    assert.equal(bridge.siteAllowed("https://example.com/"), false);
    bridge.allowSite("https://www.example.com/basket");
    assert.equal(bridge.siteAllowed("https://shop.example.com/"), true);
    assert.equal(bridge.siteAllowed("https://notexample.com/"), false);
    assert.equal(bridge.siteAllowed("https://example.com.evil.test/"), false);
    assert.equal(bridge.siteAllowed("http://localhost:3000/"), true);

    // The code survives a restart, and a reset forgets the sites too.
    const again = new ChromeBridge({
      encryption,
      storePath: join(directory, "code"),
    });
    assert.equal(again.pairingCode(), bridge.pairingCode());
    const before = bridge.pairingCode();
    assert.notEqual(bridge.resetPairing(), before);
    assert.equal(bridge.siteAllowed("https://example.com/"), false);
    await assert.rejects(bridge.connect(), /not connected/u);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("each new site in the owner's Chrome needs their yes", async () => {
  const allowed = new Set<string>();
  const asked: ToolWriteRequestV1[] = [];
  const opened: string[] = [];
  let answer = false;
  const tools = buildBrowserTools({
    gate: {
      run: async (request: ToolWriteRequestV1, run: () => Promise<unknown>) => {
        asked.push(request);
        if (!answer) return { status: "declined" } as never;
        const value = await run();
        return { status: "done", ...(value as object) } as never;
      },
    } as never,
    manager: {
      getState: () => ({ active: true }),
      open: async (url: string) => {
        opened.push(url);
        return { isLocalhost: false, text: "Inbox", title: "Mail", url };
      },
      readPage: async () => {
        throw new Error("not needed");
      },
    } as never,
    sites: {
      allowSite: (url: string) => void allowed.add(siteOf(url)!),
      siteAllowed: (url: string) => allowed.has(siteOf(url)!),
    },
  } as never);
  const open = tools.find((tool) => tool.name === "browser.open")!;
  const go = (url: string) =>
    open.execute({ url }, undefined, { toolCallId: "call_1" } as never);

  await go("https://mail.example.com/");
  assert.equal(opened.length, 0, "a no means the site is not opened");
  answer = true;
  await go("https://mail.example.com/");
  await go("https://mail.example.com/second");
  assert.equal(opened.length, 2);
  assert.equal(asked.length, 2, "once allowed it is not asked again");
  assert.match(asked[0]!.question, /mail\.example\.com in your own Chrome/u);
  assert.equal(approvalSafetyFloor(asked[0]!), "unverified");
});

test("a public comparison uses a temporary session and never grants Chrome access", async () => {
  const opened: string[] = [];
  let closed = false;
  let asked = 0;
  const manager = new BrowserControlManager({
    driver: {
      launch: async () => {
        throw new Error("signed-in driver");
      },
    },
    userDataDir: "/unused/saved-profile",
    publicDriver: {
      async launch(options) {
        assert.equal(options.userDataDir, undefined);
        return {
          async goto(url: string) {
            opened.push(url);
            return { url, text: "Routes", title: "Routes" };
          },
          async perform(action: { url: string }) {
            opened.push(action.url);
            return { url: action.url, title: "Comparison" };
          },
          async close() {
            closed = true;
          },
        } as unknown as BrowserSessionDriverV1;
      },
    },
  });
  const tools = buildBrowserTools({
    manager,
    publicOnly: true,
    maxResultBytes: 8192,
    gate: {
      run: () => {
        asked++;
        throw new Error("unexpected prompt");
      },
    } as never,
    sites: {
      allowSite: () => assert.fail("must not grant"),
      siteAllowed: () => false,
    },
  });
  const open = tools.find((t) => t.name === "browser.open")!;
  const tabs = tools.find((t) => t.name === "browser.tabs")!;
  assert.equal(
    (await open.execute({ url: "https://example.com/routes" }, undefined))
      .status,
    "success",
  );
  await tabs.execute(
    { action: "open", url: "https://other.example.com/" },
    undefined,
  );
  assert.deepEqual(opened, [
    "https://example.com/routes",
    "https://other.example.com/",
  ]);
  assert.equal(asked, 0);
  assert.equal(manager.getState().active, true);
  await assert.rejects(manager.open("https://example.com/"), /switching/u);
  await manager.stopAll();
  assert.equal(closed, true);
  assert.equal(manager.publicSession, false);
});

test("only an extension holding the code gets in", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-bridge-"));
  const port = 47_700 + Math.floor(Math.random() * 200);
  const bridge = new ChromeBridge({
    encryption,
    port,
    storePath: join(directory, "code"),
  });
  const attempt = (origin: string, messages: readonly object[]) =>
    new Promise<string>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/teyrin-chrome`, {
        headers: { origin },
      } as never);
      let sent = 0;
      const next = () => {
        const message = messages[sent++];
        if (message) socket.send(JSON.stringify(message));
      };
      socket.onopen = next;
      socket.onmessage = next;
      socket.onerror = () => resolve("refused");
      socket.onclose = (event) => resolve(String(event.code));
    });
  try {
    await bridge.setWanted(true);
    const hello = { nonce: "a", type: "hello", version: 1 };
    const extension = `chrome-extension://${"a".repeat(32)}`;
    assert.equal(await attempt("https://example.com", [hello]), "refused");
    assert.equal(
      await attempt(extension, [
        hello,
        { proof: "0".repeat(64), type: "proof" },
      ]),
      "4003",
    );
    assert.equal(
      await attempt(extension, [{ call: "start", type: "call" }]),
      "4003",
    );
    assert.equal(await attempt(extension, [{ ...hello, version: 99 }]), "4004");
    assert.equal(bridge.getState().connected, false);
  } finally {
    await bridge.setWanted(false);
    await rm(directory, { force: true, recursive: true });
  }
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("Teyrin works in its own tabs of a real Chrome, on allowed sites only", async (context) => {
  const { chromium } = await import("playwright-core");
  const directory = await mkdtemp(join(tmpdir(), "teyrin-chrome-"));
  // A copy on its own port, so this runs while the owner has Teyrin open.
  const port = await freePort();
  const extension = join(directory, "extension");
  await cp(join(process.cwd(), "chrome-extension"), extension, {
    recursive: true,
  });
  const script = join(extension, "background.js");
  const shipped = await readFile(script, "utf8");
  assert.ok(shipped.includes(`127.0.0.1:${CHROME_BRIDGE_PORT}/`));
  await writeFile(
    script,
    shipped.replace(`127.0.0.1:${CHROME_BRIDGE_PORT}/`, `127.0.0.1:${port}/`),
  );
  let browser: BrowserContext;
  try {
    browser = await chromium.launchPersistentContext(join(directory, "p"), {
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
      channel: "chromium",
      headless: true,
    });
  } catch {
    context.skip("Playwright's Chromium is not installed.");
    return;
  }
  let stops = 0;
  const bridge = new ChromeBridge({
    encryption,
    onStopped: () => (stops += 1),
    port,
    storePath: join(directory, "code"),
  });
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      request.url === "/second"
        ? "<title>Second</title>Second page"
        : `<title>Home</title><input id="name"><button id="go" onclick="document.getElementById('out').textContent='Hello '+document.getElementById('name').value">Go</button><p id="out"></p><a id="away" href="https://elsewhere.example/">Away</a><a id="new" href="/second" target="_blank">New</a>`,
    );
  });
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const owners = await browser.newPage();
    await owners.goto(`${origin}/second`);
    const worker: Worker =
      browser.serviceWorkers()[0] ??
      (await browser.waitForEvent("serviceworker"));

    await bridge.setWanted(true);
    assert.equal(bridge.getState().problem, undefined);
    const pair = (code: string) =>
      worker.evaluate(async (value) => {
        await chrome.storage.local.set({ code: value });
        await connect();
      }, code);
    await pair(bridge.pairingCode());
    await until(() => bridge.getState().connected);

    const manager = new BrowserControlManager({
      driver: createCdpBrowserDriver(() => bridge.connect()),
    });
    await manager.open(`${origin}/`);
    await manager.type("#name", "Ada");
    await manager.click("#go");
    assert.match((await manager.readPage()).text, /Hello Ada/u);
    assert.ok((await manager.screenshot()).png.length > 1_000);
    assert.equal((await manager.tabs()).length, 1, "the owner's tab is theirs");

    // A site the owner has not allowed is refused before anything is sent,
    // and the session carries on.
    await assert.rejects(
      manager.click("#away"),
      /elsewhere\.example.*not let/u,
    );
    assert.match((await manager.readPage()).text, /Hello Ada/u);

    await manager.click("#new");
    assert.equal((await manager.tabs()).length, 2);
    assert.match((await manager.readPage()).text, /Second page/u);

    // Stopping lets go of the tabs and leaves them open.
    const open = await worker.evaluate(
      async () => (await chrome.tabs.query({})).length,
    );
    await manager.close();
    assert.equal(
      await worker.evaluate(async () => (await chrome.tabs.query({})).length),
      open,
    );
    assert.equal(stops, 0);

    // Losing Chrome part way through ends the task.
    await manager.open(`${origin}/`);
    bridge.resetPairing();
    await until(() => !bridge.getState().connected);
    assert.equal(stops, 1);
    await assert.rejects(manager.click("#go"));
  } finally {
    await bridge.setWanted(false);
    server.close();
    await browser.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test("remote origins and referers cannot redirect or subframe into loopback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-bridge-loopback-"));
  const port = await freePort();
  const bridge = new ChromeBridge({
    encryption,
    port,
    storePath: join(directory, "code"),
  });
  const blocked: {
    readonly needsOwner?: boolean;
    readonly reason: string;
    readonly url: string;
  }[] = [];
  const decisions = new Map<string, { method: string; tab: number }>();
  const tabUrls: Record<number, string> = {
    7: "https://shop.example/",
    8: "about:blank",
  };
  let socket: WebSocket | undefined;
  try {
    await bridge.setWanted(true);
    const code = bridge.pairingCode();
    const mine = "b".repeat(32);
    const hmac = (role: string, first: string, second: string) =>
      createHmac("sha256", code)
        .update(`${role}:${first}:${second}`)
        .digest("hex");
    socket = new WebSocket(`ws://127.0.0.1:${port}/teyrin-chrome`, {
      headers: { origin: `chrome-extension://${"a".repeat(32)}` },
    } as never);
    socket.onopen = () => {
      socket?.send(JSON.stringify({ nonce: mine, type: "hello", version: 1 }));
    };
    socket.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (msg["type"] === "challenge") {
        socket?.send(
          JSON.stringify({
            proof: hmac("chrome", String(msg["nonce"]), mine),
            type: "proof",
          }),
        );
        return;
      }
      if (msg["type"] !== "call") return;
      const call = msg["call"];
      const id = msg["id"];
      const tab = Number(msg["tab"]);
      if (call === "start") {
        socket?.send(
          JSON.stringify({ id, result: [{ id: 7 }], type: "result" }),
        );
        return;
      }
      if (call === "open_tab") {
        socket?.send(JSON.stringify({ id, result: { id: 8 }, type: "result" }));
        return;
      }
      if (call === "send") {
        const method = String(msg["method"]);
        const params = (msg["params"] ?? {}) as Record<string, unknown>;
        if (method === "Page.getFrameTree") {
          socket?.send(
            JSON.stringify({
              id,
              result: {
                frameTree: {
                  frame: {
                    id: `frame_${tab}`,
                    url: tabUrls[tab] ?? "about:blank",
                  },
                },
              },
              type: "result",
            }),
          );
          return;
        }
        if (
          method === "Fetch.failRequest" ||
          method === "Fetch.continueRequest"
        ) {
          decisions.set(String(params["requestId"]), { method, tab });
        }
      }
      socket?.send(JSON.stringify({ id, result: {}, type: "result" }));
    };
    await until(() => bridge.getState().connected);
    const host = await bridge.connect();
    host.onBlocked((refusal) => blocked.push(refusal));

    const pause = (
      tab: number,
      requestId: string,
      frameId: string,
      url: string,
      headers?: Record<string, string>,
    ) => {
      socket?.send(
        JSON.stringify({
          method: "Fetch.requestPaused",
          params: {
            frameId,
            request: { ...(headers ? { headers } : {}), url },
            requestId,
          },
          tab,
          type: "event",
        }),
      );
    };

    // 1. Remote main-frame redirect to loopback is blocked without offering approval.
    pause(7, "req_main", "frame_7", "http://127.0.0.1:17421/");
    await until(() => decisions.has("req_main"));
    assert.equal(decisions.get("req_main")?.method, "Fetch.failRequest");
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0]?.needsOwner, undefined);
    assert.match(blocked[0]!.reason, /cross-origin redirect/iu);

    // 2. Remote subframe load to localhost is also blocked.
    pause(7, "req_sub", "frame_sub", "http://localhost:3000/");
    await until(() => decisions.has("req_sub"));
    assert.equal(decisions.get("req_sub")?.method, "Fetch.failRequest");

    // 3. Explicit Teyrin navigation to loopback succeeds even from a previously remote tab.
    host.tabs[0]!.expectNavigation("http://127.0.0.1:3000/");
    pause(7, "req_direct", "frame_7", "http://127.0.0.1:3000/");
    await until(() => decisions.has("req_direct"));
    assert.equal(decisions.get("req_direct")?.method, "Fetch.continueRequest");

    // 4. Fresh about:blank tab with remote Referer cannot hit loopback.
    await host.openTab();
    pause(8, "req_ref", "frame_8", "http://127.0.0.1:3000/", {
      Referer: "https://evil.example/page",
    });
    await until(() => decisions.has("req_ref"));
    assert.equal(decisions.get("req_ref")?.method, "Fetch.failRequest");

    // 5. Page.frameNavigated updates the tab's origin for subsequent requests.
    socket?.send(
      JSON.stringify({
        method: "Page.frameNavigated",
        params: {
          frame: { id: "frame_8", url: "https://remote.example/start" },
        },
        tab: 8,
        type: "event",
      }),
    );
    pause(8, "req_nav", "frame_8", "http://127.0.0.1:3000/");
    await until(() => decisions.has("req_nav"));
    assert.equal(decisions.get("req_nav")?.method, "Fetch.failRequest");

    await host.release();
  } finally {
    socket?.close();
    await bridge.setWanted(false);
    await rm(directory, { force: true, recursive: true });
  }
});
