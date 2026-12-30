import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Download, Page } from "playwright-core";

import {
  assertBrowserKey,
  type BrowserDriverV1,
  BrowserControlManager,
  freeDownloadPath,
  resolveBrowserExecutable,
  safeDownloadName,
  validateBrowserUrl,
} from "../src/main/browser-control.js";
import {
  type CdpHostV1,
  type CdpParams,
  type CdpTabV1,
  createCdpBrowserDriver,
} from "../src/main/browser-cdp-driver.js";
import {
  classifyPageContent,
  buildBrowserTools,
} from "../src/main/browser-tools.js";
import {
  guardPrivateDetails,
  type PrivateDetailV1,
} from "../src/main/private-details.js";
import { uploadResolver } from "../src/main/browser-uploads.js";
import type {
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "../src/main/connector-tools.js";

const HOME = `<!doctype html><title>Home</title>
<form id="details" action="/saved" method="post">
  <label>Name <input name="name"></label>
  <label>Town <select name="town"><option>Leeds</option><option>York</option></select></label>
  <label>Notes <textarea name="notes"></textarea></label>
  <button type="submit">Save details</button>
</form>
<form id="visit" action="/saved" method="post">
  <label>Pet <input name="pet"></label>
  <label><input type="checkbox" name="first" value="yes"> First visit</label>
  <label><input type="checkbox" name="news" value="yes" checked> Send me news</label>
  <label><input type="radio" name="size" value="s"> Small</label>
  <label><input type="radio" name="size" value="l"> Large</label>
  <button type="submit">Book visit</button>
</form>
<form id="find" action="/found"><input type="search" name="q" aria-label="Find"></form>
<button id="load" type="button">Load prices</button><p id="prices"></p>
<a id="new-tab" href="/second" target="_blank">Second page</a>
<a id="post" href="/second">Read this post</a>
<a id="file" href="/report.csv" download>Report</a>
<input id="upload" type="file" aria-label="Attachment">
<p id="picked"></p>
<div id="menu">Menu<ul id="items" hidden><li>Hidden item</li></ul></div>
<div style="height:3000px"></div><p>The very end</p>
<script>
  document.getElementById("load").onclick = async () => {
    const reply = await fetch("/prices");
    document.getElementById("prices").textContent = await reply.text();
  };
  document.getElementById("upload").onchange = (event) => {
    document.getElementById("picked").textContent = "Picked " + event.target.files[0].name;
  };
  document.getElementById("menu").onmouseenter = () => {
    document.getElementById("items").hidden = false;
  };
</script>`;

const INNER = `<input aria-label="Inner"><button type="button" onclick="document.getElementById('said').textContent = 'Inner says ' + document.querySelector('input').value">Save inner</button><p id="said"></p>`;
const NESTED = `<!doctype html><title>Nested</title>
<div style="height:900px"></div>
<iframe src="/inner" style="border:7px solid;width:400px;height:120px"></iframe>
<div id="host"></div><p id="pressed"></p>
<button id="ask" type="button">Ask</button><p id="answer"></p>
<input id="date" type="date"><p id="chosen"></p>
<script>
  const root = document.getElementById("host").attachShadow({ mode: "open" });
  root.innerHTML = "<button type=button>Shadow</button>";
  root.firstChild.onclick = () => (document.getElementById("pressed").textContent = "Shadow pressed");
  document.getElementById("ask").onclick = () => (document.getElementById("answer").textContent = "Answered " + confirm("Sure?"));
  document.getElementById("date").onchange = (event) => (document.getElementById("chosen").textContent = "Date " + event.target.value);
</script>`;

const COVERED = `<!doctype html><title>Covered</title>
<input id="search" aria-label="Search"><button id="go" type="button">Go</button><p id="done"></p>
<div id="banner" style="position:fixed;inset:0;background:#fff">Please donate</div>
<script>
  document.getElementById("go").onclick = () => (document.getElementById("done").textContent = "Searched " + document.getElementById("search").value);
  document.getElementById("banner").onclick = () => (document.getElementById("done").textContent = "Banner pressed");
</script>`;

/** A plain Chromium driven over the protocol, as the pane in Teyrin is. */
async function connectChromium(): Promise<CdpHostV1> {
  const { chromium } = await import("playwright-core");
  const { found } = resolveBrowserExecutable({
    playwrightExecutablePath: chromium.executablePath(),
  });
  const browser = await chromium.launch(
    found ? { executablePath: found.executablePath } : {},
  );
  const context = await browser.newContext({ acceptDownloads: true });
  const origins = new Map<Page, string>();
  const onBlocked = new Set<
    (blocked: { reason: string; url: string }) => void
  >();
  const onTab = new Set<(tab: CdpTabV1) => void>();
  const onTabClosed = new Set<(tab: CdpTabV1) => void>();
  let allow = false;
  let save: ((download: Download) => void) | undefined;
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    let check = validateBrowserUrl(url);
    if (check.ok && route.request().isNavigationRequest()) {
      // Playwright follows redirects unseen, so each is looked at first.
      const response = await route.fetch({ maxRedirects: 0 }).catch(() => null);
      if (!response) return route.abort();
      const next = response.headers()["location"];
      if (next) check = validateBrowserUrl(new URL(next, url).toString());
      if (check.ok) return route.fulfill({ response });
    }
    if (check.ok) return route.continue();
    if (route.request().isNavigationRequest()) {
      for (const listener of onBlocked) listener({ reason: check.reason, url });
    }
    return route.abort();
  });
  let count = 0;
  const wrap = async (page: Page): Promise<CdpTabV1> => {
    const session = await context.newCDPSession(page);
    const listeners = new Set<(method: string, params: CdpParams) => void>();
    for (const method of [
      "Network.requestWillBeSent",
      "Network.loadingFinished",
      "Network.loadingFailed",
      "Page.frameNavigated",
      "Page.navigatedWithinDocument",
      "Page.windowOpen",
      "Page.javascriptDialogOpening",
    ] as const) {
      session.on(method, (params) => {
        for (const listener of listeners) listener(method, params as never);
      });
    }
    count += 1;
    const tab: CdpTabV1 = {
      activate: () => page.bringToFront(),
      close: () => page.close(),
      expectNavigation: (url) => void origins.set(page, url),
      id: `tab-${count}`,
      on(listener) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      send: (method, params) =>
        session.send(method as never, params as never) as Promise<never>,
    };
    page.on("popup", (popup) => {
      if (!allow) return void popup.close();
      void wrap(popup).then((opened) => {
        for (const listener of onTab) listener(opened);
      });
    });
    page.on("download", (download) => {
      if (save) save(download);
      else void download.cancel();
    });
    page.on("close", () => {
      for (const listener of onTabClosed) listener(tab);
    });
    return tab;
  };
  const listen =
    <T>(set: Set<T>) =>
    (listener: T) => {
      set.add(listener);
      return () => void set.delete(listener);
    };
  return {
    allowTabs: (allowed) => void (allow = allowed),
    onBlocked: listen(onBlocked),
    onTab: listen(onTab),
    onTabClosed: listen(onTabClosed),
    openTab: async () => wrap(await context.newPage()),
    release: () => browser.close(),
    saveNextDownload({ directory }) {
      const file = new Promise<Download>((resolve) => (save = resolve)).then(
        async (download) => {
          const path = freeDownloadPath(
            directory,
            download.suggestedFilename(),
          );
          await download.saveAs(path);
          return { bytes: (await stat(path)).size, name: "report.csv", path };
        },
      );
      return { cancel: () => void (save = undefined), file };
    },
    tabs: [],
  };
}

