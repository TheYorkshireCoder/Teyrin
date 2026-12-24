import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function listWorkspacePackagePaths(repoRoot) {
  const paths = [join(repoRoot, "package.json")];
  for (const dirName of ["apps", "packages", "services"]) {
    const groupDir = join(repoRoot, dirName);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(groupDir, entry.name, "package.json");
      if (existsSync(manifestPath)) {
        paths.push(manifestPath);
      }
    }
  }
  return paths.sort();
}

export function collectWorkspaceDependencies(repoRoot = REPO_ROOT) {
  const runtime = new Map();
  const dev = new Map();

  for (const manifestPath of listWorkspacePackagePaths(repoRoot)) {
    const pkg = readJsonIfExists(manifestPath);
    if (!pkg || typeof pkg !== "object") continue;
    const owner = String(pkg.name ?? manifestPath);

    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      if (name.startsWith("@teyrin/")) continue;
      const existing = runtime.get(name) ?? {
        name,
        versions: new Set(),
        workspaces: new Set(),
      };
      existing.versions.add(String(version));
      existing.workspaces.add(owner);
      runtime.set(name, existing);
    }

    for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
      if (name.startsWith("@teyrin/")) continue;
      const existing = dev.get(name) ?? {
        name,
        versions: new Set(),
        workspaces: new Set(),
      };
      existing.versions.add(String(version));
      existing.workspaces.add(owner);
      dev.set(name, existing);
    }
  }

  const normalize = (map) =>
    [...map.values()]
      .map((entry) => ({
        name: entry.name,
        versions: [...entry.versions].sort(),
        workspaces: [...entry.workspaces].sort(),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

  return {
    devDependencies: normalize(dev),
    runtimeDependencies: normalize(runtime),
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isMentioned(docText, packageName) {
  const pattern = new RegExp(
    `(?:^|[\\s\`|(/])${escapeRegExp(packageName)}(?:$|[\\s\`|),/:@])`,
    "i",
  );
  return pattern.test(docText);
}

export function auditThirdPartyNotices({
  repoRoot = REPO_ROOT,
  noticesText,
  ledgerText,
  dependencies,
} = {}) {
  const deps = dependencies ?? collectWorkspaceDependencies(repoRoot);
  const notices =
    noticesText ??
    readFileSync(join(repoRoot, "THIRD_PARTY_NOTICES.md"), "utf8");
  const ledger =
    ledgerText ??
    readFileSync(join(repoRoot, "docs", "licence-ledger.md"), "utf8");

  const missingInNotices = [];
  const missingInLedger = [];
  for (const dep of deps.runtimeDependencies) {
    if (!isMentioned(notices, dep.name)) {
      missingInNotices.push(dep.name);
    }
    if (!isMentioned(ledger, dep.name)) {
      missingInLedger.push(dep.name);
    }
  }

  const devMissingInNotices = deps.devDependencies
    .filter((dep) => !isMentioned(notices, dep.name))
    .map((dep) => dep.name);

  return {
    ok: missingInNotices.length === 0,
    runtimeDependencyCount: deps.runtimeDependencies.length,
    devDependencyCount: deps.devDependencies.length,
    missingInNotices,
    missingInLedger,
    devMissingInNotices,
    runtimeDependencies: deps.runtimeDependencies,
  };
}

const isDirectExecution =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const report = auditThirdPartyNotices({ repoRoot: REPO_ROOT });
  const summary = {
    ok: report.ok,
    runtimeDependencyCount: report.runtimeDependencyCount,
    devDependencyCount: report.devDependencyCount,
    missingInNotices: report.missingInNotices,
    missingInLedger: report.missingInLedger,
    devMissingInNoticesCount: report.devMissingInNotices.length,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (checkOnly && !report.ok) {
    process.exit(1);
  }
}
