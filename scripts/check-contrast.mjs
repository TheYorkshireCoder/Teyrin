import { readFile } from "node:fs/promises";

const stylesheet = await readFile(
  "packages/design-system/src/tokens.css",
  "utf8",
);
const darkThemeStart = stylesheet.indexOf('[data-theme="dark"]');
if (darkThemeStart < 0) throw new Error("Missing dark theme token block.");
const themeBlocks = [
  {
    name: "light",
    source: stylesheet.slice(0, darkThemeStart),
  },
  {
    name: "dark",
    source: stylesheet.slice(darkThemeStart),
  },
];

function colour(name, source) {
  const match = source.match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, "i"));
  if (!match) throw new Error(`Missing ${name}.`);
  return match[1];
}

function luminance(hex) {
  const channels = hex
    .slice(1)
    .match(/.{2}/g)
    .map((part) => Number.parseInt(part, 16) / 255);
  const linear = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function ratio(first, second) {
  const [lighter, darker] = [luminance(first), luminance(second)].sort(
    (a, b) => b - a,
  );
  return (lighter + 0.05) / (darker + 0.05);
}

for (const theme of themeBlocks) {
  const canvas = colour("--teyrin-canvas", theme.source);
  const surface = colour("--teyrin-surface", theme.source);
  const ink = colour("--teyrin-ink", theme.source);
  const muted = colour("--teyrin-muted", theme.source);
  for (const [label, value, minimum] of [
    ["primary on canvas", ratio(ink, canvas), 4.5],
    ["primary on surface", ratio(ink, surface), 4.5],
    ["muted on canvas", ratio(muted, canvas), 4.5],
    ["muted on surface", ratio(muted, surface), 4.5],
  ]) {
    if (value < minimum) {
      throw new Error(
        `${theme.name} ${label} contrast ${value.toFixed(2)} is below AA ${minimum}.`,
      );
    }
  }
}

console.log("Colour contrast boundary passed.");
