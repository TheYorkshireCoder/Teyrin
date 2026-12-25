/* global process, require, setTimeout */
// Runs inside Electron: drives the built browser pane against a local site and
// prints one line of JSON. Started by browser-pane.test.mjs.
const { createServer } = require("node:http");
const { mkdtempSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { app, BrowserWindow, session } = require("electron");

// The packaged smoke test points this at the app that ships.
const main =
  process.env.TEYRIN_MAIN_DIR ?? join(__dirname, "..", "dist", "main");
const { BrowserPane } = require(join(main, "browser-pane.js"));
const { createCdpBrowserDriver } = require(join(main, "browser-cdp-driver.js"));
const { BrowserControlManager } = require(join(main, "browser-control.js"));

const profile = mkdtempSync(join(tmpdir(), "teyrin-pane-"));
app.setPath("userData", profile);

const HOME = `<!doctype html><title>Home</title>
<label>Name <input id="name"></label>
<button id="go" type="button" onclick="document.getElementById('out').textContent = 'Hello ' + document.getElementById('name').value">Greet</button>
<p id="out"></p>
<a id="new" href="/second" target="_blank">Second</a>
<a id="file" href="/report.csv">Report</a>
<button id="draw" type="button" onclick="requestAnimationFrame(() => requestAnimationFrame(() => (document.getElementById('drawn').textContent = 'Drawn')))">Draw</button><p id="drawn"></p>
<p id="caps"></p>
<script>
  localStorage.setItem("signed-in", "yes");
  document.getElementById("caps").textContent = "node:" + typeof require + " bridge:" + typeof window.teyrin + " driven:" + navigator.webdriver;
</script>`;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run() {
  const server = createServer((request, response) => {
    if (request.url === "/report.csv") {
      response.writeHead(200, {
        "content-disposition": 'attachment; filename="report.csv"',
        "content-type": "text/csv",
      });
      response.end("a,b\n1,2\n");
    } else if (request.url === "/away") {
      response.writeHead(302, { location: "http://169.254.169.254/latest" });
      response.end();
    } else {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        request.url === "/second"
          ? "<title>Second</title><p>Second page"
          : HOME,
      );
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const window = new BrowserWindow({
    height: 700,
    opacity: 0,
    show: false,
    width: 1000,
  });
  await window.loadURL("data:text/html,<title>Teyrin</title>");
  const states = [];
  let escapes = 0;
  const pane = new BrowserPane({
    getWindow: () => window,
    onChanged: (state) => states.push(state),
    onEscape: () => (escapes += 1),
  });
  const result = {};

  // Teyrin is the first to use the browser: no tab, and no page in it yet.
  const early = new BrowserControlManager({
    driver: createCdpBrowserDriver(async () => pane.connect()),
  });
  const earlyStart = Date.now();
  result.first = await early.open(`${origin}/`);
  result.firstMs = Date.now() - earlyStart;
  const firstShot = await early.screenshot();
  result.firstShot = { height: firstShot.height, width: firstShot.width };
  result.firstBack = pane.getState().canGoBack;
  const following = Date.now();
  result.followed = (await early.click("a")).url;
  result.followMs = Date.now() - following;
  await early.close();
  await pane.clear();

  // The owner browses first.
  await pane.act({
    kind: "navigate",
    url: `127.0.0.1:${server.address().port}`,
  });
  result.owner = pane.getState();
  await pane.act({ kind: "navigate", url: "http://169.254.169.254/" });
  result.ownerBlocked = pane.getState().problem;

  // Then Teyrin takes over the same page.
  const manager = new BrowserControlManager({
    allowDownloads: true,
    driver: createCdpBrowserDriver(async () => pane.connect()),
  });
  const started = Date.now();
  result.opened = await manager.open(`${origin}/`);
  result.openMs = Date.now() - started;
  result.controlled = pane.getState().controlled;
  await manager.type("#name", "Ada");
  await manager.click("#go");
  await manager.click("#draw");
  result.read = (await manager.readPage()).text;
  await manager.perform({ key: "Escape", kind: "press" });
  result.ownEscapes = escapes;
  const contents = window.contentView.children.at(-1).webContents;
  contents.sendInputEvent({ keyCode: "Escape", type: "keyDown" });
  await pause(100);
  result.ownerEscapes = escapes;

  // Out of sight still works, at the size of a normal window.
  const shot = await manager.screenshot();
  window.setIgnoreMouseEvents(true);
  window.showInactive();
  await pause(200);
  const before = Date.now();
  await manager.screenshot();
  result.offstageShotMs = Date.now() - before;
  result.hiddenShot = { height: shot.height, width: shot.width };
  pane.setBounds({ height: 400, width: 500, x: 100, y: 50 });
  await pause(200);
  const shown = await manager.screenshot();
  result.shownShot = { height: shown.height, width: shown.width };
  result.bounds = window.contentView.children.at(-1).getBounds();

  // Another window in front stops a page drawing, though its own window still
  // counts as visible.
  const cover = new BrowserWindow({
    ...window.getBounds(),
    alwaysOnTop: true,
    backgroundColor: "#202830",
    focusable: false,
    frame: false,
    show: false,
  });
  cover.showInactive();
  await pause(200);
  window.setOpacity(1);
  await pause(800);
  await manager.open(`${origin}/`);
  const covered = Date.now();
  await manager.click("#draw");
  result.coveredRead = (await manager.readPage()).text;
  result.coveredMs = Date.now() - covered;
  window.setOpacity(0);
  cover.destroy();
  pane.setBounds(undefined);

  await manager.click("#new");
  result.tabs = await manager.tabs();
  await manager.perform({ index: 1, kind: "tab_select" });
  const saved = await manager.perform({
    directory: profile,
    kind: "download",
    maxBytes: 1_000,
    selector: "#file",
  });
  result.file = readFileSync(saved.file.path, "utf8");
  result.redirect = await manager.open(`${origin}/away`).then(
    () => "opened",
    (error) => error.message,
  );

  // Stopping leaves the owner's pages open.
  await manager.open(`${origin}/`);
  await manager.close();
  result.after = pane.getState();
  result.attached = window.contentView.children.map((view) =>
    view.webContents.debugger.isAttached(),
  );

  const store = session.fromPartition("persist:teyrin-browser");
  await store.cookies.set({ name: "who", url: origin, value: "owner" });
  await pane.clear();
  result.cookies = (await store.cookies.get({})).length;
  result.cleared = pane.getState().tabs.length;
  result.announced = states.length > 5;
  server.close();
  return result;
}

app
  .whenReady()
  .then(run)
  .then(
    (result) => process.stdout.write(`RESULT ${JSON.stringify(result)}\n`),
    (error) => process.stdout.write(`FAILED ${error.stack}\n`),
  )
  .finally(() => app.exit());
