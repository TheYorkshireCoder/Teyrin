import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import {
  MORE_SCENARIOS,
  createTextEditScratchSetup,
  verifyScratchNoteContent,
  verifyScratchNoteFile,
} from "./fixtures-scorecard-more.mjs";
import {
  ALL_SCENARIOS,
  filterScenariosForArm,
  resolveFixtureIds,
  resolveMacAppBundlePath,
  resolveTeyrinLaunchMode,
} from "./head-to-head.mjs";

test("sc-computer-textedit is registered in MORE_SCENARIOS as macOS-only computerControl", () => {
  const scenario = MORE_SCENARIOS.find(
    (entry) => entry.id === "sc-computer-textedit",
  );
  assert.ok(scenario);
  assert.equal(scenario.computerControl, true);
  assert.deepEqual(scenario.arms, ["teyrin"]);
  assert.equal(typeof scenario.setup, "function");
  assert.equal(scenario.finalChecks?.length, 1);
});

test("default unattended scorecard runs skip computerControl scenarios", () => {
  const moreFiltered = filterScenariosForArm(MORE_SCENARIOS, {
    arm: "teyrin",
    platform: "darwin",
  });
  assert.equal(
    moreFiltered.some((entry) => entry.id === "sc-computer-textedit"),
    false,
  );

  for (const fixturesOption of [
    "scorecard",
    "scorecard-more",
    "sc-computer-textedit",
  ]) {
    const ids = resolveFixtureIds({
      arm: "teyrin",
      fixturesOption,
      platform: "darwin",
    });
    assert.equal(ids.includes("sc-computer-textedit"), false);
  }
});

test("--include-computer includes sc-computer-textedit only on macOS for Teyrin", () => {
  const allFiltered = filterScenariosForArm(ALL_SCENARIOS, {
    arm: "teyrin",
    includeComputer: true,
    platform: "darwin",
  });
  assert.equal(
    allFiltered.some((entry) => entry.id === "sc-computer-textedit"),
    true,
  );

  for (const fixturesOption of [
    "scorecard",
    "scorecard-more",
    "sc-computer-textedit",
  ]) {
    const ids = resolveFixtureIds({
      arm: "teyrin",
      fixturesOption,
      includeComputer: true,
      platform: "darwin",
    });
    assert.equal(ids.includes("sc-computer-textedit"), true);
  }

  for (const platform of ["win32", "linux"]) {
    const ids = resolveFixtureIds({
      arm: "teyrin",
      fixturesOption: "scorecard",
      includeComputer: true,
      platform,
    });
    assert.equal(ids.includes("sc-computer-textedit"), false);
  }

  for (const arm of ["opencode", "claude", "codex"]) {
    const ids = resolveFixtureIds({
      arm,
      fixturesOption: "scorecard",
      includeComputer: true,
      platform: "darwin",
    });
    assert.equal(ids.includes("sc-computer-textedit"), false);
  }
});

