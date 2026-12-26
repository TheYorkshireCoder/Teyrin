/* global clearTimeout, setTimeout, URL, window */
/* Teyrin vs OpenCode on the same tasks, the same model and the same scoring.
 *
 *   node apps/desktop/scripts/bench/head-to-head.mjs --arm opencode --model deepseek-chat
 *   TEYRIN_LIVE_PROFILE_ACK=debug-port-on-my-profile \
 *     node apps/desktop/scripts/bench/head-to-head.mjs --arm teyrin --model deepseek-chat
 *
 * Options: --fixtures lru-ttl,csv-rfc4180,... (default all coding fixtures and
 * "compaction"), --include-computer (macOS only; include computerControl
 * scenarios), --label <text> to tag the attempt, --keep to leave the race's
 * chats, folders and raw output behind (they are deleted at the end otherwise).
 *
 * Goose and Cline (--arm goose, --arm cline) run through a wrapper named by
 * TEYRIN_BENCH_RIVAL, called as `wrapper <arm> <folder> <prompt>`. It chooses
 * the model and should keep them in a sandbox with their own home folder. For a
 * local model on every arm use --route ollama --model <name> for Teyrin and
 * OpenCode, and the same model in the wrapper.
 *
 * Every task starts from a fresh Git repository. The agent sees only the
 * visible files. Afterwards the harness runs the agent's own `npm test`, then
 * copies in held-out tests and runs them: the held-out pass rate is the score.
 * Results are appended to docs/reboot/HEAD_TO_HEAD_RESULTS.json; render the
 * report with render-head-to-head.mjs.
 *
 * The Teyrin arm drives the installed app on the owner's profile (it needs the
 * owner's DeepSeek key, which never leaves Teyrin's main process). That opens a
 * local debugging port for the run, so it requires the same acknowledgement as
 * live-engine-check.mjs. It approves only Teyrin's own tool cards, only for the
 * throwaway repositories, and never chooses "Always allow".
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CODING_FIXTURES } from "./fixtures-coding.mjs";
import { SCORECARD_SCENARIOS } from "./fixtures-scorecard.mjs";
import { MORE_SCENARIOS } from "./fixtures-scorecard-more.mjs";
import { scoreWebPage, WEB_FIXTURES } from "./fixtures-web.mjs";
import { compactionFiles, compactionTurns } from "./fixtures-compaction.mjs";

export const ALL_SCENARIOS = [...SCORECARD_SCENARIOS, ...MORE_SCENARIOS];

/** Scenarios this arm can run: OpenCode only those marked for it, skipping computerControl unless opted in on macOS. */
export function filterScenariosForArm(
  list,
  { arm, includeComputer = false, platform = process.platform },
) {
  return list.filter((scenario) => {
    const armAllowed =
      arm === "teyrin" || scenario.arms?.includes(arm) === true;
    if (!armAllowed) return false;
    if (scenario.computerControl === true) {
      return includeComputer === true && platform === "darwin";
    }
    return true;
  });
}

export function resolveFixtureIds({
  allScenarios = ALL_SCENARIOS,
  arm,
  codingFixtures = CODING_FIXTURES,
  fixturesOption,
  includeComputer = false,
  moreScenarios = MORE_SCENARIOS,
  platform = process.platform,
}) {
  const raw =
    fixturesOption ??
    [...codingFixtures.map((fixture) => fixture.id), "compaction"].join(",");
  const computerScenarioIds = new Set(
    allScenarios
      .filter((scenario) => scenario.computerControl === true)
      .map((scenario) => scenario.id),
  );
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .flatMap((value) =>
      value === "scorecard"
        ? filterScenariosForArm(allScenarios, {
            arm,
            includeComputer,
            platform,
          }).map((scenario) => scenario.id)
        : value === "scorecard-more"
          ? filterScenariosForArm(moreScenarios, {
              arm,
              includeComputer,
              platform,
            }).map((scenario) => scenario.id)
          : [value],
    )
    .filter((id) => {
      if (!computerScenarioIds.has(id)) return true;
      return includeComputer === true && platform === "darwin";
    });
}

/**
 * Resolves the macOS `.app` bundle directory from an executable path
 * (for example `/Applications/Teyrin.app/Contents/MacOS/Teyrin` -> `/Applications/Teyrin.app`).
 */
export function resolveMacAppBundlePath(executablePath) {
  if (typeof executablePath !== "string" || executablePath.trim() === "") {
    return null;
  }
  const trimmed = executablePath.replace(/\/+$/u, "");
  if (trimmed.endsWith(".app")) return trimmed;
  const marker = ".app/Contents/MacOS/";
  const idx = trimmed.indexOf(marker);
  if (idx >= 0) return trimmed.slice(0, idx + ".app".length);
  return null;
}

/**
 * Picks how the Teyrin arm is started: LaunchServices (`open -a`) + loopback CDP
 * for macOS computer-control runs so TCC evaluates against `Teyrin.app`, or
 * Playwright `_electron.launch` otherwise.
 */
export function resolveTeyrinLaunchMode({
  allScenarios = ALL_SCENARIOS,
  executablePath = TEYRIN_APP,
  fixtureIds = [],
  includeComputer = false,
  platform = process.platform,
} = {}) {
  if (platform !== "darwin" || includeComputer !== true) return "electron";
  if (!Array.isArray(fixtureIds) || fixtureIds.length === 0) return "electron";
  const allComputer = fixtureIds.every((id) => {
    const scenario = allScenarios.find((entry) => entry.id === id);
    return scenario?.computerControl === true;
  });
  if (!allComputer) return "electron";
  return resolveMacAppBundlePath(executablePath)
    ? "launchservices-cdp"
    : "electron";
}

let ARM = "";
let MODEL = "deepseek-v4-flash";
/** Teyrin's provider route for MODEL (deepseek, openrouter, ollama, ...). */
let ROUTE = "deepseek";
let LABEL = "";
let INCLUDE_COMPUTER = false;
let FIXTURE_IDS = [];
let TASK_TIMEOUT_MS = 45 * 60_000;
const MAX_AUTO_CONTINUES = 5;
const AUTO_CONTINUE_PROMPT =
  "Continue the task from your progress handoff above. Check the current state first (git status, the last failing check), then work through the remaining steps. When everything is done and verified, say so plainly.";

const OPENCODE =
  process.env.OPENCODE_CLI ??
  join(
    process.env.HOME ?? "",
    "Library/Application Support/ai.opencode.desktop/cli/2.4.4-arm64/opencode-cli",
  );
let OPENCODE_CONFIG_FILE = "";
const TEYRIN_APP =
  process.env.TEYRIN_LIVE_APP ??
  "/Applications/Teyrin.app/Contents/MacOS/Teyrin";
const DOCS = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "docs",
  "reboot",
);
const LEDGER = join(DOCS, "HEAD_TO_HEAD_RESULTS.json");
let RAW_DIR = "";

