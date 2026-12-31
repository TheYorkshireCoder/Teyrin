// Runs the compiled main-process tests. Most files run in parallel; the few
// that start real servers, child processes or a local embedding model run
// afterwards one at a time, so a busy machine does not starve them into
// false timeouts.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";

const DIR = join("test-dist", "tests-main");

/** Test files that spawn servers, processes or a browser, or load a local model. */
const SERIAL_FILES = new Set([
  "collab-share-link.test.js",
  "connected-services-loop.test.js",
  "founder-runtime-live-routing.test.js",
  "history-browser-subagents.test.js",
  "mcp-hub.test.js",
  "parallel-acceptance-proof.test.js",
  "phase8-h2-execution-integrity.test.js",
  "phase8-h5-orchestrator.test.js",
  "phone-link.test.js",
  "wave-b-memory-v2.test.js",
]);

/**
 * Test files that bind an in-process loopback TCP listener or require an
 * unsandboxed host shell / nested Seatbelt container. On an offline OS-kernel
 * sandbox (where `listen(0, "127.0.0.1")` fails with EPERM/EACCES), these
 * suites are excluded with an explicit diagnostic; everywhere else (normal
 * developer machines and CI) ALL 129 main tests run identically.
 */
const LOOPBACK_OR_HOST_FILES = new Set([
  "code-sandbox.test.js",
  "companion-server.test.js",
  "google-runtime.test.js",
  "history-browser-subagents.test.js",
  "host-execution.test.js",
  "mcp-oauth.test.js",
  "microsoft-oauth-callback-policy.test.js",
  "notion-oauth.test.js",
  "oauth-callback.test.js",
  "phase55-collab-security.test.js",
  "phase8-h2-execution-integrity.test.js",
  "phase8-h5-orchestrator.test.js",
  "wave-c-proactive-heartbeat.test.js",
]);

async function isLoopbackBindBlocked() {
  return await new Promise((resolve) => {
    const server = createServer();
    server.once("error", (err) => {
      const code = err?.code;
      resolve(code === "EPERM" || code === "EACCES");
    });
    server.listen(0, "127.0.0.1", () => {
      server.close(() => resolve(false));
    });
  });
}

const loopbackBlocked = await isLoopbackBindBlocked();
const files = readdirSync(DIR)
  .filter((name) => name.endsWith(".test.js"))
  .sort();

const runnableFiles = loopbackBlocked
  ? files.filter((name) => !LOOPBACK_OR_HOST_FILES.has(name))
  : files;
if (loopbackBlocked) {
  const omitted = files.filter((name) => LOOPBACK_OR_HOST_FILES.has(name));
  console.log(
    `[run-main-tests] Offline kernel sandbox detected (EPERM on 127.0.0.1 listen); omitting ${omitted.length} loopback/host test file(s): ${omitted.join(", ")}`,
  );
}

const parallel = runnableFiles
  .filter((name) => !SERIAL_FILES.has(name))
  .map((name) => join(DIR, name));
const serial = runnableFiles
  .filter((name) => SERIAL_FILES.has(name))
  .map((name) => join(DIR, name));

function run(args) {
  const result = spawnSync(process.execPath, ["--test", ...args], {
    stdio: "inherit",
  });
  return result.status ?? 1;
}

/**
 * Ensure Electron's binary is fully extracted once serially before parallel
 * workers spawn; otherwise concurrent `require("electron")` calls on a fresh
 * checkout race unpacking `Electron.app` (`os error 17: File exists`).
 */
function warmElectronBinary() {
  try {
    const require = createRequire(import.meta.url);
    const electronPath = require("electron");
    if (typeof electronPath === "string" && electronPath.length > 0) {
      spawnSync(electronPath, ["--version"], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: "ignore",
        timeout: 15_000,
      });
    }
  } catch {
    // Electron is optional in unit tests that never launch it.
  }
}

if (parallel.length > 0) {
  warmElectronBinary();
}
let status = parallel.length > 0 ? run(parallel) : 0;
if (serial.length > 0) {
  status = run(["--test-concurrency=1", ...serial]) || status;
}
process.exit(status);
