/* global process */

// Smoke test for the packaged macOS app (M10). Run after `pnpm run pack:mac`:
//
//   node --test tests-packaged/mac-packaged-smoke.test.mjs
//
// It uses the built Teyrin.app's own Electron (as Node) and its app.asar, so
// it checks what ships, not the development tree:
//   1. every package the main process imports is inside the archive;
//   2. browser control's Playwright launches an installed Chrome, Edge or
//      Chromium headless and reads a local page (no network, no download);
//   3. the shipped document tool creates and stores a Word file without a VM.
// Orchestrate against fixtures is covered by tests-main (phase8-h5).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const DESKTOP_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(DESKTOP_DIR, "..", "..");
const app = resolve(
  process.env.TEYRIN_APP ?? join(DESKTOP_DIR, "release/mac-arm64/Teyrin.app"),
);
const electron = join(app, "Contents", "MacOS", "Teyrin");
const asar = join(app, "Contents", "Resources", "app.asar");
const skip =
  process.platform !== "darwin" || !existsSync(electron) || !existsSync(asar)
    ? "needs a packaged Teyrin.app (pnpm run pack:mac) on macOS"
    : false;

/** Runs a script inside the packaged app's Electron, as Node. */
function runInApp(script, timeout = 60_000) {
  const result = spawnSync(electron, ["-e", script], {
    encoding: "utf8",
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      HOME: process.env.HOME,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TEYRIN_ASAR: asar,
    },
    timeout,
  });
  return {
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    status: result.status,
  };
}

function asarModule() {
  const require = createRequire(import.meta.url);
  return require(
    require.resolve("@electron/asar", {
      paths: [
        DESKTOP_DIR,
        process.cwd(),
        join(REPO_ROOT, "node_modules/.pnpm/node_modules"),
      ],
    }),
  );
}

function asarFiles() {
  return new Set(
    asarModule()
      .listPackage(asar)
      .map((entry) => entry.replace(/^[/\\]/u, "")),
  );
}

test(
  "every package the main process imports ships in the archive",
  { skip },
  () => {
    const files = asarFiles();
    const mainFiles = [...files].filter(
      (file) => file.startsWith("dist/main/") && file.endsWith(".js"),
    );
    assert.ok(mainFiles.length > 0, "no compiled main process in the archive");
    const missing = new Set();
    const builtin = new Set(
      createRequire(import.meta.url)("node:module").builtinModules,
    );
    const runInsideArchive = (name) =>
      files.has(`node_modules/${name}/package.json`);
    for (const file of mainFiles) {
      const source = asarModule().extractFile(asar, file).toString("utf8");
      for (const match of source.matchAll(
        /(?<![.\w$#])(?:require\(|import\()\s*["']([^"'./][^"']*)["']/gu,
      )) {
        const specifier = match[1];
        if (specifier.startsWith("node:") || specifier === "electron") continue;
        const name = specifier.startsWith("@")
          ? specifier.split("/").slice(0, 2).join("/")
          : specifier.split("/")[0];
        if (builtin.has(name)) continue;
        if (!runInsideArchive(name)) missing.add(`${name} (from ${file})`);
      }
    }
    // Optional fallbacks the code tries after playwright-core.
    for (const optional of [...missing]) {
      if (/^(?:playwright|@playwright\/test) /u.test(optional)) {
        missing.delete(optional);
      }
    }
    assert.deepEqual([...missing], []);
    assert.ok(
      files.has("node_modules/playwright-core/package.json"),
      "playwright-core is not packaged",
    );
  },
);

test(
  "browser control launches an installed browser from the packaged app",
  { skip },
  (t) => {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ].filter((path) => existsSync(path));
    if (candidates.length === 0) {
      t.skip("no installed Chrome, Edge or Chromium");
      return;
    }
    const browserPage = `<title>Teyrin smoke</title><input id="field"><button id="preview" onclick="document.querySelector('p').textContent = document.querySelector('input').value">Preview</button><p>Ready</p>`;
    const { output, status } = runInApp(
      `
    const assert = require("node:assert/strict");
    const { createServer } = require("node:http");
    const { BrowserControlManager } = require(process.env.TEYRIN_ASAR + "/dist/main/browser-control.js");
    (async () => {
      const server = createServer((_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(${JSON.stringify(browserPage)});
      });
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      const origin = "http://127.0.0.1:" + server.address().port;
      const browser = new BrowserControlManager({ allowLoopback: true, allowedLoopbackOrigins: [origin] });
      try {
        await browser.open(origin);
        const page = await browser.readPage();
        assert.equal(page.title, "Teyrin smoke");
        const input = page.elements.find(element => element.tag === "input");
        const button = page.elements.find(element => element.text === "Preview");
        assert.ok(input && button);
        await browser.type(input.selector, "Local browser fixture");
        await browser.click(button.selector);
        assert.match((await browser.readPage()).text, /Local browser fixture/);
        assert.ok((await browser.screenshot()).png.length > 0);
        await browser.stopAll();
        assert.equal(browser.getState().active, false);
        process.stdout.write("TITLE=" + page.title);
      } finally {
        await browser.stopAll();
        server.close();
      }
    })().catch((error) => { process.stderr.write(String(error && error.stack || error)); process.exit(1); });
    `,
      90_000,
    );
    assert.equal(status, 0, output);
    assert.match(output, /TITLE=Teyrin smoke/u);
  },
);

test("the packaged browser pane opens, works and hands back", { skip }, () => {
  const result = spawnSync(
    process.execPath,
    ["--test", join(DESKTOP_DIR, "tests-packaged/browser-pane.test.mjs")],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        // Otherwise this counts as part of the present test run.
        NODE_TEST_CONTEXT: undefined,
        TEYRIN_MAIN_DIR: join(asar, "dist/main"),
      },
      timeout: 60_000,
    },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /pass 1/u);
});

