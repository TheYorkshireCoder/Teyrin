import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const desktopRoot = ((): string => {
  const cwd = process.cwd();
  return /[\\/]apps[\\/]desktop$/u.test(cwd)
    ? cwd
    : join(cwd, "apps", "desktop");
})();

// `sanitiseMathMarkup` needs a DOM and the renderer module is TSX, so this
// suite pins the guarantees at source level: KaTeX keeps `trust: false` and
// refuses to throw, every raw-HTML insert goes through the sanitiser, and both
// Microsoft flows keep sharing one authorisation tail.
test("KaTeX rendering stays untrusted and never throws", async () => {
  const source = await readFile(
    join(desktopRoot, "src/renderer/markdown/math-render.tsx"),
    "utf8",
  );
  assert.match(source, /trust:\s*false/, "trust: false must stay pinned");
  assert.match(source, /throwOnError:\s*false/);
});

test("every raw-HTML insert in the math renderer is sanitised", async () => {
  const source = await readFile(
    join(desktopRoot, "src/renderer/markdown/math-render.tsx"),
    "utf8",
  );
  // Every `dangerouslySetInnerHTML` must be fed by the sanitised variable, and
  // that variable must come from the sanitiser wrapping KaTeX output.
  assert.match(source, /sanitiseMathMarkup\(renderLatexMath\(/);
  const inserts =
    source.match(/dangerouslySetInnerHTML=\{\{\s*__html:\s*\w+/g) ?? [];
  assert.ok(inserts.length > 0, "expected the math renderer to use raw HTML");
  for (const insert of inserts) {
    assert.match(
      insert,
      /__html:\s*renderedMarkup\b/,
      `unsanitised raw HTML insert: ${insert}`,
    );
  }
});

test("both Microsoft sign-in flows share one authorisation tail", async () => {
  const source = await readFile(
    join(desktopRoot, "src/main/microsoft-runtime.ts"),
    "utf8",
  );
  // F13: the wrong-state callback bug must never come back through a copy of
  // the flow that skips the shared state handling.
  assert.equal(
    source.match(/async #startAuthorisationFlow\(/g)?.length ?? 0,
    1,
    "the shared Microsoft authorisation tail must be defined exactly once",
  );
  assert.equal(
    source.match(/this\.#startAuthorisationFlow\(/g)?.length ?? 0,
    2,
    "connect and enable_sharepoint must both call it",
  );
});
