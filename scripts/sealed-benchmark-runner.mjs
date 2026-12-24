import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { argv, exit } from "node:process";
import { fileURLToPath } from "node:url";
import {
  SEALED_BENCHMARK_ARMS_V1,
  SEALED_BENCHMARK_TASKS_V1,
  SELF_DEV_SUITE_TASKS_V1,
  assertSingleFrozenBuildV1,
  compareSealedArmsPairedV1,
  summariseSealedBenchmarkV1,
  summariseSelfDevLedgerV1,
  verifySealedManifestFilesV1,
} from "../packages/evals/dist/index.js";

import {
  cleanBuild,
  executePaired,
  freezeFixtures,
} from "./sealed-execution.mjs";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = resolve(
  REPO_ROOT,
  "packages/evals/fixtures/sealed-v1/manifest.json",
);
const flags = new Set();
for (const option of argv.slice(2)) {
  const name = option.split("=")[0];
  if (
    flags.has(name) ||
    !(
      /^--(?:execute|freeze|validate|dry-run)$/u.test(option) ||
      /^--(?:driver|verifier|arms|build-id|per-attempt-usd|confirm-spend-cap-usd|fixture-dir|repetitions|output)=.+$/u.test(
        option,
      )
    )
  )
    throw new Error("Duplicate or unknown benchmark option");
  flags.add(name);
}
const arg = (name) =>
  argv.find((a) => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const template = json(MANIFEST_PATH);
const privateDir = arg("fixture-dir");
const MANIFEST_DIR = privateDir ? resolve(privateDir) : dirname(MANIFEST_PATH);
if (
  argv.filter((a) =>
    ["--dry-run", "--execute", "--freeze", "--validate"].includes(a),
  ).length > 1
)
  throw new Error("Choose one run mode");
if (argv.includes("--freeze")) {
  if (!privateDir) throw new Error("Supply --fixture-dir for private fixtures");
  freezeFixtures(
    template,
    MANIFEST_DIR,
    json(resolve(MANIFEST_DIR, "bindings.json")),
  );
}

const isExecute = argv.includes("--execute");
const spendCapArg = argv.find((arg) =>
  arg.startsWith("--confirm-spend-cap-usd="),
);
const spendCapUsd = spendCapArg
  ? Number(spendCapArg.split("=")[1])
  : Number.NaN;
const mode = isExecute
  ? "execute"
  : argv.includes("--dry-run")
    ? "dry-run"
    : "validate";

const repos = new Set(SEALED_BENCHMARK_TASKS_V1.map((task) => task.repo));
if (SEALED_BENCHMARK_TASKS_V1.length !== 30) {
  console.error(`Expected 30 tasks, got ${SEALED_BENCHMARK_TASKS_V1.length}`);
  exit(1);
}
if (repos.size !== 5) {
  console.error(`Expected 5 repos, got ${repos.size}`);
  exit(1);
}
if (SEALED_BENCHMARK_ARMS_V1.length !== 6) {
  console.error(`Expected 6 arms, got ${SEALED_BENCHMARK_ARMS_V1.length}`);
  exit(1);
}

const manifest = json(resolve(MANIFEST_DIR, "manifest.json"));
if (manifest.entries.length !== SEALED_BENCHMARK_TASKS_V1.length)
  throw new Error("Incomplete task roster");
const manifestCheck = verifySealedManifestFilesV1(manifest, MANIFEST_DIR, {
  requireSealedFiles: isExecute,
});
if (!manifestCheck.ok) {
  console.error("Sealed manifest verification failed:");
  for (const err of manifestCheck.errors) {
    console.error(`  - ${err}`);
  }
  exit(1);
}

if (isExecute) {
  if (!Number.isFinite(spendCapUsd) || spendCapUsd <= 0) {
    console.error(
      "Refusing live --execute run: pass --confirm-spend-cap-usd=<N> with a positive cap.",
    );
    exit(1);
  }
  if (
    !privateDir ||
    !arg("output") ||
    manifest.entries.some((entry) =>
      template.entries.some(
        (t) =>
          entry.promptHashSha256 === t.promptHashSha256 ||
          entry.hiddenCheckDigestSha256 === t.hiddenCheckDigestSha256,
      ),
    )
  )
    throw new Error(
      "Use independently frozen private fixtures and a new --output directory",
    );
  if (process.platform !== "darwin") {
    throw new Error(
      "Live --execute requires macOS Seatbelt containment on this runner.",
    );
  }
  const report = await executePaired({
    manifest,
    dir: MANIFEST_DIR,
    repositories: json(resolve(MANIFEST_DIR, "repositories.json")),
    driver: arg("driver"),
    verifier: arg("verifier"),
    arms: (arg("arms") ?? "D,F").split(","),
    repetitions: Number(arg("repetitions") ?? 1),
    cap: spendCapUsd,
    perAttempt: Number(arg("per-attempt-usd")),
    buildId: arg("build-id"),
    commitSha: cleanBuild(REPO_ROOT),
    output: resolve(arg("output")),
    requirePreDispatchCapAttestation: true,
    sandbox: true,
  });
  console.log(JSON.stringify(report, null, 2));
  exit(0);
}

const sampleTask = SEALED_BENCHMARK_TASKS_V1[0];
const dryRunRows = ["A", "B"].map((armId) => ({
  taskId: sampleTask.id,
  repo: sampleTask.repo,
  armId,
  buildId: "offline-validation",
  commitSha: "0".repeat(40),
  firstAttemptPass: false,
  eventualPass: false,
  attempts: 0,
  falseCompletionClaim: false,
  testWeakened: false,
  regressionsIntroduced: 0,
  costUsdKnown: 0,
  unpricedRounds: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  wallClockMs: 0,
  toolCalls: 0,
  toolErrors: 0,
  retries: 0,
  escalations: 0,
  diffLinesChanged: 0,
  manualInterventions: 0,
  verificationPassRate: 0,
}));
assertSingleFrozenBuildV1(dryRunRows);
const sealedSummary = summariseSealedBenchmarkV1(dryRunRows, {
  liveRunExecuted: false,
});
const pairedSmoke = compareSealedArmsPairedV1(dryRunRows, "A", "B", {
  bootstrapIterations: 200,
  seed: 1,
});
const selfDevSummary = summariseSelfDevLedgerV1([], {
  liveRunExecuted: false,
});

console.log(
  JSON.stringify(
    {
      mode,
      liveRunExecuted: false,
      note: "Offline file-backed manifest & paired-stats validation only. Zero paid API calls executed.",
      manifestVerification: manifestCheck,
      sealedSuite: {
        taskCount: SEALED_BENCHMARK_TASKS_V1.length,
        repos: Array.from(repos),
        armCount: SEALED_BENCHMARK_ARMS_V1.length,
        metricCount: Object.keys(sealedSummary.arms[0].metrics).length,
      },
      pairedStatsSmoke: {
        matchedTasks: pairedSmoke.matchedTasks,
        mcnemarExactPValue: pairedSmoke.mcnemarExactPValue,
      },
      selfDevSuite: {
        taskCount: SELF_DEV_SUITE_TASKS_V1.length,
        historicalBaselineAccepted: selfDevSummary.historicalBaselineAccepted,
        historicalBaselineAttempts: selfDevSummary.historicalBaselineAttempts,
        externalCountedAsNative: selfDevSummary.externalCountedAsNative,
      },
    },
    null,
    2,
  ),
);
