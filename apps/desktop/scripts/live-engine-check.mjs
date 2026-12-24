/* global setTimeout, window */
/* Manual acceptance check for a real CLI coding engine in the live Electron app.
 *
 * This spends tokens on the owner's signed-in subscription, so it is not part
 * of `pnpm test`. Run it explicitly:
 *
 *   corepack pnpm --filter @teyrin/desktop run check:live-engine
 *   TEYRIN_LIVE_ENGINE=codex-cli corepack pnpm --filter @teyrin/desktop run check:live-engine
 *
 * It opens a temporary Git repository, selects the CLI engine for the Worker
 * role, runs one tiny Orchestrate goal, approves the intermediate tool
 * requests, verifies the base branch was untouched until approval, then merges
 * the exact verified commit and runs the test on `main`.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { _electron as electron } from "@playwright/test";
import electronPath from "electron";

const ENGINE = process.env.TEYRIN_LIVE_ENGINE?.trim() || "claude-cli";
const ENGINE_MODE =
  process.env.TEYRIN_LIVE_ENGINE_MODE?.trim() === "native"
    ? "native"
    : "engine";
const REQUESTED_MODEL = process.env.TEYRIN_LIVE_MODEL?.trim();
const REASONING_EFFORT = process.env.TEYRIN_LIVE_REASONING?.trim();
/*
 * Native routing may use any configured chat provider, not only an installed
 * subscription CLI. Supplying TEYRIN_LIVE_PROVIDER makes the worker route
 * explicit; the architect and reviewer default to the same affordable route
 * and can be overridden independently for a matched role comparison.
 */
const NATIVE_PROVIDER = process.env.TEYRIN_LIVE_PROVIDER?.trim();
const AUTO_ROUTES = process.env.TEYRIN_LIVE_AUTO_ROUTES?.trim() === "1";
const NATIVE_ARCHITECT_PROVIDER =
  process.env.TEYRIN_LIVE_ARCHITECT_PROVIDER?.trim() ?? NATIVE_PROVIDER;
const NATIVE_ARCHITECT_MODEL =
  process.env.TEYRIN_LIVE_ARCHITECT_MODEL?.trim() ?? REQUESTED_MODEL;
const NATIVE_REVIEWER_PROVIDER =
  process.env.TEYRIN_LIVE_REVIEWER_PROVIDER?.trim() ?? NATIVE_PROVIDER;
const NATIVE_REVIEWER_MODEL =
  process.env.TEYRIN_LIVE_REVIEWER_MODEL?.trim() ?? REQUESTED_MODEL;
const USE_NATIVE_ROUTES =
  ENGINE_MODE === "native" && (AUTO_ROUTES || NATIVE_PROVIDER !== undefined);
const ENGINE_LABEL =
  ENGINE_MODE === "native"
    ? "Teyrin Native"
    : ENGINE === "claude-cli"
      ? "Claude Code"
      : ENGINE === "codex-cli"
        ? "Codex"
        : ENGINE === "antigravity-cli"
          ? "Antigravity"
          : ENGINE;
const TIMEOUT_MS = Number(
  process.env.TEYRIN_LIVE_ENGINE_TIMEOUT_MS ?? 12 * 60_000,
);
const APP_DIR = join(import.meta.dirname, "..");
/*
 * The packaged app is the acceptance target. `TEYRIN_LIVE_APP` points at its
 * executable; leaving it unset keeps the source-Electron development path.
 * `TEYRIN_LIVE_PROFILE=owner` reuses the installed app's profile (and its
 * configured provider credentials) for a live owner-authorised run. The
 * default remains a disposable profile.
 */
const PACKAGED_APP = process.env.TEYRIN_LIVE_APP?.trim();
const OWNER_PROFILE = process.env.TEYRIN_LIVE_PROFILE?.trim() === "owner";
/*
 * Playwright drives Electron through a local debugging connection. On the
 * owner's real profile that connection reaches their signed-in app, approval
 * APIs and settings for the whole run, so it needs an explicit, separate
 * acknowledgement.
 */
if (OWNER_PROFILE) {
  if (
    process.env.TEYRIN_LIVE_PROFILE_ACK?.trim() !== "debug-port-on-my-profile"
  ) {
    console.error(
      "TEYRIN_LIVE_PROFILE=owner opens a local debugging port on your real Teyrin profile.\n" +
        "Close other apps you do not trust, then rerun with\n" +
        "  TEYRIN_LIVE_PROFILE_ACK=debug-port-on-my-profile",
    );
    process.exit(2);
  }
  console.warn(
    "Warning: a local debugging port is open on your real Teyrin profile until this check ends.",
  );
}
/*
 * Set TEYRIN_LIVE_REPO to run a real, bounded development task in an existing
 * disposable repository instead of the synthetic fixture. The repository is
 * never deleted by this script and is never the owner's working checkout.
 */
