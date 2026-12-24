/* global Buffer */
/*
 * Non-production acceptance for universal build and release management.
 *
 * Runs entirely on this computer with the owner's existing project folder and
 * the real desktop main modules. It:
 *
 *   1. opens this repository as a host-execution code workspace;
 *   2. discovers it and saves a release profile whose build step is the
 *      project's own unsigned macOS packaging command;
 *   3. builds a real DMG (signing is explicitly disabled for this check);
 *   4. stores the artifact with a SHA-256 checksum and a verified release run;
 *   5. prepares (but never uploads) the owner approval;
 *   6. downloads the stored bytes and re-computes the checksum independently.
 *
 * It sends nothing to a store, signs nothing and spends nothing.
 *
 * Usage (from apps/desktop, after `pnpm run build:main`):
 *   node scripts/accept-build-release.mjs
 */
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(desktopRoot, "..", "..");

const { CodeWorkspaces } = require("../dist/main/code-workspaces.js");
const { HostGit } = require("../dist/main/host-git.js");
const {
  BuildReleaseService,
} = require("../dist/main/build-release-runtime.js");
const { ReleaseCredentials } = require("../dist/main/release-credentials.js");

const sandbox = {
  importFolder: async () => {
    throw new Error("This acceptance only uses host execution.");
  },
  removeWorkspace: async () => undefined,
  run: async () => {
    throw new Error("This acceptance only uses host execution.");
  },
  workspacePath: (id) => join(tmpdir(), id),
};

let savedWorkspaces = [];
const store = {
  load: () => savedWorkspaces,
  save: (next) => {
    savedWorkspaces = next;
  },
};

const workspaces = new CodeWorkspaces(sandbox, store, new HostGit());
const workspace = await workspaces.openFolder(repositoryRoot, {
  mode: "direct",
  projectId: "project_teyrin_acceptance",
});
workspaces.setExecutionTarget(workspace.id, "host");

const runId = new Date().toISOString().replace(/[:.]/gu, "-");
const userData = join(tmpdir(), "teyrin-build-release-acceptance", runId);
mkdirSync(userData, { recursive: true });

const credentials = new ReleaseCredentials({
  directory: join(userData, "credentials"),
  encryption: {
    available: () => true,
    decrypt: (value) => value.toString("utf8"),
    encrypt: (value) => Buffer.from(value, "utf8"),
  },
});

const service = new BuildReleaseService({
  credentials,
  rootDirectory: userData,
  workspaces,
});

const discovery = service.discover(workspace.id);
console.log(
  `Discovered ${discovery.projectName}: ${discovery.toolchain.framework}, ${discovery.toolchain.targetPlatforms.join(", ") || "no platforms"}`,
);

const created = service.createProfile({
  projectId: "project_teyrin_acceptance",
  projectName: "Teyrin",
  workspaceId: workspace.id,
});
const profile = {
  ...created,
  buildProfiles: [
    {
      artifactPatterns: [
        "apps/desktop/release/**/*.dmg",
        "apps/desktop/release/**/*.zip",
      ],
      environment: "local",
      estimatedCostUsdCents: 0,
      id: "macos-acceptance",
      kind: "preview",
      label: "macOS unsigned acceptance build",
      platform: "macos",
      steps: [
        "CSC_IDENTITY_AUTO_DISCOVERY=false corepack pnpm --filter @teyrin/desktop run pack:mac",
      ],
      timeoutMs: 30 * 60_000,
    },
  ],
  destinations: [
    {
      displayName: "Local verification only",
      id: "local-verification",
      kind: "custom",
      platform: "macos",
    },
  ],
  platforms: ["macos"],
  revision: created.revision + 1,
  updatedAt: new Date().toISOString(),
};
service.saveProfile(profile);

const result = await service.startBuild({
  destinationId: "local-verification",
  profileId: profile.profileId,
  request: { kind: "preview", platform: "macos" },
  workspaceId: workspace.id,
});
if (result.status !== "succeeded") {
  console.error(result.detail);
  process.exit(1);
}
if (result.artifacts.length === 0) {
  console.error("The build succeeded but produced no artifact.");
  process.exit(1);
}

const artifact = result.artifacts[0].artifact;
const download = service.downloadArtifact(artifact.artifactId);
if (!download) {
  console.error("The stored artifact could not be downloaded.");
  process.exit(1);
}
const hash = createHash("sha256");
await new Promise((resolveStream, rejectStream) => {
  const stream = createReadStream(download.path);
  stream.on("data", (chunk) => hash.update(chunk));
  stream.on("error", rejectStream);
  stream.on("end", resolveStream);
});
const actualSha256 = hash.digest("hex");
const sizeOnDisk = statSync(download.path).size;
if (actualSha256 !== artifact.sha256) {
  console.error(
    `Checksum mismatch: stored ${artifact.sha256}, downloaded ${actualSha256}`,
  );
  process.exit(1);
}
if (sizeOnDisk !== artifact.sizeBytes) {
  console.error(
    `Size mismatch: stored ${artifact.sizeBytes}, disk ${sizeOnDisk}`,
  );
  process.exit(1);
}

const approval = await service.prepareApproval(result.run.runId);
service.cancelRelease(result.run.runId);

const head = await workspaces.run(
  workspace.id,
  "git rev-parse HEAD",
  20_000,
  {},
);

console.log(
  JSON.stringify(
    {
      approvalFields: approval.fields,
      artifact: {
        artifactId: artifact.artifactId,
        fileName: artifact.fileName,
        platform: artifact.platform,
        sha256: artifact.sha256,
        signingStatus: artifact.signingStatus,
        sizeBytes: artifact.sizeBytes,
        version: artifact.version,
      },
      buildId: result.buildId,
      commitMatchesHead: head.output.trim() === result.commitSha,
      commitSha: result.commitSha,
      downloadedSha256: actualSha256,
      profileId: profile.profileId,
      runStageBeforeCancel: "awaiting_owner_approval",
      status: result.status,
      userData,
    },
    null,
    2,
  ),
);
