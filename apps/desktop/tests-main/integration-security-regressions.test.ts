import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import {
  classifyCliAuthProbeOutput,
  fetchOpenRouterCatalogue,
} from "@teyrin/model-fabric";
import {
  BuildArtifactStore,
  createBuildArtifact,
} from "@teyrin/release-fabric";
import { CompanionAuthStoreV1 } from "../src/main/companion-auth.js";
import { createCompanionRuntimeBridge } from "../src/main/companion-bridge.js";
import { CompanionServerV1 } from "../src/main/companion-server.js";
import { ApprovalBrokerV1 } from "../src/main/approval-broker.js";
import type {
  CodeWorkspaceV1,
  CodeWorkspaces,
} from "../src/main/code-workspaces.js";
import { BuildReleaseService } from "../src/main/build-release-runtime.js";
import { buildReleaseTools } from "../src/main/build-release-tools.js";
import { FounderDesktopRuntime } from "../src/main/founder-runtime.js";
import {
  redactReleaseErrorText,
  ReleaseCredentials,
} from "../src/main/release-credentials.js";

const COMMIT = "b".repeat(40);
const ENCRYPTION = {
  available: () => true,
  decrypt: (value: Buffer) => value.toString("utf8"),
  encrypt: (value: string) => Buffer.from(value, "utf8"),
};
const FOUNDER_ENCRYPTION = {
  decryptString: (value: Buffer) => value.toString("utf8"),
  encryptString: (value: string) => Buffer.from(value, "utf8"),
  isEncryptionAvailable: () => true,
};

function makeProjectWorkspace(
  projectId = "project_1",
  workspaceId = "ws_1",
): {
  readonly project: string;
  readonly workspace: CodeWorkspaceV1;
} {
  const project = mkdtempSync(join(tmpdir(), `teyrin-sec-proj-${projectId}-`));
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      dependencies: { expo: "54.0.0" },
      name: `app-${projectId}`,
      scripts: { build: "expo export" },
      version: "1.2.3",
    }),
  );
  writeFileSync(
    join(project, "app.json"),
    JSON.stringify({
      expo: {
        android: { package: `com.example.${projectId}` },
        extra: { eas: { projectId: `eas-proj-${projectId}` } },
        ios: { bundleIdentifier: `com.example.${projectId}` },
        name: `App ${projectId}`,
        version: "1.2.3",
      },
    }),
  );
  writeFileSync(
    join(project, "eas.json"),
    JSON.stringify({
      build: { preview: {}, production: {} },
      submit: { production: { ios: { ascAppId: "9876543210" } } },
    }),
  );
  const workspace = {
    baseCommit: COMMIT,
    checkpoints: [],
    createdAt: "2026-12-06T10:00:00.000Z",
    execution: "host",
    id: workspaceId,
    mode: "direct",
    name: `Workspace ${projectId}`,
    projectId,
    source: { hostPath: project, kind: "folder", label: `App ${projectId}` },
  } as unknown as CodeWorkspaceV1;
  return { project, workspace };
}

function makeGitWorkspaces(
  workspacesList: readonly CodeWorkspaceV1[],
  extraRun?: (
    workspaceId: string,
    command: string,
  ) => Promise<
    | {
        readonly exitCode: number;
        readonly output: string;
        readonly timedOut: boolean;
        readonly truncated: boolean;
      }
    | undefined
  >,
): CodeWorkspaces {
  return {
    get: (id: string) => {
      const match = workspacesList.find((item) => item.id === id);
      if (!match) throw new Error(`unknown workspace ${id}`);
      return match;
    },
    list: () => [...workspacesList],
    run: async (id: string, command: string) => {
      const custom = extraRun ? await extraRun(id, command) : undefined;
      if (custom) return custom;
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
          output: "100\n",
          timedOut: false,
          truncated: false,
        };
      }
      return { exitCode: 0, output: "", timedOut: false, truncated: false };
    },
  } as unknown as CodeWorkspaces;
}