const LIVE_REPO = process.env.TEYRIN_LIVE_REPO?.trim();
const LIVE_PROMPT = process.env.TEYRIN_LIVE_PROMPT?.trim();
const LIVE_VERIFY_COMMAND = process.env.TEYRIN_LIVE_VERIFY_COMMAND?.trim();
const LIVE_EXPECT_FILES = (process.env.TEYRIN_LIVE_EXPECT_FILES ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const AUTHOR = { email: "live-check@teyrin.local", name: "Teyrin Live Check" };

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const FIXTURES = {
  "fix-add": {
    commitMessage: "fixture: failing add test",
    expected: /left \+ right/u,
    id: "fix-add",
    prompt:
      "Fix the failing test in this repository. The add function returns the wrong result. Make the test pass without changing the test file, and run the repository's test command to prove it.",
    sourceFile: "src/math.mjs",
    testFile: "test/math.test.mjs",
    files: {
      "package.json": JSON.stringify(
        {
          name: "teyrin-live-engine-check",
          private: true,
          scripts: { test: "node --test test/math.test.mjs" },
          type: "module",
        },
        null,
        2,
      ),
      "src/math.mjs": [
        "export function add(left, right) {",
        "  return left - right;",
        "}",
        "",
      ].join("\n"),
      "test/math.test.mjs": [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { add } from "../src/math.mjs";',
        "",
        'test("add returns the sum", () => {',
        "  assert.equal(add(2, 3), 5);",
        "});",
        "",
      ].join("\n"),
    },
  },
  slugify: {
    commitMessage: "fixture: failing slugify test",
    expected: /toLowerCase\(\)/u,
    id: "slugify",
    prompt:
      "Fix the failing test in this repository. slugify should lowercase the value, trim it, and replace spaces or punctuation with single hyphens. Make the test pass without changing the test file, and run the repository's test command to prove it.",
    sourceFile: "src/slug.mjs",
    testFile: "test/slug.test.mjs",
    files: {
      "package.json": JSON.stringify(
        {
          name: "teyrin-live-engine-check",
          private: true,
          scripts: { test: "node --test test/slug.test.mjs" },
          type: "module",
        },
        null,
        2,
      ),
      "src/slug.mjs": [
        "export function slugify(value) {",
        "  return value;",
        "}",
        "",
      ].join("\n"),
      "test/slug.test.mjs": [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { slugify } from "../src/slug.mjs";',
        "",
        'test("slugify builds a clean slug", () => {',
        '  assert.equal(slugify("  Hello, World!  "), "hello-world");',
        "});",
        "",
      ].join("\n"),
    },
  },
  retry: {
    commitMessage: "fixture: failing retry test",
    expected: /(?:for|while)\s*\(/u,
    id: "retry",
    prompt:
      "Fix the failing test in this repository. retry should call the operation up to the allowed number of attempts, return the first success, and rethrow the last error. Make the test pass without changing the test file, and run the repository's test command to prove it.",
    sourceFile: "src/retry.mjs",
    testFile: "test/retry.test.mjs",
    files: {
      "package.json": JSON.stringify(
        {
          name: "teyrin-live-engine-check",
          private: true,
          scripts: { test: "node --test test/retry.test.mjs" },
          type: "module",
        },
        null,
        2,
      ),
      "src/retry.mjs": [
        "export async function retry(operation, attempts) {",
        "  return operation();",
        "}",
        "",
      ].join("\n"),
      "test/retry.test.mjs": [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { retry } from "../src/retry.mjs";',
        "",
        'test("retry returns the first success", async () => {',
        "  let calls = 0;",
        "  const result = await retry(async () => {",
        "    calls += 1;",
        '    if (calls < 3) throw new Error("try again");',
        '    return "ok";',
        "  }, 3);",
        '  assert.equal(result, "ok");',
        "  assert.equal(calls, 3);",
        "});",
        "",
      ].join("\n"),
    },
  },
  "merge-prefs": {
    commitMessage: "fixture: failing merge preferences test",
    expected: /(?:\.\.\.defaults|Object\.assign\([^)]*defaults)/u,
    id: "merge-prefs",
    prompt:
      "Fix the failing test in this repository. mergePrefs should merge the default preferences with the overrides, keeping defaults that were not overridden. Make the test pass without changing the test file, and run the repository's test command to prove it.",
    sourceFile: "src/prefs.mjs",
    testFile: "test/prefs.test.mjs",
    files: {
      "package.json": JSON.stringify(
        {
          name: "teyrin-live-engine-check",
          private: true,
          scripts: { test: "node --test test/prefs.test.mjs" },
          type: "module",
        },
        null,
        2,
      ),
      "src/prefs.mjs": [
        "export function mergePrefs(defaults, overrides) {",
        "  return overrides;",
        "}",
        "",
      ].join("\n"),
      "test/prefs.test.mjs": [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { mergePrefs } from "../src/prefs.mjs";',
        "",
        'test("mergePrefs keeps defaults that are not overridden", () => {',
        '  assert.deepEqual(mergePrefs({ theme: "dark", fontSize: 14 }, { fontSize: 16 }), {',
        '    theme: "dark",',
        "    fontSize: 16,",
        "  });",
        "});",
        "",
      ].join("\n"),
    },
  },
};

function selectedFixture() {
  const id = process.env.TEYRIN_LIVE_FIXTURE?.trim() || "fix-add";
  const fixture = FIXTURES[id];
  if (!fixture) {
    throw new Error(
      `Unknown TEYRIN_LIVE_FIXTURE "${id}". Choose one of: ${Object.keys(FIXTURES).join(", ")}.`,
    );
  }
  return fixture;
}

function createRepository(fixture) {
  const repoPath = mkdtempSync(join(tmpdir(), "teyrin-live-engine-repo-"));
  git(repoPath, "init", "-q", "--initial-branch=main");
  git(repoPath, "config", "user.email", AUTHOR.email);
  git(repoPath, "config", "user.name", AUTHOR.name);
  for (const [file, content] of Object.entries(fixture.files)) {
    const target = join(repoPath, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(
      target,
      content.endsWith("\n") ? content : `${content}\n`,
      "utf8",
    );
  }
  git(repoPath, "add", ".");
  git(repoPath, "commit", "-q", "-m", fixture.commitMessage);
  return {
    baseSha: git(repoPath, "rev-parse", "main"),
    repoPath,
  };
}

async function approvePending(page) {
  const pending = await page.evaluate(() => window.teyrin.approvals.list());
  for (const approval of pending) {
    await page.evaluate(
      ({ approvalId, nonce }) =>
        window.teyrin.approvals.decide({
          approvalId,
          decision: "allow_once",
          nonce,
        }),
      { approvalId: approval.approvalId, nonce: approval.nonce },
    );
  }
  return pending.length;
}

async function main() {
  const fixture = selectedFixture();
  const liveRepoPath = LIVE_REPO ? resolve(LIVE_REPO) : undefined;
  const created = liveRepoPath ? undefined : createRepository(fixture);
  const repoPath = liveRepoPath ?? created.repoPath;
  const baseBranch = liveRepoPath
    ? git(repoPath, "rev-parse", "--abbrev-ref", "HEAD")
    : "main";
  const baseSha = liveRepoPath
    ? git(repoPath, "rev-parse", "HEAD")
    : created.baseSha;
  const prompt = liveRepoPath
    ? (LIVE_PROMPT ??
      "Complete the requested development task in this repository. Make the smallest correct change, add or protect the regression test, and run the repository's test command to prove it.")
    : fixture.prompt;
  const profile = OWNER_PROFILE
    ? undefined
    : mkdtempSync(join(tmpdir(), "teyrin-live-engine-profile-"));
  const launchArgs = profile ? [`--user-data-dir=${profile}`] : [];
  let app;
  let ownerSnapshot;
  try {
    app = PACKAGED_APP
      ? await electron.launch({
          args: launchArgs,
          env: { ...process.env },
          executablePath: PACKAGED_APP,
        })
      : await electron.launch({
          args: [APP_DIR, ...launchArgs],
          env: { ...process.env },
          executablePath: electronPath,
        });
    const mainProcess = app.process();
    mainProcess.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) console.error(`[main] ${text}`);
    });
    // Keep the live check headless: answer the native folder picker and the
    // merge confirmation, but never "always allow" anything for the owner.
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [folder],
      });
      dialog.showMessageBox = async () => ({
        checkboxChecked: false,
        response: 0,
      });
    }, repoPath);

    const page = await app.firstWindow();
    await page.waitForFunction(() => Boolean(window.teyrin?.chat), null, {
      timeout: 30_000,
    });

    ownerSnapshot = OWNER_PROFILE
      ? await page.evaluate(async () => {
          const orch = await window.teyrin.orchestrate.getRoutes();
          const cat = window.teyrin.project?.getCatalogue
            ? await window.teyrin.project.getCatalogue()
            : undefined;
          return {
            activeProjectId: cat?.activeProjectId ?? null,
            allowUnknownPricedModels: Boolean(orch.allowUnknownPricedModels),
            allowUnknownPricedProviders: Array.isArray(
              orch.allowUnknownPricedProviders,
            )
              ? orch.allowUnknownPricedProviders
              : [],
            concurrency:
              typeof orch.concurrency === "number" ? orch.concurrency : 2,
            routes: orch.routes ?? {},
          };
        })
      : undefined;

    // Remove only this harness's own disposable workspaces. Repeated live
    // runs must not exhaust the owner's workspace list or touch real folders.
    const removedWorkspaces = await page.evaluate(async () => {
      const state = await window.teyrin.code.state();
      const targets = state.workspaces.filter((workspace) => {
        const hostPath = workspace.source?.hostPath ?? "";
        const name = workspace.name ?? "";
        return (
          /^teyrin-live-(?:engine|selfdev)-repo-/u.test(name) ||
          /\/teyrin-live-(?:engine|selfdev)-repo-/u.test(hostPath) ||
          /\/teyrin-selfdev-(?:base|slice)-/u.test(hostPath)
        );
      });
      for (const workspace of targets) {
        await window.teyrin.code.remove(workspace.id);
      }
      return targets.map((workspace) => workspace.id);
    });
    if (removedWorkspaces.length > 0) {
      console.log(
        `[live-engine] removed ${removedWorkspaces.length} stale disposable workspace(s)`,
      );
    }

    const localClis = await page.evaluate(() =>
      window.teyrin.models.listLocalClis(true),
    );
    const providerState = await page.evaluate(() =>
      window.teyrin.provider.getState().catch(() => undefined),
    );

    /**
     * Resolves an explicit route without ever substituting another model. A
     * provider may be an installed subscription CLI or any configured chat
     * provider, so native runs can use affordable API models and local models
     * that need no external coding harness.
     */
    const resolveRoute = (providerId, requestedModel, roleLabel) => {
      const cli = localClis.find(
        (entry) => entry.id === providerId && entry.installed === true,
      );
      if (cli) {
        const detected = cli.models?.map((entry) => entry.id) ?? [];
        const model =
          requestedModel ??
          cli.models?.find((entry) => entry.isDefault)?.id ??
          cli.defaultModel ??
          cli.models?.[0]?.id;
        assert.ok(
          model,
          `${roleLabel}: ${providerId} reported no usable model.`,
        );
        if (requestedModel !== undefined) {
          assert.ok(
            detected.includes(requestedModel),
            `${roleLabel}: ${providerId} did not report the explicitly requested model "${requestedModel}". Detected: ${detected.join(", ") || "(none)"}. Teyrin must not substitute another model.`,
          );
        }
        return { providerId, model, isCli: true };
      }
      const profile = providerState?.profiles?.find(
        (entry) => entry.id === providerId,
      );
      assert.ok(
        profile,
        `${roleLabel}: "${providerId}" is not a provider Teyrin knows. Configured providers: ${(
          providerState?.profiles ?? []
        )
          .filter((entry) => entry.configured)
          .map((entry) => entry.id)
          .join(", ")}.`,
      );
      assert.ok(
        profile.configured,
        `${roleLabel}: provider "${providerId}" is not configured.`,
      );
      const model =
        requestedModel ?? profile.configuredDefaultModel ?? profile.models?.[0];
      assert.ok(model, `${roleLabel}: ${providerId} has no permitted model.`);
      assert.ok(
        profile.models.includes(model),
        `${roleLabel}: ${providerId} does not permit "${model}". Available: ${profile.models.join(", ")}.`,
      );
      return { providerId, model, isCli: false };
    };

    let workerRoute;
    let architectRoute;
    let reviewerRoute;
    let expectedEngine;
    if (AUTO_ROUTES && ENGINE_MODE === "native") {
      const autoRoute = { providerId: "auto", model: "auto", isCli: false };
      architectRoute = autoRoute;
      workerRoute = autoRoute;
      reviewerRoute = autoRoute;
      expectedEngine = "native";
    } else if (USE_NATIVE_ROUTES) {
      architectRoute = resolveRoute(
        NATIVE_ARCHITECT_PROVIDER,
        NATIVE_ARCHITECT_MODEL,
        "Architect",
      );
      workerRoute = resolveRoute(NATIVE_PROVIDER, REQUESTED_MODEL, "Worker");
      reviewerRoute = resolveRoute(
        NATIVE_REVIEWER_PROVIDER,
        NATIVE_REVIEWER_MODEL,
        "Reviewer",
      );
      expectedEngine = "native";
    } else {
      const cli = localClis.find(
        (entry) => entry.id === ENGINE && entry.installed === true,
      );
      assert.ok(
        cli,
        `${ENGINE_LABEL} (${ENGINE}) is not installed or signed in. Detected: ${localClis
          .map((entry) => `${entry.id}:${entry.installed ? "yes" : "no"}`)
          .join(", ")}`,
      );
      const detectedModelIds = cli.models?.map((entry) => entry.id) ?? [];
      if (REQUESTED_MODEL !== undefined) {
        assert.ok(
          detectedModelIds.includes(REQUESTED_MODEL),
          `${ENGINE_LABEL} did not report the explicitly requested model "${REQUESTED_MODEL}". Detected: ${detectedModelIds.join(", ") || "(none)"}. Teyrin must not substitute another model.`,
        );
      }
      const model =
        REQUESTED_MODEL ??
        cli.models?.find((entry) => entry.isDefault)?.id ??
        cli.defaultModel ??
        cli.models?.[0]?.id;
      assert.ok(model, `${ENGINE_LABEL} reported no usable model.`);

      // OpenCode may be unknown-priced. Keep the architect/reviewer on an
      // installed subscription CLI so the unknown-price reservation applies to
      // the worker step, not the whole $1 campaign budget.
      const supportCli =
        ENGINE === "opencode-cli"
          ? (localClis.find(
              (entry) =>
                entry.id === "antigravity-cli" && entry.installed === true,
            ) ??
            localClis.find(
              (entry) =>
                entry.id !== ENGINE &&
                entry.id !== "gemini-cli" &&
                entry.installed === true,
            ))
          : undefined;
      if (ENGINE === "opencode-cli") {
        assert.ok(
          supportCli,
          "OpenCode acceptance needs one installed subscription CLI for planning and review.",
        );
      }
      const supportModel =
        supportCli?.models?.find((entry) => entry.isDefault)?.id ??
        supportCli?.defaultModel ??
        supportCli?.models?.[0]?.id;
      workerRoute = { providerId: ENGINE, model, isCli: true };
      architectRoute = supportCli
        ? { providerId: supportCli.id, model: supportModel, isCli: true }
        : workerRoute;
      reviewerRoute = architectRoute;
      expectedEngine =
        ENGINE_MODE === "native"
          ? "native"
          : ENGINE === "opencode-cli"
            ? "opencode"
            : ENGINE;
    }

    const providerIds = [
      ...new Set([
        workerRoute.providerId,
        architectRoute.providerId,
        reviewerRoute.providerId,
      ]),
    ];
    // A code workspace is confidential data. For isolated temp profiles or
    // explicit single-provider checks, opt in only the checked provider(s);
    // owner Auto-mode runs keep the owner's confidential-access settings as-is.
    if (!(OWNER_PROFILE && AUTO_ROUTES) && !AUTO_ROUTES) {
      for (const providerId of providerIds) {
        const profile = providerState?.profiles?.find(
          (entry) => entry.id === providerId,
        );
        if (profile?.local === true) continue;
        await page.evaluate(
          ({ providerId }) =>
            window.teyrin.models.confidentialAccess.set({
              allowed: true,
              providerId,
            }),
          { providerId },
        );
      }
    }

    // Remove only stale disposable temp workspaces from prior test runs so we
    // never hit the 30-workspace cap while keeping all owner folders untouched.
    const cleanupInfo = await page.evaluate(async () => {
      const removed = [];
      const seen = [];
      const cleanupCurrent = async () => {
        const state = await window.teyrin.code.state();
        for (const ws of state?.workspaces ?? []) {
          const hostPath =
            ws?.source?.hostPath ?? ws?.source?.worktreePath ?? "";
          seen.push({ hostPath, id: ws.id, name: ws.name });
          if (
            /^\/(?:private\/)?tmp\//u.test(hostPath) ||
            /^\/var\/folders\//u.test(hostPath) ||
            /^teyrin-(?:live|native|p4|p2|orch|bench|self)/iu.test(
              ws?.name ?? "",
            )
          ) {
            await window.teyrin.code.remove(ws.id).catch(() => undefined);
            removed.push(ws.id);
          }
        }
      };
      await cleanupCurrent();
      const cat = await window.teyrin.project?.getCatalogue?.();
      const origProject = cat?.activeProjectId ?? null;
      const projectIds = (cat?.projects ?? [])
        .filter((p) => p && p.status !== "archived")
        .map((p) => p.id);
      if (window.teyrin.project?.selectRoot) {
        const c0 = await window.teyrin.project.getCatalogue();
        await window.teyrin.project
          .selectRoot({
            expectedRevision: c0.revision,
            idempotencyKey: `live-clean-root-${Date.now()}`,
          })
          .catch(() => undefined);
        await cleanupCurrent();
      }
      if (window.teyrin.project?.select) {
        for (const pid of projectIds) {
          const c = await window.teyrin.project.getCatalogue();
          await window.teyrin.project
            .select({
              expectedRevision: c.revision,
              idempotencyKey: `live-clean-${pid}-${Date.now()}`,
              projectId: pid,
            })
            .catch(() => undefined);
          await cleanupCurrent();
        }
        if (origProject !== null) {
          const cEnd = await window.teyrin.project.getCatalogue();
          await window.teyrin.project
            .select({
              expectedRevision: cEnd.revision,
              idempotencyKey: `live-clean-restore-${Date.now()}`,
              projectId: origProject,
            })
            .catch(() => undefined);
        }
      }
      return { removedCount: removed.length, totalSeen: seen.length };
    });
    if (cleanupInfo.removedCount > 0) {
      console.log(
        `[live-engine] cleaned ${cleanupInfo.removedCount} stale temporary workspace(s) (seen ${cleanupInfo.totalSeen})`,
      );
    }

    const workspace = await page.evaluate(() =>
      window.teyrin.code.openFolder(),
    );
    assert.ok(workspace?.id, "The temporary coding folder did not open.");
    await page.evaluate(
      (workspaceId) => window.teyrin.code.select(workspaceId),
      workspace.id,
    );

    await page.evaluate(
      async ({
        autoRoutes,
        architectRoute,
        nativeRoutes,
        reasoningEffort,
        reviewerRoute,
        workerRoute,
      }) => {
        if (autoRoutes) {
          await window.teyrin.orchestrate.setRoutes({});
        } else {
          const asRoute = (route) => ({
            engineId: nativeRoutes
              ? "native"
              : route.providerId === "opencode-cli"
                ? "opencode"
                : route.providerId,
            model: route.model,
            providerId: route.providerId,
            ...(reasoningEffort && route === workerRoute
              ? { reasoningEffort }
              : {}),
          });
          const worker = asRoute(workerRoute);
          const support = asRoute(reviewerRoute);
          const architect = asRoute(architectRoute);
          await window.teyrin.orchestrate.setRoutes({
            architect,
            background: support,
            cloudEscalation: support,
            localWorker: worker,
            repair: worker,
            research: support,
            reviewer: support,
            specialist: worker,
          });
        }
        // Subscription CLI routes are unmetered, so their estimates are null.
        // The owner explicitly allows unknown-price orchestration here; for
        // OpenCode also authorise that exact provider (it may use metered cloud
        // models) rather than treating it as free. Native routes never enable
        // this unless the acceptance owner asked for it.
        if (!nativeRoutes && !AUTO_ROUTES) {
          await window.teyrin.orchestrate.setUnknownPriceModels(true);
          if (workerRoute.providerId === "opencode-cli") {
            await window.teyrin.orchestrate.setUnknownPriceProviders([
              workerRoute.providerId,
            ]);
          }
        }
        await window.teyrin.orchestrate.setConcurrency(2);
      },
      {
        autoRoutes: AUTO_ROUTES,
        architectRoute,
        nativeRoutes: USE_NATIVE_ROUTES,
        reasoningEffort: REASONING_EFFORT,
        reviewerRoute,
        workerRoute,
      },
    );
    const model = workerRoute.model;

    const existingGoalRunIds = new Set(
      (await page.evaluate(() => window.teyrin.orchestrate.listGoalRuns())).map(
        (entry) => entry.goalRunId,
      ),
    );

    const identity = await page.evaluate(async (prompt) => {
      window.__teyrinLiveEngine = { events: [] };
      window.__teyrinLiveEngine.control = await window.teyrin.chat.start(
        {
          chatMode: "orchestrate",
          intent: "work",
          prompt,
          runUntilComplete: true,
        },
        (event) => window.__teyrinLiveEngine.events.push(event),
      );
      return window.__teyrinLiveEngine.control.identity;
    }, prompt);

    console.log(
      `[live-engine] ${ENGINE_LABEL} run started: conversation ${identity.conversationId}`,
    );

    const deadline = Date.now() + TIMEOUT_MS;
    let run;
    let approvals = 0;
    let lastEventCount = 0;
    while (Date.now() < deadline) {
      approvals += await approvePending(page);
      const state = await page.evaluate(async () => {
        const events = window.__teyrinLiveEngine.events;
        return {
          eventCount: events.length,
          failed: events.find((event) => event.type === "chat.failed")?.error
            ?.message,
          goalRuns: await window.teyrin.orchestrate.listGoalRuns(),
          lastEvents: events.slice(-12).map((event) => ({
            detail:
              event.type === "orchestration.updated"
                ? event.orchestration?.status
                : event.type === "chat.delta"
                  ? event.delta?.text?.slice(0, 120)
                  : event.type === "chat.tool"
                    ? (event.tool?.label ?? event.tool?.name)
                    : undefined,
            type: event.type,
          })),
        };
      });
      if (state.failed) throw new Error(state.failed);
      if (state.eventCount !== lastEventCount) {
        lastEventCount = state.eventCount;
        console.log(
          `[live-engine] events ${state.eventCount}: ${JSON.stringify(state.lastEvents)}`,
        );
      }
      const candidate = state.goalRuns.find(
        (entry) =>
          !existingGoalRunIds.has(entry.goalRunId) &&
          [
            "awaiting_merge_approval",
            "completed",
            "failed",
            "cancelled",
          ].includes(entry.status),
      );
      if (candidate) {
        run = candidate;
        break;
      }
      await sleep(500);
    }
    if (!run) {
      const debug = await page.evaluate(async () => ({
        goalRuns: await window.teyrin.orchestrate.listGoalRuns(),
        pending: await window.teyrin.approvals.list(),
        events: window.__teyrinLiveEngine.events.slice(-3),
      }));
      console.error(
        `[live-engine] timeout debug: ${JSON.stringify(debug, null, 2).slice(0, 12_000)}`,
      );
    }
    assert.ok(run, "The live orchestration run timed out.");
    if (run.status !== "awaiting_merge_approval") {
      const failureEvents = await page.evaluate(
        () => window.__teyrinLiveEngine.events,
      );
      const failedStep = run.steps.find((step) => step.lastError);
      const failureRecord = {
        agents: Array.isArray(run.agents)
          ? run.agents.map((a) => ({
              role: a.role,
              providerId: a.providerId ?? null,
              modelId: a.modelId ?? null,
            }))
          : undefined,
        approvals,
        architect: run.architectRoute ?? architectRoute,
        autoRoutes: AUTO_ROUTES,
        engine: workerRoute.providerId,
        engineMode: ENGINE_MODE,
        error: run.lastError ?? run.status,
        expectedEngine,
        fixture: liveRepoPath ? "live-repo" : fixture.id,
        goalMs: typeof run.elapsedMs === "number" ? run.elapsedMs : null,
        maxSpendUsd: run.maxSpendUsd ?? null,
        model,
        providerId: workerRoute.providerId,
        reasoningEffort: REASONING_EFFORT ?? null,
        reviewer: reviewerRoute,
        spentUsd: typeof run.spentUsd === "number" ? run.spentUsd : null,
        status: run.status,
        stepMs:
          failedStep?.startedAt && failedStep.finishedAt
            ? Date.parse(failedStep.finishedAt) -
              Date.parse(failedStep.startedAt)
            : null,
        steps: run.steps.map((step) => ({
          attempts: step.attempts ?? 1,
          engine: step.engine,
          escalations: step.escalations ?? 0,
          lastError: step.lastError ?? null,
          modelId: step.route?.modelId ?? null,
          providerId: step.route?.providerId ?? null,
          status: step.status,
        })),
        timestamp: new Date().toISOString(),
        verified: false,
      };
      if (process.env.TEYRIN_LIVE_JSON_OUT) {
        appendFileSync(
          process.env.TEYRIN_LIVE_JSON_OUT,
          `${JSON.stringify(failureRecord)}\n`,
        );
      }
      console.error(
        `[live-engine] failed run detail: ${JSON.stringify(
          {
            lastError: run.lastError,
            run,
            events: failureEvents.slice(-40),
          },
          null,
          2,
        ).slice(0, 20_000)}`,
      );
    }
    assert.equal(
      run.status,
      "awaiting_merge_approval",
      run.lastError ?? run.status,
    );
    if (!run.finalVerification?.commitSha) {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const runs = await page.evaluate(() =>
          window.teyrin.orchestrate.listGoalRuns(),
        );
        const next = runs.find((entry) => entry.goalRunId === run.goalRunId);
        if (next) run = next;
        if (run.finalVerification?.commitSha) break;
      }
    }
    assert.ok(
      run.finalVerification?.commitSha,
      "The verified commit was not persisted before merge approval.",
    );
    const verifiedSha = run.finalVerification.commitSha;
    const preMergeFiles = git(
      repoPath,
      "diff",
      "--name-only",
      `${baseSha}..${verifiedSha}`,
    )
      .split(/\r?\n/u)
      .filter(Boolean);
    const missingExpectedFiles = LIVE_EXPECT_FILES.filter(
      (expectedFile) => !preMergeFiles.includes(expectedFile),
    );
    if (missingExpectedFiles.length > 0) {
      const message = `The verified commit ${verifiedSha} did not touch required file(s): ${missingExpectedFiles.join(", ")}. Changed: ${preMergeFiles.join(", ") || "none"}. Refusing to merge.`;
      if (process.env.TEYRIN_LIVE_JSON_OUT) {
        appendFileSync(
          process.env.TEYRIN_LIVE_JSON_OUT,
          `${JSON.stringify({
            approvals,
            architect: architectRoute,
            autoRoutes: AUTO_ROUTES,
            baseBranch,
            changedFiles: preMergeFiles,
            engine: workerRoute.providerId,
            engineMode: ENGINE_MODE,
            error: message,
            expectedEngine,
            fixture: liveRepoPath ? "live-repo" : fixture.id,
            goalMs: run.elapsedMs,
            maxSpendUsd: run.maxSpendUsd ?? null,
            model,
            providerId: workerRoute.providerId,
            reviewer: reviewerRoute,
            spentUsd: typeof run.spentUsd === "number" ? run.spentUsd : null,
            status: "refused_before_merge",
            steps: run.steps.map((step) => ({
              attempts: step.attempts ?? 1,
              engine: step.engine,
              escalations: step.escalations ?? 0,
              modelId: step.route?.modelId ?? null,
              providerId: step.route?.providerId ?? null,
              status: step.status,
            })),
            timestamp: new Date().toISOString(),
            verified: false,
            verifiedCommitSha: verifiedSha,
          })}\n`,
        );
      }
      throw new Error(message);
    }
    const workerSteps = AUTO_ROUTES
      ? run.steps.filter((step) => Boolean(step.route?.modelId))
      : run.steps.filter(
          (step) => step.route?.providerId === workerRoute.providerId,
        );
    assert.ok(
      workerSteps.some(
        (step) =>
          step.engine === expectedEngine &&
          (AUTO_ROUTES || step.route?.modelId === model),
      ),
      `Expected at least one ${expectedEngine} worker step${AUTO_ROUTES ? "" : ` on ${workerRoute.providerId}/${model}`}. Got ${JSON.stringify(
        run.steps,
      )}`,
    );
    if (!AUTO_ROUTES) {
      assert.deepEqual(
        [
          ...new Set(
            workerSteps.map((step) => step.route?.modelId).filter(Boolean),
          ),
        ],
        [model],
        "Every worker step must keep the explicitly selected model; no silent substitution.",
      );
    }
    if (REASONING_EFFORT) {
      assert.deepEqual(
        [
          ...new Set(
            workerSteps
              .map((step) => step.route?.reasoningEffort)
              .filter(Boolean),
          ),
        ],
        [REASONING_EFFORT],
        "Every worker step must keep the explicitly selected reasoning effort.",
      );
    }
    assert.equal(
      git(repoPath, "rev-parse", baseBranch),
      baseSha,
      "The base branch must not change before owner approval.",
    );

    console.log(
      `[live-engine] verified; approving merge ${run.goalRunId} (${approvals} tool approvals, goal ${run.elapsedMs} ms, steps ${JSON.stringify(
        run.steps.map((step) => ({
          engine: step.engine,
          ms:
            step.startedAt && step.finishedAt
              ? Date.parse(step.finishedAt) - Date.parse(step.startedAt)
              : null,
        })),
      )})`,
    );
    await page.evaluate(
      (goalRunId) => window.teyrin.orchestrate.mergeVerifiedGoal(goalRunId),
      run.goalRunId,
    );

    assert.notEqual(
      git(repoPath, "rev-parse", baseBranch),
      baseSha,
      "The verified merge did not advance the base branch.",
    );
    let changedFiles = [];
    if (liveRepoPath) {
      changedFiles = git(repoPath, "diff", "--name-only", `${baseSha}..HEAD`)
        .split(/\r?\n/u)
        .filter(Boolean);
      for (const expectedFile of LIVE_EXPECT_FILES) {
        assert.ok(
          changedFiles.includes(expectedFile),
          `The verified change did not touch the expected file "${expectedFile}". Changed: ${changedFiles.join(", ") || "none"}.`,
        );
      }
      if (LIVE_VERIFY_COMMAND) {
        const verify = spawnSync("/bin/sh", ["-lc", LIVE_VERIFY_COMMAND], {
          cwd: repoPath,
          encoding: "utf8",
        });
        assert.equal(
          verify.status,
          0,
          `Independent verification failed:\n${verify.stdout}\n${verify.stderr}`,
        );
      }
    } else {
      const mergedSource = execFileSync(
        "git",
        ["-C", repoPath, "show", `${baseBranch}:${fixture.sourceFile}`],
        { encoding: "utf8" },
      );
      assert.match(mergedSource, fixture.expected);
      const testResult = spawnSync(
        process.execPath,
        ["--test", fixture.testFile],
        { cwd: repoPath, encoding: "utf8" },
      );
      assert.equal(
        testResult.status,
        0,
        `Merged ${baseBranch} failed its test:\n${testResult.stdout}\n${testResult.stderr}`,
      );
    }
    const workerStep = workerSteps[0] ?? run.steps[0];
    const actualWorkerProvider =
      workerStep?.route?.providerId ?? workerRoute.providerId;
    const actualWorkerModel = workerStep?.route?.modelId ?? model;
    const record = {
      agents: Array.isArray(run.agents)
        ? run.agents.map((a) => ({
            role: a.role,
            providerId: a.providerId ?? null,
            modelId: a.modelId ?? null,
          }))
        : undefined,
      approvals,
      architect: run.architectRoute ?? architectRoute,
      autoRoutes: AUTO_ROUTES,
      baseBranch,
      changedFiles,
      engine: actualWorkerProvider,
      engineMode: ENGINE_MODE,
      expectedEngine,
      fixture: liveRepoPath ? "live-repo" : fixture.id,
      goalMs: run.elapsedMs,
      maxSpendUsd: run.maxSpendUsd ?? null,
      model: actualWorkerModel,
      providerId: actualWorkerProvider,
      reasoningEffort: REASONING_EFFORT ?? null,
      reviewer: reviewerRoute,
      spentUsd: typeof run.spentUsd === "number" ? run.spentUsd : null,
      stepMs:
        workerStep?.startedAt && workerStep.finishedAt
          ? Date.parse(workerStep.finishedAt) - Date.parse(workerStep.startedAt)
          : null,
      steps: run.steps.map((step) => ({
        attempts: step.attempts ?? 1,
        engine: step.engine,
        escalations: step.escalations ?? 0,
        modelId: step.route?.modelId ?? null,
        providerId: step.route?.providerId ?? null,
        status: step.status,
      })),
      timestamp: new Date().toISOString(),
      verified: true,
    };
    if (process.env.TEYRIN_LIVE_JSON_OUT) {
      appendFileSync(
        process.env.TEYRIN_LIVE_JSON_OUT,
        `${JSON.stringify(record)}\n`,
      );
    }
    console.log(
      `[live-engine] PASS (${liveRepoPath ? "live-repo" : fixture.id}): ${ENGINE_LABEL} (${ENGINE_MODE} engine) on ${actualWorkerProvider}/${actualWorkerModel} edited its isolated worktree, the card showed engine "${expectedEngine}", and the exact verified commit merged only after approval.`,
    );
  } finally {
    if (ownerSnapshot && app) {
      await app
        .windows()[0]
        ?.evaluate(async (snap) => {
          await window.teyrin.orchestrate.setRoutes(snap.routes ?? {});
          await window.teyrin.orchestrate.setConcurrency(snap.concurrency ?? 2);
          await window.teyrin.orchestrate.setUnknownPriceModels(
            Boolean(snap.allowUnknownPricedModels),
          );
          await window.teyrin.orchestrate.setUnknownPriceProviders(
            snap.allowUnknownPricedProviders ?? [],
          );
          if (window.teyrin.project?.getCatalogue) {
            const cat = await window.teyrin.project.getCatalogue();
            if (snap.activeProjectId && window.teyrin.project?.select) {
              await window.teyrin.project
                .select({
                  expectedRevision: cat.revision,
                  idempotencyKey: `live-restore-proj-${Date.now()}`,
                  projectId: snap.activeProjectId,
                })
                .catch(() => undefined);
            } else if (
              !snap.activeProjectId &&
              window.teyrin.project?.selectRoot
            ) {
              await window.teyrin.project
                .selectRoot({
                  expectedRevision: cat.revision,
                  idempotencyKey: `live-restore-root-${Date.now()}`,
                })
                .catch(() => undefined);
            }
          }
        }, ownerSnapshot)
        .catch(() => undefined);
    }
    await app?.close().catch(() => undefined);
    if (profile) {
      if (process.env.TEYRIN_KEEP_LIVE_PROFILE !== "1") {
        rmSync(profile, { force: true, recursive: true });
      } else {
        console.log(`[live-engine] kept profile: ${profile}`);
      }
    }
    if (liveRepoPath) {
      console.log(`[live-engine] kept live repository: ${repoPath}`);
    } else if (process.env.TEYRIN_KEEP_LIVE_REPO !== "1") {
      rmSync(repoPath, { force: true, recursive: true });
    } else {
      console.log(`[live-engine] kept repository: ${repoPath}`);
    }
  }
}

await main();