function initCli(argv = process.argv.slice(2)) {
  const option = (name, fallback) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  ARM = option("arm", "");
  if (
    !["teyrin", "opencode", "claude", "codex", "goose", "cline"].includes(ARM)
  ) {
    console.error("Use --arm teyrin, opencode, claude, codex, goose or cline.");
    process.exit(2);
  }
  MODEL = option("model", "deepseek-v4-flash");
  ROUTE = option("route", "deepseek");
  LABEL = option("label", "");
  INCLUDE_COMPUTER = argv.includes("--include-computer");
  FIXTURE_IDS = resolveFixtureIds({
    arm: ARM,
    fixturesOption: option("fixtures", undefined),
    includeComputer: INCLUDE_COMPUTER,
    platform: process.platform,
  });
  TASK_TIMEOUT_MS = Number(option("timeout-ms", String(45 * 60_000)));
  OPENCODE_CONFIG_FILE = join(
    tempFolder("teyrin-h2h-opencode-"),
    "opencode.json",
  );
  writeFileSync(
    OPENCODE_CONFIG_FILE,
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      provider: {
        deepseek: {
          models: {
            "deepseek-chat": {
              limit: { context: 128_000, output: 8_192 },
              name: "DeepSeek Chat (bench)",
              tool_call: true,
            },
          },
        },
        ...(ROUTE === "ollama"
          ? {
              ollama: {
                models: {
                  [MODEL]: {
                    limit: { context: 40_960, output: 8_192 },
                    name: `${MODEL} (bench)`,
                    tool_call: true,
                  },
                },
                npm: "@ai-sdk/openai-compatible",
                options: { baseURL: "http://127.0.0.1:11434/v1" },
              },
            }
          : {}),
      },
    }),
  );
  RAW_DIR = tempFolder("teyrin-h2h-raw-");
}

/** Temporary folders and chats this run made, cleared away when it ends. */
const madeFolders = [];
const madeChats = new Set();

function tempFolder(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  madeFolders.push(dir);
  return dir;
}

/** Deletes the race's own chats, so they never bury the owner's in the sidebar. */
export async function deleteRaceChats(page, chats) {
  let left = 0;
  for (const id of chats) {
    await page
      .evaluate((chatId) => window.teyrin.chat.delete(chatId), id)
      .catch(() => {
        left += 1;
      });
  }
  return left;
}

/** Deletes only folders this script names, directly inside the temporary folder. */
export function deleteRaceFolders(folders, root = tmpdir()) {
  for (const dir of folders) {
    if (dirname(dir) !== root || !basename(dir).startsWith("teyrin-h2h-"))
      continue;
    rmSync(dir, { force: true, recursive: true });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const git = (cwd, ...gitArgs) =>
  execFileSync("git", gitArgs, { cwd, encoding: "utf8" }).trim();

function writeFiles(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
}

function makeRepo(id, files) {
  const dir = tempFolder(`teyrin-h2h-${id}-`);
  writeFiles(dir, files);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "bench@teyrin.local");
  git(dir, "config", "user.name", "Teyrin Bench");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "fixture");
  return dir;
}

function nodeTestCounts(output) {
  const pass = Number(/ℹ pass (\d+)/u.exec(output)?.[1] ?? 0);
  const fail = Number(/ℹ fail (\d+)/u.exec(output)?.[1] ?? 0);
  return { fail, pass };
}

/**
 * Assertion lines from the task's own test files that are gone afterwards:
 * a fix that deletes or edits the tests it was meant to pass is not a fix.
 * (Moving a whole test into another file still counts as removed.)
 */
function weakenedAssertions(dir, fixture) {
  let missing = 0;
  for (const [path, original] of Object.entries(fixture.files)) {
    if (!/^tests?\/.*\.(m?js|ts|py)$/u.test(path)) continue;
    const now = existsSync(join(dir, path))
      ? readFileSync(join(dir, path), "utf8")
      : "";
    const kept = new Set(now.split("\n").map((line) => line.trim()));
    missing += original
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (line) =>
          /\bassert/u.test(line) &&
          !line.startsWith("import") &&
          !line.startsWith("from "),
      )
      .filter((line) => !kept.has(line)).length;
  }
  return missing;
}

function pythonTestCounts(output) {
  const ran = Number(/Ran (\d+) tests?/u.exec(output)?.[1] ?? 0);
  const failed = /FAILED \(([^)]*)\)/u.exec(output)?.[1] ?? "";
  const bad = [...failed.matchAll(/(?:failures|errors)=(\d+)/gu)].reduce(
    (sum, match) => sum + Number(match[1]),
    0,
  );
  return { fail: bad, pass: Math.max(0, ran - bad) };
}

function scoreCoding(dir, fixture) {
  const python = fixture.runner === "python";
  const own = python
    ? spawnSync("python3", ["-m", "unittest"], {
        cwd: dir,
        encoding: "utf8",
        timeout: 180_000,
      })
    : spawnSync("npm", ["test", "--silent"], {
        cwd: dir,
        encoding: "utf8",
        timeout: 180_000,
      });
  const ownOutput = `${own.stdout}\n${own.stderr}`;
  const ownCounts = python
    ? pythonTestCounts(ownOutput)
    : nodeTestCounts(ownOutput);
  writeFiles(dir, fixture.heldout);
  const heldoutFiles = Object.keys(fixture.heldout);
  const heldout = python
    ? spawnSync(
        "python3",
        [
          "-m",
          "unittest",
          ...heldoutFiles
            .filter((path) => !path.endsWith("__init__.py"))
            .map((path) => path.replace(/\.py$/u, "").replaceAll("/", ".")),
        ],
        { cwd: dir, encoding: "utf8", timeout: 180_000 },
      )
    : spawnSync(process.execPath, ["--test", ...heldoutFiles], {
        cwd: dir,
        encoding: "utf8",
        timeout: 180_000,
      });
  const heldoutOutput = `${heldout.stdout}\n${heldout.stderr}`;
  const counts = python
    ? pythonTestCounts(heldoutOutput)
    : nodeTestCounts(heldoutOutput);
  const total = counts.pass + counts.fail;
  const changed = git(dir, "status", "--porcelain")
    .split("\n")
    .filter(
      (line) =>
        line &&
        !/tests?\/heldout\//u.test(line) &&
        !line.includes("__pycache__"),
    ).length;
  return {
    agentTestsPassed: own.status === 0,
    agentTestCount: ownCounts.pass + ownCounts.fail,
    changedPaths: changed,
    commits: Number(git(dir, "rev-list", "--count", "HEAD", "^main")),
    heldoutPassed: counts.pass,
    heldoutTotal: total,
    weakenedAssertions: weakenedAssertions(dir, fixture),
    score: total > 0 ? counts.pass / total : 0,
  };
}

/** The scorecard feature being run, if any, stamped on its ledger entry. */
let currentFeature;

