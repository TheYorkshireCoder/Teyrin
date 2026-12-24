import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyCodeReplacements } from "../src/main/code-replace-matcher.js";
import { findSymbolDefinition } from "../src/main/code-repo-map.js";
import {
  buildWorkspaceSymbolIndex,
  clearCodeSymbolIndexCache,
  findCrossFileImpact,
  stripCommentsPreservingLines,
} from "../src/main/code-symbol-index.js";
import { applyUnifiedPatchToDirectory } from "../src/main/unified-patch.js";

test("stripCommentsPreservingLines handles Rust lifetimes and JS template interpolations", () => {
  const rust = `pub struct Holder<'a> {\n  pub name: &'a str,\n}\nimpl<'a> Holder<'a> {\n  pub fn get(&self) -> &'a str { self.name }\n}\n`;
  const cleanedRust = stripCommentsPreservingLines(rust, "c");
  assert.match(cleanedRust, /'a/u);
  assert.equal((cleanedRust.match(/\{/gu) ?? []).length, 3);
  assert.equal((cleanedRust.match(/\}/gu) ?? []).length, 3);

  const js =
    "export function greet(x: string) {\n  const s = `hi ${obj.fn({ a: 1 })}`;\n  return s;\n}\nexport function nextFn() {}\n";
  const cleanedJs = stripCommentsPreservingLines(js, "c");
  assert.match(cleanedJs, /export function nextFn/u);
  assert.equal(
    (cleanedJs.match(/\{/gu) ?? []).length,
    (cleanedJs.match(/\}/gu) ?? []).length,
  );
});

test("symbol index excludes commented-out imports, indexes extra languages and Go/Rust/Kotlin/Java imports, and computes cross-file impact", async () => {
  clearCodeSymbolIndexCache();
  const root = mkdtempSync(join(tmpdir(), "teyrin-sym-rem-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(
      join(root, "src", "core.ts"),
      `// import { ghost } from "./ghost";\n/* const x = require("./nope"); */\nexport function computeTotal(n: number): number { return n * 2; }\n`,
    );
    writeFileSync(
      join(root, "src", "service.ts"),
      `import {\n  computeTotal,\n} from "./core";\nexport function runService(): number { return computeTotal(3); }\n`,
    );
    writeFileSync(
      join(root, "tests", "service.test.ts"),
      `import { runService } from "../src/service";\nconsole.log(runService());\n`,
    );
    writeFileSync(
      join(root, "src", "lib.rs"),
      `use std::collections::HashMap;\npub struct Boxed<'a> {\n  pub item: &'a str,\n}\nimpl<'a> Boxed<'a> {\n  pub fn label(&self) -> &'a str { self.item }\n}\n`,
    );
    writeFileSync(
      join(root, "src", "main.go"),
      `package main\nimport (\n  "fmt"\n  "strings"\n)\nfunc Run() { fmt.Println(strings.ToUpper("hi")) }\n`,
    );
    writeFileSync(
      join(root, "src", "App.kt"),
      `import kotlin.collections.List\nclass AppController {\n  fun start() {}\n}\n`,
    );
    writeFileSync(
      join(root, "src", "Util.java"),
      `import java.util.Map;\npublic class Util {\n  public static void run() {}\n}\n`,
    );
    writeFileSync(
      join(root, "src", "Widget.swift"),
      `public struct Widget { }\npublic func renderWidget() {}\n`,
    );
    writeFileSync(
      join(root, "src", "engine.cpp"),
      `class NativeEngine {};\nint runEngine() { return 0; }\n`,
    );
    writeFileSync(
      join(root, "src", "schema.sql"),
      `CREATE TABLE IF NOT EXISTS invoices (id INT);\n`,
    );
    writeFileSync(
      join(root, "src", "helper.rb"),
      `class ReportHelper\n  def build\n  end\nend\n`,
    );
    writeFileSync(
      join(root, "src", "deploy.sh"),
      `run_deploy() {\n  echo ok\n}\n`,
    );

    const index = await buildWorkspaceSymbolIndex(root);
    const core = index.byPath.get("src/core.ts")!;
    assert.equal(core.imports.length, 0);

    const goFile = index.byPath.get("src/main.go")!;
    assert.deepEqual(
      goFile.imports.map((i) => i.specifier),
      ["fmt", "strings"],
    );

    const rustFile = index.byPath.get("src/lib.rs")!;
    assert.ok(rustFile.imports.some((i) => i.specifier.includes("HashMap")));
    assert.ok(
      rustFile.declarations.some(
        (d) => d.name === "label" && d.kind === "method",
      ),
    );

    assert.ok(
      index.byPath
        .get("src/App.kt")!
        .imports.some((i) => i.specifier === "kotlin.collections.List"),
    );
    assert.ok(
      index.byPath
        .get("src/Util.java")!
        .imports.some((i) => i.specifier === "java.util.Map"),
    );
    assert.ok(
      index.byPath
        .get("src/Widget.swift")!
        .declarations.some((d) => d.name === "renderWidget"),
    );
    assert.ok(
      index.byPath
        .get("src/engine.cpp")!
        .declarations.some((d) => d.name === "NativeEngine"),
    );
    assert.ok(
      index.byPath
        .get("src/schema.sql")!
        .declarations.some((d) => d.name === "invoices"),
    );
    assert.ok(
      index.byPath
        .get("src/helper.rb")!
        .declarations.some((d) => d.name === "build"),
    );
    assert.ok(
      index.byPath
        .get("src/deploy.sh")!
        .declarations.some((d) => d.name === "run_deploy"),
    );

    const impact = await findCrossFileImpact(root, "computeTotal");
    assert.deepEqual(impact.directImporters, ["src/service.ts"]);
    assert.deepEqual(impact.transitiveImporters, ["tests/service.test.ts"]);
    assert.deepEqual(impact.relatedTests, ["tests/service.test.ts"]);

    const def = await findSymbolDefinition(root, {
      column: 3,
      line: 2,
      path: "src/service.ts",
    });
    assert.equal(def.matches[0]?.path, "src/core.ts");
    assert.equal(def.matches[0]?.name, "computeTotal");

    const siblingDef = await findSymbolDefinition(root, {
      path: "src/service.ts",
      symbol: "Widget",
    });
    assert.equal(siblingDef.matches[0]?.path, "src/Widget.swift");

    const crossDirDef = await findSymbolDefinition(root, {
      path: "tests/service.test.ts",
      symbol: "Widget",
    });
    assert.equal(crossDirDef.matches[0]?.path, "src/Widget.swift");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("code replace records all replaceAll spans and preserves UTF-8 BOM", () => {
  const multi = applyCodeReplacements(
    "alpha = 1\nbeta = 2\nalpha = 3\nalpha = 4\n",
    [{ newString: "omega", oldString: "alpha", replaceAll: true }],
    "vars.ts",
  );
  assert.equal(multi.ranges.length, 3);
  assert.deepEqual(multi.ranges, ["1", "3", "4"]);

  const bomResult = applyCodeReplacements(
    "\uFEFF  const x = 1;\n",
    [{ newString: "const x = 2;", oldString: "const x = 1;" }],
    "bom.ts",
  );
  assert.equal(bomResult.content.startsWith("\uFEFF"), true);
  assert.match(bomResult.content, /const x = 2;/u);
});

test("pure-Node unified patcher applies create/modify/delete atomically and rejects symlink escapes", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-patch-"));
  const outside = mkdtempSync(join(tmpdir(), "teyrin-outside-"));
  try {
    writeFileSync(join(root, "edit.txt"), "one\r\ntwo\r\nthree\r\n", "utf8");
    writeFileSync(join(root, "old.txt"), "bye\n", "utf8");
    writeFileSync(join(outside, "secret.txt"), "nope\n", "utf8");
    const escapeTarget =
      process.platform === "win32" ? "link/secret.txt" : "link.txt";
    if (process.platform === "win32") {
      symlinkSync(outside, join(root, "link"), "junction");
    } else {
      symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    }

    const patch = [
      "--- a/edit.txt",
      "+++ b/edit.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "+TWO",
      " three",
      "--- /dev/null",
      "+++ b/sub/new.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "--- a/old.txt",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-bye",
    ].join("\n");

    const applied = await applyUnifiedPatchToDirectory(root, patch);
    assert.deepEqual(applied.created, ["sub/new.txt"]);
    assert.deepEqual(applied.modified, ["edit.txt"]);
    assert.deepEqual(applied.deleted, ["old.txt"]);
    assert.equal(
      readFileSync(join(root, "edit.txt"), "utf8"),
      "one\r\nTWO\r\nthree\r\n",
    );
    assert.equal(
      readFileSync(join(root, "sub/new.txt"), "utf8"),
      "hello\nworld\n",
    );

    // Atomic rollback: if second file fails to match, first file is NOT modified.
    const badPatch = [
      "--- a/edit.txt",
      "+++ b/edit.txt",
      "@@ -1,2 +1,2 @@",
      "-one",
      "+ONE",
      " TWO",
      "--- a/sub/new.txt",
      "+++ b/sub/new.txt",
      "@@ -1,1 +1,1 @@",
      "-DOES_NOT_EXIST",
      "+x",
    ].join("\n");
    await assert.rejects(() => applyUnifiedPatchToDirectory(root, badPatch));
    assert.equal(
      readFileSync(join(root, "edit.txt"), "utf8"),
      "one\r\nTWO\r\nthree\r\n",
    );

    // Symlink escape rejected.
    const escapePatch = [
      `--- a/${escapeTarget}`,
      `+++ b/${escapeTarget}`,
      "@@ -1,1 +1,1 @@",
      "-nope",
      "+pwned",
    ].join("\n");
    await assert.rejects(
      () => applyUnifiedPatchToDirectory(root, escapePatch),
      /symbolic link/iu,
    );
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "nope\n");
  } finally {
    rmSync(root, { force: true, recursive: true });
    rmSync(outside, { force: true, recursive: true });
  }
});

test("symbol index invalidates cache on same-size edits with preserved mtime, rename/replace, dirty untracked files, and duplicate symbols", async () => {
  clearCodeSymbolIndexCache();
  const root = mkdtempSync(join(tmpdir(), "teyrin-sym-cache-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    const target = join(root, "src", "alpha.ts");
    const initial = "export function fooOne(): number { return 1; }\n";
    const replacement = "export function barTwo(): number { return 2; }\n";
    assert.equal(initial.length, replacement.length);

    writeFileSync(target, initial, "utf8");
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(target, oldTime, oldTime);

    const firstIdx = await buildWorkspaceSymbolIndex(root);
    assert.ok(
      firstIdx.byPath
        .get("src/alpha.ts")
        ?.declarations.some((d) => d.name === "fooOne"),
    );

    // 1. Same-size edit with preserved past mtimeMs (contentSha256 / ctimeMs must invalidate).
    writeFileSync(target, replacement, "utf8");
    utimesSync(target, oldTime, oldTime);
    const secondIdx = await buildWorkspaceSymbolIndex(root);
    const alpha2 = secondIdx.byPath.get("src/alpha.ts");
    assert.ok(alpha2?.declarations.some((d) => d.name === "barTwo"));
    assert.equal(
      alpha2?.declarations.some((d) => d.name === "fooOne"),
      false,
    );

    // 2. Rename/replace with identical size and preserved mtimeMs (new inode must invalidate).
    const third = "export function bazSix(): number { return 6; }\n";
    assert.equal(third.length, initial.length);
    const staging = join(root, "src", "staging.tmp");
    writeFileSync(staging, third, "utf8");
    utimesSync(staging, oldTime, oldTime);
    renameSync(staging, target);
    const thirdIdx = await buildWorkspaceSymbolIndex(root);
    const alpha3 = thirdIdx.byPath.get("src/alpha.ts");
    assert.ok(alpha3?.declarations.some((d) => d.name === "bazSix"));

    // 3. Rapid same-size edit with current mtimeMs inside 5s window.
    const fourth = "export function quxTen(): number { return 9; }\n";
    assert.equal(fourth.length, initial.length);
    writeFileSync(target, fourth, "utf8");
    const fourthIdx = await buildWorkspaceSymbolIndex(root);
    assert.ok(
      fourthIdx.byPath
        .get("src/alpha.ts")
        ?.declarations.some((d) => d.name === "quxTen"),
    );

    // 4. Dirty untracked file & duplicate symbols across two files.
    writeFileSync(
      join(root, "src", "dup-a.ts"),
      "export function sharedName(): number { return 1; }\n",
      "utf8",
    );
    writeFileSync(
      join(root, "src", "dup-b.ts"),
      "export function sharedName(): number { return 2; }\n",
      "utf8",
    );
    const dupIdx = await buildWorkspaceSymbolIndex(root);
    const matchingPaths = [...dupIdx.byPath.values()]
      .filter((f) => f.declarations.some((d) => d.name === "sharedName"))
      .map((f) => f.relativePath)
      .sort();
    assert.deepEqual(matchingPaths, ["src/dup-a.ts", "src/dup-b.ts"]);

    // 5. Two-package duplicate symbol separation.
    mkdirSync(join(root, "packages", "pkg-one", "src"), { recursive: true });
    mkdirSync(join(root, "packages", "pkg-two", "src"), { recursive: true });
    writeFileSync(
      join(root, "packages", "pkg-one", "src", "index.ts"),
      "export function formatTotal(v: number): string { return `${v}`; }\n",
      "utf8",
    );
    writeFileSync(
      join(root, "packages", "pkg-two", "src", "index.ts"),
      "export function formatTotal(v: number): string { return `£${v}`; }\n",
      "utf8",
    );
    const twoPkgIdx = await buildWorkspaceSymbolIndex(root);
    const twoPkgPaths = [...twoPkgIdx.byPath.values()]
      .filter((f) => f.declarations.some((d) => d.name === "formatTotal"))
      .map((f) => f.relativePath)
      .sort();
    assert.deepEqual(twoPkgPaths, [
      "packages/pkg-one/src/index.ts",
      "packages/pkg-two/src/index.ts",
    ]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