test("file-content scorer passes only when the exact verification token is saved on disk", async () => {
  const scenario = MORE_SCENARIOS.find(
    (entry) => entry.id === "sc-computer-textedit",
  );
  const check = scenario.finalChecks[0];
  const dir = await mkdtemp(join(tmpdir(), "teyrin-computer-scorer-"));
  const filePath = join(dir, "teyrin-scratch-note.txt");
  const expected = "TEYRIN-TEXTEDIT-A1B2C3D4E5F6";

  try {
    assert.equal(verifyScratchNoteFile(filePath, expected), false);
    assert.equal(check.test({ scratch: { filePath, token: expected } }), false);

    await writeFile(filePath, "Starter note without code\n", "utf8");
    assert.equal(verifyScratchNoteFile(filePath, expected), false);
    assert.equal(check.test({ scratch: { filePath, token: expected } }), false);

    await writeFile(
      filePath,
      `Starter note\n${expected.toLowerCase()}\n`,
      "utf8",
    );
    assert.equal(verifyScratchNoteFile(filePath, expected), false);

    await writeFile(
      filePath,
      `Starter note\n${expected.slice(0, -1)}\n`,
      "utf8",
    );
    assert.equal(verifyScratchNoteFile(filePath, expected), false);

    await writeFile(filePath, `Starter note\n${expected}\n`, "utf8");
    assert.equal(verifyScratchNoteFile(filePath, expected), true);
    assert.equal(check.test({ scratch: { filePath, token: expected } }), true);
    assert.equal(
      verifyScratchNoteContent(`Prefix ${expected}`, expected),
      true,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("scratch setup creates temp file, generates unique tokens, mocks TextEdit open/close, and cleans up", async () => {
  const opened = [];
  const closed = [];
  const first = createTextEditScratchSetup({
    closeDocument: (path) => closed.push(path),
    openFile: (path) => opened.push(path),
    platform: "darwin",
  });
  const second = createTextEditScratchSetup({
    closeDocument: (path) => closed.push(path),
    openFile: (path) => opened.push(path),
    platform: "darwin",
  });

  try {
    assert.equal(basename(first.filePath), "teyrin-scratch-note.txt");
    assert.equal(existsSync(first.filePath), true);
    assert.deepEqual(opened, [first.filePath, second.filePath]);
    assert.notEqual(first.token, second.token);
    assert.match(first.token, /^TEYRIN-TEXTEDIT-[A-F0-9]{12}$/u);

    const scenario = MORE_SCENARIOS.find(
      (entry) => entry.id === "sc-computer-textedit",
    );
    const check = scenario.finalChecks[0];
    assert.equal(check.test({ scratch: first }), false);

    await writeFile(first.filePath, `Saved: ${first.token}\n`, "utf8");
    assert.equal(check.test({ scratch: first }), true);
  } finally {
    await first.close();
    await second.close();
  }

  assert.deepEqual(closed, [first.filePath, second.filePath]);
  assert.equal(existsSync(first.dir), false);
  assert.equal(existsSync(second.dir), false);

  assert.throws(
    () =>
      createTextEditScratchSetup({
        closeDocument: () => undefined,
        openFile: () => undefined,
        platform: "linux",
      }),
    /only supported on macOS/u,
  );
});

test("resolveMacAppBundlePath resolves .app bundle paths and rejects non-bundle binaries", () => {
  assert.equal(
    resolveMacAppBundlePath("/Applications/Teyrin.app/Contents/MacOS/Teyrin"),
    "/Applications/Teyrin.app",
  );
  assert.equal(
    resolveMacAppBundlePath("/Applications/Teyrin.app"),
    "/Applications/Teyrin.app",
  );
  assert.equal(
    resolveMacAppBundlePath("/Applications/Teyrin.app/"),
    "/Applications/Teyrin.app",
  );
  assert.equal(resolveMacAppBundlePath("/usr/local/bin/teyrin"), null);
  assert.equal(resolveMacAppBundlePath(""), null);
});

test("resolveTeyrinLaunchMode chooses launchservices-cdp only for macOS computer-control-only runs", () => {
  assert.equal(
    resolveTeyrinLaunchMode({
      executablePath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
      fixtureIds: ["sc-computer-textedit"],
      includeComputer: true,
      platform: "darwin",
    }),
    "launchservices-cdp",
  );

  assert.equal(
    resolveTeyrinLaunchMode({
      executablePath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
      fixtureIds: ["sc-computer-textedit", "lru-ttl"],
      includeComputer: true,
      platform: "darwin",
    }),
    "electron",
  );

  assert.equal(
    resolveTeyrinLaunchMode({
      executablePath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
      fixtureIds: ["lru-ttl"],
      includeComputer: true,
      platform: "darwin",
    }),
    "electron",
  );

  assert.equal(
    resolveTeyrinLaunchMode({
      executablePath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
      fixtureIds: ["sc-computer-textedit"],
      includeComputer: false,
      platform: "darwin",
    }),
    "electron",
  );

  assert.equal(
    resolveTeyrinLaunchMode({
      executablePath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
      fixtureIds: ["sc-computer-textedit"],
      includeComputer: true,
      platform: "win32",
    }),
    "electron",
  );

  assert.equal(
    resolveTeyrinLaunchMode({
      executablePath: "/usr/local/bin/teyrin",
      fixtureIds: ["sc-computer-textedit"],
      includeComputer: true,
      platform: "darwin",
    }),
    "electron",
  );
});