const DRIVERS = {
  "its own Chrome window": undefined,
  "the pane's driver": createCdpBrowserDriver(connectChromium),
} as const;

async function withSite(
  driver: BrowserDriverV1 | undefined,
  run: (site: {
    readonly dir: string;
    readonly origin: string;
    readonly requests: ToolWriteRequestV1[];
    readonly tool: (
      name: string,
      args?: Record<string, unknown>,
    ) => Promise<{ readonly content: string; readonly status: string }>;
  }) => Promise<void>,
  skip: (reason: string) => void,
  privateDetails: readonly PrivateDetailV1[] = [],
): Promise<void> {
  const html = (response: ServerResponse, body: string) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(body);
  };
  const server = createServer((request, response) => {
    if (request.url === "/prices") {
      setTimeout(() => response.end("Prices from £12"), 400);
    } else if (request.url === "/saved") {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      // Slower than the old fixed wait, which reported the page being left.
      request.on("end", () =>
        setTimeout(
          () =>
            html(
              response,
              `<title>Saved</title><p>Saved ${body.replaceAll("&", " ")}</p>`,
            ),
          500,
        ),
      );
    } else if (request.url === "/report.csv") {
      response.writeHead(200, {
        "content-disposition": 'attachment; filename="report.csv"',
        "content-type": "text/csv",
      });
      response.end("a,b\n1,2\n");
    } else if (request.url?.startsWith("/found")) {
      html(response, `<title>Found</title><p>Results ${request.url}</p>`);
    } else if (request.url === "/second") {
      html(response, "<title>Second</title><p>Second page</p>");
    } else if (request.url === "/covered") html(response, COVERED);
    else if (request.url === "/nested") html(response, NESTED);
    else if (request.url === "/inner") html(response, INNER);
    else if (request.url === "/escape") {
      response.writeHead(302, { location: "http://169.254.169.254/latest" });
      response.end();
    } else html(response, HOME);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = await mkdtemp(join(tmpdir(), "teyrin-browser-steps-"));
  const requests: ToolWriteRequestV1[] = [];
  const gate: ToolWriteGateV1 = {
    async run(request, execute) {
      requests.push(request);
      return { ...(await execute()), status: "done" };
    },
  };
  const manager = new BrowserControlManager({
    allowDownloads: true,
    ...(driver ? { driver } : {}),
    headless: true,
  });
  const tools = guardPrivateDetails(
    buildBrowserTools({
      downloadDirectory: dir,
      readDownload: (path) => readFile(path, "utf8"),
      gate,
      manager,
      maxResultBytes: 16_000,
      privateDetails: () => privateDetails,
      resolveUploads: uploadResolver(dir),
    }),
    () => manager,
    () => privateDetails,
  );
  let call = 0;
  try {
    try {
      await manager.open(`${origin}/`);
    } catch (error) {
      skip(`No browser available here: ${String(error)}`);
      return;
    }
    await run({
      dir,
      origin,
      requests,
      tool: async (name, args = {}) => {
        const found = tools.find((entry) => entry.name === name);
        assert.ok(found, `${name} is offered`);
        call += 1;
        const result = await found.execute(args as never, undefined, {
          toolCallId: `call-${call}`,
        } as never);
        return {
          content: String(result.content),
          status: String(result.status),
        };
      },
    });
  } finally {
    await manager.stopAll("test finished").catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { force: true, recursive: true });
  }
}

