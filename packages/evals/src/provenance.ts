import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface EvalProvenanceV1 {
  readonly evaluatedAt: string;
  readonly evaluatedCommit: string;
}

export interface ResolveEvalProvenanceOptions {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly gitRunner?: (
    args: readonly string[],
    repositoryRoot: string,
  ) => string;
  readonly now?: () => Date;
  readonly repositoryRoot?: string;
}

/**
 * Resolves the exact checked-out source with fixed Git commands only. Fixture,
 * model, report, and user prompt data cannot influence the executable, args,
 * working directory, output bounds, or environment selected for the command.
 */
export function resolveEvalProvenance(
  options: ResolveEvalProvenanceOptions = {},
): EvalProvenanceV1 {
  const repositoryRoot = options.repositoryRoot ?? evaluationRepositoryRoot();
  const gitRunner = options.gitRunner ?? runFixedGit;
  const evaluatedCommit = gitRunner(
    ["rev-parse", "HEAD"],
    repositoryRoot,
  ).trim();
  assertCommit(evaluatedCommit, "Evaluated Git revision");

  if (hasSourceChanges(gitRunner, repositoryRoot)) {
    throw new TypeError(
      "Core evaluation requires a clean source tree so evaluatedCommit identifies the exercised code.",
    );
  }

  const environment = options.environment ?? process.env;
  const githubSha = environment.GITHUB_SHA;
  if (githubSha !== undefined) {
    assertCommit(githubSha, "GITHUB_SHA");
    if (githubSha !== evaluatedCommit) {
      throw new TypeError(
        "GITHUB_SHA does not match the checked-out evaluated Git revision.",
      );
    }
  }

  return {
    evaluatedAt: evaluatedAtFor(environment, options.now ?? (() => new Date())),
    evaluatedCommit,
  };
}

function hasSourceChanges(
  gitRunner: NonNullable<ResolveEvalProvenanceOptions["gitRunner"]>,
  repositoryRoot: string,
): boolean {
  try {
    return Boolean(
      gitRunner(
        ["status", "--porcelain=v1", "--untracked-files=all"],
        repositoryRoot,
      ).trim(),
    );
  } catch (error) {
    // A large dirty tree can exceed the status capture limit. A nonempty
    // stdout still proves the checkout is dirty without printing filenames.
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOBUFS" &&
      "stdout" in error &&
      typeof error.stdout === "string" &&
      error.stdout.trim()
    ) {
      return true;
    }
    throw error;
  }
}

export function evaluationRepositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

function runFixedGit(args: readonly string[], repositoryRoot: string): string {
  const output = execFileSync(
    "git",
    ["-c", "safe.directory=" + repositoryRoot, ...args],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: fixedGitEnvironment(repositoryRoot),
      maxBuffer: 1_024,
      shell: false,
      timeout: 5_000,
      windowsHide: true,
    },
  );
  if (typeof output !== "string") {
    throw new TypeError("Git did not return text provenance.");
  }
  return output;
}

function fixedGitEnvironment(
  repositoryRoot: string,
): Readonly<Record<string, string>> {
  const path = process.env.Path ?? process.env.PATH;
  if (!path)
    throw new TypeError("A command path is required for Git provenance.");
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  const emptyConfigRoot = join(repositoryRoot, ".git-eval-empty");
  return {
    ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    ...(systemRoot ? { SYSTEMROOT: systemRoot, SystemRoot: systemRoot } : {}),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    HOME: emptyConfigRoot,
    PATH: path,
    Path: path,
    XDG_CONFIG_HOME: emptyConfigRoot,
  };
}

function evaluatedAtFor(
  environment: Readonly<Record<string, string | undefined>>,
  now: () => Date,
): string {
  const sourceDateEpoch = environment.SOURCE_DATE_EPOCH;
  if (sourceDateEpoch === undefined) return now().toISOString();
  if (!/^\d{1,12}$/.test(sourceDateEpoch)) {
    throw new TypeError("SOURCE_DATE_EPOCH is invalid.");
  }
  const milliseconds = Number(sourceDateEpoch) * 1_000;
  if (!Number.isSafeInteger(milliseconds)) {
    throw new TypeError("SOURCE_DATE_EPOCH is out of range.");
  }
  return new Date(milliseconds).toISOString();
}

function assertCommit(value: unknown, label: string): void {
  if (typeof value !== "string" || !/^[a-f0-9]{40}$/.test(value)) {
    throw new TypeError(label + " is invalid.");
  }
}
