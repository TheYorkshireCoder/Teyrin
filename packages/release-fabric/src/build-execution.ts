import type { BuildPlanV1 } from "./build-plan-v1.js";
import type { BuildArtifactV1, BuildVerificationV1 } from "./build-artifact-v1.js";
import { buildArtifactMediaType, createBuildArtifact } from "./build-artifact-v1.js";

/*
 * Build execution.
 *
 * This runs a build plan through injected ports so the same logic is used with
 * a real project folder and with a fake in tests. It never installs a
 * dependency, never calls a remote service and never claims success: a build
 * that produced no artifact, or whose command failed, is reported as failed.
 */

export interface BuildCommandResultV1 {
  readonly cancelled: boolean;
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;
  readonly timedOut: boolean;
}

export interface BuildCommandPortV1 {
  run(
    command: string,
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs: number;
    },
  ): Promise<BuildCommandResultV1>;
}

export interface CollectedArtifactFileV1 {
  readonly fileName: string;
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly signingStatus: "not_required" | "signed" | "unknown" | "unsigned";
}

export interface BuildArtifactCollectorPortV1 {
  collect(input: {
    readonly patterns: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<readonly CollectedArtifactFileV1[]>;
}

export interface BuildExecutionPortsV1 {
  readonly collectArtifacts: BuildArtifactCollectorPortV1;
  readonly now: () => Date;
  readonly runCommand: BuildCommandPortV1;
}

export interface BuildStepProgressV1 {
  readonly command: string;
  readonly index: number;
  readonly label: string;
  readonly status: "cancelled" | "failed" | "passed" | "running" | "timed_out";
}

export interface BuildExecutionHooksV1 {
  readonly onStep?: (progress: BuildStepProgressV1) => void;
}

export interface BuildStepOutcomeV1 {
  readonly command: string;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly label: string;
  readonly status: "cancelled" | "failed" | "passed" | "timed_out";
}

export interface BuildExecutionResultV1 {
  readonly artifacts: readonly BuildArtifactV1[];
  readonly finishedAt: string;
  readonly planId: string;
  readonly startedAt: string;
  readonly status: "cancelled" | "failed" | "succeeded";
  readonly steps: readonly BuildStepOutcomeV1[];
  readonly failureDetail?: string;
  readonly verification: BuildVerificationV1;
}

export interface ExecuteBuildInputV1 {
  readonly buildId: string;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly projectName: string;
  readonly signal?: AbortSignal;
  readonly version: string;
}

const MAX_OUTPUT_CHARS = 8_000;

export async function executeBuildPlan(
  plan: BuildPlanV1,
  input: ExecuteBuildInputV1,
  ports: BuildExecutionPortsV1,
  hooks: BuildExecutionHooksV1 = {},
): Promise<BuildExecutionResultV1> {
  const startedAt = ports.now().toISOString();
  const steps: BuildStepOutcomeV1[] = [];

  if (plan.blockers.length > 0) {
    return {
      artifacts: [],
      failureDetail: plan.blockers.map((blocker) => blocker.detail).join(" "),
      finishedAt: ports.now().toISOString(),
      planId: plan.planId,
      startedAt,
      status: "failed",
      steps,
      verification: {
        checks: plan.blockers.map((blocker) => ({
          code: blocker.code,
          status: "failed" as const,
          detail: blocker.detail,
        })),
        status: "failed",
      },
    };
  }

  if (plan.steps.length === 0) {
    return {
      artifacts: [],
      failureDetail: "The build plan has no steps to run.",
      finishedAt: ports.now().toISOString(),
      planId: plan.planId,
      startedAt,
      status: "failed",
      steps,
      verification: {
        checks: [{ code: "no_steps", status: "failed", detail: "No build steps." }],
        status: "failed",
      },
    };
  }

  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index]!;
    if (input.signal?.aborted) {
      steps.push({
        command: step.command,
        durationMs: 0,
        exitCode: null,
        label: step.label,
        status: "cancelled",
      });
      return cancelledResult(plan, steps, startedAt, ports, "The build was stopped.");
    }
    hooks.onStep?.({
      command: step.command,
      index,
      label: step.label,
      status: "running",
    });
    const stepStarted = ports.now().getTime();
    const result = await ports.runCommand.run(step.command, {
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs: 45 * 60_000,
    });
    const durationMs = Math.max(0, ports.now().getTime() - stepStarted);
    const status: BuildStepOutcomeV1["status"] = result.cancelled
      ? "cancelled"
      : result.timedOut
        ? "timed_out"
        : result.exitCode === 0
          ? "passed"
          : "failed";
    steps.push({
      command: step.command,
      durationMs,
      exitCode: result.exitCode,
      label: step.label,
      status,
    });
    hooks.onStep?.({
      command: step.command,
      index,
      label: step.label,
      status,
    });
    if (status === "cancelled") {
      return cancelledResult(plan, steps, startedAt, ports, "The build was stopped.");
    }
    if (status !== "passed") {
      return {
        artifacts: [],
        failureDetail: `${step.label} ${status === "timed_out" ? "timed out" : `failed with exit code ${result.exitCode ?? "unknown"}`}. ${boundedOutput(result.stderr || result.stdout)}`.trim(),
        finishedAt: ports.now().toISOString(),
        planId: plan.planId,
        startedAt,
        status: status === "timed_out" ? "failed" : "failed",
        steps,
        verification: {
          checks: steps.map((outcome) => ({
            code: `step_${outcome.status}`,
            status: outcome.status === "passed" ? ("passed" as const) : ("failed" as const),
            detail: outcome.label,
          })),
          status: "failed",
        },
      };
    }
  }

