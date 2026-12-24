import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildHostCommandEnv,
  createHostCommandRunner,
} from "../src/main/host-command-runner.js";
import {
  buildScrubbedWorktreeEnv,
  runSafeWorktreeInspectionCommand,
} from "../src/main/orchestrator/verifier-runner.js";
import {
  applyTrustedGitConfig,
  isInheritedIndexedGitConfigVar,
  withoutSecretEnv,
} from "../src/main/secret-env.js";

test("withoutSecretEnv removes all inherited indexed GIT_CONFIG_* variables atomically while keeping secret filtering intact", () => {
  assert.equal(isInheritedIndexedGitConfigVar("GIT_CONFIG_COUNT"), true);
  assert.equal(isInheritedIndexedGitConfigVar("GIT_CONFIG_KEY_0"), true);
  assert.equal(isInheritedIndexedGitConfigVar("GIT_CONFIG_VALUE_0"), true);
  assert.equal(isInheritedIndexedGitConfigVar("git_config_value_12"), true);
  assert.equal(isInheritedIndexedGitConfigVar("GIT_CONFIG_NOSYSTEM"), false);
  assert.equal(isInheritedIndexedGitConfigVar("GIT_PAGER"), false);

  const scrubbed = withoutSecretEnv({
    ANTHROPIC_API_KEY: ["sk", "ant", "x".repeat(20)].join("-"),
    GH_TOKEN: ["ghp", "a".repeat(36)].join("_"),
    GIT_AUTHOR_NAME: "Owner",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "color.ui",
    GIT_CONFIG_KEY_1: "core.autocrlf",
    GIT_CONFIG_KEY_2: "http.extraHeader",
    GIT_CONFIG_VALUE_0: "never",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_VALUE_2: "Authorization: Bearer secret-token",
    HOME: "/Users/owner",
    PATH: "/usr/bin:/bin",
    REMOTE_URL: "https://user:pass@example.com/repo.git",
    TEYRIN_SESSION_ID: "internal-only",
  });

  assert.equal(scrubbed["GIT_CONFIG_COUNT"], undefined);
  assert.equal(scrubbed["GIT_CONFIG_KEY_0"], undefined);
  assert.equal(scrubbed["GIT_CONFIG_KEY_1"], undefined);
  assert.equal(scrubbed["GIT_CONFIG_KEY_2"], undefined);
  assert.equal(scrubbed["GIT_CONFIG_VALUE_0"], undefined);
  assert.equal(scrubbed["GIT_CONFIG_VALUE_1"], undefined);
  assert.equal(scrubbed["GIT_CONFIG_VALUE_2"], undefined);

  // Secret filtering stays intact
  assert.equal(scrubbed["ANTHROPIC_API_KEY"], undefined);
  assert.equal(scrubbed["GH_TOKEN"], undefined);
  assert.equal(scrubbed["REMOTE_URL"], undefined);
  assert.equal(scrubbed["TEYRIN_SESSION_ID"], undefined);

  // Ordinary variables remain intact
  assert.equal(scrubbed["GIT_AUTHOR_NAME"], "Owner");
  assert.equal(scrubbed["HOME"], "/Users/owner");
  assert.equal(scrubbed["PATH"], "/usr/bin:/bin");
});

test("applyTrustedGitConfig and buildScrubbedWorktreeEnv rebuild trusted indexed Git config cleanly after scrubbing", () => {
  const rebuilt = applyTrustedGitConfig(
    {
      GIT_CONFIG_COUNT: "9",
      GIT_CONFIG_KEY_0: "old.key",
      GIT_CONFIG_VALUE_0: "old.value",
      GIT_CONFIG_VALUE_8: "dangling",
      PATH: "/usr/bin",
    },
    [
      ["color.ui", "never"],
      ["core.quotePath", "false"],
    ],
  );
  assert.equal(rebuilt["GIT_CONFIG_COUNT"], "2");
  assert.equal(rebuilt["GIT_CONFIG_KEY_0"], "color.ui");
  assert.equal(rebuilt["GIT_CONFIG_VALUE_0"], "never");
  assert.equal(rebuilt["GIT_CONFIG_KEY_1"], "core.quotePath");
  assert.equal(rebuilt["GIT_CONFIG_VALUE_1"], "false");
  assert.equal(rebuilt["GIT_CONFIG_VALUE_8"], undefined);
  assert.equal(rebuilt["PATH"], "/usr/bin");

  const cleared = applyTrustedGitConfig(rebuilt, []);
  assert.equal(cleared["GIT_CONFIG_COUNT"], undefined);
  assert.equal(cleared["GIT_CONFIG_KEY_0"], undefined);
  assert.equal(cleared["GIT_CONFIG_VALUE_0"], undefined);

  const verifierEnv = buildScrubbedWorktreeEnv({
    ANTHROPIC_API_KEY: ["sk", "ant", "y".repeat(20)].join("-"),
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "color.ui",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_0: "always",
    GIT_CONFIG_VALUE_1: "store",
    HOME: "/Users/owner",
    NODE_TEST_CONTEXT: "child-v8",
    PATH: "/usr/bin:/bin",
  });
  assert.equal(verifierEnv["ANTHROPIC_API_KEY"], undefined);
  assert.equal(verifierEnv["NODE_TEST_CONTEXT"], undefined);
  assert.equal(verifierEnv["GIT_CONFIG_COUNT"], "1");
  assert.equal(verifierEnv["GIT_CONFIG_KEY_0"], "color.ui");
  assert.equal(verifierEnv["GIT_CONFIG_VALUE_0"], "never");
  assert.equal(verifierEnv["GIT_CONFIG_KEY_1"], undefined);
  assert.equal(verifierEnv["GIT_CONFIG_VALUE_1"], undefined);
  assert.equal(verifierEnv["GIT_PAGER"], "cat");
  assert.equal(verifierEnv["GIT_TERMINAL_PROMPT"], "0");

  const hostEnv = buildHostCommandEnv({
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "color.ui",
    GIT_CONFIG_KEY_1: "core.autocrlf",
    GIT_CONFIG_VALUE_0: "never",
    GIT_CONFIG_VALUE_1: "input",
    OPENAI_API_KEY: ["sk", "openai", "z".repeat(20)].join("-"),
    PATH: "/usr/bin:/bin",
  });
  assert.equal(hostEnv["GIT_CONFIG_COUNT"], undefined);
  assert.equal(hostEnv["GIT_CONFIG_KEY_0"], undefined);
  assert.equal(hostEnv["GIT_CONFIG_VALUE_0"], undefined);
  assert.equal(hostEnv["GIT_CONFIG_KEY_1"], undefined);
  assert.equal(hostEnv["GIT_CONFIG_VALUE_1"], undefined);
  assert.equal(hostEnv["OPENAI_API_KEY"], undefined);
});

