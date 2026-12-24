import assert from "node:assert/strict";
import test from "node:test";

import {
  applyAutonomyPreset,
  AUTONOMOUS_TASK_LIMITS_PRESET,
  AUTONOMY_GITHUB_WRITES_MIGRATION_V1,
  AUTONOMY_PRESETS_V1,
  EXTERNAL_GITHUB_WRITE_TOOLS_V1,
  getAutonomyPresetStatus,
  HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1,
  isAutonomyPresetId,
  migrateLegacyAlwaysAllowedTools,
  migrateLegacyExternalGithubWriteTools,
} from "../src/main/autonomy-presets.js";

test("all_builder is the deduplicated union of the hardened presets", () => {
  const union = new Set([
    ...AUTONOMY_PRESETS_V1.code_build,
    ...AUTONOMY_PRESETS_V1.git_github,
    ...AUTONOMY_PRESETS_V1.app_deploy,
  ]);
  assert.equal(AUTONOMY_PRESETS_V1.all_builder.length, union.size);
  assert.deepEqual(new Set(AUTONOMY_PRESETS_V1.all_builder), union);
  assert.equal(
    new Set(AUTONOMY_PRESETS_V1.all_builder).size,
    AUTONOMY_PRESETS_V1.all_builder.length,
  );
  for (const dangerous of HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1) {
    assert.equal(
      AUTONOMY_PRESETS_V1.all_builder.includes(dangerous),
      false,
      `Preset all_builder must not include ${dangerous}`,
    );
  }
});

test("preset contents exclude high-risk network shell, host delete, push, merge, deploy, and external GitHub write tools", () => {
  assert.deepEqual(AUTONOMY_PRESETS_V1.code_build, [
    "code.export_to_host",
    "code.export_artifacts",
    "code.clone",
  ]);
  assert.deepEqual(AUTONOMY_PRESETS_V1.git_github, [
    "git.fetch",
    "git.pull",
    "git.merge",
  ]);
  assert.equal(AUTONOMY_PRESETS_V1.git_github.includes("git.push"), false);
  assert.equal(
    AUTONOMY_PRESETS_V1.git_github.includes("github.merge_pull_request"),
    false,
  );
  for (const externalGithubWrite of EXTERNAL_GITHUB_WRITE_TOOLS_V1) {
    assert.equal(
      AUTONOMY_PRESETS_V1.git_github.includes(externalGithubWrite),
      false,
      `git_github preset must not auto-allow external GitHub write ${externalGithubWrite}`,
    );
    assert.equal(
      AUTONOMY_PRESETS_V1.all_builder.includes(externalGithubWrite),
      false,
      `all_builder preset must not auto-allow external GitHub write ${externalGithubWrite}`,
    );
  }
  assert.deepEqual(AUTONOMY_PRESETS_V1.app_deploy, []);
});

test("isAutonomyPresetId accepts only the four known ids", () => {
  for (const id of ["code_build", "git_github", "app_deploy", "all_builder"]) {
    assert.equal(isAutonomyPresetId(id), true);
  }
  for (const bad of ["", "ALL_BUILDER", "__proto__", "toString", null, 3, {}]) {
    assert.equal(isAutonomyPresetId(bad), false);
  }
});

test("applyAutonomyPreset enables without duplicates and keeps manual tools", () => {
  const first = applyAutonomyPreset(
    ["web.search", "code.clone"],
    "code_build",
    true,
  );
  assert.ok(first.includes("web.search"));
  assert.equal(first.filter((tool) => tool === "code.clone").length, 1);
  assert.equal(getAutonomyPresetStatus(first).code_build, true);
  assert.equal(getAutonomyPresetStatus(first).git_github, false);
  assert.equal(getAutonomyPresetStatus(first).app_deploy, false);
  assert.deepEqual(applyAutonomyPreset(first, "code_build", true), first);
  assert.deepEqual(applyAutonomyPreset(first, "app_deploy", true), first);
});

test("applyAutonomyPreset disables only that preset's tools and cleans legacy app_deploy", () => {
  const all = applyAutonomyPreset(
    ["web.search", "deploy.vercel"],
    "all_builder",
    true,
  );
  assert.equal(getAutonomyPresetStatus(all).all_builder, true);
  assert.equal(getAutonomyPresetStatus(all).app_deploy, false);
  const withoutGit = applyAutonomyPreset(all, "git_github", false);
  assert.equal(withoutGit.includes("git.fetch"), false);
  assert.ok(withoutGit.includes("code.clone"));
  assert.ok(withoutGit.includes("web.search"));
  const status = getAutonomyPresetStatus(withoutGit);
  assert.equal(status.git_github, false);
  assert.equal(status.all_builder, false);
  assert.equal(status.code_build, true);
  assert.equal(status.app_deploy, false);
  const off = applyAutonomyPreset(all, "all_builder", false);
  assert.deepEqual(off, ["web.search"]);
});

test("getAutonomyPresetStatus is false for an empty or partial list", () => {
  assert.deepEqual(getAutonomyPresetStatus([]), {
    code_build: false,
    git_github: false,
    app_deploy: false,
    all_builder: false,
  });
  assert.equal(getAutonomyPresetStatus(["code.clone"]).code_build, false);
});

test("migrateLegacyAlwaysAllowedTools strips high-risk entries and keeps safe ones", () => {
  const result = migrateLegacyAlwaysAllowedTools([
    "web.search",
    "code.run",
    "code.network_run",
    "code.process_start",
    "code.delete",
    "code.clone",
    "git.push",
    "github.merge_pull_request",
    "cloudflare.deploy_pages",
    "deploy.vercel",
    "gmail.create_draft",
  ]);
  assert.deepEqual(result.migrated, [
    "code.clone",
    "gmail.create_draft",
    "web.search",
  ]);
  assert.deepEqual(result.removed, [
    "cloudflare.deploy_pages",
    "code.delete",
    "code.network_run",
    "code.process_start",
    "code.run",
    "deploy.vercel",
    "git.push",
    "github.merge_pull_request",
  ]);
});

test("autonomous task limits preset has the agreed values", () => {
  assert.deepEqual(AUTONOMOUS_TASK_LIMITS_PRESET, {
    maxModelRounds: 200,
    maxToolCalls: 600,
    maxToolCallsPerRound: 20,
    maxEstimatedCostUsdCents: 1_000,
  });
});

test("migrateLegacyExternalGithubWriteTools strips all legacy external GitHub write tools once while preserving safe entries", () => {
  assert.equal(
    AUTONOMY_GITHUB_WRITES_MIGRATION_V1,
    "autonomy.github_writes_migration.v1",
  );
  const result = migrateLegacyExternalGithubWriteTools([
    "code.clone",
    "git.fetch",
    "git.pull",
    "github.create_pull_request",
    "github.create_issue",
    "github.comment",
    "github.comment_issue",
    "github.trigger_workflow",
    "github.create_release",
    "gmail.create_draft",
  ]);
  assert.deepEqual(result.migrated, [
    "code.clone",
    "git.fetch",
    "git.pull",
    "gmail.create_draft",
  ]);
  assert.deepEqual(result.removed, [
    "github.comment",
    "github.comment_issue",
    "github.create_issue",
    "github.create_pull_request",
    "github.create_release",
    "github.trigger_workflow",
  ]);
});