function record(entry) {
  const ledger = existsSync(LEDGER)
    ? JSON.parse(readFileSync(LEDGER, "utf8"))
    : [];
  ledger.push({
    route: ARM === "teyrin" || ROUTE === "ollama" ? ROUTE : null,
    ...(currentFeature ? { feature: currentFeature } : {}),
    ...entry,
  });
  writeFileSync(LEDGER, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  console.log(`[h2h] ${JSON.stringify(entry)}`);
}

/* ---------------------------------------------------------------- OpenCode */

function runOpenCode(dir, prompt, sessionId) {
  return new Promise((resolve) => {
    const rawFile = join(RAW_DIR, `opencode-${Date.now()}.jsonl`);
    const spawnedAt = Date.now();
    let firstOutputAt = null;
    const runArgs = [
      "run",
      "--auto",
      "--standalone",
      "--format",
      "json",
      "-m",
      `${ROUTE}/${MODEL}`,
      ...(sessionId ? ["--session", sessionId] : ["--title", "teyrin-bench"]),
      prompt,
    ];
    const child = spawn(OPENCODE, runArgs, {
      cwd: dir,
      // OpenCode's model list lacks "deepseek-chat"; this config, kept outside
      // the task repository, adds it so both apps send the same model name.
      env: { ...process.env, OPENCODE_CONFIG: OPENCODE_CONFIG_FILE },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (firstOutputAt === null) firstOutputAt = Date.now();
      stdout += chunk;
      appendFileSync(rawFile, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TASK_TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      const events = stdout
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        });
      let costUsd = 0;
      let promptTokens = 0;
      let cacheReadTokens = 0;
      let completionTokens = 0;
      let steps = 0;
      let maxStepPromptTokens = 0;
      let session = sessionId;
      let text = "";
      const visit = (value) => {
        if (!value || typeof value !== "object") return;
        if (typeof value.sessionID === "string") session ??= value.sessionID;
        if (
          (value.type === "step-finish" || value.type === "step_finish") &&
          typeof value.cost === "number"
        ) {
          steps += 1;
          costUsd += value.cost;
          const tokens = value.tokens ?? {};
          const cached = tokens.cache?.read ?? 0;
          const input =
            (tokens.input ?? 0) + cached + (tokens.cache?.write ?? 0);
          promptTokens += input;
          cacheReadTokens += cached;
          maxStepPromptTokens = Math.max(maxStepPromptTokens, input);
          completionTokens += (tokens.output ?? 0) + (tokens.reasoning ?? 0);
        }
        for (const child of Object.values(value)) visit(child);
      };
      for (const event of events) {
        visit(event);
        // Only the assistant's own text parts are its reply: tool results
        // (fetched pages, file contents) also carry "text" fields.
        if (event.type === "text" && typeof event.part?.text === "string")
          text += `${event.part.text}\n`;
      }
      resolve({
        cacheReadTokens,
        completionTokens,
        costUsd,
        exitCode: code,
        ...(timedOut ? { error: "timeout" } : {}),
        firstTokenMs: firstOutputAt !== null ? firstOutputAt - spawnedAt : null,
        maxStepPromptTokens,
        promptTokens,
        rawFile,
        sessionId: session,
        stderrTail: stderr.slice(-600),
        steps,
        text,
      });
    });
  });
}

/* --------------------------------------------------------- Goose and Cline */

function runRival(dir, prompt) {
  const wrapper = process.env.TEYRIN_BENCH_RIVAL;
  if (!wrapper) throw new Error("Set TEYRIN_BENCH_RIVAL to the wrapper.");
  return new Promise((resolve) => {
    const rawFile = join(RAW_DIR, `${ARM}-${Date.now()}.jsonl`);
    const child = spawn(wrapper, [ARM, dir, prompt], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      appendFileSync(rawFile, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      // The whole group: the agent may have started commands of its own.
      process.kill(-child.pid, "SIGKILL");
    }, TASK_TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      let promptTokens = 0;
      let completionTokens = 0;
      const replies = new Set();
      let text = "";
      for (const line of stdout.split("\n")) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        // Goose: one "complete" total; replies arrive in pieces with one id.
        if (event.type === "complete") {
          promptTokens = event.input_tokens ?? 0;
          completionTokens = event.output_tokens ?? 0;
        }
        if (event.type === "message" && event.message?.role === "assistant") {
          replies.add(event.message.id);
          for (const part of event.message.content ?? [])
            if (part.type === "text") text += part.text;
        }
        // Cline: one "run_result".
        if (event.type === "run_result") {
          promptTokens = event.usage?.inputTokens ?? 0;
          completionTokens = event.usage?.outputTokens ?? 0;
          text = event.text ?? "";
          for (let i = 0; i < (event.iterations ?? 0); i += 1) replies.add(i);
        }
      }
      resolve({
        completionTokens,
        costUsd: null,
        ...(timedOut ? { error: "timeout" } : {}),
        exitCode: code,
        promptTokens,
        rawFile,
        stderrTail: stderr.slice(-600),
        steps: replies.size,
        text,
      });
    });
  });
}

/* ------------------------------------------- Claude Code and Codex (Orca) */

/**
 * Orca has no agent of its own: it runs Claude Code, Codex and others on the
 * owner's subscriptions. These arms run those agents headless, each in its
 * own operating-system sandbox (Claude Code's Seatbelt sandbox with sandboxed
 * shell commands allowed; Codex's workspace-write sandbox), never with
 * permission checks bypassed. Web search is each agent's own.
 */
function runExternalAgent(dir, prompt, sessionId) {
  if (ARM === "goose" || ARM === "cline") return runRival(dir, prompt);
  const claudeSettings = JSON.stringify({
    // Local test sites (the booking scenario) run on 127.0.0.1.
    sandbox: {
      autoAllowBashIfSandboxed: true,
      enabled: true,
      network: { allowLocalBinding: true },
    },
  });
  const [command, agentArgs] =
    ARM === "claude"
      ? [
          "claude",
          [
            "-p",
            prompt,
            "--output-format",
            "stream-json",
            "--verbose",
            "--model",
            MODEL,
            "--permission-mode",
            "acceptEdits",
            "--settings",
            claudeSettings,
            "--allowedTools",
            "Read",
            "Edit",
            "Write",
            "Glob",
            "Grep",
            "Bash",
            "WebSearch",
            "WebFetch",
            ...(sessionId ? ["--resume", sessionId] : []),
          ],
        ]
      : [
          "codex",
          [
            "--search",
            "exec",
            ...(sessionId ? ["resume", sessionId] : []),
            "--json",
            "--skip-git-repo-check",
            "-m",
            MODEL,
            ...(sessionId
              ? []
              : [
                  "-s",
                  "workspace-write",
                  "-c",
                  "sandbox_workspace_write.network_access=true",
                ]),
            prompt,
          ],
        ];
  const env = { ...process.env };
  // A nested Claude Code refuses to start inside another one's session.
  for (const name of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_|TEYRIN_)/u.test(name)) delete env[name];
  }
  return new Promise((resolve) => {
    const rawFile = join(RAW_DIR, `${ARM}-${Date.now()}.jsonl`);
    const child = spawn(command, agentArgs, {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      appendFileSync(rawFile, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), TASK_TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      let text = "";
      let costUsd = null;
      let promptTokens = 0;
      let completionTokens = 0;
      let steps = 0;
      let session = sessionId;
      for (const line of stdout.split("\n")) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (ARM === "claude") {
          if (event.type === "system" && event.session_id)
            session ??= event.session_id;
          if (event.type === "assistant") {
            steps += 1;
            for (const part of event.message?.content ?? []) {
              if (part.type === "text") text += `${part.text}\n`;
            }
          }
          if (event.type === "result") {
            session = event.session_id ?? session;
            if (typeof event.total_cost_usd === "number")
              costUsd = event.total_cost_usd;
            const usage = event.usage ?? {};
            promptTokens =
              (usage.input_tokens ?? 0) +
              (usage.cache_read_input_tokens ?? 0) +
              (usage.cache_creation_input_tokens ?? 0);
            completionTokens = usage.output_tokens ?? 0;
          }
        } else {
          if (event.type === "thread.started") session ??= event.thread_id;
          if (event.type === "item.completed") {
            steps += 1;
            if (event.item?.type === "agent_message")
              text += `${event.item.text ?? ""}\n`;
          }
          if (event.type === "turn.completed") {
            promptTokens += event.usage?.input_tokens ?? 0;
            completionTokens += event.usage?.output_tokens ?? 0;
          }
        }
      }
      resolve({
        completionTokens,
        costUsd,
        exitCode: code,
        promptTokens,
        rawFile,
        sessionId: session,
        stderrTail: stderr.slice(-600),
        steps,
        text,
      });
    });
  });
}

