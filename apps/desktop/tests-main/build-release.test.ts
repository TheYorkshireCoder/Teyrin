import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  CodeWorkspaceV1,
  CodeWorkspaces,
} from "../src/main/code-workspaces.js";
import { BuildReleaseService } from "../src/main/build-release-runtime.js";
import { buildReleaseTools } from "../src/main/build-release-tools.js";
import { saveReleaseCredentialFromPicker } from "../src/main/main-ipc-build-release.js";
import { ReleaseCredentials } from "../src/main/release-credentials.js";

const COMMIT = "a".repeat(40);

function fixture() {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-build-release-"));
  const project = mkdtempSync(join(tmpdir(), "teyrin-project-"));
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      name: "fieldradar",
      version: "2.4.0",
      dependencies: { expo: "54.0.0" },
      scripts: { build: "expo export" },
    }),
  );
  writeFileSync(
    join(project, "app.json"),
    JSON.stringify({
      expo: {
        android: { package: "com.fieldradar.app" },
        name: "FieldRadar",
        ios: { bundleIdentifier: "com.fieldradar.app" },
        version: "2.4.0",
      },
    }),
  );
  writeFileSync(join(project, "eas.json"), "{}");
  const workspace = {
    baseCommit: COMMIT,
    checkpoints: [],
    createdAt: "2026-12-06T10:00:00.000Z",
    execution: "host",
    id: "ws_1",
    mode: "direct",
    name: "FieldRadar",
    projectId: "project_1",
    source: { hostPath: project, kind: "folder", label: "FieldRadar" },
  } as unknown as CodeWorkspaceV1;
  const commands: string[] = [];
  const workspaces = {
    get: (id: string) => {
      if (id !== "ws_1") throw new Error("unknown workspace");
      return workspace;
    },
    list: () => [workspace],
    run: async (
      _id: string,
      command: string,
    ): Promise<{
      exitCode: number;
      output: string;
      timedOut: boolean;
      truncated: boolean;
    }> => {
      commands.push(command);
      if (command.includes("git rev-parse HEAD")) {
        return {
          exitCode: 0,
          output: `${COMMIT}\n`,
          timedOut: false,
          truncated: false,
        };
      }
      if (command.includes("git rev-list --count HEAD")) {
        return {
          exitCode: 0,
          output: "42\n",
          timedOut: false,
          truncated: false,
        };
      }
      if (
        command.includes("npm run build") ||
        command.includes("expo export")
      ) {
        const output = join(
          project,
          "android",
          "app",
          "build",
          "outputs",
          "apk",
          "release",
        );
        mkdirSync(output, { recursive: true });
        writeFileSync(
          join(output, "app-release.apk"),
          "PK\u0003\u0004 META-INF/CERT.RSA build bytes",
        );
        return {
          exitCode: 0,
          output: "built",
          timedOut: false,
          truncated: false,
        };
      }
      return { exitCode: 0, output: "", timedOut: false, truncated: false };
    },
  } as unknown as CodeWorkspaces;
  const encryption = {
    available: () => true,
    decrypt: (encrypted: Buffer) => encrypted.toString("utf8"),
    encrypt: (plaintext: string) => Buffer.from(plaintext, "utf8"),
  };
  const credentials = new ReleaseCredentials({
    directory: join(userData, "credentials"),
    encryption,
    now: () => new Date("2026-12-06T10:00:00.000Z"),
  });
  const service = new BuildReleaseService({
    credentials,
    now: () => Date.parse("2026-12-06T10:00:00.000Z"),
    rootDirectory: userData,
    workspaces,
  });
  return { commands, project, service, userData, workspace };
}

function cleanup(...directories: string[]) {
  for (const directory of directories) {
    rmSync(directory, { force: true, recursive: true });
  }
}

test("discovers a project folder without running anything", () => {
  const { commands, project, service, userData } = fixture();
  try {
    const discovery = service.discover("ws_1");
    assert.equal(discovery.toolchain.framework, "expo");
    assert.equal(discovery.projectName, "fieldradar");
    assert.deepEqual([...discovery.toolchain.targetPlatforms].sort(), [
      "android",
      "ios",
    ]);
    assert.equal(
      discovery.toolchain.storeIdentifiers.androidApplicationId,
      "com.fieldradar.app",
    );
    assert.deepEqual(commands, []);
  } finally {
    cleanup(project, userData);
  }
});

test("a build only succeeds with a checksummed artifact and records the commit", async () => {
  const { commands, project, service, userData } = fixture();
  try {
    const profile = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    const progress: { type: string; status?: string }[] = [];
    const result = await service.startBuild(
      {
        destinationId: "google-play",
        profileId: profile.profileId,
        request: { kind: "preview", platform: "android" },
        workspaceId: "ws_1",
      },
      {
        onProgress: (event) =>
          progress.push({
            type: event.type,
            ...("status" in event ? { status: event.status } : {}),
          }),
      },
    );
    assert.equal(result.status, "succeeded", result.detail);
    assert.equal(progress[0]?.type, "build.started");
    assert.ok(
      progress.some(
        (event) => event.type === "build.step" && event.status === "running",
      ),
    );
    assert.ok(
      progress.some(
        (event) => event.type === "build.step" && event.status === "passed",
      ),
    );
    assert.ok(progress.some((event) => event.type === "build.artifact"));
    assert.equal(progress.at(-1)?.type, "build.finished");
    assert.equal(result.commitSha, COMMIT);
    assert.equal(result.buildNumber, "42");
    assert.equal(result.artifacts.length, 1);
    const artifact = result.artifacts[0]!.artifact;
    assert.equal(artifact.platform, "android");
    assert.equal(artifact.signingStatus, "unknown");
    assert.equal(artifact.sha256?.length, 64);
    assert.equal(result.run?.stage, "verified");
    assert.ok(commands.some((command) => command.includes("npm run build")));
    const download = service.downloadArtifact(artifact.artifactId);
    assert.equal(download?.sha256, artifact.sha256);
    assert.equal(service.credentialsStatus().googlePlay.configured, false);
  } finally {
    cleanup(project, userData);
  }
});