for (const [name, driver] of Object.entries(DRIVERS)) {
  test(`each browser step returns the page it led to (${name})`, async (context) => {
    await withSite(
      driver,
      async ({ origin, requests, tool }) => {
        const opened = await tool("browser.open", { url: `${origin}/` });
        assert.match(opened.content, /Save details/u);
        assert.match(opened.content, /selector="#load"/u);

        // The reply takes 400 ms; the step waits for it rather than guessing.
        const loaded = await tool("browser.click", { selector: "#load" });
        assert.match(loaded.content, /Prices from £12/u);

        const again = await tool("browser.move", {
          action: "wait",
          seconds: 0,
        });
        assert.match(again.content, /Nothing on the page changed/u);

        const hovered = await tool("browser.move", {
          action: "hover",
          selector: "#menu",
        });
        assert.match(hovered.content, /Hidden item/u);

        const scrolled = await tool("browser.move", {
          action: "scroll_down",
          pages: 10,
        });
        assert.match(scrolled.content, /100% of the way down/u);

        // An ordinary link that happens to say "post" is just a link.
        const followed = await tool("browser.click", { selector: "#post" });
        assert.match(followed.content, /Second page/u);
        const back = await tool("browser.move", { action: "back" });
        assert.match(back.content, /Save details/u);
        assert.equal(requests.length, 0);
      },
      (reason) => context.skip(reason),
    );
  });

  test(`a form is filled in and submitted with one approval showing its values (${name})`, async (context) => {
    await withSite(
      driver,
      async ({ origin, requests, tool }) => {
        const opened = await tool("browser.open", { url: `${origin}/` });
        const refs = [
          ...opened.content.matchAll(/<(\w+)[^>]*>[^\n]*selector="([^"]+)"/gu),
        ];
        const refFor = (tag: string) =>
          refs.find((match) => match[1] === tag)![2]!;
        const saved = await tool("browser.fill_form", {
          fields: [
            { selector: refFor("input"), text: "Ada" },
            { selector: refFor("select"), text: "York" },
            { selector: refFor("textarea"), text: "Pay the deposit first" },
          ],
          submit_selector: "#details",
          summary: "Save these details",
        });
        assert.equal(saved.status, "success");
        assert.match(
          saved.content,
          /Saved name=Ada town=York notes=Pay\+the\+deposit\+first/u,
        );
        assert.equal(requests.length, 1);
        const shown = requests[0]!.fields
          .map((field) => field.value)
          .join("\n");
        assert.match(shown, /Ada[\s\S]*York[\s\S]*Save these details/u);

        // Several fields, then a search: nothing consequential, so no question.
        await tool("browser.open", { url: `${origin}/` });
        await tool("browser.type", {
          selector: 'input[type="search"]',
          text: "tea",
        });
        const found = await tool("browser.press_key", {
          key: "Enter",
          selector: 'input[type="search"]',
        });
        assert.match(found.content, /Results \/found\?q=tea/u);
        assert.equal(requests.length, 1);

        // Enter in the details form would send it, so that does ask.
        await tool("browser.open", { url: `${origin}/` });
        await tool("browser.press_key", {
          key: "Enter",
          selector: 'input[name="name"]',
        });
        assert.equal(requests.length, 2);
      },
      (reason) => context.skip(reason),
    );
  });

  test(`a page says what each box holds, but only words the model typed (${name})`, async (context) => {
    await withSite(
      driver,
      async ({ origin, tool }) => {
        const opened = await tool("browser.open", { url: `${origin}/` });
        // Not name="name" dressed up as what is in the box.
        assert.match(opened.content, /<input label="Name" empty> selector=/u);
        // Nor the choices in a dropdown's own label.
        assert.match(opened.content, /<select label="Town" options=/u);
        const typed = await tool("browser.type", {
          selector: 'input[name="name"]',
          text: "Biscuit",
        });
        assert.match(
          typed.content,
          /<input label="Name" contains="Biscuit"> selector=/u,
        );
      },
      (reason) => context.skip(reason),
    );
  });

  test(`a form's tick boxes can be set, and ones left out are named (${name})`, async (context) => {
    await withSite(
      driver,
      async ({ origin, requests, tool }) => {
        await tool("browser.open", { url: `${origin}/` });
        const partial = await tool("browser.fill_form", {
          fields: [
            { selector: 'input[name="pet"]', text: "Biscuit" },
            { selector: 'input[value="l"]', text: "Large" },
          ],
          submit_selector: "#visit",
          summary: "Book a visit",
        });
        assert.equal(partial.status, "success", partial.content);
        // The owner sees what was missed before saying yes; the model after.
        const left = requests[0]!.fields.find(
          ({ label }) => label === "Left as they are",
        );
        assert.equal(left?.value, "First visit (not ticked)");
        assert.match(
          partial.content,
          /Left as they were: First visit \(not ticked\)/u,
        );
        assert.match(partial.content, /size=l/u);
        assert.doesNotMatch(partial.content, /first=yes/u);

        await tool("browser.open", { url: `${origin}/` });
        const full = await tool("browser.fill_form", {
          fields: [
            { selector: 'input[name="pet"]', text: "Biscuit" },
            { selector: 'input[name="first"]', text: "yes" },
            { selector: 'input[name="news"]', text: "no" },
            { selector: 'input[value="s"]', text: "yes" },
          ],
          submit_selector: "#visit",
          summary: "Book a visit",
        });
        assert.equal(full.status, "success", full.content);
        assert.match(full.content, /first=yes/u);
        assert.doesNotMatch(full.content, /news=yes/u);
        assert.match(
          JSON.stringify(requests[1]!.fields),
          /First visit","value":"Ticked"/u,
        );
        assert.match(
          JSON.stringify(requests[1]!.fields),
          /Send me news","value":"Not ticked"/u,
        );

        await tool("browser.open", { url: `${origin}/` });
        const unclear = await tool("browser.fill_form", {
          fields: [{ selector: 'input[name="first"]', text: "perhaps" }],
        });
        assert.equal(unclear.status, "error");
        assert.match(unclear.content, /tick box: use yes or no/u);
      },
      (reason) => context.skip(reason),
    );
  });

  test(`a private detail reaches the form but never the model (${name})`, async (context) => {
    await withSite(
      driver,
      async ({ origin, requests, tool }) => {
        await tool("browser.open", { url: `${origin}/` });
        const saved = await tool("browser.fill_form", {
          fields: [
            { selector: 'input[name="name"]', text: "Ada" },
            {
              selector: 'textarea[name="notes"]',
              text: "{{private:passport_number}}",
            },
          ],
          submit_selector: "#details",
          summary: "Save these details",
        });
        assert.equal(saved.status, "success", saved.content);
        // The page repeats what it was sent, so it did get the real number.
        assert.match(saved.content, /notes=\[private: Passport number\]/u);
        assert.doesNotMatch(saved.content, /9482/u);
        assert.equal(requests.length, 1);
        assert.doesNotMatch(JSON.stringify(requests), /9482/u);
        assert.match(
          JSON.stringify(requests[0]!.fields),
          /Your saved \\"Passport number\\" \(not shown to the AI\)/u,
        );
        // Neither Bypass nor an earlier yes may answer this one.
        assert.equal(requests[0]!.requiresOneTimeApproval, true);
        assert.equal(requests[0]!.safetyFloor, "unverified");

        const picture = await tool("browser.screenshot");
        assert.equal(picture.status, "error");
        assert.match(picture.content, /may be showing/u);

        await tool("browser.open", { url: `${origin}/` });
        const typed = await tool("browser.type", {
          selector: 'input[name="name"]',
          text: "{{private:passport_number}}",
        });
        assert.equal(typed.status, "success", typed.content);
        assert.doesNotMatch(typed.content, /9482|94-82/u);
        assert.match(typed.content, /<input label="Name" filled in>/u);
        assert.equal(requests.length, 2);
        assert.equal(requests[1]!.safetyFloor, "unverified");

        const unknown = await tool("browser.type", {
          selector: 'input[name="name"]',
          text: "{{private:bank}}",
        });
        assert.equal(unknown.status, "error");
        assert.match(unknown.content, /no saved private detail called bank/u);
        assert.equal(requests.length, 2);
      },
      (reason) => context.skip(reason),
      [{ label: "Passport number", value: "94-82 QX 7731" }],
    );
  });

  test(`tabs, uploads and downloads work and stay inside their limits (${name})`, async (context) => {
    await withSite(
      driver,
      async ({ dir, origin, requests, tool }) => {
        await tool("browser.open", { url: `${origin}/` });
        const popped = await tool("browser.click", { selector: "#new-tab" });
        assert.match(popped.content, /Second page/u);
        assert.match(popped.content, /\[2\] \(current\) Second/u);
        const first = await tool("browser.tabs", { action: "switch", tab: 1 });
        assert.match(first.content, /Save details/u);
        const closed = await tool("browser.tabs", { action: "close", tab: 2 });
        assert.doesNotMatch(closed.content, /Tabs:/u);
        const blocked = await tool("browser.tabs", {
          action: "open",
          url: "https://169.254.169.254/latest",
        });
        assert.equal(blocked.status, "error");
        assert.equal(requests.length, 0);

        await writeFile(join(dir, "notes.txt"), "hello");
        await writeFile(join(dir, ".env"), "KEY=1");
        const picked = await tool("browser.upload", {
          files: ["notes.txt"],
          selector: "#upload",
        });
        assert.match(picked.content, /Picked notes\.txt/u);
        assert.equal(requests.length, 1);
        for (const file of [".env", "../outside.txt"]) {
          const refused = await tool("browser.upload", {
            files: [file],
            selector: "#upload",
          });
          assert.equal(refused.status, "error", file);
        }
        assert.equal(requests.length, 1);

        const report = await tool("browser.download", { selector: "#file" });
        assert.equal(report.status, "success", report.content);
        assert.equal(requests.length, 2);
        assert.equal(
          await readFile(join(dir, "report.csv"), "utf8"),
          "a,b\n1,2\n",
        );
        // Saved is not the same as read: the model asks for that, and so does
        // the approval card.
        assert.doesNotMatch(report.content, /1,2/u);
        assert.doesNotMatch(JSON.stringify(requests[1]), /Read it/u);
        const read = await tool("browser.download", {
          read: true,
          selector: "#file",
        });
        assert.match(read.content, /What the file says:[^]*a,b\n1,2/u);
        assert.match(JSON.stringify(requests[2]!.fields), /Read it/u);
        assert.equal(
          await readFile(join(dir, "report (1).csv"), "utf8"),
          "a,b\n1,2\n",
        );
      },
      (reason) => context.skip(reason),
    );
  });

  test(`pages in frames and shadow roots, dialogs, redirects and screenshots are handled (${name})`, async (context) => {
    await withSite(
      driver,
      async ({ origin, tool }) => {
        const opened = await tool("browser.open", { url: `${origin}/nested` });
        const ref = (label: string) =>
          new RegExp(`"${label}"[^\\n]*selector="([^"]+)"`, "u").exec(
            opened.content,
          )?.[1] ?? assert.fail(`${label} is listed`);
        await tool("browser.type", { selector: ref("Inner"), text: "framed" });
        await tool("browser.click", { selector: ref("Save inner") });
        const shadow = await tool("browser.click", {
          selector: ref("Shadow"),
        });
        assert.match(shadow.content, /Inner says framed/u);
        assert.match(shadow.content, /Shadow pressed/u);
        const asked = await tool("browser.click", { selector: "#ask" });
        assert.match(asked.content, /Answered false/u);
        const date = await tool("browser.type", {
          selector: "#date",
          text: "2027-01-31",
        });
        assert.match(date.content, /Date 2027-01-31/u);
        const shot = await tool("browser.screenshot");
        assert.equal(shot.status, "success", shot.content);
        const escaped = await tool("browser.open", { url: `${origin}/escape` });
        assert.equal(escaped.status, "error");
        assert.match(escaped.content, /Blocked/u);
      },
      (reason) => context.skip(reason),
    );
  });
}

