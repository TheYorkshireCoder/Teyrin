import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { argv, exit } from "node:process";
import { fileURLToPath } from "node:url";

/**
 * Release gate for a built Windows or macOS artifact.
 *
 * Appendix D of the build pack requires the packaged ASAR to be scanned for
 * provider tokens, OAuth secrets, source maps and tests before a build is
 * distributed. Doing that by hand is exactly the kind of check that gets
 * skipped on the build that needed it, so it runs here.
 *
 * Usage: node scripts/check-package-artifact.mjs <path-to-app.asar-or-.app>
 */

export async function resolveAsarTarget(rawTarget) {
  const info = await stat(rawTarget).catch(() => undefined);
  if (info?.isDirectory()) {
    const macAsar = join(rawTarget, "Contents", "Resources", "app.asar");
    const macInfo = await stat(macAsar).catch(() => undefined);
    if (macInfo?.isFile()) {
      return { info: macInfo, target: macAsar };
    }
    const winAsar = join(rawTarget, "resources", "app.asar");
    const winInfo = await stat(winAsar).catch(() => undefined);
    if (winInfo?.isFile()) {
      return { info: winInfo, target: winAsar };
    }
    return { info: undefined, target: macAsar };
  }
  return { info, target: rawTarget };
}

export function listAsarFileEntries(rawBuffer) {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length < 16) {
    throw new Error("Invalid ASAR archive: header is truncated.");
  }
  const headerStringLength = rawBuffer.readUInt32LE(12);
  if (
    !Number.isSafeInteger(headerStringLength) ||
    headerStringLength <= 0 ||
    16 + headerStringLength > rawBuffer.length
  ) {
    throw new Error("Invalid ASAR archive: header length is out of bounds.");
  }
  let parsed;
  try {
    parsed = JSON.parse(
      rawBuffer.subarray(16, 16 + headerStringLength).toString("utf8"),
    );
  } catch {
    throw new Error("Invalid ASAR archive: header JSON could not be parsed.");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !parsed.files ||
    typeof parsed.files !== "object"
  ) {
    throw new Error("Invalid ASAR archive: missing root files directory.");
  }
  const entries = [];
  const walk = (node, prefix) => {
    if (!node || typeof node !== "object") return;
    if (node.files && typeof node.files === "object") {
      for (const [name, child] of Object.entries(node.files)) {
        walk(child, prefix ? `${prefix}/${name}` : name);
      }
      return;
    }
    if (prefix) entries.push(prefix);
  };
  walk(parsed, "");
  return entries;
}

async function main() {
  const rawTarget = argv[2];
  if (!rawTarget) {
    console.error(
      "Usage: check-package-artifact.mjs <path-to-app.asar-or-.app>",
    );
    exit(2);
  }

  /**
   * A ceiling on the shipped archive, as a ratchet rather than a target.
   */
  // Raised from 40 MB for playwright-core (browser control; its trace viewer,
  // recorder and type files are left out), from 48 MB to 50 MB for universal
  // catalogue/autonomous evaluation/onboarding/worktree provisioning, to 52 MB
  // for the combined universal build/release domain package, and to 54 MB for
  // the 0.10.23 general-purpose Word reading/editing/branded creation and SVG
  // diagram upgrade (~32 KB past 52 MB).
  const MAX_ARCHIVE_BYTES = 54 * 1024 * 1024;

  const failures = [];
  const warnings = [];

  const { info, target } = await resolveAsarTarget(rawTarget);
  if (!info?.isFile()) {
    console.error(`No packaged archive at ${target}.`);
    exit(2);
  }
  if (info.size > MAX_ARCHIVE_BYTES) {
    failures.push(
      `Packaged archive is ${Math.round(info.size / 1024 / 1024)} MB, over its ${Math.round(
        MAX_ARCHIVE_BYTES / 1024 / 1024,
      )} MB ceiling. Something new is being shipped; decide whether it should be.`,
    );
  }
  const rawBuffer = await readFile(target);
  const archive = rawBuffer.toString("latin1");

  const CREDENTIAL_PATTERNS = [
    {
      label: "GitHub fine-grained token",
      pattern: /github_pat_[A-Za-z0-9_]{30,}/,
    },
    { label: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
    { label: "OpenAI-style key", pattern: /\bsk-[A-Za-z0-9_-]{24,}/ },
    { label: "OpenRouter key", pattern: /\bsk-or-v1-[A-Za-z0-9]{32,}/ },
    { label: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}/ },
    {
      label: "Private key block",
      pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n[A-Za-z0-9+/=]/,
    },
    { label: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  ];

  for (const { label, pattern } of CREDENTIAL_PATTERNS) {
    const match = pattern.exec(archive);
    if (match) {
      failures.push(
        `${label} present in the packaged archive: ${match[0].slice(0, 12)}…`,
      );
    }
  }

  let asarEntries = [];
  try {
    asarEntries = listAsarFileEntries(rawBuffer);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  const testEntries = asarEntries.filter((entry) =>
    /\.test\.[cm]?js$/u.test(entry),
  );
  if (testEntries.length > 0) {
    failures.push(
      `Compiled tests present: ${testEntries.slice(0, 5).join(", ")}`,
    );
  }

  const mapEntries = asarEntries.filter((entry) => /\.js\.map$/u.test(entry));
  if (mapEntries.length > 0) {
    failures.push(`Source maps present: ${mapEntries.slice(0, 5).join(", ")}`);
  }

  const danglingMaps = (archive.match(/sourceMappingURL/g) ?? []).length;
  if (danglingMaps > 0) {
    warnings.push(
      `${danglingMaps} sourceMappingURL comments reference maps that are not shipped.`,
    );
  }

  for (const warning of warnings) console.warn(`warning: ${warning}`);

  if (failures.length > 0) {
    for (const failure of failures) console.error(`error: ${failure}`);
    console.error(
      `Packaged artifact check failed for ${target}: ${failures.length} problem(s).`,
    );
    exit(1);
  }

  console.log(
    `Packaged artifact check passed for ${target} (${Math.round(info.size / 1024)} KB).`,
  );
}

const isEntryPoint =
  argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  await main();
}
