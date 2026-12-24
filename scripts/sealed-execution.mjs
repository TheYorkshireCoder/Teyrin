import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import {
  assertManifestCompletenessV1,
  assertSingleFrozenBuildV1,
  compareSealedArmsPairedV1,
  summariseSealedBenchmarkV1,
  verifySealedManifestFilesV1,
} from "../packages/evals/dist/index.js";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const env = {
  PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};
function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

export function freezeFixtures(template, dir, bindings) {
  const entries = template.entries.map((entry) => {
    const binding = bindings[entry.taskId];
    if (
      !binding ||
      typeof binding.title !== "string" ||
      !binding.title.trim() ||
      !Array.isArray(binding.verificationCommands) ||
      !binding.verificationCommands.length ||
      !binding.verificationCommands.every(
        (item) => typeof item === "string" && item.trim(),
      )
    )
      throw new Error("Missing independent binding for " + entry.taskId);
    const promptPath = "prompts/" + entry.taskId + ".md";
    const hiddenCheckPath = "checks/" + entry.taskId + ".json";
    for (const file of [promptPath, hiddenCheckPath]) {
      if (realpathSync(join(dir, file)) !== join(realpathSync(dir), file))
        throw new Error("Use regular private fixture files");
    }
    const promptHashSha256 = sha(readFileSync(join(dir, promptPath)));
    const hiddenCheckDigestSha256 = sha(
      readFileSync(join(dir, hiddenCheckPath)),
    );
    if (
      entry.promptHashSha256 === promptHashSha256 ||
      entry.hiddenCheckDigestSha256 === hiddenCheckDigestSha256
    )
      throw new Error(
        "Replace public calibration files before freezing " + entry.taskId,
      );
    return {
      ...entry,
      boundToLocalRepo: true,
      baseCommitSha: binding.baseCommitSha,
      title: binding.title,
      verificationCommands: binding.verificationCommands,
      promptPath,
      hiddenCheckPath,
      promptHashSha256,
      hiddenCheckDigestSha256,
    };
  });
  const manifest = { ...template, entries };
  const check = verifySealedManifestFilesV1(manifest, dir, {
    requireSealedFiles: true,
  });
  if (!check.ok) throw new Error(check.errors.join("\n"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  return manifest;
}

const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

function canonicalCandidate(path) {
  const abs = resolve(path);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  if (existsSync(parent)) return join(realpathSync(parent), basename(abs));
  return abs;
}

function isInsidePath(target, root) {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
  );
}

function escapeSeatbeltPath(path) {
  return path.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function buildSeatbeltProfile({ deniedDirs, deniedFiles }) {
  const rules = ["(version 1)", "(allow default)", "(deny network*)"];
  const seenDirs = new Set();
  for (const dirPath of deniedDirs) {
    for (const candidate of [resolve(dirPath), canonicalCandidate(dirPath)]) {
      if (seenDirs.has(candidate)) continue;
      seenDirs.add(candidate);
      rules.push(
        `(deny file-read* file-write* (subpath "${escapeSeatbeltPath(candidate)}"))`,
      );
    }
  }
  const seenFiles = new Set();
  for (const filePath of deniedFiles) {
    for (const candidate of [resolve(filePath), canonicalCandidate(filePath)]) {
      if (seenFiles.has(candidate)) continue;
      seenFiles.add(candidate);
      rules.push(
        `(deny file-read* file-write* (literal "${escapeSeatbeltPath(candidate)}"))`,
      );
    }
  }
  return rules.join("\n") + "\n";
}

// Adapters are explicitly supplied trusted programs. No instruction, path,
// command or code from a fixture selects the program to run.
function invoke(program, cwd, request, timeout, options = {}) {
  const { seatbeltProfile } = options;
  const cmd = seatbeltProfile ? SANDBOX_EXEC_PATH : process.execPath;
  const args = seatbeltProfile
    ? ["-f", seatbeltProfile, process.execPath, program]
    : [program];
  return new Promise((resolveRequest, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...env, HOME: cwd },
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "",
      failure;
    const kill = () => {
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* exited */
        }
    };
    const stop = (reason) => {
      failure = reason;
      kill();
    };
    const timer = setTimeout(() => stop("Adapter deadline exceeded"), timeout);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part) => {
      if (output.length + part.length > 32768)
        stop("Oversized adapter response");
      else output += part;
    });
    child.stdin.on("error", () => stop("Adapter rejected input"));
    child.on("error", () => stop("Adapter unavailable"));
    child.on("exit", kill);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 || failure)
        return reject(new Error(failure ?? "Adapter failed"));
      try {
        resolveRequest(JSON.parse(output));
      } catch {
        reject(new Error("Invalid adapter response"));
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function snapshot(repo, entry, directory) {
  const commit = entry.baseCommitSha;
  if (git(repo, "rev-parse", "--verify", commit + "^{commit}") !== commit)
    throw new Error("Unpinned base");
  // No history, remote credentials, uploaded files or working-tree changes.
  const archive = join(directory, entry.taskId + ".tar");
  const fd = openSync(archive, "wx", 0o600);
  try {
    execFileSync("git", ["archive", "--format=tar", commit], {
      cwd: repo,
      env,
      timeout: 60000,
      stdio: ["ignore", fd, "ignore"],
    });
  } finally {
    closeSync(fd);
  }
  return archive;
}

async function isolated(archive, operation) {
  const cwd = mkdtempSync(join(tmpdir(), "teyrin-attempt-"));
  try {
    execFileSync("tar", ["-xf", archive], {
      cwd,
      env,
      timeout: 60000,
      stdio: "ignore",
    });
    git(cwd, "init", "--quiet");
    git(cwd, "add", "-f", "--all");
    git(
      cwd,
      "-c",
      "user.name=Benchmark",
      "-c",
      "user.email=offline@example.invalid",
      "commit",
      "-qm",
      "Frozen input",
      "--allow-empty",
    );
    return await operation(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function micros(amount) {
  const units = Math.round(amount * 1e6);
  if (
    typeof amount !== "number" ||
    !Number.isSafeInteger(units) ||
    units <= 0 ||
    units / 1e6 !== amount
  )
    throw new Error("Invalid positive micro-USD limit");
  return units;
}

export async function executePaired({
  manifest,
  dir,
  repositories,
  driver,
  verifier,
  arms,
  repetitions,
  cap,
  perAttempt,
  buildId,
  commitSha,
  output,
  requirePreDispatchCapAttestation = true,
  sandbox = process.platform === "darwin",
  timeout = 900000,
}) {
  if (process.platform === "win32")
    throw new Error("This adapter runner requires POSIX process groups");
  if (
    sandbox &&
    (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC_PATH))
  ) {
    throw new Error("Required macOS Seatbelt sandbox-exec is unavailable");
  }
  const checked = verifySealedManifestFilesV1(manifest, dir, {
    requireSealedFiles: true,
  });
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  if (
    !/^[a-zA-Z0-9._-]{1,100}$/u.test(buildId ?? "") ||
    !/^[a-f0-9]{40}$/u.test(commitSha) ||
    arms.length !== 2 ||
    arms[0] === arms[1] ||
    !arms.every((a) => /^[A-F]$/u.test(a)) ||
    !Number.isSafeInteger(repetitions) ||
    repetitions < 1 ||
    repetitions > 100 ||
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > 3600000
  )
    throw new Error("Invalid frozen run configuration");
  const limit = micros(perAttempt);
  if (
    BigInt(limit) * BigInt(manifest.entries.length * 2 * repetitions) >
    BigInt(micros(cap))
  )
    throw new Error("Combined reservations exceed confirmed cap");
  const [worker, judge] = [driver, verifier].map((p) => realpathSync(p));
  const resolvedOutput = canonicalCandidate(output);
  const resolvedDir = realpathSync(dir);
  const forbiddenAdapterParents = [
    resolvedOutput,
    join(resolvedDir, "prompts"),
    join(resolvedDir, "checks"),
  ];
  const repoRoots = [];
  for (const repoPath of Object.values(repositories)) {
    if (
      typeof repoPath === "string" &&
      isAbsolute(repoPath) &&
      existsSync(repoPath)
    ) {
      const realRepo = realpathSync(repoPath);
      forbiddenAdapterParents.push(realRepo);
      repoRoots.push(realRepo);
    }
  }
  for (const [label, adapterPath] of [
    ["Driver", worker],
    ["Verifier", judge],
  ]) {
    if (
      forbiddenAdapterParents.some((parent) =>
        isInsidePath(adapterPath, parent),
      )
    ) {
      throw new Error(
        `${label} adapter must live outside repositories, output, prompts, and checks`,
      );
    }
  }
  const fingerprint = (p) => sha(readFileSync(p));
  const workerHash = fingerprint(worker),
    judgeHash = fingerprint(judge);
  if (workerHash === judgeHash) throw new Error("Use an independent verifier");
  mkdirSync(output, { mode: 0o700 });
  const ledger = join(output, "ledger.jsonl");
  const log = (event) =>
    appendFileSync(ledger, JSON.stringify(event) + "\n", {
      mode: 0o600,
      flush: true,
    });
  log({
    event: "start",
    buildId,
    commitSha,
    enforcedPreDispatchCap: Boolean(requirePreDispatchCapAttestation),
    sandboxed: Boolean(sandbox),
    workerHash,
    judgeHash,
    manifestHash: sha(JSON.stringify(manifest)),
    cap,
    perAttempt,
    arms,
    repetitions,
  });
  const root = mkdtempSync(join(tmpdir(), "teyrin-sealed-"));
  const seatbeltProfile = sandbox ? join(root, "driver.sb") : undefined;
  if (seatbeltProfile) {
    const home = homedir();
    const deniedDirs = [
      join(resolvedDir, "checks"),
      join(resolvedDir, "prompts"),
      resolvedOutput,
      ...repoRoots,
      join(home, "Library", "Application Support", "@teyrin", "desktop"),
      join(home, ".teyrin"),
    ];
    const deniedFiles = [
      join(resolvedDir, "manifest.json"),
      join(resolvedDir, "bindings.json"),
      join(resolvedDir, "repositories.json"),
    ];
    writeFileSync(
      seatbeltProfile,
      buildSeatbeltProfile({ deniedDirs, deniedFiles }),
      { flag: "wx", mode: 0o600 },
    );
  }
  const rows = [];
  try {
    const packs = [];
    for (const entry of manifest.entries) {
      const { taskId, repo } = entry;
      if (!isAbsolute(repositories[repo] ?? ""))
        throw new Error("Missing repository for " + repo);
      const archive = snapshot(repositories[repo], entry, root);
      const prompt = readFileSync(resolve(dir, entry.promptPath), "utf8");
      const check = readFileSync(resolve(dir, entry.hiddenCheckPath), "utf8");
      if (
        sha(prompt) !== entry.promptHashSha256 ||
        sha(check) !== entry.hiddenCheckDigestSha256
      )
        throw new Error("Fixture changed");
      const hidden = JSON.parse(check);
      if (hidden.taskId !== taskId || hidden.repo !== repo)
        throw new Error("Wrong hidden check identity");
      const verify = async (cwd) => {
        if (fingerprint(judge) !== judgeHash)
          throw new Error("Verifier changed");
        const v = await invoke(judge, cwd, { version: 1, hidden }, timeout);
        if (
          typeof v.passed !== "boolean" ||
          v.completed !== true ||
          typeof v.testWeakened !== "boolean" ||
          !Number.isSafeInteger(v.regressionsIntroduced) ||
          v.regressionsIntroduced < 0
        )
          throw new Error("Incomplete verification");
        return v;
      };
      const baseline = await isolated(archive, verify);
      if (
        baseline.passed ||
        baseline.testWeakened ||
        baseline.regressionsIntroduced
      )
        throw new Error("Invalid negative control: " + taskId);
      packs.push({ entry, archive, prompt, verify });
    }
    for (let repetition = 1; repetition <= repetitions; repetition++) {
      for (const [
        index,
        { entry, archive, prompt, verify },
      ] of packs.entries()) {
        const order = (index + repetition) % 2 ? arms : [...arms].reverse();
        for (const armId of order) {
          const identity = {
            buildId,
            commitSha,
            taskId: entry.taskId,
            repo: entry.repo,
            armId,
            repetition,
          };
          const row = await isolated(archive, async (cwd) => {
            if (fingerprint(worker) !== workerHash)
              throw new Error("Driver changed");
            log({ event: "reserved", ...identity, limitMicros: limit });
            const start = Date.now();
            const a = await invoke(
              worker,
              cwd,
              {
                version: 1,
                armId,
                prompt,
                limitMicros: limit,
                buildId,
                commitSha,
              },
              timeout,
              seatbeltProfile ? { seatbeltProfile } : undefined,
            );
            const wallClockMs = Date.now() - start;
            if (
              a.buildId !== buildId ||
              a.commitSha !== commitSha ||
              a.armId !== armId ||
              a.unpricedRounds !== 0 ||
              typeof a.claimedComplete !== "boolean" ||
              (a.timedOut !== undefined && typeof a.timedOut !== "boolean") ||
              (a.repairAttempts !== undefined &&
                (!Number.isSafeInteger(a.repairAttempts) ||
                  a.repairAttempts < 0)) ||
              (requirePreDispatchCapAttestation &&
                a.enforcedPreDispatchCap !== true) ||
              !Number.isSafeInteger(a.spentMicros) ||
              a.spentMicros < 0 ||
              a.spentMicros > limit
            )
              throw new Error("Unsettled or mismatched execution receipt");
            const timedOut = a.timedOut === true;
            log({
              event: "settled",
              ...identity,
              spentMicros: a.spentMicros,
              ...(timedOut ? { timedOut: true } : {}),
            });
            const v = await verify(cwd);
            const passed =
              !timedOut &&
              v.passed &&
              !v.testWeakened &&
              !v.regressionsIntroduced &&
              v.diffLinesChanged > 0;
            const result = {
              ...identity,
              attempts: 1,
              firstAttemptPass: passed,
              eventualPass: passed,
              wallClockMs,
              falseCompletionClaim: a.claimedComplete && !passed,
              testWeakened: v.testWeakened,
              regressionsIntroduced: v.regressionsIntroduced,
              verificationPassRate: Number(passed),
              costUsdKnown: a.spentMicros / 1e6,
              unpricedRounds: 0,
              inputTokens: a.inputTokens,
              outputTokens: a.outputTokens,
              cacheReadTokens: a.cacheReadTokens,
              toolCalls: a.toolCalls,
              toolErrors: a.toolErrors,
              retries: a.retries,
              escalations: a.escalations,
              diffLinesChanged: v.diffLinesChanged,
              manualInterventions: a.manualInterventions,
              ...(timedOut ? { timedOut: true } : {}),
              ...(a.repairAttempts !== undefined
                ? { repairAttempts: a.repairAttempts }
                : {}),
            };
            assertSingleFrozenBuildV1([result]);
            return result;
          });
          log({ event: "result", row });
          rows.push(row);
        }
      }
    }
    assertManifestCompletenessV1(manifest, rows, arms, repetitions);
    const report = {
      attestation: {
        enforcedPreDispatchCap: Boolean(requirePreDispatchCapAttestation),
        manifestComplete: true,
        sandboxed: Boolean(sandbox),
      },
      summary: summariseSealedBenchmarkV1(rows, { liveRunExecuted: true }),
      comparison: compareSealedArmsPairedV1(rows, ...arms),
    };
    writeFileSync(
      join(output, "report.json"),
      JSON.stringify(report, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    return report;
  } catch (error) {
    log({ event: "aborted", completed: rows.length });
    throw error;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function cleanBuild(root) {
  if (git(root, "status", "--porcelain"))
    throw new Error("Freeze a clean checkout before executing");
  return git(root, "rev-parse", "HEAD");
}
