/* global document, setTimeout, window */
/* Live real-world Auto-mode acceptance check against the installed Teyrin Mac app.
 *
 * Unlike pinned-model benchmarks, this drives Teyrin in true Auto mode
 * (`chatMode: "auto"`, `routeId: "auto"`) inside a temporary multi-commit Git
 * repository using the owner's real configured providers, then cleans up its
 * temporary conversation and folder before exiting.
 *
 * Run explicitly:
 *   node apps/desktop/scripts/live-auto-realworld-check.mjs
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { _electron as electron } from "@playwright/test";

const TEYRIN_APP =
  process.env.TEYRIN_APP_EXECUTABLE?.trim() ||
  "/Applications/Teyrin.app/Contents/MacOS/Teyrin";
const TURN_TIMEOUT_MS = 180_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function writeRepoFile(dir, relPath, content) {
  const full = join(dir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function createMultiCommitFixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-live-auto-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "owner@teyrin.local");
  git(dir, "config", "user.name", "Teyrin Owner");

  writeRepoFile(
    dir,
    "package.json",
    JSON.stringify(
      {
        name: "beacon-fixture",
        private: true,
        scripts: { test: "node --test test/calc.test.mjs" },
        type: "module",
        version: "0.1.0",
      },
      null,
      2,
    ) + "\n",
  );
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "chore: initial package");

  writeRepoFile(
    dir,
    "ROADMAP.md",
    [
      "# Project Beacon Roadmap",
      "",
      "- [x] Phase 1: Core calculator utilities (`add`, `subtract`)",
      "- [ ] Phase 2: Offline Export & Division Support (NEXT UP)",
      "- [ ] Phase 3: Batch CSV Processing",
      "",
    ].join("\n"),
  );
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "docs: add Project Beacon roadmap");

  writeRepoFile(
    dir,
    "src/calc.mjs",
    [
      "export function add(a, b) {",
      "  return a + b;",
      "}",
      "",
      "export function subtract(a, b) {",
      "  return a - b;",
      "}",
      "",
    ].join("\n"),
  );
  writeRepoFile(
    dir,
    "test/calc.test.mjs",
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { add, subtract } from "../src/calc.mjs";',
      "",
      'test("add and subtract", () => {',
      "  assert.equal(add(2, 3), 5);",
      "  assert.equal(subtract(5, 2), 3);",
      "});",
      "",
    ].join("\n"),
  );
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "feat: add calc module and tests");
  return dir;
}

async function approvePending(page) {
  const pending = await page
    .evaluate(() => window.teyrin.approvals.list())
    .catch(() => []);
  let count = 0;
  for (const approval of pending) {
    await page
      .evaluate(
        ({ approvalId, nonce }) =>
          window.teyrin.approvals.decide({
            approvalId,
            decision: "allow_once",
            nonce,
          }),
        approval,
      )
      .catch(() => undefined);
    count += 1;
  }
  return count;
}

async function runLiveAutoTurn(page, { conversationId, prompt, workspaceId }) {
  const startedAt = Date.now();
  const identity = await page.evaluate(
    async ({ convId, text, ws }) => {
      window.__liveAuto = {
        completed: undefined,
        done: false,
        error: undefined,
        events: [],
        orchestrationSeen: false,
        routeAnnouncement: undefined,
        text: "",
        toolNames: [],
      };
      const control = await window.teyrin.chat.start(
        {
          chatMode: "auto",
          codeWorkspaceId: ws,
          ...(convId ? { conversationId: convId } : {}),
          excludeMemory: true,
          prompt: text,
          routeId: "auto",
        },
        (payload) => {
          window.__liveAuto.events.push(payload);
          if (typeof payload?.error === "string") {
            window.__liveAuto.error = payload.error;
            window.__liveAuto.done = true;
          }
          const ev = payload?.chatEvent;
          if (!ev) return;
          if (ev.type === "orchestration.updated") {
            window.__liveAuto.orchestrationSeen = true;
          }
          if (ev.type === "chat.route" || ev.type === "chat.route_selected") {
            window.__liveAuto.routeAnnouncement = ev;
          }
          if (ev.type === "chat.tool_progress" && ev.toolName) {
            window.__liveAuto.toolNames.push(ev.toolName);
          }
          if (ev.type === "chat.delta" && typeof ev.content === "string") {
            window.__liveAuto.text += ev.content;
          }
          if (ev.type === "chat.completed") {
            window.__liveAuto.completed = ev;
            if (typeof ev.content === "string" && ev.content.trim()) {
              window.__liveAuto.text = ev.content;
            }
            window.__liveAuto.done = true;
          }
        },
      );
      return control.identity;
    },
    { convId: conversationId, text: prompt, ws: workspaceId },
  );

  let approvals = 0;
  const deadline = startedAt + TURN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    approvals += await approvePending(page);
    const done = await page.evaluate(() => window.__liveAuto.done);
    if (done) break;
    await sleep(200);
  }

  const result = await page.evaluate(() => ({
    completed: window.__liveAuto.completed,
    done: window.__liveAuto.done,
    error: window.__liveAuto.error,
    orchestrationSeen: window.__liveAuto.orchestrationSeen,
    text: window.__liveAuto.text,
    toolNames: [...new Set(window.__liveAuto.toolNames)],
  }));
  return {
    ...result,
    approvals,
    conversationId: identity.conversationId,
    elapsedMs: Date.now() - startedAt,
  };
}

async function main() {
  // Quit any already-running instance so we can attach cleanly to the installed app.
  spawnSync("osascript", ["-e", 'tell application "Teyrin" to quit'], {
    timeout: 8_000,
  });
  await sleep(1_200);
  spawnSync("pkill", ["-f", TEYRIN_APP], { timeout: 5_000 });
  await sleep(800);

  const repoDir = createMultiCommitFixtureRepo();
  let app;
  let page;
  let workspaceId;
  let conversationId;
  const results = [];

  try {
    app = await electron.launch({
      env: { ...process.env },
      executablePath: TEYRIN_APP,
    });
    page = await app.firstWindow();
    await page.waitForFunction(() => Boolean(window.teyrin?.chat), null, {
      timeout: 60_000,
    });

    // Open our multi-commit test repo directly on the host
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [folder],
      });
      dialog.showMessageBox = async () => ({
        checkboxChecked: false,
        response: 0,
      });
    }, repoDir);
    const ws = await page.evaluate(() => window.teyrin.code.openFolder());
    assert.ok(ws?.id, "Teyrin must open the multi-commit fixture folder");
    workspaceId = ws.id;
    await page.evaluate((id) => window.teyrin.code.select(id), workspaceId);
    await page.evaluate(
      (id) => window.teyrin.code.setExecution(id, "host"),
      workspaceId,
    );

    // Check 1: Multi-commit clean repo shows 0 changed files vs HEAD
    const cleanDiff = await page.evaluate(
      (id) => window.teyrin.code.parsedDiff(id),
      workspaceId,
    );
    assert.equal(
      cleanDiff.length,
      0,
      `Expected 0 changed files on clean 3-commit repo, got ${cleanDiff.length}`,
    );
    results.push({
      check: "Live HEAD diff on multi-commit repo",
      detail: "0 changed files on clean 3-commit repo",
      pass: true,
    });

    // Check 2: Decluttered Chat UI check (Auto access, no duplicate branch chip, no Enter-to-send footer)
    await sleep(600);
    const uiSnapshot = await page.evaluate(() => {
      const anchorMode =
        document.querySelector('[data-testid="composer-anchor-mode"]')
          ?.textContent ?? "";
      const duplicateBranchInComposer = Boolean(
        document.querySelector(".composer-work-context__branch"),
      );
      const enterHintVisible = Boolean(
        document.body.innerText.includes("Enter to send"),
      );
      return {
        anchorMode: anchorMode.trim(),
        duplicateBranchInComposer,
        enterHintVisible,
      };
    });
    assert.equal(
      uiSnapshot.duplicateBranchInComposer,
      false,
      "Composer must not duplicate the branch badge",
    );
    assert.equal(
      uiSnapshot.enterHintVisible,
      false,
      "Composer must not show the Enter-to-send footer clutter",
    );
    results.push({
      check: "Decluttered Chat & Composer UI",
      detail: `anchorMode="${uiSnapshot.anchorMode}", duplicateBranch=false, enterHint=false`,
      pass: true,
    });

    // Check 3: Casual messy roadmap question in true Auto mode
    const turn1 = await runLiveAutoTurn(page, {
      prompt: "whats next on the roadmap",
      workspaceId,
    });
    conversationId = turn1.conversationId;
    assert.equal(turn1.done, true, "Turn 1 must complete before timeout");
    assert.equal(turn1.error, undefined, `Turn 1 failed: ${turn1.error}`);
    assert.equal(
      turn1.orchestrationSeen,
      false,
      "Casual roadmap question must NOT launch multi-agent Orchestrate",
    );
    assert.match(
      turn1.text,
      /Phase 2|Offline Export|Division|Beacon/iu,
      `Turn 1 must answer from local ROADMAP.md, got: ${turn1.text.slice(0, 300)}`,
    );
    assert.equal(
      /blank-app|Foozbear/iu.test(turn1.text),
      false,
      "Turn 1 must NOT answer from unrelated GitHub repositories",
    );
    results.push({
      check: 'Casual prompt ("whats next on the roadmap") in Auto mode',
      detail: `Completed in ${(turn1.elapsedMs / 1000).toFixed(1)}s, single-loop (no Orchestrate), answered from local ROADMAP.md`,
      pass: true,
    });

    // Check 4: Follow-up coding edit in the SAME Auto chat with zero mode switching
    const turn2 = await runLiveAutoTurn(page, {
      conversationId,
      prompt:
        "ok add a divide(a, b) function to src/calc.mjs (throw if b === 0) with a test in test/calc.test.mjs and run npm test",
      workspaceId,
    });
    assert.equal(turn2.done, true, "Turn 2 must complete before timeout");
    assert.equal(turn2.error, undefined, `Turn 2 failed: ${turn2.error}`);
    assert.equal(
      turn2.orchestrationSeen,
      false,
      "Follow-up edit in Auto mode must stay in the single-agent loop",
    );

    const testRun = spawnSync("npm", ["test", "--silent"], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    const calcContent = execFileSync("cat", [join(repoDir, "src/calc.mjs")], {
      encoding: "utf8",
    });
    const gitLogAfter = git(repoDir, "log", "--oneline", "-n", "5");
    console.log("[live-auto] Turn 1 reply:", turn1.text.slice(0, 200));
    console.log("[live-auto] Turn 1 tools:", turn1.toolNames);
    console.log("[live-auto] Turn 2 reply:", turn2.text.slice(0, 300));
    console.log("[live-auto] Turn 2 tools:", turn2.toolNames);
    console.log("[live-auto] Turn 2 approvals:", turn2.approvals);
    console.log("[live-auto] git log after Turn 2:\n" + gitLogAfter);
    console.log(
      "[live-auto] src/calc.mjs has divide:",
      calcContent.includes("divide"),
    );
    assert.equal(
      calcContent.includes("divide"),
      true,
      `Turn 2 must actually add divide() to src/calc.mjs! Reply was:\n${turn2.text}`,
    );
    assert.equal(
      testRun.status,
      0,
      `npm test failed after Turn 2:\n${testRun.stdout}\n${testRun.stderr}`,
    );
    const branchAfter = git(repoDir, "branch", "--show-current");
    assert.equal(
      branchAfter,
      "main",
      `Expected direct edit on main branch without stray worktree, got ${branchAfter}`,
    );
    const afterDiff = await page.evaluate(
      (id) => window.teyrin.code.parsedDiff(id),
      workspaceId,
    );
    const committedNewWork =
      git(repoDir, "rev-list", "--count", "HEAD") !== "3";
    if (committedNewWork) {
      assert.equal(
        afterDiff.length,
        0,
        `After committing new work, Code Diff vs live HEAD must be 0, got ${afterDiff.length}`,
      );
      // Verify a fresh uncommitted edit after the new commit shows ONLY that 1 file.
      writeRepoFile(
        repoDir,
        "ROADMAP.md",
        execFileSync("cat", [join(repoDir, "ROADMAP.md")], {
          encoding: "utf8",
        }) + "- [ ] Phase 4: Live diff verification\n",
      );
      const liveUncommitted = await page.evaluate(
        (id) => window.teyrin.code.parsedDiff(id),
        workspaceId,
      );
      assert.equal(
        liveUncommitted.length,
        1,
        `Expected exactly 1 uncommitted file after new commit, got ${liveUncommitted.length}`,
      );
      assert.equal(liveUncommitted[0]?.displayPath, "ROADMAP.md");
    } else {
      assert.ok(
        afterDiff.length >= 1 && afterDiff.length <= 2,
        `Expected only the 2 modified files in Code Diff, got ${afterDiff.length}: ${afterDiff.map((f) => f.displayPath).join(", ")}`,
      );
    }
    results.push({
      check: "Follow-up coding edit in same Auto chat + Live HEAD diff",
      detail: `Completed in ${(turn2.elapsedMs / 1000).toFixed(1)}s, npm test passed on main, committed=${committedNewWork}, live HEAD diff verified`,
      pass: true,
    });

    // Check 5: Decluttered Projects & Models Settings screens
    await page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("button", { name: "Projects" })
      .click();
    await sleep(400);
    const projectsCheck = await page.evaluate(() => ({
      hasOldResumeHero: Boolean(document.querySelector(".resume-hero")),
      hasAddDecisionSummary: Array.from(
        document.querySelectorAll("summary"),
      ).some((el) => el.textContent?.trim() === "Add a decision"),
    }));
    assert.equal(
      projectsCheck.hasOldResumeHero,
      false,
      "Projects screen must not render the old 3-box resume-hero dashboard",
    );
    assert.equal(
      projectsCheck.hasAddDecisionSummary,
      true,
      "Projects screen must collapse Add a decision behind a toggle",
    );
    results.push({
      check: "Decluttered Projects screen",
      detail: "Compact summary line and collapsed Add a decision verified",
      pass: true,
    });

    await page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("button", { name: "Settings" })
      .click();
    await sleep(300);
    await page
      .getByRole("group", { name: "Models & Keys sections" })
      .getByRole("button", { name: "Routing" })
      .click();
    await sleep(300);
    const routingCheck = await page.evaluate(() => {
      const summaries = Array.from(document.querySelectorAll("summary")).map(
        (el) => ({
          open: Boolean(el.closest("details")?.open),
          text: el.textContent?.trim(),
        }),
      );
      return { summaries };
    });
    const teamOpts = routingCheck.summaries.find(
      (s) => s.text === "Team & spending options",
    );
    assert.ok(teamOpts, "Models Routing must include Team & spending options");
    results.push({
      check: "Decluttered Models Routing screen",
      detail: `Team & spending options found (open=${teamOpts.open})`,
      pass: true,
    });

    console.log("\n=== LIVE REAL-WORLD AUTO-MODE TEST RESULTS ===");
    for (const row of results) {
      console.log(`PASS | ${row.check} — ${row.detail}`);
    }
  } finally {
    if (page && conversationId) {
      await page
        .evaluate((id) => window.teyrin.chat.delete(id), conversationId)
        .catch(() => undefined);
    }
    if (page && workspaceId) {
      await page
        .evaluate((id) => window.teyrin.code.remove(id), workspaceId)
        .catch(() => undefined);
    }
    if (app) {
      await app.close().catch(() => undefined);
    }
    rmSync(repoDir, { force: true, recursive: true });
    // Relaunch the owner's installed Mac app normally.
    spawnSync("open", ["-a", "/Applications/Teyrin.app"], { timeout: 10_000 });
  }
}

main().catch((error) => {
  console.error("\nLIVE AUTO-MODE TEST FAILED:", error);
  process.exitCode = 1;
});