test("a box and a button behind a banner still work, and the banner is not pressed", async (context) => {
  await withSite(
    DRIVERS["the pane's driver"],
    async ({ origin, tool }) => {
      await tool("browser.open", { url: `${origin}/covered` });
      await tool("browser.type", { selector: "#search", text: "walls" });
      const went = await tool("browser.click", { selector: "#go" });
      assert.match(went.content, /Searched walls/u);
      assert.doesNotMatch(went.content, /Banner pressed/u);
    },
    (reason) => context.skip(reason),
  );
});

test("keys that reach the clipboard or the browser itself are refused", () => {
  for (const key of ["Enter", "Shift+Tab", "Control+K", "a", "ArrowDown"]) {
    assert.equal(assertBrowserKey(key), key);
  }
  for (const key of ["Meta+V", "Control+C", "Control+W", "Alt+F4", "Enterr"]) {
    assert.throws(() => assertBrowserKey(key), /not a key/u, key);
  }
});

test("a suggested file name cannot leave the folder or overwrite", () => {
  assert.equal(safeDownloadName("../../.ssh/config"), "config");
  assert.equal(safeDownloadName("C:\\Windows\\run.exe"), "run.exe");
  assert.equal(safeDownloadName(".bashrc"), "bashrc");
  assert.equal(safeDownloadName(".."), "download");
  assert.equal(
    freeDownloadPath("/tmp/d", "a.pdf", (path) =>
      path.replace(/\\/gu, "/").endsWith("/a.pdf"),
    ),
    join("/tmp/d", "a (1).pdf"),
  );
});

test("a long public page is not treated as private, but one in the owner's own browser is", () => {
  const long = Array.from(
    { length: 400 },
    (_, line) => `Line ${line} of an ordinary encyclopaedia page.`,
  ).join("\n");
  assert.equal(classifyPageContent(long, false, false), "internal");
  assert.equal(classifyPageContent(long, false, true), "confidential");
  assert.equal(classifyPageContent("Hello", true, false), "confidential");
});
