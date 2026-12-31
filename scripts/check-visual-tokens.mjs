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

// The phones keep their own copy of the desktop's light colours. They once
// stayed cream for weeks after the desktop had gone white.
const lightBlock = visualSource.slice(
  visualSource.indexOf("color-scheme: light"),
  visualSource.indexOf('[data-theme="dark"]'),
);
const phoneColours = [
  ["canvas", "TeyrinCanvasLight", "canvas"],
  ["sidebar", "TeyrinSidebarLight", "sidebar"],
  ["surface", "TeyrinSurfaceLight", "surface"],
  ["surface-sunken", "TeyrinSurfaceSunkenLight", "sunken"],
  ["ink", "TeyrinInkLight", "ink"],
  ["muted", "TeyrinMutedLight", "muted"],
  ["border", "TeyrinBorderLight", "line"],
  ["accent", "TeyrinPrimaryLight"],
  ["accent-soft", "TeyrinPrimaryContainerLight"],
  ["thinking-bg", "TeyrinThinkingBgLight"],
  ["code-bg", "TeyrinCodeBgLight", "codeBackground"],
  ["success", "TeyrinSuccessLight", "success"],
  ["success-soft", "TeyrinSuccessContainerLight", "successPaper"],
  ["warning", "TeyrinWarningLight", "warning"],
  ["warning-soft", "TeyrinWarningContainerLight", "warningPaper"],
  ["danger", "TeyrinErrorLight", "danger"],
  ["danger-soft", "TeyrinErrorContainerLight", "dangerPaper"],
];
const androidColours = await readFile(
  "apps/android/app/src/main/kotlin/com/teyrin/companion/ui/theme/Color.kt",
  "utf8",
);
const iphoneColours = await readFile("apps/ios/Teyrin/Theme.swift", "utf8");
for (const [token, android, iphone] of phoneColours) {
  const hex = new RegExp(`--teyrin-${token}: #([0-9a-f]{6});`, "i")
    .exec(lightBlock)?.[1]
    ?.toUpperCase();
  if (!hex) {
    violations.push(`the desktop has no light --teyrin-${token}`);
    continue;
  }
  if (!androidColours.includes(`val ${android} = Color(0xFF${hex})`)) {
    violations.push(`Android's ${android} is not the desktop's #${hex}`);
  }
  if (iphone && !iphoneColours.includes(`${iphone} = Color(light: 0x${hex},`)) {
    violations.push(`the iPhone's ${iphone} is not the desktop's #${hex}`);
  }
}

if (violations.length > 0) {
  throw new Error(
    `Visual values must come from ${allowedVisualSource}: ${violations.join(", ")}`,
  );
}

console.log("Visual token boundary passed.");
