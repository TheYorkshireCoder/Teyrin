import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const EVAL_PACKAGE_NAME = "@teyrin/evals";

const SOURCE_EXTENSIONS = new Set([
  ".cjs",
  ".cts",
  ".js",
  ".json",
  ".jsx",
  ".mjs",
  ".mts",
  ".ts",
  ".tsx",
]);
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "dist",
  "node_modules",
  "release",
  "test-dist",
]);

export function assertProductionDoesNotImportEvals(
  repositoryRoot = repositoryRootForScript(),
) {
  const references = findProductionEvalReferences(repositoryRoot);
  if (references.length > 0) {
    throw new Error(
      "Production packages must not import " +
        EVAL_PACKAGE_NAME +
        " or packages/evals:\n" +
        references.join("\n"),
    );
  }
}

export function findProductionEvalReferences(repositoryRoot) {
  const evalRoot = resolve(repositoryRoot, "packages", "evals");
  const references = [];
  for (const packageRoot of productionPackageRoots(repositoryRoot)) {
    for (const file of walkFiles(packageRoot)) {
      if (!SOURCE_EXTENSIONS.has(extname(file))) continue;
      const text = readFileSync(file, "utf8");
      if (
        text.includes(EVAL_PACKAGE_NAME) ||
        referencesEvalDirectory(text, dirname(file), evalRoot)
      ) {
        references.push(relative(repositoryRoot, file).split(sep).join("/"));
      }
    }
  }
  return references.sort();
}

export function productionPackageRoots(repositoryRoot) {
  return ["apps", "packages"].flatMap((group) => {
    const groupRoot = join(repositoryRoot, group);
    if (!existsSync(groupRoot)) return [];
    return readdirSync(groupRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) => !(group === "packages" && entry.name === "evals"))
      .map((entry) => join(groupRoot, entry.name));
  });
}

function referencesEvalDirectory(text, sourceDirectory, evalRoot) {
  const specifiers = text.matchAll(
    /(?:from\s*|import\s*\(|require\s*\()\s*["'](?<specifier>[^"']+)["']/gu,
  );
  for (const match of specifiers) {
    const specifier = match.groups?.specifier;
    if (!specifier || !specifier.startsWith(".")) continue;
    const resolved = resolve(sourceDirectory, specifier);
    if (resolved === evalRoot || resolved.startsWith(evalRoot + sep)) {
      return true;
    }
  }
  return /(?:^|[/"'])packages[\\/]evals(?:[/"']|$)/u.test(text);
}

function* walkFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) yield* walkFiles(path);
      continue;
    }
    if (entry.isFile() && statSync(path).isFile()) yield path;
  }
}

function repositoryRootForScript() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}
