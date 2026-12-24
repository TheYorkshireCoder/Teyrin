import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CODING_BENCHMARK_TASKS_V1,
  applyCodingBenchmarkFiles,
  evaluateSubscriptionDowngradeGateV1,
  formatCodingBenchmarkMarkdown,
  runCodingBenchmarkComparisonV1,
  serializeCodingBenchmarkReportJson,
} from "./coding-benchmark-suite.js";
import {
  DEFAULT_EVERYDAY_TTFT_TARGET_MS_V1,
  EVERYDAY_QUALITY_PROMPTS_V1,
  formatEverydayEvalMarkdownV1,
  runEverydayQualityEvalV1,
  serializeEverydayEvalReportJsonV1,
} from "./everyday-quality-eval.js";
import { writeCoreArtifacts } from "./report.js";
import { runCoreEvaluation } from "./runner.js";

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const outputDirectory = join(
  repositoryRoot,
  "packages",
  "evals",
  "artifacts",
  "evals",
  "core",
);

async function runCoreCli(): Promise<void> {
  const run = await runCoreEvaluation();
  const paths = await writeCoreArtifacts({
    outputDirectory,
    report: run.report,
    traces: run.traces,
  });

  console.log("Core evaluation baseline completed.");
  console.log("JSON report: " + paths.reportJsonPath);
  console.log("Markdown report: " + paths.reportMarkdownPath);
  console.log("Redacted traces: " + paths.tracesPath);
  console.log("Integrity manifest: " + paths.integrityPath);
  console.log("Report SHA-256: " + paths.reportDigest);
  console.log("Trace-bundle SHA-256: " + run.report.traceBundleDigest);
  if (run.gate.exitCode !== 0) {
    console.error(
      "Core evaluation baseline regression gate failed (" +
        run.gate.failureCount +
        ").",
    );
    for (const diagnostic of run.gate.diagnostics) {
      console.error("- " + diagnostic);
    }
    process.exitCode = run.gate.exitCode;
  }
}

function listCodingBenchmarkTasks(): void {
  const routineCount = CODING_BENCHMARK_TASKS_V1.filter(
    (task) => task.tier === "routine",
  ).length;
  const complexCount = CODING_BENCHMARK_TASKS_V1.length - routineCount;
  console.log(
    `Teyrin Coding Benchmark Suite (${CODING_BENCHMARK_TASKS_V1.length} tasks: ${routineCount} routine, ${complexCount} complex)`,
  );
  console.log("");
  for (const task of CODING_BENCHMARK_TASKS_V1) {
    console.log(
      `- [${task.tier}] ${task.id} (${task.category}): ${task.title} [${task.expectedFiles.join(", ")}]`,
    );
  }
}

async function runCodingBenchmarkSelfCheck(
  args: readonly string[],
): Promise<void> {
  const outputJson = args.includes("--json");
  const tierFilter = args.includes("--routine")
    ? "routine"
    : args.includes("--complex")
      ? "complex"
      : undefined;
  const tasks = tierFilter
    ? CODING_BENCHMARK_TASKS_V1.filter((task) => task.tier === tierFilter)
    : CODING_BENCHMARK_TASKS_V1;

  const report = await runCodingBenchmarkComparisonV1({
    arms: [
      {
        armId: "local",
        executeTask: async (task, workspaceDir) => {
          await applyCodingBenchmarkFiles(workspaceDir, task.referenceSolution);
          return {
            estimatedCostUsd: 0,
            peakMemoryMb: 8_192,
            repairAttempts: 0,
          };
        },
        label: "Reference Self-Check (Local)",
        modelId: "reference-fixture-check",
        providerId: "synthetic",
      },
    ],
    tasks,
  });

  const decision = evaluateSubscriptionDowngradeGateV1(report, {
    completedRealTrialCycle: false,
    trialCycleDays: 0,
  });

  if (outputJson) {
    process.stdout.write(
      serializeCodingBenchmarkReportJson({
        ...report,
        decisionGate: decision,
      }),
    );
    return;
  }

  console.log(formatCodingBenchmarkMarkdown(report, decision));
  const localArm = report.arms[0];
  if (!localArm || localArm.verifiedPassedTasks !== localArm.totalTasks) {
    process.exitCode = 1;
  }
}

function listEverydayQualityPrompts(): void {
  console.log(
    `Teyrin Everyday Quality Eval Suite (${EVERYDAY_QUALITY_PROMPTS_V1.length} prompts, TTFT target <= ${DEFAULT_EVERYDAY_TTFT_TARGET_MS_V1} ms)`,
  );
  console.log("");
  for (const prompt of EVERYDAY_QUALITY_PROMPTS_V1) {
    const flags = [
      ...(prompt.requiresTable ? ["table"] : []),
      ...(prompt.requiresCitations ? ["citations"] : []),
      ...(prompt.requiresCodeBlock ? ["code"] : []),
      ...(prompt.forbiddenMemoryTokens?.length ? ["memory-hygiene"] : []),
    ];
    const flagSuffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
    console.log(
      `- ${prompt.id} (${prompt.category}): ${prompt.title}${flagSuffix}`,
    );
  }
}

async function runEverydayQualitySelfCheck(
  args: readonly string[],
): Promise<void> {
  const outputJson = args.includes("--json");
  const report = await runEverydayQualityEvalV1({
    arms: [
      {
        armId: "teyrin",
        executePrompt: (prompt) => prompt.referenceResponse,
        label: "Teyrin Reference Self-Check",
        modelId: "reference-fixture-check",
        providerId: "synthetic",
      },
    ],
  });

  if (outputJson) {
    process.stdout.write(serializeEverydayEvalReportJsonV1(report));
    return;
  }

  console.log(formatEverydayEvalMarkdownV1(report));
  const teyrinArm = report.arms[0];
  if (
    !teyrinArm ||
    teyrinArm.passedPrompts !== teyrinArm.totalPrompts ||
    teyrinArm.memoryLeakCount > 0
  ) {
    process.exitCode = 1;
  }
}

function printUsage(): void {
  console.log("Usage:");
  console.log(
    "  node dist/cli.js                         Run core evaluation baseline",
  );
  console.log(
    "  node dist/cli.js coding --list           List all 28 coding benchmark tasks",
  );
  console.log(
    "  node dist/cli.js coding --verify [--routine|--complex] [--json]",
  );
  console.log(
    "                                           Run coding benchmark fixture self-check & decision gate",
  );
  console.log(
    "  node dist/cli.js everyday --list         List all 20 everyday quality eval prompts",
  );
  console.log("  node dist/cli.js everyday --verify [--json]");
  console.log(
    "                                           Run 20-prompt everyday quality self-check & markdown report",
  );
}

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
  printUsage();
} else if (cliArgs[0] === "coding") {
  const subArgs = cliArgs.slice(1);
  if (subArgs.includes("--verify")) {
    await runCodingBenchmarkSelfCheck(subArgs);
  } else {
    listCodingBenchmarkTasks();
  }
} else if (cliArgs[0] === "everyday") {
  const subArgs = cliArgs.slice(1);
  if (subArgs.includes("--verify")) {
    await runEverydayQualitySelfCheck(subArgs);
  } else {
    listEverydayQualityPrompts();
  }
} else {
  await runCoreCli();
}