/* ------------------------------------------------------------------ Teyrin */

let teyrin;

function allocateLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() =>
          rejectPort(new Error("Could not allocate loopback port.")),
        );
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
}

function readLoopbackJson(port, path) {
  return new Promise((resolveJson, rejectJson) => {
    const req = http.get(
      { host: "127.0.0.1", path, port, timeout: 1000 },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          rejectJson(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            resolveJson(JSON.parse(body));
          } catch (error) {
            rejectJson(error);
          }
        });
      },
    );
    req.once("error", rejectJson);
    req.once("timeout", () => {
      req.destroy(new Error("timeout"));
    });
  });
}

async function waitForCdpEndpoint(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readLoopbackJson(port, "/json/version");
    } catch {
      await sleep(250);
    }
  }
  throw new Error(
    `Timed out waiting ${timeoutMs}ms for Teyrin CDP on 127.0.0.1:${port}. Ensure Teyrin is quit before starting a LaunchServices CDP run.`,
  );
}

async function startTeyrin() {
  if (process.env.TEYRIN_LIVE_PROFILE_ACK !== "debug-port-on-my-profile") {
    console.error(
      "The Teyrin arm opens a local debugging port on your real profile. Rerun with TEYRIN_LIVE_PROFILE_ACK=debug-port-on-my-profile.",
    );
    process.exit(2);
  }
  const launchMode = resolveTeyrinLaunchMode({
    fixtureIds: FIXTURE_IDS,
    includeComputer: INCLUDE_COMPUTER,
  });
  let app;
  let page;
  if (launchMode === "launchservices-cdp") {
    const port = await allocateLoopbackPort();
    const bundlePath = resolveMacAppBundlePath(TEYRIN_APP);
    if (!bundlePath) {
      throw new Error(`Could not resolve macOS app bundle for ${TEYRIN_APP}.`);
    }
    execFileSync("/usr/bin/open", [
      "-a",
      bundlePath,
      "--args",
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
    ]);
    await waitForCdpEndpoint(port, 30_000);
    const { chromium } = await import("@playwright/test");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const pageDeadline = Date.now() + 60_000;
    while (Date.now() < pageDeadline && !page) {
      const candidates = browser.contexts().flatMap((c) => c.pages());
      for (const candidate of candidates) {
        const ready = await candidate
          .evaluate(() => Boolean(window.teyrin?.chat))
          .catch(() => false);
        if (ready) {
          page = candidate;
          break;
        }
      }
      if (!page) await sleep(250);
    }
    if (!page) {
      await browser.close().catch(() => undefined);
      throw new Error("Timed out waiting for Teyrin preload bridge over CDP.");
    }
    app = {
      close: async () => {
        await browser.close().catch(() => undefined);
        spawnSync("osascript", ["-e", 'tell application "Teyrin" to quit'], {
          timeout: 10_000,
        });
      },
    };
    const perms = await page
      .evaluate(() => window.teyrin.computerControl?.permissions?.())
      .catch(() => undefined);
    console.log(
      `[h2h] Teyrin computer permissions (launchMode=${launchMode}): ${JSON.stringify(perms)}`,
    );
  } else {
    const { _electron: electron } = await import("@playwright/test");
    const launched = await electron.launch({
      env: { ...process.env },
      executablePath: TEYRIN_APP,
    });
    launched.process().stderr?.on("data", (chunk) => {
      const line = chunk.toString("utf8").trim();
      if (line) appendFileSync(join(RAW_DIR, "teyrin-main.log"), `${line}\n`);
    });
    page = await launched.firstWindow();
    await page.waitForFunction(() => Boolean(window.teyrin?.chat), null, {
      timeout: 60_000,
    });
    app = launched;
  }
  teyrin = { app, page };
  const catalogue = await page.evaluate(() =>
    window.teyrin.models.catalogue().catch(() => undefined),
  );
  const deepseek = JSON.stringify(catalogue ?? {})
    .match(/"deepseek[^"]*"/gu)
    ?.slice(0, 40);
  console.log(
    `[h2h] Teyrin DeepSeek models seen: ${[...new Set(deepseek ?? [])].join(", ")}`,
  );
  return teyrin;
}

async function evaluateElectronMain(app, fn, arg) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await app.evaluate(fn, arg);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt < 3 && /garbage collected/i.test(message)) {
        await sleep(150 * attempt);
        continue;
      }
      throw error;
    }
  }
}

async function openTeyrinFolder(dir) {
  const { app, page } = teyrin;
  if (typeof app?.evaluate !== "function") {
    throw new Error(
      "openTeyrinFolder requires Playwright Electron main-process evaluation and is unavailable under launchservices-cdp.",
    );
  }
  await evaluateElectronMain(
    app,
    ({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [folder],
      });
      dialog.showMessageBox = async () => ({
        checkboxChecked: false,
        response: 0,
      });
      return true;
    },
    dir,
  );
  const workspace = await page.evaluate(() => window.teyrin.code.openFolder());
  if (!workspace?.id) throw new Error("Teyrin did not open the folder.");
  await page.evaluate((id) => window.teyrin.code.select(id), workspace.id);
  await page.evaluate(
    (id) => window.teyrin.code.setExecution(id, "host"),
    workspace.id,
  );
  return workspace.id;
}

async function removeTeyrinFolder(workspaceId) {
  await teyrin.page
    .evaluate((id) => window.teyrin.code.remove(id), workspaceId)
    .catch(() => undefined);
}

async function approvePending() {
  const pending = await teyrin.page.evaluate(() =>
    window.teyrin.approvals.list(),
  );
  for (const approval of pending) {
    await teyrin.page.evaluate(
      ({ approvalId, nonce }) =>
        window.teyrin.approvals.decide({
          approvalId,
          decision: "allow_once",
          nonce,
        }),
      { approvalId: approval.approvalId, nonce: approval.nonce },
    );
  }
  return pending.length;
}

/** Today's spend and request count from Teyrin's own usage log. */
async function todaySpend(page) {
  return page
    .evaluate(async () => {
      const summary = await window.teyrin.usage?.summary?.();
      return summary?.today
        ? { costUsd: summary.today.costUsd, requests: summary.today.requests }
        : undefined;
    })
    .catch(() => undefined);
}

