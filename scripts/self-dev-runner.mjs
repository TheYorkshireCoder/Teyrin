import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { argv, exit } from "node:process";
import { fileURLToPath } from "node:url";
import {
  SELF_DEV_SUITE_TASKS_V1,
  summariseSelfDevLedgerV1,
} from "../packages/evals/dist/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function scanForbiddenDiffPatterns(diffText, patterns) {
  const hits = [];
  const addedLines = diffText
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
  const addedText = addedLines.join("\n");
  for (const raw of patterns) {
    const regex = new RegExp(raw, "iu");
    if (regex.test(addedText)) {
      hits.push(raw);
    }
  }
  return hits;
}

export function validateSelfDevSuite(tasks = SELF_DEV_SUITE_TASKS_V1) {
  const errors = [];
  const seenIds = new Set();
  for (const task of tasks) {
    if (seenIds.has(task.id)) {
      errors.push(`Duplicate task id: ${task.id}`);
    }
    seenIds.add(task.id);
    if (!task.requiresIsolatedWorktree) {
      errors.push(`Task ${task.id} must require an isolated worktree.`);
    }
    if (task.independentChecks.length === 0) {
      errors.push(`Task ${task.id} has no independent verification checks.`);
    }
    for (const pattern of task.forbiddenDiffPatterns) {
      try {
        new RegExp(pattern, "iu");
      } catch (err) {
        errors.push(
          `Task ${task.id} invalid forbiddenDiffPattern "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return { ok: errors.length === 0, errors, taskCount: tasks.length };
}

function runWorktreeDryRun(task) {
  const tempBase = mkdtempSync(join(tmpdir(), "teyrin-selfdev-dry-"));
  const worktreeDir = join(tempBase, "wt");
  try {
    execFileSync("git", ["worktree", "add", "--detach", worktreeDir, "HEAD"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    const diffText = execFileSync("git", ["diff", "HEAD"], {
      cwd: worktreeDir,
      encoding: "utf8",
      stdio: "pipe",
    });
    const forbiddenHits = scanForbiddenDiffPatterns(
      diffText,
      task.forbiddenDiffPatterns,
    );
    return {
      taskId: task.id,
      level: task.level,
      worktreeProvisioned: true,
      diffClean: diffText.trim().length === 0,
      forbiddenHits,
    };
  } finally {
    try {
      execFileSync("git", ["worktree", "remove", "--force", worktreeDir], {
        cwd: REPO_ROOT,
        stdio: "pipe",
      });
    } catch {
      // Ignore cleanup error if add failed before registering.
    }
    rmSync(tempBase, { force: true, recursive: true });
  }
}

function main() {
  const isExecute = argv.includes("--execute");
  const isDryRun = argv.includes("--dry-run");
  const taskArg = argv.find((arg) => arg.startsWith("--task="));
  const selectedTaskId = taskArg ? taskArg.slice("--task=".length) : undefined;
  const spendCapArg = argv.find((arg) =>
    arg.startsWith("--confirm-spend-cap-usd="),
  );
  const spendCapUsd = spendCapArg
    ? Number(spendCapArg.split("=")[1])
    : Number.NaN;

  const validation = validateSelfDevSuite();
  if (!validation.ok) {
    console.error("Self-dev suite validation failed:");
    for (const err of validation.errors) {
      console.error(`  - ${err}`);
    }
    exit(1);
  }

  if (isExecute) {
    if (!selectedTaskId) {
      console.error("Refusing --execute: pass --task=<task-id>.");
      exit(1);
    }
    const task = SELF_DEV_SUITE_TASKS_V1.find((t) => t.id === selectedTaskId);
    if (!task) {
      console.error(`Unknown self-dev task id: ${selectedTaskId}`);
      exit(1);
    }
    if (!Number.isFinite(spendCapUsd) || spendCapUsd <= 0) {
      console.error(
        "Refusing live --execute run: pass --confirm-spend-cap-usd=<N> with a positive cap.",
      );
      exit(1);
    }
    console.error(
      `Live self-dev execution for ${task.id} (cap $${spendCapUsd.toFixed(2)}) requires explicit Wave 3 owner authorisation.`,
    );
    exit(2);
  }

  const targetTask = selectedTaskId
    ? SELF_DEV_SUITE_TASKS_V1.find((t) => t.id === selectedTaskId)
    : SELF_DEV_SUITE_TASKS_V1[0];
  if (!targetTask) {
    console.error(`Unknown self-dev task id: ${selectedTaskId}`);
    exit(1);
  }

  const dryRun = isDryRun ? runWorktreeDryRun(targetTask) : undefined;
  const ledgerSummary = summariseSelfDevLedgerV1([], {
    liveRunExecuted: false,
  });

  console.log(
    JSON.stringify(
      {
        mode: isDryRun ? "dry-run" : "validate",
        liveRunExecuted: false,
        actor: "teyrin_native",
        externalCountedAsNative: ledgerSummary.externalCountedAsNative,
        validation,
        ...(dryRun ? { dryRun } : {}),
        historicalBaselineAccepted: ledgerSummary.historicalBaselineAccepted,
        historicalBaselineAttempts: ledgerSummary.historicalBaselineAttempts,
        note: "Zero paid API calls executed. Live L1-L4 runs are gated behind Wave 3 owner authorisation.",
      },
      null,
      2,
    ),
  );
}

const isEntrypoint =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