test("an uncommitted worktree is refused so the recorded commit is exact", async () => {
  const { project, service, userData, workspace } = fixture();
  try {
    const dirtyWorkspaces = {
      get: () => workspace,
      list: () => [workspace],
      run: async (_id: string, command: string) => {
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return {
            exitCode: 0,
            output: " M src/main/changed.ts\n",
            timedOut: false,
            truncated: false,
          };
        }
        return { exitCode: 0, output: "", timedOut: false, truncated: false };
      },
    } as unknown as CodeWorkspaces;
    const dirty = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: {
          available: () => true,
          decrypt: (value: Buffer) => value.toString("utf8"),
          encrypt: (value: string) => Buffer.from(value),
        },
      }),
      now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      rootDirectory: userData,
      workspaces: dirtyWorkspaces,
    });
    const profile = dirty.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    await assert.rejects(
      dirty.startBuild({
        profileId: profile.profileId,
        request: { kind: "preview", platform: "android" },
        workspaceId: "ws_1",
      }),
      /uncommitted changes/iu,
    );
    void service;
  } finally {
    cleanup(project, userData);
  }
});

test("a failed build command produces no artifact and no release", async () => {
  const { project, service, userData } = fixture();
  try {
    const profile = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    const windowsWorkspaces = {
      get: () => ({
        execution: "host",
        id: "ws_1",
        mode: "direct",
        name: "FieldRadar",
        projectId: "project_1",
        source: { hostPath: project, kind: "folder", label: "FieldRadar" },
      }),
      list: () => [],
      run: async (_id: string, command: string) => {
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return {
            exitCode: 0,
            output: "",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git rev-list --count HEAD")) {
          return {
            exitCode: 0,
            output: "42",
            timedOut: false,
            truncated: false,
          };
        }
        return {
          exitCode: 1,
          output: "expo: command failed",
          timedOut: false,
          truncated: false,
        };
      },
    } as unknown as CodeWorkspaces;
    const failing = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: {
          available: () => true,
          decrypt: (value: Buffer) => value.toString("utf8"),
          encrypt: (value: string) => Buffer.from(value),
        },
      }),
      now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      rootDirectory: userData,
      workspaces: windowsWorkspaces,
    });
    const result = await failing.startBuild({
      profileId: profile.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_1",
    });
    assert.equal(result.status, "failed");
    assert.equal(result.artifacts.length, 0);
    assert.equal(result.run, undefined);
    assert.match(result.detail, /failed/iu);
    void service;
  } finally {
    cleanup(project, userData);
  }
});