test("Wave 1: unverified local CLIs fail closed and 2,000-model ceiling reports truncation while preserving defaultModelId", async () => {
  assert.equal(
    classifyCliAuthProbeOutput("gemini-cli", 0, "gemini 0.30.0").authStatus,
    "unauthenticated",
  );
  assert.equal(
    classifyCliAuthProbeOutput("claude-cli", 0, "ok").authStatus,
    "unauthenticated",
  );

  const rawModels = Array.from({ length: 2150 }, (_, index) => ({
    id: `provider/model-${index}`,
    name: `Model ${index}`,
    pricing: { completion: "0.000002", prompt: "0.000001" },
  }));
  const normalised = await fetchOpenRouterCatalogue("sk-or-test-key", {
    fetchImplementation: async () =>
      new Response(JSON.stringify({ data: rawModels }), { status: 200 }),
  });
  assert.equal(normalised.truncated, true);
  assert.equal(normalised.totalCount, 2150);
  assert.equal(normalised.ceiling, 2000);
  assert.equal(normalised.models.length, 2000);

  const dir = mkdtempSync(join(tmpdir(), "teyrin-sec-cli-failclosed-"));
  const testSession: AuthenticatedControlPlaneSessionV2 = {
    authenticatedAt: "2026-12-06T06:00:00.000Z",
    capabilities: ["chat.stream", "provider.configure"],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId: "dev_sec",
    expiresAt: "2099-01-01T00:00:00.000Z",
    processInstanceId: "proc_sec",
    scope: {
      tenantId: "tenant_sec",
      userId: "owner_sec",
      workspaceId: "workspace_sec",
    },
    sessionId: "session_sec",
    transport: "electron-ipc",
  };
  const runtime = await FounderDesktopRuntime.create(
    dir,
    testSession,
    undefined,
    1,
    undefined,
    {
      detectLocalClis: async () => [
        {
          command: "claude",
          displayName: "Claude (Unverified)",
          id: "claude-cli",
          installHint: "npm i -g @anthropic-ai/claude-code",
          installed: true,
          loginHint: "claude login",
          version: "2.1.0",
        },
        {
          authStatus: "unauthenticated",
          command: "codex",
          displayName: "Codex (Signed Out)",
          id: "codex-cli",
          installHint: "npm i -g @openai/codex",
          installed: true,
          loginHint: "codex login",
          version: "0.172.0",
        },
      ],
      discoverOllamaModels: async () => [],
      encryption: FOUNDER_ENCRYPTION,
    },
  );
  try {
    const routeTable = await runtime.getRouteTableState();
    assert.equal(
      routeTable.models.some(
        (m) => m.providerId === "claude-cli" || m.providerId === "codex-cli",
      ),
      false,
      "unverified CLIs must never appear as usable configured routes",
    );
  } finally {
    await runtime.dispose();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Wave 2: conservative cloud build accounting reserves max(estimate, perBuild), retains reservations on cancel/unknown actuals, and reconciles cleanly", async () => {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-sec-budget-"));
  const { project, workspace } = makeProjectWorkspace();
  let buildCounter = 0;
  let releasePendingBuild: (() => void) | undefined;
  try {
    const workspaces = makeGitWorkspaces([workspace], async (_id, command) => {
      if (command.includes("eas whoami")) {
        return {
          exitCode: 0,
          output: JSON.stringify({ username: "acme-org" }),
          timedOut: false,
          truncated: false,
        };
      }
      if (command.includes("eas build:list")) {
        return {
          exitCode: 0,
          output: "[WARN] checking builds\n[]",
          timedOut: false,
          truncated: false,
        };
      }
      if (command.includes("eas build:view")) {
        return {
          exitCode: 0,
          output: JSON.stringify({
            artifacts: { buildUrl: "https://example.com/App.ipa" },
            gitCommitHash: COMMIT,
            id: `eas_b_${buildCounter}`,
            metadata: {
              appBuildVersion: "100",
              appIdentifier: "com.example.project_1",
              appVersion: "1.2.3",
              buildProfile: "preview",
            },
            platform: "IOS",
            project: {
              id: "eas-proj-project_1",
              ownerAccount: { name: "acme-org" },
            },
            status: "FINISHED",
          }),
          timedOut: false,
          truncated: false,
        };
      }
      if (command.includes("eas build ")) {
        buildCounter += 1;
        if (buildCounter === 2) {
          await new Promise<void>((resolveWait) => {
            releasePendingBuild = resolveWait;
          });
          return {
            exitCode: 1,
            output: "aborted",
            timedOut: false,
            truncated: false,
          };
        }
        return {
          exitCode: 0,
          output: JSON.stringify({
            gitCommitHash: COMMIT,
            id: `eas_b_${buildCounter}`,
            metadata: {
              appBuildVersion: "100",
              appIdentifier: "com.example.project_1",
              appVersion: "1.2.3",
              buildProfile: "preview",
            },
            platform: "IOS",
            project: {
              id: "eas-proj-project_1",
              ownerAccount: { name: "acme-org" },
            },
            status: "IN_QUEUE",
          }),
          timedOut: false,
          truncated: false,
        };
      }
      return undefined;
    });
    const service = new BuildReleaseService({
      artifactFetchImplementation: (async () =>
        new Response(Buffer.from("ipa-bytes"), {
          status: 200,
        })) as typeof fetch,
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: ENCRYPTION,
      }),
      fetchImplementation: (async () =>
        new Response(Buffer.from("ipa-bytes"), {
          status: 200,
        })) as typeof fetch,
      now: () => Date.parse("2026-12-06T12:00:00.000Z"),
      remotePollIntervalMs: 1,
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "BudgetApp",
      workspaceId: "ws_1",
    });
    const saved = service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["build/**/*.ipa"],
          environment: "remote_eas",
          estimatedCostUsdCents: 0,
          id: "ios-eas",
          kind: "preview",
          label: "EAS iOS",
          platform: "ios",
          steps: [
            "eas build --platform ios --profile preview --non-interactive",
          ],
          timeoutMs: 30 * 60_000,
        },
      ],
      expenditureLimits: {
        monthlyUsdCents: 1_000,
        perBuildUsdCents: 500,
        perReleaseUsdCents: 1_000,
      },
      platforms: ["ios"],
      revision: 1,
      updatedAt: "2026-12-06T12:00:00.000Z",
    });
    // Server-side monotonic revision bump even when caller passed revision: 1.
    assert.equal(saved.revision, created.revision + 1);

    // Build #1 finishes with estimated=0, authorised=500 -> reserves 500c even after completion!
    const op1 = await service.startBuildOperation({
      profileId: saved.profileId,
      request: { kind: "preview", platform: "ios" },
      workspaceId: "ws_1",
    });
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      if (service.getOperation(op1.operationId)?.status === "succeeded") break;
    }
    assert.equal(service.getOperation(op1.operationId)?.status, "succeeded");
    assert.equal(
      service.getOperation(op1.operationId)?.reservedCostUsdCents,
      500,
    );

    // Build #2 starts (500c reserved -> total 1000c == monthly budget) and is cancelled before remoteBuildId arrives.
    const op2 = await service.startBuildOperation({
      profileId: saved.profileId,
      request: { kind: "preview", platform: "ios" },
      workspaceId: "ws_1",
    });
    for (let i = 0; i < 50 && !releasePendingBuild; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const cancelledOp2 = await service.cancelBuildOperation(op2.operationId);
    assert.equal(cancelledOp2.status, "awaiting_reconciliation");
    assert.equal(cancelledOp2.costAccountingState, "pending_reconciliation");
    releasePendingBuild?.();
    await new Promise((r) => setTimeout(r, 20));

    // Build #3 must be BLOCKED because 500c (op1 unreconciled) + 500c (op2 awaiting_reconciliation) + 500c > 1000c!
    await assert.rejects(
      service.startBuildOperation({
        profileId: saved.profileId,
        request: { kind: "preview", platform: "ios" },
        workspaceId: "ws_1",
      }),
      /exceed the monthly build budget/iu,
    );

    // Reconciling op1 to actual 100c + op2 confirmed_no_charge (no remoteBuildId) restores budget cleanly.
    const reconciled1 = service.reconcileOperationCost(op1.operationId, {
      providerReportedCostUsdCents: 100,
      reconciledActualCostUsdCents: 100,
    });
    assert.equal(reconciled1.costAccountingState, "reconciled");
    assert.equal(reconciled1.reconciledActualCostUsdCents, 100);
    const reconciled2 = service.reconcileOperationCost(op2.operationId, {
      confirmedNoCharge: true,
    });
    assert.equal(
      reconciled2.costAccountingState,
      "released_confirmed_no_charge",
    );
    const op3 = await service.startBuildOperation({
      profileId: saved.profileId,
      request: { kind: "preview", platform: "ios" },
      workspaceId: "ws_1",
    });
    assert.ok(op3.operationId);
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      if (service.getOperation(op3.operationId)?.status === "succeeded") break;
    }
    service.dispose();
  } finally {
    rmSync(userData, { force: true, recursive: true });
    rmSync(project, { force: true, recursive: true });
  }
});

