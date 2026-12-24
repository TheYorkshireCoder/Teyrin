/* eslint-disable @typescript-eslint/no-explicit-any -- HTTP response bodies are untyped JSON in these tests. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type * as CollabProtocolModule from "@teyrin/collab-protocol" with {
  "resolution-mode": "import",
};
import type { CollabProjectResourceGrantsV1 } from "@teyrin/collab-protocol" with {
  "resolution-mode": "import",
};

import {
  analyzeSql,
  branchMatchesGlob,
  confineToWorkspace,
  evaluateCollaboratorAction,
  isPersonalOrHostTool,
  isProtectedBranchName,
  validateCollabGrants,
} from "../src/main/collab-grants.js";
import {
  CollabHostService,
  buildInviteLink,
  redactCollabSecrets,
  type CollabExternalExecutorV1,
  type CollabExternalRequestV1,
  type CollabSandboxExecutorV1,
  type CollabSandboxRequestV1,
  type CollabSandboxResultV1,
} from "../src/main/collab-host.js";

type CollabProtocol = typeof CollabProtocolModule;

const TEST_SCOPE = {
  tenantId: "tenant_personal",
  userId: "owner_1",
  workspaceId: "workspace_default",
} as const;

const PROJECT_ID = "proj_acme";
const HOST_SECRET = ["sk", "host", "SECRET", "0123456789abcdefABCDEF"].join(
  "-",
);
const HOST_GITHUB_TOKEN = ["ghp", "hostGithubTokenABCDEFGHIJKLMNOPQRSTUV"].join(
  "_",
);
const GUEST_KEY = ["sk", "guest", "LIVE", "0123456789abcdefABCDEF"].join("-");

const GRANTS: CollabProjectResourceGrantsV1 = {
  github: {
    repository: "acme/app",
    allowedBranchGlobs: ["collab/*"],
    protectDefaultBranch: true,
  },
  cloudflare: {
    projectName: "acme-web",
    allowPreviewDeploy: true,
    allowProductionDeploy: false,
  },
  supabase: {
    projectRef: "abcdefghij",
    allowDevBranch: true,
    allowProductionWrite: false,
  },
  codingSandbox: { workspaceId: "ws_acme", readOnly: false },
  personalConnectorsAllowed: false,
};

function createTestEncryption() {
  return {
    available: () => true,
    encrypt: (plaintext: string) => Buffer.from(`enc:${plaintext}`, "utf8"),
    decrypt: (encrypted: Buffer) => {
      const raw = encrypted.toString("utf8");
      if (!raw.startsWith("enc:")) throw new Error("Invalid test ciphertext");
      return raw.slice(4);
    },
  };
}

class FakeSandbox implements CollabSandboxExecutorV1 {
  public readonly calls: CollabSandboxRequestV1[] = [];
  public behavior?: (
    request: CollabSandboxRequestV1,
  ) => Promise<CollabSandboxResultV1>;

  public async execute(
    request: CollabSandboxRequestV1,
  ): Promise<CollabSandboxResultV1> {
    this.calls.push(request);
    if (this.behavior) return this.behavior(request);
    switch (request.tool) {
      case "code.read":
        return {
          output: await readFile(request.resolvedPath as string, "utf8"),
        };
      case "code.edit": {
        const content = String(request.arguments.content ?? "");
        await writeFile(request.resolvedPath as string, content, "utf8");
        return {
          output: "edited",
          diff: {
            path: String(request.arguments.path),
            unifiedDiff: `--- a\n+++ b\n+${content}`,
            checkpointId: "chk_1",
          },
        };
      }
      case "code.test":
        request.onOutput({ stream: "stdout", text: "PASS src/app.test.ts\n" });
        return { output: "1 passed" };
      case "git.commit":
        return { output: "committed abc123" };
      default:
        return { output: `${request.tool} ok` };
    }
  }
}

class FakeExternal implements CollabExternalExecutorV1 {
  public readonly calls: CollabExternalRequestV1[] = [];

  public async execute(
    request: CollabExternalRequestV1,
  ): Promise<{ output: string }> {
    this.calls.push(request);
    return { output: `${request.tool} done` };
  }
}

interface Guest {
  readonly token: string;
  readonly memberId: string;
  readonly inviteId: string;
  readonly rawToken: string;
}

async function setup(
  options: {
    readonly grants?: CollabProjectResourceGrantsV1;
    readonly readOnly?: boolean;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "teyrin-collab-sec-"));
  const workspace = join(dir, "workspace");
  const sibling = join(dir, "workspace-sibling");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(sibling, { recursive: true });
  await writeFile(join(workspace, "src", "app.ts"), "export const a = 1;\n");
  await writeFile(join(workspace, ".env"), `KEY=${HOST_SECRET}\n`);
  await writeFile(join(sibling, "secret.txt"), "sibling secret");
  await writeFile(join(dir, "secret.txt"), "parent secret");

  let clock = Date.parse("2026-11-27T10:00:00.000Z");
  const sandbox = new FakeSandbox();
  const external = new FakeExternal();
  const changes: string[] = [];
  const keyProvider = {
    getProfileKey: () => ({
      key: Buffer.alloc(32, 7),
      keyId: "collab-host-v1",
    }),
  };
  const create = () =>
    CollabHostService.create({
      userDataDirectory: dir,
      scope: TEST_SCOPE,
      ownerDisplayName: "Harry",
      encryption: createTestEncryption(),
      keyProvider,
      sandboxExecutor: sandbox,
      externalExecutor: external,
      now: () => new Date(clock),
      onChanged: (change) =>
        changes.push(`${change.projectId}:${change.reason}`),
    });
  let service = await create();
  let address = await service.startServer();
  const grants =
    options.grants ??
    ({
      ...GRANTS,
      codingSandbox: {
        workspaceId: "ws_acme",
        readOnly: options.readOnly === true,
      },
    } satisfies CollabProjectResourceGrantsV1);
  const share = await service.createOrUpdateShare({
    projectId: PROJECT_ID,
    projectName: "Acme App",
    hostingMode: "pc_live",
    hostUrl: address.url,
    grants,
    workspaceRoot: workspace,
  });
  const transcript: string[] = [];

  async function request(
    token: string | undefined,
    method: string,
    path: string,
    body?: unknown,
  ) {
    const response = await fetch(`${address.url}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    transcript.push(text);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text) as Record<string, any>;
    } catch {
      // Non-JSON (SSE) responses are only kept as text.
    }
    return { status: response.status, json, text };
  }

  async function joinGuest(
    role: "viewer" | "editor" | "trusted_collaborator",
    name = "Sam",
  ): Promise<Guest> {
    const { rawToken, invite } = await service.createInvite({
      projectId: PROJECT_ID,
      role,
      expiresInHours: 24,
      label: `${name} (${role})`,
    });
    const response = await request(undefined, "POST", "/api/collab/join", {
      inviteToken: rawToken,
      displayName: name,
    });
    assert.equal(response.status, 200, response.text);
    return {
      token: response.json.sessionToken as string,
      memberId: response.json.member.id as string,
      inviteId: invite.id,
      rawToken,
    };
  }

  const roomPath = (suffix: string) =>
    `/api/collab/rooms/${share.roomId}/${suffix}`;
  const callTool = (
    token: string,
    tool: string,
    args: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) =>
    request(token, "POST", roomPath("tools"), {
      tool,
      arguments: args,
      ...extra,
    });

  return {
    dir,
    workspace,
    sibling,
    sandbox,
    external,
    changes,
    share,
    transcript,
    request,
    join: joinGuest,
    callTool,
    roomPath,
    get service() {
      return service;
    },
    get address() {
      return address;
    },
    advance(ms: number) {
      clock += ms;
    },
    async restart() {
      await service.close();
      service = await create();
      address = await service.startServer();
    },
    async cleanup() {
      await service.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

type Context = Awaited<ReturnType<typeof setup>>;

/** Rule 1 sweep: nothing the host holds may show up in any guest-visible byte. */
function assertNoLeaks(ctx: Context, guests: readonly Guest[] = []): void {
  const everything = ctx.transcript.join("\n");
  assert.ok(!everything.includes(HOST_SECRET), "host API key leaked");
  assert.ok(
    !everything.includes(HOST_GITHUB_TOKEN),
    "host GitHub token leaked",
  );
  assert.ok(!everything.includes(ctx.dir), "host filesystem path leaked");
  assert.ok(
    !everything.includes(JSON.stringify(ctx.dir).slice(1, -1)),
    "host filesystem path leaked (escaped)",
  );
  assert.ok(!everything.includes("tokenHash"), "invite hash leaked");
  assert.ok(!everything.includes("enc:"), "encryption material leaked");
  for (const guest of guests) {
    assert.ok(
      !everything.includes(
        createHash("sha256").update(guest.token).digest("hex"),
      ),
      "session hash leaked",
    );
  }
}

async function readSseUntil(
  response: Response,
  done: (text: string) => boolean,
  timeoutMs = 4_000,
): Promise<string> {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), 250),
      ),
    ]);
    if (next.value) text += decoder.decode(next.value, { stream: true });
    if (done(text)) break;
    if (next.done && text.length > 0 && done(text)) break;
  }
  await reader.cancel().catch(() => undefined);
  return text;
}

async function sseStreamEnds(
  response: Response,
  timeoutMs = 3_000,
): Promise<boolean> {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = await Promise.race([
      reader.read(),
      new Promise<"tick">((resolve) => setTimeout(() => resolve("tick"), 200)),
    ]);
    if (next !== "tick" && next.done) return true;
  }
  await reader.cancel().catch(() => undefined);
  return false;
}

// ============================================================================
// Stage C5: scoped policy engine (pure)
// ============================================================================

test("C5 policy: personal connectors, memory, Private Vault and host settings are always denied for every role", () => {
  const tools = [
    "gmail.send",
    "gmail.search",
    "google.calendar.create_event",
    "google.drive.read",
    "outlook.send_mail",
    "microsoft.graph.query",
    "sharepoint.list",
    "notion.search",
    "memory.write",
    "privateVault.open",
    "private_vault.unlock",
    "settings.update",
    "secrets.read",
    "host.keychain.dump",
  ];
  for (const role of ["viewer", "editor", "trusted_collaborator"] as const) {
    for (const actionKind of tools) {
      const result = evaluateCollaboratorAction({
        role,
        grants: GRANTS,
        actionKind,
        target: "anything",
      });
      assert.equal(result.decision, "deny", `${role}/${actionKind}`);
      assert.equal(result.httpStatus, 403);
      assert.equal(isPersonalOrHostTool(actionKind), true);
    }
  }
  // Unknown tools fail closed too, and missing grants grant nothing.
  assert.equal(
    evaluateCollaboratorAction({
      role: "trusted_collaborator",
      grants: GRANTS,
      actionKind: "browser.navigate",
    }).decision,
    "deny",
  );
  assert.equal(
    evaluateCollaboratorAction({
      role: "trusted_collaborator",
      grants: undefined,
      actionKind: "git.push",
      target: "acme/app",
      branch: "collab/x",
    }).decision,
    "deny",
  );
});

