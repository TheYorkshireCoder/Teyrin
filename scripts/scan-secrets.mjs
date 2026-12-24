import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = join(fileURLToPath(new URL("..", import.meta.url)));
const scanRoots = [
  ".github",
  "apps",
  "infra",
  "packages",
  "scripts",
  "services",
];
const ignoredDirectories = new Set([
  ".build",
  ".gradle",
  "build",
  "dist",
  "node_modules",
  "test-dist",
]);
const secretPatterns = [
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/u,
  /(?:api|secret|token|password)[a-z0-9_]*\s*[:=]\s*["'][^"'\r\n]{16,}["']/iu,
  /(?:sk|rk|ghp|github_pat)_[A-Za-z0-9_-]{20,}/u,
];
const findings = [];

async function scanDirectory(relativeDirectory) {
  const directory = join(repositoryRoot, relativeDirectory);
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of entries) {
    const relativePath = join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      if (!isIgnoredDirectory(entry.name)) await scanDirectory(relativePath);
      continue;
    }
    const contents = await readFile(
      join(repositoryRoot, relativePath),
      "utf8",
    ).catch(() => "");
    const lineNumber = contents
      .split(/\r?\n/u)
      .findIndex((line) =>
        secretPatterns.some((pattern) => pattern.test(line)),
      );
    if (lineNumber >= 0) findings.push(`${relativePath}:${lineNumber + 1}`);
  }
}

function isIgnoredDirectory(name) {
  return ignoredDirectories.has(name) || /^release(?:-.+)?$/u.test(name);
}

await Promise.all(scanRoots.map(scanDirectory));
if (findings.length > 0) {
  console.error(
    "Possible secrets found (values are intentionally not printed):",
  );
  console.error(findings.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Secret scan passed.");
}