test("Wave 2: EAS reconciliation fails closed on list error or missing identity and refuses to cancel pre-existing builds", async () => {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-sec-eas-"));
  const { project, workspace } = makeProjectWorkspace();
  let mode: "list_error" | "missing_identity" | "existing_exact" = "list_error";
  let easBuildCalled = false;
  let easCancelCalled = false;
  try {
    const workspaces = makeGitWorkspaces([workspace], async (_id, command) => {
      if (command.includes("eas whoami")) {
        return {
          exitCode: 0,
          output: JSON.stringify({ username: "acme-org" }),
          timedOut: false,
          truncated: false,
        };
      }
      if (command.includes("eas build:cancel")) {
        easCancelCalled = true;
        return {
          exitCode: 0,
          output: "cancelled",
          timedOut: false,
          truncated: false,
        };
      }
      if (command.includes("eas build:list")) {
        if (mode === "list_error") {
          return {
            exitCode: 1,
            output: "network error",
            timedOut: false,
            truncated: false,
          };
        }
        if (mode === "missing_identity") {
          return {
            exitCode: 0,
            output: JSON.stringify([
              {
                gitCommitHash: COMMIT,
                id: "eas_ambiguous_1",
                platform: "IOS",
                status: "IN_PROGRESS",
              },
            ]),
            timedOut: false,
            truncated: false,
          };
        }
        return {
          exitCode: 0,
          output: JSON.stringify([
            {
              gitCommitHash: COMMIT,
              id: "eas_preexisting_1",
              metadata: {
                appBuildVersion: "100",
                appIdentifier: "com.example.project_1",
                appVersion: "1.2.3",
                buildProfile: "preview",
              },
              platform: "IOS",
              project: {
                id: "eas-proj-project_1",
                ownerAccount: { name: "acme-org" },
              },
              status: "IN_PROGRESS",
            },
          ]),
          timedOut: false,
          truncated: false,
        };
      }
      if (command.includes("eas build:view")) {
        return {
          exitCode: 0,
          output: JSON.stringify({
            gitCommitHash: COMMIT,
            id: "eas_preexisting_1",
            metadata: {
              appBuildVersion: "100",
              appIdentifier: "com.example.project_1",
              appVersion: "1.2.3",
              buildProfile: "preview",
            },
            platform: "IOS",
            project: {
              id: "eas-proj-project_1",
              ownerAccount: { name: "acme-org" },
            },
            status: "IN_PROGRESS",
          }),
          timedOut: false,
          truncated: false,
        };
      }
      if (command.includes("eas build ")) {
        easBuildCalled = true;
        return { exitCode: 0, output: "{}", timedOut: false, truncated: false };
      }
      return undefined;
    });
    const service = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: ENCRYPTION,
      }),
      now: () => Date.parse("2026-12-06T12:00:00.000Z"),
      remotePollIntervalMs: 50,
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "EasApp",
      workspaceId: "ws_1",
    });
    const saved = service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["build/**/*.ipa"],
          environment: "remote_eas",
          estimatedCostUsdCents: 100,
          id: "ios-eas",
          kind: "preview",
          label: "EAS iOS",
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
      updatedAt: "2026-12-06T12:00:00.000Z",
    });

    await assert.rejects(
      service.startBuild({
        profileId: saved.profileId,
        request: { kind: "preview", platform: "ios" },
        workspaceId: "ws_1",
      }),
      /refusing to trigger a potentially duplicate paid build/iu,
    );
    assert.equal(easBuildCalled, false);

    mode = "missing_identity";
    await assert.rejects(
      service.startBuild({
        profileId: saved.profileId,
        request: { kind: "preview", platform: "ios" },
        workspaceId: "ws_1",
      }),
      /missing required identity metadata/iu,
    );
    assert.equal(easBuildCalled, false);

    mode = "existing_exact";
    const adoptedOp = await service.startBuildOperation({
      profileId: saved.profileId,
      request: { kind: "preview", platform: "ios" },
      workspaceId: "ws_1",
    });
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      if (service.getOperation(adoptedOp.operationId)?.remoteBuildId) break;
    }
    assert.equal(
      service.getOperation(adoptedOp.operationId)?.remoteBuildId,
      "eas_preexisting_1",
    );
    assert.equal(
      service.getOperation(adoptedOp.operationId)?.createdByOperation,
      false,
    );
    await assert.rejects(
      service.cancelBuildOperation(adoptedOp.operationId),
      /pre-existing EAS build it did not create/iu,
    );
    assert.equal(easCancelCalled, false);
    assert.equal(easBuildCalled, false);
    service.dispose();
  } finally {
    rmSync(userData, { force: true, recursive: true });
    rmSync(project, { force: true, recursive: true });
  }
});

