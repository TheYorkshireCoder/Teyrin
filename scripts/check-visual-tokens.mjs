import { readFile } from "node:fs/promises";
import { glob } from "node:fs/promises";

const allowedVisualSource = "packages/design-system/src/tokens.css";
const bannedVisualLiteral =
  /#(?:[0-9a-f]{3,8})\b|\brgba?\(|\b(?:linear|radial)-gradient\(/i;
const violations = [];

for await (const path of glob("apps/desktop/src/renderer/**/*.{css,tsx,ts}")) {
  const source = await readFile(path, "utf8");
  if (bannedVisualLiteral.test(source)) violations.push(path);
}

const visualSource = await readFile(allowedVisualSource, "utf8");
if (
  !visualSource.includes("--teyrin-focus") ||
  !visualSource.includes(":root") ||
  !visualSource.includes("color-scheme: light") ||
  !visualSource.includes('[data-theme="dark"]')
) {
  violations.push(`${allowedVisualSource} is missing required semantic values`);
}

// A var() whose token was never defined computes to nothing: text turns
// transparent and backgrounds vanish, with no error anywhere.
const declared = new Set();
const used = new Map();
const declare = (source) => {
  for (const [, name] of source.matchAll(/(--[a-z][\w-]*)["'\]]*\s*:/giu)) {
    declared.add(name);
  }
};
declare(visualSource);
const rendererSources = [[allowedVisualSource, visualSource]];
for await (const path of glob("apps/desktop/src/renderer/**/*.{css,tsx,ts}")) {
  const source = await readFile(path, "utf8");
  declare(source);
  rendererSources.push([path, source]);
}
for (const [path, source] of rendererSources) {
  // A name ending in "-" is completed at run time (brand monograms).
  for (const [, name] of source.matchAll(
    /var\(\s*(--[a-z][\w-]*[\w])(?=\s*[,)])/giu,
  )) {
    if (!used.has(name)) used.set(name, path);
  }
}
for (const [name, path] of used) {
  if (!declared.has(name)) violations.push(`${path} uses undefined ${name}`);
}

if (violations.length > 0) {
  throw new Error(
    `Visual literals must be defined only in ${allowedVisualSource}: ${violations.join(", ")}`,
  );
}

console.log("Visual token boundary passed.");
