/**
 * Owner-controlled Autonomous Builder presets.
 *
 * Pure data and logic. This module is used ONLY by authenticated owner IPC
 * calls (settings screen -> main process). It is never exposed to a model as a
 * tool, and nothing read from the web, files or tool results can reach it, so
 * untrusted content can never switch on "always allow" for a tool.
 */

export const AUTONOMY_PRESET_IDS_V1 = [
  "code_build",
  "git_github",
  "app_deploy",
  "all_builder",
] as const;

export type AutonomyPresetIdV1 = (typeof AUTONOMY_PRESET_IDS_V1)[number];

const CODE_BUILD_TOOLS = [
  "code.export_to_host",
  "code.export_artifacts",
  "code.clone",
] as const;

const GIT_GITHUB_TOOLS = ["git.fetch", "git.pull", "git.merge"] as const;

/**
 * External GitHub write actions leave the machine and must ask owner approval
 * by default rather than being auto-allowed by Autonomous Builder presets.
 */
export const EXTERNAL_GITHUB_WRITE_TOOLS_V1: readonly string[] = Object.freeze([
  "github.create_pull_request",
  "github.create_issue",
  "github.comment",
  "github.comment_issue",
  "github.trigger_workflow",
  "github.create_release",
]);

export const AUTONOMY_GITHUB_WRITES_MIGRATION_V1 =
  "autonomy.github_writes_migration.v1" as const;

const EXTERNAL_GITHUB_WRITE_TOOL_SET = new Set(EXTERNAL_GITHUB_WRITE_TOOLS_V1);

const LEGACY_APP_DEPLOY_TOOLS = [
  "cloudflare.deploy_pages",
  "cloudflare.deploy_worker",
  "deploy.vercel",
  "deploy.netlify",
] as const;

/**
 * Consequential actions that must always ask explicitly (never silently
 * granted by presets or left over from pre-Stage-H0 broad allowlists).
 */
export const HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1: readonly string[] = Object.freeze(
  [
    "code.run",
    "code.process_start",
    "code.network_run",
    "code.network_process",
    // Only the per-folder key ("code.host_run:<workspace>") may be always-allowed.
    "code.host_run",
    "code.delete",
    "git.push",
    "github.merge_pull_request",
    "build.run",
    "release.upload",
    "release.publish",
    "release.halt",
    "release.cancel",
    ...LEGACY_APP_DEPLOY_TOOLS,
  ],
);

const HIGH_RISK_TOOL_SET = new Set(HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1);

const APP_DEPLOY_TOOLS: readonly string[] = [];

export const AUTONOMY_PRESETS_V1: Readonly<
  Record<AutonomyPresetIdV1, readonly string[]>
> = Object.freeze({
  code_build: Object.freeze([...CODE_BUILD_TOOLS]),
  git_github: Object.freeze([...GIT_GITHUB_TOOLS]),
  app_deploy: Object.freeze([...APP_DEPLOY_TOOLS]),
  all_builder: Object.freeze([
    ...new Set([...CODE_BUILD_TOOLS, ...GIT_GITHUB_TOOLS]),
  ]),
});

/** Higher per-request limits suited to long build-test-ship runs. */
export const AUTONOMOUS_TASK_LIMITS_PRESET = Object.freeze({
  maxModelRounds: 200,
  maxToolCalls: 600,
  maxToolCallsPerRound: 20,
  maxEstimatedCostUsdCents: 1_000,
});

export function isAutonomyPresetId(
  value: unknown,
): value is AutonomyPresetIdV1 {
  return (
    typeof value === "string" &&
    (AUTONOMY_PRESET_IDS_V1 as readonly string[]).includes(value)
  );
}

/**
 * Returns the new always-allowed list after switching a preset on or off.
 * Turning a preset off removes only that preset's tools. Tools the owner
 * allowed by hand that sit outside the preset are left alone, and tools shared
 * with another preset that is still fully on are kept.
 */
export function applyAutonomyPreset(
  current: readonly string[],
  presetId: AutonomyPresetIdV1,
  enabled: boolean,
): readonly string[] {
  const presetTools = AUTONOMY_PRESETS_V1[presetId];
  if (enabled) {
    if (presetTools.length === 0) return [...current];
    return [...new Set([...current, ...presetTools])];
  }
  const remove = new Set(
    presetId === "app_deploy"
      ? [...presetTools, ...LEGACY_APP_DEPLOY_TOOLS]
      : presetId === "git_github"
        ? [...presetTools, ...EXTERNAL_GITHUB_WRITE_TOOLS_V1]
        : presetId === "all_builder"
          ? [
              ...presetTools,
              ...LEGACY_APP_DEPLOY_TOOLS,
              ...EXTERNAL_GITHUB_WRITE_TOOLS_V1,
            ]
          : presetTools,
  );
  return current.filter((tool) => !remove.has(tool));
}

/** True for a preset when every tool in it is currently always-allowed. */
export function getAutonomyPresetStatus(
  current: readonly string[],
): Record<AutonomyPresetIdV1, boolean> {
  const allowed = new Set(current);
  const status = {} as Record<AutonomyPresetIdV1, boolean>;
  for (const id of AUTONOMY_PRESET_IDS_V1) {
    const presetTools = AUTONOMY_PRESETS_V1[id];
    status[id] =
      presetTools.length > 0 && presetTools.every((tool) => allowed.has(tool));
  }
  return status;
}

/**
 * Removes legacy high-risk always-allow entries (broad shell execution, host
 * deletion, git pushes, PR merges, and production deploys) so they return to
 * explicit owner approval.
 */
export function migrateLegacyAlwaysAllowedTools(current: readonly string[]): {
  readonly migrated: readonly string[];
  readonly removed: readonly string[];
} {
  const removed: string[] = [];
  const migrated: string[] = [];
  for (const tool of [...new Set(current)].sort()) {
    if (HIGH_RISK_TOOL_SET.has(tool)) {
      removed.push(tool);
    } else {
      migrated.push(tool);
    }
  }
  return { migrated, removed };
}

/**
 * One-time migration (`AUTONOMY_GITHUB_WRITES_MIGRATION_V1`) that strips
 * legacy external GitHub write tools (`github.create_pull_request`,
 * `github.create_issue`, `github.comment`, `github.comment_issue`,
 * `github.trigger_workflow`, `github.create_release`) from previously saved
 * `alwaysAllowedTools` lists while keeping all other entries intact.
 */
export function migrateLegacyExternalGithubWriteTools(
  current: readonly string[],
): {
  readonly migrated: readonly string[];
  readonly removed: readonly string[];
} {
  const removed: string[] = [];
  const migrated: string[] = [];
  for (const tool of [...new Set(current)].sort()) {
    if (EXTERNAL_GITHUB_WRITE_TOOL_SET.has(tool)) {
      removed.push(tool);
    } else {
      migrated.push(tool);
    }
  }
  return { migrated, removed };
}
