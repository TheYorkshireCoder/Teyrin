import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  findSymbolDefinition,
  semanticSearchWorkspace,
} from "../src/main/code-repo-map.js";

function createWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "teyrin-semantic-code-"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(join(root, "node_modules"), { recursive: true });
  writeFileSync(
    join(root, "src", "billing.ts"),
    [
      "export function calculateInvoiceTotal(subtotal: number, taxRate: number) {",
      "  const tax = subtotal * taxRate;",
      "  return subtotal + tax;",
      "}",
      "",
      "export function formatCurrency(value: number) {",
      "  return `£${value.toFixed(2)}`;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(root, "src", "auth.ts"),
    [
      "export async function hashPassword(password: string) {",
      "  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));",
      "}",
      "",
      "export function verifyPassword(hash: string, password: string) {",
      "  return hash.length > 0 && password.length > 0;",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(root, "src", "ui.ts"),
    [
      "export function renderButton(label: string) {",
      "  return `<button>${label}</button>`;",
      "}",
      "",
      "export function renderTable(rows: readonly string[]) {",
      "  return rows.map((row) => `<tr><td>${row}</td></tr>`).join('');",
      "}",
    ].join("\n"),
    "utf8",
  );
  // Build output and dependencies must never be indexed.
  writeFileSync(
    join(root, "dist", "billing.js"),
    "function calculateInvoiceTotal() { return 'invoice tax total'; }\n",
    "utf8",
  );
  writeFileSync(
    join(root, "node_modules", "billing.ts"),
    "export function calculateInvoiceTotal() { return 'invoice tax total'; }\n",
    "utf8",
  );
  return root;
}

test("semantic code search ranks the block that implements the queried behaviour", async () => {
  const root = createWorkspace();
  try {
    const result = await semanticSearchWorkspace(
      root,
      "calculate the invoice total including tax",
    );
    assert.ok(result.matches.length > 0, "expected at least one match");
    assert.equal(result.matches[0]?.path, "src/billing.ts");
    assert.match(result.matches[0]?.snippet ?? "", /calculateInvoiceTotal/u);
    assert.ok(
      result.matches[0]?.symbols.includes("calculateInvoiceTotal"),
      "expected the symbol name to be attached to the match",
    );
    assert.ok(
      result.matches.every(
        (match) =>
          !match.path.startsWith("dist/") &&
          !match.path.startsWith("node_modules/"),
      ),
      "ignored build and dependency folders must not be searched",
    );
    assert.equal(result.truncated, false);
    assert.ok(result.scannedFiles >= 3);
    assert.ok(result.scannedChunks >= 3);
    assert.ok(result.durationMs >= 0);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("semantic code search supports subpaths, repeated queries and bounded output", async () => {
  const root = createWorkspace();
  try {
    const scoped = await semanticSearchWorkspace(root, "password hashing", {
      subpath: "src",
    });
    assert.ok(scoped.matches.length > 0);
    assert.equal(scoped.matches[0]?.path, "src/auth.ts");

    const first = await semanticSearchWorkspace(root, "button rendering");
    const second = await semanticSearchWorkspace(root, "button rendering");
    assert.deepEqual(
      second.matches.map((match) => [match.path, match.startLine]),
      first.matches.map((match) => [match.path, match.startLine]),
      "the cached index must return a stable order",
    );

    const bounded = await semanticSearchWorkspace(root, "invoice", {
      maxChunks: 1,
      maxResults: 1,
    });
    assert.equal(bounded.matches.length <= 1, true);
    assert.equal(bounded.truncated, true);

    writeFileSync(
      join(root, "src", "ui.ts"),
      [
        "export function renderButton(label: string) {",
        "  return `<button>${label}</button>`;",
        "}",
        "",
        "export function renderToastNotification(message: string) {",
        "  return `<toast>${message}</toast>`;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const refreshed = await semanticSearchWorkspace(root, "toast notification");
    assert.ok(
      refreshed.matches.some(
        (match) =>
          match.path === "src/ui.ts" &&
          /renderToastNotification/u.test(match.snippet),
      ),
      "changing a file must invalidate its cached semantic chunks",
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("semantic code search rejects unsafe queries and subpaths", async () => {
  const root = createWorkspace();
  try {
    await assert.rejects(
      () => semanticSearchWorkspace(root, "a"),
      /between 2 and 500 characters/u,
    );
    await assert.rejects(
      () => semanticSearchWorkspace(root, "invoice", { subpath: "../" }),
      /escapes the workspace root|disallowed traversal|excluded directory/u,
    );
    await assert.rejects(
      () => semanticSearchWorkspace(root, "invoice", { subpath: "dist" }),
      /excluded directory/u,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("semantic cross-file definition navigation follows imports and re-exports", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-definition-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "math.ts"),
      [
        "export function add(left: number, right: number) {",
        "  return left + right;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(root, "src", "use.ts"),
      ['import { add } from "./math";', "const result = add(1, 2);", ""].join(
        "\n",
      ),
      "utf8",
    );
    writeFileSync(
      join(root, "src", "reexport.ts"),
      ['export { add } from "./math";', ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(root, "src", "reexport_use.ts"),
      [
        'import { add } from "./reexport";',
        "const result = add(3, 4);",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(root, "helper.py"),
      ["def multiply(left, right):", "    return left * right", ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(root, "py_use.py"),
      ["from helper import multiply", "value = multiply(2, 3)", ""].join("\n"),
      "utf8",
    );

    const imported = await findSymbolDefinition(root, {
      path: "src/use.ts",
      line: 2,
      column: 16,
    });
    assert.equal(imported.resolvedFrom?.symbol, "add");
    assert.equal(imported.matches[0]?.path, "src/math.ts");
    assert.equal(imported.matches[0]?.line, 1);
    assert.match(imported.matches[0]?.signature ?? "", /add/u);

    const sameFile = await findSymbolDefinition(root, {
      path: "src/math.ts",
      line: 1,
      column: 17,
    });
    assert.equal(sameFile.matches[0]?.path, "src/math.ts");

    const reexported = await findSymbolDefinition(root, {
      path: "src/reexport_use.ts",
      line: 2,
      column: 16,
    });
    assert.equal(reexported.matches[0]?.path, "src/math.ts");

    const python = await findSymbolDefinition(root, {
      path: "py_use.py",
      line: 1,
      column: 21,
    });
    assert.equal(python.resolvedFrom?.symbol, "multiply");
    assert.equal(python.matches[0]?.path, "helper.py");

    const byName = await findSymbolDefinition(root, { symbol: "add" });
    assert.ok(byName.matches.some((match) => match.path === "src/math.ts"));

    const missing = await findSymbolDefinition(root, { symbol: "absent" });
    assert.equal(missing.matches.length, 0);
    assert.match(missing.reason ?? "", /No definition found/u);

    await assert.rejects(
      () => findSymbolDefinition(root, { path: "../outside.ts", line: 1 }),
      /invalid/u,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("definition navigation handles tsconfig aliases, duplicate names, cycles, Windows paths, package boundaries and symlinks", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-definition-advanced-"));
  try {
    mkdirSync(join(root, "src", "lib"), { recursive: true });
    mkdirSync(join(root, "node_modules", "some-package"), { recursive: true });
    writeFileSync(
      join(root, "tsconfig.json"),
      [
        "{",
        "  // Comments and trailing commas are common in tsconfig files.",
        '  "compilerOptions": {',
        '    "baseUrl": ".",',
        '    "paths": {',
        '      "@lib/*": ["src/lib/*"],',
        "    },",
        "  },",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(root, "src", "lib", "math.ts"),
      "export function add(left: number, right: number) {\n  return left + right;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(root, "src", "use-alias.ts"),
      'import { add } from "@lib/math";\nconst value = add(1, 2);\n',
      "utf8",
    );
    writeFileSync(
      join(root, "src", "dup-a.ts"),
      "export function duplicateName() {\n  return 'a';\n}\n",
      "utf8",
    );
    writeFileSync(
      join(root, "src", "dup-b.ts"),
      "export function duplicateName() {\n  return 'b';\n}\n",
      "utf8",
    );
    writeFileSync(
      join(root, "src", "use-dup.ts"),
      'import { duplicateName } from "./dup-b";\nconst value = duplicateName();\n',
      "utf8",
    );
    writeFileSync(
      join(root, "src", "cycle-a.ts"),
      'export { cycle } from "./cycle-b";\n',
      "utf8",
    );
    writeFileSync(
      join(root, "src", "cycle-b.ts"),
      'export { cycle } from "./cycle-a";\n',
      "utf8",
    );
    writeFileSync(
      join(root, "src", "use-cycle.ts"),
      'import { cycle } from "./cycle-a";\nconst value = cycle;\n',
      "utf8",
    );
    writeFileSync(
      join(root, "src", "use-package.ts"),
      'import { packageValue } from "some-package";\nconst value = packageValue;\n',
      "utf8",
    );
    writeFileSync(
      join(root, "node_modules", "some-package", "index.ts"),
      "export function packageValue() {\n  return 'from node_modules';\n}\n",
      "utf8",
    );

    const alias = await findSymbolDefinition(root, {
      column: 16,
      line: 2,
      path: "src/use-alias.ts",
    });
    assert.equal(alias.matches[0]?.path, "src/lib/math.ts");

    const windowsPath = await findSymbolDefinition(root, {
      column: 16,
      line: 2,
      path: "src\\use-alias.ts",
    });
    assert.equal(windowsPath.matches[0]?.path, "src/lib/math.ts");

    const duplicate = await findSymbolDefinition(root, {
      column: 16,
      line: 2,
      path: "src/use-dup.ts",
    });
    assert.equal(duplicate.matches[0]?.path, "src/dup-b.ts");

    const cyclic = await findSymbolDefinition(root, {
      column: 17,
      line: 2,
      path: "src/use-cycle.ts",
    });
    assert.equal(cyclic.matches.length, 0);
    assert.match(cyclic.reason ?? "", /No definition found/u);

    const packageImport = await findSymbolDefinition(root, {
      column: 16,
      line: 2,
      path: "src/use-package.ts",
    });
    assert.ok(
      packageImport.matches.every(
        (match) => !match.path.startsWith("node_modules/"),
      ),
      "package imports must never resolve into node_modules",
    );

    const outside = mkdtempSync(join(tmpdir(), "teyrin-outside-"));
    try {
      writeFileSync(
        join(outside, "leaked.ts"),
        "export function leaked() {\n  return true;\n}\n",
        "utf8",
      );
      const escapedPath =
        process.platform === "win32" ? "src/linked/leaked.ts" : "src/link.ts";
      if (process.platform === "win32") {
        symlinkSync(outside, join(root, "src", "linked"), "junction");
      } else {
        symlinkSync(join(outside, "leaked.ts"), join(root, "src", "link.ts"));
      }
      await assert.rejects(
        () =>
          findSymbolDefinition(root, {
            line: 1,
            path: escapedPath,
          }),
        /unavailable/u,
      );
    } finally {
      rmSync(outside, { force: true, recursive: true });
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