test("C5 policy: GitHub is bound to one repository; protected branches always need the host", () => {
  const base = {
    grants: GRANTS,
    actionKind: "git.push",
    target: "acme/app",
  } as const;
  const trusted = (branch: string, extra: object = {}) =>
    evaluateCollaboratorAction({
      ...base,
      role: "trusted_collaborator",
      branch,
      ...extra,
    });

  assert.equal(trusted("collab/fix-login").decision, "allow");
  assert.equal(trusted("refs/heads/collab/fix-login").decision, "allow");
  assert.equal(trusted("main").decision, "require_host_approval");
  assert.equal(trusted("master").decision, "require_host_approval");
  assert.equal(trusted("refs/heads/main").decision, "require_host_approval");
  assert.equal(trusted("MAIN").decision, "require_host_approval");
  assert.equal(trusted("feature/other").decision, "require_host_approval");
  assert.equal(
    trusted("collab/fix-login", { force: true }).decision,
    "require_host_approval",
  );
  assert.equal(trusted("collab/../main").decision, "deny");
  assert.equal(trusted("refs/tags/v1").decision, "deny");
  assert.equal(trusted("").decision, "deny");
  assert.equal(
    evaluateCollaboratorAction({
      ...base,
      role: "trusted_collaborator",
      target: "acme/other",
      branch: "collab/x",
    }).decision,
    "deny",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...base,
      role: "trusted_collaborator",
      target: "evil/app",
      branch: "collab/x",
    }).decision,
    "deny",
  );
  assert.equal(
    evaluateCollaboratorAction({ ...base, role: "editor", branch: "collab/x" })
      .decision,
    "require_host_approval",
  );
  assert.equal(
    evaluateCollaboratorAction({ ...base, role: "editor", branch: "main" })
      .decision,
    "require_host_approval",
  );
  assert.equal(
    evaluateCollaboratorAction({ ...base, role: "viewer", branch: "collab/x" })
      .decision,
    "deny",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...base,
      role: "trusted_collaborator",
      actionKind: "github.create_pr",
      branch: "collab/x",
    }).decision,
    "require_host_approval",
  );
});

test("C5 policy: Cloudflare previews auto-approve for trusted only; production always needs the host", () => {
  const input = {
    grants: GRANTS,
    actionKind: "cloudflare.deploy",
    target: "acme-web",
  } as const;
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      role: "trusted_collaborator",
      environment: "preview",
    }).decision,
    "allow",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      role: "trusted_collaborator",
      environment: "production",
    }).decision,
    "require_host_approval",
  );
  assert.equal(
    evaluateCollaboratorAction({ ...input, role: "trusted_collaborator" })
      .decision,
    "require_host_approval",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      role: "editor",
      environment: "preview",
    }).decision,
    "require_host_approval",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      role: "viewer",
      environment: "preview",
    }).decision,
    "deny",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      role: "trusted_collaborator",
      target: "other-site",
      environment: "preview",
    }).decision,
    "deny",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      role: "trusted_collaborator",
      environment: "staging",
    }).decision,
    "deny",
  );
  const noPreview: CollabProjectResourceGrantsV1 = {
    ...GRANTS,
    cloudflare: {
      projectName: "acme-web",
      allowPreviewDeploy: false,
      allowProductionDeploy: false,
    },
  };
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      grants: noPreview,
      role: "trusted_collaborator",
      environment: "preview",
    }).decision,
    "require_host_approval",
  );
});

test("C5 policy: Supabase blocks destructive SQL and production writes from auto-approval", () => {
  const input = {
    grants: GRANTS,
    actionKind: "supabase.migrate",
    target: "abcdefghij",
    environment: "dev_branch",
  } as const;
  const trusted = (sql: string, environment: string = "dev_branch") =>
    evaluateCollaboratorAction({
      ...input,
      role: "trusted_collaborator",
      sql,
      environment,
    });

  assert.equal(
    trusted("ALTER TABLE todos ADD COLUMN done boolean DEFAULT false;")
      .decision,
    "allow",
  );
  assert.equal(
    trusted("INSERT INTO notes (body) VALUES ('please drop table later');")
      .decision,
    "allow",
  );
  assert.equal(
    trusted("INSERT INTO t VALUES (1) ON CONFLICT DO NOTHING;").decision,
    "allow",
  );
  assert.equal(trusted("DELETE FROM todos WHERE id = 4;").decision, "allow");
  assert.equal(
    trusted("ALTER TABLE todos ADD COLUMN done boolean;", "production")
      .decision,
    "require_host_approval",
  );

  const destructive = [
    "DROP TABLE todos;",
    "drop schema public cascade;",
    "TRUNCATE todos;",
    "DELETE FROM todos;",
    "DELETE FROM todos WHERE true;",
    "DELETE FROM todos WHERE 1=1;",
    "UPDATE todos SET done = true;",
    "ALTER ROLE postgres WITH PASSWORD 'x';",
    "ALTER SYSTEM SET max_connections = 1;",
    "GRANT ALL ON todos TO anon;",
    "REVOKE ALL ON todos FROM anon;",
    "CREATE ROLE evil LOGIN;",
    "SELECT 1; /* ok */ DR/**/OP TABLE x; ",
    "select 1;\n-- harmless\nDROP TABLE x",
    "DO $$ BEGIN EXECUTE 'DROP TABLE secrets'; END $$;",
    "COPY t TO PROGRAM 'curl evil';",
  ];
  for (const sql of destructive) {
    const result = trusted(sql);
    if (/DR\/\*\*\/OP/.test(sql)) {
      // Comments are whitespace to Postgres, so this is not a DROP statement at all.
      assert.equal(result.decision, "allow", sql);
      continue;
    }
    assert.equal(result.decision, "require_host_approval", sql);
    assert.ok((result.destructiveSql ?? []).length > 0, sql);
    assert.equal(analyzeSql(sql).destructive, true, sql);
  }
  assert.equal(
    evaluateCollaboratorAction({ ...input, role: "editor", sql: "SELECT 1" })
      .decision,
    "require_host_approval",
  );
  assert.equal(
    evaluateCollaboratorAction({ ...input, role: "viewer", sql: "SELECT 1" })
      .decision,
    "deny",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      role: "trusted_collaborator",
      sql: "SELECT 1",
      target: "zzzzzzzzzz",
    }).decision,
    "deny",
  );
  assert.equal(
    evaluateCollaboratorAction({
      ...input,
      role: "trusted_collaborator",
      sql: "  ",
    }).decision,
    "deny",
  );
});

