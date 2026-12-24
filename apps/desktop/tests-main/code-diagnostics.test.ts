import assert from "node:assert/strict";
import test from "node:test";

import type {
  CodeSandboxV1,
  SandboxResultV1,
} from "../src/main/code-sandbox.js";
import {
  formatDiagnosticsForAgent,
  parseEslintJsonOutput,
  parseEslintUnixOutput,
  parsePyrightJsonOutput,
  parsePythonCompileOutput,
  parseTscOutput,
  runPostEditDiagnostics,
  type DiagnosticItemV1,
  type DiagnosticsResultV1,
} from "../src/main/code-diagnostics.js";

const WS = "ws_aabbccddeeff";
const ROOT = `/home/teyrin-code/workspaces/${WS}`;

test("parseTscOutput parses standard parenthesis and colon tsc diagnostics", () => {
  const output = [
    `src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.`,
    `${ROOT}/src/util.ts(3,10): warning TS6133: 'unused' is declared but its value is never read.`,
    `src/other.ts:44:2 - error TS2554: Expected 2 arguments, but got 1.`,
    `Found 2 errors in 2 files.`,
  ].join("\n");

  const items = parseTscOutput(output, ROOT);
  assert.deepEqual(items, [
    {
      code: "TS2322",
      column: 5,
      file: "src/app.ts",
      line: 12,
      message: "Type 'string' is not assignable to type 'number'.",
      severity: "error",
      source: "tsc",
    },
    {
      code: "TS6133",
      column: 10,
      file: "src/util.ts",
      line: 3,
      message: "'unused' is declared but its value is never read.",
      severity: "warning",
      source: "tsc",
    },
    {
      code: "TS2554",
      column: 2,
      file: "src/other.ts",
      line: 44,
      message: "Expected 2 arguments, but got 1.",
      severity: "error",
      source: "tsc",
    },
  ]);
});

test("parseEslintUnixOutput parses errors, warnings, optional rules, and strips workspace root", () => {
  const output = [
    `${ROOT}/src/index.ts:8:12: 'x' is assigned a value but never used. [Error/@typescript-eslint/no-unused-vars]`,
    `./src/index.ts:15:3: Unexpected console statement. [Warning/no-console]`,
    `src/plain.js:1:1: Parsing error: Unexpected token [Error]`,
    ``,
    `3 problems`,
  ].join("\n");

  const items = parseEslintUnixOutput(output, ROOT);
  assert.deepEqual(items, [
    {
      code: "@typescript-eslint/no-unused-vars",
      column: 12,
      file: "src/index.ts",
      line: 8,
      message: "'x' is assigned a value but never used.",
      severity: "error",
      source: "eslint",
    },
    {
      code: "no-console",
      column: 3,
      file: "src/index.ts",
      line: 15,
      message: "Unexpected console statement.",
      severity: "warning",
      source: "eslint",
    },
    {
      column: 1,
      file: "src/plain.js",
      line: 1,
      message: "Parsing error: Unexpected token",
      severity: "error",
      source: "eslint",
    },
  ]);
});

test("parsePyrightJsonOutput converts 0-based ranges to 1-based and filters informational notes", () => {
  const payload = JSON.stringify({
    generalDiagnostics: [
      {
        file: `${ROOT}/app/calc.py`,
        message: 'Argument of type "str" cannot be assigned to parameter "a"',
        range: {
          end: { character: 14, line: 4 },
          start: { character: 9, line: 4 },
        },
        rule: "reportArgumentType",
        severity: "error",
      },
      {
        file: `${ROOT}/app/calc.py`,
        message: "Import is not accessed",
        range: {
          end: { character: 10, line: 0 },
          start: { character: 7, line: 0 },
        },
        rule: "reportUnusedImport",
        severity: "warning",
      },
      {
        file: `${ROOT}/app/calc.py`,
        message: "Info note",
        range: { start: { character: 0, line: 1 } },
        severity: "information",
      },
    ],
  });

  const items = parsePyrightJsonOutput(`prefix noise\n${payload}\n`, ROOT);
  assert.deepEqual(items, [
    {
      code: "reportArgumentType",
      column: 10,
      file: "app/calc.py",
      line: 5,
      message: 'Argument of type "str" cannot be assigned to parameter "a"',
      severity: "error",
      source: "pyright",
    },
    {
      code: "reportUnusedImport",
      column: 8,
      file: "app/calc.py",
      line: 1,
      message: "Import is not accessed",
      severity: "warning",
      source: "pyright",
    },
  ]);

  assert.deepEqual(parsePyrightJsonOutput("not json at all"), []);
});