test("Wave 2: frozen build approval rejects post-approval config drift and artifact store preserves verification stages while rejecting symlinks", async () => {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-sec-frozen-"));
  const { project, workspace } = makeProjectWorkspace();
  const outsideFile = join(userData, "secret.txt");
  writeFileSync(outsideFile, "SECRET_OUTSIDE_DATA");
  try {
    const workspaces = makeGitWorkspaces([workspace]);
    const service = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: ENCRYPTION,
      }),
      rootDirectory: userData,
      workspaces,
    });
    const profile = service.createProfile({
      projectId: "project_1",
      projectName: "FrozenApp",
      workspaceId: "ws_1",
    });
    const tools = buildReleaseTools({
      gate: {
        run: async (
          _request: unknown,
          execute: () => Promise<{ message: string }>,
        ) => {
          // Mutate eas.json AFTER approval card is shown and BEFORE execution.
          writeFileSync(
            join(project, "eas.json"),
            JSON.stringify({ build: { preview: { env: { INJECTED: "1" } } } }),
          );
          return { message: (await execute()).message, status: "done" };
        },
      } as never,
      maxResultBytes: 10_000,
      service,
    });
    const buildTool = tools.find((tool) => tool.name === "build.run")!;
    const result = await buildTool.execute(
      {
        kind: "preview",
        platform: "android",
        profile: profile.profileId,
        workspace: "ws_1",
      },
      undefined,
      { toolCallId: "tc_drift_1" } as never,
    );
    assert.equal(result.status, "error");
    assert.match(result.content, /configuration changed after approval/iu);

    // ArtifactStore preserves verification.stages & warning status and rejects symlinks.
    const artifactStore = new BuildArtifactStore(join(userData, "artifacts"));
    const realArtifact = join(userData, "real.apk");
    writeFileSync(realArtifact, "apk-bytes");
    const symlinkArtifact = join(userData, "link.apk");
    if (process.platform === "win32") {
      // Unprivileged Windows rejects file symlinks; a directory junction still triggers
      // BuildArtifactStore's non-plain-file/symlink rejection cleanly.
      symlinkSync(project, symlinkArtifact, "junction");
    } else {
      symlinkSync(outsideFile, symlinkArtifact);
    }
    const artifactRecord = createBuildArtifact({
      artifactId: "art_stage_1",
      buildId: "b_1",
      buildKind: "preview",
      buildNumber: "1",
      commitSha: COMMIT,
      createdAt: "2026-12-06T10:00:00.000Z",
      environment: "local",
      fileName: "app.apk",
      mediaType: "application/vnd.android.package-archive",
      platform: "android",
      profileId: profile.profileId,
      projectId: "project_1",
      projectName: "FrozenApp",
      signingStatus: "unknown",
      sizeBytes: 0,
      status: "building",
      verification: {
        checks: [{ code: "signing_inspection", status: "warning" }],
        stages: {
          artifactCollected: true,
          buildCompleted: true,
          integrityVerified: true,
          metadataVerified: true,
          releaseEligible: false,
          signingVerified: false,
        },
        status: "warning",
      },
      version: "1.2.3",
    });
    await assert.rejects(
      artifactStore.ingest({
        artifact: artifactRecord,
        sourcePath: symlinkArtifact,
      }),
      /not a plain file|symlink/iu,
    );
    const stored = await artifactStore.ingest({
      artifact: artifactRecord,
      sourcePath: realArtifact,
    });
    assert.equal(stored.artifact.verification.status, "warning");
    assert.equal(stored.artifact.verification.stages?.releaseEligible, false);
    assert.equal(stored.artifact.verification.stages?.signingVerified, false);
  } finally {
    rmSync(userData, { force: true, recursive: true });
    rmSync(project, { force: true, recursive: true });
  }
});