  if (input.signal?.aborted) {
    return cancelledResult(plan, steps, startedAt, ports, "The build was stopped.");
  }

  let collected: readonly CollectedArtifactFileV1[] = [];
  let collectError: string | undefined;
  try {
    collected = await ports.collectArtifacts.collect({
      patterns: plan.artifactPatterns,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    collectError =
      error instanceof Error ? error.message : "The build output could not be read.";
  }
  if (collected.length === 0) {
    return {
      artifacts: [],
      failureDetail:
        collectError ??
        "The build command finished but produced no artifact matching the recorded location. Teyrin will not report a build it cannot show you.",
      finishedAt: ports.now().toISOString(),
      planId: plan.planId,
      startedAt,
      status: "failed",
      steps,
      verification: {
        checks: [
          {
            code: "artifact_missing",
            detail:
              collectError ??
              `Checked ${plan.artifactPatterns.join(", ") || "no recorded location"}.`,
            status: "failed",
          },
        ],
        status: "failed",
      },
    };
  }

  const createdAt = ports.now().toISOString();
  const artifacts = collected.map((file, index) =>
    createBuildArtifact({
      artifactId: `${input.buildId}.${index + 1}`,
      buildId: input.buildId,
      buildKind: plan.kind,
      buildNumber: input.buildNumber,
      commitSha: input.commitSha,
      createdAt,
      environment: plan.environment,
      fileName: file.fileName,
      mediaType: buildArtifactMediaType(file.fileName),
      platform: plan.platform,
      projectId: plan.projectId,
      projectName: input.projectName,
      sha256: file.sha256,
      signingStatus: file.signingStatus,
      sizeBytes: file.sizeBytes,
      status: "ready",
      verification: {
        checks: [
          { code: "command_passed", status: "passed" },
          { code: "artifact_present", status: "passed" },
          { code: "checksum_recorded", status: "passed" },
          ...(file.signingStatus === "signed"
            ? [{ code: "signing_verified", status: "passed" as const }]
            : []),
        ],
        status: "passed",
      },
      version: input.version,
    }),
  );

  return {
    artifacts,
    finishedAt: ports.now().toISOString(),
    planId: plan.planId,
    startedAt,
    status: "succeeded",
    steps,
    verification: { checks: [{ code: "build_succeeded", status: "passed" }], status: "passed" },
  };
}

function cancelledResult(
  plan: BuildPlanV1,
  steps: readonly BuildStepOutcomeV1[],
  startedAt: string,
  ports: BuildExecutionPortsV1,
  detail: string,
): BuildExecutionResultV1 {
  return {
    artifacts: [],
    failureDetail: detail,
    finishedAt: ports.now().toISOString(),
    planId: plan.planId,
    startedAt,
    status: "cancelled",
    steps,
    verification: {
      checks: [{ code: "cancelled", status: "failed", detail }],
      status: "failed",
    },
  };
}

function boundedOutput(output: string): string {
  const clean = output.split("\u0000").join("").trim();
  if (clean.length <= MAX_OUTPUT_CHARS) return clean;
  return `${clean.slice(0, MAX_OUTPUT_CHARS)}…`;
}
