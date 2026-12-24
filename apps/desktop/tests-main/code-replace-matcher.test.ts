import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { replaceHostFile } from "../src/main/code-host-workspace.js";
import {
  applyCodeReplacements,
  CodeReplaceError,
  findCodeReplacementMatches,
  formatClosestMatchHint,
} from "../src/main/code-replace-matcher.js";
import type {
  CodeSandboxV1,
  SandboxResultV1,
} from "../src/main/code-sandbox.js";
import { codeTools } from "../src/main/code-tools.js";
import {
  CodeWorkspaces,
  PYTHON_REPLACE_SCRIPT,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";

test("Tier 1 exact match fast path, replaceAll, and regex-special replacement text", () => {
  const source = [
    "const header = 'alpha';",
    "const value = compute(1);",
    "const footer = 'alpha';",
    "",
  ].join("\n");

  const single = applyCodeReplacements(
    source,
    [
      {
        newString: "const value = compute('$&$1$$');",
        oldString: "const value = compute(1);",
      },
    ],
    "src/app.ts",
  );
  assert.deepEqual(single.tiersUsed, ["exact"]);
  assert.deepEqual(single.ranges, ["2"]);
  assert.ok(single.content.includes("const value = compute('$&$1$$');"));

  const all = applyCodeReplacements(
    source,
    [{ newString: "beta", oldString: "alpha", replaceAll: true }],
    "src/app.ts",
  );
  assert.deepEqual(all.tiersUsed, ["exact"]);
  assert.equal(
    all.content,
    [
      "const header = 'beta';",
      "const value = compute(1);",
      "const footer = 'beta';",
      "",
    ].join("\n"),
  );
});

test("Tier 1 exact match rejects ambiguous occurrences with matching line numbers", () => {
  const source = [
    "line 1",
    "const flag = true;",
    "line 3",
    "line 4",
    "const flag = true;",
    "",
  ].join("\n");

  assert.throws(
    () =>
      applyCodeReplacements(
        source,
        [{ newString: "const flag = false;", oldString: "const flag = true;" }],
        "src/config.ts",
      ),
    (error: unknown) => {
      assert.ok(error instanceof CodeReplaceError);
      assert.equal(error.code, "ambiguous");
      assert.deepEqual(error.matchLines, [2, 5]);
      assert.match(
        error.message,
        /matched 2 places in src\/config\.ts \(lines 2, 5\)/u,
      );
      return true;
    },
  );
});

test("CRLF vs LF normalisation works across exact, line-trimmed, and block-anchor tiers", () => {
  const crlfSource = [
    "export function greet() {",
    "    const msg = 'hello';  ",
    "    const   extra =  1 +  2;",
    "    return msg + extra;",
    "}",
    "",
  ].join("\r\n");

  // Tier 1 exact with LF target against CRLF file
  const exactRes = applyCodeReplacements(
    crlfSource,
    [
      {
        newString:
          "export function greet(name: string) {\n    const msg = name;  ",
        oldString: "export function greet() {\n    const msg = 'hello';  ",
      },
    ],
    "src/win.ts",
  );
  assert.deepEqual(exactRes.tiersUsed, ["exact"]);
  assert.ok(!exactRes.content.replace(/\r\n/gu, "").includes("\n"));
  assert.ok(
    exactRes.content.includes(
      "export function greet(name: string) {\r\n    const msg = name;  \r\n",
    ),
  );

  // Tier 2 line-trimmed against CRLF file (indent shifted + trailing whitespace)
  const trimmedRes = applyCodeReplacements(
    crlfSource,
    [
      {
        newString: "  const msg = 'hi';\n  const   extra =  1 +  2;",
        oldString: "  const msg = 'hello';\n  const   extra =  1 +  2;",
      },
    ],
    "src/win.ts",
  );
  assert.deepEqual(trimmedRes.tiersUsed, ["line-trimmed"]);
  assert.ok(!trimmedRes.content.replace(/\r\n/gu, "").includes("\n"));
  assert.ok(
    trimmedRes.content.includes(
      "    const msg = 'hi';\r\n    const   extra =  1 +  2;\r\n",
    ),
  );

  // Tier 3 block-anchor against CRLF file
  const anchorRes = applyCodeReplacements(
    crlfSource,
    [
      {
        newString: [
          "  const msg = 'hello';",
          "  const extra = 3;",
          "  return msg + extra;",
        ].join("\n"),
        oldString: [
          "  const msg = 'hello';",
          "  const extra = 1 + 2;",
          "  return msg + extra;",
        ].join("\n"),
      },
    ],
    "src/win.ts",
  );
  assert.deepEqual(anchorRes.tiersUsed, ["block-anchor"]);
  assert.ok(!anchorRes.content.replace(/\r\n/gu, "").includes("\n"));
  assert.ok(
    anchorRes.content.includes(
      "    const msg = 'hello';\r\n    const extra = 3;\r\n    return msg + extra;\r\n",
    ),
  );

  // LF file with CRLF target
  const lfSource = "const a = 1;\nconst b = 2;\n";
  const lfRes = applyCodeReplacements(
    lfSource,
    [
      {
        newString: "const a = 10;\r\nconst b = 20;",
        oldString: "const a = 1;\r\nconst b = 2;",
      },
    ],
    "src/unix.ts",
  );
  assert.deepEqual(lfRes.tiersUsed, ["exact"]);
  assert.equal(lfRes.content, "const a = 10;\nconst b = 20;\n");
});

test("Tier 2 line-trimmed match re-indents uniform shifts (add, remove, tab swap) and preserves blank lines & EOF", () => {
  // 1. Uniform additive shift (+2 spaces) with interior blank line
  const source = [
    "function outer() {",
    "    if (ready) {",
    "      runStepOne();",
    "      runStepTwo();",
    "    }",
    "}",
  ].join("\n"); // intentionally no trailing newline

  const added = applyCodeReplacements(
    source,
    [
      {
        newString: [
          "  if (ready) {",
          "    runStepOne();",
          "",
          "    runStepThree();",
          "  }",
        ].join("\n"),
        oldString: [
          "  if (ready) {",
          "    runStepOne();",
          "    runStepTwo();",
          "  }",
        ].join("\n"),
      },
    ],
    "src/flow.ts",
  );
  assert.deepEqual(added.tiersUsed, ["line-trimmed"]);
  assert.equal(
    added.content,
    [
      "function outer() {",
      "    if (ready) {",
      "      runStepOne();",
      "",
      "      runStepThree();",
      "    }",
      "}",
    ].join("\n"),
  );

  // 2. Uniform subtractive shift (-4 spaces)
  const flatSource = ["  if (ok) {", "    go();", "  }", ""].join("\n");
  const removed = applyCodeReplacements(
    flatSource,
    [
      {
        newString: ["      if (ok) {", "        stop();", "      }"].join("\n"),
        oldString: ["      if (ok) {", "        go();", "      }"].join("\n"),
      },
    ],
    "src/flow.ts",
  );
  assert.deepEqual(removed.tiersUsed, ["line-trimmed"]);
  assert.equal(
    removed.content,
    ["  if (ok) {", "    stop();", "  }", ""].join("\n"),
  );

  // 3. Tab vs space swap on flat indentation
  const tabSource = "\tconst port = 3000;\n\tconst host = 'localhost';\n";
  const swapped = applyCodeReplacements(
    tabSource,
    [
      {
        newString: "  const port = 4000;\n  const host = '127.0.0.1';",
        oldString: "  const port = 3000;\n  const host = 'localhost';",
      },
    ],
    "src/server.ts",
  );
  assert.deepEqual(swapped.tiersUsed, ["line-trimmed"]);
  assert.equal(
    swapped.content,
    "\tconst port = 4000;\n\tconst host = '127.0.0.1';\n",
  );

  // 4. UTF-8 BOM on line 1 is preserved when matched via Tier 2
  const bomSource = "\uFEFF  const a = 1;  \n  const b = 2;\n";
  const bomRes = applyCodeReplacements(
    bomSource,
    [
      {
        newString: "const a = 9;\nconst b = 20;",
        oldString: "const a = 1;\nconst b = 2;",
      },
    ],
    "src/bom.ts",
  );
  assert.deepEqual(bomRes.tiersUsed, ["line-trimmed"]);
  assert.equal(bomRes.content, "\uFEFF  const a = 9;\n  const b = 20;\n");

  // 5. Deletion with trailing newline removes lines cleanly
  const delSource =
    "const keep = 1;\n    const dropA = 2;\n    const dropB = 3;\nconst end = 4;\n";
  const delRes = applyCodeReplacements(
    delSource,
    [{ newString: "", oldString: "const dropA = 2;\nconst dropB = 3;\n" }],
    "src/del.ts",
  );
  assert.deepEqual(delRes.tiersUsed, ["line-trimmed"]);
  assert.equal(delRes.content, "const keep = 1;\nconst end = 4;\n");
});

test("Tier 2 rejects ambiguous whitespace-trimmed matches with line numbers (even when replaceAll is true)", () => {
  const source = [
    "function first() {",
    "    if (enabled) {",
    "      emit();",
    "    }",
    "}",
    "function second() {",
    "      if (enabled) {",
    "        emit();",
    "      }",
    "}",
    "",
  ].join("\n");

  for (const replaceAll of [false, true]) {
    assert.throws(
      () =>
        applyCodeReplacements(
          source,
          [
            {
              newString: "if (enabled) {\n  emitV2();\n}",
              oldString: "if (enabled) {\n  emit();\n}",
              replaceAll,
            },
          ],
          "src/dup.ts",
        ),
      (error: unknown) => {
        assert.ok(error instanceof CodeReplaceError);
        assert.equal(error.code, "ambiguous");
        assert.deepEqual(error.matchLines, [2, 7]);
        assert.match(error.message, /matched 2 places.*\(lines 2-4, 7-9\)/u);
        return true;
      },
    );
  }
});

test("Tier 3 block-anchor / collapsed-whitespace matching requires >= 3 lines and unique match", () => {
  const source = [
    "export function compute(a: number, b: number) {",
    "  const   subtotal  =   a  +  b;",
    "  const   tax       =   subtotal * 0.2;",
    "  return subtotal + tax;",
    "}",
    "",
  ].join("\n");

  // Unique 4-line block matches via Tier 3
  const res = applyCodeReplacements(
    source,
    [
      {
        newString: [
          "export function compute(a: number, b: number) {",
          "  const subtotal = a + b;",
          "  const tax = subtotal * 0.25;",
          "  return subtotal + tax;",
          "}",
        ].join("\n"),
        oldString: [
          "export function compute(a: number, b: number) {",
          "  const subtotal = a + b;",
          "  const tax = subtotal * 0.2;",
          "  return subtotal + tax;",
          "}",
        ].join("\n"),
      },
    ],
    "src/math.ts",
  );
  assert.deepEqual(res.tiersUsed, ["block-anchor"]);
  assert.ok(res.content.includes("const tax = subtotal * 0.25;"));

  // 2-line target does NOT use Tier 3
  const twoLineMatches = findCodeReplacementMatches(
    source,
    "  const subtotal = a + b;\n  const tax = subtotal * 0.2;",
  );
  assert.equal(twoLineMatches.tier, null);
  assert.equal(twoLineMatches.matches.length, 0);

  // Ambiguous Tier 3 match is rejected with matching line ranges
  const dupSource = [
    "function a() {",
    "  const   x  =  1;",
    "  return x;",
    "}",
    "function b() {",
    "  if (true) {",
    "    const    x   =   1;",
    "    return x;",
    "  }",
    "}",
    "function c() {",
    "  if (true) {",
    "    const  x =   1;",
    "    return x;",
    "  }",
    "}",
    "",
  ].join("\n");

  assert.throws(
    () =>
      applyCodeReplacements(
        dupSource,
        [
          {
            newString: "if (true) {\n  const x = 2;\n  return x;\n}",
            oldString: "if (true) {\n  const x = 1;\n  return x;\n}",
          },
        ],
        "src/dup-anchor.ts",
      ),
    (error: unknown) => {
      assert.ok(error instanceof CodeReplaceError);
      assert.equal(error.code, "ambiguous");
      assert.deepEqual(error.matchLines, [6, 12]);
      assert.match(error.message, /lines 6-9, 12-15/u);
      return true;
    },
  );
});

test("No-match error includes closest matching line numbers and snippet when an anchor matches", () => {
  const source = [
    "import { sum } from './sum.js';",
    "",
    "export function calculateTotal(items: number[]) {",
    "  const subtotal = sum(items);",
    "  return subtotal * 1.1;",
    "}",
    "",
    "export function formatCurrency(amount: number) {",
    "  return `£${amount.toFixed(2)}`;",
    "}",
    "",
  ].join("\n");

  assert.throws(
    () =>
      applyCodeReplacements(
        source,
        [
          {
            newString:
              "export function calculateTotal(items: number[]) {\n  return 0;\n}",
            oldString: [
              "export function calculateTotal(items: number[]) {",
              "  const subtotal = sum(items);",
              "  return subtotal * 9.99;",
              "}",
            ].join("\n"),
          },
        ],
        "src/billing.ts",
      ),
    (error: unknown) => {
      assert.ok(error instanceof CodeReplaceError);
      assert.equal(error.code, "not_found");
      assert.match(
        error.message,
        /old_string was not found in src\/billing\.ts/u,
      );
      assert.match(
        error.message,
        /Closest matching lines in src\/billing\.ts \(lines 3-6\):/u,
      );
      assert.match(error.message, /3 \| export function calculateTotal/u);
      assert.match(error.message, /5 \| {3}return subtotal \* 1\.1;/u);
      return true;
    },
  );

  // Completely unrelated text produces no bogus hint
  assert.equal(
    formatClosestMatchHint(
      source,
      "COMPLETELY_UNRELATED_ZZZ_TOKEN",
      "src/billing.ts",
    ),
    undefined,
  );
});

test("All-whitespace target never falls back to Tier 2 or Tier 3", () => {
  const source = "const a = 1;\n\nconst b = 2;\n";
  const match = findCodeReplacementMatches(source, "   \n   ");
  assert.equal(match.tier, null);
  assert.equal(match.matches.length, 0);
});

test("replaceHostFile is atomic on multi-edit failure and preserves disk contents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-replace-atomic-"));
  try {
    const file = join(dir, "app.ts");
    const original = "  const alpha = 1;\n  const beta = 2;\n";
    writeFileSync(file, original, "utf8");

    await assert.rejects(
      () =>
        replaceHostFile(dir, "app.ts", [
          { newString: "const alpha = 10;", oldString: "const alpha = 1;" },
          { newString: "nope", oldString: "const missing = 99;" },
        ]),
      /Edit #2 failed: old_string was not found/u,
    );
    assert.equal(readFileSync(file, "utf8"), original);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("code.replace integration on direct host folder handles cascading tiers, ambiguity, and closest-line hints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-replace-direct-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "service.ts"),
      [
        "export class Service {",
        "    run() {",
        "      const   rate  =  10;  ",
        "      return rate * 2;",
        "    }",
        "    helperA() {",
        "      return 1;",
        "    }",
        "    helperB() {",
        "      return 1;",
        "    }",
        "}",
        "",
      ].join("\r\n"),
      "utf8",
    );

    const noopSandbox: CodeSandboxV1 = {
      importFolder: async () => {},
      removeWorkspace: async () => {},
      run: async () => ({
        exitCode: 0,
        output: "",
        timedOut: false,
        truncated: false,
      }),
      workspacePath: () => dir,
    };

    let saved: readonly CodeWorkspaceV1[] = [];
    const workspaces = new CodeWorkspaces(
      noopSandbox,
      { load: () => saved, save: (next) => (saved = next) },
      {
        cloneBare: async () => {
          throw new Error("unused");
        },
        pushBundle: async () => "",
      },
    );
    const ws = await workspaces.openFolder(dir, { mode: "direct" });
    const replaceTool = codeTools({
      activeWorkspaceId: ws.id,
      gate: { run: async () => ({ status: "declined" }) },
      maxResultBytes: 16_000,
      runDiagnostics: async () => ({
        durationMs: 1,
        errors: [],
        runnersUsed: [],
        summary: "",
        timedOut: false,
        warnings: [],
      }),
      workspaces,
    }).find((entry) => entry.name === "code.replace")!;

    // 1. Ambiguous whitespace-trimmed target is rejected with line numbers
    const ambig = await replaceTool.execute(
      {
        new_string: "return 2;",
        old_string: "  return 1;",
        path: "src/service.ts",
      },
      undefined,
    );
    assert.equal(ambig.status, "error");
    assert.match(ambig.content, /lines 7, 10/u);

    // 2. No-match returns closest matching lines without needing full re-read
    const miss = await replaceTool.execute(
      {
        new_string: "    run() {\n      return 99;\n    }",
        old_string:
          "    run() {\n      const rate = 999;\n      return rate * 2;\n    }",
        path: "src/service.ts",
      },
      undefined,
    );
    assert.equal(miss.status, "error");
    assert.match(miss.content, /Closest matching lines in src\/service\.ts/u);
    assert.match(miss.content, /2 \| {5}run\(\) \{/u);

    // 3. Tier 3 block-anchor + uniform indentation delta + CRLF preservation succeeds
    const ok = await replaceTool.execute(
      {
        new_string: [
          "  run() {",
          "    const rate = 20;",
          "    return rate * 3;",
          "  }",
        ].join("\n"),
        old_string: [
          "  run() {",
          "    const rate = 10;",
          "    return rate * 2;",
          "  }",
        ].join("\n"),
        path: "src/service.ts",
      },
      undefined,
    );
    assert.equal(ok.status, "success");
    const updated = readFileSync(join(dir, "src", "service.ts"), "utf8");
    assert.ok(!updated.replace(/\r\n/gu, "").includes("\n"), "CRLF preserved");
    assert.ok(
      updated.includes(
        "    run() {\r\n      const rate = 20;\r\n      return rate * 3;\r\n    }\r\n",
      ),
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("code.replace sandbox python matcher matches TypeScript cascading semantics", async () => {
  const pythonBin = resolvePythonBinary();
  if (!pythonBin) return;

  const dir = mkdtempSync(join(tmpdir(), "teyrin-replace-sandbox-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "worker.py"),
      [
        "def run():",
        "    value  =  1 +  2  ",
        "    return value",
        "",
        "def dup_a():",
        "    return 42",
        "",
        "def dup_b():",
        "    return 42",
        "",
      ].join("\r\n"),
      "utf8",
    );

    const localPythonSandbox: CodeSandboxV1 = {
      importFolder: async () => {},
      removeWorkspace: async () => {},
      run: async (_id, script, options): Promise<SandboxResultV1> => {
        if (script.startsWith("git ")) {
          return { exitCode: 0, output: "", timedOut: false, truncated: false };
        }
        const pyBootstrap = /^python3 -c '([\s\S]*)'$/u.exec(script);
        const proc =
          process.platform === "win32" && pyBootstrap
            ? spawnSync(
                pythonBin,
                ["-c", pyBootstrap[1]!.replaceAll("'\"'\"'", "'")],
                {
                  cwd: dir,
                  encoding: "utf8",
                  input: options?.input,
                },
              )
            : spawnSync("/bin/sh", ["-c", script], {
                cwd: dir,
                encoding: "utf8",
                input: options?.input,
              });
        return {
          exitCode: proc.status ?? 1,
          output: `${proc.stdout ?? ""}${proc.stderr ?? ""}`,
          timedOut: false,
          truncated: false,
        };
      },
      workspacePath: () => dir,
    };

    const wsRecord: CodeWorkspaceV1 = {
      baseCommit: "a".repeat(40),
      checkpoints: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      id: "ws_sandbox_0001",
      mode: "sandbox",
      name: "sandbox-demo",
      source: { kind: "clone", url: "https://github.com/owner/demo.git" },
    };
    let saved: readonly CodeWorkspaceV1[] = [wsRecord];
    const workspaces = new CodeWorkspaces(
      localPythonSandbox,
      { load: () => saved, save: (next) => (saved = next) },
      {
        cloneBare: async () => {
          throw new Error("unused");
        },
        pushBundle: async () => "",
      },
    );
    const replaceTool = codeTools({
      activeWorkspaceId: wsRecord.id,
      gate: { run: async () => ({ status: "declined" }) },
      maxResultBytes: 16_000,
      runDiagnostics: async () => ({
        durationMs: 1,
        errors: [],
        runnersUsed: [],
        summary: "",
        timedOut: false,
        warnings: [],
      }),
      workspaces,
    }).find((entry) => entry.name === "code.replace")!;

    // 1. Ambiguous trimmed match rejects with line numbers
    const ambig = await replaceTool.execute(
      {
        new_string: "  return 99",
        old_string: "  return 42",
        path: "src/worker.py",
      },
      undefined,
    );
    assert.equal(ambig.status, "error");
    assert.match(ambig.content, /lines 6, 9/u);

    // 2. Missing match includes closest matching line snippet
    const miss = await replaceTool.execute(
      {
        new_string: "def run():\n    return 0",
        old_string: "def run():\n    value = 999\n    return value",
        path: "src/worker.py",
      },
      undefined,
    );
    assert.equal(miss.status, "error");
    assert.match(miss.content, /Closest matching lines in src\/worker\.py/u);
    assert.match(miss.content, /1 \| def run\(\):/u);

    // 3. Tier 3 block-anchor + CRLF preservation succeeds
    const ok = await replaceTool.execute(
      {
        new_string: "def run():\n    value = 3\n    return value * 2",
        old_string: "def run():\n    value = 1 + 2\n    return value",
        path: "src/worker.py",
      },
      undefined,
    );
    assert.equal(ok.status, "success");
    const after = readFileSync(join(dir, "src", "worker.py"), "utf8");
    assert.ok(!after.replace(/\r\n/gu, "").includes("\n"), "CRLF preserved");
    assert.ok(
      after.includes("def run():\r\n    value = 3\r\n    return value * 2\r\n"),
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

interface SandboxPythonRunResult {
  readonly contentAfter: string;
  readonly exitCode: number;
  readonly output: string;
}

function resolvePythonBinary(): string | undefined {
  for (const candidate of process.platform === "win32"
    ? ["python", "python3"]
    : ["python3", "python"]) {
    const check = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (
      check.status === 0 &&
      /Python 3\./u.test(`${check.stdout}${check.stderr}`)
    ) {
      return candidate;
    }
  }
  return undefined;
}

function runSandboxPythonReplace(
  fileRelPath: string,
  initialContent: string,
  edits: readonly {
    readonly newString: string;
    readonly oldString: string;
    readonly replaceAll?: boolean;
  }[],
): SandboxPythonRunResult {
  const pythonBin = resolvePythonBinary() ?? "python3";
  const dir = mkdtempSync(join(tmpdir(), "teyrin-py-replace-parity-"));
  try {
    const fullPath = join(dir, fileRelPath);
    mkdirSync(join(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, initialContent, "utf8");
    const framedInput = Buffer.concat([
      Buffer.from(PYTHON_REPLACE_SCRIPT, "utf8"),
      Buffer.from([0]),
      Buffer.from(
        JSON.stringify({
          edits,
          maxBytes: 1024 * 1024,
          path: fileRelPath,
        }),
        "utf8",
      ),
    ]);
    const bootstrap =
      'import io,sys; raw=sys.stdin.buffer.read(); s,p=raw.split(b"\\0",1); sys.stdin=io.TextIOWrapper(io.BytesIO(p),encoding="utf-8"); exec(compile(s,"<replace>","exec"),{"__name__":"__main__"})';
    const proc = spawnSync(pythonBin, ["-c", bootstrap], {
      cwd: dir,
      encoding: "utf8",
      input: framedInput,
    });
    return {
      contentAfter: readFileSync(fullPath, "utf8"),
      exitCode: proc.status ?? 1,
      output: `${proc.stdout ?? ""}${proc.stderr ?? ""}`,
    };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

test("Host TS and Sandbox Python matchers both protect string, template, and regex literals and decline uncertain matches with exact closest spans", () => {
  assert.ok(
    resolvePythonBinary(),
    "python3 is required to verify sandbox PYTHON_REPLACE_SCRIPT parity",
  );

  const declinedCases: readonly {
    readonly expectedLinePattern: RegExp;
    readonly expectedSpanPattern: RegExp;
    readonly fileLabel: string;
    readonly name: string;
    readonly newString: string;
    readonly oldString: string;
    readonly source: string;
  }[] = [
    {
      expectedLinePattern: /2 \| {3}const msg = "A {2}B";/u,
      expectedSpanPattern:
        /Closest matching lines in src\/strings\.ts \(lines 1-4\):/u,
      fileLabel: "src/strings.ts",
      name: "double-quoted string literal internal double space",
      newString: [
        "export function greet() {",
        '  const msg = "A C";',
        "  return msg;",
        "}",
      ].join("\n"),
      oldString: [
        "export function greet() {",
        '  const msg = "A B";',
        "  return msg;",
        "}",
      ].join("\n"),
      source: [
        "export function greet() {",
        '  const msg = "A  B";',
        "  return msg;",
        "}",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern: /2 \| {3}const label = 'A {2}B';/u,
      expectedSpanPattern:
        /Closest matching lines in src\/single\.ts \(lines 1-4\):/u,
      fileLabel: "src/single.ts",
      name: "single-quoted string literal internal double space",
      newString: [
        "export function label() {",
        "  const label = 'X';",
        "  return label;",
        "}",
      ].join("\n"),
      oldString: [
        "export function label() {",
        "  const label = 'A B';",
        "  return label;",
        "}",
      ].join("\n"),
      source: [
        "export function label() {",
        "  const label = 'A  B';",
        "  return label;",
        "}",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern: /2 \| {3}const greeting = `Hello {2}\$\{name\}`;/u,
      expectedSpanPattern:
        /Closest matching lines in src\/tpl\.ts \(lines 1-4\):/u,
      fileLabel: "src/tpl.ts",
      name: "single-line template literal internal double space",
      newString: [
        "export function render(name: string) {",
        "  const greeting = `Hi ${name}`;",
        "  return greeting;",
        "}",
      ].join("\n"),
      oldString: [
        "export function render(name: string) {",
        "  const greeting = `Hello ${name}`;",
        "  return greeting;",
        "}",
      ].join("\n"),
      source: [
        "export function render(name: string) {",
        "  const greeting = `Hello  ${name}`;",
        "  return greeting;",
        "}",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern: /3 \| {5}Line {3}One/u,
      expectedSpanPattern:
        /Closest matching lines in src\/multiline-tpl\.ts \(lines 1-5\):/u,
      fileLabel: "src/multiline-tpl.ts",
      name: "multiline template literal leading indent and interior spacing",
      newString: [
        "export function banner() {",
        "  return `",
        "  Updated",
        "  `;",
        "}",
      ].join("\n"),
      oldString: [
        "export function banner() {",
        "  return `",
        "  Line   One",
        "  `;",
        "}",
      ].join("\n"),
      source: [
        "export function banner() {",
        "  return `",
        "    Line   One",
        "  `;",
        "}",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern: /2 \| {3}const rx = \/foo {2}bar\/gu;/u,
      expectedSpanPattern:
        /Closest matching lines in src\/regex\.ts \(lines 1-4\):/u,
      fileLabel: "src/regex.ts",
      name: "regex literal internal double space",
      newString: [
        "export function match(input: string) {",
        "  const rx = /baz/gu;",
        "  return rx.test(input);",
        "}",
      ].join("\n"),
      oldString: [
        "export function match(input: string) {",
        "  const rx = /foo bar/gu;",
        "  return rx.test(input);",
        "}",
      ].join("\n"),
      source: [
        "export function match(input: string) {",
        "  const rx = /foo  bar/gu;",
        "  return rx.test(input);",
        "}",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern:
        /2 \| {3}if \(ready\) return \/a\[\/\]b\\\/ {2}c\/i\.test\(input\);/u,
      expectedSpanPattern:
        /Closest matching lines in src\/regex-class\.ts \(lines 1-4\):/u,
      fileLabel: "src/regex-class.ts",
      name: "regex literal with character class slash and escaped slash",
      newString: [
        "export function check(ready: boolean, input: string) {",
        "  if (ready) return /ok/i.test(input);",
        "  return false;",
        "}",
      ].join("\n"),
      oldString: [
        "export function check(ready: boolean, input: string) {",
        "  if (ready) return /a[/]b\\/ c/i.test(input);",
        "  return false;",
        "}",
      ].join("\n"),
      source: [
        "export function check(ready: boolean, input: string) {",
        "  if (ready) return /a[/]b\\/  c/i.test(input);",
        "  return false;",
        "}",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern: /5 \| {9}audit\(item\)/u,
      expectedSpanPattern:
        /Closest matching lines in src\/handler\.py \(lines 1-5\):/u,
      fileLabel: "src/handler.py",
      name: "Python indentation block altering nesting (relative indentation mismatch)",
      newString: [
        "def handle(items):",
        "    for item in items:",
        "        if item.ok:",
        "            save_v2(item)",
        "            audit(item)",
      ].join("\n"),
      oldString: [
        "def handle(items):",
        "    for item in items:",
        "        if item.ok:",
        "            save(item)",
        "            audit(item)",
      ].join("\n"),
      source: [
        "def handle(items):",
        "    for item in items:",
        "        if item.ok:",
        "            save(item)",
        "        audit(item)",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern: /3 \| {9}if item\.ok:/u,
      expectedSpanPattern:
        /Closest matching lines in src\/shifted\.py \(lines 3-4\):/u,
      fileLabel: "src/shifted.py",
      name: "Python indentation block with shifted leading indentation",
      newString: ["  if item.ok:", "      save_v2(item)"].join("\n"),
      oldString: ["  if item.ok:", "      save(item)"].join("\n"),
      source: [
        "def handle(items):",
        "    for item in items:",
        "        if item.ok:",
        "            save(item)",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern: /5 \| {3}stepB\(\);/u,
      expectedSpanPattern:
        /Closest matching lines in src\/nesting\.ts \(lines 1-6\):/u,
      fileLabel: "src/nesting.ts",
      name: "TypeScript block with non-uniform relative indentation mismatch",
      newString: [
        "function run(ok: boolean) {",
        "  if (ok) {",
        "    stepA();",
        "  }",
        "    stepC();",
        "}",
      ].join("\n"),
      oldString: [
        "function run(ok: boolean) {",
        "  if (ok) {",
        "    stepA();",
        "  }",
        "    stepB();",
        "}",
      ].join("\n"),
      source: [
        "function run(ok: boolean) {",
        "  if (ok) {",
        "    stepA();",
        "  }",
        "  stepB();",
        "}",
        "",
      ].join("\n"),
    },
    {
      expectedLinePattern: /3 \| {5}A {2}B/u,
      expectedSpanPattern:
        /Closest matching lines in src\/doc\.py \(lines 1-4\):/u,
      fileLabel: "src/doc.py",
      name: "Python triple-quoted multiline string literal spacing",
      newString: ["def banner():", '    return """', "    C", '    """'].join(
        "\n",
      ),
      oldString: ["def banner():", '    return """', "    A B", '    """'].join(
        "\n",
      ),
      source: [
        "def banner():",
        '    return """',
        "    A  B",
        '    """',
        "    # end",
        "",
      ].join("\n"),
    },
  ];

  for (const tc of declinedCases) {
    // 1. Host TypeScript matcher declines and reports exact closest span
    const found = findCodeReplacementMatches(
      tc.source,
      tc.oldString,
      tc.fileLabel,
    );
    assert.equal(found.tier, null, `TS find should decline: ${tc.name}`);
    assert.equal(found.matches.length, 0, `TS matches empty: ${tc.name}`);

    assert.throws(
      () =>
        applyCodeReplacements(
          tc.source,
          [{ newString: tc.newString, oldString: tc.oldString }],
          tc.fileLabel,
        ),
      (error: unknown) => {
        assert.ok(error instanceof CodeReplaceError, tc.name);
        assert.equal(error.code, "not_found", tc.name);
        assert.match(error.message, /declined fuzzy match/iu, tc.name);
        assert.match(error.message, tc.expectedSpanPattern, tc.name);
        assert.match(error.message, tc.expectedLinePattern, tc.name);
        return true;
      },
      `TS apply should decline: ${tc.name}`,
    );

    // 2. Sandbox Python matcher declines identically and leaves file untouched
    const pyRes = runSandboxPythonReplace(tc.fileLabel, tc.source, [
      { newString: tc.newString, oldString: tc.oldString },
    ]);
    assert.equal(
      pyRes.exitCode,
      3,
      `Python should decline (${tc.name}): ${pyRes.output}`,
    );
    assert.equal(
      pyRes.contentAfter,
      tc.source,
      `Python must leave file untouched (${tc.name})`,
    );
    assert.match(
      pyRes.output,
      /declined fuzzy match/iu,
      `Python msg: ${tc.name}`,
    );
    assert.match(
      pyRes.output,
      tc.expectedSpanPattern,
      `Python span: ${tc.name}`,
    );
    assert.match(
      pyRes.output,
      tc.expectedLinePattern,
      `Python line: ${tc.name}`,
    );
  }
});

test("Host TS and Sandbox Python matchers still allow Tier 3 non-literal whitespace collapse when literals and indentation match exactly", () => {
  assert.ok(
    resolvePythonBinary(),
    "python3 is required to verify sandbox PYTHON_REPLACE_SCRIPT parity",
  );

  const safeCases: readonly {
    readonly expectedSnippet: string;
    readonly fileLabel: string;
    readonly name: string;
    readonly newString: string;
    readonly oldString: string;
    readonly source: string;
  }[] = [
    {
      expectedSnippet: '  const msg = "A  B!";',
      fileLabel: "src/safe-literal.ts",
      name: "extra spaces outside identical double-quoted string + template + division",
      newString: [
        "export function format(a: number, b: number) {",
        '  const msg = "A  B!";',
        "  const ratio = a / b;",
        "  return `${msg}  ${ratio}`;",
        "}",
      ].join("\n"),
      oldString: [
        "export function format(a: number, b: number) {",
        '  const msg = "A  B";',
        "  const ratio = a / b;",
        "  return `${msg}  ${ratio}`;",
        "}",
      ].join("\n"),
      source: [
        "export function format(a: number, b: number) {",
        '  const   msg   =   "A  B";',
        "  const   ratio  =  a  /  b;",
        "  return   `${msg}  ${ratio}`;",
        "}",
        "",
      ].join("\n"),
    },
    {
      expectedSnippet: '    msg = "A  B!"',
      fileLabel: "src/safe-py.py",
      name: "Python block with exact indentation and spaces only outside string literal",
      newString: ["def build():", '    msg = "A  B!"', "    return msg"].join(
        "\n",
      ),
      oldString: ["def build():", '    msg = "A  B"', "    return msg"].join(
        "\n",
      ),
      source: [
        "def build():",
        '    msg   =   "A  B"  ',
        "    return msg",
        "",
      ].join("\n"),
    },
  ];

  for (const tc of safeCases) {
    const tsRes = applyCodeReplacements(
      tc.source,
      [{ newString: tc.newString, oldString: tc.oldString }],
      tc.fileLabel,
    );
    assert.deepEqual(tsRes.tiersUsed, ["block-anchor"], tc.name);
    assert.ok(tsRes.content.includes(tc.expectedSnippet), tc.name);

    const pyRes = runSandboxPythonReplace(tc.fileLabel, tc.source, [
      { newString: tc.newString, oldString: tc.oldString },
    ]);
    assert.equal(
      pyRes.exitCode,
      0,
      `Python should succeed (${tc.name}): ${pyRes.output}`,
    );
    assert.equal(
      pyRes.contentAfter,
      tsRes.content,
      `TS/Python parity: ${tc.name}`,
    );
  }
});

test("code.replace preserves UTF-8 BOM, multi-byte Unicode with CRLF, and unrelated edits, and refuses duplicate anchors", () => {
  const source = [
    "\uFEFF// Pre-existing dirty note: café naïve 日本語",
    "export const greeting = 'héllo 🚀';",
    "export const untouched = 'keep me exact — 100% intact';",
    "export function dup() {",
    "  return 1;",
    "}",
    "export function dupTwo() {",
    "  return 1;",
    "}",
    "",
  ].join("\r\n");

  const updated = applyCodeReplacements(
    source,
    [
      {
        newString: "export const greeting = 'bonjour 🌍';",
        oldString: "export const greeting = 'héllo 🚀';",
      },
    ],
    "src/i18n.ts",
  );
  assert.equal(updated.content.startsWith("\uFEFF"), true);
  assert.ok(
    updated.content.includes("// Pre-existing dirty note: café naïve 日本語"),
  );
  assert.ok(updated.content.includes("export const greeting = 'bonjour 🌍';"));
  assert.ok(
    updated.content.includes(
      "export const untouched = 'keep me exact — 100% intact';",
    ),
  );
  assert.equal(updated.content.replace(/\r\n/gu, "").includes("\n"), false);

  assert.throws(
    () =>
      applyCodeReplacements(
        source,
        [{ newString: "  return 2;", oldString: "  return 1;" }],
        "src/i18n.ts",
      ),
    (err: unknown) =>
      err instanceof Error &&
      "code" in err &&
      (err as { readonly code?: string }).code === "ambiguous",
  );
});