test("parsePythonCompileOutput extracts syntax errors with line/column and Sorry format", () => {
  const stderr = [
    `  File "src/calc.py", line 4`,
    `    def add(a, b)`,
    `                 ^`,
    `SyntaxError: expected ':'`,
    `Sorry: IndentationError: unexpected indent (src/bad.py, line 9)`,
  ].join("\n");

  const items = parsePythonCompileOutput(stderr, "src/calc.py", ROOT);
  assert.deepEqual(items, [
    {
      code: "SyntaxError",
      column: 14,
      file: "src/calc.py",
      line: 4,
      message: "expected ':'",
      severity: "error",
      source: "python",
    },
    {
      code: "IndentationError",
      file: "src/bad.py",
      line: 9,
      message: "unexpected indent",
      severity: "error",
      source: "python",
    },
  ]);
});

test("runPostEditDiagnostics skips non-code files without calling the sandbox", async () => {
  let called = 0;
  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    run: async () => {
      called += 1;
      return { exitCode: 0, output: "", timedOut: false, truncated: false };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };

  const res = await runPostEditDiagnostics(sandbox, WS, [
    "README.md",
    "data.json",
    "../traversal.ts",
  ]);
  assert.equal(called, 0);
  assert.deepEqual(res.runnersUsed, []);
  assert.equal(res.errors.length, 0);
  assert.equal(formatDiagnosticsForAgent(res), "");
});

test("runPostEditDiagnostics runs tsc + eslint offline, caps timeout, and prioritizes changed files", async () => {
  const calls: Array<{
    script: string;
    network: boolean;
    timeoutMs: number;
  }> = [];
  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_wsId, script, opts = {}): Promise<SandboxResultV1> {
      calls.push({
        network: opts.network === true,
        script,
        timeoutMs: opts.timeoutMs ?? 0,
      });
      if (script.includes("--noEmit")) {
        return {
          exitCode: 2,
          output: [
            "src/unrelated.ts(1,1): error TS2304: Cannot find name 'foo'.",
            "src/edited.ts(7,3): error TS2322: Type 'number' is not assignable to type 'string'.",
          ].join("\n"),
          timedOut: false,
          truncated: false,
        };
      }
      if (script.includes("eslint --format json")) {
        return {
          exitCode: 1,
          output: JSON.stringify([
            {
              filePath: `${ROOT}/src/edited.ts`,
              messages: [
                {
                  column: 1,
                  line: 9,
                  message: "Unexpected console statement.",
                  ruleId: "no-console",
                  severity: 1,
                },
              ],
            },
          ]),
          timedOut: false,
          truncated: false,
        };
      }
      return { exitCode: 0, output: "", timedOut: false, truncated: false };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };

  const result = await runPostEditDiagnostics(sandbox, WS, ["src/edited.ts"], {
    timeoutMs: 99_999, // Must be hard-capped to 20_000 ms.
  });

  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.network === false));
  assert.ok(calls.every((call) => call.timeoutMs <= 20_000));
  assert.deepEqual(result.runnersUsed, ["tsc", "eslint"]);
  assert.equal(result.errors.length, 2);
  assert.equal(result.warnings.length, 1);
  // Changed file error MUST appear first!
  assert.equal(result.errors[0]!.file, "src/edited.ts");
  assert.equal(result.errors[1]!.file, "src/unrelated.ts");

  const formatted = formatDiagnosticsForAgent(result);
  assert.match(
    formatted,
    /Post-edit diagnostics: 2 errors, 1 warning \(tsc, eslint\)\./u,
  );
  assert.match(formatted, /- \[error\] src\/edited\.ts:7:3 \(tsc TS2322\):/u);
  assert.match(
    formatted,
    /- \[warning\] src\/edited\.ts:9:1 \(eslint no-console\):/u,
  );
});

test("runPostEditDiagnostics runs python py_compile and skips unavailable pyright cleanly", async () => {
  const calls: string[] = [];
  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_wsId, script): Promise<SandboxResultV1> {
      calls.push(script);
      if (script.includes("py_compile")) {
        return {
          exitCode: 1,
          output: `  File "calc.py", line 2\n    return a +\n              ^\nSyntaxError: invalid syntax\n`,
          timedOut: false,
          truncated: false,
        };
      }
      return {
        exitCode: 0,
        output: "__TEYRIN_DIAG_SKIP__\n",
        timedOut: false,
        truncated: false,
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };

  const result = await runPostEditDiagnostics(sandbox, WS, ["calc.py"]);
  assert.equal(calls.length, 2);
  assert.deepEqual(result.runnersUsed, ["python"]);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0]!.code, "SyntaxError");
  assert.equal(result.errors[0]!.file, "calc.py");
  assert.equal(result.errors[0]!.line, 2);
});