test("a sandbox-executed build exports its artifact before storing it", async () => {
  const { project, userData, workspace } = fixture();
  try {
    const bytes = "sandbox artifact bytes";
    const sha = createHash("sha256").update(bytes).digest("hex");
    const exported: string[] = [];
    let exportCalled = false;
    let collections = 0;
    const sandboxWorkspace = {
      ...workspace,
      execution: "sandbox",
    } as unknown as CodeWorkspaceV1;
    const workspaces = {
      exportArtifacts: async (_id: string, paths: readonly string[]) => {
        exportCalled = true;
        exported.push(...paths);
        for (const path of paths) {
          const full = join(project, ...path.split("/"));
          mkdirSync(join(full, ".."), { recursive: true });
          writeFileSync(full, bytes);
        }
        return {
          bytes: bytes.length,
          files: paths.length,
          paths,
          summary: "exported",
          targetPath: project,
        };
      },
      get: () => sandboxWorkspace,
      list: () => [sandboxWorkspace],
      run: async (_id: string, command: string) => {
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return { exitCode: 0, output: "", timedOut: false, truncated: false };
        }
        if (command.includes("git rev-list --count HEAD")) {
          return {
            exitCode: 0,
            output: "42\n",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("shopt -s globstar")) {
          collections += 1;
          return {
            exitCode: 0,
            output:
              collections === 1
                ? ""
                : `dist/app.zip\t${sha}\t${bytes.length}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        return { exitCode: 0, output: "", timedOut: false, truncated: false };
      },
    } as unknown as CodeWorkspaces;
    const service = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: {
          available: () => true,
          decrypt: (value: Buffer) => value.toString("utf8"),
          encrypt: (value: string) => Buffer.from(value),
        },
      }),
      now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["dist/*.zip"],
          environment: "local",
          estimatedCostUsdCents: 0,
          id: "sandbox-zip",
          kind: "preview",
          label: "Sandbox zip",
          platform: "web",
          steps: ["npm run build"],
          timeoutMs: 60_000,
        },
      ],
      platforms: ["web"],
      revision: created.revision + 1,
      updatedAt: new Date().toISOString(),
    });
    const result = await service.startBuild({
      profileId: created.profileId,
      request: { kind: "preview", platform: "web" },
      workspaceId: "ws_1",
    });
    assert.equal(result.status, "succeeded", result.detail);
    assert.equal(exportCalled, true);
    assert.deepEqual(exported, ["dist/app.zip"]);
    assert.equal(service.listBuilds().length, 1);
  } finally {
    cleanup(project, userData);
  }
});

test("a changed plan or profile is refused before execution", async () => {
  const { project, service, userData } = fixture();
  try {
    const profile = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    await assert.rejects(
      service.startBuild({
        expectedPlanId: "plan_not_the_one_shown",
        profileId: profile.profileId,
        request: { kind: "preview", platform: "android" },
        workspaceId: "ws_1",
      }),
      /plan changed/iu,
    );
    await assert.rejects(
      service.startBuild({
        expectedProfileRevision: profile.revision + 9,
        profileId: profile.profileId,
        request: { kind: "preview", platform: "android" },
        workspaceId: "ws_1",
      }),
      /profile changed/iu,
    );
  } finally {
    cleanup(project, userData);
  }
});

test("a pre-existing stale artifact is never reported as this build's output", async () => {
  const { project, service, userData } = fixture();
  try {
    const output = join(
      project,
      "android",
      "app",
      "build",
      "outputs",
      "apk",
      "release",
    );
    mkdirSync(output, { recursive: true });
    writeFileSync(
      join(output, "app-release.apk"),
      "PK\u0003\u0004 META-INF/CERT.RSA build bytes",
    );
    const profile = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    const result = await service.startBuild({
      profileId: profile.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_1",
    });
    assert.equal(result.status, "failed");
    assert.equal(result.artifacts.length, 0);
    assert.match(result.detail, /no new artifact|stale/iu);
  } finally {
    cleanup(project, userData);
  }
});

test("untracked source files also block a releasable build", async () => {
  const { project, service, userData, workspace } = fixture();
  try {
    const untrackedWorkspaces = {
      get: () => workspace,
      list: () => [workspace],
      run: async (_id: string, command: string) => {
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return {
            exitCode: 0,
            output: "?? src/new-source.ts\n",
            timedOut: false,
            truncated: false,
          };
        }
        return { exitCode: 0, output: "", timedOut: false, truncated: false };
      },
    } as unknown as CodeWorkspaces;
    const dirty = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: {
          available: () => true,
          decrypt: (value: Buffer) => value.toString("utf8"),
          encrypt: (value: string) => Buffer.from(value),
        },
      }),
      now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      rootDirectory: userData,
      workspaces: untrackedWorkspaces,
    });
    const profile = dirty.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    await assert.rejects(
      dirty.startBuild({
        profileId: profile.profileId,
        request: { kind: "preview", platform: "android" },
        workspaceId: "ws_1",
      }),
      /uncommitted changes/iu,
    );
    void service;
  } finally {
    cleanup(project, userData);
  }
});

test("an approval for a different build is refused before any store call", async () => {
  const { project, service, userData } = fixture();
  try {
    const profile = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    const result = await service.startBuild({
      destinationId: "google-play",
      profileId: profile.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_1",
    });
    const runId = result.run!.runId;
    const approval = await service.prepareApproval(runId);
    await assert.rejects(
      service.approveAndUpload({
        approvalId: "approval_wrong",
        digest: "b".repeat(64),
        runId,
      }),
      /does not match/iu,
    );
    assert.equal(approval.approvalDigest.length, 64);
    assert.ok(approval.fields.some((field) => field.label === "SHA-256"));
  } finally {
    cleanup(project, userData);
  }
});

test("changing the release profile after approval invalidates the upload", async () => {
  const { project, service, userData } = fixture();
  try {
    const profile = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    const result = await service.startBuild({
      destinationId: "google-play",
      profileId: profile.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_1",
    });
    const approval = await service.prepareApproval(result.run!.runId, "upload");
    const changed = service
      .listProfiles()
      .find((candidate) => candidate.profileId === profile.profileId)!;
    service.saveProfile({
      ...changed,
      revision: changed.revision + 1,
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(
      service.approveAndUpload({
        approvalId: "approval_stale",
        digest: approval.approvalDigest,
        runId: result.run!.runId,
      }),
      /profile changed/iu,
    );
  } finally {
    cleanup(project, userData);
  }
});

test("a remote EAS build is tracked, polled, downloaded and stored", async () => {
  const { project, userData, workspace } = fixture();
  try {
    const commands: string[] = [];
    let views = 0;
    const workspaces = {
      get: () => workspace,
      list: () => [workspace],
      run: async (_id: string, command: string) => {
        commands.push(command);
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return { exitCode: 0, output: "", timedOut: false, truncated: false };
        }
        if (command.includes("git rev-list --count HEAD")) {
          return {
            exitCode: 0,
            output: "591\n",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas whoami")) {
          return {
            exitCode: 0,
            output: JSON.stringify({ username: "fieldradar-org" }),
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas build:list")) {
          return {
            exitCode: 0,
            output: "[]",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas build:view")) {
          views += 1;
          return {
            exitCode: 0,
            output: JSON.stringify({
              artifacts:
                views >= 2
                  ? { buildUrl: "https://example.com/Teyrin.ipa" }
                  : {},
              gitCommitHash: COMMIT,
              id: "eas_build_1",
              metadata: {
                appBuildVersion: "591",
                appIdentifier: "com.fieldradar.app",
                appVersion: "2.4.0",
                buildProfile: "preview",
              },
              platform: "IOS",
              project: {
                id: "eas_proj_1",
                ownerAccount: { name: "fieldradar-org" },
              },
              status: views >= 2 ? "FINISHED" : "IN_PROGRESS",
            }),
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas build")) {
          return {
            exitCode: 0,
            output: JSON.stringify({
              gitCommitHash: COMMIT,
              id: "eas_build_1",
              metadata: {
                appBuildVersion: "591",
                appIdentifier: "com.fieldradar.app",
                appVersion: "2.4.0",
                buildProfile: "preview",
              },
              platform: "IOS",
              project: {
                id: "eas_proj_1",
                ownerAccount: { name: "fieldradar-org" },
              },
              status: "IN_QUEUE",
            }),
            timedOut: false,
            truncated: false,
          };
        }
        return { exitCode: 0, output: "", timedOut: false, truncated: false };
      },
    } as unknown as CodeWorkspaces;
    const service = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: {
          available: () => true,
          decrypt: (value: Buffer) => value.toString("utf8"),
          encrypt: (value: string) => Buffer.from(value),
        },
      }),
      artifactFetchImplementation: (async () =>
        new Response(Buffer.from("remote ipa bytes"), {
          status: 200,
        })) as typeof fetch,
      fetchImplementation: (async () =>
        new Response(Buffer.from("remote ipa bytes"), {
          status: 200,
        })) as typeof fetch,
      now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      remotePollIntervalMs: 1,
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["build/**/*.ipa"],
          environment: "remote_eas",
          estimatedCostUsdCents: 100,
          id: "ios-remote",
          kind: "preview",
          label: "iOS remote",
          platform: "ios",
          steps: [
            "eas build --platform ios --profile preview --non-interactive",
          ],
          timeoutMs: 30 * 60_000,
        },
      ],
      expenditureLimits: {
        monthlyUsdCents: 5_000,
        perBuildUsdCents: 500,
        perReleaseUsdCents: 1_000,
      },
      platforms: ["ios"],
      revision: created.revision + 1,
      updatedAt: new Date().toISOString(),
    });
    const operation = await service.startBuildOperation({
      profileId: created.profileId,
      request: { kind: "preview", platform: "ios" },
      workspaceId: "ws_1",
    });
    let current = operation;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 5));
      current = service.getOperation(operation.operationId) ?? current;
      if (
        ["cancelled", "failed", "interrupted", "succeeded"].includes(
          current.status,
        )
      )
        break;
    }
    assert.equal(current.status, "succeeded", current.error ?? current.detail);
    assert.equal(current.environment, "remote_eas");
    assert.equal(current.remoteBuildId, "eas_build_1");
    assert.equal(current.artifactIds.length, 1);
    assert.ok(
      commands.some((command) => command.includes("eas build --platform ios")),
    );
    assert.ok(commands.some((command) => command.includes("eas build:view")));
    const artifact = service.downloadArtifact(current.artifactIds[0]!);
    assert.ok(artifact);
    assert.equal(artifact?.sizeBytes, 16);
  } finally {
    cleanup(project, userData);
  }
});

test("a simulated App Store release uploads through EAS and submits the exact version", async () => {
  const { project, userData, workspace } = fixture();
  try {
    writeFileSync(
      join(project, "eas.json"),
      JSON.stringify({
        build: { production: {} },
        submit: { production: { ios: { ascAppId: "1234567890" } } },
      }),
    );
    const { privateKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    const credentials = new ReleaseCredentials({
      directory: join(userData, "credentials"),
      encryption: {
        available: () => true,
        decrypt: (value: Buffer) => value.toString("utf8"),
        encrypt: (value: string) => Buffer.from(value),
      },
    });
    const submittedBodies: string[] = [];
    const fetchImplementation = (async (
      url: string | URL,
      init?: RequestInit,
    ) => {
      const target = String(url);
      if (target.includes("/v1/builds")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  processingState: "VALID",
                  version: "42",
                },
                id: "build_42",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("/relationships/build")) {
        submittedBodies.push(`ATTACH:${String(init?.body ?? "")}`);
        return new Response("", { status: 204 });
      }
      if (target.includes("/appStoreVersions")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  appStoreState: "PREPARE_FOR_SUBMISSION",
                  versionString: "2.4.0",
                },
                id: "version_240",
                relationships: {
                  build: { data: { id: "build_42" } },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      submittedBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ data: { id: "submission_1" } }), {
        status: 200,
      });
    }) as typeof fetch;
    const workspaces = {
      get: () => workspace,
      list: () => [workspace],
      run: async (_id: string, command: string) => {
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return { exitCode: 0, output: "", timedOut: false, truncated: false };
        }
        if (command.includes("git rev-list --count HEAD")) {
          return {
            exitCode: 0,
            output: "42\n",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("npm run build")) {
          const output = join(project, "build");
          mkdirSync(output, { recursive: true });
          writeFileSync(join(output, "FieldRadar.ipa"), "ipa bytes");
          return {
            exitCode: 0,
            output: "built",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas submit")) {
          return {
            exitCode: 0,
            output: "submitted",
            timedOut: false,
            truncated: false,
          };
        }
        return { exitCode: 0, output: "", timedOut: false, truncated: false };
      },
    } as unknown as CodeWorkspaces;
    const service = new BuildReleaseService({
      credentials,
      fetchImplementation,
      hostPlatform: "darwin",
      now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["build/**/*.ipa"],
          environment: "local",
          estimatedCostUsdCents: 0,
          id: "ios-ipa",
          kind: "preview",
          label: "IPA",
          platform: "ios",
          steps: ["npm run build"],
          timeoutMs: 20 * 60_000,
        },
      ],
      destinations: [
        {
          displayName: "App Store Connect",
          id: "app-store",
          identifier: "1234567890",
          kind: "app_store_connect",
          platform: "ios",
        },
      ],
      platforms: ["ios"],
      revision: created.revision + 1,
      updatedAt: new Date().toISOString(),
    });
    const built = await service.startBuild({
      profileId: created.profileId,
      request: { kind: "preview", platform: "ios" },
      workspaceId: "ws_1",
    });
    assert.equal(built.status, "succeeded", built.detail);
    const run = service.createRelease({
      artifactId: built.artifacts[0]!.artifact.artifactId,
      destinationId: "app-store",
      profileId: created.profileId,
    });
    const uploadApproval = await service.prepareApproval(run.runId, "upload");
    const uploaded = await service.approveAndUpload({
      approvalId: "approval_apple_upload",
      digest: uploadApproval.approvalDigest,
      runId: run.runId,
    });
    assert.equal(uploaded.stage, "ready_for_submission");
    credentials.saveAppStoreConnect({
      issuerId: "issuer-id",
      keyId: "KEYID12345",
      privateKeyPem: privateKey
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
    });
    service.saveRegulatoryAnswers({
      advertisingConfirmed: true,
      ageRating: "12+",
      confirmedAt: "2026-12-07T10:00:00.000Z",
      contentRightsConfirmed: true,
      dataSafetyConfirmed: true,
      encryptionDeclaration: "not_encrypted",
      exportComplianceConfirmed: true,
      privacyPolicyUrl: "https://example.com/privacy",
      projectId: "project_1",
    });
    const publishApproval = await service.prepareApproval(run.runId, "publish");
    const submitted = await service.publishRelease({
      approvalId: "approval_apple_publish",
      digest: publishApproval.approvalDigest,
      runId: run.runId,
    });
    assert.equal(submitted.stage, "submitted");
    assert.ok(submittedBodies.some((body) => body.includes("version_240")));
  } finally {
    cleanup(project, userData);
  }
});

test("the native chat build.run tool routes a remote build through a durable operation", async () => {
  const { project, userData, workspace } = fixture();
  try {
    let views = 0;
    const workspaces = {
      get: () => workspace,
      list: () => [workspace],
      run: async (_id: string, command: string) => {
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return { exitCode: 0, output: "", timedOut: false, truncated: false };
        }
        if (command.includes("git rev-list --count HEAD")) {
          return {
            exitCode: 0,
            output: "591\n",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas whoami")) {
          return {
            exitCode: 0,
            output: JSON.stringify({ username: "fieldradar-org" }),
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas build:list")) {
          return {
            exitCode: 0,
            output: "[]",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas build:view")) {
          views += 1;
          return {
            exitCode: 0,
            output: JSON.stringify({
              artifacts:
                views >= 2 ? { buildUrl: "https://example.com/Tool.ipa" } : {},
              gitCommitHash: COMMIT,
              id: "eas_tool_1",
              metadata: {
                appBuildVersion: "591",
                appIdentifier: "com.fieldradar.app",
                appVersion: "2.4.0",
                buildProfile: "preview",
              },
              platform: "IOS",
              project: {
                id: "eas_proj_1",
                ownerAccount: { name: "fieldradar-org" },
              },
              status: views >= 2 ? "FINISHED" : "IN_PROGRESS",
            }),
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas build")) {
          return {
            exitCode: 0,
            output: JSON.stringify({
              gitCommitHash: COMMIT,
              id: "eas_tool_1",
              metadata: {
                appBuildVersion: "591",
                appIdentifier: "com.fieldradar.app",
                appVersion: "2.4.0",
                buildProfile: "preview",
              },
              platform: "IOS",
              project: {
                id: "eas_proj_1",
                ownerAccount: { name: "fieldradar-org" },
              },
              status: "IN_QUEUE",
            }),
            timedOut: false,
            truncated: false,
          };
        }
        return { exitCode: 0, output: "", timedOut: false, truncated: false };
      },
    } as unknown as CodeWorkspaces;
    const service = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: {
          available: () => true,
          decrypt: (value: Buffer) => value.toString("utf8"),
          encrypt: (value: string) => Buffer.from(value),
        },
      }),
      artifactFetchImplementation: (async () =>
        new Response(Buffer.from("tool remote artifact"), {
          status: 200,
        })) as typeof fetch,
      fetchImplementation: (async () =>
        new Response(Buffer.from("tool remote artifact"), {
          status: 200,
        })) as typeof fetch,
      now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      remotePollIntervalMs: 1,
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["build/**/*.ipa"],
          environment: "remote_eas",
          estimatedCostUsdCents: 100,
          id: "ios-remote",
          kind: "preview",
          label: "iOS remote",
          platform: "ios",
          steps: [
            "eas build --platform ios --profile preview --non-interactive",
          ],
          timeoutMs: 30 * 60_000,
        },
      ],
      expenditureLimits: {
        monthlyUsdCents: 5_000,
        perBuildUsdCents: 500,
        perReleaseUsdCents: 1_000,
      },
      platforms: ["ios"],
      revision: created.revision + 1,
      updatedAt: new Date().toISOString(),
    });
    const tools = buildReleaseTools({
      gate: {
        run: async (
          _request: unknown,
          execute: () => Promise<{ message: string }>,
        ) => ({
          message: (await execute()).message,
          status: "done",
        }),
      } as never,
      maxResultBytes: 10_000,
      service,
    });
    const buildTool = tools.find((tool) => tool.name === "build.run")!;
    const result = await buildTool.execute(
      {
        kind: "preview",
        platform: "ios",
        profile: created.profileId,
        workspace: "ws_1",
      },
      undefined,
      { toolCallId: "tool_remote_1" } as never,
    );
    assert.equal(result.status, "success", result.content);
    assert.match(result.content, /Tool\.ipa|SHA-256/iu);
    assert.equal(service.listBuilds().length, 1);
    const operation = service.listOperations()[0];
    assert.equal(operation?.environment, "remote_eas");
    assert.equal(operation?.remoteBuildId, "eas_tool_1");
    assert.equal(operation?.status, "succeeded");
  } finally {
    cleanup(project, userData);
  }
});

test("regulatory answers stay a draft until every owner confirmation exists", async () => {
  const { project, service, userData } = fixture();
  try {
    const draft = service.saveRegulatoryAnswers({
      advertisingConfirmed: false,
      contentRightsConfirmed: false,
      dataSafetyConfirmed: false,
      exportComplianceConfirmed: false,
      projectId: "project_1",
    });
    assert.equal(draft.confirmedAt, undefined);
    assert.throws(
      () =>
        service.saveRegulatoryAnswers({
          advertisingConfirmed: false,
          ageRating: "12+",
          confirmedAt: "2026-12-07T10:00:00.000Z",
          contentRightsConfirmed: true,
          dataSafetyConfirmed: true,
          encryptionDeclaration: "not_encrypted",
          exportComplianceConfirmed: true,
          privacyPolicyUrl: "https://example.test/privacy",
          projectId: "project_1",
        }),
      /owner must still answer/iu,
    );
    const complete = service.saveRegulatoryAnswers({
      advertisingConfirmed: true,
      ageRating: "12+",
      confirmedAt: "2026-12-07T10:00:00.000Z",
      contentRightsConfirmed: true,
      dataSafetyConfirmed: true,
      encryptionDeclaration: "not_encrypted",
      exportComplianceConfirmed: true,
      privacyPolicyUrl: "https://example.test/privacy",
      projectId: "project_1",
    });
    assert.equal(complete.confirmedAt, "2026-12-07T10:00:00.000Z");
  } finally {
    cleanup(project, userData);
  }
});

test("a simulated Google Play release uploads, publishes exactly and reads status", async () => {
  const { project, userData, workspace } = fixture();
  try {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const credentials = new ReleaseCredentials({
      directory: join(userData, "credentials"),
      encryption: {
        available: () => true,
        decrypt: (value: Buffer) => value.toString("utf8"),
        encrypt: (value: string) => Buffer.from(value),
      },
    });
    credentials.saveGooglePlay({
      clientEmail: "publisher@fieldradar.iam.gserviceaccount.com",
      privateKeyPem: privateKey
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
    });
    let edits = 0;
    const urls: string[] = [];
    const fetchImplementation = (async (
      url: string | URL,
      init?: RequestInit,
    ) => {
      const target = String(url);
      urls.push(`${init?.method ?? "GET"} ${target}`);
      if (target.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({
            access_token: `mock-gp-${"0".repeat(20)}`,
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/edits") && init?.method === "POST") {
        edits += 1;
        return new Response(JSON.stringify({ id: `edit_${edits}` }), {
          status: 200,
        });
      }
      if (target.includes("uploadType=media")) {
        return new Response(JSON.stringify({ versionCode: 42 }), {
          status: 200,
        });
      }
      if (target.includes("/tracks/")) {
        if (init?.method === "GET") {
          return new Response(
            JSON.stringify({
              releases: [{ status: "completed", versionCodes: ["42"] }],
              track: "production",
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const workspaces = {
      get: () => workspace,
      list: () => [workspace],
      run: async (_id: string, command: string) => {
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return { exitCode: 0, output: "", timedOut: false, truncated: false };
        }
        if (command.includes("git rev-list --count HEAD")) {
          return {
            exitCode: 0,
            output: "42\n",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("npm run build")) {
          const output = join(
            project,
            "android",
            "app",
            "build",
            "outputs",
            "bundle",
            "release",
          );
          mkdirSync(output, { recursive: true });
          writeFileSync(join(output, "app-release.aab"), "bundle bytes");
          return {
            exitCode: 0,
            output: "built",
            timedOut: false,
            truncated: false,
          };
        }
        return { exitCode: 0, output: "", timedOut: false, truncated: false };
      },
    } as unknown as CodeWorkspaces;
    const service = new BuildReleaseService({
      credentials,
      fetchImplementation,
      hostPlatform: "darwin",
      now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["android/app/build/outputs/bundle/**/*.aab"],
          environment: "local",
          estimatedCostUsdCents: 0,
          id: "android-aab",
          kind: "preview",
          label: "AAB",
          platform: "android",
          steps: ["npm run build"],
          timeoutMs: 20 * 60_000,
        },
      ],
      destinations: [
        {
          defaultTrack: "production",
          displayName: "Google Play",
          id: "google-play",
          identifier: "com.fieldradar.app",
          kind: "google_play",
          platform: "android",
        },
      ],
      platforms: ["android"],
      revision: created.revision + 1,
      updatedAt: new Date().toISOString(),
    });
    const built = await service.startBuild({
      profileId: created.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_1",
    });
    assert.equal(built.status, "succeeded");
    const artifact = built.artifacts[0]!.artifact;
    assert.ok(artifact.fileName.endsWith(".aab"));
    const run = service.createRelease({
      artifactId: artifact.artifactId,
      destinationId: "google-play",
      profileId: created.profileId,
      track: "production",
    });
    const uploadApproval = await service.prepareApproval(run.runId, "upload");
    const uploaded = await service.approveAndUpload({
      approvalId: "approval_google_upload",
      digest: uploadApproval.approvalDigest,
      runId: run.runId,
    });
    assert.equal(uploaded.storeSubmissionId, "42");
    assert.equal(uploaded.stage, "ready_for_submission");
    service.saveRegulatoryAnswers({
      advertisingConfirmed: true,
      ageRating: "12+",
      confirmedAt: "2026-12-07T10:00:00.000Z",
      contentRightsConfirmed: true,
      dataSafetyConfirmed: true,
      encryptionDeclaration: "not_encrypted",
      exportComplianceConfirmed: true,
      privacyPolicyUrl: "https://example.com/privacy",
      projectId: "project_1",
    });
    const publishApproval = await service.prepareApproval(
      run.runId,
      "publish",
      { rolloutPercentage: 100 },
    );
    const submitted = await service.publishRelease({
      approvalId: "approval_google_publish",
      digest: publishApproval.approvalDigest,
      runId: run.runId,
    });
    assert.equal(submitted.stage, "submitted");
    const published = await service.pollRelease(run.runId);
    assert.equal(published.stage, "published");
    assert.ok(
      urls.some((entry) =>
        entry.includes("/applications/com.fieldradar.app/edits/edit_"),
      ),
    );
    assert.ok(urls.some((entry) => entry.includes("/tracks/production")));
  } finally {
    cleanup(project, userData);
  }
});

test("store keys are encrypted, never reported, and scoped to one call", async () => {
  const { project, userData } = fixture();
  try {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const credentials = new ReleaseCredentials({
      directory: join(userData, "credentials"),
      encryption: {
        available: () => true,
        decrypt: (value: Buffer) => value.toString("utf8"),
        encrypt: (value: string) => Buffer.from(value),
      },
    });
    const status = credentials.saveGooglePlay({
      clientEmail: "publisher@fieldradar.iam.gserviceaccount.com",
      privateKeyPem: privateKey
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
    });
    assert.equal(status.googlePlay.configured, true);
    assert.equal(
      status.googlePlay.clientEmail,
      "publisher@fieldradar.iam.gserviceaccount.com",
    );
    assert.equal(JSON.stringify(status).includes("PRIVATE KEY"), false);
    const seen = await credentials.withGooglePlay(async (serviceAccount) => {
      assert.match(serviceAccount.privateKeyPem, /BEGIN PRIVATE KEY/u);
      return serviceAccount.clientEmail;
    });
    assert.equal(seen, "publisher@fieldradar.iam.gserviceaccount.com");
    assert.equal(
      credentials.remove("google_play").googlePlay.configured,
      false,
    );
  } finally {
    cleanup(project, userData);
  }
});

test("H5: build-release credentials IPC rejects renderer privateKeyPem and loads keys strictly in main", async () => {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const samplePem = privateKey
    .export({ format: "pem", type: "pkcs8" })
    .toString();
  const saved: unknown[] = [];
  const confirmations: string[] = [];
  const deps = {
    getPrimaryWindow: () => undefined,
    readKeyFile: async (filePath: string) =>
      filePath.endsWith(".json")
        ? JSON.stringify({
            client_email: "bot@project.iam.gserviceaccount.com",
            private_key: samplePem,
          })
        : samplePem,
    requireFounderRuntime: () => ({
      saveReleaseCredential: (input: unknown) => {
        saved.push(input);
        return { configured: true };
      },
    }),
    requireNativeConfirmation: async (title: string, message: string) => {
      confirmations.push(`${title}\n${message}`);
    },
  };

  await assert.rejects(
    saveReleaseCredentialFromPicker(
      {
        ...deps,
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      {
        clientEmail: "bot@project.iam.gserviceaccount.com",
        privateKeyPem: samplePem,
        provider: "google_play",
      },
    ),
    /native file picker/u,
  );
  assert.equal(saved.length, 0);

  // Cancelled picker returns { cancelled: true } without touching runtime.
  const cancelled = await saveReleaseCredentialFromPicker(
    {
      ...deps,
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    },
    {
      issuerId: "11111111-2222-3333-4444-555555555555",
      keyId: "AB12CD34EF",
      provider: "app_store_connect",
    },
  );
  assert.deepEqual(cancelled, { cancelled: true });
  assert.equal(saved.length, 0);

  // Choosing a .p8 file reads key in main and confirms before saving.
  await saveReleaseCredentialFromPicker(
    {
      ...deps,
      showOpenDialog: async () => ({
        canceled: false,
        filePaths: ["/tmp/AuthKey_AB12CD34EF.p8"],
      }),
    },
    {
      issuerId: "11111111-2222-3333-4444-555555555555",
      keyId: "AB12CD34EF",
      provider: "app_store_connect",
    },
  );
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0] ?? "", /AuthKey_AB12CD34EF\.p8/u);
  assert.equal(saved.length, 1);
  assert.equal(
    (saved[0] as Record<string, unknown>)["provider"],
    "app_store_connect",
  );

  // Choosing a Google Play JSON file extracts client_email & private_key in main.
  await saveReleaseCredentialFromPicker(
    {
      ...deps,
      showOpenDialog: async () => ({
        canceled: false,
        filePaths: ["/tmp/service-account.json"],
      }),
    },
    { provider: "google_play" },
  );
  assert.equal(saved.length, 2);
  assert.equal(
    (saved[1] as Record<string, unknown>)["clientEmail"],
    "bot@project.iam.gserviceaccount.com",
  );
});

test("REM-31: pollRelease handles Play inProgress/halted without regressing and maps Apple FAILED/INVALID/VALID cleanly", async () => {
  const { project, userData, workspace } = fixture();
  try {
    const { privateKey: rsaKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const { privateKey: ecKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    writeFileSync(
      join(project, "eas.json"),
      JSON.stringify({
        build: { production: {} },
        submit: { production: { ios: { ascAppId: "1234567890" } } },
      }),
    );
    const credentials = new ReleaseCredentials({
      directory: join(userData, "credentials"),
      encryption: {
        available: () => true,
        decrypt: (value: Buffer) => value.toString("utf8"),
        encrypt: (value: string) => Buffer.from(value),
      },
    });
    credentials.saveGooglePlay({
      clientEmail: "publisher@fieldradar.iam.gserviceaccount.com",
      privateKeyPem: rsaKey.export({ format: "pem", type: "pkcs8" }).toString(),
    });

    let playStatus: "completed" | "halted" | "inProgress" = "inProgress";
    let appleState: "FAILED" | "INVALID" | "PROCESSING" | "VALID" =
      "PROCESSING";
    let edits = 0;

    const fetchImplementation = (async (
      url: string | URL,
      init?: RequestInit,
    ) => {
      const target = String(url);
      if (target.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({
            access_token: `mock-gp-${"0".repeat(20)}`,
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/edits") && init?.method === "POST") {
        edits += 1;
        return new Response(JSON.stringify({ id: `edit_${edits}` }), {
          status: 200,
        });
      }
      if (target.includes("uploadType=media")) {
        return new Response(JSON.stringify({ versionCode: 42 }), {
          status: 200,
        });
      }
      if (target.includes("/tracks/")) {
        if (init?.method === "GET") {
          return new Response(
            JSON.stringify({
              releases: [
                {
                  status: playStatus,
                  userFraction: 0.2,
                  versionCodes: ["42"],
                },
              ],
              track: target.includes("/tracks/internal")
                ? "internal"
                : "production",
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }
      if (target.includes("/v1/builds")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: { processingState: appleState, version: "42" },
                id: "build_42",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const workspaces = {
      get: () => workspace,
      list: () => [workspace],
      run: async (_id: string, command: string) => {
        if (command.includes("git rev-parse HEAD")) {
          return {
            exitCode: 0,
            output: `${COMMIT}\n`,
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("git status --porcelain")) {
          return { exitCode: 0, output: "", timedOut: false, truncated: false };
        }
        if (command.includes("git rev-list --count HEAD")) {
          return {
            exitCode: 0,
            output: "42\n",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("npm run build:android")) {
          const outDir = join(
            project,
            "android",
            "app",
            "build",
            "outputs",
            "bundle",
            "release",
          );
          mkdirSync(outDir, { recursive: true });
          writeFileSync(join(outDir, "app-release.aab"), "bundle bytes");
          return {
            exitCode: 0,
            output: "built",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("npm run build:ios")) {
          const iosDir = join(project, "ios", "build");
          mkdirSync(iosDir, { recursive: true });
          writeFileSync(join(iosDir, "app.ipa"), "ipa bytes");
          return {
            exitCode: 0,
            output: "built",
            timedOut: false,
            truncated: false,
          };
        }
        if (command.includes("eas submit")) {
          return {
            exitCode: 0,
            output: "submitted",
            timedOut: false,
            truncated: false,
          };
        }
        return { exitCode: 0, output: "", timedOut: false, truncated: false };
      },
    } as unknown as CodeWorkspaces;

    const service = new BuildReleaseService({
      credentials,
      fetchImplementation,
      hostPlatform: "darwin",
      now: () => Date.parse("2026-12-20T10:00:00.000Z"),
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "FieldRadar",
      workspaceId: "ws_1",
    });
    service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["android/app/build/outputs/bundle/**/*.aab"],
          environment: "local",
          estimatedCostUsdCents: 0,
          id: "android-aab",
          kind: "preview",
          label: "AAB",
          platform: "android",
          steps: ["npm run build:android"],
          timeoutMs: 20 * 60_000,
        },
        {
          artifactPatterns: ["ios/build/**/*.ipa"],
          environment: "local",
          estimatedCostUsdCents: 0,
          id: "ios-ipa",
          kind: "preview",
          label: "IPA",
          platform: "ios",
          steps: ["npm run build:ios"],
          timeoutMs: 20 * 60_000,
        },
      ],
      destinations: [
        {
          defaultTrack: "production",
          displayName: "Google Play",
          id: "google-play",
          identifier: "com.fieldradar.app",
          kind: "google_play",
          platform: "android",
        },
        {
          defaultTrack: "internal",
          displayName: "Google Play Internal",
          id: "google-play-internal",
          identifier: "com.fieldradar.app",
          kind: "google_play",
          platform: "android",
        },
        {
          displayName: "TestFlight",
          id: "testflight",
          identifier: "1234567890",
          kind: "testflight",
          platform: "ios",
        },
      ],
      platforms: ["android", "ios"],
      revision: created.revision + 1,
      updatedAt: new Date().toISOString(),
    });

    const built = await service.startBuild({
      profileId: created.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_1",
    });
    const artifact = built.artifacts[0]!.artifact;
    const playRun = service.createRelease({
      artifactId: artifact.artifactId,
      destinationId: "google-play",
      profileId: created.profileId,
      track: "production",
    });
    const uploadApproval = await service.prepareApproval(
      playRun.runId,
      "upload",
    );
    await service.approveAndUpload({
      approvalId: "approval_u1",
      digest: uploadApproval.approvalDigest,
      runId: playRun.runId,
    });
    await assert.rejects(
      () =>
        service.approveAndUpload({
          approvalId: "approval_u2",
          digest: uploadApproval.approvalDigest,
          runId: playRun.runId,
        }),
      /already has store build\/version identifier/iu,
    );
    service.saveRegulatoryAnswers({
      advertisingConfirmed: true,
      ageRating: "12+",
      confirmedAt: "2026-12-20T10:00:00.000Z",
      contentRightsConfirmed: true,
      dataSafetyConfirmed: true,
      encryptionDeclaration: "not_encrypted",
      exportComplianceConfirmed: true,
      privacyPolicyUrl: "https://example.com/privacy",
      projectId: "project_1",
    });
    const publishApproval = await service.prepareApproval(
      playRun.runId,
      "publish",
      { rolloutPercentage: 20 },
    );
    const submitted = await service.publishRelease({
      approvalId: "approval_p1",
      digest: publishApproval.approvalDigest,
      runId: playRun.runId,
    });
    assert.equal(submitted.stage, "submitted");
    const publishing = await service.pollRelease(playRun.runId);
    assert.equal(publishing.stage, "publishing");
    playStatus = "halted";
    const halted = await service.pollRelease(playRun.runId);
    assert.equal(halted.stage, "halted");

    const internalRun = service.createRelease({
      artifactId: artifact.artifactId,
      destinationId: "google-play-internal",
      profileId: created.profileId,
      track: "internal",
    });
    const intUpload = await service.prepareApproval(
      internalRun.runId,
      "upload",
    );
    await service.approveAndUpload({
      approvalId: "approval_int_u",
      digest: intUpload.approvalDigest,
      runId: internalRun.runId,
    });
    playStatus = "completed";
    const internalPolled = await service.pollRelease(internalRun.runId);
    assert.equal(internalPolled.stage, "uploaded");

    const iosBuilt = await service.startBuild({
      profileId: created.profileId,
      request: { kind: "preview", platform: "ios" },
      workspaceId: "ws_1",
    });
    const iosArtifact = iosBuilt.artifacts[0]!.artifact;
    const tfRun = service.createRelease({
      artifactId: iosArtifact.artifactId,
      destinationId: "testflight",
      profileId: created.profileId,
    });
    const tfUpload = await service.prepareApproval(tfRun.runId, "upload");
    const tfUploaded = await service.approveAndUpload({
      approvalId: "approval_tf_u1",
      digest: tfUpload.approvalDigest,
      runId: tfRun.runId,
    });
    assert.equal(tfUploaded.stage, "uploaded");
    credentials.saveAppStoreConnect({
      issuerId: "11111111-2222-3333-4444-555555555555",
      keyId: "AB12CD34EF",
      privateKeyPem: ecKey.export({ format: "pem", type: "pkcs8" }).toString(),
    });
    appleState = "PROCESSING";
    const tfProcessing = await service.pollRelease(tfRun.runId);
    assert.equal(tfProcessing.stage, "processing");
    appleState = "VALID";
    const tfReady = await service.pollRelease(tfRun.runId);
    assert.equal(tfReady.stage, "ready_for_submission");
    appleState = "FAILED";
    const tfFailed = await service.pollRelease(tfRun.runId);
    assert.equal(tfFailed.stage, "failed");
  } finally {
    cleanup(project, userData);
  }
});