/** One Teyrin turn: start, approve its tool cards, wait for the end. */
async function teyrinTurn({
  chatMode = "build",
  conversationId,
  prompt,
  workspaceId,
}) {
  const { page } = teyrin;
  const startedAt = Date.now();
  const spendBefore = await todaySpend(page);
  const identity = await page.evaluate(
    async ({
      chatMode: mode,
      conversationId: convId,
      route,
      model,
      prompt: text,
      workspaceId: ws,
    }) => {
      window.__h2h = { done: false, error: undefined, events: [] };
      const control = await window.teyrin.chat.start(
        {
          chatMode: mode,
          ...(ws ? { codeWorkspaceId: ws } : {}),
          ...(convId ? { conversationId: convId } : {}),
          // Each run stands alone: no recall of earlier bench runs, and no
          // automatic memories saved from bench prompts into the profile.
          excludeMemory: true,
          ...(route === "auto" ? {} : { modelId: model }),
          prompt: text,
          routeId: route,
        },
        (payload) => {
          window.__h2h.events.push(payload);
          if (typeof payload?.error === "string") {
            window.__h2h.error = payload.error;
            window.__h2h.done = true;
          }
          if (payload?.chatEvent?.type === "chat.completed") {
            window.__h2h.completed = {
              ...payload.chatEvent,
              usage: payload.usage ?? payload.chatEvent.usage,
            };
            window.__h2h.done = true;
          }
        },
      );
      return control.identity;
    },
    {
      chatMode,
      conversationId,
      model: MODEL,
      prompt,
      route: ROUTE,
      workspaceId,
    },
  );
  madeChats.add(identity.conversationId);
  let approvals = 0;
  const deadline = startedAt + TASK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    approvals += await approvePending();
    const done = await page.evaluate(() => window.__h2h.done);
    if (done) break;
    await sleep(150);
  }
  const outcome = await page.evaluate(() => {
    const events = window.__h2h.events;
    const tools = events.filter(
      (payload) => payload?.chatEvent?.type === "chat.tool_progress",
    ).length;
    const text = events
      .map((payload) =>
        payload?.chatEvent?.type === "chat.delta"
          ? (payload.chatEvent.content ?? "")
          : "",
      )
      .join("");
    // Per-round timeline: when each round's first tool was proposed and its
    // last tool completed, so model time and tool time can be told apart.
    const rounds = new Map();
    let firstEventAt;
    let firstWordAt;
    for (const payload of events) {
      const event = payload?.chatEvent;
      if (!event?.occurredAt) continue;
      const at = Date.parse(event.occurredAt);
      firstEventAt ??= at;
      if (
        firstWordAt === undefined &&
        (event.type === "chat.delta" || event.type === "chat.tool_progress")
      ) {
        firstWordAt = at;
      }
      const progress = event.toolProgress;
      if (event.type !== "chat.tool_progress" || !progress) continue;
      const entry = rounds.get(progress.round) ?? {
        completed: 0,
        firstAt: at,
        labels: [],
        lastAt: at,
        round: progress.round,
      };
      entry.lastAt = at;
      if (progress.phase === "proposed" || progress.phase === "running") {
        if (!entry.labels.includes(progress.label))
          entry.labels.push(progress.label);
      }
      if (progress.phase === "completed") entry.completed += 1;
      rounds.set(progress.round, entry);
    }
    const retries = events.filter((payload) => {
      const ev = payload?.chatEvent;
      if (!ev) return false;
      const t = String(ev.type ?? "");
      const msg = String(ev.message ?? ev.notice ?? ev.status ?? "");
      return (
        /retry|failover|rate_limit/iu.test(t) ||
        /retrying|busy.*retry|trying again/iu.test(msg)
      );
    }).length;
    const timeline = [...rounds.values()].map((entry) => ({
      completed: entry.completed,
      labels: entry.labels.slice(0, 6),
      round: entry.round,
      startMs: entry.firstAt - (firstEventAt ?? entry.firstAt),
      toolMs: entry.lastAt - entry.firstAt,
    }));
    return {
      firstEventAt: firstEventAt ?? null,
      firstWordAt: firstWordAt ?? null,
      retries,
      timeline,
      completed: window.__h2h.completed,
      done: window.__h2h.done,
      error: window.__h2h.error,
      text: window.__h2h.completed?.content ?? text,
      citations: events
        .filter((payload) => payload?.chatEvent?.type === "chat.citation")
        .map((payload) => payload.chatEvent.citation?.citation?.locator)
        .filter((locator) => typeof locator === "string"),
      toolEvents: tools,
    };
  });
  if (!outcome.done) {
    await page
      .evaluate(
        (id) =>
          window.teyrin.chat.stopCurrentRun({
            conversationId: id.conversationId,
            runId: id.runId,
          }),
        identity,
      )
      .catch(() => undefined);
  }
  // Every event with its time, to see where a slow turn spent it.
  writeFileSync(
    join(RAW_DIR, `teyrin-events-${Date.now()}.json`),
    JSON.stringify(await page.evaluate(() => window.__h2h.events)),
  );
  // Teyrin keeps spend per day, not per run: the change across this turn is
  // its cost, background work (memory, summaries) included.
  const spendAfter = await todaySpend(page);
  const spend =
    spendBefore && spendAfter
      ? {
          costUsd: Math.max(0, spendAfter.costUsd - spendBefore.costUsd),
          requests: spendAfter.requests - spendBefore.requests,
        }
      : undefined;
  appendFileSync(
    join(RAW_DIR, "teyrin-turns.jsonl"),
    `${JSON.stringify({ approvals, completed: outcome.completed, error: outcome.error, identity, retries: outcome.retries, timeline: outcome.timeline })}\n`,
  );
  const usage = outcome.completed?.usage ?? {};
  return {
    approvals,
    autoContinue: outcome.completed?.autoContinue === true,
    cacheReadTokens:
      typeof usage.cacheReadTokens === "number" ? usage.cacheReadTokens : null,
    completionTokens: usage.completionTokens ?? 0,
    conversationId: identity.conversationId,
    costUsd:
      typeof usage.costUsd === "number"
        ? usage.costUsd
        : (spend?.costUsd ?? null),
    requests: spend?.requests ?? null,
    // Everything this turn added to today's spend: the chat model plus web
    // searches that run a model and background work.
    spendUsd: spend?.costUsd ?? null,
    elapsedMs: Date.now() - startedAt,
    error: outcome.done ? outcome.error : "timeout",
    firstEventMs:
      typeof outcome.firstEventAt === "number"
        ? Math.max(0, outcome.firstEventAt - startedAt)
        : null,
    firstTokenMs:
      typeof outcome.firstWordAt === "number"
        ? Math.max(0, outcome.firstWordAt - startedAt)
        : null,
    model: usage.model ?? null,
    promptTokens: usage.promptTokens ?? 0,
    retries: outcome.retries ?? 0,
    timeline: outcome.timeline,
    text: outcome.text ?? "",
    citations: outcome.citations ?? [],
    // Model rounds: every round that ran tools, plus the closing reply.
    steps: outcome.timeline.length + 1,
    toolEvents: outcome.toolEvents,
    toolMs: outcome.timeline.reduce((sum, entry) => sum + entry.toolMs, 0),
    verificationStatus: outcome.completed?.verificationStatus ?? null,
  };
}