test("git status and git rev-parse succeed in verifier inspection and host runner even with multiple inherited GIT_CONFIG_* entries in parent env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-git-config-scrub-"));
  const savedKeys = [
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_KEY_1",
    "GIT_CONFIG_VALUE_1",
    "GIT_CONFIG_KEY_2",
    "GIT_CONFIG_VALUE_2",
    "ANTHROPIC_API_KEY",
  ] as const;
  const previousEnv = new Map<string, string | undefined>(
    savedKeys.map((key) => [key, process.env[key]]),
  );

  try {
    const runGit = (args: readonly string[]): void => {
      const res = spawnSync("git", [...args], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.equal(
        res.status,
        0,
        `git ${args.join(" ")} failed: ${res.stderr}`,
      );
    };
    runGit(["init", "-b", "main"]);
    runGit(["config", "user.name", "Test User"]);
    runGit(["config", "user.email", "test@example.com"]);
    writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
    runGit(["add", "README.md"]);
    runGit(["commit", "-m", "init"]);

    process.env["GIT_CONFIG_COUNT"] = "3";
    process.env["GIT_CONFIG_KEY_0"] = "color.ui";
    process.env["GIT_CONFIG_VALUE_0"] = "always";
    process.env["GIT_CONFIG_KEY_1"] = "core.quotepath";
    process.env["GIT_CONFIG_VALUE_1"] = "false";
    process.env["GIT_CONFIG_KEY_2"] = "http.extraHeader";
    process.env["GIT_CONFIG_VALUE_2"] = "Authorization: Bearer super-secret";
    process.env["ANTHROPIC_API_KEY"] = ["sk", "ant", "w".repeat(20)].join("-");

    const statusRes = await runSafeWorktreeInspectionCommand(dir, "git status");
    assert.equal(statusRes.ok, true, statusRes.output);
    assert.equal(statusRes.exitCode, 0, statusRes.output);
    assert.match(statusRes.output, /On branch main/u);

    const revParseRes = await runSafeWorktreeInspectionCommand(
      dir,
      "git rev-parse HEAD",
    );
    assert.equal(revParseRes.ok, true, revParseRes.output);
    assert.equal(revParseRes.exitCode, 0, revParseRes.output);
    assert.match(revParseRes.output, /^[0-9a-f]{40}$/u);

    const runner = createHostCommandRunner();
    const hostGitRes = await runner.run(
      dir,
      "git status --short && git rev-parse --is-inside-work-tree",
      {
        idleTimeoutMs: 10_000,
        timeoutMs: 10_000,
      },
    );
    assert.equal(hostGitRes.exitCode, 0, hostGitRes.output);
    assert.match(hostGitRes.output, /true/u);

    const hostEnvProbe = await runner.run(
      dir,
      `${JSON.stringify(process.execPath)} -e "console.log(JSON.stringify({count:process.env.GIT_CONFIG_COUNT??null,k0:process.env.GIT_CONFIG_KEY_0??null,v0:process.env.GIT_CONFIG_VALUE_0??null,v2:process.env.GIT_CONFIG_VALUE_2??null,api:process.env.ANTHROPIC_API_KEY??null}))"`,
      {
        idleTimeoutMs: 10_000,
        timeoutMs: 10_000,
      },
    );
    assert.equal(hostEnvProbe.exitCode, 0, hostEnvProbe.output);
    assert.deepEqual(JSON.parse(hostEnvProbe.output.trim()), {
      api: null,
      count: null,
      k0: null,
      v0: null,
      v2: null,
    });
  } finally {
    for (const [key, value] of previousEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(dir, { force: true, recursive: true });
  }
});
