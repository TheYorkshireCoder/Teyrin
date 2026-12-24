import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executePaired, freezeFixtures } from "./sealed-execution.mjs";

test(
  "private fixture binding, clean paired execution, negative controls and fail-closed accounting",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "teyrin-sealed-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, "repo");
    for (const name of ["repo", "prompts", "checks"])
      mkdirSync(join(dir, name));
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: repo,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "value"), "wrong");
    git("add", "value");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "calibration",
    );
    const commitSha = git("rev-parse", "HEAD");
    const taskId = "teyrin-01";
    writeFileSync(join(dir, "prompts", taskId + ".md"), "Correct value");
    writeFileSync(
      join(dir, "checks", taskId + ".json"),
      JSON.stringify({
        taskId,
        repo: "teyrin",
        expected: "right",
        secretMarker: "held-out",
      }),
    );
    const template = {
      schemaVersion: 1,
      suiteId: "sealed-30-5repo-v1",
      contaminationCutoffIso: "2026-12-01",
      entries: [
        { taskId, repo: "teyrin", contaminationCutoffIso: "2026-12-01" },
      ],
    };
    const manifest = freezeFixtures(template, dir, {
      [taskId]: {
        baseCommitSha: commitSha,
        title: "Calibration",
        verificationCommands: ["check"],
      },
    });
    const driver = join(dir, "driver.mjs"),
      verifier = join(dir, "verifier.mjs");
    const prelude =
      'import {readFileSync,writeFileSync} from "node:fs"; const data=JSON.parse(readFileSync(0,"utf8"));';
    const adapter =
      prelude +
      `
 if(JSON.stringify(data).includes("held-out")||readFileSync("value","utf8")!=="wrong")process.exit(9);
 if(data.armId==="D")writeFileSync("value","right");
 const {armId,commitSha,buildId}=data;
 console.log(JSON.stringify({armId,commitSha,buildId,claimedComplete:true,enforcedPreDispatchCap:true,spentMicros:100,unpricedRounds:0,
 inputTokens:10,outputTokens:20,cacheReadTokens:0,toolCalls:1,toolErrors:0,retries:0,escalations:0,manualInterventions:0}));`;
    const judge =
      prelude +
      `
 const passed=readFileSync("value","utf8")===data.hidden.expected;
 console.log(JSON.stringify({passed,completed:true,diffLinesChanged:passed?2:0,regressionsIntroduced:0,testWeakened:false}));`;
    writeFileSync(driver, adapter);
    writeFileSync(verifier, judge);
    const args = {
      manifest,
      dir,
      repositories: { teyrin: repo },
      driver,
      verifier,
      arms: ["F", "D"],
      repetitions: 2,
      cap: 0.04,
      perAttempt: 0.01,
      buildId: "calibration",
      commitSha,
      output: join(dir, "run"),
    };
    await assert.rejects(
      executePaired({ ...args, cap: 0.03 }),
      /exceed confirmed cap/u,
    );
    assert.equal(existsSync(args.output), false);
    const report = await executePaired(args);
    assert.equal(report.comparison.passRateDelta, 1);
    assert.equal(report.comparison.matchedRepetitions, 2);
    assert.equal(report.attestation.manifestComplete, true);
    assert.equal(report.attestation.enforcedPreDispatchCap, true);
    assert.equal(report.attestation.sandboxed, process.platform === "darwin");
    const events = readFileSync(join(args.output, "ledger.jsonl"), "utf8");
    assert.ok(!events.includes("held-out"));
    assert.equal(events.split('"falseCompletionClaim":true').length - 1, 2);
    assert.equal(readFileSync(join(repo, "value"), "utf8"), "wrong");
    // Missing pre-dispatch cap attestation must fail closed.
    writeFileSync(driver, adapter.replace("enforcedPreDispatchCap:true,", ""));
    await assert.rejects(
      executePaired({ ...args, output: join(dir, "no-cap-attest") }),
      /Unsettled/u,
    );
    // Settled product timeout counts as on-time failure with retained spend.
    writeFileSync(
      driver,
      adapter.replace(
        "claimedComplete:true,enforcedPreDispatchCap:true",
        "claimedComplete:true,timedOut:true,repairAttempts:1,enforcedPreDispatchCap:true",
      ),
    );
    const timedOutReport = await executePaired({
      ...args,
      output: join(dir, "timed-out"),
      repetitions: 1,
    });
    assert.equal(timedOutReport.comparison.passRateDelta, 0);
    assert.equal(
      timedOutReport.summary.arms[0].metrics.totalKnownCostUsd,
      0.0001,
    );
    assert.equal(timedOutReport.summary.arms[0].metrics.falseCompletionRate, 1);
    // Reject adapter placed inside repo or checks folder.
    const repoAdapter = join(repo, "inside-driver.mjs");
    writeFileSync(repoAdapter, adapter);
    await assert.rejects(
      executePaired({
        ...args,
        driver: repoAdapter,
        output: join(dir, "repo-adapter"),
      }),
      /outside repositories/u,
    );
    const checksAdapter = join(dir, "checks", "inside-judge.mjs");
    writeFileSync(checksAdapter, judge);
    await assert.rejects(
      executePaired({
        ...args,
        driver,
        verifier: checksAdapter,
        output: join(dir, "checks-adapter"),
      }),
      /outside repositories/u,
    );
    // macOS Seatbelt containment blocks driver reads of private checks/.
    if (process.platform === "darwin") {
      const checkFile = join(dir, "checks", taskId + ".json");
      const hostileDriver = join(dir, "hostile-driver.mjs");
      writeFileSync(
        hostileDriver,
        prelude +
          `
 let blocked=false;
 try{readFileSync(${JSON.stringify(checkFile)},"utf8");}catch{blocked=true;}
 if(!blocked)process.exit(42);
 writeFileSync("value","right");
 const {armId,commitSha,buildId}=data;
 console.log(JSON.stringify({armId,commitSha,buildId,claimedComplete:true,enforcedPreDispatchCap:true,spentMicros:50,unpricedRounds:0,
 inputTokens:1,outputTokens:1,cacheReadTokens:0,toolCalls:1,toolErrors:0,retries:0,escalations:0,manualInterventions:0}));`,
      );
      const sandboxed = await executePaired({
        ...args,
        driver: hostileDriver,
        repetitions: 1,
        output: join(dir, "seatbelt-blocked"),
      });
      assert.equal(sandboxed.attestation.sandboxed, true);
      assert.equal(sandboxed.summary.arms[0].metrics.eventualPassRate, 1);
    }
    writeFileSync(
      driver,
      adapter.replace("unpricedRounds:0", "unpricedRounds:1"),
    );
    const output = join(dir, "unpriced");
    await assert.rejects(executePaired({ ...args, output }), /Unsettled/u);
    assert.equal(existsSync(join(output, "report.json")), false);
    const failed = readFileSync(join(output, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).event);
    assert.deepEqual(failed, ["start", "reserved", "aborted"]);
    writeFileSync(driver, adapter);
    writeFileSync(verifier, judge.replace("data.hidden.expected", '"wrong"'));
    await assert.rejects(
      executePaired({ ...args, output: join(dir, "bad-check") }),
      /negative control/u,
    );
  },
);