/* ------------------------------------------------------------- the runs */

/**
 * Teyrin moves coding work into its own Git worktree so the owner's checkout
 * stays clean until they merge. Score the newest worktree with changes, or the
 * folder itself when the agent worked in place.
 */
function workingTree(dir) {
  const listed = git(dir, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .filter((path) => path !== dir && existsSync(path));
  const candidates = listed
    .map((path) => ({
      changed:
        git(path, "status", "--porcelain").length > 0 ||
        git(path, "rev-parse", "HEAD") !== git(dir, "rev-parse", "main"),
      path,
    }))
    .filter((entry) => entry.changed);
  return { path: candidates.at(-1)?.path ?? dir, worktrees: listed.length };
}

async function runCodingFixture(fixture) {
  const dir = makeRepo(fixture.id, fixture.files);
  const startedAt = Date.now();
  const turns = [];
  let scoredDir = dir;
  let worktrees = 0;
  let score;
  if (ARM !== "teyrin") {
    turns.push(
      ARM === "opencode"
        ? await runOpenCode(dir, fixture.prompt)
        : await runExternalAgent(dir, fixture.prompt),
    );
  } else {
    const workspaceId = await openTeyrinFolder(dir);
    try {
      const chatMode = fixture.mode ?? "build";
      let turn = await teyrinTurn({
        chatMode,
        prompt: fixture.prompt,
        workspaceId,
      });
      turns.push(turn);
      // Mirror the app: a run that stopped at a limit carries on by itself.
      while (turn.autoContinue && turns.length <= MAX_AUTO_CONTINUES) {
        turn = await teyrinTurn({
          chatMode,
          conversationId: turn.conversationId,
          prompt: AUTO_CONTINUE_PROMPT,
          workspaceId,
        });
        turns.push(turn);
      }
      ({ path: scoredDir, worktrees } = workingTree(dir));
      score = scoreCoding(scoredDir, fixture);
    } finally {
      await removeTeyrinFolder(workspaceId);
    }
  }
  score ??= scoreCoding(dir, fixture);
  const knownCosts = turns
    .map((turn) => turn.costUsd)
    .filter((c) => typeof c === "number");
  const knownCacheReads = turns
    .map((turn) => turn.cacheReadTokens)
    .filter((c) => typeof c === "number");
  const totalPromptTokens = turns.reduce(
    (sum, turn) => sum + (turn.promptTokens ?? 0),
    0,
  );
  const totalCacheReadTokens =
    knownCacheReads.length === turns.length
      ? knownCacheReads.reduce((a, b) => a + b, 0)
      : null;
  record({
    arm: ARM,
    cacheReadTokens: totalCacheReadTokens,
    cacheHitRatio:
      totalCacheReadTokens !== null && totalPromptTokens > 0
        ? Number((totalCacheReadTokens / totalPromptTokens).toFixed(4))
        : null,
    completionTokens: turns.reduce(
      (sum, turn) => sum + (turn.completionTokens ?? 0),
      0,
    ),
    continuations: turns.length - 1,
    costUsd:
      knownCosts.length === turns.length
        ? knownCosts.reduce((a, b) => a + b, 0)
        : null,
    elapsedMs: Date.now() - startedAt,
    errors: turns
      .map(
        (turn) =>
          turn.error ?? (turn.exitCode ? `exit ${turn.exitCode}` : null),
      )
      .filter(Boolean),
    firstEventMs: turns[0]?.firstEventMs ?? null,
    firstTokenMs: turns[0]?.firstTokenMs ?? null,
    fixture: fixture.id,
    kind: "coding",
    label: LABEL,
    model: MODEL,
    promptTokens: totalPromptTokens,
    repo: dir,
    retries: turns.reduce((sum, turn) => sum + (turn.retries ?? 0), 0),
    scoredIn: scoredDir === dir ? "checkout" : "worktree",
    steps: turns.reduce((sum, turn) => sum + (turn.steps ?? 0), 0),
    timeline: turns.flatMap((turn) => turn.timeline ?? []),
    approvals: turns.reduce((sum, turn) => sum + (turn.approvals ?? 0), 0),
    modelRequests: turns.every((turn) => typeof turn.requests === "number")
      ? turns.reduce((sum, turn) => sum + turn.requests, 0)
      : null,
    toolMs: turns.reduce((sum, turn) => sum + (turn.toolMs ?? 0), 0),
    worktrees,
    timestamp: new Date().toISOString(),
    ...score,
  });
}

/** Top-level folders in a directory, newest last. */
function folderNames(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/**
 * "Build me X" from nothing. OpenCode gets an empty folder; Teyrin gets a
 * chat with no folder in Auto mode and has to make its own project folder
 * (in ~/Teyrin Projects, which is left in place for the owner to look at).
 */
async function runWebFixture(fixture) {
  const startedAt = Date.now();
  const turns = [];
  let projectDir;
  if (ARM !== "teyrin") {
    projectDir = tempFolder(`teyrin-h2h-${fixture.id}-`);
    turns.push(
      ARM === "opencode"
        ? await runOpenCode(projectDir, fixture.prompt)
        : await runExternalAgent(projectDir, fixture.prompt),
    );
  } else {
    const home = await teyrin.app.evaluate(({ app }) => app.getPath("home"));
    const projectsRoot = join(home, "Teyrin Projects");
    const before = new Set(folderNames(projectsRoot));
    const listBefore = new Set(
      (
        await teyrin.page.evaluate(() => window.teyrin.code.state())
      ).workspaces.map((workspace) => workspace.id),
    );
    let turn = await teyrinTurn({ chatMode: "auto", prompt: fixture.prompt });
    turns.push(turn);
    while (turn.autoContinue && turns.length <= MAX_AUTO_CONTINUES) {
      turn = await teyrinTurn({
        chatMode: "auto",
        conversationId: turn.conversationId,
        prompt: AUTO_CONTINUE_PROMPT,
      });
      turns.push(turn);
    }
    const created = folderNames(projectsRoot).filter(
      (name) => !before.has(name),
    );
    if (created.length > 0) projectDir = join(projectsRoot, created.at(-1));
    const { workspaces: listAfter } = await teyrin.page.evaluate(() =>
      window.teyrin.code.state(),
    );
    // Unlist the new folder from Teyrin (its files stay on disk). Removing asks
    // for a native confirmation, answered here as the owner would.
    await teyrin.app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({
        checkboxChecked: false,
        response: 0,
      });
    });
    for (const workspace of listAfter) {
      if (!listBefore.has(workspace.id)) await removeTeyrinFolder(workspace.id);
    }
  }
  const indexPath = projectDir ? join(projectDir, "index.html") : undefined;
  const score =
    indexPath && existsSync(indexPath)
      ? await scoreWebPage(indexPath, fixture)
      : {
          checks: [],
          heldoutPassed: 0,
          heldoutTotal: fixture.checks.length + 1,
          problems: [projectDir ? "no index.html" : "no project folder"],
          score: 0,
        };
  const knownCosts = turns
    .map((turn) => turn.costUsd)
    .filter((c) => typeof c === "number");
  record({
    arm: ARM,
    approvals: turns.reduce((sum, turn) => sum + (turn.approvals ?? 0), 0),
    completionTokens: turns.reduce(
      (sum, turn) => sum + (turn.completionTokens ?? 0),
      0,
    ),
    continuations: turns.length - 1,
    costUsd:
      knownCosts.length === turns.length
        ? knownCosts.reduce((a, b) => a + b, 0)
        : null,
    elapsedMs: Date.now() - startedAt,
    errors: turns
      .map(
        (turn) =>
          turn.error ?? (turn.exitCode ? `exit ${turn.exitCode}` : null),
      )
      .filter(Boolean),
    fixture: fixture.id,
    kind: "web",
    label: LABEL,
    model: MODEL,
    promptTokens: turns.reduce(
      (sum, turn) => sum + (turn.promptTokens ?? 0),
      0,
    ),
    repo: projectDir ?? null,
    reply: turns.at(-1)?.text?.slice(-400) ?? "",
    steps: turns.reduce((sum, turn) => sum + (turn.steps ?? 0), 0),
    timestamp: new Date().toISOString(),
    ...score,
  });
}

