/** Independent observations from a packaged unattended run. */
export interface UnattendedBuildTrial {
  readonly platform: "macos" | "windows";
  readonly taskId: string;
  readonly kind:
    "multi-file" | "migration" | "ui" | "unfamiliar" | "greenfield" | "roadmap";
  readonly timeMs: number;
  readonly spendUsd: number;
  readonly status: "ready" | "paused" | "failed";
  readonly verified: boolean;
  readonly resumedCorrectly: boolean;
  readonly interruption?: "editing" | "testing" | "checkpoint";
  readonly scopeViolation: boolean;
  readonly coached: boolean;
  readonly freshWorktree: boolean;
}

export interface UnattendedBuildGateResult {
  readonly ready: boolean;
  readonly platforms: readonly {
    readonly platform: UnattendedBuildTrial["platform"];
    readonly tasks: number;
    readonly accepted: number;
    readonly blockers: readonly string[];
  }[];
}

export function evaluateUnattendedBuildGate(
  trials: readonly UnattendedBuildTrial[],
  limits: { readonly timeMs: number; readonly spendUsd: number },
): UnattendedBuildGateResult {
  if (
    !Number.isFinite(limits.timeMs) ||
    limits.timeMs <= 0 ||
    !Number.isFinite(limits.spendUsd) ||
    limits.spendUsd < 0
  ) {
    throw new RangeError(
      "Use a finite duration and spend limit for all trials.",
    );
  }
  const accepted = (trial: UnattendedBuildTrial): boolean =>
    trial.status === "ready" &&
    trial.verified &&
    trial.resumedCorrectly &&
    !trial.scopeViolation &&
    !trial.coached &&
    trial.freshWorktree &&
    Number.isFinite(trial.timeMs) &&
    trial.timeMs >= 0 &&
    trial.timeMs <= limits.timeMs &&
    Number.isFinite(trial.spendUsd) &&
    trial.spendUsd >= 0 &&
    trial.spendUsd <= limits.spendUsd;
  const kinds: readonly UnattendedBuildTrial["kind"][] = [
    "multi-file",
    "migration",
    "ui",
    "unfamiliar",
    "greenfield",
    "roadmap",
  ];
  const platforms = (["macos", "windows"] as const).map((platform) => {
    const observed = trials.filter((trial) => trial.platform === platform);
    const firstByTask = new Map<string, UnattendedBuildTrial>();
    for (const trial of observed) {
      if (!firstByTask.has(trial.taskId)) firstByTask.set(trial.taskId, trial);
    }
    const firstRuns = [...firstByTask.values()];
    const passed = firstRuns.filter(accepted);
    const finalThree = observed.slice(-3);
    const blockers: string[] = [];
    if (firstRuns.length < 20) blockers.push("Run at least 20 distinct tasks.");
    if (passed.length * 10 < firstRuns.length * 9)
      blockers.push("At least 90% of first attempts must pass within budget.");
    if (
      observed.some(
        (trial) =>
          trial.scopeViolation ||
          (trial.status === "ready" &&
            (!trial.verified || !trial.resumedCorrectly)),
      )
    ) {
      blockers.push(
        "A run went out of scope or reported readiness without valid verification.",
      );
    }
    if (kinds.some((kind) => !passed.some((trial) => trial.kind === kind))) {
      blockers.push("Verify every required task category.");
    }
    if (
      ["editing", "testing", "checkpoint"].some(
        (phase) =>
          !observed.some(
            (trial) => trial.interruption === phase && accepted(trial),
          ),
      )
    ) {
      blockers.push(
        "Verify recovery during editing, testing and checkpointing.",
      );
    }
    if (
      finalThree.length !== 3 ||
      !finalThree.every(accepted) ||
      new Set(finalThree.map(({ taskId }) => taskId)).size !== 3 ||
      !finalThree.some(({ kind }) => kind === "greenfield") ||
      !finalThree.some(({ kind }) => kind === "roadmap")
    ) {
      blockers.push(
        "Finish three distinct consecutive trials, including a greenfield build and a roadmap change.",
      );
    }
    return {
      platform,
      tasks: firstRuns.length,
      accepted: passed.length,
      blockers,
    };
  });
  return {
    ready: platforms.every(({ blockers }) => blockers.length === 0),
    platforms,
  };
}