test("formatDiagnosticsForAgent returns empty string when clean and caps output at 25 items", () => {
  const clean: DiagnosticsResultV1 = {
    durationMs: 10,
    errors: [],
    runnersUsed: ["tsc"],
    summary: "No issues found (tsc).",
    timedOut: false,
    warnings: [],
  };
  assert.equal(formatDiagnosticsForAgent(clean), "");

  const manyErrors: DiagnosticItemV1[] = Array.from({ length: 30 }, (_, i) => ({
    code: `TS${1000 + i}`,
    column: 1,
    file: `src/file${i}.ts`,
    line: i + 1,
    message: `Problem ${i}`,
    severity: "error",
    source: "tsc",
  }));
  const noisy: DiagnosticsResultV1 = {
    durationMs: 50,
    errors: manyErrors,
    runnersUsed: ["tsc"],
    summary: "30 errors (tsc).",
    timedOut: false,
    warnings: [],
  };
  const formatted = formatDiagnosticsForAgent(noisy);
  const bulletLines = formatted
    .split("\n")
    .filter((line) => line.startsWith("- ["));
  assert.equal(bulletLines.length, 25);
  assert.match(formatted, /\.\.\. and 5 more issue\(s\) not shown\./u);
});

test("parseEslintJsonOutput parses ESLint v9/v10 JSON reports including fatal errors and warnings", () => {
  const payload = JSON.stringify([
    {
      filePath: `${ROOT}/apps/desktop/src/app.ts`,
      messages: [
        {
          column: 12,
          line: 8,
          message: "'x' is assigned a value but never used.",
          ruleId: "@typescript-eslint/no-unused-vars",
          severity: 2,
        },
        {
          column: 3,
          line: 15,
          message: "Unexpected console statement.",
          ruleId: "no-console",
          severity: 1,
        },
        {
          column: 1,
          fatal: true,
          line: 1,
          message: "Parsing error: Unexpected token",
          ruleId: null,
          severity: 2,
        },
      ],
    },
  ]);

  const items = parseEslintJsonOutput(
    `(node:123) DeprecationWarning\n${payload}\n`,
    ROOT,
  );
  assert.deepEqual(items, [
    {
      code: "@typescript-eslint/no-unused-vars",
      column: 12,
      file: "apps/desktop/src/app.ts",
      line: 8,
      message: "'x' is assigned a value but never used.",
      severity: "error",
      source: "eslint",
    },
    {
      code: "no-console",
      column: 3,
      file: "apps/desktop/src/app.ts",
      line: 15,
      message: "Unexpected console statement.",
      severity: "warning",
      source: "eslint",
    },
    {
      column: 1,
      file: "apps/desktop/src/app.ts",
      line: 1,
      message: "Parsing error: Unexpected token",
      severity: "error",
      source: "eslint",
    },
  ]);
});

test("runPostEditDiagnostics reports warning when ESLint fails with non-JSON output and walks up monorepo tsconfig", async () => {
  const scripts: string[] = [];
  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_wsId, script): Promise<SandboxResultV1> {
      scripts.push(script);
      if (script.includes("--noEmit")) {
        return {
          exitCode: 2,
          output:
            "apps/desktop/src/main/foo.ts(3,1): error TS2304: Cannot find name 'bar'.\n",
          timedOut: false,
          truncated: false,
        };
      }
      return {
        exitCode: 2,
        output:
          "Oops! Something went wrong! ESLint couldn't find a config file.",
        timedOut: false,
        truncated: false,
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };

  const result = await runPostEditDiagnostics(sandbox, WS, [
    "apps/desktop/src/main/foo.ts",
  ]);
  assert.equal(scripts.length, 2);
  // Monorepo tsc script walks up parent dirs to find enclosing tsconfig.json and invokes -p.
  assert.match(scripts[0]!, /"\$dir\/tsconfig\.json"/u);
  assert.match(scripts[0]!, /"\$tsc_bin" -p "\$cfg" --noEmit --pretty false/u);
  // ESLint uses --format json.
  assert.match(scripts[1]!, /eslint --format json/u);

  assert.equal(result.errors.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0]!.source, "eslint");
  assert.match(
    result.warnings[0]!.message,
    /ESLint exited with code 2 without valid JSON output/u,
  );
  assert.doesNotMatch(result.summary, /No issues found/u);
});