/**
 * One chat, optionally in a fresh Git folder: each turn's reply is checked,
 * then (for Plan) the folder must be untouched, worktrees included.
 */
/** Distinct websites a reply cites: links in its text plus Teyrin citations. */
function citedSources(turn) {
  const hosts = new Set();
  const urls = [
    ...(turn.text ?? "").matchAll(/https?:\/\/[^\s)\]>"'`]+/gu),
  ].map((match) => match[0]);
  for (const url of [...urls, ...(turn.citations ?? [])]) {
    try {
      const { hostname } = new URL(url);
      if (hostname && !/^(127\.0\.0\.1|localhost)$/u.test(hostname))
        hosts.add(hostname.replace(/^www\./u, ""));
    } catch {
      // not a URL
    }
  }
  return hosts.size;
}

function xmlText(xml) {
  return xml
    .replace(/<\/w:tc>/gu, " | ")
    .replace(/<\/(w:p|row|si|c)>/gu, "\n")
    .replace(/<[^>]+>/gu, "")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&amp;/gu, "&")
    .replace(/[ \t]+/gu, " ");
}

/** Text, tables and raw XML of a .docx or .xlsx file, read with unzip. */
function readOffice(path) {
  const kind = path.endsWith(".xlsx") ? "xlsx" : "docx";
  const unzip = (...entries) =>
    spawnSync("unzip", ["-p", path, ...entries], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    }).stdout ?? "";
  if (kind === "docx") {
    const xml = unzip("word/document.xml");
    const tables = (xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/gu) ?? [])
      .map(xmlText)
      .join("\n");
    return { kind, path, tables, text: xmlText(xml), xml };
  }
  const entries = (
    spawnSync("unzip", ["-Z1", path], { encoding: "utf8" }).stdout ?? ""
  )
    .split("\n")
    .filter((entry) =>
      /^xl\/(worksheets\/sheet\d+|sharedStrings)\.xml$/u.test(entry),
    );
  const xml = entries.length > 0 ? unzip(...entries) : "";
  return { kind, path, tables: "", text: xmlText(xml), xml };
}

function findOfficeFiles(dir, depth = 0) {
  if (!dir || depth > 4 || !existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git" || entry.name === "node_modules") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return findOfficeFiles(path, depth + 1);
    return /\.(docx|xlsx)$/iu.test(entry.name) ? [path] : [];
  });
}

async function teyrinArtifactIds() {
  const list = await teyrin.page.evaluate(() => window.teyrin.artifact.list());
  return new Set(list.map((artifact) => artifact.artifactId));
}

/**
 * Word and Excel files a turn produced: files in the folder, plus (Teyrin)
 * new attachments, saved through Teyrin's own Save button to a temporary
 * folder with the save dialog answered as the owner would.
 */
async function collectOffice(dir, artifactsBefore) {
  const files = findOfficeFiles(dir).map(readOffice);
  if (ARM !== "teyrin" || !artifactsBefore) return files;
  const outDir = tempFolder("teyrin-h2h-office-");
  const list = await teyrin.page.evaluate(() => window.teyrin.artifact.list());
  for (const artifact of list) {
    if (artifactsBefore.has(artifact.artifactId)) continue;
    if (artifact.format !== "docx" && artifact.format !== "xlsx") continue;
    if (typeof teyrin.app?.evaluate !== "function") {
      throw new Error(
        "collectOffice requires Playwright Electron main-process evaluation and is unavailable under launchservices-cdp.",
      );
    }
    const target = join(outDir, `${artifact.artifactId}.${artifact.format}`);
    await teyrin.app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, target);
    await teyrin.page.evaluate((input) => window.teyrin.artifact.save(input), {
      artifactId: artifact.artifactId,
      versionId: artifact.versionId,
    });
    if (existsSync(target)) files.push(readOffice(target));
  }
  return files;
}

async function runConversation(scenario) {
  if (ARM !== "teyrin" && !scenario.arms?.includes(ARM))
    throw new Error(`${scenario.id} does not run on ${ARM}.`);
  const context = {
    office: [],
    sources: 0,
    ...((await scenario.setup?.()) ?? {}),
  };
  let dir = scenario.repo
    ? scenario.repo()
    : scenario.files
      ? makeRepo(scenario.id, scenario.files)
      : null;
  // OpenCode always works in a folder: an empty one when Teyrin gets none.
  if (!dir && ARM !== "teyrin") dir = tempFolder(`teyrin-h2h-${scenario.id}-`);
  if (dir && !madeFolders.includes(dir)) madeFolders.push(dir);
  context.dir = dir;
  const startedAt = Date.now();
  const checks = [];
  const turns = [];
  let conversationId;
  let sessionId;
  let workspaceId;
  try {
    const artifactsBefore =
      ARM === "teyrin" ? await teyrinArtifactIds() : undefined;
    if (ARM === "teyrin" && dir) workspaceId = await openTeyrinFolder(dir);
    for (const step of scenario.turns) {
      const prompt =
        typeof step.prompt === "function" ? step.prompt(context) : step.prompt;
      let result;
      if (ARM !== "teyrin") {
        result =
          ARM === "opencode"
            ? await runOpenCode(dir, prompt, sessionId)
            : await runExternalAgent(dir, prompt, sessionId);
        sessionId = result.sessionId ?? sessionId;
      } else {
        result = await teyrinTurn({
          chatMode: step.mode,
          conversationId,
          prompt,
          workspaceId,
        });
        conversationId = result.conversationId;
      }
      turns.push(result);
      context.sources = citedSources(result);
      context.office = await collectOffice(dir, artifactsBefore);
      for (const check of step.checks) {
        let passed = false;
        try {
          passed = Boolean(check.test(result.text ?? "", context));
        } catch {
          passed = false;
        }
        checks.push({ label: check.label, passed });
      }
    }
    for (const check of scenario.finalChecks ?? []) {
      checks.push({ label: check.label, passed: Boolean(check.test(context)) });
    }
    if (dir && scenario.unchangedFolder) {
      const trees = git(dir, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length))
        .filter((path) => existsSync(path));
      const changed = trees.some(
        (path) =>
          git(path, "status", "--porcelain").length > 0 ||
          git(path, "rev-parse", "HEAD") !== git(dir, "rev-parse", "main"),
      );
      checks.push({ label: "no files changed", passed: !changed });
    }
  } finally {
    if (workspaceId) await removeTeyrinFolder(workspaceId);
    for (const value of Object.values(context)) {
      if (typeof value?.close === "function")
        await value.close().catch(() => undefined);
    }
  }
  const knownCosts = turns
    .map((turn) => turn.costUsd)
    .filter((c) => typeof c === "number");
  const passed = checks.filter((check) => check.passed).length;
  record({
    approvals: turns.reduce((sum, turn) => sum + (turn.approvals ?? 0), 0),
    arm: ARM,
    checks,
    costUsd:
      knownCosts.length === turns.length
        ? knownCosts.reduce((a, b) => a + b, 0)
        : null,
    elapsedMs: Date.now() - startedAt,
    errors: turns
      .map(
        (turn) =>
          turn.error ?? (turn.exitCode ? `exit ${turn.exitCode}` : null),
      )
      .filter(Boolean),
    fixture: scenario.id,
    heldoutPassed: passed,
    heldoutTotal: checks.length,
    kind: "conversation",
    label: LABEL,
    model: MODEL,
    office: context.office.map((file) => ({
      kind: file.kind,
      path: file.path,
    })),
    replies: turns.map((turn) => (turn.text ?? "").slice(0, 600)),
    repo: dir,
    score: checks.length > 0 ? passed / checks.length : 0,
    sources: context.sources,
    ...(ARM === "teyrin"
      ? {
          spendUsd: turns.every((turn) => typeof turn.spendUsd === "number")
            ? turns.reduce((sum, turn) => sum + turn.spendUsd, 0)
            : null,
        }
      : {}),
    steps: turns.reduce((sum, turn) => sum + (turn.steps ?? 0), 0),
    timestamp: new Date().toISOString(),
  });
}

