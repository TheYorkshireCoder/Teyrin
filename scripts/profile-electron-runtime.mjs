import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP_DIR = resolve(REPO_ROOT, "apps/desktop");
const MAIN_ENTRY = resolve(DESKTOP_DIR, "dist/main/main.js");
const RENDERER_INDEX = resolve(DESKTOP_DIR, "dist/renderer/index.html");
const PACKAGED_BINARY = resolve(
  DESKTOP_DIR,
  "release/mac-arm64/Teyrin.app/Contents/MacOS/Teyrin",
);
const args = process.argv.slice(2);
const validateOnly = args.includes("--validate");
const usePackaged = args.includes("--packaged");

const requireFromDesktop = createRequire(join(DESKTOP_DIR, "package.json"));
const electronPath = requireFromDesktop("electron");
const { _electron: electron } = requireFromDesktop("@playwright/test");

function validateInputs() {
  const checks = {
    mainEntryExists: existsSync(MAIN_ENTRY),
    rendererIndexExists: existsSync(RENDERER_INDEX),
    electronBinaryExists:
      typeof electronPath === "string" && existsSync(electronPath),
    packagedBinaryExists: existsSync(PACKAGED_BINARY),
    mode: usePackaged ? "packaged-local-unsigned" : "workspace-dist",
    targetBinary: usePackaged ? PACKAGED_BINARY : electronPath,
    note: "Never launches or modifies /Applications/Teyrin.app.",
  };
  const ok = usePackaged
    ? checks.packagedBinaryExists
    : checks.mainEntryExists &&
      checks.rendererIndexExists &&
      checks.electronBinaryExists;
  return { ok, checks };
}

if (validateOnly) {
  const result = validateInputs();
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

if (!usePackaged && !existsSync(MAIN_ENTRY)) {
  console.error(
    `Missing built desktop main entry at ${MAIN_ENTRY}. Run "corepack pnpm --filter @teyrin/desktop run build" first.`,
  );
  process.exit(1);
}
if (usePackaged && !existsSync(PACKAGED_BINARY)) {
  console.error(
    `Missing local unsigned packaged binary at ${PACKAGED_BINARY}.`,
  );
  process.exit(1);
}

function percentile(values, pct) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(2));
}

async function waitForMainWindow(app, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const win of app.windows()) {
      const url = win.url();
      if (url && !url.startsWith("devtools://")) return win;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Timed out waiting for Teyrin Electron main window.");
}

async function main() {
  const profileDir = mkdtempSync(join(tmpdir(), "teyrin-electron-profile-"));
  const launchEnv = { ...process.env };
  delete launchEnv.VITE_DEV_SERVER_URL;
  delete launchEnv.ELECTRON_RUN_AS_NODE;
  delete launchEnv.OPENROUTER_API_KEY;
  delete launchEnv.OPENAI_API_KEY;
  delete launchEnv.ANTHROPIC_API_KEY;
  delete launchEnv.DEEPSEEK_API_KEY;
  delete launchEnv.GEMINI_API_KEY;

  const executablePath = usePackaged ? PACKAGED_BINARY : electronPath;
  const launchArgs = usePackaged
    ? ["--use-mock-keychain", `--user-data-dir=${profileDir}`]
    : ["--use-mock-keychain", `--user-data-dir=${profileDir}`, DESKTOP_DIR];

  let app;
  const t0 = performance.now();
  try {
    app = await electron.launch({
      args: launchArgs,
      env: launchEnv,
      executablePath,
      timeout: 30_000,
    });
    const proc = app.process();
    if (proc?.stderr) {
      proc.stderr.on("data", (chunk) => {
        const text = String(chunk).trim();
        if (text) process.stderr.write(`[electron stderr] ${text}\n`);
      });
    }
    const page = await waitForMainWindow(app);
    const electronLaunchMs = Number((performance.now() - t0).toFixed(2));

    await page.waitForLoadState("domcontentloaded", { timeout: 20_000 });
    const domContentLoadedMs = Number((performance.now() - t0).toFixed(2));

    await page.waitForFunction(
      () => Boolean(window.teyrin?.routes?.get),
      null,
      {
        timeout: 20_000,
      },
    );
    const preloadBridgeReadyMs = Number((performance.now() - t0).toFixed(2));

    const firstIpcStart = performance.now();
    await page.evaluate(() => window.teyrin.routes.get());
    const firstIpcMs = Number((performance.now() - firstIpcStart).toFixed(2));

    const ipcSamples = [];
    for (let i = 0; i < 20; i += 1) {
      const s = performance.now();
      await page.evaluate(() => window.teyrin.routes.get());
      ipcSamples.push(performance.now() - s);
    }

    const mainMem = await app.evaluate(() => {
      const m = process.memoryUsage();
      return {
        heapUsedMb: Number((m.heapUsed / (1024 * 1024)).toFixed(2)),
        rssMb: Number((m.rss / (1024 * 1024)).toFixed(2)),
      };
    });

    const rendererHeapMb = await page.evaluate(() => {
      const mem = performance.memory;
      return mem && typeof mem.usedJSHeapSize === "number"
        ? Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(2))
        : null;
    });

    const report = {
      schemaVersion: 1,
      recordedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      mode: usePackaged ? "packaged-local-unsigned" : "workspace-dist",
      electronLaunchMs,
      domContentLoadedMs,
      preloadBridgeReadyMs,
      firstIpcMs,
      ipcLatencyMs: {
        samples: ipcSamples.length,
        p50: percentile(ipcSamples, 50),
        p95: percentile(ipcSamples, 95),
        p99: percentile(ipcSamples, 99),
      },
      mainMemoryMb: mainMem,
      rendererHeapMb,
      note: "Measured local built Electron app with disposable profile and zero API keys. /Applications/Teyrin.app untouched.",
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (app) {
      await app.close().catch(() => undefined);
    }
    rmSync(profileDir, { force: true, recursive: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