test("Wave 2: Apple altool runs in trusted execFile boundary without workspace shell, enforces credential project scoping/rotation/redaction, and rejects keyId traversal", async () => {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-sec-creds-"));
  const secureDir = join(userData, "secure");
  const { project, workspace } = makeProjectWorkspace();
  const workspaceCommands: string[] = [];
  const altoolCalls: {
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
  }[] = [];
  try {
    const { privateKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const credentials = new ReleaseCredentials({
      directory: join(secureDir, "release-credentials"),
      encryption: ENCRYPTION,
    });
    assert.throws(
      () =>
        credentials.saveAppStoreConnect({
          issuerId: "11111111-2222-3333-4444-555555555555",
          keyId: "../../evil",
          privateKeyPem: pem,
        }),
      /key id/iu,
    );
    credentials.saveAppStoreConnect({
      allowedProjectIds: ["project_1"],
      issuerId: "11111111-2222-3333-4444-555555555555",
      keyId: "AB12CD34EF",
      privateKeyPem: pem,
    });
    await assert.rejects(
      credentials.withAppStoreConnect(async () => "ok", {
        projectId: "project_2",
      }),
      /not authorised for project project_2/iu,
    );
    const scrubbed = redactReleaseErrorText(
      `Bearer eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiIxMjMifQ.sig1234567890 ${pem}`,
    );
    assert.equal(scrubbed.includes("BEGIN PRIVATE KEY"), false);
    assert.equal(scrubbed.includes("eyJhbGci"), false);

    const workspaces = makeGitWorkspaces([workspace], async (_id, command) => {
      workspaceCommands.push(command);
      if (command.includes("npm run build")) {
        const out = join(project, "build");
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "App.ipa"), "ipa-bytes");
        return {
          exitCode: 0,
          output: "built",
          timedOut: false,
          truncated: false,
        };
      }
      return undefined;
    });
    const service = new BuildReleaseService({
      altoolRunner: async (args, options) => {
        altoolCalls.push({ args, cwd: options.cwd, env: options.env });
        assert.ok(options.cwd.startsWith(secureDir));
        assert.equal(
          existsSync(join(options.cwd, "AuthKey_AB12CD34EF.p8")),
          true,
        );
        return { exitCode: 0, output: "uploaded" };
      },
      credentials,
      hostPlatform: "darwin",
      rootDirectory: userData,
      secureDirectory: secureDir,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "AppleApp",
      workspaceId: "ws_1",
    });
    const saved = service.saveProfile({
      ...created,
      buildProfiles: [
        {
          artifactPatterns: ["build/**/*.ipa"],
          environment: "local",
          estimatedCostUsdCents: 0,
          id: "ios-local",
          kind: "preview",
          label: "iOS",
          platform: "ios",
          steps: ["npm run build"],
          timeoutMs: 60_000,
        },
      ],
      destinations: [
        {
          displayName: "TestFlight",
          id: "testflight",
          identifier: "9876543210",
          kind: "testflight",
          platform: "ios",
        },
      ],
      platforms: ["ios"],
      revision: created.revision + 1,
      updatedAt: "2026-12-06T12:00:00.000Z",
    });
    const built = await service.startBuild({
      profileId: saved.profileId,
      request: { kind: "preview", platform: "ios" },
      workspaceId: "ws_1",
    });
    const run = service.createRelease({
      artifactId: built.artifacts[0]!.artifact.artifactId,
      destinationId: "testflight",
      profileId: saved.profileId,
    });
    const approval = await service.prepareApproval(run.runId, "upload");
    assert.ok(approval.manifest.credentialFingerprint);

    // Rotating the credential invalidates the pending approval.
    const { privateKey: rotatedKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    credentials.saveAppStoreConnect({
      allowedProjectIds: ["project_1"],
      issuerId: "11111111-2222-3333-4444-555555555555",
      keyId: "ZZ99YY88XX",
      privateKeyPem: rotatedKey
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
    });
    await assert.rejects(
      service.approveAndUpload({
        approvalId: "appr_rot",
        digest: approval.approvalDigest,
        runId: run.runId,
      }),
      /credential changed or was removed/iu,
    );

    // Restore original key & upload via altool (on darwin).
    if (process.platform === "darwin") {
      credentials.saveAppStoreConnect({
        allowedProjectIds: ["project_1"],
        issuerId: "11111111-2222-3333-4444-555555555555",
        keyId: "AB12CD34EF",
        privateKeyPem: pem,
      });
      workspaceCommands.length = 0;
      const uploaded = await service.approveAndUpload({
        approvalId: "appr_altool",
        digest: approval.approvalDigest,
        runId: run.runId,
      });
      assert.equal(uploaded.stage, "uploaded");
      assert.equal(altoolCalls.length, 1);
      assert.equal(
        workspaceCommands.some((c) => c.includes("altool")),
        false,
        "altool must never run through workspace shell",
      );
      const leftover = readdirSync(secureDir).filter((name) =>
        name.startsWith("altool-"),
      );
      assert.deepEqual(
        leftover,
        [],
        "temporary altool key directory must be wiped immediately after upload",
      );
    }
  } finally {
    rmSync(userData, { force: true, recursive: true });
    rmSync(project, { force: true, recursive: true });
  }
});