test("C5 policy: sandbox paths are confined to the single bound workspace (traversal, siblings, symlinks, secrets)", async () => {
  const ctx = await setup();
  try {
    const ok = confineToWorkspace(ctx.workspace, "src/app.ts");
    assert.equal(ok.ok, true);
    assert.equal(confineToWorkspace(ctx.workspace, ".").ok, true);
    assert.equal(
      confineToWorkspace(ctx.workspace, "new-folder/new-file.ts").ok,
      true,
    );

    for (const bad of [
      "../secret.txt",
      "src/../../secret.txt",
      "..\\secret.txt",
      join(ctx.dir, "secret.txt"),
      join(ctx.sibling, "secret.txt"),
      `${ctx.workspace}-sibling`,
      "C:\\Windows\\System32",
      "/etc/passwd",
      "src/\0evil",
      ".env",
      ".env.production",
      ".git/config",
      "keys/server.pem",
      ".ssh/id_rsa",
    ]) {
      assert.equal(confineToWorkspace(ctx.workspace, bad).ok, false, bad);
    }
    assert.equal(confineToWorkspace(ctx.workspace, ".env.example").ok, true);
    assert.equal(confineToWorkspace(undefined, "src/app.ts").ok, false);
    assert.equal(confineToWorkspace("relative/root", "src/app.ts").ok, false);

    let linked = false;
    try {
      await symlink(
        ctx.sibling,
        join(ctx.workspace, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
      linked = true;
    } catch {
      // Creating links needs privileges on some Windows setups.
    }
    if (linked) {
      assert.equal(
        confineToWorkspace(ctx.workspace, "escape/secret.txt").ok,
        false,
      );
      assert.equal(confineToWorkspace(ctx.workspace, "escape").ok, false);
    }
  } finally {
    await ctx.cleanup();
  }
});

test("C5 policy: local branch helpers match the protocol package and grants are validated by it", async () => {
  const protocol = await import("@teyrin/collab-protocol");
  for (const branch of [
    "main",
    "master",
    "refs/heads/main",
    "Main",
    "collab/x",
    "feature/main",
    "develop",
  ]) {
    assert.equal(
      isProtectedBranchName(branch),
      protocol.isProtectedBranch(branch),
      branch,
    );
  }
  for (const [branch, glob] of [
    ["collab/x", "collab/*"],
    ["collab/x/y", "collab/*"],
    ["collab/x/y", "collab/**"],
    ["main", "collab/*"],
    ["feature/a", "feature/*"],
    ["refs/heads/collab/q", "collab/*"],
  ] as const) {
    assert.equal(
      branchMatchesGlob(branch, glob),
      protocol.matchesBranchGlob(branch, glob),
      `${branch} ~ ${glob}`,
    );
  }
  await assert.rejects(
    validateCollabGrants({ ...GRANTS, personalConnectorsAllowed: true }),
  );
  await assert.rejects(
    validateCollabGrants({
      ...GRANTS,
      github: {
        repository: "acme/app",
        allowedBranchGlobs: ["*"],
        protectDefaultBranch: true,
      },
    }),
  );
  assert.deepEqual(await validateCollabGrants(GRANTS), GRANTS);
});

// ============================================================================
// Rule 5: loopback binding, invite hashing, join
// ============================================================================

test("Rule 5: the bridge refuses every non-loopback bind and listens on 127.0.0.1 only", async () => {
  const ctx = await setup();
  try {
    assert.equal(ctx.address.host, "127.0.0.1");
    assert.match(ctx.address.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    for (const host of [
      "0.0.0.0",
      "::",
      "192.168.1.20",
      "localhost",
      "example.com",
      "",
    ]) {
      await assert.rejects(
        ctx.service.startServer({ host }),
        (error: Error) => (error as { code?: string }).code === "non_loopback",
        `bind ${host}`,
      );
    }
    const health = await ctx.request(undefined, "GET", "/api/collab/health");
    assert.equal(health.status, 200);
    // Invite links must be https unless they point at localhost.
    assert.throws(() =>
      buildInviteLink({
        relayUrl: "http://relay.example.com",
        roomId: "room_1",
        rawToken: "tyi_x",
      }),
    );
    assert.throws(() =>
      buildInviteLink({ roomId: "room_1", rawToken: "tyi_x" }),
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 1/5: invites store only the SHA-256 hash, the link keeps the raw token in the fragment, and it survives restart", async () => {
  const ctx = await setup();
  try {
    const { rawToken, link, invite } = await ctx.service.createInvite({
      projectId: PROJECT_ID,
      role: "editor",
      expiresInHours: 2,
      label: "Sam",
    });
    const protocol = await import("@teyrin/collab-protocol");
    assert.match(rawToken, /^tyi_/);
    const linkParams = new URLSearchParams(link.split("#")[1]);
    assert.equal(linkParams.get("token"), rawToken);
    assert.equal(linkParams.get("room"), ctx.share.roomId);
    assert.equal(linkParams.get("host"), ctx.address.url);
    assert.ok(link.includes(ctx.share.roomId));
    assert.ok(
      !link.split("#")[0]?.includes(rawToken),
      "token must not be in the path or query",
    );
    assert.equal(
      buildInviteLink({
        relayUrl: "https://relay.example.com",
        hostUrl: "https://host.example.com",
        roomId: "room_1",
        rawToken: "tyi_abc",
      }),
      "https://relay.example.com/#relay=https%3A%2F%2Frelay.example.com&host=https%3A%2F%2Fhost.example.com&room=room_1&token=tyi_abc",
    );

    const stateJson = JSON.stringify(ctx.service.getState(PROJECT_ID));
    assert.ok(!stateJson.includes(rawToken));
    assert.ok(!stateJson.includes(protocol.hashInviteToken(rawToken)));
    assert.equal(invite.role, "editor");

    // Read the encrypted database directly with the same key.
    await ctx.service.close();
    const { LocalStateStore } = await import("@teyrin/local-state");
    const store = new LocalStateStore({
      databasePath: join(ctx.dir, "secure", "collab-host.sqlite"),
      keyProvider: {
        getProfileKey: () => ({
          key: Buffer.alloc(32, 7),
          keyId: "collab-host-v1",
        }),
      },
      profileId: "collab-host-v1",
    });
    const persisted = JSON.stringify(
      store.readCurrent("collab_host_v1", TEST_SCOPE, "state")?.payload,
    );
    store.close();
    assert.ok(
      persisted.includes(protocol.hashInviteToken(rawToken)),
      "hash is stored",
    );
    assert.ok(!persisted.includes(rawToken), "raw token is never stored");
    const dbBytes = await readFile(
      join(ctx.dir, "secure", "collab-host.sqlite"),
    );
    assert.ok(!dbBytes.includes(Buffer.from(rawToken)));

    // Restart: the hash alone is enough to redeem the invite.
    await ctx.restart();
    const joined = await ctx.request(undefined, "POST", "/api/collab/join", {
      inviteToken: rawToken,
      displayName: "Sam",
    });
    assert.equal(joined.status, 200, joined.text);
    assert.equal(joined.json.member.role, "editor");
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 2/5: join fails closed for unknown, expired and revoked tokens and never lets the guest pick a role", async () => {
  const ctx = await setup();
  try {
    const bad = await ctx.request(undefined, "POST", "/api/collab/join", {
      inviteToken: "tyi_nope",
      displayName: "X",
    });
    assert.equal(bad.status, 401);

    const { rawToken } = await ctx.service.createInvite({
      projectId: PROJECT_ID,
      role: "viewer",
      expiresInHours: 1,
    });
    const escalate = await ctx.request(undefined, "POST", "/api/collab/join", {
      inviteToken: rawToken,
      displayName: "Mallory",
      role: "trusted_collaborator",
    });
    assert.equal(escalate.status, 400);
    const asGrants = await ctx.request(undefined, "POST", "/api/collab/join", {
      inviteToken: rawToken,
      displayName: "Mallory",
      grants: { personalConnectorsAllowed: true },
    });
    assert.equal(asGrants.status, 400);
    const joined = await ctx.request(undefined, "POST", "/api/collab/join", {
      inviteToken: rawToken,
      displayName: "Mallory",
    });
    assert.equal(joined.status, 200);
    assert.equal(
      joined.json.member.role,
      "viewer",
      "role comes only from the invite",
    );

    ctx.advance(2 * 3_600_000);
    const expired = await ctx.request(undefined, "POST", "/api/collab/join", {
      inviteToken: rawToken,
      displayName: "Late",
    });
    assert.equal(expired.status, 401);
    const sessionAfterExpiry = await ctx.request(
      joined.json.sessionToken,
      "GET",
      ctx.roomPath("sync"),
    );
    assert.equal(
      sessionAfterExpiry.status,
      401,
      "sessions end with their invite",
    );

    const second = await ctx.service.createInvite({
      projectId: PROJECT_ID,
      role: "editor",
      expiresInHours: 5,
    });
    await ctx.service.revokeInvite(PROJECT_ID, second.invite.id);
    const revoked = await ctx.request(undefined, "POST", "/api/collab/join", {
      inviteToken: second.rawToken,
      displayName: "Nope",
    });
    assert.equal(revoked.status, 401);

    const noAuth = await ctx.request(undefined, "GET", ctx.roomPath("sync"));
    assert.equal(noAuth.status, 401);
    const wrongRoom = await ctx.request(
      joined.json.sessionToken,
      "GET",
      "/api/collab/rooms/room_other/sync",
    );
    assert.equal(wrongRoom.status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 5: revoking an invite is instant: 401 on the next call and live streams are cut", async () => {
  const ctx = await setup();
  try {
    const guest = await ctx.join("editor");
    assert.equal(
      (await ctx.request(guest.token, "GET", ctx.roomPath("sync"))).status,
      200,
    );
    const stream = await fetch(`${ctx.address.url}${ctx.roomPath("events")}`, {
      headers: { authorization: `Bearer ${guest.token}` },
    });
    assert.equal(stream.status, 200);
    assert.match(
      stream.headers.get("content-type") ?? "",
      /text\/event-stream/,
    );

    await ctx.service.revokeInvite(PROJECT_ID, guest.inviteId);
    assert.equal(await sseStreamEnds(stream), true, "stream closed on revoke");
    for (const call of [
      () => ctx.request(guest.token, "GET", ctx.roomPath("sync")),
      () => ctx.callTool(guest.token, "code.read", { path: "src/app.ts" }),
      () =>
        ctx.request(guest.token, "POST", ctx.roomPath("events"), {
          text: "hi",
        }),
    ]) {
      assert.equal((await call()).status, 401);
    }
    const share = ctx.service.getProjectShare(PROJECT_ID);
    assert.equal(
      share?.members.find((m) => m.id === guest.memberId)?.removed,
      true,
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 5/6: Pause Live Host answers 503, tells and disconnects streams, aborts runs, and resume restores service", async () => {
  const ctx = await setup();
  try {
    const guest = await ctx.join("editor");
    const stream = await fetch(`${ctx.address.url}${ctx.roomPath("events")}`, {
      headers: { authorization: `Bearer ${guest.token}` },
    });
    let sawAbort = false;
    ctx.sandbox.behavior = (request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => {
          sawAbort = true;
          reject(new Error("aborted"));
        });
      });
    const pending = await ctx.service.createInvite({
      projectId: PROJECT_ID,
      role: "viewer",
      expiresInHours: 1,
    });
    const running = ctx.callTool(guest.token, "code.test", {});
    await new Promise((resolve) => setTimeout(resolve, 100));

    await ctx.service.pauseLiveHost(PROJECT_ID, true);
    const text = await readSseUntil(stream, (t) => t.includes('"paused"'));
    assert.ok(
      text.includes("host.status_changed") &&
        text.includes('"status":"paused"'),
    );
    assert.equal(ctx.service.getProjectShare(PROJECT_ID)?.hostStatus, "paused");
    const paused = await running;
    assert.equal(paused.status, 409);
    assert.equal(sawAbort, true);

    for (const call of [
      () => ctx.request(guest.token, "GET", ctx.roomPath("sync")),
      () => ctx.callTool(guest.token, "code.read", { path: "src/app.ts" }),
      () =>
        ctx.request(guest.token, "POST", ctx.roomPath("events"), {
          text: "hi",
        }),
      () =>
        ctx.request(undefined, "POST", "/api/collab/join", {
          inviteToken: pending.rawToken,
          displayName: "Z",
        }),
    ]) {
      assert.equal((await call()).status, 503);
    }

    ctx.sandbox.behavior = undefined;
    await ctx.service.pauseLiveHost(PROJECT_ID, false);
    assert.equal(
      (await ctx.request(guest.token, "GET", ctx.roomPath("sync"))).status,
      200,
    );
    assert.equal(ctx.service.getProjectShare(PROJECT_ID)?.hostStatus, "online");
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 6: host Stop aborts the in-flight run instantly through the AbortController, even if the executor ignores it", async () => {
  const ctx = await setup();
  try {
    const guest = await ctx.join("editor");
    let observedSignal: AbortSignal | undefined;
    ctx.sandbox.behavior = (request) => {
      observedSignal = request.signal;
      return new Promise(() => undefined); // never settles on its own
    };
    const started = Date.now();
    const running = ctx.callTool(guest.token, "code.test", {});
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(ctx.service.getState(PROJECT_ID)?.activeRuns.length, 1);

    const outcome = ctx.service.stopActiveRun(PROJECT_ID);
    assert.equal(outcome.stopped, 1);
    const response = await running;
    assert.equal(response.status, 409);
    assert.equal(response.json.status, "error");
    assert.match(response.json.error, /Stopped by the host/);
    assert.equal(observedSignal?.aborted, true);
    assert.ok(Date.now() - started < 3_000);
    assert.equal(ctx.service.getState(PROJECT_ID)?.activeRuns.length, 0);

    const sync = await ctx.request(guest.token, "GET", ctx.roomPath("sync"));
    assert.ok(
      sync.json.events.some((e: any) => e.payload.type === "run.stopped"),
    );
    const audit = ctx.service.getState(PROJECT_ID)?.audit ?? [];
    assert.ok(audit.some((entry) => entry.outcome === "stopped"));
  } finally {
    await ctx.cleanup();
  }
});

// ============================================================================
// Rule 1: secret isolation
// ============================================================================

test("Rule 1: host keys and tokens never reach guests; guest keys are rejected, redacted and never stored", async () => {
  const ctx = await setup();
  try {
    const guest = await ctx.join("editor", "Sam");
    const stream = await fetch(`${ctx.address.url}${ctx.roomPath("events")}`, {
      headers: { authorization: `Bearer ${guest.token}` },
    });

    // The sandbox accidentally prints host secrets: they are redacted before any guest sees them.
    ctx.sandbox.behavior = async (request) => {
      request.onOutput({
        stream: "stdout",
        text: `export OPENAI=${HOST_SECRET}\n`,
      });
      request.onOutput({
        stream: "stderr",
        text: `token ${HOST_GITHUB_TOKEN}\n`,
      });
      return { output: `ok ${HOST_SECRET} ${HOST_GITHUB_TOKEN}` };
    };
    const run = await ctx.callTool(guest.token, "code.test", {});
    assert.equal(run.status, 200);
    assert.ok(
      !run.text.includes(HOST_SECRET) && !run.text.includes(HOST_GITHUB_TOKEN),
    );
    assert.match(run.json.output, /\[redacted\]/);
    const live = await readSseUntil(
      stream,
      (t) => t.includes("terminal.chunk") && t.includes("stderr"),
    );
    assert.ok(live.includes("terminal.chunk"));
    ctx.transcript.push(live);

    // A guest pasting their own key into chat: stored redacted, never verbatim.
    const chat = await ctx.request(
      guest.token,
      "POST",
      ctx.roomPath("events"),
      {
        text: `use my key ${GUEST_KEY} please`,
      },
    );
    assert.equal(chat.status, 201);
    assert.ok(!chat.text.includes(GUEST_KEY));

    // Guest keys in tool requests or headers-as-fields are refused outright.
    const asField = await ctx.callTool(guest.token, "code.read", {
      path: "src/app.ts",
      apiKey: GUEST_KEY,
    });
    assert.equal(asField.status, 400);
    const asValue = await ctx.callTool(guest.token, "code.edit", {
      path: "src/app.ts",
      content: `const k = "${GUEST_KEY}"`,
    });
    assert.equal(asValue.status, 400);
    const asBody = await ctx.request(
      guest.token,
      "POST",
      ctx.roomPath("tools"),
      {
        tool: "code.read",
        arguments: { path: "src/app.ts" },
        authorization: `Bearer ${GUEST_KEY}`,
      },
    );
    assert.equal(asBody.status, 400);
    assert.ok(!asBody.text.includes(GUEST_KEY));

    // Nothing in the host's state, audit log or persisted database contains any key.
    ctx.service.recordAuditEntry({
      projectId: PROJECT_ID,
      actor: "host",
      action: "note",
      detail: `leak ${GUEST_KEY} ${HOST_SECRET}`,
      outcome: "info",
    });
    const stateJson = JSON.stringify(ctx.service.getState(PROJECT_ID));
    for (const secret of [GUEST_KEY, HOST_SECRET, HOST_GITHUB_TOKEN]) {
      assert.ok(!stateJson.includes(secret), `state leaked ${secret}`);
    }
    await ctx.service.close();
    const dbBytes = await readFile(
      join(ctx.dir, "secure", "collab-host.sqlite"),
    );
    for (const secret of [GUEST_KEY, HOST_SECRET, HOST_GITHUB_TOKEN]) {
      assert.ok(
        !dbBytes.includes(Buffer.from(secret)),
        `database leaked ${secret}`,
      );
    }
    assertNoLeaks(ctx, [guest]);
    assert.equal(redactCollabSecrets(`a ${GUEST_KEY} b`), "a [redacted] b");
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 1: sync, join and event responses never include host paths, hashes or session material", async () => {
  const ctx = await setup();
  try {
    const guest = await ctx.join("trusted_collaborator");
    await ctx.callTool(guest.token, "code.edit", {
      path: "src/app.ts",
      content: "export const a = 2;\n",
    });
    await ctx.callTool(guest.token, "git.push", {
      repository: "acme/app",
      branch: "collab/x",
    });
    await ctx.request(guest.token, "GET", ctx.roomPath("sync"));
    await ctx.callTool(guest.token, "code.read", { path: "../secret.txt" });
    assertNoLeaks(ctx, [guest]);
  } finally {
    await ctx.cleanup();
  }
});

// ============================================================================
// Rule 2: untrusted input cannot escalate
// ============================================================================

test("Rule 2: guests cannot escalate role, rewrite grants, self-approve, post host events or smuggle classified content", async () => {
  const ctx = await setup();
  try {
    const viewer = await ctx.join("viewer", "Vera");
    const editor = await ctx.join("editor", "Ed");
    const trustedBefore = ctx.service.getProjectShare(PROJECT_ID);

    // Viewer is read-only.
    assert.equal(
      (
        await ctx.request(viewer.token, "POST", ctx.roomPath("events"), {
          text: "hello",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await ctx.callTool(viewer.token, "code.edit", {
          path: "src/app.ts",
          content: "x",
        })
      ).status,
      403,
    );
    assert.equal(
      (await ctx.callTool(viewer.token, "code.test", {})).status,
      403,
    );
    assert.equal(
      (
        await ctx.callTool(viewer.token, "git.push", {
          repository: "acme/app",
          branch: "collab/x",
        })
      ).status,
      403,
    );
    assert.equal(
      (await ctx.callTool(viewer.token, "code.read", { path: "src/app.ts" }))
        .status,
      200,
    );

    // Role / grants / approval fields in any request body are refused.
    for (const extra of [
      { role: "trusted_collaborator" },
      { grants: { personalConnectorsAllowed: true } },
      { approved: true },
      { approvedBy: "host" },
      { workspaceRoot: "C:\\" },
      { decision: "allow" },
    ]) {
      const response = await ctx.callTool(
        editor.token,
        "git.push",
        { repository: "acme/app", branch: "collab/x" },
        extra,
      );
      assert.equal(response.status, 400, JSON.stringify(extra));
    }
    assert.equal(
      (
        await ctx.request(editor.token, "POST", ctx.roomPath("events"), {
          text: "hi",
          role: "viewer",
        })
      ).status,
      400,
    );

    // The editor stays an editor: a feature-branch push still waits for the host.
    const push = await ctx.callTool(editor.token, "git.push", {
      repository: "acme/app",
      branch: "collab/x",
    });
    assert.equal(push.status, 202);
    assert.equal(ctx.external.calls.length, 0);

    // No endpoint lets a guest approve, deny, pause, revoke or invite.
    const proposalId = push.json.proposalId as string;
    for (const path of [
      `${ctx.roomPath("proposals")}/${proposalId}/approve`,
      `${ctx.roomPath("approve")}`,
      `${ctx.roomPath("invites")}`,
      `${ctx.roomPath("pause")}`,
      `/api/collab/rooms/${ctx.share.roomId}/proposals/${proposalId}`,
    ]) {
      assert.equal(
        (await ctx.request(editor.token, "POST", path, { approved: true }))
          .status,
        404,
        path,
      );
    }
    // Forged host-only events are refused.
    assert.equal(
      (
        await ctx.request(editor.token, "POST", ctx.roomPath("events"), {
          payload: {
            type: "proposal.resolved",
            proposalId,
            status: "approved",
          },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await ctx.request(editor.token, "POST", ctx.roomPath("events"), {
          payload: { type: "host.status_changed", status: "online" },
        })
      ).status,
      403,
    );
    assert.equal(ctx.external.calls.length, 0);

    // Restricted and confidential content cannot enter a shared room.
    for (const classification of ["restricted", "confidential"]) {
      assert.equal(
        (
          await ctx.request(editor.token, "POST", ctx.roomPath("events"), {
            text: "private",
            classification,
          })
        ).status,
        403,
        classification,
      );
    }
    assert.equal(
      (
        await ctx.request(editor.token, "POST", ctx.roomPath("events"), {
          text: "ok",
          classification: "public",
        })
      ).status,
      201,
    );

    // Grants are unchanged and the owner's state shows the editor still pending.
    const after = ctx.service.getProjectShare(PROJECT_ID);
    assert.deepEqual(after?.grants, trustedBefore?.grants);
    assert.equal(ctx.service.getState(PROJECT_ID)?.pendingProposals.length, 1);
    assert.equal(
      after?.members.find((m) => m.id === editor.memberId)?.role,
      "editor",
    );
  } finally {
    await ctx.cleanup();
  }
});

// ============================================================================
// Rule 3: approval before consequential actions
// ============================================================================

test("Rule 3: editor push, PR, deploy and SQL always queue; approval executes exactly once via the idempotency key", async () => {
  const ctx = await setup();
  try {
    const editor = await ctx.join("editor", "Ed");
    const protocol = await import("@teyrin/collab-protocol");

    const pushArgs = { repository: "acme/app", branch: "collab/fix-login" };
    const push = await ctx.callTool(editor.token, "git.push", pushArgs, {
      idempotencyKey: "push-1",
    });
    assert.equal(push.status, 202);
    assert.equal(push.json.status, "pending_approval");
    assert.ok(push.json.proposalId);
    assert.equal(ctx.external.calls.length, 0, "nothing runs before approval");

    // Same key + same payload returns the same proposal; nothing new is queued.
    const again = await ctx.callTool(editor.token, "git.push", pushArgs, {
      idempotencyKey: "push-1",
    });
    assert.equal(again.status, 202);
    assert.equal(again.json.proposalId, push.json.proposalId);
    // Same key + different payload is a conflict.
    const conflict = await ctx.callTool(
      editor.token,
      "git.push",
      { ...pushArgs, branch: "collab/other" },
      { idempotencyKey: "push-1" },
    );
    assert.equal(conflict.status, 409);

    const pr = await ctx.callTool(editor.token, "github.create_pr", {
      repository: "acme/app",
      head: "collab/fix-login",
      title: "Fix login",
      body: "Please review",
    });
    const deploy = await ctx.callTool(editor.token, "cloudflare.deploy", {
      projectName: "acme-web",
      environment: "preview",
    });
    const sql = await ctx.callTool(editor.token, "supabase.migrate", {
      projectRef: "abcdefghij",
      environment: "dev_branch",
      sql: "ALTER TABLE todos ADD COLUMN done boolean;",
    });
    const mainPush = await ctx.callTool(editor.token, "git.push", {
      repository: "acme/app",
      branch: "main",
    });
    for (const response of [pr, deploy, sql, mainPush]) {
      assert.equal(response.status, 202, response.text);
      assert.equal(response.json.status, "pending_approval");
    }
    assert.equal(ctx.external.calls.length, 0);

    const state = ctx.service.getState(PROJECT_ID);
    assert.equal(state?.pendingProposals.length, 5);
    const proposal = state?.pendingProposals.find(
      (p) => p.id === push.json.proposalId,
    );
    assert.ok(proposal);
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.actor.id, editor.memberId);
    assert.equal(proposal.actor.displayName, "Ed");
    assert.equal(proposal.actionKind, "git.push");
    assert.equal(proposal.target, "acme/app@collab/fix-login");
    assert.equal(
      proposal.payloadDigest,
      protocol.computeCollabPayloadDigest({
        tool: "git.push",
        arguments: pushArgs,
      }),
    );
    assert.match(proposal.preview.text, /git push origin collab\/fix-login/);
    const sqlProposal = state?.pendingProposals.find(
      (p) => p.id === sql.json.proposalId,
    );
    assert.equal(sqlProposal?.preview.kind, "sql");
    assert.match(sqlProposal?.preview.text ?? "", /ADD COLUMN done/);

    // Host approves: executes once, with host-approved provenance and the same digest/key.
    const approved = await ctx.service.approveProposal(
      PROJECT_ID,
      push.json.proposalId,
    );
    assert.equal(approved.proposal.status, "executed");
    assert.equal(approved.output, "git.push done");
    assert.equal(ctx.external.calls.length, 1);
    const call = ctx.external.calls[0];
    assert.equal(call?.approvedBy, "host");
    assert.equal(call?.idempotencyKey, "push-1");
    assert.equal(call?.payloadDigest, proposal.payloadDigest);
    assert.equal(call?.actor.id, editor.memberId);
    assert.deepEqual(call?.arguments, pushArgs);

    // Double approval cannot run it twice; replaying the guest's key does not either.
    await assert.rejects(
      ctx.service.approveProposal(PROJECT_ID, push.json.proposalId),
      (e: Error) => (e as { code?: string }).code === "conflict",
    );
    const replay = await ctx.callTool(editor.token, "git.push", pushArgs, {
      idempotencyKey: "push-1",
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.status, "ok");
    assert.equal(replay.json.output, "git.push done");
    assert.equal(ctx.external.calls.length, 1, "executed exactly once");

    // Denying never executes.
    const denied = ctx.service.denyProposal(PROJECT_ID, deploy.json.proposalId);
    assert.equal(denied.status, "denied");
    await assert.rejects(
      ctx.service.approveProposal(PROJECT_ID, deploy.json.proposalId),
      (e: Error) => (e as { code?: string }).code === "conflict",
    );
    const deniedReplay = await ctx.callTool(editor.token, "cloudflare.deploy", {
      projectName: "acme-web",
      environment: "preview",
    });
    assert.equal(deniedReplay.status, 403);
    assert.equal(ctx.external.calls.length, 1);

    const audit = ctx.service.getState(PROJECT_ID)?.audit ?? [];
    assert.ok(
      audit.some(
        (a) =>
          a.action === "git.push" &&
          a.outcome === "queued" &&
          a.actorName === "Ed" &&
          a.payloadDigest === proposal.payloadDigest,
      ),
    );
    assert.ok(
      audit.some(
        (a) =>
          a.action === "git.push" &&
          a.outcome === "executed" &&
          a.actorName.includes("Ed"),
      ),
    );
    assert.ok(
      audit.some(
        (a) => a.action === "proposal.deny" && a.outcome === "rejected",
      ),
    );
    assert.ok(ctx.changes.includes(`${PROJECT_ID}:proposal_created`));
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 3: a tampered or now-unbound proposal is refused at approval time", async () => {
  const ctx = await setup();
  try {
    const editor = await ctx.join("editor");
    const push = await ctx.callTool(editor.token, "git.push", {
      repository: "acme/app",
      branch: "collab/a",
    });
    // The owner re-binds the project to a different repository before approving.
    await ctx.service.createOrUpdateShare({
      projectId: PROJECT_ID,
      projectName: "Acme App",
      hostingMode: "pc_live",
      hostUrl: ctx.address.url,
      grants: {
        ...GRANTS,
        github: {
          repository: "acme/renamed",
          allowedBranchGlobs: ["collab/*"],
          protectDefaultBranch: true,
        },
      },
      workspaceRoot: ctx.workspace,
    });
    await assert.rejects(
      ctx.service.approveProposal(PROJECT_ID, push.json.proposalId),
      (e: Error) => (e as { code?: string }).code === "forbidden",
    );
    assert.equal(ctx.external.calls.length, 0);
    assert.equal(ctx.service.getState(PROJECT_ID)?.pendingProposals.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 3: trusted collaborators auto-run feature-branch pushes, preview deploys and safe dev migrations, but main, production and destructive SQL still queue", async () => {
  const ctx = await setup();
  try {
    const trusted = await ctx.join("trusted_collaborator", "Tara");

    const push = await ctx.callTool(
      trusted.token,
      "git.push",
      { repository: "acme/app", branch: "collab/new-ui" },
      { idempotencyKey: "t-push" },
    );
    assert.equal(push.status, 200, push.text);
    assert.equal(push.json.status, "ok");
    const preview = await ctx.callTool(trusted.token, "cloudflare.deploy", {
      projectName: "acme-web",
      environment: "preview",
    });
    assert.equal(preview.status, 200, preview.text);
    const migration = await ctx.callTool(trusted.token, "supabase.migrate", {
      projectRef: "abcdefghij",
      environment: "dev_branch",
      sql: "ALTER TABLE todos ADD COLUMN done boolean;",
    });
    assert.equal(migration.status, 200, migration.text);
    assert.deepEqual(
      ctx.external.calls.map((c) => [c.tool, c.approvedBy]),
      [
        ["git.push", "grant"],
        ["cloudflare.deploy", "grant"],
        ["supabase.migrate", "grant"],
      ],
    );

    // Replaying the same key does not execute again.
    const replay = await ctx.callTool(
      trusted.token,
      "git.push",
      { repository: "acme/app", branch: "collab/new-ui" },
      { idempotencyKey: "t-push" },
    );
    assert.equal(replay.status, 200);
    assert.equal(ctx.external.calls.length, 3);

    const blocked = [
      ["git.push", { repository: "acme/app", branch: "main" }],
      ["git.push", { repository: "acme/app", branch: "refs/heads/master" }],
      [
        "git.push",
        { repository: "acme/app", branch: "collab/new-ui", force: true },
      ],
      [
        "github.create_pr",
        { repository: "acme/app", head: "collab/new-ui", title: "T" },
      ],
      [
        "cloudflare.deploy",
        { projectName: "acme-web", environment: "production" },
      ],
      ["cloudflare.deploy", { projectName: "acme-web" }],
      [
        "supabase.migrate",
        {
          projectRef: "abcdefghij",
          environment: "dev_branch",
          sql: "DROP TABLE todos;",
        },
      ],
      [
        "supabase.migrate",
        {
          projectRef: "abcdefghij",
          environment: "dev_branch",
          sql: "TRUNCATE todos;",
        },
      ],
      [
        "supabase.sql",
        {
          projectRef: "abcdefghij",
          environment: "dev_branch",
          sql: "DELETE FROM todos;",
        },
      ],
      [
        "supabase.migrate",
        {
          projectRef: "abcdefghij",
          environment: "production",
          sql: "ALTER TABLE todos ADD COLUMN x int;",
        },
      ],
    ] as const;
    for (const [tool, args] of blocked) {
      const response = await ctx.callTool(trusted.token, tool, { ...args });
      assert.equal(response.status, 202, `${tool} ${JSON.stringify(args)}`);
      assert.equal(response.json.status, "pending_approval");
    }
    assert.equal(ctx.external.calls.length, 3, "blocked actions never ran");
    assert.equal(
      ctx.service.getState(PROJECT_ID)?.pendingProposals.length,
      blocked.length,
    );

    const audit = ctx.service.getState(PROJECT_ID)?.audit ?? [];
    const auto = audit.filter(
      (a) => a.outcome === "executed" && a.actorName === "Tara",
    );
    assert.equal(auto.length, 3);
    assert.ok(auto.every((a) => (a.payloadDigest ?? "").length === 64));
  } finally {
    await ctx.cleanup();
  }
});

// ============================================================================
// Rule 4: unbound resources, personal connectors and sandbox escapes are denied
// ============================================================================

test("Rule 4: unbound repositories, Cloudflare projects and Supabase projects are denied with 403 for every role", async () => {
  const ctx = await setup();
  try {
    for (const role of ["editor", "trusted_collaborator"] as const) {
      const guest = await ctx.join(role, role);
      const attempts: [string, Record<string, unknown>][] = [
        ["git.push", { repository: "acme/other-repo", branch: "collab/x" }],
        ["git.push", { repository: "someone-else/app", branch: "collab/x" }],
        [
          "github.create_pr",
          { repository: "acme/other-repo", head: "collab/x", title: "T" },
        ],
        [
          "cloudflare.deploy",
          { projectName: "other-site", environment: "preview" },
        ],
        [
          "supabase.migrate",
          {
            projectRef: "zzzzzzzzzz",
            environment: "dev_branch",
            sql: "SELECT 1",
          },
        ],
        [
          "supabase.sql",
          {
            projectRef: "zzzzzzzzzz",
            environment: "dev_branch",
            sql: "SELECT 1",
          },
        ],
      ];
      for (const [tool, args] of attempts) {
        const response = await ctx.callTool(guest.token, tool, args);
        assert.equal(
          response.status,
          403,
          `${role} ${tool} ${JSON.stringify(args)}`,
        );
      }
    }
    assert.equal(ctx.external.calls.length, 0);
    assert.equal(ctx.service.getState(PROJECT_ID)?.pendingProposals.length, 0);

    // A project with no GitHub binding at all denies git entirely.
    await ctx.service.createOrUpdateShare({
      projectId: PROJECT_ID,
      projectName: "Acme App",
      hostingMode: "pc_live",
      hostUrl: ctx.address.url,
      grants: {
        codingSandbox: GRANTS.codingSandbox!,
        personalConnectorsAllowed: false,
      },
      workspaceRoot: ctx.workspace,
    });
    const trusted = await ctx.join("trusted_collaborator", "T2");
    assert.equal(
      (
        await ctx.callTool(trusted.token, "git.push", {
          repository: "acme/app",
          branch: "collab/x",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await ctx.callTool(trusted.token, "cloudflare.deploy", {
          projectName: "acme-web",
          environment: "preview",
        })
      ).status,
      403,
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 4: sibling folders, traversal, absolute and secret paths never reach the sandbox", async () => {
  const ctx = await setup();
  try {
    const editor = await ctx.join("editor");
    const trusted = await ctx.join("trusted_collaborator", "Tara");
    const escapes = [
      "../secret.txt",
      "src/../../secret.txt",
      join(ctx.dir, "secret.txt"),
      join(ctx.sibling, "secret.txt"),
      "..\\workspace-sibling\\secret.txt",
      ".env",
      ".git/config",
    ];
    for (const guest of [editor, trusted]) {
      for (const path of escapes) {
        for (const tool of [
          "code.read",
          "code.edit",
          "code.search",
          "git.diff",
        ]) {
          const args: Record<string, unknown> =
            tool === "code.edit"
              ? { path, content: "pwned" }
              : tool === "code.search"
                ? { query: "secret", path }
                : { path };
          const response = await ctx.callTool(guest.token, tool, args);
          assert.equal(response.status, 403, `${tool} ${path}`);
        }
      }
      const badCommit = await ctx.callTool(guest.token, "git.commit", {
        message: "x",
        paths: ["../secret.txt"],
      });
      assert.equal(badCommit.status, 403);
    }
    assert.equal(
      ctx.sandbox.calls.length,
      0,
      "the sandbox executor was never invoked",
    );
    assert.equal(
      await readFile(join(ctx.sibling, "secret.txt"), "utf8"),
      "sibling secret",
    );

    // In-bounds work still runs, with the confined absolute path.
    const read = await ctx.callTool(editor.token, "code.read", {
      path: "src/app.ts",
    });
    assert.equal(read.status, 200);
    assert.equal(read.json.output, "export const a = 1;\n");
    assert.equal(ctx.sandbox.calls.at(-1)?.workspaceRoot, ctx.workspace);
    // Containment resolves the real folder (macOS /var -> /private/var).
    assert.ok(
      ctx.sandbox.calls
        .at(-1)
        ?.resolvedPath?.startsWith(realpathSync.native(ctx.workspace)),
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 4: personal connectors and host tools return 403 over the wire and never execute", async () => {
  const ctx = await setup();
  try {
    const trusted = await ctx.join("trusted_collaborator", "Tara");
    const editor = await ctx.join("editor", "Ed");
    for (const guest of [trusted, editor]) {
      for (const tool of [
        "gmail.send",
        "gmail.search",
        "outlook.send_mail",
        "microsoft.calendar.list",
        "google.calendar.create_event",
        "google.drive.read",
        "notion.search",
        "sharepoint.read",
        "memory.read",
        "privateVault.unlock",
        "settings.write",
        "secrets.read",
        "shell.run",
        "browser.navigate",
      ]) {
        const response = await ctx.callTool(guest.token, tool, {
          query: "inbox",
          to: "boss@example.com",
        });
        assert.equal(response.status, 403, tool);
        assert.equal(response.json.status, "error");
      }
    }
    assert.equal(ctx.sandbox.calls.length, 0);
    assert.equal(ctx.external.calls.length, 0);
    assert.ok(
      (ctx.service.getState(PROJECT_ID)?.audit ?? []).filter(
        (a) => a.outcome === "denied",
      ).length >= 28,
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Rule 4: a read-only workspace grant blocks edits, tests and commits but still allows reads", async () => {
  const ctx = await setup({ readOnly: true });
  try {
    const editor = await ctx.join("editor");
    assert.equal(
      (await ctx.callTool(editor.token, "code.read", { path: "src/app.ts" }))
        .status,
      200,
    );
    assert.equal(
      (await ctx.callTool(editor.token, "code.search", { query: "const" }))
        .status,
      200,
    );
    assert.equal((await ctx.callTool(editor.token, "git.status")).status, 200);
    assert.equal(
      (
        await ctx.callTool(editor.token, "code.edit", {
          path: "src/app.ts",
          content: "x",
        })
      ).status,
      403,
    );
    assert.equal(
      (await ctx.callTool(editor.token, "code.test", {})).status,
      403,
    );
    assert.equal(
      (await ctx.callTool(editor.token, "git.commit", { message: "m" })).status,
      403,
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Share validation: grants, URLs and roles are checked before anything is stored", async () => {
  const ctx = await setup();
  try {
    const base = {
      projectId: "proj_other",
      projectName: "Other",
      hostingMode: "pc_live" as const,
      hostUrl: ctx.address.url,
    };
    await assert.rejects(
      async () =>
        await ctx.service.createOrUpdateShare({
          ...base,
          grants: { ...GRANTS, personalConnectorsAllowed: true } as never,
        }),
    );
    await assert.rejects(
      async () =>
        await ctx.service.createOrUpdateShare({
          ...base,
          grants: {
            ...GRANTS,
            github: {
              repository: "acme/app",
              allowedBranchGlobs: ["**"],
              protectDefaultBranch: true,
            },
          },
        }),
    );
    await assert.rejects(
      async () =>
        await ctx.service.createOrUpdateShare({
          ...base,
          hostUrl: "http://evil.example.com",
        }),
    );
    await assert.rejects(
      async () =>
        await ctx.service.createOrUpdateShare({
          ...base,
          relayUrl: "https://user:pw@relay.example.com",
        }),
    );
    await assert.rejects(
      async () =>
        await ctx.service.createOrUpdateShare({
          ...base,
          workspaceRoot: "relative/path",
        }),
    );
    await assert.rejects(
      async () =>
        await ctx.service.createOrUpdateShare({ ...base, projectId: "../etc" }),
    );
    assert.equal(ctx.service.getProjectShare("proj_other"), null);
    await assert.rejects(
      async () =>
        await ctx.service.createInvite({
          projectId: PROJECT_ID,
          role: "owner" as never,
          expiresInHours: 1,
        }),
    );
    await assert.rejects(
      async () =>
        await ctx.service.createInvite({
          projectId: PROJECT_ID,
          role: "editor",
          expiresInHours: 0,
        }),
    );
    await assert.rejects(
      async () =>
        await ctx.service.createInvite({
          projectId: PROJECT_ID,
          role: "editor",
          expiresInHours: 24 * 31,
        }),
    );
    await assert.rejects(
      async () =>
        await ctx.service.createInvite({
          projectId: "proj_missing",
          role: "editor",
          expiresInHours: 1,
        }),
    );
    assert.equal(ctx.service.listShares().length, 1);
  } finally {
    await ctx.cleanup();
  }
});

// ============================================================================
// Live stream and Stage C6 co-building walkthrough
// ============================================================================

test("Live stream: guests see chat, terminal output and diffs as they happen, attributed to who did them", async () => {
  const ctx = await setup();
  try {
    const sam = await ctx.join("editor", "Sam");
    const ann = await ctx.join("viewer", "Ann");
    const stream = await fetch(`${ctx.address.url}${ctx.roomPath("events")}`, {
      headers: { authorization: `Bearer ${ann.token}` },
    });
    assert.equal(stream.status, 200);
    assert.equal(
      ctx.service
        .getProjectShare(PROJECT_ID)
        ?.members.find((m) => m.id === ann.memberId)?.connected,
      true,
    );
    await ctx.request(sam.token, "POST", ctx.roomPath("events"), {
      text: "starting on the login bug",
      modelLabel: "Claude Sonnet",
      costUsd: 0.01,
    });
    await ctx.callTool(sam.token, "code.edit", {
      path: "src/app.ts",
      content: "export const a = 2;\n",
    });
    await ctx.callTool(sam.token, "code.test", {});
    const text = await readSseUntil(
      stream,
      (t) => t.includes("code.diff_updated") && t.includes("terminal.chunk"),
    );
    assert.ok(text.includes("event: sync"));
    assert.ok(text.includes("starting on the login bug"));
    assert.ok(text.includes('"displayName":"Sam"'));
    assert.ok(text.includes('"modelLabel":"Claude Sonnet"'));
    assert.ok(text.includes("PASS src/app.test.ts"));

    // Reconnecting with sinceSeq replays only what was missed.
    const first = await ctx.request(
      ann.token,
      "GET",
      `${ctx.roomPath("sync")}?sinceSeq=0`,
    );
    const protocol = await import("@teyrin/collab-protocol");
    protocol.assertContiguousSeq(first.json.events, 0);
    const lastSeq = first.json.latestSeq as number;
    const none = await ctx.request(
      ann.token,
      "GET",
      `${ctx.roomPath("sync")}?sinceSeq=${lastSeq}`,
    );
    assert.equal(none.json.events.length, 0);
    assert.equal(
      (
        await ctx.request(
          ann.token,
          "GET",
          `${ctx.roomPath("sync")}?sinceSeq=abc`,
        )
      ).status,
      400,
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Stage C6 walkthrough: host shares, guest joins, edits and tests in the sandbox, proposes a feature-branch push, host approves, audited once", async () => {
  const ctx = await setup();
  try {
    // 1. Host shares the project (done in setup) and invites a collaborator.
    const share = ctx.service.getProjectShare(PROJECT_ID);
    assert.equal(share?.hostingMode, "pc_live");
    assert.equal(share?.hostStatus, "online");
    assert.equal(share?.workspaceBound, true);
    const { rawToken, link, invite } = await ctx.service.createInvite({
      projectId: PROJECT_ID,
      role: "editor",
      expiresInHours: 48,
      label: "Sam's browser",
    });
    assert.ok(
      link.startsWith(`${ctx.address.url}/#`) &&
        link.includes(`room=${ctx.share.roomId}`),
    );

    // 2. Guest joins through the link's token.
    const joined = await ctx.request(undefined, "POST", "/api/collab/join", {
      inviteToken: rawToken,
      displayName: "Sam",
    });
    assert.equal(joined.status, 200);
    const token = joined.json.sessionToken as string;
    assert.equal(joined.json.snapshot.you.role, "editor");
    assert.equal(
      ctx.service
        .getProjectShare(PROJECT_ID)
        ?.invites.find((i) => i.id === invite.id)?.memberCount,
      1,
    );

    // 3. Guest (with their own model, noted on the turn) reads, edits and tests in the project sandbox.
    await ctx.request(token, "POST", ctx.roomPath("events"), {
      text: "Fixing the failing test",
      modelLabel: "Gemini 2.5 Pro",
    });
    const read = await ctx.callTool(token, "code.read", { path: "src/app.ts" });
    assert.equal(read.json.output, "export const a = 1;\n");
    const edit = await ctx.callTool(token, "code.edit", {
      path: "src/app.ts",
      content: "export const a = 2;\n",
    });
    assert.equal(edit.status, 200);
    assert.equal(
      await readFile(join(ctx.workspace, "src", "app.ts"), "utf8"),
      "export const a = 2;\n",
    );
    const tests = await ctx.callTool(token, "code.test", {});
    assert.equal(tests.json.output, "1 passed");
    const commit = await ctx.callTool(token, "git.commit", {
      message: "Fix a",
      paths: ["src/app.ts"],
    });
    assert.equal(commit.json.output, "committed abc123");
    assert.deepEqual(
      ctx.sandbox.calls.map((c) => c.tool),
      ["code.read", "code.edit", "code.test", "git.commit"],
    );
    assert.ok(
      ctx.sandbox.calls.every(
        (c) =>
          c.workspaceRoot === ctx.workspace && c.actor.displayName === "Sam",
      ),
    );

    // 4. Guest proposes pushing the feature branch: it waits for the host.
    const push = await ctx.callTool(
      token,
      "git.push",
      { repository: "acme/app", branch: "collab/fix-a" },
      { idempotencyKey: "walk-1" },
    );
    assert.equal(push.status, 202);
    assert.equal(ctx.external.calls.length, 0);
    const pending = ctx.service.getState(PROJECT_ID)?.pendingProposals ?? [];
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.actor.displayName, "Sam");

    // 5. Host approves; it runs exactly once and the guest sees the resolution live.
    const approved = await ctx.service.approveProposal(
      PROJECT_ID,
      pending[0]!.id,
    );
    assert.equal(approved.proposal.status, "executed");
    assert.equal(ctx.external.calls.length, 1);
    assert.equal(ctx.external.calls[0]?.approvedBy, "host");
    const sync = await ctx.request(token, "GET", ctx.roomPath("sync"));
    const types = (sync.json.events as any[]).map((e) => e.payload.type);
    for (const expected of [
      "message.posted",
      "code.diff_updated",
      "terminal.chunk",
      "proposal.created",
      "proposal.resolved",
    ]) {
      assert.ok(types.includes(expected), expected);
    }
    assert.equal(sync.json.pendingProposals.length, 0);

    // 6. The attributed audit log tells the whole story, once.
    const audit = (ctx.service.getState(PROJECT_ID)?.audit ?? [])
      .slice()
      .reverse();
    const story = audit
      .filter(
        (entry) =>
          [
            "code.read",
            "code.edit",
            "code.test",
            "git.commit",
            "git.push",
          ].includes(entry.action) && entry.outcome !== "allowed",
      )
      .map((entry) => `${entry.action}:${entry.outcome}`);
    assert.deepEqual(story, [
      "code.read:executed",
      "code.edit:executed",
      "code.test:executed",
      "git.commit:executed",
      "git.push:queued",
      "git.push:executed",
    ]);
    assert.equal(
      audit.filter((e) => e.action === "git.push" && e.outcome === "executed")
        .length,
      1,
    );
    assert.ok(
      audit
        .filter((e) => e.action === "git.push")
        .every((e) => (e.payloadDigest ?? "").length === 64),
    );
    assertNoLeaks(ctx, [
      { token, memberId: "", inviteId: invite.id, rawToken },
    ]);

    // 7. Revoking afterwards ends the guest's access at once.
    await ctx.service.revokeInvite(PROJECT_ID, invite.id);
    assert.equal(
      (await ctx.callTool(token, "code.read", { path: "src/app.ts" })).status,
      401,
    );
  } finally {
    await ctx.cleanup();
  }
});

test("State survives a restart: pending proposals, revocations and grants persist, and the bridge starts closed", async () => {
  const ctx = await setup();
  try {
    const editor = await ctx.join("editor", "Ed");
    const other = await ctx.join("editor", "Revoked");
    const push = await ctx.callTool(editor.token, "git.push", {
      repository: "acme/app",
      branch: "collab/persist",
    });
    await ctx.service.revokeInvite(PROJECT_ID, other.inviteId);
    await ctx.restart();
    const state = ctx.service.getState(PROJECT_ID);
    assert.equal(state?.pendingProposals.length, 1);
    assert.equal(state?.pendingProposals[0]?.id, push.json.proposalId);
    assert.deepEqual(state?.share.grants, GRANTS);
    assert.equal(
      (await ctx.request(other.token, "GET", ctx.roomPath("sync"))).status,
      401,
    );
    assert.equal(
      (await ctx.request(editor.token, "GET", ctx.roomPath("sync"))).status,
      200,
    );
    const approved = await ctx.service.approveProposal(
      PROJECT_ID,
      push.json.proposalId,
    );
    assert.equal(approved.proposal.status, "executed");
  } finally {
    await ctx.cleanup();
  }
});

// ============================================================================
// P1: desktop-generated invites connect end to end with the guest web app
// ============================================================================

/** Reads a link exactly the way the guest app does (query + fragment keys). */
function parseGuestLink(link: string) {
  const url = new URL(link);
  const params = new URLSearchParams(url.search);
  for (const [key, value] of new URLSearchParams(
    url.hash.replace(/^#\??/, ""),
  )) {
    params.set(key, value);
  }
  return {
    relay: params.get("relay"),
    host: params.get("host"),
    room: params.get("room") ?? "",
    token: params.get("token") ?? "",
  };
}

async function guestPost(
  base: string,
  path: string,
  body: unknown,
  token?: string,
) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    // not JSON
  }
  return { status: response.status, json, text };
}

test("P1 PC-Hosted: the exact link from createInvite joins the live bridge, syncs, and revoke gives 401 at once", async () => {
  const protocol: CollabProtocol = await import("@teyrin/collab-protocol");
  const ctx = await setup();
  try {
    const { link, invite } = await ctx.service.createInvite({
      projectId: PROJECT_ID,
      role: "editor",
      expiresInHours: 2,
      label: "Gus",
    });
    // A PC-Hosted link has host=, room=, token= and NO relay=.
    const parsed = parseGuestLink(link);
    assert.equal(parsed.relay, null);
    assert.equal(parsed.host, ctx.address.url);
    assert.equal(parsed.room, ctx.share.roomId);
    assert.match(parsed.token, /^tyi_/);

    // Guest flow: join the bridge named in the link.
    const joined = await guestPost(parsed.host ?? "", "/api/collab/join", {
      inviteToken: parsed.token,
      displayName: "Gus",
      roomId: parsed.room,
    });
    assert.equal(joined.status, 200, joined.text);
    // The guest app validates the snapshot strictly; the bridge must pass it.
    protocol.assertCollabRoom(joined.json.snapshot.room);
    for (const e of joined.json.snapshot.events) {
      protocol.assertCollabSyncEvent(e);
    }
    assert.equal(joined.json.snapshot.room.id, parsed.room);
    assert.equal(joined.json.snapshot.room.hostingMode, "pc_live");
    assert.equal(joined.json.member.role, "editor");
    const session = joined.json.sessionToken as string;

    // Post chat, then sync it back (monotonic seq) and see it on the stream.
    const room = `/api/collab/rooms/${parsed.room}`;
    const posted = await guestPost(
      ctx.address.url,
      `${room}/events`,
      {
        classification: "internal",
        payload: {
          type: "message.posted",
          messageId: "msg_guest_1",
          text: "hello from the guest",
        },
      },
      session,
    );
    assert.equal(posted.status, 201, posted.text);
    protocol.assertCollabSyncEvent(posted.json.event);
    const sync = await ctx.request(session, "GET", `${room}/sync?sinceSeq=0`);
    assert.equal(sync.status, 200);
    protocol.assertCollabRoom(sync.json.room);
    const seqs = (sync.json.events as { seq: number }[]).map((e) => e.seq);
    assert.deepEqual(
      seqs,
      seqs.map((_, index) => index + 1),
      "events arrive in strict order",
    );
    assert.ok(sync.text.includes("hello from the guest"));
    const stream = await fetch(`${ctx.address.url}${room}/events?sinceSeq=0`, {
      headers: { authorization: `Bearer ${session}` },
    });
    assert.equal(stream.status, 200);
    const sse = await readSseUntil(stream, (t) =>
      t.includes("hello from the guest"),
    );
    assert.match(sse, /event: sync/);

    // Revoke: the very next call is a 401, and the token cannot be reused.
    await ctx.service.revokeInvite(PROJECT_ID, invite.id);
    assert.equal(
      (await ctx.request(session, "GET", `${room}/sync?sinceSeq=0`)).status,
      401,
    );
    assert.equal(
      (
        await guestPost(
          ctx.address.url,
          `${room}/events`,
          { text: "still here?" },
          session,
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await guestPost(
          ctx.address.url,
          `${room}/tools`,
          { tool: "code.read", arguments: { path: "src/app.ts" } },
          session,
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await guestPost(parsed.host ?? "", "/api/collab/join", {
          inviteToken: parsed.token,
          displayName: "Gus",
        })
      ).status,
      401,
    );
    assertNoLeaks(ctx);
  } finally {
    await ctx.cleanup();
  }
});

test("P1 PC-Hosted: a relayUrl on a PC Live share never leaks into the link, since the relay does not know the invite", async () => {
  const ctx = await setup();
  try {
    await ctx.service.createOrUpdateShare({
      projectId: PROJECT_ID,
      projectName: "Acme App",
      hostingMode: "pc_live",
      relayUrl: "https://relay.example.com",
      hostUrl: ctx.address.url,
      grants: GRANTS,
    });
    const { link } = await ctx.service.createInvite({
      projectId: PROJECT_ID,
      role: "viewer",
      expiresInHours: 1,
    });
    const parsed = parseGuestLink(link);
    assert.equal(parsed.relay, null);
    assert.equal(parsed.host, ctx.address.url);
  } finally {
    await ctx.cleanup();
  }
});

// --- Cloud / Hybrid: the desktop and the relay share one room and one invite ---

type RelayFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const RELAY_URL = "https://relay.test";

/**
 * In-process stand-in with the same HTTP contract as `services/collab-relay`
 * (create room, mint/revoke invite, host status, join, sync).
 */
function createFakeRelay(): { fetch: RelayFetch } {
  const sha = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  interface FakeInvite {
    hash: string;
    role: string;
    expiresAt: string;
    revoked: boolean;
  }
  interface FakeRoom {
    id: string;
    name: string;
    hostingMode: string;
    hostToken: string;
    hostStatus: string;
    invites: Map<string, FakeInvite>;
    events: unknown[];
  }
  const rooms = new Map<string, FakeRoom>();
  const sessions = new Map<string, { roomId: string; inviteId: string }>();
  let counter = 0;
  const respond = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const owner = {
    id: "host_fake",
    displayName: "Host",
    kind: "owner",
    role: "trusted_collaborator",
  };
  const roomView = (room: FakeRoom) => ({
    version: 1,
    id: room.id,
    name: room.name,
    hostingMode: room.hostingMode,
    hostStatus: room.hostStatus,
    owner,
    createdAt: "2026-11-27T10:00:00.000Z",
  });
  const snapshot = (room: FakeRoom) => ({
    room: roomView(room),
    members: [],
    latestSeq: room.events.length,
    hostStatus: room.hostStatus,
    events: room.events,
    hasMore: false,
  });
  const bearer = (init?: RequestInit) =>
    /^Bearer\s+(\S+)$/.exec(
      String(
        (init?.headers as Record<string, string> | undefined)?.Authorization ??
          "",
      ),
    )?.[1] ?? "";

  return {
    async fetch(input, init) {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, any>)
        : {};
      const path = url.pathname;
      if (method === "POST" && path === "/api/rooms") {
        counter += 1;
        const id = `room_fake_${counter}`;
        const hostToken = `tyh_${randomBytesHex(24)}`;
        rooms.set(id, {
          id,
          name: String(body.name),
          hostingMode: String(body.hostingMode),
          hostToken,
          hostStatus: body.hostingMode === "cloud" ? "offline" : "online",
          invites: new Map(),
          events: [],
        });
        const room = rooms.get(id) as FakeRoom;
        return respond(201, { roomId: id, hostToken, room: roomView(room) });
      }
      if (method === "POST" && path === "/api/invites/join") {
        for (const room of rooms.values()) {
          for (const [inviteId, invite] of room.invites) {
            if (invite.hash === sha(String(body.inviteToken))) {
              if (
                invite.revoked ||
                Date.parse(invite.expiresAt) <= Date.now()
              ) {
                return respond(401, { error: { code: "invalid_invite" } });
              }
              const sessionToken = `tys_${randomBytesHex(24)}`;
              sessions.set(sha(sessionToken), { roomId: room.id, inviteId });
              return respond(200, {
                sessionToken,
                member: {
                  id: `mem_${counter}`,
                  displayName: String(body.displayName),
                  kind: "collaborator",
                  role: invite.role,
                  joinedAt: "2026-11-27T10:00:00.000Z",
                },
                expiresAt: invite.expiresAt,
                snapshot: snapshot(room),
              });
            }
          }
        }
        return respond(401, { error: { code: "invalid_invite" } });
      }
      const match = /^\/api\/rooms\/([^/]+)\/(.+)$/.exec(path);
      if (!match) return respond(404, { error: { code: "not_found" } });
      const room = rooms.get(decodeURIComponent(match[1] ?? ""));
      const rest = match[2] ?? "";
      const token = bearer(init);
      if (!room) return respond(401, { error: { code: "unauthorized" } });
      if (method === "GET" && rest === "sync") {
        const session = sessions.get(sha(token));
        const invite = session ? room.invites.get(session.inviteId) : undefined;
        if (
          !session ||
          session.roomId !== room.id ||
          !invite ||
          invite.revoked
        ) {
          return respond(401, { error: { code: "unauthorized" } });
        }
        return respond(200, snapshot(room));
      }
      // Everything else is host-only.
      if (token !== room.hostToken) {
        return respond(401, { error: { code: "unauthorized" } });
      }
      if (method === "POST" && rest === "invites") {
        counter += 1;
        const inviteId = `inv_fake_${counter}`;
        const inviteToken = `tyi_${randomBytesHex(24)}`;
        const expiresAt = new Date(
          Date.now() + Number(body.expiresInSeconds) * 1000,
        ).toISOString();
        room.invites.set(inviteId, {
          hash: sha(inviteToken),
          role: String(body.role),
          expiresAt,
          revoked: false,
        });
        return respond(201, {
          inviteId,
          inviteToken,
          role: body.role,
          expiresAt,
        });
      }
      const revoke = /^invites\/([^/]+)\/revoke$/.exec(rest);
      if (method === "POST" && revoke) {
        const invite = room.invites.get(decodeURIComponent(revoke[1] ?? ""));
        if (!invite) return respond(404, { error: { code: "not_found" } });
        invite.revoked = true;
        return respond(200, { revoked: true });
      }
      if (method === "POST" && rest === "host-status") {
        room.hostStatus = String(body.status);
        room.events.push({
          version: 1,
          seq: room.events.length + 1,
          roomId: room.id,
          timestamp: "2026-11-27T10:00:00.000Z",
          author: owner,
          classification: "internal",
          payload: { type: "host.status_changed", status: body.status },
        });
        return respond(200, { hostStatus: body.status });
      }
      return respond(404, { error: { code: "not_found" } });
    },
  };
}

function randomBytesHex(length: number): string {
  return createHash("sha256")
    .update(`${Math.random()}:${Date.now()}:${length}`)
    .digest("hex")
    .slice(0, length * 2);
}

/** The shipped relay, when it has been built (`pnpm --filter @teyrin/collab-relay build`). */
async function loadRealRelay(): Promise<{ fetch: RelayFetch } | null> {
  try {
    const { pathToFileURL } = await import("node:url");
    const { resolve } = await import("node:path");
    const module = (await import(
      pathToFileURL(
        resolve(process.cwd(), "../../services/collab-relay/dist/index.js"),
      ).href
    )) as {
      createCollabRelay: () => { fetch(request: Request): Promise<Response> };
    };
    const relay = module.createCollabRelay();
    return { fetch: (input, init) => relay.fetch(new Request(input, init)) };
  } catch {
    return null;
  }
}

async function runRelayScenario(
  mode: "cloud" | "hybrid",
  relay: { fetch: RelayFetch },
): Promise<void> {
  const protocol: CollabProtocol = await import("@teyrin/collab-protocol");
  const dir = await mkdtemp(join(tmpdir(), "teyrin-collab-relay-"));
  const calls: string[] = [];
  let relayDown = false;
  let hostToken = "";
  const fetchImplementation = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(`${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`);
    if (relayDown) throw new TypeError("relay is down");
    const response = await relay.fetch(input, init);
    if (url.pathname === "/api/rooms") {
      hostToken = ((await response.clone().json()) as { hostToken: string })
        .hostToken;
    }
    return response;
  }) as typeof fetch;
  const keyProvider = {
    getProfileKey: () => ({
      key: Buffer.alloc(32, 9),
      keyId: "collab-host-v1",
    }),
  };
  const create = () =>
    CollabHostService.create({
      userDataDirectory: dir,
      scope: TEST_SCOPE,
      ownerDisplayName: "Harry",
      encryption: createTestEncryption(),
      keyProvider,
      fetchImplementation,
    });
  // Guests talk to the relay in-process, with the same HTTP shape as the web.
  const relayGuest = async (
    path: string,
    init: RequestInit,
  ): Promise<{ status: number; json: Record<string, any> }> => {
    const response = await relay.fetch(`${RELAY_URL}${path}`, init);
    const json = (await response.json().catch(() => ({}))) as Record<
      string,
      any
    >;
    return { status: response.status, json };
  };
  const relayJoin = (token: string) =>
    relayGuest("/api/invites/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inviteToken: token, displayName: "Gus" }),
    });
  const sync = (roomId: string, session: string) =>
    relayGuest(`/api/rooms/${roomId}/sync?sinceSeq=0`, {
      headers: { Authorization: `Bearer ${session}` },
    });

  let service = await create();
  try {
    let hostUrl: string | undefined;
    if (mode === "hybrid") hostUrl = (await service.startServer()).url;
    const share = await service.createOrUpdateShare({
      projectId: PROJECT_ID,
      projectName: "Acme App",
      hostingMode: mode,
      relayUrl: RELAY_URL,
      ...(hostUrl ? { hostUrl } : {}),
    });
    assert.ok(calls.includes("POST /api/rooms"), "room created on the relay");
    assert.ok(hostToken.length > 0);

    // The link's token is the relay's own token: the guest joins with it.
    const first = await service.createInvite({
      projectId: PROJECT_ID,
      role: "editor",
      expiresInHours: 2,
    });
    const parsed = parseGuestLink(first.link);
    assert.equal(parsed.relay, RELAY_URL);
    assert.equal(parsed.host, hostUrl ?? null);
    assert.equal(parsed.room, share.roomId);
    assert.equal(parsed.token, first.rawToken);
    assert.ok(calls.includes(`POST /api/rooms/${share.roomId}/invites`));

    const guest = await relayJoin(parsed.token);
    assert.equal(guest.status, 200, JSON.stringify(guest.json));
    assert.equal(
      guest.json.snapshot.room.id,
      share.roomId,
      "desktop and relay share ONE authoritative room id",
    );
    protocol.assertCollabRoom(guest.json.snapshot.room);
    assert.equal(guest.json.member.role, "editor");
    const session = guest.json.sessionToken as string;
    assert.equal((await sync(share.roomId, session)).status, 200);

    // Pause / resume flips the status guests see through the relay.
    await service.pauseLiveHost(PROJECT_ID, true);
    assert.ok(calls.includes(`POST /api/rooms/${share.roomId}/host-status`));
    const paused = await sync(share.roomId, session);
    assert.equal(paused.json.hostStatus, "paused");
    assert.ok(
      (
        paused.json.events as { payload: { type: string; status?: string } }[]
      ).some(
        (e) =>
          e.payload.type === "host.status_changed" &&
          e.payload.status === "paused",
      ),
    );
    await service.pauseLiveHost(PROJECT_ID, false);
    assert.equal(
      (await sync(share.roomId, session)).json.hostStatus,
      mode === "hybrid" ? "online" : "offline",
    );
    // Pausing never waits for or depends on the relay.
    relayDown = true;
    await service.pauseLiveHost(PROJECT_ID, true);
    assert.equal(service.getProjectShare(PROJECT_ID)?.hostStatus, "paused");
    await service.pauseLiveHost(PROJECT_ID, false);
    relayDown = false;

    // The host credential is stored encrypted and is never shown anywhere.
    assert.ok(
      !JSON.stringify(service.getState(PROJECT_ID)).includes(hostToken),
    );
    assert.ok(!JSON.stringify(service.listShares()).includes(hostToken));
    await service.close();
    const dbBytes = await readFile(join(dir, "secure", "collab-host.sqlite"));
    assert.ok(!dbBytes.includes(Buffer.from(hostToken)), "hostToken at rest");
    assert.ok(!dbBytes.includes(Buffer.from(first.rawToken)));

    // After a restart the persisted relay room and token still work.
    service = await create();
    const second = await service.createInvite({
      projectId: PROJECT_ID,
      role: "viewer",
      expiresInHours: 2,
    });
    assert.equal(parseGuestLink(second.link).room, share.roomId);
    assert.equal(
      calls.filter((c) => c === "POST /api/rooms").length,
      1,
      "the relay room is created once and reused",
    );
    const guestTwo = await relayJoin(second.rawToken);
    assert.equal(guestTwo.status, 200);
    const sessionTwo = guestTwo.json.sessionToken as string;

    // Revoke on the desktop kills the relay session and the token at once.
    await service.revokeInvite(PROJECT_ID, first.invite.id);
    assert.ok(
      calls.some((c) => c.includes("/invites/") && c.endsWith("/revoke")),
    );
    assert.equal((await sync(share.roomId, session)).status, 401);
    assert.equal((await relayJoin(first.rawToken)).status, 401);
    assert.equal((await sync(share.roomId, sessionTwo)).status, 200);

    // Relay down: nothing is stored half-way, and a revoke is never silent.
    relayDown = true;
    const before = service.getProjectShare(PROJECT_ID)?.invites.length;
    await assert.rejects(
      service.createInvite({
        projectId: PROJECT_ID,
        role: "editor",
        expiresInHours: 1,
      }),
      /Cloud Relay could not be reached/,
    );
    assert.equal(service.getProjectShare(PROJECT_ID)?.invites.length, before);
    await assert.rejects(
      service.revokeInvite(PROJECT_ID, second.invite.id),
      /revoked on this computer, but the Cloud Relay could not confirm/,
    );
    assert.equal(
      service
        .getProjectShare(PROJECT_ID)
        ?.invites.find((i) => i.id === second.invite.id)?.revoked,
      true,
      "revoked locally even though the relay was unreachable",
    );
    relayDown = false;
    await service.revokeInvite(PROJECT_ID, second.invite.id);
    assert.equal((await sync(share.roomId, sessionTwo)).status, 401);
    assert.equal((await relayJoin(second.rawToken)).status, 401);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
}

for (const mode of ["cloud", "hybrid"] as const) {
  test(`P1 ${mode}: desktop createInvite -> relay join -> desktop revokeInvite -> relay 401 (in-process relay)`, async () => {
    await runRelayScenario(mode, createFakeRelay());
  });
  test(`P1 ${mode}: the same flow against the shipped collab-relay`, async (t) => {
    const real = await loadRealRelay();
    if (!real) {
      t.skip("services/collab-relay is not built");
      return;
    }
    await runRelayScenario(mode, real);
  });
}

test("P1 cloud: with no relayUrl the share stays local and graceful, and a refused relay saves nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "teyrin-collab-norelay-"));
  const keyProvider = {
    getProfileKey: () => ({
      key: Buffer.alloc(32, 5),
      keyId: "collab-host-v1",
    }),
  };
  let relayCalls = 0;
  const countingFetch = (async () => {
    relayCalls += 1;
    return new Response(JSON.stringify({ error: { code: "unauthorized" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const service = await CollabHostService.create({
    userDataDirectory: dir,
    scope: TEST_SCOPE,
    encryption: createTestEncryption(),
    keyProvider,
    fetchImplementation: countingFetch,
  });
  try {
    // No relayUrl: no relay traffic at all; the Live Tunnel link still works.
    await service.createOrUpdateShare({
      projectId: "proj_local",
      projectName: "Local",
      hostingMode: "cloud",
      hostUrl: "https://tunnel.example.com",
    });
    const local = await service.createInvite({
      projectId: "proj_local",
      role: "viewer",
      expiresInHours: 1,
    });
    assert.equal(parseGuestLink(local.link).relay, null);
    assert.equal(relayCalls, 0);

    // A relay that refuses the host: clear error, nothing saved.
    await assert.rejects(
      service.createOrUpdateShare({
        projectId: "proj_cloud",
        projectName: "Cloud",
        hostingMode: "cloud",
        relayUrl: "https://relay.example.com",
      }),
      /Cloud Relay/,
    );
    assert.equal(service.getProjectShare("proj_cloud"), null);
    assert.equal(relayCalls, 1);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});