test(
  "the packaged document tool creates and stores a Word file without a worker",
  { skip },
  () => {
    const directory = mkdtempSync(join(tmpdir(), "teyrin-packaged-smoke-"));
    try {
      const target = join(directory, "smoke.docx");
      const script = join(directory, "main.cjs");
      const profile = join(directory, "profile");
      const log = join(directory, "electron.log");
      mkdirSync(profile);
      writeFileSync(
        script,
        `
      const { app } = require("electron");
      app.setPath("userData", ${JSON.stringify(profile)});
      app.on("window-all-closed", () => {});
      const watchdog = setTimeout(() => app.exit(1), 45_000);
      app.whenReady().then(async () => {
        const asar = ${JSON.stringify(asar)};
        const library = (name) => import(asar + "/node_modules/@teyrin/" + name + "/dist/index.js");
        const { LocalStateStore } = await library("local-state");
        const { DocumentEngineRepository, GeneratedArtifactRepositoryV2 } = await library("document-engine");
        const { CONTROL_PLANE_SESSION_CONTRACT_VERSION } = await library("contracts");
        const { DocumentAuthoring } = require(asar + "/dist/main/document-authoring.js");
        const { DesktopDocumentRuntime } = require(asar + "/dist/main/document-runtime.js");
        const { documentTools } = require(asar + "/dist/main/chat-tools.js");
        const { createElectronHtmlPngRenderer } = require(asar + "/dist/main/html-pdf-renderer.js");
        const store = new LocalStateStore({
          databasePath: ${JSON.stringify(join(directory, "state.sqlite"))},
          keyProvider: { getProfileKey: () => ({ key: require("crypto").randomBytes(32), keyId: "smoke" }) },
          profileId: "smoke",
        });
        try {
          const scope = { tenantId: "tenant_smoke", userId: "user_smoke", workspaceId: "workspace_smoke" };
          const session = {
            authenticatedAt: "2026-01-01T00:00:00.000Z", capabilities: ["artifact.create", "artifact.read"],
            contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION, deviceId: "device_smoke",
            expiresAt: "2099-01-01T00:00:00.000Z", processInstanceId: "process_smoke",
            scope, sessionId: "session_smoke", transport: "electron-ipc",
          };
          const documents = new DesktopDocumentRuntime({
            generatedRepository: new GeneratedArtifactRepositoryV2(store),
            previewDirectory: ${JSON.stringify(directory)},
            repository: new DocumentEngineRepository(store),
            session,
            taskEvents: { append: async () => undefined },
            worker: { execute: () => { throw new Error("The worker must not be required."); } },
          });
          const authoring = new DocumentAuthoring(documents, {}, { renderHtmlToPng: createElectronHtmlPngRenderer() });
          const tool = documentTools({
            create: (args, signal) => authoring.create(args, "task_smoke", "request_smoke", signal, "internal"),
          }, 8_000).find((entry) => entry.name === "documents.create");
          const output = await tool.execute({
            kind: "document", title: "Smoke",
            blocks: [{ type: "heading", level: 1, text: "Packaged" }, { type: "paragraph", text: "Export works." }],
          }, new AbortController().signal);
          if (output.status !== "success") throw new Error(JSON.stringify(output));
          const locator = documents.artifactLocatorsForTask("task_smoke")[0];
          const artifact = documents.officeArtifact(locator.artifactId);
          if (!artifact || artifact.format !== "docx") throw new Error("The Word file was not stored.");
          if (documents.officeArtifactPreviews(locator.artifactId).length === 0) throw new Error("The Word preview was not rendered.");
          require("fs").writeFileSync(${JSON.stringify(target)}, artifact.bytes);
          process.stdout.write("BYTES=" + artifact.bytes.length);
        } finally {
          store.close();
        }
      }).then(() => {
        clearTimeout(watchdog);
        app.exit(0);
      }, (error) => {
        process.stderr.write(String(error && error.stack || error));
        app.exit(1);
      });
      `,
      );
      // Launch the same-version development Electron with an isolated entry
      // point so the packaged modules can use real BrowserWindow APIs
      // without loading the owner's profile or altering the archive.
      const developmentElectron = createRequire(import.meta.url)("electron");
      const bundle = resolve(developmentElectron, "../../..");
      const result = spawnSync(
        "/usr/bin/open",
        [
          "-W",
          "-n",
          "-a",
          bundle,
          "--stdout",
          log,
          "--stderr",
          log,
          "--args",
          script,
        ],
        { encoding: "utf8", timeout: 60_000 },
      );
      const output = existsSync(log)
        ? readFileSync(log, "utf8")
        : result.stderr;
      assert.equal(result.status, 0, output);
      assert.match(output, /BYTES=\d+/u);
      const bytes = readFileSync(target);
      // A .docx is a zip archive.
      assert.equal(bytes.subarray(0, 2).toString("latin1"), "PK");
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  },
);