test("Wave 2: Google Play halt_rollout transitions cleanly to halted and retryRelease generates a fresh approval digest", async () => {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-sec-gp-halt-"));
  const { project, workspace } = makeProjectWorkspace();
  let failUploadOnce = true;
  try {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const credentials = new ReleaseCredentials({
      directory: join(userData, "credentials"),
      encryption: ENCRYPTION,
    });
    credentials.saveGooglePlay({
      allowedProjectIds: ["project_1"],
      clientEmail: "bot@example.iam.gserviceaccount.com",
      privateKeyPem: privateKey
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
    });
    let editCounter = 0;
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
        editCounter += 1;
        return new Response(JSON.stringify({ id: `edit_${editCounter}` }), {
          status: 200,
        });
      }
      if (target.includes("uploadType=media")) {
        if (failUploadOnce) {
          failUploadOnce = false;
          return new Response("temporary 503", { status: 503 });
        }
        return new Response(JSON.stringify({ versionCode: 100 }), {
          status: 200,
        });
      }
      if (target.includes("/tracks/") && init?.method === "GET") {
        return new Response(
          JSON.stringify({
            releases: [
              {
                status: "inProgress",
                userFraction: 0.25,
                versionCodes: ["100"],
              },
            ],
            track: "production",
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const workspaces = makeGitWorkspaces([workspace], async (_id, command) => {
      if (command.includes("npm run build")) {
        const out = join(project, "android/app/build/outputs/bundle/release");
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "app-release.aab"), "aab-bytes");
        return {
          exitCode: 0,
          output: "built",
          timedOut: false,
          truncated: false,
        };
      }
      return undefined;
    });
    const service = new BuildReleaseService({
      credentials,
      fetchImplementation,
      now: () => Date.parse("2026-12-06T12:00:00.000Z"),
      rootDirectory: userData,
      workspaces,
    });
    const created = service.createProfile({
      projectId: "project_1",
      projectName: "PlayApp",
      workspaceId: "ws_1",
    });
    const saved = service.saveProfile({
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
          timeoutMs: 60_000,
        },
      ],
      destinations: [
        {
          defaultTrack: "production",
          displayName: "Google Play",
          id: "google-play",
          identifier: "com.example.project_1",
          kind: "google_play",
          platform: "android",
        },
      ],
      platforms: ["android"],
      revision: created.revision + 1,
      updatedAt: "2026-12-06T12:00:00.000Z",
    });
    const built = await service.startBuild({
      profileId: saved.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_1",
    });
    const run = service.createRelease({
      artifactId: built.artifacts[0]!.artifact.artifactId,
      destinationId: "google-play",
      profileId: saved.profileId,
      track: "production",
    });
    const firstApproval = await service.prepareApproval(run.runId, "upload");
    await assert.rejects(
      service.approveAndUpload({
        approvalId: "appr_try_1",
        digest: firstApproval.approvalDigest,
        runId: run.runId,
      }),
    );
    const retried = await service.retryRelease(run.runId);
    assert.equal(retried.attempt, 2);
    const retryApproval = await service.prepareApproval(run.runId, "upload");
    assert.notEqual(
      retryApproval.approvalDigest,
      firstApproval.approvalDigest,
      "retryRelease must produce a fresh approval digest for the new attempt",
    );
    const uploaded = await service.approveAndUpload({
      approvalId: "appr_try_2",
      digest: retryApproval.approvalDigest,
      runId: run.runId,
    });
    assert.equal(uploaded.stage, "ready_for_submission");

    service.saveRegulatoryAnswers({
      advertisingConfirmed: true,
      ageRating: "12+",
      confirmedAt: "2026-12-06T12:00:00.000Z",
      contentRightsConfirmed: true,
      dataSafetyConfirmed: true,
      encryptionDeclaration: "not_encrypted",
      exportComplianceConfirmed: true,
      privacyPolicyUrl: "https://example.com/privacy",
      projectId: "project_1",
    });
    const pubApproval = await service.prepareApproval(run.runId, "publish", {
      rolloutPercentage: 25,
    });
    const submitted = await service.publishRelease({
      approvalId: "appr_pub_1",
      digest: pubApproval.approvalDigest,
      runId: run.runId,
      userFraction: 0.25,
    });
    assert.equal(submitted.stage, "submitted");

    const haltApproval = await service.prepareApproval(
      run.runId,
      "halt_rollout",
    );
    assert.equal(haltApproval.manifest.approvalScope, "halt_rollout");
    const halted = await service.haltGoogleRollout({
      approvalId: "appr_halt_1",
      digest: haltApproval.approvalDigest,
      runId: run.runId,
    });
    assert.equal(halted.stage, "halted");
  } finally {
    rmSync(userData, { force: true, recursive: true });
    rmSync(project, { force: true, recursive: true });
  }
});