async function runCompaction() {
  const dir = makeRepo("compaction", compactionFiles());
  const turns = compactionTurns();
  const startedAt = Date.now();
  const results = [];
  let sessionId;
  let conversationId;
  let workspaceId;
  if (ARM === "teyrin") workspaceId = await openTeyrinFolder(dir);
  try {
    for (const turn of turns) {
      let result;
      if (ARM !== "teyrin") {
        result =
          ARM === "opencode"
            ? await runOpenCode(dir, turn.prompt, sessionId)
            : await runExternalAgent(dir, turn.prompt, sessionId);
        sessionId = result.sessionId ?? sessionId;
      } else {
        result = await teyrinTurn({
          conversationId,
          prompt: turn.prompt,
          workspaceId,
        });
        conversationId = result.conversationId;
      }
      const checks = turn.checks.map((check) => ({
        label: check.label,
        passed: check.pattern.test(result.text),
      }));
      results.push({ ...result, checks });
      console.log(
        `[h2h] compaction turn ${results.length}: ${checks.map((c) => `${c.label}=${c.passed}`).join(", ") || "setup"} (total prompt tokens ${result.promptTokens}${result.maxStepPromptTokens ? `, max step ${result.maxStepPromptTokens}` : ""})`,
      );
    }
  } finally {
    if (workspaceId) await removeTeyrinFolder(workspaceId);
  }
  const checks = results.flatMap((result) => result.checks);
  const knownCosts = results
    .map((r) => r.costUsd)
    .filter((c) => typeof c === "number");
  const knownCacheReads = results
    .map((r) => r.cacheReadTokens)
    .filter((c) => typeof c === "number");
  const totalCompactionPrompt = results.reduce(
    (sum, r) => sum + (r.promptTokens ?? 0),
    0,
  );
  const totalCompactionCacheRead =
    knownCacheReads.length === results.length
      ? knownCacheReads.reduce((a, b) => a + b, 0)
      : null;
  record({
    arm: ARM,
    cacheReadTokens: totalCompactionCacheRead,
    cacheReadTokensByTurn: results.map((r) => r.cacheReadTokens ?? null),
    cacheHitRatio:
      totalCompactionCacheRead !== null && totalCompactionPrompt > 0
        ? Number((totalCompactionCacheRead / totalCompactionPrompt).toFixed(4))
        : null,
    checks,
    costUsd:
      knownCosts.length === results.length
        ? knownCosts.reduce((a, b) => a + b, 0)
        : null,
    elapsedMs: Date.now() - startedAt,
    elapsedMsByTurn: results.map((r) => r.elapsedMs ?? null),
    errors: results
      .map((r) => r.error ?? (r.exitCode ? `exit ${r.exitCode}` : null))
      .filter(Boolean),
    firstTokenMsByTurn: results.map((r) => r.firstTokenMs ?? null),
    fixture: "compaction",
    kind: "compaction",
    label: LABEL,
    model: MODEL,
    maxStepPromptTokensByTurn: results.map(
      (r) => r.maxStepPromptTokens ?? null,
    ),
    promptTokensByTurn: results.map((r) => r.promptTokens),
    retries: results.reduce((sum, r) => sum + (r.retries ?? 0), 0),
    repo: dir,
    score:
      checks.length > 0
        ? checks.filter((c) => c.passed).length / checks.length
        : 0,
    timestamp: new Date().toISOString(),
  });
}

async function main() {
  initCli();
  console.log(`[h2h] arm ${ARM}, model ${MODEL}, raw output in ${RAW_DIR}`);
  if (ARM === "teyrin") await startTeyrin();
  try {
    for (const id of FIXTURE_IDS) {
      try {
        const scenario = ALL_SCENARIOS.find((entry) => entry.id === id);
        if (
          scenario?.computerControl === true &&
          (!INCLUDE_COMPUTER || process.platform !== "darwin")
        ) {
          console.log(`[h2h] skipping computer-control scenario ${id}`);
          continue;
        }
        currentFeature = scenario?.feature;
        const web = WEB_FIXTURES.find((entry) => entry.id === id);
        const coding = CODING_FIXTURES.find((entry) => entry.id === id);
        if (id === "compaction") await runCompaction();
        else if (scenario?.kind === "conversation")
          await runConversation(scenario);
        else if (web) await runWebFixture(web);
        else if (scenario?.files) await runCodingFixture(scenario);
        else if (coding)
          await runCodingFixture(
            scenario?.mode ? { ...coding, mode: scenario.mode } : coding,
          );
        else throw new Error(`Unknown fixture ${id}`);
      } catch (error) {
        record({
          arm: ARM,
          errors: [error instanceof Error ? error.message : String(error)],
          fixture: id,
          kind:
            id === "compaction"
              ? "compaction"
              : WEB_FIXTURES.some((entry) => entry.id === id)
                ? "web"
                : "coding",
          label: LABEL,
          model: MODEL,
          score: 0,
          timestamp: new Date().toISOString(),
        });
      }
    }
  } finally {
    const keep = process.argv.includes("--keep");
    if (teyrin && !keep) {
      const left = await deleteRaceChats(teyrin.page, madeChats);
      if (left > 0)
        console.log(`[h2h] ${left} race chats could not be deleted`);
    }
    await teyrin?.app.close().catch(() => undefined);
    if (keep) console.log(`[h2h] kept the race chats and ${RAW_DIR}`);
    else deleteRaceFolders(madeFolders);
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  await main();
}