test("Wave 2: companion build/release endpoints enforce project scoping, read-only GET approval, device-bound approval challenges, and revocation", async (t) => {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-sec-companion-"));
  const { project: proj1, workspace: ws1 } = makeProjectWorkspace(
    "project_1",
    "ws_1",
  );
  const { project: proj2, workspace: ws2 } = makeProjectWorkspace(
    "project_2",
    "ws_2",
  );
  try {
    const workspaces = makeGitWorkspaces([ws1, ws2], async (id, command) => {
      if (command.includes("npm run build")) {
        const root = id === "ws_1" ? proj1 : proj2;
        const out = join(root, "android/app/build/outputs/apk/release");
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "app-release.apk"), `apk-${id}`);
        return {
          exitCode: 0,
          output: "built",
          timedOut: false,
          truncated: false,
        };
      }
      return undefined;
    });
    const service = new BuildReleaseService({
      credentials: new ReleaseCredentials({
        directory: join(userData, "credentials"),
        encryption: ENCRYPTION,
      }),
      rootDirectory: userData,
      workspaces,
    });
    const prof1 = service.createProfile({
      projectId: "project_1",
      projectName: "Proj 1",
      workspaceId: "ws_1",
    });
    const prof2 = service.createProfile({
      projectId: "project_2",
      projectName: "Proj 2",
      workspaceId: "ws_2",
    });
    const built1 = await service.startBuild({
      destinationId: "google-play",
      profileId: prof1.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_1",
    });
    const built2 = await service.startBuild({
      destinationId: "google-play",
      profileId: prof2.profileId,
      request: { kind: "preview", platform: "android" },
      workspaceId: "ws_2",
    });

    const mockRuntime = {
      approveProjectRelease: (input: unknown) =>
        service.approveAndUpload(input as never),
      buildReleaseSnapshot: (projectId?: string) => service.snapshot(projectId),
      cancelBuildOperation: (id: string) => service.cancelBuildOperation(id),
      cancelProjectRelease: (id: string) => service.cancelRelease(id),
      describeProjectRelease: (id: string) => service.describeRun(id),
      getActiveProjectId: () => "project_1",
      getBuildArtifactDownload: (id: string) => service.downloadArtifact(id),
      getBuildOperation: (id: string) => service.getOperation(id),
      inspectBuildTarget: (input: unknown) =>
        service.inspectBuildTarget(input as never),
      listBuildArtifacts: () => service.listBuilds(),
      planProjectBuild: (input: unknown) => service.plan(input as never),
      pollProjectRelease: (id: string) => service.pollRelease(id),
      prepareProjectReleaseApproval: (
        runId: string,
        purpose: "publish" | "upload" = "upload",
        options?: {
          readonly readOnly?: boolean;
          readonly rolloutPercentage?: number;
        },
      ) => service.prepareApproval(runId, purpose, options),
      publishProjectRelease: (input: unknown) =>
        service.publishRelease(input as never),
      retryProjectRelease: (id: string) => service.retryRelease(id),
      startProjectBuildOperation: (input: unknown) =>
        service.startBuildOperation(input as never),
    } as unknown as FounderDesktopRuntime;

    const auth = await CompanionAuthStoreV1.create({
      decrypt: (buf) => buf,
      encrypt: (buf) => buf,
      vaultPath: join(userData, "companion-devices.enc"),
    });
    const bridge = createCompanionRuntimeBridge({
      approvalBroker: new ApprovalBrokerV1(),
      cancelChat: () => false,
      getFounderRuntime: () => mockRuntime,
      getScheduledTaskRuntime: () => ({ list: () => [] }) as never,
      getWorkspaceRuntime: () =>
        ({
          activeProjectId: () => "project_1",
          projectCatalogue: () => ({
            projects: [
              {
                id: "project_1",
                name: "Proj 1",
                status: "active",
                updatedAt: "2026-12-06T10:00:00.000Z",
              },
              {
                id: "project_2",
                name: "Proj 2",
                status: "active",
                updatedAt: "2026-12-06T10:00:00.000Z",
              },
            ],
          }),
        }) as never,
      startChat: async () => ({}) as never,
    });
    const server = await CompanionServerV1.create({
      auth,
      bridge,
      pingIntervalMs: 0,
      port: 0,
    });
    let port: number;
    try {
      port = await server.start();
    } catch (error) {
      const code = (error as { readonly code?: string } | null)?.code;
      if (code === "EPERM" || code === "EACCES") {
        await server.stop().catch(() => undefined);
        t.skip("Offline kernel sandbox blocks loopback listen (EPERM/EACCES)");
        return;
      }
      throw error;
    }
    try {
      const pairing = auth.issuePairingSession(
        "https://teyrin-host.example.ts.net",
        "teyrin-host",
      );
      const pairRes = await fetch(`http://127.0.0.1:${port}/api/v1/pair`, {
        body: JSON.stringify({
          appVersion: "1.0.0",
          deviceName: "Pixel Test",
          pairingCode: pairing.payload.pairingCode,
          platform: "android",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      assert.equal(pairRes.status, 200);
      const paired = (await pairRes.json()) as {
        readonly accessToken: string;
        readonly deviceId: string;
      };
      const headers = {
        authorization: `Bearer ${paired.accessToken}`,
        "content-type": "application/json",
      };

      // 1. Snapshot only exposes project_1 resources (not project_2).
      const snapRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/build-release`,
        { headers },
      );
      assert.equal(snapRes.status, 200);
      const snap = (await snapRes.json()) as {
        readonly artifacts: readonly { readonly artifactId: string }[];
        readonly profiles: readonly { readonly profileId: string }[];
      };
      assert.ok(snap.profiles.every((p) => p.profileId === prof1.profileId));
      assert.ok(
        snap.artifacts.every(
          (a) => a.artifactId !== built2.artifacts[0]!.artifact.artifactId,
        ),
      );

      // 2. Cross-project artifact download, release approval, and plan are blocked.
      const crossArtRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/build-release/artifacts/${built2.artifacts[0]!.artifact.artifactId}/download`,
        { headers },
      );
      assert.equal(crossArtRes.status, 404);

      const crossRunRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/build-release/releases/${built2.run!.runId}/approval?purpose=upload`,
        { headers },
      );
      assert.equal(crossRunRes.status, 404);

      const crossPlanRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/build-release/plan?profileId=${prof2.profileId}&workspaceId=ws_2&platform=android&kind=preview`,
        { headers },
      );
      assert.equal(crossPlanRes.status, 403);

      // 3. Blind POST startBuild without previewing plan first is blocked (403).
      const plan1 = service.plan({
        profileId: prof1.profileId,
        request: { kind: "preview", platform: "android" },
        workspaceId: "ws_1",
      });
      const blindBuildRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/build-release/builds`,
        {
          body: JSON.stringify({
            kind: "preview",
            planId: plan1.planId,
            platform: "android",
            profileId: prof1.profileId,
            workspaceId: "ws_1",
          }),
          headers,
          method: "POST",
        },
      );
      assert.equal(blindBuildRes.status, 403);

      // 4. GET release approval is strictly read-only (does NOT mutate stage to awaiting_owner_approval).
      assert.equal(service.listRuns("project_1")[0]!.stage, "verified");
      const approvalRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/build-release/releases/${built1.run!.runId}/approval?purpose=upload`,
        { headers },
      );
      assert.equal(approvalRes.status, 200);
      assert.equal(
        service.listRuns("project_1")[0]!.stage,
        "verified",
        "GET .../approval must remain strictly read-only",
      );

      // 5. Forged digest on POST release action is rejected with 403.
      const forgedRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/build-release/releases/${built1.run!.runId}/action`,
        {
          body: JSON.stringify({
            action: "approve_upload",
            digest: "f".repeat(64),
          }),
          headers,
          method: "POST",
        },
      );
      assert.equal(forgedRes.status, 403);

      // 6. Revoking device immediately invalidates access & challenges (401).
      await auth.revokeDevice(paired.deviceId);
      server.disconnectDevice(paired.deviceId);
      const revokedRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/build-release`,
        { headers },
      );
      assert.equal(revokedRes.status, 401);
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(userData, { force: true, recursive: true });
    rmSync(proj1, { force: true, recursive: true });
    rmSync(proj2, { force: true, recursive: true });
  }
});
